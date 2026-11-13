import { describe, expect, it } from "vitest";
import type { Fill } from "../hl";
import { referralVolumeRowsFromHlFills } from "./index";

const fill = (over: Partial<Fill>): Fill => ({
  coin: "xyz:TSLA", px: "250.5", sz: "2", side: "B", time: 1_700_000_000_000,
  dir: "Open Long", closedPnl: "0", fee: "0.22545", hash: "0x1", oid: 1,
  tid: 101, startPosition: "0", crossed: true, ...over,
});

describe("referralVolumeRowsFromHlFills", () => {
  it("counts every fill, including fills with no builder fee", () => {
    const rows = referralVolumeRowsFromHlFills("0xABC", [
      fill({ builderFee: "0.501" }),
      fill({ tid: 102, side: "A", coin: "xyz:NVDA", px: "100", sz: "0.5" }),
      fill({ tid: 103, coin: "BTC", px: "90000", sz: "1" }),
    ]);
    expect(rows).toEqual([
      { venue: "hyperliquid", fill_ref: "101", address: "0xabc", symbol: "TSLA", market: "perp", side: "buy", notional: "501", filled_at_ms: 1_700_000_000_000 },
      { venue: "hyperliquid", fill_ref: "102", address: "0xabc", symbol: "NVDA", market: "perp", side: "sell", notional: "50", filled_at_ms: 1_700_000_000_000 },
    ]);
  });

  it("drops zero-notional malformed fills", () => {
    expect(referralVolumeRowsFromHlFills("0xabc", [fill({ sz: "0" })])).toEqual([]);
  });

  it("uses the configured Bourse dex", () => {
    const rows = referralVolumeRowsFromHlFills("0xabc", [fill({ coin: "test:TSLA" })], "test");
    expect(rows[0]?.symbol).toBe("TSLA");
  });
});
