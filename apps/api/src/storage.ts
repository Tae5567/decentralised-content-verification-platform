import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { PinataStorage, rawCid, sha256Hex, type IpfsStorage } from "@veripress/sdk";
import { CID } from "multiformats/cid";
import type { Config } from "./config.js";

/**
 * Content-addressed storage on local disk for development. CIDs are real CIDv1
 * (raw, sha2-256), so switching to Pinata later only changes where bytes live.
 */
export class FileSystemStorage implements IpfsStorage {
  constructor(
    private readonly dir: string,
    private readonly publicBaseUrl: string,
  ) {}

  async add(bytes: Uint8Array, opts: { name?: string; mimeType?: string } = {}) {
    await mkdir(this.dir, { recursive: true });
    const cid = await rawCid(bytes);
    await writeFile(resolve(this.dir, cid), bytes);
    await writeFile(
      resolve(this.dir, `${cid}.meta.json`),
      JSON.stringify({ mimeType: opts.mimeType ?? "application/octet-stream", name: opts.name ?? null }),
    );
    return { cid };
  }

  async get(cid: string) {
    const path = this.pathFor(cid);
    if (!existsSync(path)) throw new Error(`CID not found: ${cid}`);
    const bytes = new Uint8Array(await readFile(path));
    // Defence in depth: never serve bytes that don't match their address.
    const digest = `0x${Buffer.from(CID.parse(cid).multihash.digest).toString("hex")}`;
    if ((await sha256Hex(bytes)) !== digest) throw new Error(`Integrity check failed for ${cid}`);
    return bytes;
  }

  async mimeType(cid: string): Promise<string> {
    try {
      return JSON.parse(await readFile(resolve(this.dir, `${cid}.meta.json`), "utf8")).mimeType;
    } catch {
      return "application/octet-stream";
    }
  }

  url(cid: string) {
    return `${this.publicBaseUrl}/api/ipfs/${cid}`;
  }

  private pathFor(cid: string) {
    // CID.parse throws on anything that isn't a CID, which also blocks path traversal.
    return resolve(this.dir, CID.parse(cid).toString());
  }
}

export function createStorage(config: Config): IpfsStorage {
  return config.pinataJwt
    ? new PinataStorage(config.pinataJwt, config.pinataGateway)
    : new FileSystemStorage(config.localStorageDir, `http://localhost:${config.port}`);
}
