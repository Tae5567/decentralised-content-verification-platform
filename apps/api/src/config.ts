import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress } from "ethers";

export interface Config {
  port: number;
  databaseUrl: string;
  rpcUrl: string;
  registryAddress: string;
  startBlock: number;
  confirmations: number;
  batchSize: number;
  pollIntervalMs: number;
  corsOrigin: string;
  maxUploadBytes: number;
  pinataJwt?: string;
  pinataGateway: string;
  localStorageDir: string;
}

/** Loads config from env, falling back to contracts/deployments/<CHAIN_ID>.json for the address. */
export function loadConfig(env = process.env): Config {
  const chainId = env.CHAIN_ID ?? "31337";
  const deployment = readDeployment(chainId);

  const registryAddress = env.REGISTRY_ADDRESS || deployment?.address;
  if (!registryAddress) throw new Error("REGISTRY_ADDRESS not set and no deployment file found");

  return {
    port: Number(env.PORT ?? 4000),
    databaseUrl: env.DATABASE_URL ?? "postgres://veripress:veripress@localhost:5432/veripress",
    rpcUrl: env.RPC_URL ?? "http://127.0.0.1:8545",
    registryAddress: getAddress(registryAddress),
    startBlock: Number(env.START_BLOCK || deployment?.startBlock || 0),
    // Re-orgs: only index blocks this deep. 0 is fine for anvil; use ~3-5 on Sepolia.
    confirmations: Number(env.CONFIRMATIONS ?? (chainId === "31337" ? 0 : 3)),
    // Most hosted RPCs cap eth_getLogs ranges; 2,000 blocks is a safe default.
    batchSize: Number(env.INDEXER_BATCH_SIZE ?? 2000),
    pollIntervalMs: Number(env.INDEXER_POLL_MS ?? 4000),
    corsOrigin: env.CORS_ORIGIN ?? "http://localhost:5173",
    maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 25) * 1024 * 1024,
    pinataJwt: env.PINATA_JWT || undefined,
    pinataGateway: env.PINATA_GATEWAY ?? "gateway.pinata.cloud",
    localStorageDir: env.LOCAL_STORAGE_DIR ?? resolve(process.cwd(), ".ipfs-local"),
  };
}

function readDeployment(chainId: string): { address: string; startBlock: number } | null {
  for (const p of [
    resolve(process.cwd(), `contracts/deployments/${chainId}.json`),
    resolve(import.meta.dirname, `../../../contracts/deployments/${chainId}.json`),
  ]) {
    if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8"));
  }
  return null;
}
