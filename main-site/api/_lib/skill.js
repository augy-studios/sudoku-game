// A browser's skill for online matches: a 0 to 1 percentile (1 is best) of
// its own ranked play in this game, or null when it has none or it cannot be
// worked out. Worked out in the database, by sudoku_match_skill
// (migrations/006_sudoku_match_skill.sql), from the games this client_key
// played that went on the leaderboard. Nothing the browser sends but its key
// is used. If the function is not there yet, the search goes on unrated.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const skill = await rpc("sudoku_match_skill", { p_client_key: clientKey });
    return typeof skill === "number" && Number.isFinite(skill) ? Math.min(1, Math.max(0, skill)) : null;
  } catch (err) {
    console.warn("sudoku_match_skill failed:", err.message);
    return null;
  }
}
