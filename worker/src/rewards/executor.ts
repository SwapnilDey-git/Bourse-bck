// What moves HOOD: get it for a batch of payouts in one step (buyHood — for the
// real executor, a reservation from Bourse's pre-loaded rewards wallet), then
// send each trader their part. The loop (../loops/rewards.ts) owns all bookkeeping;
// an executor only does the two on-chain steps and reports what happened.
//
// Error contract — this is what keeps payouts from going out twice:
//   NotSentError  the transaction was certainly NOT broadcast (pre-flight
//                 check, insufficient balance, …). The loop puts the work back
//                 and tries again next tick.
//   anything else the transaction MAY have gone out. The loop marks it
//                 needs_review and never retries it on its own.

import { randomUUID } from "node:crypto";
import { Turnkey } from "@turnkey/sdk-server";
import { createAccount } from "@turnkey/viem";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, type Address, type LocalAccount } from "viem";
import { hl, toUnits, fromUnits, HOOD_DP } from "../core";
import { config } from "../config";
import { pool } from "../db";

const robinhoodChain = (rpc: string) => defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});

export class NotSentError extends Error {}

export type SwapResult = { hoodOut: bigint; price: string; txHash: string };

export interface RewardsExecutor {
  readonly name: "dryrun" | "robinhood_chain";
  // usdIn in micro-dollars; hoodOut in 1e-18 HOOD.
  buyHood(usdIn: bigint): Promise<SwapResult>;
  sendHood(to: string, amount: bigint): Promise<string>;
}

// Prices the swap at Hyperliquid's HOOD mark and pretends. Lets the whole
// pipeline — accrual, threshold, batching, allocation, the UI's payout history
// — run end to end against a real database without a wallet or a key. Its
// rows are tagged executor='dryrun' and tx hashes start with "dryrun:", and
// the app shows them as simulated.
export class DryRunExecutor implements RewardsExecutor {
  readonly name = "dryrun" as const;

  async buyHood(usdIn: bigint): Promise<SwapResult> {
    const rows = await hl.metaAndAssetCtxs(config.dex).catch((err) => {
      throw new NotSentError(`no HOOD price: ${(err as Error).message}`);
    });
    const mark = rows.find((r) => r.coin === `${config.dex}:HOOD`)?.ctx.markPx;
    if (!mark || !(Number(mark) > 0)) throw new NotSentError("no HOOD price on Hyperliquid");
    // hoodOut = usdIn / price, in 18 dp: usdIn(6dp) * 1e18 / price(6dp)
    const price6 = BigInt(Math.round(Number(mark) * 1e6));
    const hoodOut = (usdIn * 10n ** 18n) / price6;
    return { hoodOut, price: mark, txHash: `dryrun:${randomUUID()}` };
  }

  async sendHood(): Promise<string> {
    return `dryrun:${randomUUID()}`;
  }
}

// The real one: pays from inventory. Bourse keeps a rewards wallet on
// Robinhood Chain loaded with HOOD (Ondo's tokenized HOOD, "HOODon": there is
// no official HOOD token on the chain, and too little trades there to buy per
// batch), topping it up in bulk by hand. "Buying" for a batch just reserves
// HOOD from that wallet at Hyperliquid's HOOD mark; each payout is then an
// ERC-20 transfer from it, signed by Turnkey (the key never leaves Turnkey).
// Gas is the wallet's own ETH on Robinhood Chain. When the wallet runs low the
// batch is put back (NotSentError) and the worker logs a top-up alert.
//
//   REWARDS_WALLET_ADDRESS  the rewards wallet, a Turnkey wallet account in
//                           Bourse's parent organization
//   TURNKEY_PUBLIC_KEY / TURNKEY_PRIVATE_KEY   API key allowed to sign with it
//   HOOD_TOKEN              default HOODon on Robinhood Chain (18 dp)
//   ROBINHOOD_RPC_URL       a paid RPC for production
export class RobinhoodChainExecutor implements RewardsExecutor {
  readonly name = "robinhood_chain" as const;
  private readonly cfg = config.rewards.chain;
  private readonly pub = createPublicClient({ chain: robinhoodChain(this.cfg.rpcUrl), transport: http() });
  private account: Promise<LocalAccount> | null = null;

  constructor() {
    const c = this.cfg;
    const missing = [
      !c.wallet && "REWARDS_WALLET_ADDRESS",
      !process.env.TURNKEY_PUBLIC_KEY && "TURNKEY_PUBLIC_KEY",
      !process.env.TURNKEY_PRIVATE_KEY && "TURNKEY_PRIVATE_KEY",
    ].filter(Boolean);
    if (missing.length) throw new Error(`REWARDS_EXECUTOR=robinhood_chain needs ${missing.join(", ")}`);
  }

  private signer(): Promise<LocalAccount> {
    return (this.account ??= (async () => {
      const tk = new Turnkey({
        apiBaseUrl: "https://api.turnkey.com",
        apiPublicKey: process.env.TURNKEY_PUBLIC_KEY!,
        apiPrivateKey: process.env.TURNKEY_PRIVATE_KEY!,
        defaultOrganizationId: this.cfg.turnkeyOrgId,
      });
      return (await createAccount({ client: tk.apiClient(), organizationId: this.cfg.turnkeyOrgId, signWith: this.cfg.wallet! })) as LocalAccount;
    })().catch((err) => {
      this.account = null;
      throw err;
    }));
  }

  /** HOOD in the wallet not already promised to a payout that hasn't gone out. */
  private async freeHood(): Promise<{ balance: bigint; free: bigint }> {
    const [balance, reserved] = await Promise.all([
      this.pub.readContract({ address: this.cfg.hoodToken, abi: erc20Abi, functionName: "balanceOf", args: [this.cfg.wallet!] }),
      pool.query<{ hood: string }>(`SELECT COALESCE(SUM(hood_amount), 0)::text AS hood FROM hood_payout WHERE status IN ('batched','sending') AND hood_amount IS NOT NULL`),
    ]);
    return { balance, free: balance - toUnits(reserved.rows[0].hood, HOOD_DP) };
  }

  async buyHood(usdIn: bigint): Promise<SwapResult> {
    const price = await new DryRunExecutor().buyHood(usdIn); // HL mark → HOOD amount
    const { balance, free } = await this.freeHood().catch((err) => {
      throw new NotSentError(`can't read the rewards wallet: ${(err as Error).message}`);
    });
    if (free < price.hoodOut) {
      throw new NotSentError(
        `rewards wallet low: needs ${fromUnits(price.hoodOut, HOOD_DP)} HOOD, has ${fromUnits(free, HOOD_DP)} free of ${fromUnits(balance, HOOD_DP)} — top up ${this.cfg.wallet}`,
      );
    }
    const left = free - price.hoodOut;
    // Warn while there's still room: under a couple of batches' worth left.
    if (left < price.hoodOut * 2n) console.warn(`[rewards] rewards wallet running low: ${fromUnits(left, HOOD_DP)} HOOD free after this batch — top up ${this.cfg.wallet}`);
    return { hoodOut: price.hoodOut, price: price.price, txHash: `inventory:${randomUUID()}` };
  }

  async sendHood(to: string, amount: bigint): Promise<string> {
    // Everything up to the broadcast is a pre-flight: failing there sent nothing.
    let request;
    try {
      const account = await this.signer();
      ({ request } = await this.pub.simulateContract({
        account, address: this.cfg.hoodToken, abi: erc20Abi, functionName: "transfer", args: [to as Address, amount],
      }));
      const [eth, fees, gas] = await Promise.all([
        this.pub.getBalance({ address: account.address }),
        this.pub.estimateFeesPerGas(),
        this.pub.estimateContractGas(request),
      ]);
      if (eth < gas * fees.maxFeePerGas) throw new Error(`rewards wallet needs ETH for gas on Robinhood Chain — top up ${account.address}`);
    } catch (err) {
      throw new NotSentError((err as Error).message);
    }
    const wallet = createWalletClient({ account: await this.signer(), chain: this.pub.chain, transport: http() });
    const hash = await wallet.writeContract(request);
    const r = await this.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`HOOD transfer ${hash} reverted`);
    return hash;
  }
}

export function makeExecutor(name: string): RewardsExecutor {
  if (name === "robinhood_chain") return new RobinhoodChainExecutor();
  if (name === "dryrun") return new DryRunExecutor();
  throw new Error(`unknown REWARDS_EXECUTOR ${JSON.stringify(name)}`);
}
