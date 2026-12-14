import { Contract, type ContractRunner, type ContractTransactionReceipt, Interface, id, isError } from "ethers";
import { publishingRegistryAbi } from "./abi.js";
import type { Address, ContentRef, Hex, Publication, Version } from "./types.js";

export const registryInterface = new Interface(publishingRegistryAbi);

export const ROLES = {
  ADMIN: "0x0000000000000000000000000000000000000000000000000000000000000000",
  PUBLISHER: id("PUBLISHER_ROLE"),
  MODERATOR: id("MODERATOR_ROLE"),
  PAUSER: id("PAUSER_ROLE"),
} as const;

export interface TxResult {
  txHash: Hex;
  blockNumber: number;
}

export interface PublishResult extends TxResult {
  publicationId: bigint;
  version: number;
}

/** Human-readable messages for every custom error the contract can throw. */
const ERROR_MESSAGES: Record<string, (args: readonly unknown[]) => string> = {
  NotPublisher: ([a]) => `Account ${a} is not allowed to publish (missing PUBLISHER_ROLE).`,
  NotPublicationOwner: ([id]) => `Only the owner of publication #${id} can do this.`,
  NotAuthorizedForPublication: ([id]) => `You are not the owner or an editor of publication #${id}.`,
  NotPendingOwner: ([id]) => `You are not the pending owner of publication #${id}.`,
  PublicationNotFound: ([id]) => `Publication #${id} does not exist.`,
  VersionNotFound: ([id, v]) => `Publication #${id} has no version ${v}.`,
  PublicationIsRetracted: ([id]) => `Publication #${id} has been retracted and is read-only.`,
  ContentAlreadyRegistered: ([, id, v]) =>
    `This exact content is already registered as publication #${id}, version ${v}.`,
  InvalidContentHash: () => "Content hash must be a non-zero bytes32.",
  InvalidCid: () => "CID is empty or longer than 128 characters.",
  InvalidAddress: () => "Invalid address (zero address or yourself).",
  EmptyReason: () => "A retraction reason is required.",
  EnforcedPause: () => "The registry is paused by an administrator.",
  AccessControlUnauthorizedAccount: ([a, role]) => `Account ${a} lacks role ${role}.`,
};

/** Turn any ethers/contract error into a readable message. */
export function decodeRegistryError(err: unknown): string {
  const data = findRevertData(err);
  if (data) {
    try {
      const parsed = registryInterface.parseError(data);
      if (parsed) {
        const fmt = ERROR_MESSAGES[parsed.name];
        return fmt ? fmt(parsed.args) : parsed.name;
      }
    } catch {
      /* fall through */
    }
  }
  if (isError(err, "ACTION_REJECTED")) return "Transaction rejected in wallet.";
  if (err instanceof Error) return err.message;
  return String(err);
}

function findRevertData(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== "object" || depth > 5) return undefined;
  const e = err as Record<string, unknown>;
  if (typeof e.data === "string" && e.data.startsWith("0x") && e.data.length >= 10) return e.data;
  for (const key of ["error", "info", "cause", "data"]) {
    const found = findRevertData(e[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * Typed wrapper around the PublishingRegistry contract.
 * Pass a Provider for read-only use, or a Signer to send transactions.
 */
export class RegistryClient {
  readonly contract: Contract;

  constructor(
    readonly address: Address,
    runner: ContractRunner,
  ) {
    this.contract = new Contract(address, publishingRegistryAbi, runner);
  }

  // ───────────────────────────── reads ─────────────────────────────

  async totalPublications(): Promise<bigint> {
    return this.contract.totalPublications!();
  }

  async getPublication(id: bigint | number): Promise<Publication> {
    const p = await this.contract.getPublication!(id);
    return {
      id: BigInt(id),
      owner: p.owner,
      createdAt: new Date(Number(p.createdAt) * 1000),
      versionCount: Number(p.versionCount),
      pendingOwner: p.pendingOwner === "0x0000000000000000000000000000000000000000" ? null : p.pendingOwner,
      retracted: p.retracted,
    };
  }

  async getVersion(id: bigint | number, version: number): Promise<Version> {
    return toVersion(await this.contract.getVersion!(id, version), version);
  }

  async getHistory(id: bigint | number): Promise<Version[]> {
    const rows = await this.contract.getVersionHistory!(id);
    return rows.map((r: RawVersion, i: number) => toVersion(r, i + 1));
  }

  async findByHash(hash: Hex): Promise<ContentRef | null> {
    const [found, ref] = await this.contract.findByHash!(hash);
    return found ? { publicationId: ref.publicationId, version: Number(ref.version) } : null;
  }

  async verify(id: bigint | number, version: number, hash: Hex): Promise<boolean> {
    return this.contract.verify!(id, version, hash);
  }

  async isEditor(id: bigint | number, account: Address): Promise<boolean> {
    return this.contract.isEditor!(id, account);
  }

  async canPublish(account: Address): Promise<boolean> {
    return this.contract.canPublish!(account);
  }

  async isPaused(): Promise<boolean> {
    return this.contract.paused!();
  }

  // ───────────────────────────── writes ────────────────────────────

  async createPublication(contentHash: Hex, contentCid: string, metadataCid = ""): Promise<PublishResult> {
    const receipt = await this.send("createPublication", [contentHash, contentCid, metadataCid]);
    return { ...this.extractPublished(receipt), ...txInfo(receipt) };
  }

  async publishVersion(
    id: bigint | number,
    contentHash: Hex,
    contentCid: string,
    metadataCid = "",
  ): Promise<PublishResult> {
    const receipt = await this.send("publishVersion", [id, contentHash, contentCid, metadataCid]);
    return { ...this.extractPublished(receipt), ...txInfo(receipt) };
  }

  async setEditor(id: bigint | number, editor: Address, allowed: boolean): Promise<TxResult> {
    return txInfo(await this.send("setEditor", [id, editor, allowed]));
  }

  async transferOwnership(id: bigint | number, newOwner: Address): Promise<TxResult> {
    return txInfo(await this.send("transferPublicationOwnership", [id, newOwner]));
  }

  async acceptOwnership(id: bigint | number): Promise<TxResult> {
    return txInfo(await this.send("acceptPublicationOwnership", [id]));
  }

  async retract(id: bigint | number, reason: string): Promise<TxResult> {
    return txInfo(await this.send("retractPublication", [id, reason]));
  }

  /**
   * Simulates first (eth_call) so reverts surface with a decoded reason before the
   * user pays gas, then sends and waits for one confirmation.
   */
  private async send(method: string, args: unknown[]): Promise<ContractTransactionReceipt> {
    const fn = this.contract.getFunction(method);
    try {
      await fn.staticCall(...args);
      const tx = await fn.send(...args);
      const receipt = await tx.wait();
      if (!receipt || receipt.status !== 1) throw new Error(`Transaction ${tx.hash} failed`);
      return receipt;
    } catch (err) {
      throw new RegistryError(decodeRegistryError(err), err);
    }
  }

  private extractPublished(receipt: ContractTransactionReceipt) {
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== this.address.toLowerCase()) continue;
      const parsed = registryInterface.parseLog(log);
      if (parsed?.name === "VersionPublished") {
        return { publicationId: parsed.args.publicationId as bigint, version: Number(parsed.args.version) };
      }
    }
    throw new Error("VersionPublished event not found in receipt");
  }
}

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly cause: unknown,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

interface RawVersion {
  contentHash: string;
  publisher: string;
  timestamp: bigint;
  contentCid: string;
  metadataCid: string;
}

function toVersion(v: RawVersion, version: number): Version {
  return {
    version,
    contentHash: v.contentHash as Hex,
    publisher: v.publisher as Address,
    timestamp: new Date(Number(v.timestamp) * 1000),
    contentCid: v.contentCid,
    metadataCid: v.metadataCid,
  };
}

function txInfo(r: ContractTransactionReceipt): TxResult {
  return { txHash: r.hash as Hex, blockNumber: r.blockNumber };
}
