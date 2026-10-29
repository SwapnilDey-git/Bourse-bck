// Trading fee ledger and HOOD rewards — the arithmetic, kept free of I/O so it
// can be tested on its own (db/migrations/0008_rewards.sql has the tables,
// ./sql.ts the statements, worker/src/loops/rewards.ts the loop).
//
// All money is done in integer base units (BigInt) and only turned into a
// decimal string at the edge, so splits and allocations always add back up to
// the exact input: USD in micro-dollars (USDC's 6 dp), HOOD in 1e-18.

import type { Fill } from "../hl";

export const USD_DP = 6;
export const HOOD_DP = 18;

// Share of every Bourse fee (Trading Product Brief: of the 1% fee, 0.4%
// buybacks, 0.4% HOOD rewards, 0.2% treasury). Shares, not absolute rates, so
// the split still holds when a venue caps what can be charged (Hyperliquid
// builder fees max out at 0.1% on perps).
export const FEE_SHARES = { buyback: 40n, hood: 40n, treasury: 20n } as const;
const SHARE_TOTAL = FEE_SHARES.buyback + FEE_SHARES.hood + FEE_SHARES.treasury;

// "12.34" → 12340000n at 6 dp. Truncates past `dp` digits; rejects anything
// that isn't a plain non-negative decimal (venue data is checked, not trusted).
export function toUnits(value: string | number, dp: number): bigint {
  const s = typeof value === "number" ? value.toFixed(dp) : value.trim();
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`not a non-negative decimal: ${JSON.stringify(value)}`);
  const frac = (m[2] ?? "").slice(0, dp).padEnd(dp, "0");
  return BigInt(m[1]) * 10n ** BigInt(dp) + BigInt(frac || "0");
}

export function fromUnits(units: bigint, dp: number): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const base = 10n ** BigInt(dp);
  const frac = (abs % base).toString().padStart(dp, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / base}${frac ? `.${frac}` : ""}`;
}

export type FeeSplit = { fee: bigint; buyback: bigint; hood: bigint; treasury: bigint };

// Rounds the buyback and HOOD shares down and gives the treasury the leftover
// micro-dollars, so the three parts always sum to the fee exactly.
export function splitFee(fee: bigint): FeeSplit {
  const buyback = (fee * FEE_SHARES.buyback) / SHARE_TOTAL;
  const hood = (fee * FEE_SHARES.hood) / SHARE_TOTAL;
  return { fee, buyback, hood, treasury: fee - buyback - hood };
}

// One row of trade_fee, ready for RECORD_FEES_SQL (decimal strings, ms time).
export type FeeRow = {
  venue: "hyperliquid" | "robinhood_chain";
  fill_ref: string;
  address: string;
  symbol: string;
  market: "perp" | "spot";
  side: "buy" | "sell";
  notional: string;
  fee_usd: string;
  buyback_usd: string;
  hood_usd: string;
  treasury_usd: string;
  filled_at_ms: number;
};

// Hyperliquid fills → fee rows. Only fills that carry a builder fee paid
// Bourse anything; the venue's own `fee` is Hyperliquid's and isn't ours to
// split. The trading wallet is Bourse-managed, so any builder fee on it is
// Bourse's. "xyz:TSLA" → "TSLA"; HIP-3 equities are all perps.
export function feeRowsFromHlFills(address: string, fills: Fill[]): FeeRow[] {
  const rows: FeeRow[] = [];
  for (const f of fills) {
    if (!f.builderFee) continue;
    const fee = toUnits(f.builderFee, USD_DP);
    if (fee === 0n) continue;
    const s = splitFee(fee);
    const notional = (toUnits(f.px, USD_DP) * toUnits(f.sz, USD_DP)) / 10n ** BigInt(USD_DP);
    rows.push({
      venue: "hyperliquid",
      fill_ref: String(f.tid),
      address: address.toLowerCase(),
      symbol: f.coin.includes(":") ? f.coin.split(":")[1] : f.coin,
      market: "perp",
      side: f.side === "B" ? "buy" : "sell",
      notional: fromUnits(notional, USD_DP),
      fee_usd: fromUnits(s.fee, USD_DP),
      buyback_usd: fromUnits(s.buyback, USD_DP),
      hood_usd: fromUnits(s.hood, USD_DP),
      treasury_usd: fromUnits(s.treasury, USD_DP),
      filled_at_ms: f.time,
    });
  }
  return rows;
}

// Share one swap's HOOD across the payouts it covered, in proportion to each
// payout's USD. Rounds down and gives the dust to the largest payout, so the
// parts sum to hoodOut exactly and nobody is owed a fraction of a unit.
export function allocateHood(hoodOut: bigint, usdAmounts: bigint[]): bigint[] {
  const total = usdAmounts.reduce((a, b) => a + b, 0n);
  if (total === 0n) return usdAmounts.map(() => 0n);
  const parts = usdAmounts.map((u) => (hoodOut * u) / total);
  const dust = hoodOut - parts.reduce((a, b) => a + b, 0n);
  let largest = 0;
  usdAmounts.forEach((u, i) => { if (u > usdAmounts[largest]) largest = i; });
  parts[largest] += dust;
  return parts;
}

// A batch goes out once the queue is worth a swap's gas, or once the oldest
// payout has waited long enough that holding it any longer isn't fair.
export function batchDue(queuedUsd: bigint, oldestQueuedAt: number | null, now: number, minBatchUsd: bigint, maxWaitMs: number): boolean {
  if (queuedUsd <= 0n || oldestQueuedAt == null) return false;
  return queuedUsd >= minBatchUsd || now - oldestQueuedAt >= maxWaitMs;
}
