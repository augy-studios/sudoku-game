// Network games: one device hosts and the other joins with a six character
// code, over net.js. Two kinds:
//
//   race   The same puzzle, each player on their own board. Each board is
//          its player's own, like a solo game, and each side can go on the
//          leaderboard. The host runs the match: the puzzle, the start
//          ticket, and who finished first.
//   co-op  One board, both players on it. The host holds the board, per
//          docs/STUN-p2p-spec.md: the guest sends what it wants to do, the
//          host applies it and sends the whole game back. Not scored.
//
// The host sends a snapshot 20 times a second and on every change.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "progress", match, filled, mistakes, hints, done, solved }
//                                       race guest to host, its own board
//   { type: "act", match, k, c, d }    co-op guest to host, one action
//   { type: "ping" }                   guest to host, the guest's heartbeat
//   { type: "chat", text }             guest to host, raw text
//   { type: "chat", from, name, text } host to everyone, cleaned and named
//   { type: "chatSlow" }               host to a sender over the rate limit
//   { type: "kicked" }                 host to a guest it removed
//   { type: "full" }                   host to a newcomer when the seat is held
//   { type: "bye" }                    host to guests when it leaves on purpose
//   { type: "host-reload" }            host to guests when its page unloads
//
// A message about a match that has moved on since is ignored, and the next
// snapshot heals it.
//
// Joining follows docs/CFTURN-p2p-spec.md: a direct, STUN only attempt first,
// and if that reports unreachable, one more attempt through the Cloudflare
// relay. The guest stays "connecting" across the switch. A relay that cannot
// be had (switched off, rate limited, offline) ends in the same unreachable
// message as the STUN only build. Only guests use the relay; the host is
// unchanged.

import {
  Host,
  Guest,
  generateCode,
  isValidCode,
  normaliseCode,
  getRelayIceServers,
  isRelayed,
  CODE_LENGTH,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
  describePeerError,
} from "./net.js";
import { chatBegin, chatEnd, chatNote, chatReceive, chatSetConnected, initChat } from "./chat.js";
import { chatEnabled } from "./chat-core.js";
import { createRelay, readRelayed } from "./chat-host.js";
import { validPlayerId } from "./player-id.js";
import { MATCH_KEY, packMatch, readMatch } from "./match-resume.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { clientKey } from "./api.js";
import { getSettings } from "./settings.js";
import { LEVELS } from "./levels.js";
import * as game from "./game.js";
import { KINDS } from "./record.js";
import { newSeed, parseSeed } from "./seed.js";
import { qrToSvg } from "./qr.js";
import { copyText, hydrateIcons, store } from "./ui.js";

const HOST_CODE_KEY = "uwusudoku.hostCode";
const LAST_CODE_KEY = "uwusudoku.lastCode";
// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const RELAY_KEY = "uwusudoku.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
const SNAPSHOT_MS = 50;
// Silence checks and the guest's bar need nothing like the snapshot rate.
const TICK_MS = 250;
const PING_MS = 1000;
const HOST_SILENCE_MS = 8000;
// Time, not missed snapshots: at 20 a second a few missed ones is an
// ordinary wifi stall, and a background host tab only ticks once a second.
const GUEST_STALE_MS = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Online matches: how long a host waits for anyone to join, and how long a
// guest keeps retrying a host that has not registered with the broker yet.
const HOST_WAIT_MS = 30000;
const GUEST_RETRY_MS = 20000;
const GUEST_RETRY_EVERY_MS = 2000;
// A guest that lost the host mid game keeps trying the same code this long,
// with growing pauses, and calls the host gone after this much silence.
const REJOIN_MS = 120000;
const REJOIN_STEPS = [1500, 3000, 5000];
const HOST_STALE_MS = 6000;
const PEER_UNAVAILABLE = describePeerError({ type: "peer-unavailable" });

const $ = (id) => document.getElementById(id);

let role = null; // "host" | "guest" | null
let host = null;
let guest = null;
let code = "";
// host: the next game. kind "race" or "coop", level, seed (pasted, or null
// for the server to pick), maxHints.
let plan = null;
let match = 0;
let startingGame = false;
let retriedTaken = false;
let lastHeard = 0;
let lastState = 0;
let reconnects = 0;
let wakeLock = null;
// guest: which attempt is running, and the relay bookkeeping around it.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let fetchingRelay = false;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;
// A race: each side's progress, and the order they finished in.
let sides = [null, null];
let order = [];
// Online match: the search in progress, and, once matched, { role, players,
// settings, since } for this session. null for a hosted or joined code.
let search = null;
let online = null;
let hostWaitTimer = null;
// Chat: the host's filter and rate limit, and the guests it has removed.
let relay = createRelay();
const bannedPeers = new Set();
// Hidden player ids of those guests. Kept in this tab's sessionStorage so a
// host reload that hosts the same code again keeps them. Never sent anywhere.
// sessionStorage: who holds the guest seat on this code, so a host reload that
// reopens the same code keeps a third device out. Expires after 15 minutes.
const SEAT_KEY = "uwusudoku.seat"; // { code, pid, at }
const SEAT_TTL_MS = 15 * 60 * 1000;
const BANNED_KEY = "uwusudoku.bannedPids"; // JSON array, at most 50
const bannedPids = new Set();
let guestRetryTimer = null;
// guest: the rejoin loop after the host went quiet, { until, tries, timer },
// and whether the host said the game is full (no automatic retries then).
let rejoin = null;
let halted = false;
let connectedAt = 0;
// After a reload the host reopens its old code; the broker may not have let go
// of it yet, so the same code is retried until this time.
let reopenUntil = 0;

/* ---- the adapter game.js calls ---- */

const adapter = {
  connected() {
    if (role === "host") return Boolean(host && host.links.size > 0);
    if (role === "guest") return guest?.status === "connected" && Date.now() - lastState < GUEST_STALE_MS * 3;
    return false;
  },
  changed() {
    const g = game.current();
    if (role === "host") {
      if (g?.mode === "race") noteProgress(0, game.progress());
      broadcast();
    } else if (role === "guest" && g?.mode === "race") {
      sendProgress();
    }
    renderBar();
  },
  host(next) {
    startHosting(next);
  },
  sendAction(a) {
    guest?.send({ type: "act", match: game.current()?.netMatch ?? 0, k: a.k, c: a.c, d: a.d });
  },
  leave() {
    if (role === "host") {
      stopHosting();
      clearBans();
    } else leaveGuest();
  },
  nextGame() {
    if (role !== "host" || !plan) return;
    // A fresh seed for every game after the first, picked by the server.
    plan.seed = null;
    startNetworkGame();
  },
  // The other player in a race, for the strip above the board.
  opponent() {
    const g = game.current();
    if (g?.mode !== "race" || !role) return null;
    const theirs = sides[role === "host" ? 1 : 0];
    if (!theirs) return { text: this.connected() ? "Your opponent is starting." : "Waiting for your opponent.", fraction: 0 };
    const fraction = theirs.blanks ? theirs.filled / theirs.blanks : 0;
    let text = `Opponent: ${theirs.filled} of ${theirs.blanks}, ${theirs.mistakes} ${theirs.mistakes === 1 ? "mistake" : "mistakes"}`;
    if (theirs.solved) text = "Your opponent used Solve.";
    else if (theirs.done) text = "Your opponent has finished.";
    return { text, fraction };
  },
  // 1 or 2 once this player has finished a race, otherwise null.
  place() {
    const mine = role === "host" ? 0 : 1;
    const at = order.indexOf(mine);
    return at < 0 ? null : at + 1;
  },
};

/* ---- hosting ---- */

function readStored(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

function joinLink(c) {
  return `${location.origin}/?join=${c}`;
}

async function startHosting(next, { fixedCode = null, matched = null, reopened = false, keepBans = false } = {}) {
  closeAll();
  // Only a match that is still going keeps its record; any other game is a
  // plain party.
  if (!matched && !reopened) session.remove(MATCH_KEY);
  online = matched;
  role = "host";
  plan = { ...next };
  match = 0;
  // An online match hosts under the code the matchmaker gave out, and leaves
  // the player's own stored host code alone.
  const storedCode = readStored(HOST_CODE_KEY);
  code = fixedCode ?? storedCode ?? generateCode();
  if (!fixedCode) store.set(HOST_CODE_KEY, code);
  // The same code again (a reload, or the next game on it) keeps its bans; a
  // brand-new game or code starts clean.
  if (keepBans || reopened || (!fixedCode && code === storedCode)) restoreBans();
  else clearBans();

  game.showPanel("net");
  $("hostView").classList.toggle("hidden", Boolean(online));
  $("hostCode").textContent = code;
  $("hostQr").innerHTML = qrToSvg(joinLink(code));
  $("copyLinkLabel").textContent = "Copy link";
  $("newCodeBtn").classList.toggle("hidden", Boolean(online));
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  showMatchInfo();
  $("netKind").textContent = kindLine(plan.kind) + (reopened ? ` Reopened your game. Players can rejoin with code ${code}.` : "");
  setNetStatus(navigator.onLine === false ? "Network games need a connection to pair." : "Setting up the code.");

  const seat = savedSeat(code);
  const mine = new Host({ maxGuests: 1, banned: bannedPeers, bannedPids, seatPid: seat, locked: Boolean(seat) });
  host = mine;
  mine.addEventListener("seat", () => host === mine && mine.seatLocked && saveSeat(mine));
  relay = createRelay();
  chatBegin({
    selfId: "host",
    isHost: true,
    peers: () => (host?.links.size ? [{ id: "guest", name: guestName() }] : []),
  });
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && reopened && Date.now() < reopenUntil) {
      setTimeout(() => host === mine && startHosting(plan, { fixedCode: code, reopened: true }), GUEST_RETRY_EVERY_MS);
      return;
    }
    if (detail.taken && !retriedTaken && !online && !reopened) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    onHostStatus(detail);
  });
  mine.addEventListener("message", ({ detail }) => {
    if (host === mine) onHostMessage(detail.message, detail.from);
  });
  mine.addEventListener("leave", () => {
    if (host === mine) {
      chatNote(`${guestName()} left`);
      game.refresh();
      renderBar();
    }
  });

  try {
    await mine.start(code);
  } catch {
    if (host !== mine) return;
    host = null;
    if (online) matchFailed("Could not load pairing. Check your connection.");
    else setNetStatus("Could not load pairing. Check your connection.", true);
    return;
  }
  if (online) {
    // Nobody came: stop, and offer another search.
    hostWaitTimer = setTimeout(() => {
      if (host !== mine || game.current()?.role || host.links.size) return;
      stopHosting();
      matchFailed("Nobody joined in time.");
    }, HOST_WAIT_MS);
  }
}

function kindLine(kind) {
  const base = kind === "race" ? "A race: the same puzzle, each on your own board." : "Co-op: one board, solved together.";
  return online ? `Online match. ${base}` : base;
}

function onHostStatus({ status, message }) {
  if (status === "error") {
    // With a game under way the board stays; the bar says what happened.
    if (game.current()?.role) renderBar(message);
    else if (online) matchFailed(message);
    else setNetStatus(message, true);
    return;
  }
  if (status === "waiting" && !game.current()) setNetStatus("Waiting for the other device to join.");
  if (status === "connected") acquireWakeLock();
  renderBar();
  game.refresh();
}

function restartWithFreshCode() {
  store.remove(HOST_CODE_KEY);
  startHosting(plan);
}

// A reload hosts this code again, like a reopened online match. Matches keep their players.
function keepPartyForReload() {
  if (!plan) return;
  const m = readMatch(session.get(MATCH_KEY)) ?? { size: 2, players: [], settings: {} };
  session.set(MATCH_KEY, packMatch({ ...m, role: "host", code, plan }));
}

function savedSeat(c) {
  try {
    const r = JSON.parse(session.get(SEAT_KEY) ?? "null");
    if (r && r.code === c && typeof r.pid === "string" && Date.now() - r.at < SEAT_TTL_MS) return validPlayerId(r.pid);
  } catch {
    // Damaged: no seat held.
  }
  session.remove(SEAT_KEY);
  return null;
}

function saveSeat(h) {
  if (h.seatPid) session.set(SEAT_KEY, JSON.stringify({ code, pid: h.seatPid, at: Date.now() }));
}

function stopHosting() {
  session.remove(SEAT_KEY);
  session.remove(MATCH_KEY);
  chatEnd();
  clearTimeout(hostWaitTimer);
  host?.farewell("bye");
  host = null;
  role = null;
  online = null;
  releaseWakeLock();
}

// The game starts once the guest has said hello, so the clock and the
// server's ticket start from when both are there.
async function startNetworkGame() {
  if (startingGame) return;
  startingGame = true;
  sides = [null, null];
  order = [];
  try {
    const next = ++match;
    if (host && !host.seatLocked) {
      host.lockSeat();
      saveSeat(host);
    }
    let g;
    if (plan.kind === "race") {
      g = await game.launch({ mode: "race", role: "host", level: plan.level, seed: plan.seed, maxHints: plan.maxHints });
    } else {
      g = game.startGame({ mode: "coop", role: "host", seed: plan.seed ?? newSeed(plan.level), maxHints: plan.maxHints });
    }
    if (g) {
      g.netMatch = next;
      if (g.mode === "race") noteProgress(0, game.progress());
    }
  } finally {
    startingGame = false;
  }
  broadcast();
}

/* ---- chat ---- */

const settingsName = () => getSettings().name || "";
const onlineName = (isHost) => online?.players?.find((p) => p.host === isHost)?.name || "";
const hostName = () => (role === "host" ? settingsName() : onlineName(true)) || "Host";
const guestName = () => (role === "host" ? onlineName(false) : settingsName()) || "Guest";

// Host only. One message in, from "host" (this device) or "guest": cleaned,
// rate limited, then sent to the guest and shown here. Names are the host's.
function hostChat(from, raw) {
  if (role !== "host" || !host) return;
  const result = relay.handle(from, raw);
  if (result.kind === "drop") return;
  if (result.kind === "slow") {
    if (from === "guest") host.send({ type: "chatSlow" });
    else chatNote("Slow down a little.");
    return;
  }
  const name = from === "host" ? hostName() : guestName();
  host.send({ type: "chat", from, name, text: result.text });
  if (chatEnabled()) chatReceive({ from, name, text: result.text });
}

function sendChat(text) {
  if (role === "host") hostChat("host", text);
  else if (role === "guest") guest?.send({ type: "chat", text });
}

// Chat shows only while another device is actually on the other end.
function syncChat() {
  chatSetConnected(role === "host" ? Boolean(host?.links.size) : role === "guest" ? guest?.status === "connected" : false);
}

function restoreBans() {
  if (bannedPids.size) return; // still in memory
  try {
    const list = JSON.parse(session.get(BANNED_KEY));
    if (Array.isArray(list)) for (const pid of list.slice(-50)) if (typeof pid === "string") bannedPids.add(pid);
  } catch {
    // Nothing saved, or not readable.
  }
}

function saveBans() {
  session.set(BANNED_KEY, JSON.stringify([...bannedPids].slice(-50)));
}

function clearBans() {
  bannedPids.clear();
  session.remove(BANNED_KEY);
}

// Host only: remove the guest for the rest of this session.
function kickGuest() {
  if (role !== "host" || !host) return;
  const [id] = [...host.links.keys()];
  if (!id) return;
  host.kick(id);
  saveBans();
  store.remove(HOST_CODE_KEY);
  game.endGame();
  startHosting({ ...plan, seed: null }, { keepBans: true });
  setNetStatus("You removed the other player. Share the new code to play again.");
}

// A race side's progress, and its place once it has finished.
function noteProgress(side, p) {
  if (!p) return;
  sides[side] = p;
  if (p.done && !p.solved && !order.includes(side)) order.push(side);
}

function broadcast() {
  const g = game.current();
  if (role !== "host" || !host || !g || !g.role || !g.netMatch) return;
  host.send({ type: "state", v: PROTOCOL_VERSION, match: g.netMatch, ...game.snapshotData(), sides, order });
}

function validProgress(p) {
  return (
    p &&
    Number.isInteger(p.filled) &&
    Number.isInteger(p.blanks) &&
    p.blanks > 0 &&
    p.blanks <= 81 &&
    p.filled >= 0 &&
    p.filled <= p.blanks &&
    Number.isInteger(p.mistakes) &&
    p.mistakes >= 0 &&
    p.mistakes < 100000 &&
    Number.isInteger(p.hints) &&
    p.hints >= 0 &&
    p.hints <= 81 &&
    typeof p.done === "boolean" &&
    typeof p.solved === "boolean"
  );
}

// Rebuilt field by field, so nothing unexpected rides along.
const cleanProgress = (p) => ({ filled: p.filled, blanks: p.blanks, mistakes: p.mistakes, hints: p.hints, done: p.done, solved: p.solved });

function onHostMessage(message, from) {
  lastHeard = Date.now();
  const g = game.current();
  const current = g && g.role === "host" && message.match === g.netMatch;

  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "old", v: PROTOCOL_VERSION }, from);
        return;
      }
      if (!g || g.role !== "host") startNetworkGame();
      else broadcast();
      renderBar();
      return;
    case "progress":
      if (!current || g.mode !== "race" || !validProgress(message)) return;
      noteProgress(1, cleanProgress(message));
      game.refresh();
      break;
    case "act":
      if (!current || g.mode !== "coop") return;
      if (!KINDS.includes(message.k) || !Number.isInteger(message.c) || !Number.isInteger(message.d)) return;
      if (message.c < 0 || message.c > 80 || message.d < 0 || message.d > 9) return;
      // Anything that cannot be played is refused by the replay, quietly.
      game.applyAction({ k: message.k, c: message.c, d: message.d, b: 1 });
      return;
    case "chat":
      hostChat("guest", message.text);
      return;
    case "bye":
      // Leaving on purpose: this code is spent, and the game with it.
      store.remove(HOST_CODE_KEY);
      game.endGame();
      startHosting({ ...plan, seed: null }, { keepBans: true });
      setNetStatus("Your opponent left. Share the new code to play again.");
      return;
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
  broadcast();
}

/* ---- joining ---- */

const session = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

// `forceRelay` skips the direct attempt, for testing from the console.
export async function join(input, { forceRelay = false, matched = null } = {}) {
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    setNetStatus(`A code is ${CODE_LENGTH} characters.`, true);
    const field = $("joinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    return;
  }
  if (role !== "guest" || code !== c) {
    reconnects = 0;
    clearRejoin();
  }
  const sameSession = role === "guest" && code === c;
  closeAll();
  online = matched;
  if (!matched) session.remove(MATCH_KEY);
  role = "guest";
  code = c;
  lastState = 0;
  // A quiet reconnect to the same host keeps the chat so far.
  if (!sameSession) {
    chatBegin({ selfId: "guest", isHost: false, peers: () => [{ id: "host", name: hostName() }] });
  }

  if (!game.current()?.role) {
    game.showPanel("net");
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    $("netKind").textContent = online ? "Online match" : "";
    showMatchInfo();
  }
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  setNetStatus(navigator.onLine === false ? "Network games need a connection to pair." : `Connecting to ${c}.`);

  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || session.get(RELAY_KEY) === c;
  await attempt(relayFirst ? "relay" : "direct");
}

async function attempt(next) {
  const id = ++attemptId;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    fetchingRelay = true;
    if (!game.current()?.role) setNetStatus("Trying another route.");
    renderBar();
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    fetchingRelay = false;
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      onGuestStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  const mine = new Guest();
  guest = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (guest === mine) onGuestStatus({ ...detail, relay: mode === "relay" });
  });
  mine.addEventListener("message", ({ detail }) => {
    if (guest === mine) onGuestMessage(detail.message);
  });

  try {
    await mine.connect(code, undefined, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== mine) return;
    guest = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
    $("netRetryBtn").classList.toggle("hidden", Boolean(online));
    if (online) $("matchAgainBtn").classList.remove("hidden");
  }
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

function onGuestStatus({ status, message, relay }) {
  const inGame = Boolean(game.current()?.role);

  if (status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    const mine = guest;
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  if (status === "connecting" && relay && !inGame) {
    setNetStatus("Trying another route.");
  } else if (status === "connected") {
    reconnects = 0;
    connectedAt = Date.now();
    clearRejoin();
    $("netBarRetry").classList.add("hidden");
    if (relay) session.set(RELAY_KEY, code);
    else session.remove(RELAY_KEY);
    prefetch = null;
    acquireWakeLock();
    if (!inGame) setNetStatus("Connected. Waiting for the host's game.");
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    const mine = guest;
    if (relay) {
      isRelayed(mine?.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        if (!game.current()?.role) {
          setNetStatus(yes ? "Connected via relay. Waiting for the host's game." : "Connected. Waiting for the host's game.");
        }
        renderBar();
      });
    }
  } else if (halted) {
    // Told the game is full: nothing more to try.
  } else if (rejoin && (status === "dropped" || status === "unreachable" || status === "error")) {
    // Still looking for the host, which may not have registered yet.
    hostGone();
    return;
  } else if (status === "dropped" && inGame) {
    hostGone();
    return;
  } else if (status === "dropped") {
    // Probably coming back: try again quietly a few times.
    if (reconnects < 3) {
      reconnects++;
      setTimeout(() => role === "guest" && guest?.status === "dropped" && join(code, { matched: online }), 1500);
    } else if (!inGame) {
      setNetStatus("The connection dropped.", true);
      $("netRetryBtn").classList.remove("hidden");
    }
  } else if (online?.role === "guest" && status === "error" && message === PEER_UNAVAILABLE && !inGame) {
    // The host may not have registered with the broker yet.
    if (Date.now() - online.since < GUEST_RETRY_MS) {
      const mine = online;
      guestRetryTimer = setTimeout(() => online === mine && role === "guest" && join(code, { matched: mine }), GUEST_RETRY_EVERY_MS);
      setNetStatus("Joining the match.");
    } else {
      matchFailed(message);
    }
  } else if (online && !inGame && (status === "unreachable" || status === "error")) {
    matchFailed(status === "unreachable" ? UNREACHABLE : message);
  } else if (status === "unreachable" || status === "error") {
    const text = status === "unreachable" ? UNREACHABLE : message;
    if (inGame) {
      renderBar(text);
    } else {
      setNetStatus(text, true);
      $("netRetryBtn").classList.remove("hidden");
    }
  }
  renderBar();
  game.refresh();
}

function validWireLog(log) {
  return (
    Array.isArray(log) &&
    log.length <= 2000 &&
    log.every((e) => Array.isArray(e) && e.length >= 4 && e.length <= 5 && e.every((x) => typeof x === "string" || Number.isInteger(x)))
  );
}

function validSnapshot(s) {
  return (
    s.type === "state" &&
    Number.isInteger(s.match) &&
    (s.kind === "race" || s.kind === "coop") &&
    typeof s.seed === "string" &&
    s.seed.length <= 20 &&
    parseSeed(s.seed) !== null &&
    (s.gameId === null || (typeof s.gameId === "string" && UUID.test(s.gameId))) &&
    typeof s.serverSeed === "boolean" &&
    (s.maxHints === null || (Number.isInteger(s.maxHints) && s.maxHints >= 0 && s.maxHints <= 81)) &&
    Number.isFinite(s.elapsed) &&
    s.elapsed >= 0 &&
    s.elapsed < 86400000 &&
    (s.kind === "coop" ? validWireLog(s.log) : s.log === null) &&
    Array.isArray(s.sides) &&
    s.sides.length === 2 &&
    s.sides.every((p) => p === null || validProgress(p)) &&
    Array.isArray(s.order) &&
    s.order.length <= 2 &&
    s.order.every((n) => n === 0 || n === 1)
  );
}

function onGuestMessage(message) {
  switch (message.type) {
    case "state":
      if (!validSnapshot(message)) return;
      lastState = Date.now();
      sides = message.sides.map((p) => p && cleanProgress(p));
      order = message.order.slice();
      game.loadSnapshot({
        match: message.match,
        kind: message.kind,
        seed: message.seed,
        gameId: message.gameId,
        serverSeed: message.serverSeed,
        maxHints: message.maxHints,
        elapsed: message.elapsed,
        log: message.log,
      });
      // The host only knows what this board has told it. A snapshot that is
      // behind, such as the first of a new match, gets told again.
      if (message.kind === "race") {
        const mine = game.progress();
        const told = message.sides[1];
        if (mine && (!told || told.filled !== mine.filled || told.done !== mine.done || told.mistakes !== mine.mistakes)) sendProgress();
      }
      renderBar();
      return;
    case "chat": {
      if (!chatEnabled()) return;
      const got = readRelayed(message);
      if (got) chatReceive(got);
      return;
    }
    case "chatSlow":
      chatNote("Slow down a little.");
      return;
    case "kicked":
      store.remove(LAST_CODE_KEY);
      leaveGuest();
      game.endGame();
      game.showPanel("net");
      $("hostView").classList.add("hidden");
      $("newCodeBtn").classList.add("hidden");
      $("matchView").classList.add("hidden");
      $("netRetryBtn").classList.add("hidden");
      $("matchAgainBtn").classList.add("hidden");
      $("netTitle").textContent = "Network game";
      $("netKind").textContent = "";
      setNetStatus("The host removed you from the game.", true);
      return;
    case "full":
      halted = true;
      clearRejoin();
      leaveGuest();
      game.showPanel("net");
      $("hostView").classList.add("hidden");
      $("newCodeBtn").classList.add("hidden");
      $("matchView").classList.add("hidden");
      $("netRetryBtn").classList.add("hidden");
      $("matchAgainBtn").classList.add("hidden");
      $("netKind").textContent = "";
      setNetStatus("This game is full.", true);
      return;
    case "bye":
      guestHostLeft();
      return;
    case "host-reload":
      // The page is unloading and may reopen the same code: wait for it.
      if (game.current()?.role) {
        guest?.hangUp();
        hostGone();
      }
      return;
    case "old":
      setNetStatus("The host's device is on a different version. Reload both and try again.", true);
      return;
    default:
      return;
  }
}

function clearRejoin() {
  if (rejoin) clearTimeout(rejoin.timer);
  rejoin = null;
}

// The host's link is dead or silent: keep trying the same code, with growing
// pauses, until REJOIN_MS has passed. The next snapshot restores the board.
function hostGone() {
  if (role !== "guest" || halted) return;
  if (!rejoin) rejoin = { until: Date.now() + REJOIN_MS, tries: 0, timer: null };
  clearTimeout(rejoin.timer);
  $("netBarRetry").classList.add("hidden");
  if (Date.now() >= rejoin.until) {
    clearRejoin();
    renderBar("Host disconnected. Could not reconnect.");
    $("netBarRetry").classList.remove("hidden");
    return;
  }
  const delay = REJOIN_STEPS[Math.min(rejoin.tries++, REJOIN_STEPS.length - 1)];
  const mine = rejoin;
  rejoin.timer = setTimeout(() => rejoin === mine && role === "guest" && join(code, { matched: online }), delay);
  renderBar();
}

// The host left on purpose: say so, and offer the menu.
function guestHostLeft() {
  const wasOnline = Boolean(online);
  $("netBarRetry").classList.add("hidden");
  clearRejoin();
  leaveGuest();
  game.endGame();
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("matchView").classList.add("hidden");
  $("netRetryBtn").classList.remove("hidden");
  $("matchAgainBtn").classList.toggle("hidden", !wasOnline);
  $("netKind").textContent = "";
  setNetStatus("Host left the game.", true);
}

function sendProgress() {
  const g = game.current();
  const p = game.progress();
  if (!g || !p || g.mode !== "race") return;
  guest?.send({ type: "progress", match: g.netMatch, ...p });
}

function leaveGuest() {
  session.remove(MATCH_KEY);
  chatEnd();
  clearTimeout(guestRetryTimer);
  clearRejoin();
  online = null;
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  fetchingRelay = false;
  guest?.leave();
  guest = null;
  role = null;
  store.remove(LAST_CODE_KEY);
  session.remove(RELAY_KEY);
  releaseWakeLock();
}

/* ---- online matches ---- */

function cancelSearch() {
  search?.cancel();
  search = null;
}

// "Race, Medium, 3 free" from the host's options, which are display strings.
const optionsLine = (settings) => Object.values(settings ?? {}).map(String).join(", ");

function showMatchInfo() {
  const box = $("matchView");
  if (!online) {
    box.classList.add("hidden");
    $("netTitle").textContent = "Network game";
    return;
  }
  $("netTitle").textContent = "Online match";
  $("matchPlayers").textContent = online.players?.length ? `Match found: ${online.players.map((p) => p.name || "Player").join(", ")}` : "";
  $("matchOptions").textContent = online.settings ? `Host's options: ${optionsLine(online.settings)}` : "";
  box.classList.toggle("hidden", !online.players);
}

function matchFailed(text) {
  session.remove(MATCH_KEY);
  setNetStatus(text, true);
  $("matchAgainBtn").classList.remove("hidden");
  $("netRetryBtn").classList.add("hidden");
}

function startSearch() {
  const wanted = game.matchPlan();
  if (!wanted) return;
  session.remove(MATCH_KEY);
  closeAll();
  if (role === "host") stopHosting();
  else if (role === "guest") leaveGuest();
  online = null;

  const hint = wanted.maxHints === null ? "all free" : `${wanted.maxHints} free`;
  const settings = {
    mode: wanted.kind === "race" ? "Race" : "Co-op",
    level: LEVELS[wanted.level]?.name ?? wanted.level,
    hints: hint,
  };
  game.showPanel("net");
  showMatchInfo();
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  $("netTitle").textContent = "Online match";
  $("netKind").textContent = kindLine(wanted.kind).replace(/^Online match\. /, "");
  setNetStatus("Searching for players… 0:00");

  const mine = new MatchSearch({
    clientKey: clientKey(),
    size: 2,
    code: generateCode(),
    name: getSettings().name ?? "",
    settings,
  });
  search = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    const others = detail.searching === 1 ? "1 other searching" : `${detail.searching} others searching`;
    setNetStatus(`Searching for players… ${formatWait(detail.waitedMs)} · ${others}`);
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    matchFailed(detail.message);
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    const info = { role: detail.role, players: detail.players, settings: detail.settings, since: Date.now() };
    // Remembered for this tab, so a reload can reopen it as a party.
    session.set(MATCH_KEY, packMatch({ ...detail, plan: wanted }));
    if (detail.role === "host") startHosting(wanted, { fixedCode: detail.code, matched: info });
    else join(detail.code, { matched: info });
  });
  mine.start();
}

/* ---- both ---- */

function closeAll() {
  cancelSearch();
  clearTimeout(hostWaitTimer);
  clearTimeout(guestRetryTimer);
  // A relay fetch still in flight belongs to the attempt being closed.
  attemptId++;
  clearTimeout(prefetchTimer);
  fetchingRelay = false;
  host?.close();
  host = null;
  guest?.close();
  guest = null;
}

function setNetStatus(text, error = false) {
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// The line under the board in a network game.
function renderBar(problem) {
  syncChat();
  const g = game.current();
  const bar = $("netBar");
  if (!g?.role) {
    bar.classList.add("hidden");
    return;
  }
  let tone = "busy";
  let text;
  if (role === "host") {
    if (host?.links.size) {
      tone = "ok";
      text = "Connected";
    } else {
      tone = "warn";
      text = `The other player disconnected. They can rejoin with ${code}.`;
    }
  } else if (role === "guest") {
    const fresh = Date.now() - lastState < GUEST_STALE_MS;
    if (rejoin) {
      tone = "warn";
      text = "Host disconnected. Reconnecting.";
    } else if (guest?.status === "connected" && fresh) {
      tone = "ok";
      text = viaRelay ? "Connected to the host via relay" : "Connected to the host";
    } else if (guest?.status === "connected") {
      tone = "warn";
      text = "The connection looks stale.";
    } else if (fetchingRelay || (guest?.status === "connecting" && mode === "relay")) {
      text = "Reconnecting. Trying another route.";
    } else if (guest?.status === "connecting" || guest?.status === "dropped") {
      text = "Reconnecting.";
    } else {
      tone = "error";
      text = "Disconnected.";
    }
  } else {
    tone = "error";
    text = "Not connected.";
  }
  if (problem) {
    tone = "error";
    text = problem;
  } else if (online) {
    text += " (online match)";
  }
  bar.dataset.tone = tone;
  $("netBarText").textContent = text;
  bar.classList.remove("hidden");
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function tick() {
  if (role === "host" && host) {
    // A guest silent this long has probably gone; its seat reopens.
    if (host.links.size && Date.now() - lastHeard > HOST_SILENCE_MS) {
      host.dropAll();
      game.refresh();
    }
  }
  if (role === "guest") {
    // Connected but no snapshot for a while: the host is gone or frozen.
    const heard = Math.max(lastState, connectedAt);
    if (!rejoin && !halted && game.current()?.role && guest?.status === "connected" && Date.now() - heard > HOST_STALE_MS) {
      guest.hangUp();
      hostGone();
    }
    renderBar();
    // A co-op guest can only play while connected; redraw as that changes.
    if (game.current()?.mode === "coop") game.refresh();
  }
}

export function initMultiplayer({ joinCode } = {}) {
  game.setNet(adapter);
  initChat({
    send: sendChat,
    kick: kickGuest,
  });

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    halted = false;
    join($("joinInput").value);
  });
  $("joinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    $("copyLinkLabel").textContent = (await copyText(joinLink(code))) ? "Copied" : "Copy failed";
  });
  $("newCodeBtn").addEventListener("click", () => {
    if (role === "host") restartWithFreshCode();
  });
  $("netRetryBtn").addEventListener("click", () => {
    halted = false;
    if (role === "guest" || code) join(code);
  });
  $("netBarRetry").addEventListener("click", () => {
    if (role !== "guest") return;
    $("netBarRetry").classList.add("hidden");
    hostGone();
  });
  // The host's page is going away: tell guests so they wait for it.
  window.addEventListener("pagehide", (e) => {
    if (role !== "host" || !host || e.persisted) return;
    // Keep the code for the reload when a guest is here or a game is on.
    if (host.links.size || game.current()?.role) keepPartyForReload();
    if (host.links.size) host.farewell("host-reload");
  });
  $("matchBtn").addEventListener("click", startSearch);
  $("matchAgainBtn").addEventListener("click", startSearch);
  $("netCancelBtn").addEventListener("click", () => {
    cancelSearch();
    clearTimeout(guestRetryTimer);
    if (role === "host") {
      stopHosting();
      clearBans();
    } else leaveGuest();
    game.endGame();
  });

  // The steady beat, which doubles as the host's heartbeat.
  setInterval(() => role === "host" && broadcast(), SNAPSHOT_MS);
  setInterval(tick, TICK_MS);
  setInterval(() => role === "guest" && guest?.send({ type: "ping" }), PING_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role && adapter.connected()) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped" && !halted) join(code);
  });

  // A reload during an online match: reopen it as an ordinary party. Never a
  // new search. A join link in the address wins, and clears the record.
  const saved = readMatch(session.get(MATCH_KEY));
  if (joinCode || !saved) {
    session.remove(MATCH_KEY);
  } else if (saved.role === "host") {
    reopenUntil = Date.now() + GUEST_RETRY_MS;
    startHosting(saved.plan, { fixedCode: saved.code, reopened: true });
  } else {
    // The host may be reloading too: the match flow's own retry applies.
    join(saved.code, { matched: { role: "guest", players: saved.players, settings: saved.settings, since: Date.now() } });
  }

  // From a join link, or from last time.
  const initial = normaliseCode(joinCode) || readStored(LAST_CODE_KEY) || "";
  if (initial) $("joinInput").value = initial;
  hydrateIcons($("net"));
}
