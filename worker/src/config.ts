// Worker configuration — the always-on ingestion service (ARCHITECTURE.md · Diagram B,
// lane ④). Every knob that paces the four loops against the 1200 wt/min budget
// lives here. Defaults are conservative; override via env on Railway.

function num(name: string, dflt: number): number {
  const v = process.env[name];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : dflt;
}

// An address from env, or the default. A malformed value fails at startup
// rather than sending money somewhere unintended.
function addr(name: string, dflt: `0x${string}`): `0x${string}` {
  const v = process.env[name]?.trim();
  if (!v) return dflt;
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${name} is not an address: ${JSON.stringify(v)}`);
  return v as `0x${string}`;
}

export const config = {
  // Prefer the DIRECT (unpooled) URL for the always-on worker: it's a long-lived
  // pg pool doing single-statement writes, where PgBouncer transaction-mode pooling
  // buys nothing and can trip prepared-statement edge cases. Falls back to the
  // pooled URL if only that is set (e.g. a minimal Railway env).
  databaseUrl: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "",

  // Hyperliquid — the single equity dex (trade.xyz holds >90% of equity OI).
  dex: process.env.BOURSE_DEX ?? "xyz",
  wsUrl: process.env.HL_WS_URL ?? "wss://api.hyperliquid.xyz/ws",

  // Discovery — refresh the tracked equity-coin list from perpDexs/meta this often.
  discoverRefreshMs: num("DISCOVER_REFRESH_MS", 10 * 60_000),
  // Buffer address upserts and flush in batches to keep PG writes cheap. The
  // flush is also what marks a wallet due for sync (last_trade_seen_at), so it
  // runs on the sync beat — a trade waits at most one flush to enter the queue.
  discoverFlushMs: num("DISCOVER_FLUSH_MS", 30_000),

  // Sync — the budget-dominating loop. At ~25 wt/userFills and a 1000-wt working
  // limit, the ceiling is ~40 wallet refreshes/min of quiet wallets; a wallet
  // returning thousands of fills costs more (20 + 1 per 20 fills), which the
  // hl budget books after each response and waits off. 15 wallets / 30 s = 30/min,
  // the same throughput as the 2-minute beat, but a just-traded wallet (claimed
  // first since migration 0006) waits one 30 s tick instead of up to two minutes.
  syncIntervalMs: num("SYNC_INTERVAL_MS", 30_000),
  syncBatchSize: num("SYNC_BATCH_SIZE", 15),
  // Pages drained per wallet per pass. userFillsByTime caps at 2000/page and the
  // fetch paginates FORWARD through it (verified 2026-08-27). A hyperactive wallet's
  // full 60-day backfill can span hundreds of pages — cap it so one greedy wallet
  // can't monopolize a pass; the wallet resumes from its watermark next pass.
  syncMaxPagesPerWallet: num("SYNC_MAX_PAGES", 6),
  // How many claimed wallets a sync tick processes concurrently (bounded — the
  // real network rate still serializes behind the shared hl weight budget).
  syncConcurrency: num("SYNC_CONCURRENCY", 4),
  // Lease a claimed wallet holds (claimSyncBatch) before another pass could
  // reclaim it if this one crashes mid-flight — comfortably longer than one
  // sync interval so a normal pass never lets its own claim lapse early.
  syncLeaseMs: num("SYNC_LEASE_MS", 300_000),
  // Raw `fill` rows kept per wallet — what profiles (last 40), the asset tab and
  // the fresh feed display. Everything else lives only as fill_daily rollups.
  rawFillsPerWallet: num("RAW_FILLS_PER_WALLET", 50),

  // Derive — recompute wallet_metrics over the 60-day window, one SQL statement.
  deriveIntervalMs: num("DERIVE_INTERVAL_MS", 120_000),

  // Fresh-flag — re-evaluate the <30d "fresh" set.
  freshIntervalMs: num("FRESH_INTERVAL_MS", 5 * 60_000),

  // Retain — per-table retention in days (0 = keep forever). Raw `fill` keeps
  // the old FILL_RETENTION_DAYS name as a fallback. fill_daily is kept forever
  // since 2026-10-12: wallet P&L / win rate and the P&L chart use all history
  // (brief item 1), and the dropped days can't be fetched again from
  // Hyperliquid, which only serves a wallet's newest 10k fills.
  rawRetentionDays: num("RAW_RETENTION_DAYS", num("FILL_RETENTION_DAYS", 61)),
  dailyRetentionDays: num("DAILY_RETENTION_DAYS", 0),
  tradeRetentionDays: num("TRADE_RETENTION_DAYS", 31),
  flowRetentionDays: num("FLOW_RETENTION_DAYS", 35),
  pnlHourlyRetentionDays: num("PNL_HOURLY_RETENTION_DAYS", 8),

  // Orders smaller than this aren't kept in `trade` (every signal view starts
  // at $10k). Long/short flow and hourly P&L still count every fill.
  tradeMinNotional: num("TRADE_MIN_NOTIONAL", 10_000),

  // Metrics window in days; 0 = all history in fill_daily (brief item 1).
  metricsWindowDays: num("METRICS_WINDOW_DAYS", 0),
  // Smart-wallet rule (brief item 1). maxFillsPerDay leaves out market makers:
  // 2026-10-12, the median qualifying wallet averaged 16 fills/active day and
  // the top 10% averaged 495+, up to thousands.
  smart: {
    minPnl: num("SMART_MIN_PNL", 10_000),
    minWinRate: num("SMART_MIN_WINRATE", 0.4),
    maxFillsPerDay: num("SMART_MAX_FILLS_PER_DAY", 500),
  },
  retainIntervalMs: num("RETAIN_INTERVAL_MS", 86_400_000), // DAY_MS — declared below, after this object

  // How far back a never-indexed wallet's first sync reaches. Forward-only
  // discovery warms the full 60-day window over 60 days; a one-time S3 backfill
  // (deferred open item) would make day-one complete.
  backfillDays: num("BACKFILL_DAYS", 60),

  // Optional /health HTTP endpoint (worker/src/health.ts) — off unless set.
  // Every current deploy target (.do/app.yaml, render.yaml, railway.json) runs
  // this as a headless background worker with no HTTP port, so this stays
  // opt-in rather than changing the default deploy shape.
  healthPort: process.env.HEALTH_PORT ? num("HEALTH_PORT", 0) : undefined,

  // WORKER_LOOPS=rewards runs the rewards loop alone (with REWARDS_ENABLED=1):
  // a second process for staging tests that never touches wallet ingestion, so
  // the one-writer-per-database rule for those loops holds. Unset: all loops.
  rewardsOnly: process.env.WORKER_LOOPS?.trim() === "rewards",

  // Referral accounting shares the trading-wallet fill poll with rewards but
  // is independently switchable. It records all fills, including fee-free
  // ones, after migration 0010 has been applied (checked at startup; if it's
  // missing, referrals stay off). Only fills after a wallet's attribution
  // exists are counted — earlier ones are passed by the watermark, not
  // backfilled. Enable per environment on the host, not in render.yaml /
  // .do/app.yaml, so production can't switch on before its DB is migrated.
  referrals: {
    enabled: process.env.REFERRALS_ENABLED === "1",
  },

  // Rewards (loops/rewards.ts, migration 0008). Off unless REWARDS_ENABLED=1 —
  // the tables have to exist first. The executor defaults to 'dryrun', which
  // prices payouts at Hyperliquid's HOOD mark and sends nothing.
  rewards: {
    enabled: process.env.REWARDS_ENABLED === "1",
    executor: process.env.REWARDS_EXECUTOR ?? "dryrun",
    intervalMs: num("REWARDS_INTERVAL_MS", 60_000),
    // A trader's share is paid out once it reaches this (brief: $5).
    hoodThresholdUsd: num("HOOD_THRESHOLD_USD", 5),
    // One swap buys HOOD for every queued payout, once the queue is worth
    // the gas or its oldest payout has waited this long.
    minBatchUsd: num("REWARDS_MIN_BATCH_USD", 50),
    maxWaitMs: num("REWARDS_MAX_WAIT_MS", 86_400_000),
    feeSyncMaxPages: num("REWARDS_FEE_SYNC_MAX_PAGES", 5),
    // The robinhood_chain executor (rewards/executor.ts): pays HOOD from a
    // pre-loaded rewards wallet on Robinhood Chain.
    chain: {
      wallet: (/^0x[0-9a-fA-F]{40}$/.test(process.env.REWARDS_WALLET_ADDRESS?.trim() ?? "") ? process.env.REWARDS_WALLET_ADDRESS!.trim() : null) as `0x${string}` | null,
      hoodToken: (process.env.HOOD_TOKEN?.trim() || "0x43cac729218c62210d71d66b7f0ec93990d8d8cc") as `0x${string}`, // Ondo HOODon
      rpcUrl: process.env.ROBINHOOD_RPC_URL?.trim() || "https://rpc.mainnet.chain.robinhood.com",
      turnkeyOrgId: process.env.TURNKEY_ORGANIZATION_ID?.trim() || "49863520-67a0-430a-bf32-b1bff1e076d0", // same parent org as bourse-app
    },
  },

  // Fee split (loops/sweep.ts, migration 0011, contracts/BourseFeeSplitter).
  // Off unless SWEEP_ENABLED=1. Spot fees go to the splitter contract; once a
  // day the worker calls its split(USDG), which sends 40% to Buybacks and the
  // rest to Treasury (both fixed in the contract). 'dryrun' (default) reads
  // the splitter's balance and records what a split would send; 'robinhood_chain'
  // sends the call from a plain gas wallet (SWEEP_CALLER_PRIVATE_KEY), which can
  // only trigger the split, never redirect money.
  sweep: {
    enabled: process.env.SWEEP_ENABLED === "1",
    executor: process.env.SWEEP_EXECUTOR ?? "dryrun",
    everyMs: num("SWEEP_EVERY_MS", 86_400_000),
    checkMs: num("SWEEP_CHECK_MS", 3_600_000),
    minUsd: num("SWEEP_MIN_USD", 1),
    splitter: process.env.SPLITTER_ADDRESS?.trim() ? addr("SPLITTER_ADDRESS", "0x0000000000000000000000000000000000000000") : null,
    usdg: addr("USDG_TOKEN", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"),
  },
};

export const DAY_MS = 86_400_000;
