// Twiggy Genie web app: streaming chat with a visible tool trace, restaurant explorer, live cart and live order tracking.
"use strict";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune", "Bhopal"];
const CUISINES = ["All", "North Indian", "South Indian", "Biryani", "Street Food", "Chinese", "Healthy", "Desserts", "Seafood"];
const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

const BASE_SUGGESTIONS = [
  "Something spicy under ₹300 that arrives in 30 minutes, no peanuts",
  "Chicken biryani for two",
  "A dessert under ₹150",
  "Kuch light chahiye, 250 ke andar",
  "My usual",
  "Where is my order?",
];

const BHOPAL_SUGGESTIONS = [
  "Bhopali poha jalebi",
  "Shahi tukda under ₹200",
  "Bhutte ka kees",
  "Biryani under ₹350",
  "Something spicy under ₹300",
  "Where is my order?",
];

const UNREACHABLE = "Can't reach Twiggy right now. Please try again.";

const $ = (sel) => document.querySelector(sel);
const state = {
  token: localStorage.getItem("twiggy_token"),
  profile: null,
  sessionId: localStorage.getItem("twiggy_chat"),
  saved: 0, // messages the server has stored for this chat
  busy: false,
  speak: false,
  orderStream: null,
  chatStream: null,
  mic: null,
  view: "chat",
  cuisine: "All",
  currentMenu: null,
  cartMap: new Map(), // dish_id -> quantity
  cartRestaurantId: null,
  cartBusy: false,
};

// ------------------------------------------------------------------ theme & toast
function applyTheme(theme) {
  const t = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  localStorage.setItem("twiggy_theme", t);
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
}

let toastTimer = null;
function toast(message) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

// ------------------------------------------------------------------ helpers
async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  const owner = state.token;
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers }).catch(() => { throw new Error(UNREACHABLE); });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (owner !== state.token) return new Promise(() => {}); // it was for a user who has logged out: show it to nobody
  if (!res.ok) {
    if (res.status === 401 && state.token) logout();
    throw Object.assign(new Error(body?.message || `Request failed (${res.status})`), { status: res.status, code: body?.error });
  }
  return body;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Tiny markdown: **bold**, bullet lines, line breaks. Input is escaped first.
function md(text) {
  const lines = esc(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").split("\n");
  let html = "", inList = false;
  for (const line of lines) {
    const bullet = line.match(/^\s*[•\-]\s+(.*)$/);
    if (bullet) {
      if (!inList) { html += "<ul>"; inList = true; }
      html += `<li>${bullet[1]}</li>`;
    } else {
      if (inList) { html += "</ul>"; inList = false; }
      if (line.trim()) html += `<div>${line}</div>`;
    }
  }
  return html + (inList ? "</ul>" : "");
}

const rupees = (n) => `₹${Number(n).toLocaleString("en-IN")}`;
const statusLabel = (s) => s.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const priceBand = (n) => "₹".repeat(Math.max(1, Math.min(3, Number(n) || 1)));
const spiceMeter = (lvl) => {
  const n = Number(lvl) || 0;
  if (n <= 0) return "Mild";
  return `${"●".repeat(Math.min(5, n))}${"○".repeat(Math.max(0, 5 - n))} ${n}/5`;
};

async function* sse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read().catch(() => ({ done: true }));
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
      if (data) { try { yield JSON.parse(data); } catch { /* ignore keep-alives */ } }
    }
  }
}

function fillSelects() {
  for (const sel of [$("#signupCity"), $("#profileCity")]) {
    sel.innerHTML = CITIES.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  }
  document.querySelectorAll("[data-allergens]").forEach((box) => {
    box.innerHTML = ALLERGENS.map((a) =>
      `<label><input type="checkbox" name="allergens" value="${a}"> ${a.replace("_", " ")}</label>`).join("");
  });
  $("#cuisineStrip").innerHTML = CUISINES.map((c) =>
    `<button type="button" class="cuisine-chip${c === state.cuisine ? " active" : ""}" data-cuisine="${esc(c)}">${esc(c)}</button>`).join("");
}

function setView(view) {
  state.view = view;
  const isChat = view === "chat";
  $("#chatView").hidden = !isChat;
  $("#exploreView").hidden = isChat;
  document.querySelectorAll(".mode-btn").forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  if (!isChat) {
    if (state.currentMenu) renderMenu(state.currentMenu);
    else loadRestaurants();
  } else {
    $("#input").focus();
  }
}

async function refreshAgentMode() {
  try {
    const h = await fetch("/api/health").then((r) => r.json());
    const label = h.agent_mode === "llm" ? "Online · AI mode" : "Online · Rules mode";
    $("#agentStatus").textContent = label;
  } catch {
    $("#agentStatus").textContent = "Ready";
  }
}

// ------------------------------------------------------------------ auth
function showAuth() {
  $("#authError").textContent = "";
  $("#offline").hidden = true;
  $("#authView").hidden = false;
  $("#appView").hidden = true;
  $("#topActions").hidden = true;
  $("#modeSwitch").hidden = true;
  $("#authThemeWrap").hidden = false;
}

async function showApp() {
  try {
    state.profile = await api("/api/me");
  } catch (err) {
    if (err.status === 401 || !state.token) return showAuth();
    $("#offline").hidden = false;
    setTimeout(showApp, 3000);
    return;
  }
  $("#offline").hidden = true;
  $("#authView").hidden = true;
  $("#appView").hidden = false;
  $("#topActions").hidden = false;
  $("#modeSwitch").hidden = false;
  $("#authThemeWrap").hidden = true;
  renderProfileChip();
  renderSuggestions();
  refreshAgentMode();
  setView(state.view);
  await refreshCart();
  await restoreChat();
  const orders = await api("/api/orders").catch(() => ({ orders: [] }));
  const live = orders.orders.find((o) => !["DELIVERED", "CANCELLED"].includes(o.status));
  if (live) watchOrder(live.order_id);
  if (state.view === "chat") $("#input").focus();
}

function renderProfileChip() {
  const p = state.profile;
  const diet = { veg: "Veg", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-veg" }[p.diet] || p.diet;
  const al = p.allergens.length ? ` · no ${p.allergens.join(", ").replace(/_/g, " ")}` : "";
  $("#profileChip").textContent = `${p.city} · ${diet}${al} · ${rupees(p.budget)}`;
}

function formJson(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  data.allergens = [...form.querySelectorAll('input[name="allergens"]:checked')].map((i) => i.value);
  if (data.budget) data.budget = Number(data.budget);
  return data;
}

function logout() {
  api("/api/auth/logout", { method: "POST" }).catch(() => {});
  state.token = null;
  localStorage.removeItem("twiggy_token");
  localStorage.removeItem("twiggy_chat");
  sessionStorage.removeItem("twiggy_sent");
  state.sessionId = null;
  state.saved = 0;
  state.currentMenu = null;
  state.cartMap.clear();
  state.cartRestaurantId = null;
  state.view = "chat";
  state.cartBusy = $("#btnCancelOrder").disabled = false;
  if (state.orderStream) state.orderStream.abort();
  state.orderStream = null;
  if (state.chatStream) state.chatStream.abort();
  if (state.mic) state.mic.abort();
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  $("#messages").innerHTML = "";
  $("#cartBody").innerHTML = "";
  $("#cartRestaurant").textContent = "";
  $("#cartCount").hidden = true;
  $("#btnClearCart").hidden = true;
  $("#mobileCartBadge").hidden = true;
  $("#orderPanel").hidden = true;
  $("#mcpConfig").textContent = "";
  $("#mcpConfig").hidden = $("#btnCopyMcp").hidden = true;
  $("#groupLink").value = "";
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  document.querySelectorAll("form").forEach((f) => f.reset());
  $("#limitNote").hidden = true;
  showAuth();
}

// ------------------------------------------------------------------ chat rendering
function addEl(cls, html) {
  const el = document.createElement("div");
  el.className = cls;
  el.innerHTML = html;
  $("#messages").appendChild(el);
  el.scrollIntoView({ block: "end", behavior: "smooth" });
  return el;
}

function addUser(text) { return addEl("msg user", esc(text)); }

function chargeLines(c, cls) {
  if (!c) return "";
  return [["Items", c.item_total], ["Delivery fee", c.delivery_fee], ["Platform fee", c.platform_fee], ["GST", c.gst]]
    .map(([k, v]) => `<div class="${cls} fee"><span>${k}</span><span>${rupees(v)}</span></div>`).join("");
}
function payable(x) { return x.charges ? x.charges.payable : x.total; }

function previewCard(p) {
  const lines = p.items.map((i) =>
    `<div class="line"><span><span class="dot ${i.veg_type}"></span> ${i.quantity} × ${esc(i.name)}</span><span>${rupees(i.line_total)}</span></div>`).join("");
  const warn = p.requires_second_confirmation
    ? `<div class="warnbox">${esc(p.second_confirmation_reasons.join(" "))} Genie will ask once more after your yes.</div>` : "";
  return addEl("card", `<h3><span>Order preview</span><span class="small muted">${esc(p.restaurant_name)}</span></h3>
    ${lines}<div class="cart-fees">${chargeLines(p.charges, "line")}</div>
    <div class="line total"><span>To pay · ~${p.eta_minutes} min</span><span>${rupees(payable(p))}</span></div>
    <div class="small muted">Deliver to ${esc(p.delivery_address.line)} · valid ${Math.round(p.expires_in_seconds / 60)} min</div>${warn}
    <div class="buttons"><button type="button" class="primary" data-say="yes">Yes, place it</button><button type="button" class="ghost" data-change>Change</button></div>`);
}

function retirePreviews() {
  document.querySelectorAll("#messages .card .buttons").forEach((b) => b.remove());
}

function orderCard(o) {
  addEl("card", `<h3><span>Order ${esc(o.order_id)}</span><span class="count-pill">${esc(statusLabel(o.status))}</span></h3>
    <div class="line"><span>${esc(o.restaurant_name)}</span><span><b>${rupees(payable(o))}</b></span></div>
    <div class="small muted">About ${o.minutes_remaining} min to go · live updates below</div>`);
}

function toolEl(trace, ev) {
  const d = document.createElement("details");
  d.className = "tool";
  d.dataset.id = ev.id;
  d.innerHTML = `<summary><span class="name">${esc(ev.name)}</span><span class="res">running…</span></summary>
    <pre>${esc(JSON.stringify(ev.args, null, 1))}</pre>`;
  trace.appendChild(d);
}

function spoken(text) {
  return text
    .replace(/\s*\bord_[\w-]+/g, "")
    .replace(/\*\*|[•"]|\p{Extended_Pictographic}\uFE0F?/gu, "")
    .replace(/ × /g, " ")
    .replace(/ \(([^)]*)\)/g, ", $1")
    .replace(/: ₹/g, ", ₹")
    .replace(/₹([\d,]*\d)/g, "$1 rupees")
    .replace(/(\d)\/5\b/g, "$1 out of 5")
    .replace(/ \+ /g, ", ")
    .replace(/\bmin\b/g, "minutes")
    .replace(/([^.!?:,\s])[ \t]*\n+/g, "$1. ")
    .replace(/\s+/g, " ")
    .trim();
}

function speak(text) {
  if (!state.speak || !("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(spoken(text));
  u.lang = "en-IN";
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ------------------------------------------------------------------ send a message
async function send(text) {
  text = text.trim();
  if (!text || state.busy) return;
  if (state.view !== "chat") setView("chat");
  if (text.length > $("#input").maxLength) { $("#limitNote").hidden = false; return; }
  state.busy = true;
  $("#btnSend").disabled = true;
  addUser(text);
  if ($("#input").value.trim() === text) {
    $("#input").value = "";
    $("#input").style.height = "";
    $("#limitNote").hidden = true;
  }
  sessionStorage.setItem("twiggy_sent", JSON.stringify({ text, saved: state.saved }));
  $("#messages").setAttribute("aria-busy", "true");
  const trace = addEl("trace", "");
  let bubble = null, reply = "", finished = false;
  const endBubble = () => { bubble?.classList.remove("cursor"); bubble = null; reply = ""; };
  const stream = state.chatStream = new AbortController();

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message: text, session_id: state.sessionId }),
      signal: stream.signal,
    }).catch(() => { throw new Error(UNREACHABLE); });
    if (!res.ok) {
      sessionStorage.removeItem("twiggy_sent");
      throw new Error((await res.json().catch(() => ({}))).message || `Chat failed (${res.status})`);
    }
    for await (const ev of sse(res)) {
      if (stream.signal.aborted) return;
      switch (ev.type) {
        case "session":
          state.sessionId = ev.session_id;
          localStorage.setItem("twiggy_chat", ev.session_id);
          break;
        case "tool_call":
          toolEl(trace, ev);
          break;
        case "tool_result": {
          const el = trace.querySelector(`[data-id="${ev.id}"]`);
          if (el) {
            el.querySelector(".res").textContent = `→ ${ev.summary}${ev.ms ? ` · ${ev.ms} ms` : ""}`;
            if (!ev.ok) el.classList.add(ev.blocked ? "blocked" : "err");
          }
          break;
        }
        case "guardrail":
          addEl("notice", `🛡️ ${esc(ev.message)}`);
          break;
        case "notice":
        case "error":
          endBubble();
          addEl("notice warn", esc(ev.message));
          break;
        case "text": {
          const box = $("#messages");
          const follow = !bubble || box.scrollHeight - box.scrollTop - box.clientHeight < 48;
          if (!bubble) bubble = addEl("msg bot cursor", "");
          reply += ev.delta;
          bubble.innerHTML = md(reply);
          if (follow) box.scrollTop = box.scrollHeight;
          break;
        }
        case "cart":
          cartChanged(ev.cart);
          break;
        case "preview":
          retirePreviews();
          endBubble();
          previewCard(ev.preview);
          break;
        case "order":
          if (ev.order.status === "PLACED") { orderCard(ev.order); watchOrder(ev.order.order_id); }
          else if (["DELIVERED", "CANCELLED"].includes(ev.order.status)) renderOrder(ev.order);
          else watchOrder(ev.order.order_id);
          break;
        case "done":
          finished = true;
          if (ev.outcome !== "error") state.saved += 2;
          sessionStorage.removeItem("twiggy_sent");
          if (bubble) bubble.classList.remove("cursor");
          if (ev.reply) speak(ev.reply);
          trace.title = `${ev.tool_calls} tool calls · ${ev.latency_ms} ms · ${ev.mode} mode`;
          break;
      }
    }
    if (!finished) throw new Error("The connection dropped before Genie finished. Check your cart, then send that again.");
  } catch (err) {
    if (stream.signal.aborted) return;
    addEl("notice warn", esc(err.message));
    if (!$("#input").value) $("#input").value = text;
  } finally {
    if (bubble) bubble.classList.remove("cursor");
    $("#messages").removeAttribute("aria-busy");
    if (!trace.children.length) trace.remove();
    state.busy = false;
    $("#btnSend").disabled = false;
    $("#input").focus();
  }
}

const isSaved = (h, sent) => h.messages.filter((m) => m.role === "user").pop()?.content === sent.text
  && (h.messages.length > sent.saved || sent.saved >= 20);

async function restoreCutOff(sent) {
  const owner = state.token;
  addUser(sent.text);
  const waiting = addEl("trace", "");
  let reply = "";
  for (let i = 0; state.sessionId && !reply && i < 15; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const h = await api(`/api/chat/${state.sessionId}`).catch(() => null);
    if (owner !== state.token || waiting !== $("#messages").lastElementChild) {
      waiting.remove();
      return;
    }
    if (h && isSaved(h, sent)) { reply = h.messages.at(-1).content; state.saved = h.messages.length; }
  }
  waiting.remove();
  sessionStorage.removeItem("twiggy_sent");
  if (reply) { addEl("msg bot", md(reply)); refreshCart(); }
  else addEl("notice warn", "The page reloaded before Genie answered. Check your cart, then send that again if you need to.");
}

function addWelcomeMessage() {
  const first = state.profile?.name ? ` ${state.profile.name.split(" ")[0]}` : "";
  const city = state.profile?.city || "your city";
  const quick = city === "Bhopal"
    ? ["Bhopali poha jalebi", "Shahi tukda under ₹200", "Bhutte ka kees"]
    : ["Something spicy under ₹300", "Chicken biryani for two", "A dessert under ₹150"];
  addEl("welcome-card", `
    <div class="welcome-top">
      <span class="welcome-badge">Ready in ${esc(city)}</span>
      <span class="welcome-safe">Diet &amp; allergen safe</span>
    </div>
    <h3>Hi${esc(first)}, what are you craving?</h3>
    <p class="small muted">I'm <b>Genie</b>. Ask naturally for dishes, spice levels, ETAs, or budgets — or browse full menus in Explore. I always show the bill before ordering.</p>
    <div class="welcome-actions">
      <button type="button" class="primary sm" data-switch-view="explore">Explore menus</button>
      ${quick.map((q) => `<button type="button" class="ghost sm" data-say="${esc(q)}">${esc(q)}</button>`).join("")}
    </div>
  `);
}

async function restoreChat() {
  if ($("#messages").children.length) return;
  let sent = JSON.parse(sessionStorage.getItem("twiggy_sent"));
  if (state.sessionId) {
    try {
      const h = await api(`/api/chat/${state.sessionId}`);
      state.saved = h.messages.length;
      if (sent && isSaved(h, sent)) { sessionStorage.removeItem("twiggy_sent"); sent = null; }
      for (const m of h.messages) {
        if (m.role === "user") addUser(m.content);
        else if (m.content) addEl("msg bot", md(m.content));
      }
    } catch (err) {
      if (!state.token) return;
      if (err.status !== 404) {
        addEl("notice warn", "Can't load your earlier messages right now. Reload the page to try again.");
        return;
      }
      state.sessionId = null;
      localStorage.removeItem("twiggy_chat");
    }
  }
  if (sent) await restoreCutOff(sent);
  if (!$("#messages").children.length) addWelcomeMessage();
}

function startNewChat() {
  state.sessionId = null;
  state.saved = 0;
  localStorage.removeItem("twiggy_chat");
  sessionStorage.removeItem("twiggy_sent");
  $("#messages").innerHTML = "";
  addWelcomeMessage();
  $("#input").focus();
  toast("Started a fresh chat");
}

function renderSuggestions() {
  const list = state.profile?.city === "Bhopal" ? BHOPAL_SUGGESTIONS : BASE_SUGGESTIONS;
  $("#suggestions").innerHTML = list.map((s) => `<button type="button" data-say="${esc(s)}">${esc(s)}</button>`).join("");
}

const CUISINE_STYLE = {
  "North Indian": { bg: "linear-gradient(135deg, #c2410c, #ea580c)", emoji: "🍛" },
  "South Indian": { bg: "linear-gradient(135deg, #15803d, #22c55e)", emoji: "🥘" },
  "Biryani": { bg: "linear-gradient(135deg, #b45309, #f59e0b)", emoji: "🍚" },
  "Street Food": { bg: "linear-gradient(135deg, #be123c, #f43f5e)", emoji: "🌮" },
  "Chinese": { bg: "linear-gradient(135deg, #991b1b, #ef4444)", emoji: "🍜" },
  "Healthy": { bg: "linear-gradient(135deg, #0f766e, #14b8a6)", emoji: "🥗" },
  "Desserts": { bg: "linear-gradient(135deg, #9d174d, #ec4899)", emoji: "🍰" },
  "Seafood": { bg: "linear-gradient(135deg, #1d4ed8, #38bdf8)", emoji: "🦐" },
};

function cuisineBanner(cuisine, isOpen) {
  const s = CUISINE_STYLE[cuisine] || { bg: "linear-gradient(135deg, #7c2d12, #d97706)", emoji: "🍽️" };
  return `<div class="rest-banner" style="background:${s.bg}">
    <span class="rest-banner-emoji" aria-hidden="true">${s.emoji}</span>
    <span class="rest-banner-label">${esc(cuisine)}</span>
    ${isOpen ? "" : `<span class="rest-banner-closed">Closed</span>`}
  </div>`;
}

// ------------------------------------------------------------------ explore restaurants & menus
let exploreSeq = 0;
async function loadRestaurants() {
  const seq = ++exploreSeq;
  const grid = $("#restGrid");
  $("#exploreListWrap").hidden = false;
  $("#exploreMenuWrap").hidden = true;
  $("#btnBackToList").hidden = true;
  $("#exploreTitle").textContent = `Restaurants in ${state.profile?.city || ""}`;
  $("#exploreCount").textContent = "";
  grid.innerHTML = Array.from({ length: 4 }, () => `<div class="skeleton"></div>`).join("");

  const params = new URLSearchParams({ limit: "25", sort_by: $("#exploreSort").value, include_closed: "true" });
  const q = $("#exploreSearch").value.trim();
  if (q) params.set("query", q);
  if (state.cuisine && state.cuisine !== "All") params.set("cuisine", state.cuisine);
  if ($("#exploreVeg").checked) params.set("veg_only", "true");

  try {
    const data = await api(`/api/restaurants?${params.toString()}`);
    if (seq !== exploreSeq) return;
    const list = data.restaurants || [];
    $("#exploreCount").textContent = ` · ${list.length} found`;
    if (!list.length) {
      grid.innerHTML = `<div class="explore-empty" style="grid-column:1/-1">
        <strong>No matching restaurants in ${esc(state.profile?.city || "this city")}</strong>
        <p class="small">Try clearing a filter or searching for another dish.</p>
      </div>`;
      return;
    }
    grid.innerHTML = list.map((r) => {
      const topDishes = (r.matching_dishes || []).slice(0, 2).map((d) =>
        `<span class="tag match-tag">${esc(d.name)} · ${rupees(d.price)}</span>`).join("");
      const closedTag = r.is_open ? "" : `<span class="tag closed-tag">Closed</span>`;
      const eta = r.eta_minutes ? `${r.eta_minutes} min` : (r.matching_dishes?.[0]?.eta_minutes ? `${r.matching_dishes[0].eta_minutes} min` : "");
      return `<button type="button" class="rest-card${r.is_open ? "" : " closed"}" data-open-rest="${esc(r.id)}">
        ${cuisineBanner(r.cuisine, r.is_open)}
        <div class="rest-body">
          <div class="rest-top">
            <span class="rest-name">${esc(r.name)}</span>
            <span class="rating-pill">★ ${Number(r.rating).toFixed(1)}</span>
          </div>
          <div class="rest-meta">
            <span>${priceBand(r.price_band)}</span>
            ${eta ? `<span>·</span><span>~${eta}</span>` : ""}
            <span>·</span>
            <span>${esc(r.open_hours)}</span>
          </div>
          <p class="rest-desc">${esc(r.description)}</p>
          <div class="rest-tags">${closedTag}${topDishes}</div>
        </div>
      </button>`;
    }).join("");
  } catch (err) {
    if (seq !== exploreSeq) return;
    grid.innerHTML = `<div class="explore-empty" style="grid-column:1/-1">${esc(err.message)}</div>`;
  }
}

async function openRestaurant(rid) {
  $("#exploreListWrap").hidden = true;
  $("#exploreMenuWrap").hidden = false;
  $("#btnBackToList").hidden = false;
  $("#exploreMenuWrap").innerHTML = `<div class="menu-list">${Array.from({ length: 5 }, () => `<div class="skeleton" style="height:68px"></div>`).join("")}</div>`;
  try {
    const menu = await api(`/api/restaurants/${encodeURIComponent(rid)}/menu`);
    state.currentMenu = menu;
    renderMenu(menu);
  } catch (err) {
    $("#exploreMenuWrap").innerHTML = `<div class="explore-empty">${esc(err.message)}</div>`;
  }
}

function renderMenu(menu) {
  if (!menu) return;
  const r = menu.restaurant;
  $("#exploreTitle").textContent = r.name;
  $("#exploreCount").textContent = ` · ${r.cuisine} · ${r.city}`;
  const closedBanner = menu.can_order ? "" : `<div class="warn-line" style="margin-bottom:.7rem">This restaurant is currently closed and cannot take orders.</div>`;
  const rows = menu.dishes.map((d) => {
    const inCart = state.cartMap.get(d.id) || 0;
    const jain = d.jain_friendly ? `<span class="jain-tag">Jain</span>` : "";
    const al = (d.allergens || []).length
      ? `<span class="allergen-tag">${esc(d.allergens.join(", ").replace(/_/g, " "))}</span>` : "";
    const blocked = !d.allowed_for_you
      ? `<div class="block-reason">🛡️ ${esc((d.blocked_reasons || ["Blocked by your profile"]).join(" · "))}</div>` : "";
    let action = "";
    if (!menu.can_order || !d.allowed_for_you) {
      action = `<button type="button" class="ghost sm" disabled>${!menu.can_order ? "Closed" : "Blocked"}</button>`;
    } else if (inCart > 0) {
      action = `<span class="qty">
        <button type="button" aria-label="One less" data-qty="${esc(d.id)}" data-step="-1" data-n="${inCart - 1}">−</button>
        <span>${inCart}</span>
        <button type="button" aria-label="One more" data-qty="${esc(d.id)}" data-step="1" data-n="${inCart + 1}">+</button>
      </span>`;
    } else {
      action = `<button type="button" class="primary add-btn" data-add-dish="${esc(d.id)}">+ Add</button>`;
    }
    return `<div class="dish-row${d.allowed_for_you ? "" : " blocked"}">
      <span class="dot ${d.veg_type}" title="${d.veg_type}"></span>
      <div>
        <div class="dish-title">${esc(d.name)} ${jain}</div>
        <div class="dish-sub">
          <span class="dish-price">${rupees(d.price)}</span>
          <span class="spice" title="Spice level ${d.spice_level}/5">${spiceMeter(d.spice_level)}</span>
          <span>${d.prep_minutes}m prep</span>
          <span>★ ${Number(d.rating).toFixed(1)}</span>
          ${al}
        </div>
        ${blocked}
      </div>
      <div>${action}</div>
    </div>`;
  }).join("");

  $("#exploreMenuWrap").innerHTML = `
    <div class="menu-header">
      <h2>${esc(r.name)}</h2>
      <div class="rest-meta">
        <span class="rating-pill">★ ${Number(r.rating).toFixed(1)}</span>
        <span>${esc(r.cuisine)}</span>
        <span>·</span>
        <span>${priceBand(r.price_band)}</span>
        <span>·</span>
        <span>${esc(r.open_hours)}</span>
      </div>
      <p class="small muted" style="margin:.45rem 0 0">${esc(r.description)}</p>
    </div>
    ${closedBanner}
    <div class="menu-list">${rows}</div>`;
}

async function addDishToCart(dishId, replaceCart = false) {
  if (state.cartBusy) return;
  state.cartBusy = true;
  try {
    const cart = await api("/api/cart/items", {
      method: "POST",
      body: JSON.stringify({ dish_id: dishId, quantity: 1, replace_cart: replaceCart }),
    });
    cartChanged(cart);
    toast("Added to cart");
  } catch (err) {
    if (err.code === "DIFFERENT_RESTAURANT" && !replaceCart) {
      if (confirm("Your cart has items from another restaurant. Replace your cart with this dish?")) {
        state.cartBusy = false;
        return addDishToCart(dishId, true);
      }
    } else {
      toast(err.message);
    }
  } finally {
    state.cartBusy = false;
  }
}

// ------------------------------------------------------------------ cart panel
let cartChanges = 0;
async function refreshCart() {
  const before = cartChanges;
  try {
    const cart = await api("/api/cart");
    if (before === cartChanges) renderCart(cart);
  } catch { /* ignore */ }
}

function cartChanged(cart) {
  cartChanges++;
  retirePreviews();
  renderCart(cart);
  if (state.view === "explore" && state.currentMenu) renderMenu(state.currentMenu);
}

let shownCart = "";
function renderCart(cart) {
  state.cartMap = new Map((cart.items || []).map((i) => [i.dish_id, i.quantity]));
  state.cartRestaurantId = cart.restaurant_id || null;
  const totalQty = (cart.items || []).reduce((acc, i) => acc + i.quantity, 0);
  $("#cartCount").textContent = String(totalQty);
  $("#cartCount").hidden = totalQty === 0;
  $("#btnClearCart").hidden = totalQty === 0;
  $("#mobileCartBadge").textContent = String(totalQty);
  $("#mobileCartBadge").hidden = totalQty === 0;

  const key = JSON.stringify(cart);
  if (key === shownCart && $("#cartBody").children.length) return;
  shownCart = key;
  const focused = document.activeElement?.closest?.("#cartBody [data-qty]");
  const focus = focused && { dish: focused.dataset.qty, step: focused.dataset.step };
  $("#cartRestaurant").textContent = cart.restaurant_name || "";
  if (!cart.items.length) {
    $("#cartBody").innerHTML = `<p class="empty">Your cart is empty. Chat with Genie or explore restaurants near you.</p>
      <div class="empty-actions">
        <button type="button" class="ghost sm" data-switch-view="explore">Explore menus</button>
      </div>`;
    return;
  }
  const lines = cart.items.map((i) => `
    <div class="cart-line">
      <span class="dot ${i.veg_type}" title="${i.veg_type}"></span>
      <span><b>${esc(i.name)}</b><br><span class="small muted">${rupees(i.unit_price)} · spice ${i.spice_level}/5${i.added_by ? ` · by ${esc(i.added_by)}` : ""}</span></span>
      <span class="qty">
        <button type="button" aria-label="One less" data-qty="${i.dish_id}" data-step="-1" data-n="${i.quantity - 1}">−</button>
        <span>${i.quantity}</span>
        <button type="button" aria-label="One more" data-qty="${i.dish_id}" data-step="1" data-n="${i.quantity + 1}">+</button>
      </span>
    </div>`).join("");
  const warns = cart.warnings.map((w) => `<div class="warn-line">${esc(w)}</div>`).join("");
  $("#cartBody").innerHTML = `${lines}
    <div class="cart-fees">${chargeLines(cart.charges, "cart-fee")}</div>
    <div class="cart-total"><span>To pay${cart.eta_minutes ? ` · ~${cart.eta_minutes} min` : ""}</span><span>${rupees(payable(cart))}</span></div>
    ${warns}
    <div class="cart-checkout-wrap">
      <button type="button" class="primary full" data-say="preview my order">Preview &amp; checkout</button>
      <p class="tiny muted" style="margin:0;text-align:center">Genie confirms before placing your order.</p>
    </div>`;
  if (focus) $("#cartBody").querySelector(`[data-qty="${focus.dish}"][data-step="${focus.step}"]`)?.focus();
}

// ------------------------------------------------------------------ live order tracking (SSE)
function renderOrder(o) {
  $("#orderPanel").hidden = false;
  $("#orderId").textContent = o.order_id;
  const reached = new Set(o.timeline.map((t) => t.status));
  const steps = o.status === "CANCELLED" ? [...STEPS.filter((s) => reached.has(s)), "CANCELLED"] : STEPS;
  $("#orderSteps").innerHTML = steps.map((s) => {
    const cls = s === "CANCELLED" ? "cancel done" : s === o.status && s !== "DELIVERED" ? "now" : reached.has(s) ? "done" : "";
    return `<li class="${cls}">${statusLabel(s)}</li>`;
  }).join("");
  $("#orderEta").textContent = o.status === "DELIVERED" ? "Delivered. Enjoy your meal!"
    : o.status === "CANCELLED" ? "This order was cancelled."
    : `${o.restaurant_name} · about ${o.minutes_remaining} min to go`;
  $("#btnCancelOrder").hidden = !o.can_cancel;
  $("#btnCancelOrder").dataset.order = o.order_id;
}

async function watchOrder(orderId) {
  if (state.orderStream) state.orderStream.abort();
  const ctrl = new AbortController();
  state.orderStream = ctrl;
  let last = null;
  while (!ctrl.signal.aborted && !["DELIVERED", "CANCELLED"].includes(last)) {
    try {
      const res = await fetch(`/api/orders/${orderId}/stream`, {
        headers: { Authorization: `Bearer ${state.token}` }, signal: ctrl.signal,
      });
      if (res.status >= 400 && res.status < 500) return;
      for await (const o of sse(res)) {
        renderOrder(o);
        if (last && o.status !== last) {
          addEl("notice", `📦 Order ${esc(o.order_id)}: ${statusLabel(o.status)}${o.minutes_remaining ? ` · ~${o.minutes_remaining} min` : ""}`);
        }
        last = o.status;
      }
    } catch { /* aborted or dropped */ }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

// ------------------------------------------------------------------ voice input
function setupMic() {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btn = $("#btnMic");
  if (!Rec) { btn.disabled = true; btn.title = "Voice input is not supported in this browser"; return; }
  const rec = state.mic = new Rec();
  rec.lang = "en-IN";
  rec.interimResults = true;
  rec.continuous = /Chrome\//.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
  let sent = false;
  let speaker = null;
  let answered = false;
  let silence = 0;
  const stopOnSilence = () => { clearTimeout(silence); silence = setTimeout(() => rec.stop(), 8000); };
  const notHeard = () => addEl("notice warn", "I didn't catch that. Tap the mic and try again, or type it.");
  rec.onresult = (e) => {
    if (sent || speaker !== state.token) return;
    answered = true;
    stopOnSilence();
    const text = [...e.results].map((r) => r[0].transcript).join(" ");
    $("#input").value = text;
    if (e.results[e.results.length - 1].isFinal) { sent = true; rec.abort(); send(text); }
  };
  let live = false;
  const setLive = (on) => { live = on; btn.classList.toggle("live", on); btn.setAttribute("aria-pressed", String(on)); };
  rec.onend = () => { clearTimeout(silence); setLive(false); if (!answered && speaker === state.token) notHeard(); };
  rec.onerror = (e) => {
    answered = true;
    if (e.error === "not-allowed" || e.error === "service-not-allowed") addEl("notice warn", "Allow the microphone for this site to speak your order.");
    else if (e.error === "network") addEl("notice warn", "Speech recognition needs an internet connection. Try again or type it.");
    else if (e.error !== "aborted") notHeard();
  };
  btn.addEventListener("click", () => {
    if (live) { answered = true; rec.stop(); return; }
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    setLive(true);
    answered = sent = false;
    speaker = state.token;
    rec.start();
    stopOnSilence();
  });
}

// ------------------------------------------------------------------ open profile helper
function openProfileDialog() {
  const f = $("#profileForm"), p = state.profile;
  f.name.value = p.name || "";
  f.city.value = p.city;
  f.address_line.value = p.address_line || "";
  f.diet.value = p.diet;
  f.budget.value = p.budget;
  f.querySelectorAll('input[name="allergens"]').forEach((i) => { i.checked = p.allergens.includes(i.value); });
  $("#profileError").textContent = "";
  $("#profileDialog").showModal();
}

// ------------------------------------------------------------------ wire up
function wire() {
  $("#btnTheme").addEventListener("click", toggleTheme);
  $("#btnThemeAuth").addEventListener("click", toggleTheme);
  $("#brandHome").addEventListener("click", (e) => {
    if (state.token) { e.preventDefault(); setView("chat"); }
  });

  document.querySelectorAll(".mode-btn").forEach((b) =>
    b.addEventListener("click", () => setView(b.dataset.view)));
  $("#btnBrowseFromChat").addEventListener("click", () => setView("explore"));
  $("#btnNewChat").addEventListener("click", startNewChat);
  $("#btnBackToList").addEventListener("click", () => { state.currentMenu = null; loadRestaurants(); });
  $("#btnJumpCart").addEventListener("click", () => $("#cartPanel").scrollIntoView({ behavior: "smooth", block: "start" }));

  let searchTimer = null;
  $("#exploreSearch").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadRestaurants, 220);
  });
  $("#exploreVeg").addEventListener("change", loadRestaurants);
  $("#exploreSort").addEventListener("change", loadRestaurants);

  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => { x.classList.toggle("active", x === t); x.setAttribute("aria-selected", String(x === t)); });
    $("#loginForm").hidden = t.dataset.tab !== "login";
    $("#signupForm").hidden = t.dataset.tab !== "signup";
    $("#authError").textContent = "";
  }));

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify(formJson(e.target)) });
      state.token = r.token; localStorage.setItem("twiggy_token", r.token);
      showApp();
    } catch (err) { $("#authError").textContent = err.message; }
  });

  const demoLogin = (email) => {
    document.querySelector('[data-tab="login"]').click();
    $("#loginForm").email.value = email;
    $("#loginForm").password.value = "twiggy-demo-2026";
    $("#loginForm").requestSubmit();
  };
  $("#btnDemo").addEventListener("click", () => demoLogin("demo.veg@twiggy.example"));
  $("#btnDemoNonveg").addEventListener("click", () => demoLogin("demo.nonveg@twiggy.example"));

  $("#signupForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("[type=submit]");
    btn.disabled = true;
    try {
      const r = await api("/api/auth/signup", { method: "POST", body: JSON.stringify(formJson(e.target)) });
      state.token = r.token; localStorage.setItem("twiggy_token", r.token);
      showApp();
    } catch (err) { $("#authError").textContent = err.message; } finally { btn.disabled = false; }
  });

  $("#composer").addEventListener("submit", (e) => { e.preventDefault(); send($("#input").value); });
  $("#input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send($("#input").value); }
  });
  $("#input").addEventListener("input", (e) => {
    $("#limitNote").hidden = e.target.value.length < e.target.maxLength;
    e.target.style.height = "auto";
    e.target.style.height = `${Math.min(140, e.target.scrollHeight)}px`;
  });

  document.addEventListener("click", async (e) => {
    const say = e.target.closest("[data-say]");
    if (say) { send(say.dataset.say); return; }
    const sw = e.target.closest("[data-switch-view]");
    if (sw) { setView(sw.dataset.switchView); return; }
    const cu = e.target.closest("[data-cuisine]");
    if (cu) {
      state.cuisine = cu.dataset.cuisine;
      document.querySelectorAll(".cuisine-chip").forEach((x) => x.classList.toggle("active", x === cu));
      loadRestaurants();
      return;
    }
    const rest = e.target.closest("[data-open-rest]");
    if (rest) { openRestaurant(rest.dataset.openRest); return; }
    const add = e.target.closest("[data-add-dish]");
    if (add) { addDishToCart(add.dataset.addDish); return; }
    if (e.target.closest("[data-change]")) {
      setView("chat");
      $("#input").placeholder = "What should I change? e.g. make it two, less spicy, remove the dosa";
      $("#input").focus();
      return;
    }
    const q = e.target.closest("[data-qty]");
    if (q && !state.cartBusy) {
      state.cartBusy = true;
      try { cartChanged(await api(`/api/cart/items/${q.dataset.qty}`, { method: "PUT", body: JSON.stringify({ quantity: Number(q.dataset.n) }) })); }
      catch (err) { toast(err.message); }
      finally { state.cartBusy = false; }
      return;
    }
    if (e.target.matches("[data-close]")) e.target.closest("dialog").close();
  });

  $("#btnClearCart").addEventListener("click", async () => {
    if (state.cartBusy) return;
    state.cartBusy = true;
    try {
      cartChanged(await api("/api/cart", { method: "DELETE" }));
      toast("Cart cleared");
    } catch (err) {
      toast(err.message);
    } finally {
      state.cartBusy = false;
    }
  });

  $("#btnSpeak").addEventListener("click", (e) => {
    state.speak = !state.speak;
    e.currentTarget.setAttribute("aria-pressed", String(state.speak));
    if (!state.speak && "speechSynthesis" in window) speechSynthesis.cancel();
    toast(state.speak ? "Voice replies enabled" : "Voice replies muted");
  });

  $("#btnLogout").addEventListener("click", logout);
  $("#profileChip").addEventListener("click", openProfileDialog);

  $("#profileForm").addEventListener("submit", async (e) => {
    if (e.submitter?.value !== "save") return;
    e.preventDefault();
    try {
      const prevCity = state.profile.city;
      state.profile = await api("/api/me", { method: "PUT", body: JSON.stringify(formJson(e.target)) });
      renderProfileChip();
      renderSuggestions();
      $("#profileDialog").close();
      await refreshCart();
      if (prevCity !== state.profile.city) {
        state.currentMenu = null;
        if (state.view === "explore") loadRestaurants();
        toast(`Switched to ${state.profile.city}`);
      } else {
        toast("Profile updated");
      }
    } catch (err) { $("#profileError").textContent = err.message; }
  });

  $("#btnMcp").addEventListener("click", () => $("#mcpDialog").showModal());
  $("#btnNewToken").addEventListener("click", async () => {
    const r = await api("/api/me/mcp-token", { method: "POST" }).catch((err) => { $("#mcpConfig").textContent = err.message; });
    $("#mcpConfig").hidden = false;
    if (!r) return;
    $("#mcpConfig").textContent = `MCP URL: ${r.mcp_url}\nAuthorization: Bearer ${r.token}\n\nCursor (~/.cursor/mcp.json):\n${JSON.stringify(r.client_config, null, 2)}`;
    $("#btnCopyMcp").hidden = false;
  });
  $("#btnCopyMcp").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("#mcpConfig").textContent).catch(() => {});
    toast("MCP config copied");
  });

  $("#btnGroup").addEventListener("click", async () => {
    try {
      const r = await api("/api/group", { method: "POST" });
      $("#groupLink").value = `${location.origin}${r.path}`;
      $("#groupDialog").showModal();
    } catch (err) { toast(err.message); }
  });
  $("#btnStopGroup").addEventListener("click", async () => {
    try { await api("/api/group", { method: "DELETE" }); toast("Stopped sharing group cart"); }
    catch (err) { toast(err.message); }
    $("#groupDialog").close();
  });
  $("#btnCopyGroup").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("#groupLink").value).catch(() => {});
    toast("Group link copied");
  });

  $("#btnCancelOrder").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      renderOrder(await api(`/api/orders/${btn.dataset.order}/cancel`, { method: "POST", body: "{}" }));
      toast("Order cancelled");
    } catch (err) { toast(err.message); }
    finally { btn.disabled = false; }
  });

  new ResizeObserver(() => document.documentElement.style.setProperty("--header", `${$(".topbar").offsetHeight}px`)).observe($(".topbar"));
  setInterval(() => { if (state.token && !state.busy && !document.hidden) refreshCart(); }, 8000);
}

const savedTheme = localStorage.getItem("twiggy_theme");
if (savedTheme) applyTheme(savedTheme);
else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) applyTheme("dark");

fillSelects();
wire();
setupMic();
state.token ? showApp() : showAuth();
