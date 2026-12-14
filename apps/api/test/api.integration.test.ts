/**
 * Full-stack test: anvil chain + PostgreSQL + indexer + HTTP API.
 * Requires TEST_DATABASE_URL (a throwaway database — it is wiped) and `anvil` on PATH.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage, RegistryClient, publishContent, sha256Text, type Address } from "@veripress/sdk";
import { startLocalChain, type LocalChain } from "@veripress/sdk/testing";
import { createPool, migrate, type Db } from "../src/db.js";
import { Indexer } from "../src/indexer.js";
import { createApp } from "../src/app.js";
import { FileSystemStorage } from "../src/storage.js";

const DB_URL = process.env.TEST_DATABASE_URL;
const enc = (s: string) => new TextEncoder().encode(s);

describe.skipIf(!DB_URL)("API + indexer (anvil + postgres)", () => {
  let chain: LocalChain;
  let db: Db;
  let indexer: Indexer;
  let server: Server;
  let base: string;
  let alice: RegistryClient;
  let bob: RegistryClient;
  let aliceAddr: Address;
  let bobAddr: Address;
  const storage = new MemoryStorage();

  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, init);
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    chain = await startLocalChain();
    db = createPool(DB_URL!);
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db);

    indexer = new Indexer(db, chain.provider, storage, {
      registryAddress: chain.registryAddress,
      startBlock: chain.deployBlock,
      confirmations: 0,
      batchSize: 3, // tiny batches to exercise range pagination
      pollIntervalMs: 50,
      log: () => {},
    });

    const app = createApp({
      db,
      storage,
      indexer,
      registryAddress: chain.registryAddress,
      chainId: 31337,
      corsOrigin: "*",
      maxUploadBytes: 1024,
    });
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    alice = new RegistryClient(chain.registryAddress, chain.signers[1]!);
    bob = new RegistryClient(chain.registryAddress, chain.signers[2]!);
    aliceAddr = (await chain.signers[1]!.getAddress()) as Address;
    bobAddr = (await chain.signers[2]!.getAddress()) as Address;
  });

  afterAll(async () => {
    server?.close();
    await db?.end();
    await chain?.stop();
  });

  it("indexes publications, versions, editors, transfers and retractions", async () => {
    const a = await publishContent(alice, storage, {
      bytes: enc("Solidity storage layout, explained"),
      title: "Solidity storage layout",
      description: "Slots, packing and mappings",
      tags: ["solidity", "evm"],
      author: aliceAddr,
    });
    await publishContent(alice, storage, { bytes: enc("Solidity storage layout, v2"), title: "Solidity storage layout (rev. 2)", author: aliceAddr }, { publicationId: a.publicationId });
    const b = await publishContent(bob, storage, {
      bytes: enc("IPFS pinning strategies"),
      title: "IPFS pinning strategies",
      tags: ["ipfs"],
      author: bobAddr,
    });
    await alice.setEditor(a.publicationId, bobAddr, true);
    await bob.transferOwnership(b.publicationId, aliceAddr);
    await bob.retract(b.publicationId, "Outdated advice");

    const applied = await indexer.syncOnce();
    expect(applied).toBeGreaterThanOrEqual(8);

    const pub = await api(`/api/publications/${a.publicationId}`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({
      owner: aliceAddr.toLowerCase(),
      version_count: 2,
      title: "Solidity storage layout (rev. 2)", // follows the latest version
      retracted: false,
      editors: [bobAddr.toLowerCase()],
    });
    expect(pub.body.versions.map((v: { version: number }) => v.version)).toEqual([1, 2]);
    expect(pub.body.versions[0]).toMatchObject({ metadata_status: "ok", tags: ["solidity", "evm"] });

    const retracted = await api(`/api/publications/${b.publicationId}`);
    expect(retracted.body).toMatchObject({
      retracted: true,
      retract_reason: "Outdated advice",
      pending_owner: null, // retraction cancels the pending transfer
    });
  });

  it("replaying the same blocks is idempotent", async () => {
    await db.query("UPDATE sync_state SET last_block = $1", [chain.deployBlock - 1]);
    expect(await indexer.syncOnce()).toBe(0);
    const { body } = await api("/api/stats");
    expect(body).toEqual({ publications: 2, versions: 3, publishers: 2, retracted: 1 });
  });

  it("searches by full text, owner and status", async () => {
    expect((await api("/api/publications?q=storage")).body.items.map((p: { id: string }) => p.id)).toEqual(["1"]);
    expect((await api("/api/publications?q=pinning")).body.total).toBe(1);
    expect((await api(`/api/publications?owner=${bobAddr}`)).body.total).toBe(1);
    expect((await api("/api/publications?status=retracted")).body.items[0].id).toBe("2");
    expect((await api("/api/publications?owner=nope")).status).toBe(400);
  });

  it("verifies hashes via the index", async () => {
    const latest = await api(`/api/verify/${await sha256Text("Solidity storage layout, v2")}`);
    expect(latest.body).toMatchObject({ status: "verified", publication_id: "1", version: 2 });
    const old = await api(`/api/verify/${await sha256Text("Solidity storage layout, explained")}`);
    expect(old.body.status).toBe("verified-outdated");
    expect((await api(`/api/verify/${await sha256Text("IPFS pinning strategies")}`)).body.status).toBe(
      "verified-retracted",
    );
    expect((await api(`/api/verify/${await sha256Text("never published")}`)).body.status).toBe("not-found");
    expect((await api("/api/verify/0x1234")).status).toBe(400);
  });

  it("ignores manifests that describe different content", async () => {
    const realHash = await sha256Text("honest bytes");
    const { cid: contentCid } = await storage.add(enc("honest bytes"));
    const { cid: lyingManifest } = await storage.add(
      enc(JSON.stringify({ schema: "veripress/manifest@1", title: "Fake title", mimeType: "text/plain", size: 1, sha256: `0x${"00".repeat(32)}`, contentCid, author: aliceAddr, createdAt: "" })),
    );
    await alice.createPublication(realHash, contentCid, lyingManifest);
    await indexer.syncOnce();
    const { body } = await api("/api/publications/3");
    expect(body.title).toBeNull();
    expect(body.versions[0].metadata_status).toBe("mismatch");
  });

  it("serves the account view and activity feed", async () => {
    const acct = await api(`/api/accounts/${bobAddr}`);
    expect(acct.body.owned.map((p: { id: string }) => p.id)).toEqual(["2"]);
    expect(acct.body.editing.map((p: { id: string }) => p.id)).toEqual(["1"]);
    const activity = await api("/api/activity?limit=50");
    expect(activity.body.map((e: { name: string }) => e.name)).toContain("PublicationRetracted");
  });

  it("uploads to local content-addressed storage and enforces limits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veripress-"));
    const fsStorage = new FileSystemStorage(dir, "http://x");
    const app = createApp({
      db,
      storage: fsStorage,
      registryAddress: chain.registryAddress,
      chainId: 31337,
      corsOrigin: "*",
      maxUploadBytes: 16,
    });
    const s = app.listen(0);
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    try {
      const up = await fetch(`${url}/api/ipfs`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
      expect(up.status).toBe(201);
      const { cid } = await up.json();
      const got = await fetch(`${url}/api/ipfs/${cid}`);
      expect(await got.text()).toBe("hello");
      expect(got.headers.get("content-type")).toContain("text/plain");
      expect(got.headers.get("content-security-policy")).toBe("sandbox");

      // JSON manifests must be stored byte-for-byte, not parsed.
      const json = await fetch(`${url}/api/ipfs`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
      expect(json.status).toBe(201);
      expect(await (await fetch(`${url}/api/ipfs/${(await json.json()).cid}`)).text()).toBe('{"a":1}');

      expect((await fetch(`${url}/api/ipfs`, { method: "POST", body: "x".repeat(17) })).status).toBe(413);
      expect((await fetch(`${url}/api/ipfs/..%2F..%2Fetc%2Fpasswd`)).status).toBe(400);
    } finally {
      s.close();
    }
  });
});
