import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";

/** Anything that can put bytes on IPFS and get them back by CID. */
export interface IpfsStorage {
  add(bytes: Uint8Array, opts?: { name?: string; mimeType?: string }): Promise<{ cid: string }>;
  get(cid: string): Promise<Uint8Array>;
  /** Public URL for humans (gateway link). */
  url(cid: string): string;
}

/**
 * CIDv1 (raw codec, sha2-256) for a single block of bytes. For such CIDs the
 * multihash digest *is* the SHA-256 of the content — the same value stored
 * on-chain — which makes local/dev storage fully content-addressed.
 */
export async function rawCid(bytes: Uint8Array): Promise<string> {
  const digest = await sha256.digest(bytes);
  return CID.create(1, raw.code, digest).toString();
}

export function isValidCid(value: string): boolean {
  try {
    CID.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** In-memory storage: tests, demos, offline development. */
export class MemoryStorage implements IpfsStorage {
  private readonly blobs = new Map<string, Uint8Array>();

  async add(bytes: Uint8Array) {
    const cid = await rawCid(bytes);
    this.blobs.set(cid, bytes);
    return { cid };
  }

  async get(cid: string) {
    const b = this.blobs.get(cid);
    if (!b) throw new Error(`CID not found in memory storage: ${cid}`);
    return b;
  }

  url(cid: string) {
    return `memory://${cid}`;
  }
}


 //Pinata (https://pinata.cloud) — pins files to public IPFS.
export class PinataStorage implements IpfsStorage {
  constructor(
    private readonly jwt: string,
    private readonly gateway = "gateway.pinata.cloud",
  ) {}

  async add(bytes: Uint8Array, opts: { name?: string; mimeType?: string } = {}) {
    const form = new FormData();
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: opts.mimeType ?? "application/octet-stream" });
    form.append("file", blob, opts.name ?? "content");
    form.append("network", "public");
    if (opts.name) form.append("name", opts.name);

    const res = await fetch("https://uploads.pinata.cloud/v3/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.jwt}` },
      body: form,
    });
    if (!res.ok) throw new Error(`Pinata upload failed: ${res.status} ${await res.text()}`);
    const json = (await res.json()) as { data: { cid: string } };
    return { cid: json.data.cid };
  }

  async get(cid: string) {
    return fetchBytes(this.url(cid));
  }

  url(cid: string) {
    return `https://${this.gateway}/ipfs/${cid}`;
  }
}

/*
  Uploads through the VeriPress API (`POST /api/ipfs`), which holds the Pinata secret.
 */
export class ApiStorage implements IpfsStorage {
  constructor(private readonly apiUrl: string) {}

  async add(bytes: Uint8Array, opts: { name?: string; mimeType?: string } = {}) {
    const res = await fetch(`${this.apiUrl}/api/ipfs`, {
      method: "POST",
      headers: {
        "content-type": opts.mimeType ?? "application/octet-stream",
        "x-file-name": encodeURIComponent(opts.name ?? "content"),
      },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    if (!res.ok) throw new Error(`Upload failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { cid: string };
  }

  async get(cid: string) {
    return fetchBytes(this.url(cid));
  }

  url(cid: string) {
    return `${this.apiUrl}/api/ipfs/${cid}`;
  }
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Fetch ${url} failed: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}
