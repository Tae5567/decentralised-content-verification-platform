import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { isBytes32, normaliseHash, sha256Hex, sha256Text } from "../src/hash.js";
import { MemoryStorage, isValidCid, rawCid } from "../src/storage.js";
import { decodeRegistryError, registryInterface } from "../src/client.js";

describe("hashing", () => {
  it("matches the NIST SHA-256 test vector for 'abc'", async () => {
    expect(await sha256Text("abc")).toBe("0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("hashes empty input", async () => {
    expect(await sha256Hex(new Uint8Array())).toBe(
      "0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("detects a single changed byte", async () => {
    const a = new TextEncoder().encode("The quick brown fox");
    const b = new TextEncoder().encode("The quick brown fax");
    expect(await sha256Hex(a)).not.toBe(await sha256Hex(b));
  });

  it("normalises user-entered hashes", () => {
    const h = "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";
    expect(normaliseHash(h)).toBe(`0x${h.toLowerCase()}`);
    expect(isBytes32(normaliseHash(` 0x${h} `))).toBe(true);
    expect(() => normaliseHash("0x1234")).toThrow();
  });
});

describe("content addressing", () => {
  it("raw CIDv1 embeds the same SHA-256 that goes on-chain", async () => {
    const bytes = new TextEncoder().encode("hello ipfs");
    const cid = CID.parse(await rawCid(bytes));
    const digestHex = `0x${Buffer.from(cid.multihash.digest).toString("hex")}`;
    expect(cid.version).toBe(1);
    expect(digestHex).toBe(await sha256Hex(bytes));
  });

  it("MemoryStorage round-trips bytes", async () => {
    const s = new MemoryStorage();
    const { cid } = await s.add(new Uint8Array([1, 2, 3]));
    expect(isValidCid(cid)).toBe(true);
    expect(await s.get(cid)).toEqual(new Uint8Array([1, 2, 3]));
    await expect(s.get("bafkreiunknown")).rejects.toThrow();
  });
});

describe("error decoding", () => {
  it("turns custom-error revert data into readable text", () => {
    const data = registryInterface.encodeErrorResult("ContentAlreadyRegistered", [`0x${"11".repeat(32)}`, 7n, 2]);
    expect(decodeRegistryError({ data })).toBe("This exact content is already registered as publication #7, version 2.");
  });

  it("finds revert data nested inside provider errors", () => {
    const data = registryInterface.encodeErrorResult("PublicationIsRetracted", [3n]);
    expect(decodeRegistryError({ info: { error: { data } } })).toMatch(/#3 has been retracted/);
  });
});
