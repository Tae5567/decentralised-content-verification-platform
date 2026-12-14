import type { Hex } from "./types.js";

/**
 * SHA-256 of raw bytes, returned as a 0x-prefixed bytes32 hex string.
 *
 * Uses WebCrypto, so the same function runs in Node 20+ and every modern browser.
 * This is the value stored on-chain as `contentHash`.
 */
export async function sha256Hex(data: Uint8Array | ArrayBuffer): Promise<Hex> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return toHex(new Uint8Array(digest));
}

/** Hash a UTF-8 string (convenience for tests and text publications). */
export function sha256Text(text: string): Promise<Hex> {
  return sha256Hex(new TextEncoder().encode(text));
}

export function toHex(bytes: Uint8Array): Hex {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out as Hex;
}

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

export function isBytes32(value: string): value is Hex {
  return BYTES32.test(value);
}

/** Normalise user input ("abc…" or "0xABC…") to a lowercase 0x bytes32, or throw. */
export function normaliseHash(value: string): Hex {
  const v = value.trim().startsWith("0x") ? value.trim() : `0x${value.trim()}`;
  if (!isBytes32(v)) throw new Error(`Not a 32-byte hex hash: ${value}`);
  return v.toLowerCase() as Hex;
}
