// Loop 7 · Buyback sweep — once a day, moves the 40% buyback share of spot
// fees from the Treasury wallet to the Buybacks wallet (migration 0011).
//
// Spot fees reach Treasury whole (bourse-app lib/trading/spot.ts) and
// trade_fee records each one's buyback share. Every SWEEP_CHECK_MS the loop
// checks whether SWEEP_EVERY_MS has passed since the last sweep; if so, and
// at least SWEEP_MIN_USD is owed, it sends all of it in one USDG transfer.
// The 24h clock comes from the table, so a restart neither skips nor repeats
// a day.
//
// Perps fees aren't swept: Hyperliquid pays them to the builder wallet, not
// Treasury.
//
// Off unless SWEEP_ENABLED=1; SWEEP_EXECUTOR defaults to 'dryrun', which
// records the sweep and sends nothing.

import { config } from "../config";
import { pool } from "../db";
import { reportTick } from "../health";
import { toUnits, fromUnits, USD_DP } from "../core";
import { makeSweepExecutor, NotSentError, type SweepExecutor } from "../sweep/executor";

const OWED_SQL = `
  SELECT
    COALESCE((SELECT SUM(buyback_usd) FROM trade_fee WHERE venue = 'robinhood_chain'), 0)
      - COALESCE((SELECT SUM(usd_amount) FROM buyback_sweep WHERE executor IN ($1, 'manual')), 0) AS owed,
    (SELECT MAX(created_at) FROM buyback_sweep WHERE executor = $1) AS last_at,
    (SELECT id FROM buyback_sweep WHERE status IN ('sending', 'needs_review') LIMIT 1) AS unsettled`;

async function sweepOnce(ex: SweepExecutor): Promise<string | null> {
  const s = config.sweep;
  const q = (await pool.query<{ owed: string; last_at: Date | null; unsettled: string | null }>(OWED_SQL, [ex.name])).rows[0];
  if (q.unsettled) {
    console.error(`[sweep] sweep ${q.unsettled} is unsettled — check the chain and settle it by hand; nothing more is sent until then`);
    return null;
  }
  if (q.last_at && Date.now() - q.last_at.getTime() < s.everyMs) return null;
  const owed = toUnits(q.owed, USD_DP);
  if (owed < toUnits(s.minUsd, USD_DP)) return null;

  // Recorded before the transfer, so a crash mid-send can't send it again.
  const row = (await pool.query<{ id: string }>(
    `INSERT INTO buyback_sweep (usd_amount, from_address, to_address, executor, status)
     VALUES ($1, $2, $3, $4, 'sending') RETURNING id`,
    [fromUnits(owed, USD_DP), s.treasury.toLowerCase(), s.buybacks.toLowerCase(), ex.name],
  )).rows[0];

  try {
    const tx = await ex.send(owed);
    await pool.query(`UPDATE buyback_sweep SET status = 'sent', tx_hash = $2, sent_at = now() WHERE id = $1`, [row.id, tx]);
    return `${fromUnits(owed, USD_DP)} USDG → ${s.buybacks} (${tx})`;
  } catch (err) {
    const msg = (err as Error).message.slice(0, 500);
    if (err instanceof NotSentError) {
      await pool.query(`DELETE FROM buyback_sweep WHERE id = $1`, [row.id]);
      console.warn(`[sweep] not sent, will retry next check: ${msg}`);
    } else {
      await pool.query(`UPDATE buyback_sweep SET status = 'needs_review', error = $2 WHERE id = $1`, [row.id, msg]);
      console.error(`[sweep] sweep ${row.id} outcome unknown — needs review: ${msg}`);
    }
    return null;
  }
}

let executor: SweepExecutor | null = null;
let running: Promise<void> | null = null;
let timer: NodeJS.Timeout | null = null;

function tick() {
  if (running || !executor) return;
  const ex = executor;
  running = (async () => {
    let tickError: string | undefined;
    try {
      const done = await sweepOnce(ex);
      if (done) console.log(`[sweep] swept ${done} (${ex.name})`);
    } catch (err) {
      tickError = (err as Error).message;
      console.error("[sweep] failed:", tickError);
    } finally {
      reportTick("sweep", config.sweep.checkMs, tickError);
    }
  })().finally(() => { running = null; });
}

export async function startSweep() {
  executor = makeSweepExecutor(config.sweep.executor);
  // A row still 'sending' at startup was cut off mid-transfer.
  const cut = await pool.query(`UPDATE buyback_sweep SET status = 'needs_review', error = 'interrupted mid-send' WHERE status = 'sending'`);
  if (cut.rowCount) console.error(`[sweep] an interrupted sweep was marked needs_review`);
  const s = config.sweep;
  console.log(`[sweep] executor=${executor.name} · ${s.treasury} → ${s.buybacks} · every ${s.everyMs / 3_600_000}h, min $${s.minUsd}`);
  timer = setInterval(tick, s.checkMs);
  tick();
}

export async function stopSweep() {
  if (timer) clearInterval(timer);
  await running;
}
