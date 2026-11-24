-- Migration 0010 — user referral codes, immutable new-account attribution,
-- and verified referred trading volume.
--
-- A user owns at most one permanent code. A newly-created account can be
-- attributed once; later links never overwrite it. Referral volume is kept
-- separately from the fee ledger because fee-free executions still count.
-- Deleting either account removes the attribution and its volume events.

CREATE TABLE referral_code (
  user_id     UUID PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  code        TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{12}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE referral_attribution (
  referred_user_id  UUID PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  referrer_user_id  UUID NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  code              TEXT NOT NULL REFERENCES referral_code(code) ON DELETE CASCADE,
  attributed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (referred_user_id <> referrer_user_id)
);
CREATE INDEX referral_attribution_referrer_idx
  ON referral_attribution (referrer_user_id, attributed_at DESC);

CREATE TABLE referral_volume_event (
  venue             TEXT NOT NULL CHECK (venue IN ('hyperliquid','robinhood_chain')),
  fill_ref          TEXT NOT NULL,
  referred_user_id  UUID NOT NULL REFERENCES referral_attribution(referred_user_id) ON DELETE CASCADE,
  symbol            TEXT NOT NULL,
  market            TEXT NOT NULL CHECK (market IN ('perp','spot')),
  side              TEXT NOT NULL CHECK (side IN ('buy','sell')),
  notional          NUMERIC(30,6) NOT NULL CHECK (notional >= 0),
  filled_at         TIMESTAMPTZ NOT NULL,
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (venue, fill_ref)
);
CREATE INDEX referral_volume_referred_time_idx
  ON referral_volume_event (referred_user_id, filled_at DESC);

-- Kept separate from the rewards fee watermark so enabling either feature
-- later cannot make the other skip historical fills.
ALTER TABLE trading_wallet
  ADD COLUMN referrals_synced_ms BIGINT NOT NULL DEFAULT 0;

