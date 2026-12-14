# uwuSudoku

Sudoku from Easy to Expert, alone, on today's daily puzzle, or with someone
on another device, best on the same network, racing on the same puzzle or solving one board
together. Every game has a seed that can be copied and played again, ends
with an instant replay that can be shared as a link, and can go on a
leaderboard.

Live at <https://sudoku.uwuapps.org>. A PWA: once opened, it plays offline.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its leaderboard API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `sudoku_*` tables | The shared uwuapps Supabase project |
| Network games | Browser to browser over WebRTC. PeerJS's public broker introduces the two devices. When they cannot reach each other directly, the guest retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

There is nothing on the VPS.

**Privacy.** PeerJS's broker sees both devices' IP addresses while it pairs
them. When the relay is used, Cloudflare also sees both IP addresses and how
much traffic passes, never the moves: the data channel is DTLS encrypted end
to end.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the engine tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-theme.md`,
`uwuapps-retrofit-theme.md`, `uwuapps-retrofit-time-mode.md`,
`update-bar-spec.md`, `STUN-p2p-spec.md` and `CFTURN-p2p-spec.md`, the relay
fallback on top of the STUN one. `main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project. Each is safe to run again. Never
   edit one that has been run; a change is a new numbered file.
   `001` drops the old site's `sudoku_scores` table: its scores were
   whatever the browser sent, so none carry over.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` and
   `DAILY_SECRET`, and for the relay `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` (a key made under **Realtime > TURN Server** in the
   Cloudflare dashboard; best as team-level shared variables linked to each
   project).
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard.
4. Add the domain `sudoku.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still works in full; the API answers
`not_configured` and every game says it is not scored. Without
`DAILY_SECRET` the daily puzzle says it is not set up yet. Without the
Cloudflare ones, `/api/turn` answers 503 and network games stay STUN only,
exactly as before the relay.

## Online matches

"Find a match" (Network, beside Host and Join) pairs a player with a stranger
who is searching too, then plays over the normal peer-to-peer pairing (STUN,
then the relay). One queue is shared by every uwuapps game
(`migrations/005_uwugames_matchmaking.sql`); this game's side is
`main-site/api/match.js` (app `sudoku`, two players) and `main-site/js/matchmaking.js`. A search
polls `/api/match` every 2 seconds. Players are matched by skill first: a
window of 0.1 around the searcher's skill that widens with the wait, until
after 30 seconds anyone matches. The longest-waiting player hosts, with their
own options (race or co-op, level, free hints; the puzzle is picked by the
server), shown to the other on "Match found". A race is ranked as usual. The
host gives up after 30 seconds if nobody joins; a guest retries a host that is
not registered yet for about 20 seconds; both can then "Search again".

When a player reloads during an online match, the tab remembers it in
sessionStorage (`uwusudoku.onlineMatch`, `main-site/js/match-resume.js`) for 15
minutes, until the party is left, cancelled or ended. On reload the host reopens
the same code, with the same options, as an ordinary party (no search, no
auto-start; the host starts it by hand, and the stored personal host code is
left alone), and a guest rejoins that code with the same retry as above. A game
in progress is not restored: the reload lands in the lobby.

Skill is a 0 to 1 percentile (1 best) from `sudoku_match_skill`
(`migrations/006_sudoku_match_skill.sql`): the mean of the browser's best three
leaderboard scores (rows tied to its client key through each game's
host_key/guest_key, made puzzles left out) against every browser's. Higher
score is better here, and a score already includes level and time. No history
means unrated (0.5). If 006 is not applied the API falls back to unrated.

By hand: run 005 then 006 in Supabase, and add a Vercel Firewall rule for
`/api/match`, keyed by IP, 120 requests per 60 seconds, action Deny.

## Live chat

Network games (race and co-op, hosted by code or found as an online match) have
a chat button once the other device is connected. Messages go over the game's
own peer-to-peer connection, relayed by the host, and are never sent to or
stored on a server; they are gone when the game ends. Text is up to 140
characters and goes through the GFTV word filter (the same lists as
links.gftv.asia, `main-site/js/chat-core.js`), links are masked, and there are
one-tap quick reactions. The host cleans and rate limits (3 messages per 5
seconds per player) and names each line from its own player list. Each player
can mute the other on their own device, and turn chat off for the whole device
in Settings (or "Turn chat off" in the panel): nothing is sent and incoming
chat is dropped, while a host still relays for others. The host can remove a
player ("Remove" in the chat panel): they are told, disconnected and refused for
the rest of the session. `scripts/test-chat.mjs` covers the filter, rate limit,
relay and removal.

Kicks also use a hidden random per-browser id (`js/player-id.js`), so a reload
doesn't get round them; the id isn't the leaderboard key and never leaves the
game connection.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only games whose direct path failed use it, at about
80 MB per relayed guest-hour. Watch usage under **Realtime** in the
Cloudflare dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way games fall back to STUN only. Credentials already handed out keep
working until their 4 hour TTL ends, unless the key is deleted.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads works offline
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-engine.mjs       # puzzles, the move log, replays, scores
node scripts/test-chat.mjs         # chat filter, rate limit, host relay, removal
node scripts/test-resume.mjs       # reopening an online match after a reload
node scripts/test-verify.mjs       # the API's game check, without a database
```

**If you change `js/sudoku.js`, `js/seed.js`, `js/levels.js`,
`js/record.js` or `js/score.js`,** seeds can start making different
puzzles, and games played on the old build stop verifying: the API replays
every game with the code it has now. `test-engine.mjs` pins two seeds'
puzzles so this cannot happen by accident. Deploy such changes when a few
failed submissions from open tabs are acceptable, and know that every seed
and replay link already shared changes with them.

## Still to do by hand

- Retake `main-site/images/screenshot_1.png` (1080 by 2340) and
  `screenshot_2.png` (1920 by 1080). They show the old site, and the
  manifest offers them to install prompts.
