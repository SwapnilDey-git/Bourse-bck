// Loop 7 · Fee split — once a day, calls split(USDG) on the BourseFeeSplitter
// contract (contracts/), which sends the spot fees it has collected 40% to the
// Buybacks wallet and the rest to Treasury. Logged in fee_split (migration 0011).
//
// Every SWEEP_CHECK_MS the loop checks whether SWEEP_EVERY_MS has passed since
// its last split; if so, and the contract holds at least SWEEP_MIN_USD, it
// calls split. The 24h clock comes from fee_split, so a restart neither skips
// nor repeats a day. A failed or uncertain call is simply tried again at the
// next check: split only ever sends what the contract holds, so nothing can be
// paid twice.
//
// Perps fees aren't covered: Hyperliquid pays them to the builder wallet.
//
// Off unless SWEEP_ENABLED=1; SWEEP_EXECUTOR defaults to 'dryrun'.

import { config } from "../config";
import { pool } from "../db";
import { reportTick } from "../health";
import { toUnits, fromUnits, USD_DP } from "../core";
import { makeSplitExecutor, NotSentError, type SplitExecutor } from "../sweep/executor";

async function splitOnce(ex: SplitExecutor): Promise<string | null> {
  const s = config.sweep;
  const last = (await pool.query<{ at: Date | null }>(
    `SELECT MAX(split_at) AS at FROM fee_split WHERE executor = $1`, [ex.name],
  )).rows[0].at;
  if (last && Date.now() - last.getTime() < s.everyMs) return null;
  const held = await ex.pending();
  if (held < toUnits(s.minUsd, USD_DP)) return null;

  let r;
  try {
    r = await ex.split();
  } catch (err) {
    const msg = (err as Error).message.slice(0, 500);
    if (err instanceof NotSentError) console.warn(`[sweep] split not sent, trying again next check: ${msg}`);
    else console.error(`[sweep] split may or may not have gone through (safe to retry; check the splitter on Blockscout): ${msg}`);
    return null;
  }
  await pool.query(
    `INSERT INTO fee_split (splitter, token, buyback_usd, treasury_usd, executor, tx_hash)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tx_hash) DO NOTHING`,
    [s.splitter!.toLowerCase(), s.usdg.toLowerCase(), fromUnits(r.toBuybacks, USD_DP), fromUnits(r.toTreasury, USD_DP), ex.name, r.txHash],
  );
  return `$${fromUnits(r.toBuybacks, USD_DP)} to Buybacks, $${fromUnits(r.toTreasury, USD_DP)} to Treasury (${r.txHash})`;
}

let executor: SplitExecutor | null = null;
let running: Promise<void> | null = null;
let timer: NodeJS.Timeout | null = null;

function tick() {
  if (running || !executor) return;
  const ex = executor;
  running = (async () => {
    let tickError: string | undefined;
    try {
      const done = await splitOnce(ex);
      if (done) console.log(`[sweep] split ${done} (${ex.name})`);
    } catch (err) {
      tickError = (err as Error).message;
      console.error("[sweep] failed:", tickError);
    } finally {
      reportTick("sweep", config.sweep.checkMs, tickError);
    }
  })().finally(() => { running = null; });
}

export async function startSweep() {
  const s = config.sweep;
  if (!s.splitter) {
    console.warn("[sweep] SWEEP_ENABLED=1 but SPLITTER_ADDRESS is not set — deploy contracts/BourseFeeSplitter first; fee split stays off");
    return;
  }
  executor = makeSplitExecutor(s.executor);
  const d = await executor.destinations();
  console.log(`[sweep] executor=${executor.name} · splitter ${s.splitter} → buybacks ${d.buybacks}, treasury ${d.treasury} · every ${s.everyMs / 3_600_000}h, min $${s.minUsd}`);
  timer = setInterval(tick, s.checkMs);
  tick();
}

export async function stopSweep() {
  if (timer) clearInterval(timer);
  await running;
}
