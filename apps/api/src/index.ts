import { JsonRpcProvider } from "ethers";
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";
import { Indexer } from "./indexer.js";
import { createStorage } from "./storage.js";
import { createApp } from "./app.js";

const config = loadConfig();
const db = createPool(config.databaseUrl);
const provider = new JsonRpcProvider(config.rpcUrl);
const storage = createStorage(config);

const applied = await migrate(db);
if (applied.length) console.log(`[db] applied migrations: ${applied.join(", ")}`);

const { chainId } = await provider.getNetwork();
const indexer = new Indexer(db, provider, storage, {
  registryAddress: config.registryAddress,
  startBlock: config.startBlock,
  confirmations: config.confirmations,
  batchSize: config.batchSize,
  pollIntervalMs: config.pollIntervalMs,
});

const app = createApp({
  db,
  storage,
  indexer,
  registryAddress: config.registryAddress,
  chainId: Number(chainId),
  corsOrigin: config.corsOrigin,
  maxUploadBytes: config.maxUploadBytes,
});

const server = app.listen(config.port, () => {
  console.log(`[api] http://localhost:${config.port}  chain=${chainId}  registry=${config.registryAddress}`);
  console.log(`[api] storage: ${config.pinataJwt ? "Pinata (public IPFS)" : `local disk (${config.localStorageDir})`}`);
});
void indexer.run();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    indexer.stop();
    server.close();
    await db.end();
    process.exit(0);
  });
}
