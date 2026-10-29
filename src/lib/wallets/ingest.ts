// Shared ingestion orchestration — the ONE definition of what "sync a wallet",
// "derive a wallet's metrics", and "classify a fill for storage" mean. Used
// unchanged by the Node worker (worker/, pg Pool) and the Cloudflare Durable
// Object worker (worker-cf/, neon HTTP driver). Only the Db adapter differs
// per runtime; every loop body here is pure orchestration over the IngestDb
// interface plus the shared hl/symbols/metrics modules. Extracted so the two
// runtimes' loop logic can't drift apart again — worker-cf/src/ingestor.ts
// used to carry a byte-for-byte duplicate of worker/src/loops/*.

import * as hl from "../hl";
import { classify } from "../symbols";
import { EQUITY_META, INDEX_META } from "../symbols/table";

export type SyncTarget = { address: string; last_indexed_at: string | null };

export type FillInsert = {
  tid: number; address: string; coin: string; ticker: string;
  side: string; dir: string; leveraged: boolean; sz: number; px: number;
  notional: number; closedPnl: number; fee: number; isClose: boolean; time: number;
  // Not stored in `fill`; feed the order-level `trade` rows and the long/short
  // flow (migration 0007). startPosition is the signed size before this fill,
  // which is what splits a flip ("Long > Short") into its close and open legs.
  oid: number; startPosition: number;
};

// What a fill did to the position, as the signal views count it: opening and
// adding are both "open" (Hyperliquid labels both "Open Long"/"Open Short"),
// reducing and closing are both "close". Liquidations and ADL are closes.
export type TradeAction = "open_long" | "open_short" | "close_long" | "close_short";

// One leg of one fill. Most fills are one leg; a flip is two (close the old
// side, open the new one), split at |startPosition| contracts.
export type Contribution = {
  tid: number; oid: number; ticker: string; action: TradeAction; leveraged: boolean;
  sz: number; notional: number; closedPnl: number; isClose: boolean; time: number;
};

// One order's legs within one sync pass — the unit `trade` stores (an order
// filling across passes is summed by the upsert).
export type TradeAgg = {
  oid: number; ticker: string; action: TradeAction; leveraged: boolean;
  notional: number; sz: number; closedPnl: number; fills: number; firstMs: number; lastMs: number;
};

// One ticker × UTC hour × action — the unit `ticker_flow_hourly` stores.
export type FlowAgg = { ticker: string; hourMs: number; action: TradeAction; notional: number; n: number };

// One wallet × UTC hour of realised P&L — the unit `wallet_pnl_hourly` stores.
// Same closes as fill_daily (dir "Close …"), so the two never disagree.
export type PnlHourAgg = { hourMs: number; pnl: number; closes: number };

// Smart-wallet rule (brief item 1, plus the market-maker exclusion agreed
// 2026-10-12): all-history realised P&L and win rate, and not a wallet that
// averages more fills a day than a person trades.
export type SmartRule = { minPnl: number; minWinRate: number; maxFillsPerDay: number };

// Retain cutoffs, epoch ms. null = keep forever.
export type RetainCutoffs = {
  rawBeforeMs: number; dailyBeforeMs: number | null; tradeBeforeMs: number;
  flowBeforeMs: number; pnlHourlyBeforeMs: number;
};

// One wallet × UTC day × ticker rollup — the unit `fill_daily` stores. Every
// leaderboard metric (P&L, win rate, trade/closed counts, active span) is a sum
// or min/max over these, so the worker no longer keeps every raw fill: a market
// maker doing 5k fills/day costs one row per ticker per day instead of 5k rows
// (incident 2026-10-01: raw `fill` hit the 512 MB cap in under an hour).
export type DailyAgg = {
  day: string;      // "YYYY-MM-DD", UTC
  ticker: string;
  trades: number;
  closes: number;
  wins: number;     // closes with closed_pnl > 0
  pnl: number;      // Σ closed_pnl over closes
  firstMs: number;
  lastMs: number;
};

// What one sync pass hands the db for one wallet (see planIngest for how it's built).
export type IngestBatch = {
  address: string;
  // Raw rows to keep: the newest few (what profiles/asset tabs display) plus any
  // row at the new or old watermark ms (see `boundaryTids`).
  tail: FillInsert[];
  // Fills at exactly the previous watermark ms. They may already have been
  // counted last pass, so they're counted only if their tid is NEW to `fill` —
  // the one place raw-row dedupe is still needed.
  boundaryTids: number[];
  // Pre-aggregated fills strictly newer than the previous watermark — new by
  // construction, counted unconditionally.
  daily: DailyAgg[];
  // Same split for the signal tables: pre-aggregated legs of the new-for-certain
  // fills, plus the boundary rows' legs, which count only if their tid is new.
  trades: TradeAgg[];
  flow: FlowAgg[];
  pnlHours: PnlHourAgg[];
  boundaryLegs: Contribution[];
  // Orders below this notional (in this pass) aren't stored in `trade` unless
  // the order already has a row from an earlier pass.
  tradeMinNotional: number;
  watermark: number;
  keepRaw: number;
};

// Every write the loops need, behind one interface — implemented once per
// runtime (worker/src/db.ts on pg, worker-cf/src/db.ts on @neondatabase/serverless).
export interface IngestDb {
  upsertWallets(addresses: string[]): Promise<number>;

  // Atomically claim up to `limit` due wallets for sync, leasing them for
  // `leaseMs` so a second worker instance can't grab the same rows — the
  // multi-instance-DATA-safety half of that fix. (The other half, the shared
  // Hyperliquid rate-budget token bucket in src/lib/hl, is still process-local
  // memory — see worker/README.md's "Known limits" note before running >1
  // instance.)
  claimSyncBatch(limit: number, leaseMs: number): Promise<SyncTarget[]>;
  // ONE statement: insert `tail` raw rows, add `daily` + newly-inserted boundary
  // rows into fill_daily, and advance the wallet's watermark — atomic, so a
  // crash between steps can't double-count a fill on the retry. Then trims the
  // wallet's raw rows back to `keepRaw` (never dropping the watermark ms).
  // Returns how many fills were newly counted.
  ingestFills(batch: IngestBatch): Promise<number>;
  recordSyncSuccess(address: string, watermark: number, earliestFill: number | null): Promise<void>;
  recordSyncFailure(address: string, message: string): Promise<void>;

  // Recompute wallet_metrics (and the is_smart flag) for every wallet active
  // in the window, in SQL over fill_daily (no raw rows leave the database).
  // windowDays <= 0 means all history. Returns rows changed.
  recomputeMetrics(windowDays: number, smart: SmartRule): Promise<number>;

  refreshFreshFlags(maxAgeDays: number): Promise<number>;

  // Delete rows older than each table's cutoff (fill_daily only when its
  // cutoff isn't null). Implementations batch the large deletes so a backlog
  // can't hold one long lock.
  pruneOld(cutoffs: RetainCutoffs): Promise<number>;
}

export const DAY_MS = 86_400_000;
export const sinceWindow = (days: number): number => Date.now() - days * DAY_MS;

// ── retry/backoff policy for a wallet that keeps failing sync ───────────────
// Exponential with ~50-100% jitter, capped — a wallet that keeps failing backs
// off instead of sitting at the front of the claim queue forever (review
// finding: "a failing wallet can keep getting retried").
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 30 * 60_000;
export function nextAttemptDelay(failCount: number): number {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failCount - 1));
  return Math.floor(exp * (0.5 + Math.random() * 0.5));
}

// ── ticker classification, gated to the tracked dex's own namespace ─────────
// classify() intentionally defaults an unrecognized ticker to "equity" so the
// grid self-updates (symbols/table.ts) — sound ONLY for coins that actually
// belong to the tracked dex. userFillsByTime returns a wallet's fills across
// EVERY dex/venue it has ever touched, not just ours: a wallet that also
// trades core-dex BTC/ETH (coin "BTC", no colon) or another HIP-3 dex's coins
// would otherwise have those fills silently absorbed as "equities" (review
// finding: hardcoded/fallback classification risk). Reject anything outside
// `${dex}:` before consulting the ticker tables at all.
const warnedTickers = new Set<string>();
export function classifyForIngestion(coin: string, dex: string) {
  if (!coin.startsWith(`${dex}:`)) return null;
  const info = classify(coin);
  if (!info) return null;
  const known = info.kind === "index" ? info.ticker in INDEX_META : info.ticker in EQUITY_META;
  if (!known && !warnedTickers.has(info.ticker)) {
    warnedTickers.add(info.ticker);
    console.warn(
      `[ingest] unmapped ticker "${info.ticker}" (${coin}) defaulted to generic equity metadata — add it to src/lib/symbols/table.ts`,
    );
  }
  return info;
}

export function buildFillRows(
  address: string,
  fills: hl.Fill[],
  dex: string,
): { rows: FillInsert[]; earliest: number | null } {
  const rows: FillInsert[] = [];
  let earliest: number | null = null;
  for (const f of fills) {
    const info = classifyForIngestion(f.coin, dex);
    if (!info) continue; // drop non-equity / other-venue fills
    const sz = parseFloat(f.sz);
    const px = parseFloat(f.px);
    rows.push({
      tid: f.tid,
      address,
      coin: f.coin,
      ticker: info.ticker,
      side: f.side,
      dir: f.dir,
      leveraged: true, // all HIP-3 equities are perps; refined by lev==1 at read time
      sz,
      px,
      notional: sz * px,
      closedPnl: parseFloat(f.closedPnl || "0"),
      fee: parseFloat(f.fee || "0"),
      isClose: /^close/i.test(f.dir),
      time: f.time,
      oid: f.oid,
      startPosition: parseFloat(f.startPosition || "0"),
    });
    if (earliest === null || f.time < earliest) earliest = f.time;
  }
  return { rows, earliest };
}

// The stored watermark at full ms precision. pg hands timestamptz back as a
// Date and the neon HTTP driver as an ISO string — `new Date(x)` takes either
// (Date.parse(String(date)) used to round a Date down to the whole second).
function storedWatermark(t: SyncTarget): number | null {
  return t.last_indexed_at ? new Date(t.last_indexed_at as unknown as string | Date).getTime() : null;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const HOUR_MS = 3_600_000;
const utcHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

// A fill's legs (see Contribution). Hyperliquid's `dir` labels seen in the
// store: Open/Close Long/Short, "Long > Short" / "Short > Long" (flips),
// "Liquidated …", "Auto-Deleveraging", "Settlement". Settlement and anything
// unrecognised moves no position we can attribute, so it has no legs.
export function legsOf(r: FillInsert): Contribution[] {
  const base = { tid: r.tid, oid: r.oid, ticker: r.ticker, leveraged: r.leveraged, isClose: r.isClose, time: r.time };
  const leg = (action: TradeAction, sz: number, closedPnl: number): Contribution =>
    ({ ...base, action, sz, notional: sz * r.px, closedPnl });
  const d = r.dir.toLowerCase();
  if (d === "open long") return [leg("open_long", r.sz, r.closedPnl)];
  if (d === "open short") return [leg("open_short", r.sz, r.closedPnl)];
  if (d === "close long") return [leg("close_long", r.sz, r.closedPnl)];
  if (d === "close short") return [leg("close_short", r.sz, r.closedPnl)];
  if (d === "long > short" || d === "short > long") {
    const wasLong = d === "long > short";
    const closeSz = Math.min(r.sz, Math.abs(r.startPosition));
    const openSz = r.sz - closeSz;
    const out: Contribution[] = [];
    if (closeSz > 0) out.push(leg(wasLong ? "close_long" : "close_short", closeSz, r.closedPnl));
    if (openSz > 0) out.push(leg(wasLong ? "open_short" : "open_long", openSz, 0));
    return out;
  }
  if (d.startsWith("liquidated") || d.startsWith("auto-deleveraging")) {
    return r.startPosition === 0 ? [] : [leg(r.startPosition > 0 ? "close_long" : "close_short", r.sz, r.closedPnl)];
  }
  return [];
}

// Fold the new-for-certain rows into the three signal-table units.
export function signalAggs(rows: FillInsert[]): Pick<IngestBatch, "trades" | "flow" | "pnlHours"> {
  const trades = new Map<string, TradeAgg>();
  const flow = new Map<string, FlowAgg>();
  const pnl = new Map<number, PnlHourAgg>();
  for (const r of rows) {
    for (const l of legsOf(r)) {
      const tk = `${l.oid}|${l.action}`;
      const t = trades.get(tk);
      if (!t) {
        trades.set(tk, { oid: l.oid, ticker: l.ticker, action: l.action, leveraged: l.leveraged, notional: l.notional,
          sz: l.sz, closedPnl: l.closedPnl, fills: 1, firstMs: l.time, lastMs: l.time });
      } else {
        t.notional += l.notional; t.sz += l.sz; t.closedPnl += l.closedPnl; t.fills++;
        t.firstMs = Math.min(t.firstMs, l.time); t.lastMs = Math.max(t.lastMs, l.time);
      }
      const hourMs = utcHour(l.time);
      const fk = `${l.ticker}|${hourMs}|${l.action}`;
      const f = flow.get(fk);
      if (!f) flow.set(fk, { ticker: l.ticker, hourMs, action: l.action, notional: l.notional, n: 1 });
      else { f.notional += l.notional; f.n++; }
    }
    if (r.isClose) {
      const hourMs = utcHour(r.time);
      const p = pnl.get(hourMs);
      if (!p) pnl.set(hourMs, { hourMs, pnl: r.closedPnl, closes: 1 });
      else { p.pnl += r.closedPnl; p.closes++; }
    }
  }
  return { trades: [...trades.values()], flow: [...flow.values()], pnlHours: [...pnl.values()] };
}

// Split one pass's rows into what to count and what raw rows to keep.
// userFillsByTime's startTime is inclusive and the watermark is the previous
// pass's max fill time, so: rows newer than the watermark are new for certain,
// rows older were counted already, and rows AT the watermark ms are the only
// ambiguous ones — kept raw so the tid primary key decides (`boundaryTids`).
// Pure, so it's unit-tested without a database.
export function planIngest(
  address: string,
  rows: FillInsert[],
  prevWatermark: number | null,
  keepRaw: number,
  tradeMinNotional = 0,
): Omit<IngestBatch, "watermark"> {
  const fresh = prevWatermark === null ? rows : rows.filter((r) => r.time > prevWatermark);
  const boundary = prevWatermark === null ? [] : rows.filter((r) => r.time === prevWatermark);

  const byKey = new Map<string, DailyAgg>();
  for (const r of fresh) {
    const day = utcDay(r.time);
    const key = `${day}|${r.ticker}`;
    let a = byKey.get(key);
    if (!a) {
      a = { day, ticker: r.ticker, trades: 0, closes: 0, wins: 0, pnl: 0, firstMs: r.time, lastMs: r.time };
      byKey.set(key, a);
    }
    a.trades++;
    if (r.isClose) {
      a.closes++;
      a.pnl += r.closedPnl;
      if (r.closedPnl > 0) a.wins++;
    }
    if (r.time < a.firstMs) a.firstMs = r.time;
    if (r.time > a.lastMs) a.lastMs = r.time;
  }

  // Raw rows worth writing: the newest `keepRaw`, everything at the newest ms
  // (next pass's boundary), and the boundary rows themselves. Anything else
  // would be trimmed straight back out, so it's never inserted.
  const maxT = rows.reduce((m, r) => Math.max(m, r.time), -Infinity);
  const newest = [...rows].sort((a, b) => b.time - a.time || b.tid - a.tid).slice(0, keepRaw);
  const tail = new Map<number, FillInsert>();
  for (const r of [...newest, ...rows.filter((r) => r.time === maxT), ...boundary]) tail.set(r.tid, r);

  return {
    address, tail: [...tail.values()], boundaryTids: boundary.map((r) => r.tid), daily: [...byKey.values()],
    ...signalAggs(fresh), boundaryLegs: boundary.flatMap(legsOf), tradeMinNotional, keepRaw,
  };
}

export type SyncOpts = { dex: string; maxPages: number; backfillDays: number; keepRaw: number; tradeMinNotional: number };

// One wallet's sync pass: page userFillsByTime forward from its watermark and
// fold the new fills into fill_daily. Throws on failure — the caller
// (runSyncTick) persists success/failure so retry/backoff policy lives in one place.
export async function syncOneWallet(
  db: Pick<IngestDb, "ingestFills">,
  target: SyncTarget,
  opts: SyncOpts,
): Promise<{ inserted: number; watermark: number; earliest: number | null }> {
  const prev = storedWatermark(target);
  const start = prev ?? sinceWindow(opts.backfillDays);
  const { fills } = await hl.userFillsPaged(target.address, start, { maxPages: opts.maxPages });
  const { rows, earliest } = buildFillRows(target.address, fills, opts.dex);
  const watermark = fills.length ? Math.max(...fills.map((f) => f.time)) : Date.now();
  const inserted = rows.length
    ? await db.ingestFills({ ...planIngest(target.address, rows, prev, opts.keepRaw, opts.tradeMinNotional), watermark })
    : 0;
  return { inserted, watermark, earliest };
}

// Bounded-concurrency map — loops process a claimed batch in parallel instead
// of one wallet at a time (review finding: "sequential DB operations"). This
// bounds CONCURRENT IN-FLIGHT wallets; the actual Hyperliquid calls still
// serialize behind the shared weight budget in src/lib/hl when it's spent, so
// raising this only overlaps I/O wait, not the real request rate.
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

export type SyncWalletOutcome = { inserted: number } | { error: string };

// ── the sync tick: claim → process (bounded concurrency) → persist outcome ──
export async function runSyncTick(
  db: IngestDb,
  opts: SyncOpts & { batchSize: number; concurrency: number; leaseMs: number },
  onWalletDone?: (address: string, result: SyncWalletOutcome) => void,
): Promise<{ totalInserted: number; walletsProcessed: number }> {
  const batch = await db.claimSyncBatch(opts.batchSize, opts.leaseMs);
  let totalInserted = 0;
  await mapWithConcurrency(batch, opts.concurrency, async (t) => {
    try {
      const r = await syncOneWallet(db, t, opts);
      await db.recordSyncSuccess(t.address, r.watermark, r.earliest);
      totalInserted += r.inserted;
      onWalletDone?.(t.address, { inserted: r.inserted });
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      await db.recordSyncFailure(t.address, message);
      onWalletDone?.(t.address, { error: message });
    }
  });
  return { totalInserted, walletsProcessed: batch.length };
}

// ── the derive tick ──────────────────────────────────────────────────────────
// One set-based statement over fill_daily (the same math as deriveMetrics in
// ./metrics, written in SQL) — replaces pulling every wallet's raw fills into
// JS, which was ~all of the project's egress. The window is whole UTC days, so
// it can include up to one day more than deriveMetrics' exact-ms cutoff.
export async function runDeriveTick(
  db: Pick<IngestDb, "recomputeMetrics">,
  opts: { windowDays: number; smart: SmartRule },
): Promise<{ processed: number }> {
  return { processed: await db.recomputeMetrics(opts.windowDays, opts.smart) };
}

export async function runFreshTick(
  db: Pick<IngestDb, "refreshFreshFlags">,
  maxAgeDays: number,
): Promise<number> {
  return db.refreshFreshFlags(maxAgeDays);
}

// ── the retain tick ───────────────────────────────────────────────────────
// Each table keeps what its readers need (days; 0 = keep forever):
//   raw `fill`          — rawDays (the newest-per-wallet tail, 61 by default)
//   fill_daily          — dailyDays, kept forever by default since 2026-10-12:
//                         wallet metrics and the P&L curve use all history
//   trade               — tradeDays (the 24H/7D/30D trade filters)
//   ticker_flow_hourly  — flowDays (the 24H/7D/1M long/short card)
//   wallet_pnl_hourly   — pnlHourlyDays (the P&L chart's 1D view)
export type RetainOpts = {
  rawDays: number; dailyDays: number; tradeDays: number; flowDays: number; pnlHourlyDays: number;
};
export async function runRetainTick(
  db: Pick<IngestDb, "pruneOld">,
  opts: RetainOpts,
): Promise<number> {
  return db.pruneOld({
    rawBeforeMs: sinceWindow(opts.rawDays),
    dailyBeforeMs: opts.dailyDays > 0 ? sinceWindow(opts.dailyDays) : null,
    tradeBeforeMs: sinceWindow(opts.tradeDays),
    flowBeforeMs: sinceWindow(opts.flowDays),
    pnlHourlyBeforeMs: sinceWindow(opts.pnlHourlyDays),
  });
}
