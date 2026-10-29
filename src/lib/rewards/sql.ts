// SQL for the fee ledger and HOOD payouts (db/migrations/0008_rewards.sql).
// Same pattern as src/lib/wallets/sql.ts: statements live here, the worker's
// db.ts binds them. Rows travel as one JSON parameter.

// $1 fee rows (FeeRow[] as JSON). Inserts each fill once — a fill seen again
// (overlapping sync windows, a retry after a crash) hits the UNIQUE and is
// skipped — and credits only the rows actually inserted to hood_reward, so a
// re-run can never pay a fee's reward twice. Returns rows inserted.
export const RECORD_FEES_SQL = `
WITH input AS (
  SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
    venue TEXT, fill_ref TEXT, address TEXT, symbol TEXT, market TEXT, side TEXT,
    notional NUMERIC, fee_usd NUMERIC, buyback_usd NUMERIC, hood_usd NUMERIC,
    treasury_usd NUMERIC, filled_at_ms BIGINT)
), ins AS (
  INSERT INTO trade_fee (venue, fill_ref, user_id, address, symbol, market, side, notional,
                         fee_usd, buyback_usd, hood_usd, treasury_usd, filled_at)
  SELECT i.venue, i.fill_ref, w.user_id, i.address, i.symbol, i.market, i.side, i.notional,
         i.fee_usd, i.buyback_usd, i.hood_usd, i.treasury_usd, to_timestamp(i.filled_at_ms / 1000.0)
  FROM input i LEFT JOIN trading_wallet w ON w.address = i.address
  ON CONFLICT (venue, fill_ref) DO NOTHING
  RETURNING user_id, hood_usd
), credit AS (
  INSERT INTO hood_reward (user_id, accrued_usd, lifetime_usd)
  SELECT user_id, SUM(hood_usd), SUM(hood_usd) FROM ins WHERE user_id IS NOT NULL GROUP BY user_id
  ON CONFLICT (user_id) DO UPDATE SET
    accrued_usd  = hood_reward.accrued_usd  + EXCLUDED.accrued_usd,
    lifetime_usd = hood_reward.lifetime_usd + EXCLUDED.lifetime_usd,
    updated_at   = now()
)
SELECT COUNT(*)::int AS inserted FROM ins`;

// $1 threshold USD. Every user whose accrual has reached it gets one payout
// for the whole accrued amount (fewer, larger transfers than $5 chunks), and
// their accrual drops by exactly that much — anything credited concurrently
// stays on the balance for next time.
export const QUEUE_PAYOUTS_SQL = `
WITH due AS (
  SELECT user_id, accrued_usd FROM hood_reward WHERE accrued_usd >= $1 FOR UPDATE
), debit AS (
  UPDATE hood_reward h SET accrued_usd = h.accrued_usd - d.accrued_usd, updated_at = now()
  FROM due d WHERE h.user_id = d.user_id
)
INSERT INTO hood_payout (user_id, usd_amount)
SELECT user_id, accrued_usd FROM due
RETURNING id`;

// Queued payouts pick up their destination once the user has a wallet.
export const ASSIGN_PAYOUT_ADDRESSES_SQL = `
UPDATE hood_payout p SET address = w.address
FROM trading_wallet w
WHERE p.status = 'queued' AND p.address IS NULL AND w.user_id = p.user_id AND w.address IS NOT NULL`;

export const QUEUE_STATE_SQL = `
SELECT COALESCE(SUM(usd_amount), 0)::text AS usd, MIN(created_at) AS oldest
FROM hood_payout WHERE status = 'queued' AND address IS NOT NULL`;

// $1 executor name. Opens a batch over every sendable queued payout, in one
// statement so two workers can't claim the same payouts (SKIP LOCKED). Returns
// nothing when the queue emptied in between.
export const OPEN_BATCH_SQL = `
WITH claim AS (
  SELECT id, usd_amount FROM hood_payout
  WHERE status = 'queued' AND address IS NOT NULL
  ORDER BY id FOR UPDATE SKIP LOCKED
), batch AS (
  INSERT INTO hood_payout_batch (executor, usd_in)
  SELECT $1, SUM(usd_amount) FROM claim HAVING COUNT(*) > 0
  RETURNING id, usd_in
), mark AS (
  UPDATE hood_payout p SET status = 'batched', batch_id = b.id
  FROM batch b, claim c WHERE p.id = c.id
)
SELECT id, usd_in::text AS usd_in FROM batch`;

// Batches the worker should pick up: swapped ones still have payouts to send.
export const RESUMABLE_BATCHES_SQL = `
SELECT id, executor, hood_out::text AS hood_out
FROM hood_payout_batch WHERE status = 'swapped' ORDER BY id`;

export const BATCH_PAYOUTS_SQL = `
SELECT id, address, usd_amount::text AS usd, hood_amount::text AS hood, status
FROM hood_payout WHERE batch_id = $1 ORDER BY id`;

// On startup: anything a previous process left mid-transaction can't be told
// apart from "sent but not recorded", so a person checks the chain.
export const FLAG_INTERRUPTED_SQL = `
WITH b AS (
  UPDATE hood_payout_batch SET status = 'needs_review', error = 'worker stopped mid-swap'
  WHERE status = 'pending' RETURNING id
), p AS (
  UPDATE hood_payout SET status = 'needs_review', error = 'worker stopped mid-send'
  WHERE status = 'sending' RETURNING id
)
SELECT (SELECT COUNT(*) FROM b)::int AS batches, (SELECT COUNT(*) FROM p)::int AS payouts`;
