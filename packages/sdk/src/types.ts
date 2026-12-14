export type Hex = `0x${string}`;
export type Address = `0x${string}`;

export interface Publication {
  id: bigint;
  owner: Address;
  createdAt: Date;
  versionCount: number;
  pendingOwner: Address | null;
  retracted: boolean;
}

export interface Version {
  version: number;
  contentHash: Hex;
  publisher: Address;
  timestamp: Date;
  contentCid: string;
  metadataCid: string;
}

export interface ContentRef {
  publicationId: bigint;
  version: number;
}

/**
 * JSON manifest stored on IPFS next to each piece of content. Its CID goes on-chain
 * as `metadataCid`, so the manifest itself is tamper-evident.
 */
export interface PublicationManifest {
  schema: "veripress/manifest@1";
  title: string;
  description?: string;
  tags?: string[];
  fileName?: string;
  mimeType: string;
  size: number;
  sha256: Hex;
  contentCid: string;
  author: Address;
  /** Set on version >= 2: links back to what this version supersedes. */
  previous?: { publicationId: string; version: number; sha256: Hex };
  createdAt: string;
}

export type VerificationStatus =
  | "verified" //          hash found, publication live, this is the latest version
  | "verified-outdated" // hash found, but a newer version exists
  | "verified-retracted" // hash found, but the publication was retracted
  | "not-found"; //        hash never registered

export interface VerificationResult {
  status: VerificationStatus;
  contentHash: Hex;
  publication?: Publication;
  version?: Version;
  latestVersion?: number;
}
