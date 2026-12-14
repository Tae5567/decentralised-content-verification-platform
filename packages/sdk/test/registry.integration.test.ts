import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RegistryClient, RegistryError, ROLES } from "../src/client.js";
import { sha256Text } from "../src/hash.js";
import { MemoryStorage, type IpfsStorage } from "../src/storage.js";
import { auditVersion, loadManifest, publishContent, verifyBytes } from "../src/workflows.js";
import { startLocalChain, type LocalChain } from "../src/testing.js";
import type { Address } from "../src/types.js";

const enc = (s: string) => new TextEncoder().encode(s);

describe("PublishingRegistry end-to-end (anvil)", () => {
  let chain: LocalChain;
  let alice: RegistryClient;
  let bob: RegistryClient;
  let reader: RegistryClient;
  let aliceAddr: Address;
  let bobAddr: Address;
  const storage = new MemoryStorage();

  beforeAll(async () => {
    chain = await startLocalChain({ openPublishing: true });
    alice = new RegistryClient(chain.registryAddress, chain.signers[1]!);
    bob = new RegistryClient(chain.registryAddress, chain.signers[2]!);
    reader = new RegistryClient(chain.registryAddress, chain.provider);
    aliceAddr = (await chain.signers[1]!.getAddress()) as Address;
    bobAddr = (await chain.signers[2]!.getAddress()) as Address;
  });

  afterAll(async () => chain?.stop());

  it("exposes the expected role ids", async () => {
    expect(await reader.contract.PUBLISHER_ROLE!()).toBe(ROLES.PUBLISHER);
    expect(await reader.contract.MODERATOR_ROLE!()).toBe(ROLES.MODERATOR);
    expect(await reader.contract.PAUSER_ROLE!()).toBe(ROLES.PAUSER);
  });

  it("publishes, versions, verifies and audits content", async () => {
    const v1 = enc("# On-chain provenance\n\nFirst draft.");
    const out = await publishContent(alice, storage, {
      bytes: v1,
      title: "On-chain provenance",
      tags: ["web3", "publishing"],
      fileName: "article.md",
      mimeType: "text/markdown",
      author: aliceAddr,
    });
    expect(out.publicationId).toBe(1n);
    expect(out.version).toBe(1);

    const manifest = await loadManifest(storage, out.metadataCid);
    expect(manifest).toMatchObject({ title: "On-chain provenance", sha256: out.contentHash, mimeType: "text/markdown" });

    // Verified, latest
    expect((await verifyBytes(reader, v1)).status).toBe("verified");

    // Publish v2 — v1 becomes outdated but stays verifiable forever
    const v2 = enc("# On-chain provenance\n\nSecond draft, with corrections.");
    const out2 = await publishContent(
      alice,
      storage,
      { bytes: v2, title: "On-chain provenance", author: aliceAddr },
      { publicationId: out.publicationId },
    );
    expect(out2.version).toBe(2);
    expect(out2.manifest.previous).toEqual({ publicationId: "1", version: 1, sha256: out.contentHash });

    const r1 = await verifyBytes(reader, v1);
    expect(r1.status).toBe("verified-outdated");
    expect(r1.latestVersion).toBe(2);
    expect((await verifyBytes(reader, v2)).status).toBe("verified");
    expect((await verifyBytes(reader, enc("tampered"))).status).toBe("not-found");

    const history = await reader.getHistory(1n);
    expect(history.map((h) => h.contentHash)).toEqual([out.contentHash, out2.contentHash]);

    expect((await auditVersion(reader, storage, 1n, 2)).ok).toBe(true);
  });

  it("detects content altered by a storage provider", async () => {
    // A malicious gateway that serves different bytes for any CID.
    const evil: IpfsStorage = {
      add: (b) => storage.add(b),
      get: async () => enc("altered content"),
      url: (c) => c,
    };
    const r = await auditVersion(reader, evil, 1n, 1);
    expect(r.ok).toBe(false);
    expect(r.fetchedHash).not.toBe(r.onChainHash);
    expect(r.manifestOk).toBe(false);
  });

  it("rejects duplicates before sending a transaction", async () => {
    await expect(
      publishContent(bob, storage, { bytes: enc("# On-chain provenance\n\nFirst draft."), title: "copy", author: bobAddr }),
    ).rejects.toThrow(/already registered as publication #1, version 1/);
  });

  it("enforces editor permissions and decodes reverts", async () => {
    const h = await sha256Text("bob tries to edit");
    await expect(bob.publishVersion(1n, h, "bafkreibob")).rejects.toThrow(
      new RegistryError("You are not the owner or an editor of publication #1.", null),
    );

    await alice.setEditor(1n, bobAddr, true);
    expect(await reader.isEditor(1n, bobAddr)).toBe(true);
    const r = await bob.publishVersion(1n, h, "bafkreibob");
    expect(r.version).toBe(3);
    expect((await reader.getVersion(1n, 3)).publisher).toBe(bobAddr);
  });

  it("transfers ownership in two steps and retracts", async () => {
    await alice.transferOwnership(1n, bobAddr);
    expect((await reader.getPublication(1n)).pendingOwner).toBe(bobAddr);
    await bob.acceptOwnership(1n);
    expect((await reader.getPublication(1n)).owner).toBe(bobAddr);
    expect(await reader.isEditor(1n, bobAddr)).toBe(false);

    await bob.retract(1n, "Superseded by a new article");
    const r = await verifyBytes(reader, enc("# On-chain provenance\n\nSecond draft, with corrections."));
    expect(r.status).toBe("verified-retracted");
    await expect(bob.retract(1n, "again")).rejects.toThrow(/retracted and is read-only/);
  });
});
