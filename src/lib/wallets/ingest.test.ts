import { describe, it, expect, vi, beforeEach } from "vitest";
import * as hlModule from "../hl";
import {
  classifyForIngestion,
  nextAttemptDelay,
  mapWithConcurrency,
  runSyncTick,
  runDeriveTick,
  runFreshTick,
  planIngest,
  legsOf,
  signalAggs,
  runRetainTick,
  type FillInsert,
  type IngestDb,
  type SyncTarget,
} from "./ingest";

describe("classifyForIngestion", () => {
  it("accepts a known ticker in the tracked dex namespace", () => {
    const info = classifyForIngestion("xyz:NVDA", "xyz");
    expect(info?.ticker).toBe("NVDA");
  });

  it("rejects a coin outside the tracked dex namespace (core-dex crypto)", () => {
    // A wallet's userFillsByTime can return fills from ANY dex it has traded
    // on, e.g. bare "BTC" from Hyperliquid's core dex — this must never be
    // absorbed as a Bourse "equity" fill just because "BTC" isn't excluded.
    expect(classifyForIngestion("BTC", "xyz")).toBeNull();
  });

  it("rejects a coin belonging to a different HIP-3 dex", () => {
    expect(classifyForIngestion("otherdex:NVDA", "xyz")).toBeNull();
  });

  it("rejects an explicitly excluded ticker within the tracked dex", () => {
    expect(classifyForIngestion("xyz:GOLD", "xyz")).toBeNull();
  });

  it("still defaults an unmapped-but-in-namespace ticker to generic equity metadata", () => {
    const info = classifyForIngestion("xyz:SOMENEWTICKER", "xyz");
    expect(info).toEqual({ coin: "xyz:SOMENEWTICKER", ticker: "SOMENEWTICKER", name: "SOMENEWTICKER", sector: "Equity", kind: "equity" });
  });
});

describe("nextAttemptDelay", () => {
  it("grows with fail count and stays capped", () => {
    const d1 = nextAttemptDelay(1);
    const d5 = nextAttemptDelay(5);
    const d20 = nextAttemptDelay(20);
    expect(d1).toBeGreaterThan(0);
    expect(d5).toBeGreaterThan(d1 / 2); // jitter makes exact ordering noisy, but scale should grow
    expect(d20).toBeLessThanOrEqual(30 * 60_000);
  });
});

describe("mapWithConcurrency", () => {
  it("processes every item exactly once, preserving result order", async () => {
    const items = [1, 2, 3, 4, 5];
    const seen: number[] = [];
    const results = await mapWithConcurrency(items, 2, async (n) => {
      seen.push(n);
      await new Promise((r) => setTimeout(r, n % 2 === 0 ? 1 : 0));
      return n * 10;
    });
    expect(results).toEqual([10, 20, 30, 40, 50]);
    expect(seen.sort()).toEqual(items);
  });

  it("never exceeds the concurrency limit", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    });
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });
});

function fakeDb(overrides: Partial<IngestDb> = {}): IngestDb {
  return {
    upsertWallets: vi.fn().mockResolvedValue(0),
    claimSyncBatch: vi.fn().mockResolvedValue([]),
    ingestFills: vi.fn().mockResolvedValue(0),
    recordSyncSuccess: vi.fn().mockResolvedValue(undefined),
    recordSyncFailure: vi.fn().mockResolvedValue(undefined),
    recomputeMetrics: vi.fn().mockResolvedValue(0),
    refreshFreshFlags: vi.fn().mockResolvedValue(0),
    pruneOld: vi.fn().mockResolvedValue(0),
    ...overrides,
  };
}

describe("runSyncTick", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("records success and inserts fills for a wallet that syncs cleanly", async () => {
    const target: SyncTarget = { address: "0xabc", last_indexed_at: null };
    vi.spyOn(hlModule, "userFillsPaged").mockResolvedValue({
      fills: [
        { coin: "xyz:NVDA", px: "100", sz: "2", side: "B", time: 1000, dir: "Open Long", closedPnl: "0", fee: "0", hash: "h", oid: 1, tid: 1, startPosition: "0", crossed: true },
      ],
      drained: true,
    });
    const db = fakeDb({
      claimSyncBatch: vi.fn().mockResolvedValue([target]),
      ingestFills: vi.fn().mockResolvedValue(1),
    });

    const outcomes: Record<string, unknown> = {};
    const result = await runSyncTick(
      db,
      { dex: "xyz", maxPages: 6, backfillDays: 60, keepRaw: 50, tradeMinNotional: 10_000, batchSize: 15, concurrency: 4, leaseMs: 120_000 },
      (address, outcome) => { outcomes[address] = outcome; },
    );

    expect(result.totalInserted).toBe(1);
    expect(result.walletsProcessed).toBe(1);
    expect(db.recordSyncSuccess).toHaveBeenCalledWith("0xabc", 1000, 1000);
    expect(db.ingestFills).toHaveBeenCalledWith(
      expect.objectContaining({ address: "0xabc", watermark: 1000, keepRaw: 50, boundaryTids: [] }),
    );
    expect(db.recordSyncFailure).not.toHaveBeenCalled();
    expect(outcomes["0xabc"]).toEqual({ inserted: 1 });
  });

  it("records failure (not success) when a wallet's hl call throws", async () => {
    const target: SyncTarget = { address: "0xdead", last_indexed_at: null };
    vi.spyOn(hlModule, "userFillsPaged").mockRejectedValue(new Error("HL 500"));
    const db = fakeDb({ claimSyncBatch: vi.fn().mockResolvedValue([target]) });

    const result = await runSyncTick(db, { dex: "xyz", maxPages: 6, backfillDays: 60, keepRaw: 50, tradeMinNotional: 10_000, batchSize: 15, concurrency: 4, leaseMs: 120_000 });

    expect(result.totalInserted).toBe(0);
    expect(db.recordSyncFailure).toHaveBeenCalledWith("0xdead", "HL 500");
    expect(db.recordSyncSuccess).not.toHaveBeenCalled();
  });
});

describe("runDeriveTick", () => {
  it("delegates the whole window to one recomputeMetrics call", async () => {
    const db = fakeDb({ recomputeMetrics: vi.fn().mockResolvedValue(7) });
    const smart = { minPnl: 10_000, minWinRate: 0.4, maxFillsPerDay: 500 };
    await expect(runDeriveTick(db, { windowDays: 0, smart })).resolves.toEqual({ processed: 7 });
    expect(db.recomputeMetrics).toHaveBeenCalledWith(0, smart);
  });
});

const DAY = 86_400_000;
function fill(tid: number, time: number, extra: Partial<FillInsert> = {}): FillInsert {
  return {
    tid, address: "0xabc", coin: "xyz:NVDA", ticker: "NVDA", side: "B", dir: "Open Long", leveraged: true,
    sz: 1, px: 100, notional: 100, closedPnl: 0, fee: 0, isClose: false, time, oid: tid, startPosition: 0, ...extra,
  };
}

describe("planIngest", () => {
  it("counts every row on a first sync and rolls them up per UTC day x ticker", () => {
    const rows = [
      fill(1, 10 * DAY + 1),
      fill(2, 10 * DAY + 2, { isClose: true, dir: "Close Long", closedPnl: 5 }),
      fill(3, 10 * DAY + 3, { isClose: true, dir: "Close Long", closedPnl: -2 }),
      fill(4, 11 * DAY + 1, { ticker: "TSLA", coin: "xyz:TSLA" }),
    ];
    const plan = planIngest("0xabc", rows, null, 50);
    expect(plan.boundaryTids).toEqual([]);
    const nvda = plan.daily.find((d) => d.ticker === "NVDA")!;
    expect(nvda).toMatchObject({ day: "1970-01-11", trades: 3, closes: 2, wins: 1, pnl: 3, firstMs: 10 * DAY + 1, lastMs: 10 * DAY + 3 });
    expect(plan.daily.find((d) => d.ticker === "TSLA")).toMatchObject({ day: "1970-01-12", trades: 1 });
  });

  it("skips rows older than the watermark and leaves rows AT it to raw-row dedupe", () => {
    const wm = 5_000;
    const rows = [fill(1, 4_000), fill(2, wm), fill(3, wm), fill(4, 6_000)];
    const plan = planIngest("0xabc", rows, wm, 50);
    expect(plan.daily.reduce((s, d) => s + d.trades, 0)).toBe(1); // only tid 4 is new for certain
    expect(plan.boundaryTids.sort()).toEqual([2, 3]);
    expect(plan.tail.map((r) => r.tid)).toEqual(expect.arrayContaining([2, 3, 4]));
  });

  it("keeps only the newest keepRaw rows raw, plus every row at the newest ms", () => {
    const rows = [fill(1, 1_000), fill(2, 2_000), fill(3, 3_000), fill(4, 3_000)];
    const plan = planIngest("0xabc", rows, null, 1);
    expect(plan.tail.map((r) => r.tid).sort()).toEqual([3, 4]);
    expect(plan.daily.reduce((s, d) => s + d.trades, 0)).toBe(4); // all still counted
  });
});

describe("runFreshTick", () => {
  it("delegates straight to refreshFreshFlags", async () => {
    const db = fakeDb({ refreshFreshFlags: vi.fn().mockResolvedValue(3) });
    await expect(runFreshTick(db, 30)).resolves.toBe(3);
    expect(db.refreshFreshFlags).toHaveBeenCalledWith(30);
  });
});

describe("legsOf", () => {
  it("maps plain opens and closes to one leg each", () => {
    expect(legsOf(fill(1, 1, { dir: "Open Long" })).map((l) => l.action)).toEqual(["open_long"]);
    expect(legsOf(fill(1, 1, { dir: "Close Short" })).map((l) => l.action)).toEqual(["close_short"]);
  });

  it("splits a flip into its close and open legs at |startPosition|", () => {
    // Long 3 → short 2: sells 5, closing 3 long and opening 2 short.
    const legs = legsOf(fill(1, 1, { dir: "Long > Short", sz: 5, px: 10, startPosition: 3, closedPnl: 7 }));
    expect(legs).toEqual([
      expect.objectContaining({ action: "close_long", sz: 3, notional: 30, closedPnl: 7 }),
      expect.objectContaining({ action: "open_short", sz: 2, notional: 20, closedPnl: 0 }),
    ]);
  });

  it("treats liquidations and ADL as closes of the side held, and skips settlement", () => {
    expect(legsOf(fill(1, 1, { dir: "Liquidated Isolated Short", startPosition: -4 }))[0].action).toBe("close_short");
    expect(legsOf(fill(1, 1, { dir: "Auto-Deleveraging", startPosition: 2 }))[0].action).toBe("close_long");
    expect(legsOf(fill(1, 1, { dir: "Settlement" }))).toEqual([]);
  });
});

describe("signalAggs", () => {
  it("sums an order's fills into one trade, and buckets flow and P&L by UTC hour", () => {
    const H = 3_600_000;
    const rows = [
      fill(1, 5 * H + 10, { oid: 9, notional: 6_000, sz: 60, px: 100 }),
      fill(2, 5 * H + 20, { oid: 9, notional: 6_000, sz: 60, px: 100 }),
      fill(3, 6 * H + 1, { oid: 10, dir: "Close Long", isClose: true, closedPnl: 40, sz: 1, px: 100 }),
    ];
    const { trades, flow, pnlHours } = signalAggs(rows);
    expect(trades.find((t) => t.oid === 9)).toMatchObject({ action: "open_long", notional: 12_000, sz: 120, fills: 2, firstMs: 5 * H + 10, lastMs: 5 * H + 20 });
    expect(flow).toEqual(expect.arrayContaining([
      { ticker: "NVDA", hourMs: 5 * H, action: "open_long", notional: 12_000, n: 2 },
      { ticker: "NVDA", hourMs: 6 * H, action: "close_long", notional: 100, n: 1 },
    ]));
    expect(pnlHours).toEqual([{ hourMs: 6 * H, pnl: 40, closes: 1 }]);
  });

  it("counts only new-for-certain rows; boundary rows travel as legs for the tid check", () => {
    const wm = 5_000;
    const plan = planIngest("0xabc", [fill(1, wm), fill(2, 6_000)], wm, 50, 10_000);
    expect(plan.trades.map((t) => t.oid)).toEqual([2]);
    expect(plan.boundaryLegs.map((l) => l.tid)).toEqual([1]);
    expect(plan.tradeMinNotional).toBe(10_000);
  });
});

describe("runRetainTick", () => {
  it("keeps fill_daily forever when its retention is 0", async () => {
    const db = fakeDb();
    await runRetainTick(db, { rawDays: 61, dailyDays: 0, tradeDays: 31, flowDays: 35, pnlHourlyDays: 8 });
    expect(db.pruneOld).toHaveBeenCalledWith(expect.objectContaining({ dailyBeforeMs: null }));
  });
});
