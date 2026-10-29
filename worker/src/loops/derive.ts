// Loop 3 · Derive — recompute wallet_metrics (and is_smart) from fill_daily
// over config.metricsWindowDays (0 = all history, since 2026-10-12). Thin wrapper around the shared runDeriveTick (src/lib/wallets/ingest.ts,
// via ../core): one set-based SQL statement covers every wallet each tick, so
// there's no candidate batching to starve and no raw fills leave the database.

import { config } from "../config";
import { runDeriveTick } from "../core";
import { db } from "../db";
import { reportTick } from "../health";

let running = false;

async function tick() {
  if (running) return;
  running = true;
  let tickError: string | undefined;
  try {
    const started = Date.now();
    const { processed } = await runDeriveTick(db, { windowDays: config.metricsWindowDays, smart: config.smart });
    // All-history derive grows with fill_daily; the timing is the signal to
    // move to running totals (PLAN-wallet-signals.md §3.4) if it gets slow.
    if (processed) console.log(`[derive] updated ${processed} wallets in ${Date.now() - started}ms`);
  } catch (err) {
    tickError = (err as Error).message;
    console.error("[derive] tick failed:", tickError);
  } finally {
    running = false;
    reportTick("derive", config.deriveIntervalMs, tickError);
  }
}

let timer: NodeJS.Timeout | null = null;
export function startDerive() {
  timer = setInterval(tick, config.deriveIntervalMs);
}
export function stopDerive() {
  if (timer) clearInterval(timer);
}
