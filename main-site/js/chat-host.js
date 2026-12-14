// The host's side of live chat, with no DOM and no network so node can test it.
// A guest sends raw text; only the host cleans, rate limits and relays it, so
// a modified client cannot skip the filter for anyone else. Names always come
// from the host's own player list, never from a message.

import { cleanChat, makeRateLimit } from "./chat-core.js";

export function createRelay({ rate = makeRateLimit() } = {}) {
  return {
    // One chat message from `id` (the host's own id for its own messages).
    // Returns { kind: "drop" }, { kind: "slow" } or { kind: "relay", text }.
    handle(id, raw) {
      if (typeof raw !== "string") return { kind: "drop" };
      const text = cleanChat(raw);
      if (text === null) return { kind: "drop" };
      if (!rate.allow(id)) return { kind: "slow" };
      return { kind: "relay", text };
    },
    forget(id) {
      rate.forget(id);
    },
  };
}

// What a guest accepts from the host: a known sender, a short name, and text
// that still passes the filter. Returns { from, name, text } or null.
export function readRelayed(message) {
  if (!message || (message.from !== "host" && message.from !== "guest")) return null;
  if (typeof message.name !== "string" || typeof message.text !== "string") return null;
  const text = cleanChat(message.text);
  if (text === null) return null;
  return { from: message.from, name: message.name.replace(/\s+/g, " ").trim().slice(0, 40) || "Player", text };
}
