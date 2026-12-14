// What a tab remembers about an online match, so a reload can reopen it as an
// ordinary party. No DOM: multiplayer.js keeps the string in sessionStorage.

import { LEVELS } from "./levels.js";
import { isValidCode, normaliseCode } from "./net.js";

export const MATCH_KEY = "uwusudoku.onlineMatch";
export const MATCH_FRESH_MS = 15 * 60 * 1000;

// The record to store when a match forms. `plan` is the host's own options.
export function packMatch({ role, code, size, players, settings, plan }, now = Date.now()) {
  return JSON.stringify({
    role,
    code,
    size,
    players,
    settings,
    plan: role === "host" ? { kind: plan.kind, level: plan.level, maxHints: plan.maxHints } : null,
    t: now,
  });
}

// The stored record if it is whole and under 15 minutes old, otherwise null.
export function readMatch(raw, now = Date.now()) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  if (m.role !== "host" && m.role !== "guest") return null;
  if (typeof m.code !== "string" || !isValidCode(m.code) || normaliseCode(m.code) !== m.code) return null;
  if (!Number.isFinite(m.t) || now - m.t > MATCH_FRESH_MS || m.t > now + 60000) return null;
  const players = Array.isArray(m.players)
    ? m.players.slice(0, 16).map((p) => ({ name: String(p?.name ?? "").slice(0, 40), host: p?.host === true }))
    : [];
  const settings = m.settings && typeof m.settings === "object" && !Array.isArray(m.settings) ? m.settings : {};
  let plan = null;
  if (m.role === "host") {
    const p = m.plan;
    if (!p || (p.kind !== "race" && p.kind !== "coop") || !LEVELS[p.level]) return null;
    if (p.maxHints !== null && !(Number.isInteger(p.maxHints) && p.maxHints >= 0 && p.maxHints <= 81)) return null;
    plan = { kind: p.kind, level: p.level, seed: null, maxHints: p.maxHints };
  }
  return { role: m.role, code: m.code, size: Number(m.size) || 2, players, settings, plan, t: m.t };
}
