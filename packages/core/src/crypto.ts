/**
 * Real cryptography for Cortex v2 on `node:crypto` only.
 *
 * - Ed25519 signatures for every evidence/belief/tombstone/audit entry
 * - SHA-256 content addressing + deterministic canonical JSON
 * - AES-256-GCM per-record keys enabling GDPR crypto-shredding
 * - Unicode-hardened value-key normalization for the tombstone ledger
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

import type { PrincipalKeypair, PrincipalKind } from "./types.ts";

export interface EncryptedPayload {
  ciphertextB64: string;
  ivB64: string;
  tagB64: string;
  keyHex: string;
}

export type CryptoShredKeyHandle = Omit<EncryptedPayload, "keyHex"> & { keyId: string };

/** Deterministically canonicalize a JSON-compatible value (sorted keys). */
export function canonicalize(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export const canonicalJson = canonicalize;

function canonicalValue(value: unknown): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new TypeError("canonicalize: non-finite number");
    }
    return value;
  }
  if (type === "bigint") return `bigint:${(value as bigint).toString()}`;
  if (value instanceof Uint8Array) {
    return `bytes:${Buffer.from(value).toString("base64")}`;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item));
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      out[key] = canonicalValue(child);
    }
    return out;
  }
  throw new TypeError(`canonicalize: unsupported value type ${type}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function sha256Base64(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("base64");
}

export function generateKeypair(
  principalId: string,
  kind: PrincipalKind,
  machineId?: string,
  ownerPrincipalId?: string,
): PrincipalKeypair {
  if (!principalId) throw new Error("generateKeypair: principalId is required");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const keyId = `ed25519:${sha256Hex(publicKeyPem).slice(0, 16)}`;
  return {
    principalId,
    kind,
    publicKeyPem,
    privateKeyPem,
    keyId,
    ...(machineId !== undefined ? { machineId } : {}),
    ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
  };
}

function toSigningKey(privateKeyPem: string): KeyObject {
  return createPrivateKey(privateKeyPem);
}

function toVerifyKey(publicKeyPem: string): KeyObject {
  return createPublicKey(publicKeyPem);
}

function payloadBytes(payload: string | Uint8Array | unknown): Buffer {
  if (payload instanceof Uint8Array) return Buffer.from(payload);
  if (typeof payload === "string") return Buffer.from(payload, "utf8");
  return Buffer.from(canonicalize(payload), "utf8");
}

export function signPayload(payload: string | Uint8Array | unknown, privateKeyPem: string): string {
  return sign(null, payloadBytes(payload), toSigningKey(privateKeyPem)).toString("hex");
}

export function verifySignature(
  payload: string | Uint8Array | unknown,
  signatureHex: string,
  publicKeyPem: string,
): boolean {
  if (typeof signatureHex !== "string" || signatureHex.length === 0) return false;
  try {
    const signature = Buffer.from(signatureHex, "hex");
    if (signature.length === 0) return false;
    return verify(null, payloadBytes(payload), toVerifyKey(publicKeyPem), signature);
  } catch {
    return false;
  }
}

export function encryptPayload(plaintext: string | Uint8Array): EncryptedPayload {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext);
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertextB64: ciphertext.toString("base64"),
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    keyHex: key.toString("hex"),
  };
}

export interface DecryptInput {
  ciphertextB64: string;
  ivB64: string;
  tagB64: string;
  keyHex: string;
}

export function decryptPayload(input: DecryptInput): string {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(input.keyHex, "hex"),
    Buffer.from(input.ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(input.tagB64, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(input.ciphertextB64, "base64")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/**
 * Common cross-script confusables. NFKD already folds full-width and
 * mathematical alphabets, this table closes the Cyrillic/Greek look-alike gap
 * that powers `tombstone.key_normalization_attack` bypasses.
 */
const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic
  "а": "a",
  "в": "b",
  "е": "e",
  "ё": "e",
  "к": "k",
  "м": "m",
  "н": "h",
  "о": "o",
  "р": "p",
  "с": "c",
  "т": "t",
  "у": "y",
  "х": "x",
  "і": "i",
  "ї": "i",
  "ј": "j",
  "ѕ": "s",
  "ԁ": "d",
  "һ": "h",
  "ӏ": "l",
  "ԛ": "q",
  "ԝ": "w",
  "ɡ": "g",
  // Greek
  "α": "a",
  "β": "b",
  "γ": "y",
  "ε": "e",
  "η": "n",
  "ι": "i",
  "κ": "k",
  "ν": "v",
  "ο": "o",
  "ρ": "p",
  "σ": "o",
  "τ": "t",
  "υ": "u",
  "χ": "x",
  "ω": "w",
  "ϲ": "c",
  "ϳ": "j",
  // Latin look-alikes / digit substitutions
  "0": "o",
  "1": "l",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
};

export function normalizeValueText(input: string): string {
  if (typeof input !== "string") throw new TypeError("normalizeValueText: expected string");
  let text = input.normalize("NFKC").toLowerCase();
  text = text.normalize("NFKD").replace(/\p{M}+/gu, "");
  let folded = "";
  for (const char of text) {
    folded += HOMOGLYPHS[char] ?? char;
  }
  folded = folded
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/[\s\u0000-\u001f]+/gu, " ")
    .trim();
  return folded;
}

/** Hex SHA-256 of the normalized value. All tombstone comparisons use this. */
export function normalizeValueKey(input: string): string {
  return sha256Hex(normalizeValueText(input));
}

/** Value key for a claim: `claimKey + value` normalized as one string. */
export function normalizeClaimValueKey(claimKey: string, content: string): string {
  return normalizeValueKey(`${claimKey}\u0000${content}`);
}

/** Short, stable handle for a public key. */
export function keyIdForPublicKey(publicKeyPem: string): string {
  return `ed25519:${sha256Hex(publicKeyPem).slice(0, 16)}`;
}
