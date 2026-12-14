import { RegistryClient, RegistryError, type PublishResult } from "./client.js";
import { sha256Hex } from "./hash.js";
import type { IpfsStorage } from "./storage.js";
import type { Address, Hex, PublicationManifest, VerificationResult } from "./types.js";

export interface PublishInput {
  bytes: Uint8Array;
  title: string;
  description?: string;
  tags?: string[];
  fileName?: string;
  mimeType?: string;
  author: Address;
}

export interface PublishOutput extends PublishResult {
  contentHash: Hex;
  contentCid: string;
  metadataCid: string;
  manifest: PublicationManifest;
}

export type ProgressStep = "hashing" | "checking" | "uploading-content" | "uploading-manifest" | "confirming";

/**
 * End-to-end publish: hash → duplicate check → pin content → pin manifest → tx.
 * Pass `publicationId` to append a new version instead of creating a publication.
 */
export async function publishContent(
  client: RegistryClient,
  storage: IpfsStorage,
  input: PublishInput,
  opts: { publicationId?: bigint; onProgress?: (step: ProgressStep) => void } = {},
): Promise<PublishOutput> {
  const progress = opts.onProgress ?? (() => {});

  progress("hashing");
  const contentHash = await sha256Hex(input.bytes);

  // Fail fast (and for free) instead of paying for a reverted transaction.
  progress("checking");
  const existing = await client.findByHash(contentHash);
  if (existing) {
    throw new RegistryError(
      `This exact content is already registered as publication #${existing.publicationId}, version ${existing.version}.`,
      null,
    );
  }

  let previous: PublicationManifest["previous"];
  if (opts.publicationId !== undefined) {
    const pub = await client.getPublication(opts.publicationId);
    const latest = await client.getVersion(opts.publicationId, pub.versionCount);
    previous = { publicationId: opts.publicationId.toString(), version: latest.version, sha256: latest.contentHash };
  }

  progress("uploading-content");
  const mimeType = input.mimeType || "application/octet-stream";
  const { cid: contentCid } = await storage.add(input.bytes, { name: input.fileName, mimeType });

  progress("uploading-manifest");
  const manifest: PublicationManifest = {
    schema: "veripress/manifest@1",
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.tags?.length ? { tags: input.tags } : {}),
    ...(input.fileName ? { fileName: input.fileName } : {}),
    mimeType,
    size: input.bytes.byteLength,
    sha256: contentHash,
    contentCid,
    author: input.author,
    ...(previous ? { previous } : {}),
    createdAt: new Date().toISOString(),
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  const { cid: metadataCid } = await storage.add(manifestBytes, {
    name: "manifest.json",
    mimeType: "application/json",
  });

  progress("confirming");
  const result =
    opts.publicationId === undefined
      ? await client.createPublication(contentHash, contentCid, metadataCid)
      : await client.publishVersion(opts.publicationId, contentHash, contentCid, metadataCid);

  return { ...result, contentHash, contentCid, metadataCid, manifest };
}

/** Verify arbitrary bytes against the registry. Purely on-chain: no indexer trust needed. */
export async function verifyBytes(client: RegistryClient, bytes: Uint8Array): Promise<VerificationResult> {
  return verifyHash(client, await sha256Hex(bytes));
}

export async function verifyHash(client: RegistryClient, contentHash: Hex): Promise<VerificationResult> {
  const ref = await client.findByHash(contentHash);
  if (!ref) return { status: "not-found", contentHash };

  const [publication, version] = await Promise.all([
    client.getPublication(ref.publicationId),
    client.getVersion(ref.publicationId, ref.version),
  ]);

  const status = publication.retracted
    ? "verified-retracted"
    : ref.version < publication.versionCount
      ? "verified-outdated"
      : "verified";

  return { status, contentHash, publication, version, latestVersion: publication.versionCount };
}

/**
 * Full integrity audit of one version: fetch the bytes from IPFS by the CID recorded
 * on-chain, re-hash them, and compare with the on-chain hash. Detects a gateway or
 * pinning service serving altered content.
 */
export async function auditVersion(
  client: RegistryClient,
  storage: IpfsStorage,
  publicationId: bigint | number,
  version: number,
): Promise<{ ok: boolean; onChainHash: Hex; fetchedHash: Hex; manifestOk: boolean | null }> {
  const v = await client.getVersion(publicationId, version);
  const bytes = await storage.get(v.contentCid);
  const fetchedHash = await sha256Hex(bytes);

  let manifestOk: boolean | null = null;
  if (v.metadataCid) {
    // A missing or malformed manifest counts as a failed check, not a crash.
    const manifest = await loadManifest(storage, v.metadataCid);
    manifestOk = manifest !== null && manifest.sha256 === v.contentHash && manifest.contentCid === v.contentCid;
  }

  return { ok: fetchedHash === v.contentHash, onChainHash: v.contentHash, fetchedHash, manifestOk };
}

/** Fetch and parse a manifest. Returns null if it is missing or malformed. */
export async function loadManifest(storage: IpfsStorage, cid: string): Promise<PublicationManifest | null> {
  if (!cid) return null;
  try {
    const json = JSON.parse(new TextDecoder().decode(await storage.get(cid)));
    return json?.schema === "veripress/manifest@1" ? (json as PublicationManifest) : null;
  } catch {
    return null;
  }
}
