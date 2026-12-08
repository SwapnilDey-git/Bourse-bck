// The SQL behind IngestDb's storage-shaped methods, shared verbatim by both
// runtimes (worker/src/db.ts on pg, worker-cf/src/db.ts on the neon HTTP
// driver) so the fill_daily math can't drift between them. Every parameter is
// a plain number, string, number[] or JSON string, and timestamps cross the
// wire as epoch ms (to_timestamp in SQL), so neither driver's Date handling
// matters.

// $1 tail rows (JSON FillInsert[]) · $2 boundary tids · $3 DailyAgg[] (JSON)
// $4 address · $5 new watermark ms · $6 TradeAgg[] · $7 FlowAgg[] ·
// $8 PnlHourAgg[] · $9 boundary legs (Contribution[]) · $10 trade floor USD.
// One statement, so it's atomic: raw tail insert, fill_daily / trade /
// ticker_flow_hourly / wallet_pnl_hourly upserts and the watermark move commit
// together — a crash can't leave fills counted with the watermark still
// behind them. Boundary legs count only when their tid is new to `fill`, the
// same dedupe rule as fill_daily's boundary rows.
// Data-modifying CTEs run even when unreferenced; `counted` is the result.
// The flow upsert touches rows other wallets' passes also touch, so its rows
// go in (ticker, hour) order: concurrent passes then lock in the same order
// instead of deadlocking.
export const INGEST_FILLS_SQL = `
WITH ins AS (
  INSERT INTO fill (tid, address, coin, ticker, side, dir, leveraged, sz, px, notional, closed_pnl, fee, is_close, time)
  SELECT r.tid, $4, r.coin, r.ticker, r.side, r.dir, r.leveraged, r.sz, r.px, r.notional,
         r."closedPnl", r.fee, r."isClose", to_timestamp(r.time / 1000.0)
  FROM json_to_recordset($1::json) AS r(
    tid bigint, coin text, ticker text, side text, dir text, leveraged boolean, sz float8, px float8,
    notional float8, "closedPnl" float8, fee float8, "isClose" boolean, time float8)
  ON CONFLICT (tid) DO NOTHING
  RETURNING tid, ticker, time, closed_pnl, is_close
),
src AS (
  SELECT (time AT TIME ZONE 'UTC')::date AS day, ticker, 1 AS trades, is_close::int AS closes,
         (is_close AND closed_pnl > 0)::int AS wins,
         CASE WHEN is_close THEN closed_pnl ELSE 0 END AS pnl, time AS first_t, time AS last_t
  FROM ins WHERE tid = ANY($2::bigint[])
  UNION ALL
  SELECT d.day, d.ticker, d.trades, d.closes, d.wins, d.pnl,
         to_timestamp(d."firstMs" / 1000.0), to_timestamp(d."lastMs" / 1000.0)
  FROM json_to_recordset($3::json) AS d(
    day date, ticker text, trades int, closes int, wins int, pnl float8, "firstMs" float8, "lastMs" float8)
),
up AS (
  INSERT INTO fill_daily AS f (address, day, ticker, trades, closes, wins, pnl, first_t, last_t)
  SELECT $4, day, ticker, sum(trades), sum(closes), sum(wins), sum(pnl), min(first_t), max(last_t)
  FROM src GROUP BY day, ticker
  ON CONFLICT (address, day, ticker) DO UPDATE SET
    trades = f.trades + EXCLUDED.trades,
    closes = f.closes + EXCLUDED.closes,
    wins   = f.wins + EXCLUDED.wins,
    pnl    = f.pnl + EXCLUDED.pnl,
    first_t = LEAST(f.first_t, EXCLUDED.first_t),
    last_t  = GREATEST(f.last_t, EXCLUDED.last_t)
),
wm AS (
  UPDATE wallet SET last_indexed_at = to_timestamp($5 / 1000.0) WHERE address = $4
),
bl AS (
  SELECT l.* FROM json_to_recordset($9::json) AS l(
    tid bigint, oid bigint, ticker text, action text, leveraged boolean, sz float8, notional float8,
    "closedPnl" float8, "isClose" boolean, time float8)
  WHERE l.tid IN (SELECT tid FROM ins)
),
tsrc AS (
  SELECT t.oid, t.ticker, t.action, t.leveraged, t.notional, t.sz, t."closedPnl" AS closed_pnl, t.fills,
         t."firstMs" AS first_ms, t."lastMs" AS last_ms
  FROM json_to_recordset($6::json) AS t(
    oid bigint, ticker text, action text, leveraged boolean, notional float8, sz float8, "closedPnl" float8,
    fills int, "firstMs" float8, "lastMs" float8)
  UNION ALL
  SELECT oid, ticker, action, leveraged, notional, sz, "closedPnl", 1, time, time FROM bl
),
tagg AS (
  SELECT oid, action, min(ticker) AS ticker, bool_or(leveraged) AS leveraged, sum(notional) AS notional,
         sum(sz) AS sz, sum(closed_pnl) AS closed_pnl, sum(fills)::int AS fills,
         min(first_ms) AS first_ms, max(last_ms) AS last_ms
  FROM tsrc GROUP BY oid, action
),
tup AS (
  INSERT INTO trade AS t (address, oid, ticker, action, leveraged, notional, sz, closed_pnl, fills, first_t, last_t)
  SELECT $4, a.oid, a.ticker, a.action, a.leveraged, a.notional, a.sz, a.closed_pnl, a.fills,
         to_timestamp(a.first_ms / 1000.0), to_timestamp(a.last_ms / 1000.0)
  FROM tagg a
  WHERE a.notional >= $10::float8
     OR EXISTS (SELECT 1 FROM trade x WHERE x.address = $4 AND x.oid = a.oid AND x.action = a.action)
  ON CONFLICT (address, oid, action) DO UPDATE SET
    notional = t.notional + EXCLUDED.notional,
    sz = t.sz + EXCLUDED.sz,
    closed_pnl = t.closed_pnl + EXCLUDED.closed_pnl,
    fills = t.fills + EXCLUDED.fills,
    first_t = LEAST(t.first_t, EXCLUDED.first_t),
    last_t = GREATEST(t.last_t, EXCLUDED.last_t)
),
fsrc AS (
  SELECT f.ticker, f."hourMs" AS hour_ms, f.action, f.notional, f.n
  FROM json_to_recordset($7::json) AS f(ticker text, "hourMs" float8, action text, notional float8, n int)
  UNION ALL
  SELECT ticker, floor(time / 3600000) * 3600000, action, notional, 1 FROM bl
),
fup AS (
  INSERT INTO ticker_flow_hourly AS h (ticker, hour, open_long_ntl, open_short_ntl, close_long_ntl, close_short_ntl,
                                       open_long_n, open_short_n, close_long_n, close_short_n)
  SELECT ticker, to_timestamp(hour_ms / 1000.0),
         COALESCE(sum(notional) FILTER (WHERE action = 'open_long'), 0),
         COALESCE(sum(notional) FILTER (WHERE action = 'open_short'), 0),
         COALESCE(sum(notional) FILTER (WHERE action = 'close_long'), 0),
         COALESCE(sum(notional) FILTER (WHERE action = 'close_short'), 0),
         COALESCE(sum(n) FILTER (WHERE action = 'open_long'), 0),
         COALESCE(sum(n) FILTER (WHERE action = 'open_short'), 0),
         COALESCE(sum(n) FILTER (WHERE action = 'close_long'), 0),
         COALESCE(sum(n) FILTER (WHERE action = 'close_short'), 0)
  FROM fsrc GROUP BY ticker, hour_ms ORDER BY ticker, hour_ms
  ON CONFLICT (ticker, hour) DO UPDATE SET
    open_long_ntl = h.open_long_ntl + EXCLUDED.open_long_ntl,
    open_short_ntl = h.open_short_ntl + EXCLUDED.open_short_ntl,
    close_long_ntl = h.close_long_ntl + EXCLUDED.close_long_ntl,
    close_short_ntl = h.close_short_ntl + EXCLUDED.close_short_ntl,
    open_long_n = h.open_long_n + EXCLUDED.open_long_n,
    open_short_n = h.open_short_n + EXCLUDED.open_short_n,
    close_long_n = h.close_long_n + EXCLUDED.close_long_n,
    close_short_n = h.close_short_n + EXCLUDED.close_short_n
),
psrc AS (
  SELECT p."hourMs" AS hour_ms, p.pnl, p.closes
  FROM json_to_recordset($8::json) AS p("hourMs" float8, pnl float8, closes int)
  UNION ALL
  SELECT floor(time / 3600000) * 3600000, "closedPnl", 1 FROM bl WHERE "isClose"
),
pup AS (
  INSERT INTO wallet_pnl_hourly AS w (address, hour, pnl, closes)
  SELECT $4, to_timestamp(hour_ms / 1000.0), sum(pnl), sum(closes)::int FROM psrc GROUP BY hour_ms
  ON CONFLICT (address, hour) DO UPDATE SET pnl = w.pnl + EXCLUDED.pnl, closes = w.closes + EXCLUDED.closes
)
SELECT COALESCE(sum(trades), 0)::int AS counted FROM src`;

// $1 address · $2 rows to keep. Keeps the newest $2 raw rows (what profiles,
// the asset tab and the fresh feed display) and never the newest ms — that's
// the next pass's dedupe boundary (see planIngest).
export const TRIM_RAW_FILLS_SQL = `
DELETE FROM fill
WHERE address = $1
  AND time < (SELECT max(time) FROM fill WHERE address = $1)
  AND tid IN (SELECT tid FROM fill WHERE address = $1 ORDER BY time DESC, tid DESC OFFSET $2)`;

// $1 window days (<= 0 = all history, the default since 2026-10-12) ·
// $2 smart min P&L · $3 smart min win rate · $4 smart max fills per active day.
// deriveMetrics (./metrics.ts) as one set-based statement over fill_daily:
// same sums, same win-rate gate (≥20 closes over ≥30 active days), same
// active-span rounding. is_smart is brief item 1's rule (P&L and win rate,
// both over the whole window) minus wallets averaging more fills a day than a
// person trades — market makers, which otherwise pass both bars on volume.
// Only rows whose numbers actually changed are rewritten, so a quiet tick
// doesn't churn wallet_metrics or its indexes.
export const RECOMPUTE_METRICS_SQL = `
WITH m AS (
  SELECT address,
         sum(pnl) AS realized_pnl,
         sum(trades)::int AS trade_count,
         sum(closes)::int AS closed_count,
         sum(wins) AS wins,
         GREATEST(1, round(extract(epoch FROM max(last_t) - min(first_t)) / 86400))::int AS active_days
  FROM fill_daily
  WHERE $1::int <= 0 OR day >= (now() AT TIME ZONE 'UTC')::date - $1::int
  GROUP BY address
), r AS (
  SELECT m.*, CASE WHEN m.closed_count > 0 THEN m.wins::float8 / m.closed_count ELSE 0 END AS win_rate
  FROM m
)
INSERT INTO wallet_metrics AS wm
  (address, realized_pnl, win_rate, trade_count, closed_count, active_days, age_days, qualifies_winrate, is_smart, computed_at)
SELECT r.address, r.realized_pnl, r.win_rate,
       r.trade_count, r.closed_count, r.active_days,
       COALESCE(GREATEST(0, floor(extract(epoch FROM now() - w.first_hip3_trade_at) / 86400)), 0)::int,
       r.closed_count >= 20 AND r.active_days >= 30,
       r.realized_pnl >= $2::float8 AND r.win_rate >= $3::float8
         AND r.trade_count::float8 / r.active_days <= $4::float8,
       now()
FROM r JOIN wallet w USING (address)
ON CONFLICT (address) DO UPDATE SET
  realized_pnl = EXCLUDED.realized_pnl, win_rate = EXCLUDED.win_rate, trade_count = EXCLUDED.trade_count,
  closed_count = EXCLUDED.closed_count, active_days = EXCLUDED.active_days, age_days = EXCLUDED.age_days,
  qualifies_winrate = EXCLUDED.qualifies_winrate, is_smart = EXCLUDED.is_smart, computed_at = EXCLUDED.computed_at
WHERE (wm.realized_pnl, wm.win_rate, wm.trade_count, wm.closed_count, wm.active_days, wm.age_days,
       wm.qualifies_winrate, wm.is_smart)
  IS DISTINCT FROM
      (EXCLUDED.realized_pnl, EXCLUDED.win_rate, EXCLUDED.trade_count, EXCLUDED.closed_count,
       EXCLUDED.active_days, EXCLUDED.age_days, EXCLUDED.qualifies_winrate, EXCLUDED.is_smart)
RETURNING wm.address`;

// $1 cutoff ms. fill_daily is small (one row per wallet·day·ticker), so one DELETE.
export const PRUNE_DAILY_SQL = `
DELETE FROM fill_daily WHERE day < (to_timestamp($1 / 1000.0) AT TIME ZONE 'UTC')::date`;

// $1 cutoff ms · $2 batch size. The signal tables (migration 0007), batched
// like the raw prune since `trade` can hold millions of rows.
export const PRUNE_TRADE_SQL = `
DELETE FROM trade WHERE ctid IN (SELECT ctid FROM trade WHERE last_t < to_timestamp($1 / 1000.0) LIMIT $2)`;
export const PRUNE_FLOW_SQL = `
DELETE FROM ticker_flow_hourly WHERE hour < to_timestamp($1 / 1000.0)`;
export const PRUNE_PNL_HOURLY_SQL = `
DELETE FROM wallet_pnl_hourly WHERE ctid IN (SELECT ctid FROM wallet_pnl_hourly WHERE hour < to_timestamp($1 / 1000.0) LIMIT $2)`;

// $1 cutoff ms · $2 batch size. Raw rows are capped per wallet, so this only
// catches long-idle wallets' leftover tails.
export const PRUNE_RAW_SQL = `
DELETE FROM fill WHERE tid IN (SELECT tid FROM fill WHERE time < to_timestamp($1 / 1000.0) LIMIT $2)`;

// ── sync queue (migration 0006) ──────────────────────────────────────────────
// $1 addresses (text[]). Discover's flush: every address just seen in the
// trades WebSocket is marked due for CLAIM_SYNC_BATCH_SQL. last_trade_seen_at
// means "dirty since" — it's stamped only when the wallet isn't already
// waiting, so a wallet that trades every minute keeps its place in the FIFO
// instead of being pushed to the back on each trade (~180 distinct wallets
// trade per minute vs ~30 syncs/min of budget, measured 2026-10-05, so the
// dirty set is usually bigger than one tick). `inserted` (xmax = 0) is true
// only for rows this statement created, so callers can still count new wallets.
export const UPSERT_WALLETS_SQL = `
INSERT INTO wallet (address, last_trade_seen_at) SELECT unnest($1::text[]), now()
ON CONFLICT (address) DO UPDATE SET last_trade_seen_at = now()
  WHERE wallet.last_trade_seen_at IS NULL
     OR wallet.last_trade_seen_at <= COALESCE(wallet.last_synced_at, '-infinity')
RETURNING (xmax = 0) AS inserted`;

// $1 limit · $2 lease ms. Claim + lease a batch (FOR UPDATE SKIP LOCKED, so
// concurrent claimers get disjoint sets). Wallets that traded since we last
// synced them ("dirty") go first, in priority classes, then everyone else by
// when we last looked. last_synced_at is stamped at CLAIM time, before the
// fetch, so a trade landing mid-pass leaves the wallet dirty for the next tick
// instead of being cleared by this one.
//
// Why classes: more distinct wallets trade per hour (~3,450, measured
// 2026-10-05) than the 1000 wt/min budget can sync (every userFillsByTime
// call costs ≥20 wt, so ≤50 wallets/min even with no backlog), so the dirty
// set only grows and a plain FIFO left every wallet waiting hours. Dirty
// wallets are served in this order, FIFO (oldest trade first) within each:
//   0. on a leaderboard (top 500 of P&L, activity, or qualifying win rate) —
//      what /wallets and its profiles show
//   1. never indexed — new wallets; nothing about them is known until synced
//   2. fresh (<30d, the /fresh feed)
//   3. everyone else
// A wallet re-dirtied by trading again goes to the back of its class, so a
// constant trader can't hold the front.
//
// Reserved slots: a third of every batch goes to never-indexed wallets first,
// most recently seen first. Without it, class 0 never empties (≈1,500 hyperactive
// leaderboard wallets re-dirty faster than ~30/min can sync them), so class 1
// starved: by 2026-12-08 production had 144k wallets never synced, the oldest
// waiting since 10-18, and zero fresh wallets, since a wallet's age is only
// known once its fills are indexed. Newest-seen first because a wallet seen
// today is the likeliest to be under 30 days old; older backlog still drains
// through class 1 whenever the leaderboard leaves room. Same budget, same batch
// size; the leaderboard just gets two thirds of it instead of all.
export const CLAIM_SYNC_BATCH_SQL = `
WITH lb AS (
  (SELECT address FROM wallet_metrics ORDER BY realized_pnl DESC LIMIT 500)
  UNION (SELECT address FROM wallet_metrics ORDER BY trade_count DESC LIMIT 500)
  UNION (SELECT address FROM wallet_metrics WHERE qualifies_winrate ORDER BY win_rate DESC LIMIT 500)
), newbies AS (
  SELECT w.address FROM wallet w
  WHERE w.last_indexed_at IS NULL AND w.last_trade_seen_at IS NOT NULL
    AND (w.claimed_until IS NULL OR w.claimed_until <= now())
    AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= now())
  ORDER BY w.last_trade_seen_at DESC
  LIMIT ceil($1::int / 3.0)::int
  FOR UPDATE OF w SKIP LOCKED
), rest AS (
  SELECT w.address FROM wallet w
  WHERE (w.claimed_until IS NULL OR w.claimed_until <= now())
    AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= now())
    AND w.address NOT IN (SELECT address FROM newbies)
  ORDER BY CASE
             WHEN NOT COALESCE(w.last_trade_seen_at > COALESCE(w.last_synced_at, '-infinity'), false) THEN 4
             WHEN w.address IN (SELECT address FROM lb) THEN 0
             WHEN w.last_indexed_at IS NULL THEN 1
             WHEN w.is_fresh THEN 2
             ELSE 3
           END,
           CASE WHEN w.last_trade_seen_at > COALESCE(w.last_synced_at, '-infinity') THEN w.last_trade_seen_at END ASC,
           w.last_synced_at ASC NULLS FIRST
  LIMIT $1::int - (SELECT count(*) FROM newbies)
  FOR UPDATE OF w SKIP LOCKED
), due AS (
  SELECT address FROM newbies UNION ALL SELECT address FROM rest
)
UPDATE wallet SET claimed_until = now() + ($2 || ' milliseconds')::interval, last_synced_at = now()
FROM due WHERE wallet.address = due.address
RETURNING wallet.address, wallet.last_indexed_at`;

// $1 address · $2 error message. Sync failed: bump fail_count, release the
// claim, and clear last_synced_at — the claim stamped it, and leaving it would
// silently drop a just-traded wallet out of the dirty set. NULL puts it at the
// front again, gated by the backoff the caller writes to next_attempt_at.
export const RECORD_SYNC_FAILURE_SQL = `
UPDATE wallet SET fail_count = fail_count + 1, last_error = $2, claimed_until = NULL, last_synced_at = NULL
WHERE address = $1 RETURNING fail_count`;
