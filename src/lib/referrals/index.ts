import type { Fill } from "../hl";
import { fromUnits, toUnits, USD_DP } from "../rewards";

export type ReferralVolumeRow = {
  venue: "hyperliquid" | "robinhood_chain";
  fill_ref: string;
  address: string;
  symbol: string;
  market: "perp" | "spot";
  side: "buy" | "sell";
  notional: string;
  filled_at_ms: number;
};

// Every execution counts, whether or not it paid a Bourse builder fee. The
// worker later joins the wallet to an attributed app user; rows for ordinary
// (non-referred) users are discarded by that SQL join.
export function referralVolumeRowsFromHlFills(address: string, fills: Fill[], dex = "xyz"): ReferralVolumeRow[] {
  return fills.flatMap((f) => {
    // The managed wallet may also be used elsewhere. Bourse only routes perps
    // on its configured HIP-3 dex, so unrelated crypto/venue fills must not be
    // credited to a referral.
    if (!f.coin.startsWith(`${dex}:`)) return [];
    const px = toUnits(f.px, USD_DP);
    const sz = toUnits(f.sz, USD_DP);
    const notional = (px * sz) / 10n ** BigInt(USD_DP);
    if (notional <= 0n) return [];
    return [{
      venue: "hyperliquid" as const,
      fill_ref: String(f.tid),
      address: address.toLowerCase(),
      symbol: f.coin.slice(dex.length + 1),
      market: "perp" as const,
      side: f.side === "B" ? "buy" as const : "sell" as const,
      notional: fromUnits(notional, USD_DP),
      filled_at_ms: f.time,
    }];
  });
}

