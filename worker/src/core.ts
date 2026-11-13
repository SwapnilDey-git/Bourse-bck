// Single bridge to the shared deep modules in ../../src/lib. IMPLEMENTATION.md §4:
// the worker "starts as a top-level worker/ dir sharing src/lib" — this file is
// the one place that reaches across, so the deep relative path lives here only and
// the loops import from "../core". The `hl` token bucket is module-level, so both
// the worker and any co-located code share ONE budget within this process — the
// single-egress-IP invariant from the architecture.

export * as hl from "../../src/lib/hl";
export { classify } from "../../src/lib/symbols";
export {
  deriveMetrics, ageDaysFrom, WINDOW_DAYS, FRESH_MAX_AGE_DAYS,
  type MetricFill,
} from "../../src/lib/wallets/metrics";
export {
  runSyncTick, runDeriveTick, runFreshTick, runRetainTick, nextAttemptDelay, classifyForIngestion, sinceWindow,
  type IngestDb, type SyncTarget, type FillInsert, type IngestBatch, type DailyAgg, type SyncOpts,
  type SyncWalletOutcome, type SmartRule, type RetainCutoffs,
} from "../../src/lib/wallets/ingest";
export {
  feeRowsFromHlFills, allocateHood, batchDue, toUnits, fromUnits, USD_DP, HOOD_DP, type FeeRow,
} from "../../src/lib/rewards";
export {
  RECORD_FEES_SQL, QUEUE_PAYOUTS_SQL, ASSIGN_PAYOUT_ADDRESSES_SQL, QUEUE_STATE_SQL, OPEN_BATCH_SQL,
  RESUMABLE_BATCHES_SQL, BATCH_PAYOUTS_SQL, FLAG_INTERRUPTED_SQL,
} from "../../src/lib/rewards/sql";
export { referralVolumeRowsFromHlFills, type ReferralVolumeRow } from "../../src/lib/referrals";
export { RECORD_REFERRAL_VOLUME_SQL } from "../../src/lib/referrals/sql";
export {
  INGEST_FILLS_SQL, TRIM_RAW_FILLS_SQL, RECOMPUTE_METRICS_SQL, PRUNE_DAILY_SQL, PRUNE_RAW_SQL,
  PRUNE_TRADE_SQL, PRUNE_FLOW_SQL, PRUNE_PNL_HOURLY_SQL, UPSERT_WALLETS_SQL, CLAIM_SYNC_BATCH_SQL, RECORD_SYNC_FAILURE_SQL,
} from "../../src/lib/wallets/sql";
