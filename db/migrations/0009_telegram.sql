-- Migration 0009 — Telegram bot (Trading Product Brief §3, 2026-10-28).
--
-- The bot is another way into the same Bourse account: a user links their
-- Telegram chat once, from the app, and the bot reads their balance,
-- positions and HOOD rewards, sends alerts, and hands trades back to the app
-- to confirm. The app (bourse-app src/lib/telegram) owns every write here.
--
--   telegram_link        one Telegram chat per Bourse user (and vice versa)
--   telegram_link_token  one-time codes behind the app's "Connect Telegram"
--                        deep link (t.me/<bot>?start=<code>); only the hash
--                        is stored, like session tokens
--   telegram_alert       price alerts set from the bot; fired once, then kept
--                        for history

CREATE TABLE IF NOT EXISTS telegram_link (
  user_id         UUID PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  chat_id         BIGINT NOT NULL UNIQUE,
  username        TEXT,
  fills_seen_ms   BIGINT NOT NULL DEFAULT 0,   -- newest Hyperliquid fill already notified
  linked_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS telegram_link_token (
  token_hash  TEXT PRIMARY KEY,                -- sha256 hex of the code
  user_id     UUID NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_alert (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  symbol      TEXT NOT NULL,
  above       BOOLEAN NOT NULL,                -- fire when price >= target (true) or <= target (false)
  target      NUMERIC(20,6) NOT NULL CHECK (target > 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  fired_at    TIMESTAMPTZ,
  fired_price NUMERIC(20,6)
);
CREATE INDEX IF NOT EXISTS telegram_alert_open_idx ON telegram_alert (symbol) WHERE fired_at IS NULL;
CREATE INDEX IF NOT EXISTS telegram_alert_user_idx ON telegram_alert (user_id, created_at DESC);
