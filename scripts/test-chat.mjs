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
import { Host } from "../main-site/js/net.js";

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

ok("chat never uses innerHTML or a server", () => {
  for (const f of ["chat.js", "chat-host.js", "chat-core.js"]) {
    const src = readFileSync(join(ROOT, f), "utf8");
    assert.ok(!/innerHTML/.test(src.replace(/\/\/.*$/gm, "")), `${f} uses innerHTML`);
    assert.ok(!/fetch\(|XMLHttpRequest/.test(src), `${f} touches the network`);
  }
});

console.log(`\n${n} passed`);
