// Bourse Stage-2 worker — the always-on ingestion service (ARCHITECTURE.md · Diagram B).
// Runs the five loops behind one process / one egress IP / one shared hl token bucket:
//   discover (trades WS → wallet universe) · sync (userFills → fill) ·
//   derive (fill → wallet_metrics) · fresh-flag (<30d set) · retain (prune old fill rows).
// The browser and the Vercel Read API never run any of this — they only read the
// Postgres this fills. Schema is applied out-of-band (db/schema.sql); the worker
// assumes the tables exist and fails loudly if DATABASE_URL is missing.

import { config } from "./config";
import { pool } from "./db";
import { startDiscover, stopDiscover } from "./loops/discover";
import { startSync, stopSync } from "./loops/sync";
import { startDerive, stopDerive } from "./loops/derive";
import { startFresh, stopFresh } from "./loops/fresh";
import { startRetain, stopRetain } from "./loops/retain";
import { startRewards, stopRewards } from "./loops/rewards";
import { startSweep, stopSweep } from "./loops/sweep";
import { startHeartbeatLog, stopHeartbeatLog, startHealthServer, stopHealthServer } from "./health";

async function main() {
  if (!config.databaseUrl) {
    console.error("FATAL: DATABASE_URL is not set — the worker has nowhere to write.");
    process.exit(1);
  }

  // Fail fast if the schema hasn't been applied.
  try {
    await pool.query("SELECT 1 FROM wallet LIMIT 1");
  } catch {
    console.error("FATAL: `wallet` table missing — apply db/schema.sql first (psql \"$DATABASE_URL\" -f db/schema.sql).");
    process.exit(1);
  }

  if (config.rewardsOnly) {
    if (!config.rewards.enabled && !config.referrals.enabled && !config.sweep.enabled) {
      console.error("FATAL: WORKER_LOOPS=rewards needs REWARDS_ENABLED=1, REFERRALS_ENABLED=1 or SWEEP_ENABLED=1 — there'd be nothing to run.");
      process.exit(1);
    }
    console.log(`[worker] trade accounting only · rewards=${config.rewards.enabled} · referrals=${config.referrals.enabled} · sweep=${config.sweep.enabled} · ${process.env.HL_INFO_URL?.trim() || "mainnet"}`);
    if (config.rewards.enabled || config.referrals.enabled) await startRewards();
    if (config.sweep.enabled) await startSweep();
    startHeartbeatLog();
    if (config.healthPort) startHealthServer(config.healthPort);
    return;
  }

  console.log(`[worker] starting · dex=${config.dex} · sync every ${config.syncIntervalMs}ms (batch ${config.syncBatchSize})`);
  await startDiscover();
  startSync();
  startDerive();
  startFresh();
  startRetain();
  if (config.rewards.enabled || config.referrals.enabled) await startRewards();
  if (config.sweep.enabled) await startSweep();
  startHeartbeatLog();
  if (config.healthPort) startHealthServer(config.healthPort);
  console.log(`[worker] ingestion loops running · rewards=${config.rewards.enabled || config.referrals.enabled} · sweep=${config.sweep.enabled}`);
}

async function shutdown(sig: string) {
  console.log(`[worker] ${sig} — draining`);
  stopHealthServer();
  stopHeartbeatLog();
  await stopSweep();
  await stopRewards();
  stopRetain();
  stopFresh();
  stopDerive();
  stopSync();
  await stopDiscover();
  await pool.end();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch((err) => {
  console.error("[worker] fatal:", err);
  process.exit(1);
});
