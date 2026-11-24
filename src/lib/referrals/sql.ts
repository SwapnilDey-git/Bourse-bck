// $1 ReferralVolumeRow[] as JSON. Only attributed Bourse trading wallets make
// it through the joins. The venue fill id makes inclusive polling and retries
// idempotent.
export const RECORD_REFERRAL_VOLUME_SQL = `
WITH input AS (
  SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
    venue TEXT, fill_ref TEXT, address TEXT, symbol TEXT, market TEXT, side TEXT,
    notional NUMERIC, filled_at_ms BIGINT)
)
INSERT INTO referral_volume_event
  (venue, fill_ref, referred_user_id, symbol, market, side, notional, filled_at)
SELECT i.venue, i.fill_ref, w.user_id, i.symbol, i.market, i.side, i.notional,
       to_timestamp(i.filled_at_ms / 1000.0)
FROM input i
JOIN trading_wallet w ON w.address = i.address
JOIN referral_attribution a ON a.referred_user_id = w.user_id
ON CONFLICT (venue, fill_ref) DO NOTHING`;

