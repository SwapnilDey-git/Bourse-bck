import { describe, expect, it } from "vitest";
import type { Fill } from "../hl";
import { allocateHood, batchDue, feeRowsFromHlFills, fromUnits, splitFee, toUnits, USD_DP } from "./index";

const fill = (over: Partial<Fill>): Fill => ({
  coin: "xyz:TSLA", px: "250.5", sz: "2", side: "B", time: 1_700_000_000_000, dir: "Open Long",
  closedPnl: "0", fee: "0.22545", hash: "0x1", oid: 1, tid: 101, startPosition: "0", crossed: true, ...over,
});

describe("units", () => {
  it("round-trips decimals and truncates past the precision", () => {
    expect(toUnits("12.34", 6)).toBe(12_340_000n);
    expect(toUnits("0.0000019", 6)).toBe(1n);
    expect(toUnits("7", 6)).toBe(7_000_000n);
    expect(fromUnits(12_340_000n, 6)).toBe("12.34");
    expect(fromUnits(5_000_000n, 6)).toBe("5");
  });
  it("rejects anything that isn't a plain non-negative decimal", () => {
    expect(() => toUnits("-1", 6)).toThrow();
    expect(() => toUnits("1e3", 6)).toThrow();
    expect(() => toUnits("", 6)).toThrow();
  });
});

describe("splitFee", () => {
  it("splits 40/40/20", () => {
    const s = splitFee(toUnits("1", USD_DP));
    expect([s.buyback, s.hood, s.treasury].map((u) => fromUnits(u, USD_DP))).toEqual(["0.4", "0.4", "0.2"]);
  });
  it("always sums back to the fee, leftovers to treasury", () => {
    for (const fee of [1n, 2n, 3n, 7n, 999_999n, 123_456_789n]) {
      const s = splitFee(fee);
      expect(s.buyback + s.hood + s.treasury).toBe(fee);
      expect(s.treasury).toBeGreaterThanOrEqual(0n);
    }
  });
});

describe("feeRowsFromHlFills", () => {
  it("keeps only builder-fee fills and maps them to ledger rows", () => {
    const rows = feeRowsFromHlFills("0xABC", [
      fill({ builderFee: "0.501" }),
      fill({ tid: 102 }),                    // no builder fee — not Bourse's
      fill({ tid: 103, builderFee: "0" }),
      fill({ tid: 104, side: "A", coin: "xyz:NVDA", px: "100", sz: "0.5", builderFee: "0.05" }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      venue: "hyperliquid", fill_ref: "101", address: "0xabc", symbol: "TSLA", market: "perp", side: "buy",
      notional: "501", fee_usd: "0.501", buyback_usd: "0.2004", hood_usd: "0.2004", treasury_usd: "0.1002",
    });
    expect(rows[1]).toMatchObject({ fill_ref: "104", symbol: "NVDA", side: "sell", notional: "50" });
  });
});

describe("allocateHood", () => {
  it("is proportional and sums to the HOOD bought exactly", () => {
    const usd = [5_000_000n, 10_000_000n, 7_330_000n];
    const out = 1_000_000_000_000_000_007n;
    const parts = allocateHood(out, usd);
    expect(parts.reduce((a, b) => a + b, 0n)).toBe(out);
    expect(parts[1]).toBeGreaterThan(parts[0]);
  });
  it("handles a single payout and an empty batch", () => {
    expect(allocateHood(42n, [1n])).toEqual([42n]);
    expect(allocateHood(42n, [])).toEqual([]);
  });
});

describe("batchDue", () => {
  const min = toUnits("50", USD_DP);
  const day = 86_400_000;
  it("waits until the queue is big or old enough", () => {
    expect(batchDue(0n, null, 0, min, day)).toBe(false);
    expect(batchDue(toUnits("12", USD_DP), 0, 1000, min, day)).toBe(false);
    expect(batchDue(toUnits("50", USD_DP), 0, 1000, min, day)).toBe(true);
    expect(batchDue(toUnits("12", USD_DP), 0, day, min, day)).toBe(true);
  });
});
