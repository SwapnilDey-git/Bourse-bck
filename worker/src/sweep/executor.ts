// Triggers BourseFeeSplitter.split(token) on Robinhood Chain (contracts/). The
// contract decides where the money goes (40% Buybacks, rest Treasury, fixed at
// deploy), so the wallet that calls it holds no power over the fees: it only
// pays the gas. That's why it's a plain private key rather than Turnkey (no
// per-signature charge) — keep only a few dollars of ETH in it.
//
// Errors: NotSentError means certainly not broadcast. Anything else may have
// gone out; either way a retry is harmless, as split only sends what the
// contract holds at that moment.

import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomUUID } from "node:crypto";
import { config } from "../config";
import { NotSentError } from "../rewards/executor";

export { NotSentError };

export const SPLITTER_ABI = parseAbi([
  "function split(address token) returns (uint256 toBuybacks, uint256 toTreasury)",
  "function buybacks() view returns (address)",
  "function treasury() view returns (address)",
  "function BUYBACK_BPS() view returns (uint256)",
  "event Split(address indexed token, uint256 toBuybacks, uint256 toTreasury)",
]);

export type SplitResult = { toBuybacks: bigint; toTreasury: bigint; txHash: string };

export interface SplitExecutor {
  readonly name: "dryrun" | "robinhood_chain";
  /** What the splitter holds now, in token units (USDG: 6 dp). */
  pending(): Promise<bigint>;
  split(): Promise<SplitResult>;
  /** Buybacks and Treasury as the contract has them, for the startup log. */
  destinations(): Promise<{ buybacks: Address; treasury: Address }>;
}

const pub = createPublicClient({
  chain: defineChain({
    id: 4663,
    name: "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rewards.chain.rpcUrl] } },
  }),
  transport: http(),
});

abstract class Base {
  protected readonly splitter: Address;
  protected readonly token = config.sweep.usdg;
  constructor(protected readonly label: string) {
    if (!config.sweep.splitter) throw new Error(`SWEEP_EXECUTOR=${label} needs SPLITTER_ADDRESS (the deployed BourseFeeSplitter)`);
    this.splitter = config.sweep.splitter;
  }
  pending(): Promise<bigint> {
    return pub.readContract({ address: this.token, abi: erc20Abi, functionName: "balanceOf", args: [this.splitter] });
  }
  async destinations() {
    const [buybacks, treasury] = await Promise.all([
      pub.readContract({ address: this.splitter, abi: SPLITTER_ABI, functionName: "buybacks" }),
      pub.readContract({ address: this.splitter, abi: SPLITTER_ABI, functionName: "treasury" }),
    ]);
    return { buybacks, treasury };
  }
}

/** Reads the real balance and works out the same 40/60 the contract would. Sends nothing. */
export class DryRunSplit extends Base implements SplitExecutor {
  readonly name = "dryrun" as const;
  constructor() { super("dryrun"); }
  async split(): Promise<SplitResult> {
    const bal = await this.pending().catch((err) => { throw new NotSentError((err as Error).message); });
    const toBuybacks = (bal * 4_000n) / 10_000n;
    return { toBuybacks, toTreasury: bal - toBuybacks, txHash: `dryrun:${randomUUID()}` };
  }
}

export class RobinhoodChainSplit extends Base implements SplitExecutor {
  readonly name = "robinhood_chain" as const;
  private readonly account;

  constructor() {
    super("robinhood_chain");
    const key = process.env.SWEEP_CALLER_PRIVATE_KEY?.trim();
    if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("SWEEP_EXECUTOR=robinhood_chain needs SWEEP_CALLER_PRIVATE_KEY (a gas-only wallet)");
    this.account = privateKeyToAccount(key as Hex);
  }

  async split(): Promise<SplitResult> {
    let request;
    try {
      ({ request } = await pub.simulateContract({ account: this.account, address: this.splitter, abi: SPLITTER_ABI, functionName: "split", args: [this.token] }));
      const [eth, fees, gas] = await Promise.all([
        pub.getBalance({ address: this.account.address }),
        pub.estimateFeesPerGas(),
        pub.estimateContractGas(request),
      ]);
      if (eth < gas * fees.maxFeePerGas) throw new Error(`split caller needs ETH for gas on Robinhood Chain — top up ${this.account.address}`);
    } catch (err) {
      throw new NotSentError((err as Error).message);
    }
    const wallet = createWalletClient({ account: this.account, chain: pub.chain, transport: http() });
    const hash = await wallet.writeContract(request);
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`split ${hash} reverted`);
    const ev = parseEventLogs({ abi: SPLITTER_ABI, eventName: "Split", logs: r.logs })
      .find((l) => l.address.toLowerCase() === this.splitter.toLowerCase());
    return { toBuybacks: ev?.args.toBuybacks ?? 0n, toTreasury: ev?.args.toTreasury ?? 0n, txHash: hash };
  }
}

export function makeSplitExecutor(name: string): SplitExecutor {
  if (name === "robinhood_chain") return new RobinhoodChainSplit();
  if (name === "dryrun") return new DryRunSplit();
  throw new Error(`unknown SWEEP_EXECUTOR ${JSON.stringify(name)}`);
}
