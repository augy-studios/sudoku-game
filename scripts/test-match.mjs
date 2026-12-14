#!/usr/bin/env node
// POST /api/match's input checks and what it sends the database, with fetch
// stubbed: no network, no database.
//
// Run: node scripts/test-match.mjs

import assert from "node:assert/strict";

process.env.SUPABASE_URL = "http://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

const calls = [];
let skillReply = 0.75;
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  const args = JSON.parse(init.body);
  calls.push({ name, args });
  if (name === "sudoku_match_skill") {
    if (skillReply === "fail") return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(skillReply), { status: 200 });
  }
  return new Response(JSON.stringify({ status: "waiting", ticket: "t" }), { status: 200 });
};

const { default: handler } = await import("../main-site/api/match.js");

function call(body) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headersSent: false,
      setHeader() {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        resolve({ status: this.statusCode, data });
      },
    };
    handler({ method: "POST", body, headers: {}, socket: {} }, res);
  });
}

const KEY = "abcdefghijklmnop1234";
const ok = { client_key: KEY, size: 2, code: "abc234", name: " <b>Ann</b> ", settings: { mode: "Race", n: 3, bad: {}, "bad key": "x" } };
let passed = 0;
async function test(name, fn) {
  try {
    calls.length = 0;
    skillReply = 0.75;
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exit(1);
  }
}

await test("a search sends a clean ticket with the server's skill", async () => {
  const r = await call(ok);
  assert.equal(r.status, 200);
  const poll = calls.find((c) => c.name === "uwugames_match_poll").args;
  assert.equal(poll.p_app, "sudoku");
  assert.equal(poll.p_code, "ABC234");
  assert.equal(poll.p_skill, 0.75);
  assert.equal(poll.p_name, "bAnn/b");
  assert.deepEqual(poll.p_settings, { mode: "Race", n: 3 });
});
await test("a size above two is refused", async () => {
  assert.equal((await call({ ...ok, size: 3 })).data.error, "bad_size");
  assert.equal((await call({ ...ok, size: 1 })).data.error, "bad_size");
});
await test("a bad code, key or ticket is refused", async () => {
  assert.equal((await call({ ...ok, code: "no" })).data.error, "bad_code");
  assert.equal((await call({ ...ok, client_key: "short" })).data.error, "bad_client_key");
  assert.equal((await call({ ...ok, ticket: "nope" })).data.error, "bad_ticket");
});
await test("a skill the browser sends is ignored; a failing skill is unrated", async () => {
  skillReply = "fail";
  await call({ ...ok, skill: 1, p_skill: 1 });
  assert.equal(calls.find((c) => c.name === "uwugames_match_poll").args.p_skill, null);
});
await test("skill is only worked out when a search starts", async () => {
  await call({ ...ok, ticket: "123e4567-e89b-12d3-a456-426614174000" });
  assert.equal(calls.some((c) => c.name === "sudoku_match_skill"), false);
});
await test("cancel", async () => {
  const r = await call({ action: "cancel", client_key: KEY, ticket: "123e4567-e89b-12d3-a456-426614174000" });
  assert.equal(r.data.status, "cancelled");
  assert.equal(calls[0].name, "uwugames_match_cancel");
});

console.log(`${passed} passed`);
