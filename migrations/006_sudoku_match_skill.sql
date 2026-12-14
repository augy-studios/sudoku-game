-- uwuSudoku: the skill online matches pair players by. Run after 005, in the
-- Supabase SQL editor. Safe to run again.
--
-- A 0 to 1 percentile (1 is best) of this browser's ranked play against every
-- browser's, or null when it has none. Called only by the API, with the
-- service role key, once when a search starts (api/_lib/skill.js).
--
-- The leaderboard keeps names, not browsers, but each row's game says which
-- browser played that side: host_key for side 0, guest_key for side 1 (set
-- when the guest first reports). So a browser's rows are the ones it played,
-- whatever name it submitted them under.
--
-- The leaderboard ranks by score, higher is better, and a score already
-- carries the level and the time and hint bonuses, so scores of different
-- levels compare. A browser is measured by the mean of its best three scores
-- (fewer if it has fewer), not its single best, so one lucky game does not
-- decide it. Made puzzles are left out, as on the main boards. A browser
-- counts as the share of browsers below it, plus half the share tied with it.
create or replace function sudoku_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with played as (
    select
      case when l.side = 0 then g.host_key else g.guest_key end as ck,
      l.score
    from sudoku_leaderboard l
    join sudoku_games g on g.id = l.game_id
    where l.mode <> 'made'
  ),
  ranked as (
    select ck, score, row_number() over (partition by ck order by score desc) as rn
    from played
    where ck is not null
  ),
  per as (
    select ck, avg(score)::float8 as m
    from ranked
    where rn <= 3
    group by ck
  ),
  me as (
    select m from per where ck = p_client_key
  )
  select
    case when not exists (select 1 from me) then null
    else (
      (select count(*) from per where m < (select m from me))
      + 0.5 * (select count(*) from per where m = (select m from me))
    )::real / (select count(*) from per)
    end;
$$;

revoke all on function sudoku_match_skill(text) from public, anon, authenticated;
grant execute on function sudoku_match_skill(text) to service_role;
