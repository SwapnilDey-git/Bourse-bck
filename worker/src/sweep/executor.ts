// What moves the buyback share: one USDG transfer from the Treasury wallet to
// the Buybacks wallet on Robinhood Chain. The loop (../loops/sweep.ts) owns the
// bookkeeping. Same error contract as the rewards executor:
//   NotSentError  certainly not broadcast; the loop drops the row, tries next day
//   anything else may have gone out; the loop marks it needs_review and stops

import { randomUUID } from "node:crypto";
import { Turnkey } from "@turnkey/sdk-server";
import { createAccount } from "@turnkey/viem";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, type LocalAccount } from "viem";
import { config } from "../config";
import { NotSentError } from "../rewards/executor";

export { NotSentError };

export interface SweepExecutor {
  readonly name: "dryrun" | "robinhood_chain";
  /** usd in micro-dollars (USDG is 6 dp). Returns the tx hash. */
  send(usd: bigint): Promise<string>;
}

export class DryRunSweep implements SweepExecutor {
  readonly name = "dryrun" as const;
  async send(): Promise<string> {
    return `dryrun:${randomUUID()}`;
  }
}

// Signs with the Treasury wallet through Turnkey (the key never leaves
// Turnkey). The Treasury must be a wallet account in Bourse's Turnkey
// organization that TURNKEY_PUBLIC_KEY may sign with, and needs a little ETH
// on Robinhood Chain for gas.
export class RobinhoodChainSweep implements SweepExecutor {
  readonly name = "robinhood_chain" as const;
  private readonly cfg = config.sweep;
  private readonly pub = createPublicClient({
    chain: defineChain({
      id: 4663,
      name: "Robinhood Chain",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [config.rewards.chain.rpcUrl] } },
    }),
    transport: http(),
  });
  private account: Promise<LocalAccount> | null = null;

  constructor() {
    const missing = [
      !process.env.TURNKEY_PUBLIC_KEY && "TURNKEY_PUBLIC_KEY",
      !process.env.TURNKEY_PRIVATE_KEY && "TURNKEY_PRIVATE_KEY",
    ].filter(Boolean);
    if (missing.length) throw new Error(`SWEEP_EXECUTOR=robinhood_chain needs ${missing.join(", ")}`);
  }

  private signer(): Promise<LocalAccount> {
    return (this.account ??= (async () => {
      const org = config.rewards.chain.turnkeyOrgId;
      const tk = new Turnkey({
        apiBaseUrl: "https://api.turnkey.com",
        apiPublicKey: process.env.TURNKEY_PUBLIC_KEY!,
        apiPrivateKey: process.env.TURNKEY_PRIVATE_KEY!,
        defaultOrganizationId: org,
      });
      return (await createAccount({ client: tk.apiClient(), organizationId: org, signWith: this.cfg.treasury })) as LocalAccount;
    })().catch((err) => {
      this.account = null;
      throw err;
    }));
  }

  async send(usd: bigint): Promise<string> {
    // Everything before the broadcast is a pre-flight: failing there sent nothing.
    let request;
    try {
      const account = await this.signer();
      if (account.address.toLowerCase() !== this.cfg.treasury.toLowerCase()) {
        throw new Error(`Turnkey signs as ${account.address}, not the Treasury ${this.cfg.treasury}`);
      }
      const balance = await this.pub.readContract({ address: this.cfg.usdg, abi: erc20Abi, functionName: "balanceOf", args: [this.cfg.treasury] });
      if (balance < usd) {
        throw new Error(`Treasury holds ${Number(balance) / 1e6} USDG, sweep needs ${Number(usd) / 1e6} — check ${this.cfg.treasury}`);
      }
      ({ request } = await this.pub.simulateContract({
        account, address: this.cfg.usdg, abi: erc20Abi, functionName: "transfer", args: [this.cfg.buybacks, usd],
      }));
      const [eth, fees, gas] = await Promise.all([
        this.pub.getBalance({ address: account.address }),
        this.pub.estimateFeesPerGas(),
        this.pub.estimateContractGas(request),
      ]);
      if (eth < gas * fees.maxFeePerGas) throw new Error(`Treasury needs ETH for gas on Robinhood Chain — top up ${account.address}`);
    } catch (err) {
      throw new NotSentError((err as Error).message);
    }
    const wallet = createWalletClient({ account: await this.signer(), chain: this.pub.chain, transport: http() });
    const hash = await wallet.writeContract(request);
    const r = await this.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`USDG transfer ${hash} reverted`);
    return hash;
  }
}

export function makeSweepExecutor(name: string): SweepExecutor {
  if (name === "robinhood_chain") return new RobinhoodChainSweep();
  if (name === "dryrun") return new DryRunSweep();
  throw new Error(`unknown SWEEP_EXECUTOR ${JSON.stringify(name)}`);
}
