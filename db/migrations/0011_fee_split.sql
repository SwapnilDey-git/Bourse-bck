-- Migration 0011 — log of fee splits (worker/src/loops/sweep.ts).
--
-- Spot fees go to the BourseFeeSplitter contract (contracts/). Once a day the
-- worker calls its split(USDG), which sends 40% to the Buybacks wallet and the
-- rest to Treasury, both fixed in the contract. Each split is one row here,
-- with the amounts from the contract's Split event.
--
-- The chain is the source of truth: anyone can call split (Blockscout's Write
-- tab, for one), and those calls aren't logged here. Calling it again is
-- always safe: it only ever sends what the contract holds, so there is
-- nothing that could be paid twice.
--
-- executor: 'robinhood_chain' a real split; 'dryrun' what a split would have
-- sent, nothing moved (tx_hash starts "dryrun:"); 'manual' one added by hand.

CREATE TABLE IF NOT EXISTS fee_split (
  id            BIGSERIAL PRIMARY KEY,
  splitter      TEXT NOT NULL,
  token         TEXT NOT NULL,
  buyback_usd   NUMERIC(20,6) NOT NULL CHECK (buyback_usd >= 0),
  treasury_usd  NUMERIC(20,6) NOT NULL CHECK (treasury_usd >= 0),
  executor      TEXT NOT NULL CHECK (executor IN ('dryrun', 'robinhood_chain', 'manual')),
  tx_hash       TEXT NOT NULL UNIQUE,
  split_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fee_split_executor_idx ON fee_split (executor, split_at DESC);
