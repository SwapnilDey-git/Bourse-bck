-- Migration 0007 — wallet-signal tables (bourse-app PLAN-wallet-signals.md, 2026-10-12).
--
-- The adjustment brief needs per-trade filters over 24h/7d/30d, long/short
-- volume per asset, an intraday P&L curve and an all-history smart-wallet flag.
-- `fill` keeps only ~50 rows per wallet and `fill_daily` has no direction or
-- size, so neither can answer those. Three new tables, all written inside the
-- worker's single ingest statement (src/lib/wallets/sql.ts INGEST_FILLS_SQL):
--
--   trade               one row per ORDER (fills summed by oid), $10k+ only
--                       (TRADE_MIN_NOTIONAL), kept 31 days
--   ticker_flow_hourly  opens/adds and closes/reductions per ticker·hour, every
--                       size, kept 35 days
--   wallet_pnl_hourly   realised P&L per wallet·hour, kept 8 days
--
-- Plus wallet_metrics.is_smart, set by derive (RECOMPUTE_METRICS_SQL).
--
-- Needs the paid Neon plan: run it only after the upgrade (the free 512 MB
-- cap was already at 509 MB on 2026-10-12). Tables start empty and fill from
-- the next sync onward; nothing is backfilled.

CREATE TABLE IF NOT EXISTS trade (
  address    TEXT NOT NULL REFERENCES wallet(address) ON DELETE CASCADE,
  oid        BIGINT NOT NULL,                 -- Hyperliquid order id
  ticker     TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('open_long','open_short','close_long','close_short')),
  leveraged  BOOLEAN NOT NULL DEFAULT TRUE,   -- refined by lev==1 at read time, same as fill
  notional   DOUBLE PRECISION NOT NULL,       -- Σ fill notional, USD
  sz         DOUBLE PRECISION NOT NULL,       -- Σ contracts; avg price = notional / sz
  closed_pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
  fills      INTEGER NOT NULL DEFAULT 1,
  first_t    TIMESTAMPTZ NOT NULL,
  last_t     TIMESTAMPTZ NOT NULL,            -- the time the UI shows and filters on
  PRIMARY KEY (address, oid, action)
);
CREATE INDEX IF NOT EXISTS trade_time_idx    ON trade (last_t DESC);
CREATE INDEX IF NOT EXISTS trade_ticker_idx  ON trade (ticker, last_t DESC);
CREATE INDEX IF NOT EXISTS trade_address_idx ON trade (address, last_t DESC);

CREATE TABLE IF NOT EXISTS ticker_flow_hourly (
  ticker          TEXT NOT NULL,
  hour            TIMESTAMPTZ NOT NULL,       -- UTC hour the fills landed in
  open_long_ntl   DOUBLE PRECISION NOT NULL DEFAULT 0,
  open_short_ntl  DOUBLE PRECISION NOT NULL DEFAULT 0,
  close_long_ntl  DOUBLE PRECISION NOT NULL DEFAULT 0,
  close_short_ntl DOUBLE PRECISION NOT NULL DEFAULT 0,
  open_long_n     INTEGER NOT NULL DEFAULT 0,
  open_short_n    INTEGER NOT NULL DEFAULT 0,
  close_long_n    INTEGER NOT NULL DEFAULT 0,
  close_short_n   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ticker, hour)
);

CREATE TABLE IF NOT EXISTS wallet_pnl_hourly (
  address TEXT NOT NULL REFERENCES wallet(address) ON DELETE CASCADE,
  hour    TIMESTAMPTZ NOT NULL,
  pnl     DOUBLE PRECISION NOT NULL DEFAULT 0,  -- Σ closed_pnl over closing fills
  closes  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (address, hour)
);
CREATE INDEX IF NOT EXISTS wallet_pnl_hourly_hour_idx ON wallet_pnl_hourly (hour);

ALTER TABLE wallet_metrics ADD COLUMN IF NOT EXISTS is_smart BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS metrics_smart_idx ON wallet_metrics (address) WHERE is_smart;

-- fill_daily is now kept forever (DAILY_RETENTION_DAYS=0) and read per wallet
-- for the P&L curve; its PK already leads with address, so no new index.
