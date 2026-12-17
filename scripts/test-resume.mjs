#!/usr/bin/env node
// What a tab remembers about an online match across a reload: what is stored
// when a match forms, and what is trusted when the page comes back.
//
// Run: node scripts/test-resume.mjs

import assert from "node:assert/strict";
import { MATCH_FRESH_MS, packMatch, readMatch } from "../main-site/js/match-resume.js";

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log("ok -", name);
};

const match = {
  role: "host",
  code: "BCD234",
  size: 2,
  players: [{ name: "Ann", host: true }, { name: "Bo", host: false }],
  settings: { mode: "Race", level: "Medium", hints: "3 free" },
  plan: { kind: "race", level: "M", seed: null, maxHints: 3 },
};

ok("a host round trips with its code, settings and plan", () => {
  const got = readMatch(packMatch(match, 1000), 2000);
  assert.equal(got.role, "host");
  assert.equal(got.code, "BCD234");
  assert.deepEqual(got.plan, { kind: "race", level: "M", seed: null, maxHints: 3 });
  assert.equal(got.players.length, 2);
});

ok("a guest round trips and has no plan", () => {
  const got = readMatch(packMatch({ ...match, role: "guest" }, 1000), 2000);
  assert.equal(got.role, "guest");
  assert.equal(got.plan, null);
});

ok("free for all hints (null) is kept", () => {
  const got = readMatch(packMatch({ ...match, plan: { ...match.plan, maxHints: null } }, 1000), 2000);
  assert.equal(got.plan.maxHints, null);
});

ok("older than 15 minutes is dropped", () => {
  const raw = packMatch(match, 1000);
  assert.ok(readMatch(raw, 1000 + MATCH_FRESH_MS));
  assert.equal(readMatch(raw, 1001 + MATCH_FRESH_MS), null);
});

ok("junk is dropped", () => {
  for (const raw of [null, "", "{", "[]", "3", JSON.stringify({ role: "boss", code: "BCD234", t: 1 })]) {
    assert.equal(readMatch(raw, 2000), null);
  }
  assert.equal(readMatch(packMatch({ ...match, code: "abc" }, 1000), 2000), null);
  assert.equal(readMatch(packMatch({ ...match, plan: { ...match.plan, level: "Z" } }, 1000), 2000), null);
  assert.equal(readMatch(packMatch({ ...match, plan: { ...match.plan, kind: "x" } }, 1000), 2000), null);
  assert.equal(readMatch(packMatch({ ...match, plan: { ...match.plan, maxHints: 99 } }, 1000), 2000), null);
});

ok("a plain hosted party reloads with no players or settings", () => {
  const plain = { role: "host", code: "BCD234", size: 2, players: [], settings: {}, plan: match.plan };
  const got = readMatch(packMatch(plain, 1000), 2000);
  assert.equal(got.role, "host");
  assert.deepEqual(got.players, []);
  assert.deepEqual(got.plan, { kind: "race", level: "M", seed: null, maxHints: 3 });
  assert.equal(readMatch(packMatch(plain, 1000), 1001 + MATCH_FRESH_MS), null);
});

console.log(`\n${n} passed`);
