/**
 * Test helpers: boot a throwaway Anvil chain and deploy the registry with the exact
 * bytecode Foundry compiled. Node-only; not exported from the main entry point.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { ContractFactory, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { publishingRegistryAbi } from "./abi.js";
import { publishingRegistryBytecode } from "./bytecode.js";
import type { Address } from "./types.js";

// Anvil's well-known dev keys (public; never use on a real network).
export const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
] as const;

export interface LocalChain {
  rpcUrl: string;
  provider: JsonRpcProvider;
  signers: NonceManager[];
  registryAddress: Address;
  deployBlock: number;
  stop(): Promise<void>;
}

export async function startLocalChain(opts: { openPublishing?: boolean } = {}): Promise<LocalChain> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const anvil: ChildProcess = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
  const rpcUrl = `http://127.0.0.1:${port}`;

  // Wait for the node with raw fetches so ethers doesn't log network-detection retries.
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 100) throw new Error("anvil did not start — is Foundry installed and on PATH?");
    await new Promise((r) => setTimeout(r, 100));
  }
  // cacheTimeout -1: ethers otherwise de-dupes identical calls (e.g. eth_blockNumber) for 250ms,
  // which makes fast tests observe a stale chain head.
  const provider = new JsonRpcProvider(rpcUrl, 31337, { pollingInterval: 50, staticNetwork: true, cacheTimeout: -1 });

  const signers = ANVIL_KEYS.map((k) => new NonceManager(new Wallet(k, provider)));
  const admin = signers[0]!;
  const factory = new ContractFactory(publishingRegistryAbi, publishingRegistryBytecode, admin);
  const contract = await factory.deploy(await admin.getAddress(), 86_400, opts.openPublishing ?? true);
  const receipt = await contract.deploymentTransaction()!.wait();

  return {
    rpcUrl,
    provider,
    signers,
    registryAddress: (await contract.getAddress()) as Address,
    deployBlock: receipt!.blockNumber,
    async stop() {
      provider.destroy();
      anvil.kill();
    },
  };
}
