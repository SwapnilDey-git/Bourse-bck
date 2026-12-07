-- Migration 0011 — the daily Treasury → Buybacks sweep (worker/src/loops/sweep.ts).
--
-- Spot fees land whole in the Treasury wallet; trade_fee records the 40%
-- buyback share of each. Once a day the worker moves everything owed to
-- buybacks since the last sweep, in USDG, from Treasury to the Buybacks
-- wallet, and records it here.
--
--   owed = SUM(trade_fee.buyback_usd on robinhood_chain)
--        - SUM(usd_amount of this table's rows that count)
--
-- A row counts once it might have moved money ('sending', 'sent',
-- 'needs_review'), so nothing is ever sent twice. Only rows from the running
-- executor, plus 'manual' ones, count: dryrun rows on staging never hide real
-- money owed. A transfer made by hand before the sweep was switched on is
-- recorded as executor 'manual', status 'sent', so it isn't swept again.
--
-- At most one row can be unsettled ('sending' or 'needs_review') at a time:
-- while one is, the worker sends nothing more until someone checks the chain
-- and settles it by hand.

CREATE TABLE IF NOT EXISTS buyback_sweep (
  id            BIGSERIAL PRIMARY KEY,
  usd_amount    NUMERIC(20,6) NOT NULL CHECK (usd_amount > 0),
  from_address  TEXT NOT NULL,
  to_address    TEXT NOT NULL,
  executor      TEXT NOT NULL CHECK (executor IN ('dryrun', 'robinhood_chain', 'manual')),
  status        TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'needs_review')),
  tx_hash       TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS buyback_sweep_one_unsettled
  ON buyback_sweep ((true)) WHERE status IN ('sending', 'needs_review');
