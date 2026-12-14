// Live chat panel for network games. Peer to peer only: multiplayer.js moves
// the messages over the game's own connection and the host relays them; nothing
// is sent to or stored on a server, and it is gone when the game ends. Every
// line is rendered with textContent, never innerHTML.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { hydrateIcons } from "./ui.js";

const $ = (id) => document.getElementById(id);

let hooks = { send: () => {}, kick: () => {} };
let session = null; // { selfId, isHost, peers: () => [{ id, name }] } while in a game
let connected = false;
let open = false;
let unread = 0;
let lines = []; // { kind: "msg" | "note", id, name, text, mine }
let muted = new Set();
let stickToBottom = true;

const visible = () => Boolean(session) && connected && chatEnabled();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function initChat(next) {
  hooks = next;
  const root = el("div", "chat hidden");
  root.id = "chat";

  const button = el("button", "chat-btn");
  button.id = "chatBtn";
  button.type = "button";
  button.setAttribute("aria-label", "Open chat");
  button.setAttribute("aria-expanded", "false");
  const bubble = el("span");
  bubble.dataset.icon = "chat";
  const badge = el("span", "chat-badge hidden");
  badge.id = "chatBadge";
  button.append(bubble, badge);

  const panel = el("section", "chat-panel hidden");
  panel.id = "chatPanel";
  panel.setAttribute("aria-label", "Chat");
  const head = el("div", "chat-head");
  head.append(el("strong", "", "Chat"));
  const close = el("button", "icon-btn small");
  close.type = "button";
  close.setAttribute("aria-label", "Close chat");
  const closeIcon = el("span");
  closeIcon.dataset.icon = "close";
  close.append(closeIcon);
  head.append(close);

  const people = el("div", "chat-people");
  people.id = "chatPeople";
  const log = el("div", "chat-log");
  log.id = "chatLog";
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  log.tabIndex = 0;

  const quick = el("div", "chat-quick");
  for (const q of QUICK_CHAT) {
    const chip = el("button", "chip chip-btn", q);
    chip.type = "button";
    chip.addEventListener("click", () => submit(q));
    quick.append(chip);
  }

  const form = el("form", "chat-form");
  form.autocomplete = "off";
  const input = el("input", "field");
  input.id = "chatInput";
  input.type = "text";
  input.maxLength = CHAT_MAX;
  input.placeholder = "Say something";
  input.setAttribute("aria-label", "Chat message");
  input.enterKeyHint = "send";
  input.autocomplete = "off";
  const count = el("span", "chat-count hidden");
  count.id = "chatCount";
  const send = el("button", "btn btn-primary", "Send");
  send.type = "submit";
  form.append(input, count, send);

  const off = el("button", "chat-off", "Turn chat off");
  off.type = "button";

  panel.append(head, people, log, quick, form, off);
  root.append(button, panel);
  document.body.append(root);
  hydrateIcons(root);

  button.addEventListener("click", () => setOpen(!open));
  close.addEventListener("click", () => setOpen(false));
  off.addEventListener("click", () => {
    setChatEnabled(false);
    setOpen(false);
    sync();
  });
  // Typing here is chat, never a game shortcut.
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") setOpen(false);
  });
  input.addEventListener("keyup", (e) => e.stopPropagation());
  input.addEventListener("input", () => {
    const left = CHAT_MAX - [...input.value].length;
    count.textContent = String(left);
    count.classList.toggle("hidden", left > 30);
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (submit(input.value)) {
      input.value = "";
      count.classList.add("hidden");
    }
  });
  log.addEventListener("scroll", () => {
    stickToBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  });

  // Settings: the same device-wide switch.
  const toggle = $("chatToggle");
  if (toggle) {
    toggle.addEventListener("click", () => {
      setChatEnabled(!chatEnabled());
      renderToggle();
      sync();
    });
    document.getElementById("settingsBtn")?.addEventListener("click", renderToggle);
    renderToggle();
  }
}

function renderToggle() {
  const toggle = $("chatToggle");
  if (!toggle) return;
  const on = chatEnabled();
  toggle.setAttribute("aria-checked", String(on));
  toggle.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

function submit(raw) {
  if (!visible()) return false;
  const text = cleanChat(raw);
  if (text === null) return false;
  hooks.send(text);
  return true;
}

function setOpen(next) {
  open = next && visible();
  $("chatPanel").classList.toggle("hidden", !open);
  $("chatBtn").setAttribute("aria-expanded", String(open));
  $("chatBtn").setAttribute("aria-label", open ? "Close chat" : "Open chat");
  if (open) {
    unread = 0;
    renderBadge();
    renderPeople();
    stickToBottom = true;
    scrollDown();
    $("chatInput").focus();
  }
}

function renderBadge() {
  const badge = $("chatBadge");
  badge.textContent = unread > 9 ? "9+" : String(unread);
  badge.classList.toggle("hidden", unread === 0);
  $("chatBtn").setAttribute("aria-label", open ? "Close chat" : unread ? `Open chat, ${unread} unread` : "Open chat");
}

function scrollDown() {
  const log = $("chatLog");
  log.scrollTop = log.scrollHeight;
}

function renderLog() {
  const log = $("chatLog");
  log.replaceChildren();
  for (const l of lines) {
    if (l.kind === "msg" && muted.has(l.id)) continue;
    const row = el("p", l.kind === "note" ? "chat-line note" : l.mine ? "chat-line mine" : "chat-line");
    if (l.kind === "msg") {
      row.append(el("span", "chat-name", `${l.name}: `), el("span", "chat-text", l.text));
    } else {
      row.textContent = l.text;
    }
    log.append(row);
  }
  if (stickToBottom) scrollDown();
}

function renderPeople() {
  const box = $("chatPeople");
  box.replaceChildren();
  if (!session) return;
  for (const p of session.peers()) {
    const row = el("div", "chat-person");
    row.append(el("span", "chat-person-name", p.name));
    const mute = el("button", "chat-mini", muted.has(p.id) ? "Unmute" : "Mute");
    mute.type = "button";
    mute.setAttribute("aria-label", `${muted.has(p.id) ? "Unmute" : "Mute"} ${p.name}`);
    mute.addEventListener("click", () => {
      if (muted.has(p.id)) muted.delete(p.id);
      else muted.add(p.id);
      renderPeople();
      renderLog();
    });
    row.append(mute);
    if (session.isHost) {
      const kick = el("button", "chat-mini danger", "Remove");
      kick.type = "button";
      kick.setAttribute("aria-label", `Remove ${p.name} from the game`);
      kick.addEventListener("click", () => {
        if (window.confirm(`Remove ${p.name}?`)) hooks.kick(p.id);
      });
      row.append(kick);
    }
    box.append(row);
  }
}

function sync() {
  const show = visible();
  $("chat").classList.toggle("hidden", !show);
  if (!show && open) setOpen(false);
  else if (open) renderPeople();
}

/* ---- called by multiplayer.js ---- */

// A network game began: `peers()` lists the other players for mute and remove.
export function chatBegin({ selfId, isHost, peers }) {
  chatEnd();
  session = { selfId, isHost, peers };
  sync();
}

// The game or session ended: everything is forgotten.
export function chatEnd() {
  if (!$("chat")) return;
  session = null;
  connected = false;
  lines = [];
  muted = new Set();
  unread = 0;
  const input = $("chatInput");
  input.value = "";
  renderBadge();
  renderLog();
  sync();
}

export function chatSetConnected(yes) {
  if (connected === yes) return;
  connected = yes;
  sync();
}

function push(line) {
  lines.push(line);
  if (lines.length > CHAT_KEEP) lines = lines.slice(-CHAT_KEEP);
  renderLog();
}

export function chatReceive({ from, name, text }) {
  if (!session || !chatEnabled()) return;
  if (muted.has(from)) return;
  const mine = from === session.selfId;
  push({ kind: "msg", id: from, name: mine ? "You" : name, text, mine });
  if (!open && !mine) {
    unread += 1;
    renderBadge();
  }
}

export function chatNote(text) {
  if (!session || !chatEnabled()) return;
  push({ kind: "note", text });
}

export function chatPeersChanged() {
  if (open) renderPeople();
}
