// Loop 6 · Rewards — turns Bourse trading fees into HOOD in traders' wallets
// (Trading Product Brief; tables in db/migrations/0008_rewards.sql).
//
// Each tick:
//   1. fee sync   pull new fills for every trading wallet from Hyperliquid and
//                 write the builder-fee ones to trade_fee, crediting each
//                 trader's 40% share to hood_reward (exactly once per fill)
//   2. queue      anyone whose accrual reached the threshold gets a payout
//   3. send       finish batches whose HOOD is already bought
//   4. batch      when the queue is big or old enough, get HOOD for all of it
//                 in one step, split it, and send
//
// Off unless REWARDS_ENABLED=1, and the default executor only simulates
// (./rewards/executor.ts). REWARDS_EXECUTOR=robinhood_chain pays for real,
// from Bourse's pre-loaded HOOD rewards wallet on Robinhood Chain.

import type { PoolClient } from "pg";
import { config } from "../config";
import { hl, feeRowsFromHlFills, allocateHood, batchDue, toUnits, fromUnits, USD_DP, HOOD_DP,
  RECORD_FEES_SQL, QUEUE_PAYOUTS_SQL, ASSIGN_PAYOUT_ADDRESSES_SQL, QUEUE_STATE_SQL, OPEN_BATCH_SQL,
  RESUMABLE_BATCHES_SQL, BATCH_PAYOUTS_SQL, FLAG_INTERRUPTED_SQL,
  referralVolumeRowsFromHlFills, RECORD_REFERRAL_VOLUME_SQL } from "../core";
import { pool } from "../db";
import { reportTick } from "../health";
import { makeExecutor, NotSentError, type RewardsExecutor } from "../rewards/executor";

async function inTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
}

// ── 1 · fee sync ─────────────────────────────────────────────────────────────
// The watermark is the newest fill time seen, re-requested inclusively next
// time: a fill landing in that same millisecond isn't missed, and the ones
// already recorded are skipped by trade_fee's UNIQUE.
async function syncFees(): Promise<number> {
  const wallets = await pool.query<{ address: string; fees_since: string; referrals_since: string }>(
    `SELECT address,
            GREATEST(fees_synced_ms, (EXTRACT(EPOCH FROM created_at) * 1000)::bigint)::text AS fees_since,
            GREATEST(referrals_synced_ms, (EXTRACT(EPOCH FROM created_at) * 1000)::bigint)::text AS referrals_since
     FROM trading_wallet WHERE address IS NOT NULL`,
  );
  let recorded = 0;
  for (const w of wallets.rows) {
    const activeSince = [
      ...(config.rewards.enabled ? [Number(w.fees_since)] : []),
      ...(referralsOn ? [Number(w.referrals_since)] : []),
    ];
    if (!activeSince.length) continue;
    const since = Math.min(...activeSince);
    const { fills } = await hl.userFillsPaged(w.address, since, { maxPages: config.rewards.feeSyncMaxPages, aggregate: false });
    if (!fills.length) continue;
    const newest = fills.reduce((m, f) => Math.max(m, f.time), since);

    // Fees and referral volume commit separately: a referral failure must
    // never hold back the fee ledger (and HOOD payouts) — it just retries
    // from its own watermark next tick.
    if (config.rewards.enabled) {
      const rows = feeRowsFromHlFills(w.address, fills);
      recorded += await inTx(async (c) => {
        const n = rows.length ? (await c.query<{ inserted: number }>(RECORD_FEES_SQL, [JSON.stringify(rows)])).rows[0].inserted : 0;
        await c.query(`UPDATE trading_wallet SET fees_synced_ms = $2 WHERE address = $1`, [w.address, newest]);
        return n;
      });
    }
    if (referralsOn) {
      const volumeRows = referralVolumeRowsFromHlFills(w.address, fills, config.dex);
      try {
        await inTx(async (c) => {
          if (volumeRows.length) await c.query(RECORD_REFERRAL_VOLUME_SQL, [JSON.stringify(volumeRows)]);
          await c.query(`UPDATE trading_wallet SET referrals_synced_ms = $2 WHERE address = $1`, [w.address, newest]);
        });
      } catch (err) {
        console.error(`[referrals] volume sync failed for ${w.address}, will retry:`, (err as Error).message);
      }
    }
  }
  return recorded;
}

// Referrals need migration 0010. If it isn't applied yet, say so once and run
// without referrals rather than failing every tick (which would also stall
// rewards fee sync).
let referralsOn = false;
async function referralSchemaReady(): Promise<boolean> {
  try {
    await pool.query(`SELECT referrals_synced_ms FROM trading_wallet LIMIT 0`);
    await pool.query(`SELECT 1 FROM referral_volume_event LIMIT 0`);
    await pool.query(`SELECT 1 FROM referral_attribution LIMIT 0`);
    return true;
  } catch (err) {
    console.error(`[referrals] REFERRALS_ENABLED=1 but migration 0010 isn't applied (${(err as Error).message}) — referrals OFF until it is and the worker restarts`);
    return false;
  }
}

// ── 3 · send ─────────────────────────────────────────────────────────────────
// Each payout is marked 'sending' before its transfer goes out, so a crash
// mid-send leaves a row FLAG_INTERRUPTED_SQL turns into needs_review rather
// than one that would be sent again.
async function sendBatch(ex: RewardsExecutor, batchId: string): Promise<number> {
  const payouts = await pool.query<{ id: string; address: string; hood: string | null; status: string }>(BATCH_PAYOUTS_SQL, [batchId]);
  let sent = 0;
  for (const p of payouts.rows) {
    if (p.status !== "batched" || p.hood == null) continue;
    const claimed = await pool.query(`UPDATE hood_payout SET status = 'sending' WHERE id = $1 AND status = 'batched'`, [p.id]);
    if (claimed.rowCount !== 1) continue;
    try {
      const tx = await ex.sendHood(p.address, toUnits(p.hood, HOOD_DP));
      await inTx(async (c) => {
        await c.query(`UPDATE hood_payout SET status = 'sent', tx_hash = $2, sent_at = now(), error = NULL WHERE id = $1`, [p.id, tx]);
        await c.query(
          `UPDATE hood_reward h SET lifetime_hood = h.lifetime_hood + p.hood_amount, updated_at = now()
           FROM hood_payout p WHERE p.id = $1 AND h.user_id = p.user_id`,
          [p.id],
        );
      });
      sent++;
    } catch (err) {
      const msg = (err as Error).message.slice(0, 500);
      const status = err instanceof NotSentError ? "batched" : "needs_review";
      await pool.query(`UPDATE hood_payout SET status = $2, error = $3 WHERE id = $1`, [p.id, status, msg]);
      if (status === "batched") break; // e.g. out of gas — the rest would fail the same way; next tick
    }
  }
  await pool.query(
    `UPDATE hood_payout_batch b SET
       status = CASE WHEN EXISTS (SELECT 1 FROM hood_payout WHERE batch_id = b.id AND status = 'needs_review')
                     THEN 'needs_review' ELSE 'done' END,
       completed_at = now()
     WHERE b.id = $1 AND NOT EXISTS (SELECT 1 FROM hood_payout WHERE batch_id = b.id AND status IN ('batched','sending'))`,
    [batchId],
  );
  return sent;
}

// ── 4 · batch ────────────────────────────────────────────────────────────────
async function swapBatch(ex: RewardsExecutor, batchId: string, usdIn: string): Promise<boolean> {
  let swap;
  try {
    swap = await ex.buyHood(toUnits(usdIn, USD_DP));
  } catch (err) {
    const msg = (err as Error).message.slice(0, 500);
    if (err instanceof NotSentError) {
      // Nothing happened on chain: put the payouts back and drop the batch.
      await inTx(async (c) => {
        await c.query(`UPDATE hood_payout SET status = 'queued', batch_id = NULL WHERE batch_id = $1`, [batchId]);
        await c.query(`DELETE FROM hood_payout_batch WHERE id = $1`, [batchId]);
      });
      console.warn(`[rewards] swap not sent, payouts requeued: ${msg}`);
    } else {
      await inTx(async (c) => {
        await c.query(`UPDATE hood_payout_batch SET status = 'needs_review', error = $2 WHERE id = $1`, [batchId, msg]);
        await c.query(`UPDATE hood_payout SET status = 'needs_review', error = 'swap outcome unknown' WHERE batch_id = $1`, [batchId]);
      });
      console.error(`[rewards] batch ${batchId} swap outcome unknown — needs review: ${msg}`);
    }
    return false;
  }
  const payouts = await pool.query<{ id: string; usd: string }>(BATCH_PAYOUTS_SQL, [batchId]);
  const parts = allocateHood(swap.hoodOut, payouts.rows.map((p) => toUnits(p.usd, USD_DP)));
  await inTx(async (c) => {
    await c.query(
      `UPDATE hood_payout_batch SET status = 'swapped', hood_out = $2, hood_price = $3, swap_tx = $4 WHERE id = $1`,
      [batchId, fromUnits(swap.hoodOut, HOOD_DP), swap.price, swap.txHash],
    );
    for (let i = 0; i < parts.length; i++) {
      await c.query(`UPDATE hood_payout SET hood_amount = $2 WHERE id = $1`, [payouts.rows[i].id, fromUnits(parts[i], HOOD_DP)]);
    }
  });
  return true;
}

async function payOut(ex: RewardsExecutor): Promise<{ queued: number; sent: number }> {
  const r = config.rewards;
  const queued = (await pool.query(QUEUE_PAYOUTS_SQL, [r.hoodThresholdUsd])).rowCount ?? 0;
  await pool.query(ASSIGN_PAYOUT_ADDRESSES_SQL);

  let sent = 0;
  for (const b of (await pool.query<{ id: string; executor: string }>(RESUMABLE_BATCHES_SQL)).rows) {
    if (b.executor !== ex.name) {
      console.warn(`[rewards] batch ${b.id} was swapped by '${b.executor}', not '${ex.name}' — left for review`);
      continue;
    }
    sent += await sendBatch(ex, b.id);
  }

  const q = (await pool.query<{ usd: string; oldest: Date | null }>(QUEUE_STATE_SQL)).rows[0];
  if (batchDue(toUnits(q.usd, USD_DP), q.oldest?.getTime() ?? null, Date.now(), toUnits(r.minBatchUsd, USD_DP), r.maxWaitMs)) {
    const batch = (await pool.query<{ id: string; usd_in: string }>(OPEN_BATCH_SQL, [ex.name])).rows[0];
    if (batch && (await swapBatch(ex, batch.id, batch.usd_in))) sent += await sendBatch(ex, batch.id);
  }
  return { queued, sent };
}

// ── loop ─────────────────────────────────────────────────────────────────────
let executor: RewardsExecutor | null = null;
let running: Promise<void> | null = null;

function tick() {
  if (running) return; // a slow sync/swap must never overlap the next tick
  running = runTick(executor).finally(() => { running = null; });
}

async function runTick(executor: RewardsExecutor | null) {
  let tickError: string | undefined;
  try {
    const fees = await syncFees();
    const { queued, sent } = config.rewards.enabled && executor ? await payOut(executor) : { queued: 0, sent: 0 };
    if (fees || queued || sent) console.log(`[rewards] ${fees} fee fills · ${queued} payouts queued · ${sent} sent (${executor?.name ?? "referrals-only"})`);
  } catch (err) {
    tickError = (err as Error).message;
    console.error("[rewards] failed:", tickError);
  } finally {
    reportTick("rewards", config.rewards.intervalMs, tickError);
  }
}

let timer: NodeJS.Timeout | null = null;
export async function startRewards() {
  executor = config.rewards.enabled ? makeExecutor(config.rewards.executor) : null;
  if (config.rewards.enabled) {
    const flagged = (await pool.query<{ batches: number; payouts: number }>(FLAG_INTERRUPTED_SQL)).rows[0];
    if (flagged.batches || flagged.payouts) {
      console.error(`[rewards] ${flagged.batches} batches / ${flagged.payouts} payouts were interrupted — marked needs_review`);
    }
    console.log(`[rewards] executor=${executor!.name} · threshold $${config.rewards.hoodThresholdUsd} · batch at $${config.rewards.minBatchUsd} or ${config.rewards.maxWaitMs / 3_600_000}h`);
  }
  referralsOn = config.referrals.enabled && (await referralSchemaReady());
  if (referralsOn) console.log("[referrals] Hyperliquid volume accounting enabled");
  if (!config.rewards.enabled && !referralsOn) {
    console.warn("[rewards] nothing to run (rewards off, referrals unavailable) — loop not started");
    return;
  }
  timer = setInterval(tick, config.rewards.intervalMs);
  tick();
}
// Waits for an in-flight tick, so shutdown never closes the pool between a
// transfer going out and its row being marked sent.
export async function stopRewards() {
  if (timer) clearInterval(timer);
  await running;
}
