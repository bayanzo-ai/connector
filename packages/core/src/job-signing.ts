import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

/**
 * Ed25519 signing of connector jobs (docs/connector-architecture.md §5.1).
 * The API signs with a private key only it holds; connectors verify with public keys they trust.
 * Keys travel as raw 32-byte values in base64: the private key is the seed, the public key the point.
 */

// DER prefixes that wrap a raw 32-byte Ed25519 key as PKCS#8 (private) or SPKI (public).
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function raw32(base64: string, what: string): Buffer {
  const b = Buffer.from(base64, "base64");
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes, base64-encoded`);
  return b;
}

export function ed25519PrivateKey(seedBase64: string): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw32(seedBase64, "Ed25519 private key")]), format: "der", type: "pkcs8" });
}

export function ed25519PublicKey(publicKeyBase64: string): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw32(publicKeyBase64, "Ed25519 public key")]), format: "der", type: "spki" });
}

/** Raw public key (base64) of a private or public Ed25519 key. */
export function ed25519PublicKeyBase64(key: KeyObject): string {
  const spki = (key.type === "private" ? createPublicKey(key) : key).export({ format: "der", type: "spki" });
  return spki.subarray(SPKI_PREFIX.length).toString("base64");
}

/** Stable key id: "k" + first 12 hex chars of SHA-256 of the raw public key. */
export function signingKeyId(publicKeyBase64: string): string {
  return `k${createHash("sha256").update(raw32(publicKeyBase64, "Ed25519 public key")).digest("hex").slice(0, 12)}`;
}

export function signJobPayload(privateKey: KeyObject, payload: string): string {
  return sign(null, Buffer.from(payload), privateKey).toString("base64");
}

export function verifyJobPayload(publicKey: KeyObject, payload: string, signatureBase64: string): boolean {
  const sig = Buffer.from(signatureBase64, "base64");
  if (sig.length !== 64) return false;
  try {
    return verify(null, Buffer.from(payload), publicKey, sig);
  } catch {
    return false;
  }
}
