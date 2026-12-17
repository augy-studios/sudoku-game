#!/usr/bin/env node
// Who gets the guest seat: the pure decision, then the real Host with a fake
// PeerJS. A third device must never disturb the seated guest.
//
// Run: node scripts/test-seat.mjs

import assert from "node:assert/strict";
import { Host, PROTOCOL_VERSION, seatDecision } from "../main-site/js/net.js";

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log("ok -", name);
};

ok("seatDecision: single seat", () => {
  const one = { maxGuests: 1 };
  assert.equal(seatDecision({ ...one, held: [], pid: "a" }), "seat");
  assert.equal(seatDecision({ ...one, held: ["a"], pid: "a" }), "replace");
  assert.equal(seatDecision({ ...one, held: ["a"], pid: "b" }), "full");
  assert.equal(seatDecision({ ...one, held: ["a"], pid: null }), "full");
  assert.equal(seatDecision({ ...one, held: [], pid: "b", seatPid: "a" }), "seat", "not locked yet");
  assert.equal(seatDecision({ ...one, held: [], pid: "b", seatPid: "a", locked: true }), "full");
  assert.equal(seatDecision({ ...one, held: [], pid: null, seatPid: "a", locked: true }), "full");
  assert.equal(seatDecision({ ...one, held: [], pid: "a", seatPid: "a", locked: true }), "seat");
});

ok("seatDecision: several seats", () => {
  const many = { maxGuests: 3 };
  assert.equal(seatDecision({ ...many, held: ["a", "b"], pid: "c" }), "seat");
  assert.equal(seatDecision({ ...many, held: ["a", "b", "c"], pid: "d", count: 3 }), "full");
  assert.equal(seatDecision({ ...many, held: ["a", "b", "c"], pid: "b", count: 3 }), "replace");
});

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
  const arrive = (peer, link, pid) => {
    peer.h.connection(link);
    link.h.open();
    link.h.data({ type: "hello", v: PROTOCOL_VERSION, ...(pid ? { pid } : {}) });
  };
  const A = "pid-guest-aaaaaaaa";
  const B = "pid-third-bbbbbbbb";
  const start = async () => {
    const host = new Host({ maxGuests: 1 });
    const joins = [];
    host.addEventListener("join", (e) => joins.push(e.detail.id));
    await host.start("ABCDEF");
    return { host, joins, peer: peers.at(-1) };
  };

  let { host, joins, peer } = await start();
  const guestLink = fakeLink("g1");
  arrive(peer, guestLink, A);
  const third = fakeLink("t1");
  arrive(peer, third, B);
  assert.deepEqual(third.sent, [{ type: "full" }]);
  assert.ok(third.closed);
  assert.ok(!guestLink.closed, "seated guest untouched");
  assert.deepEqual([...host.links.keys()], ["g1"]);
  const noPid = fakeLink("t2");
  arrive(peer, noPid, null);
  assert.deepEqual(noPid.sent, [{ type: "full" }], "an old build is a different player");
  assert.ok(!guestLink.closed);

  const back = fakeLink("g2");
  arrive(peer, back, A);
  assert.ok(guestLink.closed, "same pid replaces its old link");
  assert.deepEqual([...host.links.keys()], ["g2"]);
  assert.deepEqual(back.sent, []);
  console.log("ok - seat held against a third device, reclaimed by the same pid");
  n++;

  // After the game started, the seat holds even while the guest is away.
  host.lockSeat();
  back.close();
  assert.equal(host.links.size, 0);
  const late = fakeLink("t3");
  arrive(peer, late, B);
  assert.deepEqual(late.sent, [{ type: "full" }]);
  assert.equal(host.links.size, 0);
  const home = fakeLink("g3");
  arrive(peer, home, A);
  assert.deepEqual([...host.links.keys()], ["g3"]);
  console.log("ok - locked seat survives a dropped link");
  n++;

  // Before any game, with nobody connected, first come first served.
  host.close();
  ({ host, joins, peer } = await start());
  arrive(peer, fakeLink("x1"), A);
  host.links.get("x1").close();
  const first = fakeLink("x2");
  arrive(peer, first, B);
  assert.deepEqual([...host.links.keys()], ["x2"]);
  console.log("ok - open seat is first come first served before a game");
  n++;

  // A reloaded host restores the seat from its saved pid.
  host.close();
  const seats = [];
  const reopened = new Host({ maxGuests: 1, seatPid: A, locked: true });
  reopened.addEventListener("seat", (e) => seats.push(e.detail.pid));
  await reopened.start("ABCDEF");
  peer = peers.at(-1);
  const thief = fakeLink("r1");
  arrive(peer, thief, B);
  assert.deepEqual(thief.sent, [{ type: "full" }]);
  const owner = fakeLink("r2");
  arrive(peer, owner, A);
  assert.deepEqual([...reopened.links.keys()], ["r2"]);
  assert.deepEqual(seats, [], "same pid is not a new seat");
  console.log("ok - restored seat keeps a third device out after a host reload");
  n++;
  host = reopened;
  ({ peer } = { peer });

  // Leaving on purpose tells the guests.
  const l = host.links.get("r2");
  host.farewell("bye");
  assert.deepEqual(l.sent.at(-1), { type: "bye" });
  assert.ok(l.closed);
  delete globalThis.window;
}

console.log(`\n${n} passed`);
