#!/usr/bin/env node
// Live chat without a browser: the filter, the rate limit, the host's relay
// decisions, what a guest accepts, and that a removed guest stays refused.
//
// Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { createRelay, readRelayed } from "../main-site/js/chat-host.js";
import { Host, Guest, PROTOCOL_VERSION } from "../main-site/js/net.js";
import { getPlayerId, validPlayerId } from "../main-site/js/player-id.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "js");
let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log("ok -", name);
};

ok("cleanChat trims, collapses and caps length", () => {
  assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");
  assert.equal([...cleanChat("x".repeat(500))].length, CHAT_MAX);
  assert.equal(cleanChat("   "), null);
  assert.equal(cleanChat(42), null);
});

ok("cleanChat masks bad words and links", () => {
  assert.notEqual(cleanChat("what the fuck"), "what the fuck");
  assert.ok(!cleanChat("go to https://evil.com/x").includes("evil.com"));
  assert.equal(cleanChat("GG"), "GG");
});

ok("rate limit: 3 per 5 seconds per sender", () => {
  const r = makeRateLimit();
  assert.deepEqual([0, 1, 2, 3].map((i) => r.allow("a", 1000 + i)), [true, true, true, false]);
  assert.equal(r.allow("b", 1004), true);
  assert.equal(r.allow("a", 7000), true);
});

ok("relay: drops junk, slows a flood, passes clean text", () => {
  const relay = createRelay({ rate: makeRateLimit() });
  assert.equal(relay.handle("guest", 5).kind, "drop");
  assert.equal(relay.handle("guest", "  ").kind, "drop");
  const r = relay.handle("guest", "hello   there");
  assert.deepEqual(r, { kind: "relay", text: "hello there" });
  relay.handle("guest", "a");
  relay.handle("guest", "b");
  assert.equal(relay.handle("guest", "c").kind, "slow");
  assert.equal(relay.handle("host", "still fine").kind, "relay");
});

ok("guest accepts only host-relayed shapes, and re-cleans", () => {
  assert.equal(readRelayed({ from: "mallory", name: "x", text: "hi" }), null);
  assert.equal(readRelayed({ from: "host", name: 3, text: "hi" }), null);
  assert.deepEqual(readRelayed({ from: "host", name: "  Bob  ", text: "hi" }), { from: "host", name: "Bob", text: "hi" });
  assert.equal(readRelayed({ from: "guest", name: "A".repeat(100), text: "hi" }).name.length, 40);
});

ok("kick: guest told, link closed, peer id refused", () => {
  const banned = new Set();
  const host = new Host({ maxGuests: 1, banned });
  const sent = [];
  const link = { peer: "peer-1", send: (m) => sent.push(m), close: (o) => sent.push({ closed: o }) };
  host.links.set("peer-1", link);
  host.kick("peer-1");
  assert.deepEqual(sent, [{ type: "kicked" }, { closed: { flush: true } }]);
  assert.equal(host.links.size, 0);
  assert.ok(banned.has("peer-1"));
  assert.ok(host.banned.has("peer-1"));
});

ok("getPlayerId is stable, repaired when junk, and not the leaderboard key", () => {
  const store = new Map([["uwusudoku.clientKey", "leaderboard-key-1"]]);
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const id = getPlayerId();
  assert.ok(validPlayerId(id));
  assert.equal(getPlayerId(), id);
  assert.equal(store.get("uwugames.playerId"), id);
  assert.notEqual(id, store.get("uwusudoku.clientKey"));
  delete globalThis.localStorage;
});

{
  n++;
  console.log("ok - a junk stored player id is replaced");
  const store = new Map([["uwugames.playerId", "!!junk!!"]]);
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const { getPlayerId: fresh } = await import("../main-site/js/player-id.js?junk");
  const id = fresh();
  delete globalThis.localStorage;
  assert.ok(validPlayerId(id) && id !== "!!junk!!");
  assert.equal(store.get("uwugames.playerId"), id);
}

ok("validPlayerId rejects non-strings, short, long and bad characters", () => {
  for (const bad of [null, undefined, 42, {}, [], "short", "x".repeat(65), "has space 12345", "bad/chars-1234"]) {
    assert.equal(validPlayerId(bad), null);
  }
  assert.equal(validPlayerId("a".repeat(8)), "a".repeat(8));
  assert.equal(validPlayerId("a".repeat(64)), "a".repeat(64));
});

ok("the guest's hello carries the player id", () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const g = new Guest();
  const sent = [];
  g.link = { open: true, send: (m) => sent.push(m) };
  g.onLinkOpen(g.link);
  delete globalThis.localStorage;
  assert.equal(sent[0].type, "hello");
  assert.equal(sent[0].v, PROTOCOL_VERSION);
  assert.ok(validPlayerId(sent[0].pid));
});

// The real Host with a fake PeerJS: a kicked pid is refused under a new peer
// id before it takes a seat, and the saved list survives a host reload.
{
  const peers = [];
  globalThis.window = {
    Peer: class {
      constructor() {
        this.h = {};
        peers.push(this);
      }
      on(e, f) {
        this.h[e] = f;
      }
      once(e, f) {
        this.h[e] = f;
      }
      destroy() {}
    },
  };
  const fakeLink = (peer) => {
    const l = { peer, metadata: {}, sent: [], closed: false, h: {} };
    l.on = (e, f) => (l.h[e] = f);
    l.send = (m) => l.sent.push(m);
    l.close = () => {
      l.closed = true;
      l.h.close?.();
    };
    return l;
  };
  const arrive = (peer, link, hello) => {
    peer.h.connection(link);
    link.h.open();
    if (hello) link.h.data(hello);
  };
  const run = async (bannedPids) => {
    const host = new Host({ maxGuests: 1, bannedPids });
    const joins = [];
    host.addEventListener("join", (e) => joins.push(e.detail.id));
    await host.start("ABCDEF");
    return { host, joins, peer: peers.at(-1) };
  };
  const pid = "pid-kicked-1234";
  let { host, joins, peer } = await run(new Set());
  const g = fakeLink("peer1");
  arrive(peer, g);
  assert.deepEqual(joins, [], "no seat before the hello");
  g.h.data({ type: "hello", v: PROTOCOL_VERSION, pid });
  assert.deepEqual(joins, ["peer1"]);
  host.kick("peer1");
  const saved = JSON.stringify([...host.bannedPids]);
  assert.equal(saved, JSON.stringify([pid]));

  const back = fakeLink("peer2");
  arrive(peer, back, { type: "hello", v: PROTOCOL_VERSION, pid });
  assert.deepEqual(back.sent, [{ type: "kicked" }]);
  assert.ok(back.closed);
  assert.equal(host.links.size, 0);
  assert.deepEqual(joins, ["peer1"], "refused before taking a seat");
  const other = fakeLink("peer3");
  arrive(peer, other, { type: "hello", v: PROTOCOL_VERSION, pid: "pid-someone-else" });
  assert.deepEqual(joins, ["peer1", "peer3"]);
  host.close();

  ({ host, joins, peer } = await run(new Set(JSON.parse(saved))));
  const again = fakeLink("peer9");
  arrive(peer, again, { type: "hello", v: PROTOCOL_VERSION, pid });
  assert.deepEqual(again.sent, [{ type: "kicked" }], "bans survive a host reload on the same code");
  assert.deepEqual(joins, []);
  host.close();

  ({ host, joins, peer } = await run(new Set()));
  const fresh = fakeLink("peer10");
  arrive(peer, fresh, { type: "hello", v: PROTOCOL_VERSION, pid });
  assert.deepEqual(joins, ["peer10"], "a brand-new game starts clean");
  host.close();
  delete globalThis.window;
}

ok("chat never uses innerHTML or a server", () => {
  for (const f of ["chat.js", "chat-host.js", "chat-core.js"]) {
    const src = readFileSync(join(ROOT, f), "utf8");
    assert.ok(!/innerHTML/.test(src.replace(/\/\/.*$/gm, "")), `${f} uses innerHTML`);
    assert.ok(!/fetch\(|XMLHttpRequest/.test(src), `${f} touches the network`);
  }
});

console.log(`\n${n} passed`);
