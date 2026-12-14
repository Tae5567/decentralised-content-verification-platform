#!/usr/bin/env -S npx tsx
/**
 * veripress — command-line client for the PublishingRegistry.
 *
 * Env:
 *   RPC_URL              JSON-RPC endpoint (default http://127.0.0.1:8545)
 *   REGISTRY_ADDRESS     contract address (default: contracts/deployments/<chainId>.json)
 *   PRIVATE_KEY          signer for write commands (use a throwaway testnet key)
 *   VERIPRESS_API_URL    upload via the VeriPress API (default http://localhost:4000)
 *   PINATA_JWT           or upload straight to Pinata
 */
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { JsonRpcProvider, Wallet, getAddress } from "ethers";
import { RegistryClient, decodeRegistryError } from "./client.js";
import { normaliseHash } from "./hash.js";
import { ApiStorage, PinataStorage, type IpfsStorage } from "./storage.js";
import { auditVersion, loadManifest, publishContent, verifyBytes, verifyHash } from "./workflows.js";
import type { Address } from "./types.js";

const HELP = `
veripress <command> [options]

  publish <file> --title <t> [--description <d>] [--tags a,b]   create a publication
  update  <id> <file> [--title <t>] [--description <d>]           publish a new version
  verify  <file | 0xhash>                                         check content against the chain
  history <id>                                                    show the version history
  audit   <id> <version>                                          re-download from IPFS and re-hash
  editor  <id> <address> [--remove]                               grant / revoke editor rights
  transfer <id> <address>                                         start an ownership transfer
  accept  <id>                                                    accept a pending transfer
  retract <id> --reason <r>                                       retract a publication
`;

const MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".html": "text/html",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      title: { type: "string" },
      description: { type: "string" },
      tags: { type: "string" },
      reason: { type: "string" },
      remove: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...args] = positionals;
  if (!command || values.help) return console.log(HELP);

  const provider = new JsonRpcProvider(process.env.RPC_URL ?? "http://127.0.0.1:8545");
  const { chainId } = await provider.getNetwork();
  const address = resolveRegistryAddress(Number(chainId));
  const signer = process.env.PRIVATE_KEY ? new Wallet(process.env.PRIVATE_KEY, provider) : undefined;
  const client = new RegistryClient(address, signer ?? provider);
  const requireSigner = () => {
    if (!signer) throw new Error("PRIVATE_KEY is required for this command.");
    return signer;
  };

  switch (command) {
    case "publish":
    case "update": {
      const s = requireSigner();
      const isUpdate = command === "update";
      const file = isUpdate ? args[1] : args[0];
      if (!file) throw new Error(`Usage: veripress ${command} ${isUpdate ? "<id> " : ""}<file> --title <title>`);
      const id = isUpdate ? BigInt(args[0]!) : undefined;
      let title = values.title;
      let description = values.description;
      let tags = values.tags?.split(",").map((t) => t.trim()).filter(Boolean);
      if (id !== undefined) {
        // Carry the previous version's details forward unless overridden.
        const latest = await client.getVersion(id, (await client.getPublication(id)).versionCount);
        const prev = await loadManifest(storage(), latest.metadataCid);
        title ??= prev?.title;
        description ??= prev?.description;
        tags ??= prev?.tags;
      }
      if (!title) throw new Error("--title is required");

      const bytes = new Uint8Array(await readFile(file));
      const out = await publishContent(
        client,
        storage(),
        {
          bytes,
          title,
          description,
          tags,
          fileName: basename(file),
          mimeType: MIME[extname(file).toLowerCase()],
          author: (await s.getAddress()) as Address,
        },
        { publicationId: id, onProgress: (step) => console.log(`  … ${step}`) },
      );
      console.log(`\n✔ Publication #${out.publicationId} version ${out.version}`);
      console.table({
        contentHash: out.contentHash,
        contentCid: out.contentCid,
        metadataCid: out.metadataCid,
        txHash: out.txHash,
        block: out.blockNumber,
      });
      break;
    }

    case "verify": {
      const target = args[0];
      if (!target) throw new Error("Usage: veripress verify <file | 0xhash>");
      const result = existsSync(target)
        ? await verifyBytes(client, new Uint8Array(await readFile(target)))
        : await verifyHash(client, normaliseHash(target));

      const icon = { verified: "✔", "verified-outdated": "⚠", "verified-retracted": "✖", "not-found": "✖" }[
        result.status
      ];
      console.log(`${icon} ${result.status.toUpperCase()}  sha256=${result.contentHash}`);
      if (result.publication && result.version) {
        console.table({
          publication: `#${result.publication.id}`,
          version: `${result.version.version} of ${result.latestVersion}`,
          owner: result.publication.owner,
          publisher: result.version.publisher,
          publishedAt: result.version.timestamp.toISOString(),
          contentCid: result.version.contentCid,
          retracted: result.publication.retracted,
        });
      }
      process.exitCode = result.status === "not-found" ? 2 : 0;
      break;
    }

    case "history": {
      const id = BigInt(need(args[0], "id"));
      const pub = await client.getPublication(id);
      const history = await client.getHistory(id);
      console.log(
        `Publication #${id} — owner ${pub.owner}${pub.retracted ? " — RETRACTED" : ""}${
          pub.pendingOwner ? ` — transfer pending to ${pub.pendingOwner}` : ""
        }`,
      );
      console.table(
        history.map((v) => ({
          v: v.version,
          publishedAt: v.timestamp.toISOString(),
          publisher: v.publisher,
          sha256: `${v.contentHash.slice(0, 18)}…`,
          contentCid: v.contentCid,
        })),
      );
      break;
    }

    case "audit": {
      const id = BigInt(need(args[0], "id"));
      const version = Number(need(args[1], "version"));
      const r = await auditVersion(client, storage(), id, version);
      console.log(r.ok ? "✔ IPFS content matches on-chain hash" : "✖ MISMATCH — content on IPFS was altered");
      console.table(r);
      process.exitCode = r.ok ? 0 : 1;
      break;
    }

    case "editor": {
      requireSigner();
      const r = await client.setEditor(BigInt(need(args[0], "id")), addr(args[1]), !values.remove);
      console.log(`✔ editor ${values.remove ? "removed" : "added"} (tx ${r.txHash})`);
      break;
    }

    case "transfer": {
      requireSigner();
      const r = await client.transferOwnership(BigInt(need(args[0], "id")), addr(args[1]));
      console.log(`✔ transfer started — the new owner must run \`veripress accept\` (tx ${r.txHash})`);
      break;
    }

    case "accept": {
      requireSigner();
      const r = await client.acceptOwnership(BigInt(need(args[0], "id")));
      console.log(`✔ ownership accepted (tx ${r.txHash})`);
      break;
    }

    case "retract": {
      requireSigner();
      const r = await client.retract(BigInt(need(args[0], "id")), need(values.reason, "--reason"));
      console.log(`✔ retracted (tx ${r.txHash})`);
      break;
    }

    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

function storage(): IpfsStorage {
  if (process.env.PINATA_JWT) return new PinataStorage(process.env.PINATA_JWT, process.env.PINATA_GATEWAY);
  return new ApiStorage(process.env.VERIPRESS_API_URL ?? "http://localhost:4000");
}

function resolveRegistryAddress(chainId: number): Address {
  if (process.env.REGISTRY_ADDRESS) return getAddress(process.env.REGISTRY_ADDRESS) as Address;
  const candidates = [
    resolve(process.cwd(), `contracts/deployments/${chainId}.json`),
    resolve(import.meta.dirname, `../../../contracts/deployments/${chainId}.json`),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return getAddress(JSON.parse(readFileSync(path, "utf8")).address) as Address;
  }
  throw new Error(`No REGISTRY_ADDRESS and no deployments/${chainId}.json found.`);
}

function need<T>(v: T | undefined, name: string): T {
  if (v === undefined || v === "") throw new Error(`Missing ${name}`);
  return v;
}

function addr(v: string | undefined): Address {
  return getAddress(need(v, "address")) as Address;
}

main().catch((err) => {
  console.error(`✖ ${decodeRegistryError(err)}`);
  process.exit(1);
});
