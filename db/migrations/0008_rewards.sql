-- Migration 0008 — trading fee ledger and HOOD rewards (Trading Product Brief, 2026-10-23).
--
-- Every Bourse trade pays a fee, split 40% $BOURSE buybacks, 40% the trader's
-- HOOD rewards, 20% treasury. The trader's share accrues in USD; once it
-- reaches the threshold ($5) the worker queues a payout, buys HOOD for a batch
-- of payouts in one swap and sends each trader their part.
--
--   trading_wallet     the user's own trading address (Turnkey) — fills are
--                      matched to users through it, payouts are sent to it
--   trade_fee          one row per fee-paying fill, exactly once per
--                      (venue, fill_ref) — the ledger every number derives from
--   hood_reward        per user: USD accrued toward the next payout + lifetime totals
--   hood_payout        one row per queued/sent payout
--   hood_payout_batch  one HOOD purchase covering many payouts
--   bourse_buyback     $BOURSE buybacks, recorded when executed (manual for now)
--
-- Amounts are NUMERIC, not DOUBLE PRECISION like the analytics tables: this is
-- money owed to users and has to add up to the cent. USD at 6 dp (USDC),
-- HOOD at 18 dp.
--
-- Fee rows outlive the account (user_id SET NULL) so revenue stays auditable;
-- unpaid accruals go with the account (CASCADE).

-- The app (bourse-app src/lib/tradingWallet) writes this table: it inserts the
-- row with a NULL address to claim the user's wallet setup, creates or finds
-- the Turnkey sub-org, then fills the address in. A NULL address means setup
-- is in progress (or died mid-way; the app takes a claim over after 2 min), so
-- everything here reads only rows with an address.
CREATE TABLE IF NOT EXISTS trading_wallet (
  user_id             UUID PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  address             TEXT UNIQUE,                  -- lowercased EVM address, same on Arbitrum, HL and Robinhood Chain
  turnkey_sub_org_id  TEXT,                         -- the user's Turnkey sub-organization (they sign in to it to trade)
  fees_synced_ms      BIGINT NOT NULL DEFAULT 0,    -- Hyperliquid fill watermark for the fee sync
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trade_fee (
  id            BIGSERIAL PRIMARY KEY,
  venue         TEXT NOT NULL CHECK (venue IN ('hyperliquid','robinhood_chain')),
  fill_ref      TEXT NOT NULL,                  -- HL tid, or chain tx hash + log index
  user_id       UUID REFERENCES app_user(id) ON DELETE SET NULL,
  address       TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  market        TEXT NOT NULL CHECK (market IN ('perp','spot')),
  side          TEXT NOT NULL CHECK (side IN ('buy','sell')),
  notional      NUMERIC(20,6) NOT NULL,
  fee_usd       NUMERIC(20,6) NOT NULL,         -- what the venue actually charged on Bourse's behalf
  buyback_usd   NUMERIC(20,6) NOT NULL,
  hood_usd      NUMERIC(20,6) NOT NULL,
  treasury_usd  NUMERIC(20,6) NOT NULL,
  filled_at     TIMESTAMPTZ NOT NULL,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (venue, fill_ref),
  CHECK (buyback_usd + hood_usd + treasury_usd = fee_usd)
);
CREATE INDEX IF NOT EXISTS trade_fee_user_idx ON trade_fee (user_id, filled_at DESC);

CREATE TABLE IF NOT EXISTS hood_reward (
  user_id       UUID PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  accrued_usd   NUMERIC(20,6) NOT NULL DEFAULT 0,   -- toward the next payout
  lifetime_usd  NUMERIC(20,6) NOT NULL DEFAULT 0,   -- every reward ever earned
  lifetime_hood NUMERIC(38,18) NOT NULL DEFAULT 0,  -- HOOD actually sent
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- status: pending (swap not done yet) → swapped (HOOD bought, sends under
-- way) → done. needs_review means the worker can't tell whether a transaction
-- went through (it crashed or the RPC errored mid-send) and a person has to
-- check the chain; the worker never retries those on its own.
CREATE TABLE IF NOT EXISTS hood_payout_batch (
  id            BIGSERIAL PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','swapped','done','needs_review')),
  executor      TEXT NOT NULL,                  -- 'dryrun' | 'robinhood_chain'
  usd_in        NUMERIC(20,6) NOT NULL,
  hood_out      NUMERIC(38,18),
  hood_price    NUMERIC(20,6),
  swap_tx       TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at  TIMESTAMPTZ
);

-- status: queued (waiting for a batch, or for the user to have a wallet) →
-- batched → sending → sent. needs_review as above.
CREATE TABLE IF NOT EXISTS hood_payout (
  id           BIGSERIAL PRIMARY KEY,
  user_id      UUID REFERENCES app_user(id) ON DELETE SET NULL,
  address      TEXT,                            -- filled from trading_wallet when batched
  usd_amount   NUMERIC(20,6) NOT NULL CHECK (usd_amount > 0),
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','batched','sending','sent','needs_review')),
  batch_id     BIGINT REFERENCES hood_payout_batch(id),
  hood_amount  NUMERIC(38,18),
  tx_hash      TEXT,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS hood_payout_user_idx ON hood_payout (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS hood_payout_open_idx ON hood_payout (status, created_at) WHERE status <> 'sent';

CREATE TABLE IF NOT EXISTS bourse_buyback (
  id            BIGSERIAL PRIMARY KEY,
  usd_spent     NUMERIC(20,6) NOT NULL,
  bourse_bought NUMERIC(38,18),
  tx_hash       TEXT,
  note          TEXT,
  executed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- What each pool holds: collected minus spent. Treasury has no spend table
-- yet, so its pool is everything collected.
CREATE OR REPLACE VIEW fee_pool AS
SELECT
  COALESCE((SELECT SUM(fee_usd)      FROM trade_fee), 0) AS fees_collected_usd,
  COALESCE((SELECT SUM(buyback_usd)  FROM trade_fee), 0)
    - COALESCE((SELECT SUM(usd_spent) FROM bourse_buyback), 0) AS buyback_pending_usd,
  COALESCE((SELECT SUM(treasury_usd) FROM trade_fee), 0) AS treasury_usd,
  COALESCE((SELECT SUM(hood_usd)     FROM trade_fee), 0) AS hood_earned_usd,
  COALESCE((SELECT SUM(usd_amount)   FROM hood_payout WHERE status = 'sent'), 0) AS hood_paid_usd;
