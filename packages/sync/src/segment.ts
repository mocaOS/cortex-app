/**
 * `cortex/sync-segment@1` — the sealed unit of encrypted replica exchange.
 *
 * Doc 11 §5.1 defines the segment as the only thing that crosses a transport:
 * a scope's records (or its tombstone stream) are canonicalised, encrypted with
 * a **per-scope AES-256-GCM key**, signed by the sealing replica, and named by
 * `(authorHash, seqTo)`. Two rules make the format safe to hand to an
 * untrusted bucket:
 *
 * - **No plaintext metadata.** `scopeHash = sha256(scopeId)` and
 *   `authorHash = sha256(principalId)`, so an operator sees opaque hashes, not
 *   a customer's scope name, a record title or an evidence body.
 * - **Metadata is authenticated, not just signed.** The AES-GCM AAD binds
 *   `{schema, stream, scopeHash, authorHash, seqFrom, seqTo, prevSegmentHash,
 *   sealedAt, keyId}`. A relay that rewrites `seqTo` breaks the auth tag even
 *   if it can recompute the (public) `segmentHash`; a relay that cannot sign
 *   for the author also breaks the Ed25519 transport seal.
 *
 * Keys are distributed out of band (doc 11 §5.5): a scope key is wrapped for a
 * replica with ephemeral **X25519 ECDH + HKDF-SHA256**, so the bucket operator
 * never sees a key. Everything here uses `node:crypto` only — no new runtime
 * dependency, no new environment variable.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  createPrivateKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import {
  canonicalize,
  CortexError,
  sha256Hex,
  signPayload,
  verifySignature,
  type PrincipalKeypair,
  type SyncBundle,
} from "@mocaos/cortex-core";

/** Frozen wire schema id (doc 11 contract list). */
export const SYNC_SEGMENT_SCHEMA = "cortex/sync-segment@1";

/** Key-wrap schema id, domain-separated from the segment itself. */
export const SYNC_KEY_WRAP_SCHEMA = "cortex/sync-key-wrap@1";

/** Opaque-blob schema for payloads that are not segments (deletion receipts). */
export const SYNC_BLOB_SCHEMA = "cortex/sync-blob@1";

/** Tombstones have their own stream so they can be fetched **first** (§5.1). */
export type SyncSegmentStream = "tombstones" | "records";

export interface SyncSegmentCipher {
  alg: "A256GCM";
  ivB64: string;
  tagB64: string;
  keyId: string;
}

/**
 * A sealed, immutable sync segment. Named by `(authorHash, seqTo)`; a re-seal
 * with different content at the same range is equivocation (§5.1).
 */
export interface SyncSegmentEnvelope {
  schema: typeof SYNC_SEGMENT_SCHEMA;
  stream: SyncSegmentStream;
  /** `sha256(scopeId)` — no plaintext scope name in metadata or object keys. */
  scopeHash: string;
  /** `sha256(principalId)` of the sealing replica. */
  authorHash: string;
  seqFrom: number;
  seqTo: number;
  prevSegmentHash: string | null;
  sealedAt: string;
  cipher: SyncSegmentCipher;
  ciphertextB64: string;
  /** Ed25519 seal by the author over the canonical header + ciphertext digest. */
  signature: string;
  /** `sha256(canonical(envelope minus signature/segmentHash))`. */
  segmentHash: string;
}

/** Per-scope AES-256 key plus its deterministic, non-secret handle. */
export interface ScopeSyncKey {
  scopeKey: Uint8Array;
  keyId: string;
}

/** What a transport needs to seal/open segments for one scope. */
export interface SyncEncryptionOptions {
  /** 32-byte AES-256-GCM scope key (wrapped out of band with X25519+HKDF). */
  scopeKey: Uint8Array;
  /** Deterministic handle: `sk_<16 hex of sha256(scopeKey)>`. */
  keyId: string;
  /** Ed25519 principal that seals segments this replica publishes. */
  signer: PrincipalKeypair;
  /**
   * Peer Ed25519 public keys, keyed by replica id **or** by `authorHash`.
   * A peer id is hashed on lookup, so passing plaintext replica ids never
   * puts them on the wire.
   */
  peerPublicKeys?: Record<string, string>;
}

/** Replica key-exchange keypair (X25519, never an identity key). */
export interface SyncExchangeKeypair {
  publicKeyPem: string;
  privateKeyPem: string;
  keyId: string;
}

/** A scope key wrapped for exactly one replica. */
export interface WrappedScopeKey {
  schema: typeof SYNC_KEY_WRAP_SCHEMA;
  /** Handle of the wrapped scope key. */
  keyId: string;
  ephemeralPublicKeyPem: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
}

export interface SealSyncSegmentInput {
  /** Plaintext scope id — hashed before it reaches the envelope. */
  scopeId: string;
  /** Plaintext author principal id — hashed before it reaches the envelope. */
  authorId: string;
  stream: SyncSegmentStream;
  seqFrom: number;
  seqTo: number;
  prevSegmentHash?: string | null;
  /** Canonical JSON payload: a `SyncBundle` or a tombstone slice of one. */
  payload: unknown;
  scopeKey: Uint8Array;
  keyId: string;
  signer: PrincipalKeypair;
  /** Defaults to `new Date().toISOString()`. */
  sealedAt?: string;
}

export interface OpenSyncSegmentOptions {
  /** When set, the envelope must bind this scope (`sync.scope_mismatch`). */
  scopeId?: string;
  /** When set, the envelope must bind this author (`sync.scope_mismatch`). */
  authorId?: string;
  /**
   * When set, the envelope's `authorHash` must equal this hash
   * (`sync.peer_key_mismatch`). A transport passes the hash taken from the
   * peer's head/path so a pinned peer cannot forge another author's slot.
   */
  authorHash?: string;
  /** When set, the envelope must belong to this stream. */
  stream?: SyncSegmentStream;
}

export interface OpenedSyncSegment<T = SyncBundle> {
  payload: T;
  envelope: SyncSegmentEnvelope;
  scopeHash: string;
  authorHash: string;
}

/** `sha256(scopeId)` — the only scope identifier that leaves a replica. */
export function syncScopeHash(scopeId: string): string {
  return sha256Hex(scopeId);
}

/** `sha256(principalId)` — the only author identifier that leaves a replica. */
export function syncAuthorHash(principalId: string): string {
  return sha256Hex(principalId);
}

/** Deterministic key handle: `sk_<16 hex of sha256(key)>`. */
export function syncScopeKeyId(scopeKey: Uint8Array): string {
  return `sk_${sha256Hex(scopeKey).slice(0, 16)}`;
}

/** Fresh 32-byte scope key with its deterministic handle. */
export function generateScopeSyncKey(): ScopeSyncKey {
  const scopeKey = new Uint8Array(randomBytes(32));
  return { scopeKey, keyId: syncScopeKeyId(scopeKey) };
}

/** Fresh X25519 keypair for wrapping a scope key to a replica. */
export function generateSyncExchangeKeypair(): SyncExchangeKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    publicKeyPem,
    privateKeyPem,
    keyId: `x25519:${sha256Hex(publicKeyPem).slice(0, 16)}`,
  };
}

/**
 * Wrap a scope key for one replica: ephemeral X25519 ECDH, HKDF-SHA256 with
 * `info = "cortex/sync-key-wrap@1:<keyId>"`, then AES-256-GCM. The ephemeral
 * public key and `keyId` are bound into the AAD, so a swapped ephemeral key
 * fails the auth tag instead of yielding a wrong key.
 */
export function wrapScopeKeyForReplica(
  scopeKey: Uint8Array,
  keyId: string,
  replicaX25519PublicPem: string,
): WrappedScopeKey {
  const key = scopeKeyBytes(scopeKey);
  const derivedKeyId = syncScopeKeyId(key);
  if (keyId !== derivedKeyId) {
    throw new CortexError(
      "sync.segment_key_mismatch",
      `scope key does not match keyId ${keyId} (derived ${derivedKeyId})`,
    );
  }
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralPublicKeyPem = ephemeral.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  let shared: Buffer;
  try {
    const recipient = createPublicKey(replicaX25519PublicPem);
    shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  } catch {
    throw new CortexError("sync.segment_key_mismatch", "replica X25519 public key is invalid");
  }
  const wrappingKey = deriveWrapKey(shared, keyId, ephemeralPublicKeyPem);
  const iv = randomBytes(12);
  const aad = wrapAad(keyId, ephemeralPublicKeyPem);
  const cipher = createCipheriv("aes-256-gcm", wrappingKey, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(key)), cipher.final()]);
  return {
    schema: SYNC_KEY_WRAP_SCHEMA,
    keyId,
    ephemeralPublicKeyPem,
    ivB64: iv.toString("base64"),
    tagB64: cipher.getAuthTag().toString("base64"),
    ciphertextB64: ciphertext.toString("base64"),
  };
}

/**
 * Unwrap a scope key with the recipient replica's X25519 private key.
 * Fails closed: a wrong replica, a swapped ephemeral key or a tampered `keyId`
 * is `sync.segment_decrypt_failed`; a key that decrypts but is not the key the
 * `keyId` names is `sync.segment_key_mismatch`.
 */
export function unwrapScopeKeyForReplica(
  wrapped: WrappedScopeKey,
  replicaX25519PrivatePem: string,
): { scopeKey: Uint8Array; keyId: string } {
  if (!wrapped || typeof wrapped !== "object" || wrapped.schema !== SYNC_KEY_WRAP_SCHEMA) {
    throw new CortexError("sync.segment_corrupt", "key wrap envelope has an unknown schema");
  }
  if (
    typeof wrapped.keyId !== "string" ||
    typeof wrapped.ephemeralPublicKeyPem !== "string" ||
    typeof wrapped.ivB64 !== "string" ||
    typeof wrapped.tagB64 !== "string" ||
    typeof wrapped.ciphertextB64 !== "string"
  ) {
    throw new CortexError("sync.segment_corrupt", "key wrap envelope is incomplete");
  }
  let ephemeral: ReturnType<typeof createPublicKey>;
  let recipient: ReturnType<typeof createPrivateKey>;
  let shared: Buffer;
  try {
    ephemeral = createPublicKey(wrapped.ephemeralPublicKeyPem);
    recipient = createPrivateKey(replicaX25519PrivatePem);
    shared = diffieHellman({ privateKey: recipient, publicKey: ephemeral });
  } catch {
    throw new CortexError("sync.segment_key_mismatch", "X25519 key material is invalid");
  }
  const wrappingKey = deriveWrapKey(shared, wrapped.keyId, wrapped.ephemeralPublicKeyPem);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      wrappingKey,
      Buffer.from(wrapped.ivB64, "base64"),
    );
    decipher.setAAD(Buffer.from(wrapAad(wrapped.keyId, wrapped.ephemeralPublicKeyPem), "utf8"));
    decipher.setAuthTag(Buffer.from(wrapped.tagB64, "base64"));
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(wrapped.ciphertextB64, "base64")),
      decipher.final(),
    ]);
  } catch {
    throw new CortexError(
      "sync.segment_decrypt_failed",
      "wrapped scope key did not authenticate for this replica",
    );
  }
  if (plaintext.length !== 32) {
    throw new CortexError("sync.segment_key_mismatch", "unwrapped scope key is not 32 bytes");
  }
  const scopeKey = new Uint8Array(plaintext);
  if (syncScopeKeyId(scopeKey) !== wrapped.keyId) {
    throw new CortexError(
      "sync.segment_key_mismatch",
      `unwrapped scope key does not match keyId ${wrapped.keyId}`,
    );
  }
  return { scopeKey, keyId: wrapped.keyId };
}

/**
 * Seal a segment. The header is bound into the AES-GCM AAD and signed by the
 * author over the ciphertext digest, so metadata tampering fails **both**
 * checks without the receiver ever needing the plaintext.
 */
export function sealSyncSegment(input: SealSyncSegmentInput): SyncSegmentEnvelope {
  const key = scopeKeyBytes(input.scopeKey);
  const derivedKeyId = syncScopeKeyId(key);
  if (input.keyId !== derivedKeyId) {
    throw new CortexError(
      "sync.segment_key_mismatch",
      `scope key does not match keyId ${input.keyId} (derived ${derivedKeyId})`,
    );
  }
  if (!input.signer.privateKeyPem) {
    throw new Error("sealSyncSegment: signer has no private key");
  }
  assertRange(input.seqFrom, input.seqTo);
  const prevSegmentHash = input.prevSegmentHash ?? null;
  if (prevSegmentHash !== null && !isHexHash(prevSegmentHash)) {
    throw new CortexError("sync.segment_corrupt", "prevSegmentHash is not a sha256 hex digest");
  }
  const sealedAt = input.sealedAt ?? new Date().toISOString();
  const scopeHash = syncScopeHash(input.scopeId);
  const authorHash = syncAuthorHash(input.authorId);
  const aad = segmentAad({
    schema: SYNC_SEGMENT_SCHEMA,
    stream: input.stream,
    scopeHash,
    authorHash,
    seqFrom: input.seqFrom,
    seqTo: input.seqTo,
    prevSegmentHash,
    sealedAt,
    keyId: input.keyId,
  });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(canonicalize(input.payload), "utf8")),
    cipher.final(),
  ]);
  const ciphertextB64 = ciphertext.toString("base64");
  const cipherMeta: SyncSegmentCipher = {
    alg: "A256GCM",
    ivB64: iv.toString("base64"),
    tagB64: cipher.getAuthTag().toString("base64"),
    keyId: input.keyId,
  };
  const body: Omit<SyncSegmentEnvelope, "signature" | "segmentHash"> = {
    schema: SYNC_SEGMENT_SCHEMA,
    stream: input.stream,
    scopeHash,
    authorHash,
    seqFrom: input.seqFrom,
    seqTo: input.seqTo,
    prevSegmentHash,
    sealedAt,
    cipher: cipherMeta,
    ciphertextB64,
  };
  const draft: SyncSegmentEnvelope = {
    ...body,
    signature: "",
    segmentHash: "",
  };
  const signature = signPayload(
    syncSegmentSigningPayload(draft),
    input.signer.privateKeyPem,
  );
  const segmentHash = sha256Hex(canonicalize(body));
  return { ...body, signature, segmentHash };
}

/**
 * Open and verify a segment. Order matters and is intentional: envelope shape,
 * `segmentHash`, Ed25519 transport seal, `keyId`, then AES-GCM (AAD + tag) and
 * finally JSON parse. Nothing is returned until every check passed.
 */
export function openSyncSegment<T = SyncBundle>(
  envelope: SyncSegmentEnvelope,
  scopeKey: Uint8Array,
  authorPublicKeyPem: string,
  options: OpenSyncSegmentOptions = {},
): OpenedSyncSegment<T> {
  assertEnvelopeShape(envelope);
  if (syncSegmentHash(envelope) !== envelope.segmentHash) {
    throw new CortexError(
      "sync.segment_corrupt",
      `segment ${envelope.authorHash}/${envelope.seqTo} failed content addressing`,
    );
  }
  if (!verifySignature(syncSegmentSigningPayload(envelope), envelope.signature, authorPublicKeyPem)) {
    throw new CortexError(
      "sync.invalid_segment_signature",
      `segment ${envelope.authorHash}/${envelope.seqTo} signature is not from the pinned author`,
    );
  }
  // The head/path names an author; the envelope must bind that same author.
  // Checked before the equivocation guard and before decryption, so a pinned
  // peer cannot sign a segment that claims another peer's slot.
  if (options.authorHash !== undefined && envelope.authorHash !== options.authorHash) {
    throw new CortexError(
      "sync.peer_key_mismatch",
      `segment signed by the pinned peer claims authorHash ${envelope.authorHash}, expected ${options.authorHash}`,
      { expectedAuthorHash: options.authorHash, receivedAuthorHash: envelope.authorHash },
    );
  }
  const key = scopeKeyBytes(scopeKey);
  const derivedKeyId = syncScopeKeyId(key);
  if (envelope.cipher.keyId !== derivedKeyId) {
    throw new CortexError(
      "sync.segment_key_mismatch",
      `segment is sealed for ${envelope.cipher.keyId}, receiver holds ${derivedKeyId}`,
    );
  }
  if (options.stream !== undefined && envelope.stream !== options.stream) {
    throw new CortexError(
      "sync.segment_corrupt",
      `segment stream ${envelope.stream} is not the expected ${options.stream}`,
    );
  }
  const aad = segmentAad({
    schema: envelope.schema,
    stream: envelope.stream,
    scopeHash: envelope.scopeHash,
    authorHash: envelope.authorHash,
    seqFrom: envelope.seqFrom,
    seqTo: envelope.seqTo,
    prevSegmentHash: envelope.prevSegmentHash,
    sealedAt: envelope.sealedAt,
    keyId: envelope.cipher.keyId,
  });
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.cipher.ivB64, "base64"),
    );
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.cipher.tagB64, "base64"));
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertextB64, "base64")),
      decipher.final(),
    ]);
  } catch {
    throw new CortexError(
      "sync.segment_decrypt_failed",
      `segment ${envelope.authorHash}/${envelope.seqTo} failed GCM authentication (metadata or key)`,
    );
  }
  let payload: T;
  try {
    payload = JSON.parse(plaintext.toString("utf8")) as T;
  } catch {
    throw new CortexError(
      "sync.segment_corrupt",
      `segment ${envelope.authorHash}/${envelope.seqTo} payload is not JSON`,
    );
  }
  if (options.scopeId !== undefined && envelope.scopeHash !== syncScopeHash(options.scopeId)) {
    throw new CortexError(
      "sync.scope_mismatch",
      `segment scopeHash ${envelope.scopeHash} does not belong to the expected scope`,
    );
  }
  if (options.authorId !== undefined && envelope.authorHash !== syncAuthorHash(options.authorId)) {
    throw new CortexError(
      "sync.scope_mismatch",
      `segment authorHash ${envelope.authorHash} does not belong to the expected author`,
    );
  }
  return { payload, envelope, scopeHash: envelope.scopeHash, authorHash: envelope.authorHash };
}

/** Recompute the public content hash of an envelope. */
export function syncSegmentHash(envelope: SyncSegmentEnvelope): string {
  const body: Record<string, unknown> = { ...envelope };
  delete body["signature"];
  delete body["segmentHash"];
  return sha256Hex(canonicalize(body));
}

/**
 * The exact bytes an author signs: canonical header (including cipher metadata)
 * plus `sha256(ciphertext)`. Public so a verifier can re-seal for tests without
 * holding a private key twice.
 */
export function syncSegmentSigningPayload(envelope: SyncSegmentEnvelope): string {
  const header = {
    schema: envelope.schema,
    stream: envelope.stream,
    scopeHash: envelope.scopeHash,
    authorHash: envelope.authorHash,
    seqFrom: envelope.seqFrom,
    seqTo: envelope.seqTo,
    prevSegmentHash: envelope.prevSegmentHash,
    sealedAt: envelope.sealedAt,
    cipher: {
      alg: envelope.cipher.alg,
      ivB64: envelope.cipher.ivB64,
      tagB64: envelope.cipher.tagB64,
      keyId: envelope.cipher.keyId,
    },
  };
  return canonicalize({
    ...header,
    ciphertextHash: sha256Hex(Buffer.from(envelope.ciphertextB64, "base64")),
  });
}

/** A `SyncBundle` carrying only tombstones — the "tombstones" stream payload. */
export function tombstoneSliceBundle(bundle: SyncBundle): SyncBundle {
  return {
    scopeId: bundle.scopeId,
    sinceSeq: bundle.sinceSeq,
    exportedAt: bundle.exportedAt,
    ...(bundle.exportedBy ? { exportedBy: bundle.exportedBy } : {}),
    evidence: [],
    beliefs: [],
    derivations: [],
    entities: [],
    entityLinks: [],
    relations: [],
    tombstones: bundle.tombstones,
  };
}

/** Opaque sealed payload (deletion receipts) — no plaintext scope id on disk. */
export interface SealedSyncBlob {
  schema: typeof SYNC_BLOB_SCHEMA;
  kind: string;
  scopeHash: string;
  authorHash: string;
  sealedAt: string;
  cipher: SyncSegmentCipher;
  ciphertextB64: string;
  blobHash: string;
}

export interface SealSyncBlobInput {
  scopeId: string;
  authorId: string;
  kind: string;
  payload: unknown;
  scopeKey: Uint8Array;
  keyId: string;
  sealedAt?: string;
}

/** Seal a non-segment payload (used for deletion receipts in encrypted mode). */
export function sealSyncBlob(input: SealSyncBlobInput): SealedSyncBlob {
  const key = scopeKeyBytes(input.scopeKey);
  if (input.keyId !== syncScopeKeyId(key)) {
    throw new CortexError(
      "sync.segment_key_mismatch",
      `scope key does not match keyId ${input.keyId}`,
    );
  }
  const sealedAt = input.sealedAt ?? new Date().toISOString();
  const scopeHash = syncScopeHash(input.scopeId);
  const authorHash = syncAuthorHash(input.authorId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const aad = blobAad({
    schema: SYNC_BLOB_SCHEMA,
    kind: input.kind,
    scopeHash,
    authorHash,
    sealedAt,
    keyId: input.keyId,
  });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(canonicalize(input.payload), "utf8")),
    cipher.final(),
  ]);
  const body = {
    schema: SYNC_BLOB_SCHEMA as typeof SYNC_BLOB_SCHEMA,
    kind: input.kind,
    scopeHash,
    authorHash,
    sealedAt,
    cipher: {
      alg: "A256GCM" as const,
      ivB64: iv.toString("base64"),
      tagB64: cipher.getAuthTag().toString("base64"),
      keyId: input.keyId,
    },
    ciphertextB64: ciphertext.toString("base64"),
  };
  return { ...body, blobHash: sha256Hex(canonicalize(body)) };
}

/** Open an opaque sealed blob with the scope key. */
export function openSyncBlob<T = unknown>(
  blob: SealedSyncBlob,
  scopeKey: Uint8Array,
): { payload: T; kind: string; scopeHash: string; authorHash: string } {
  if (!blob || typeof blob !== "object" || blob.schema !== SYNC_BLOB_SCHEMA) {
    throw new CortexError("sync.segment_corrupt", "blob has an unknown schema");
  }
  const body: Record<string, unknown> = { ...blob };
  delete body["blobHash"];
  if (sha256Hex(canonicalize(body)) !== blob.blobHash) {
    throw new CortexError("sync.segment_corrupt", "blob failed content addressing");
  }
  const key = scopeKeyBytes(scopeKey);
  if (blob.cipher.keyId !== syncScopeKeyId(key)) {
    throw new CortexError("sync.segment_key_mismatch", "blob is sealed for another scope key");
  }
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(blob.cipher.ivB64, "base64"),
    );
    decipher.setAAD(
      Buffer.from(
        blobAad({
          schema: blob.schema,
          kind: blob.kind,
          scopeHash: blob.scopeHash,
          authorHash: blob.authorHash,
          sealedAt: blob.sealedAt,
          keyId: blob.cipher.keyId,
        }),
        "utf8",
      ),
    );
    decipher.setAuthTag(Buffer.from(blob.cipher.tagB64, "base64"));
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(blob.ciphertextB64, "base64")),
      decipher.final(),
    ]);
  } catch {
    throw new CortexError("sync.segment_decrypt_failed", "blob failed GCM authentication");
  }
  try {
    return {
      payload: JSON.parse(plaintext.toString("utf8")) as T,
      kind: blob.kind,
      scopeHash: blob.scopeHash,
      authorHash: blob.authorHash,
    };
  } catch {
    throw new CortexError("sync.segment_corrupt", "blob payload is not JSON");
  }
}

/**
 * Segment-layer equivocation guard (doc 11 §5.1).
 *
 * Segments are immutable and named by `(authorHash, stream, seqTo)`. A second
 * segment at the same name with a different `segmentHash` can only be a
 * re-seal; it is quarantined and raised as `CortexError("equivocation")` so the
 * caller applies neither version.
 */
export class SegmentEquivocationGuard {
  private readonly seen = new Map<string, string>();
  private readonly quarantine: SyncSegmentEnvelope[] = [];

  /** Record a segment; throw `equivocation` on a conflicting re-seal. */
  observe(envelope: SyncSegmentEnvelope): void {
    const key = `${envelope.authorHash}:${envelope.stream}:${envelope.seqTo}`;
    const known = this.seen.get(key);
    if (known === undefined) {
      this.seen.set(key, envelope.segmentHash);
      return;
    }
    if (known === envelope.segmentHash) return;
    this.quarantine.push(envelope);
    throw new CortexError(
      "equivocation",
      `author ${envelope.authorHash} re-sealed ${envelope.stream} segment ${envelope.seqTo} ` +
        `(${known} -> ${envelope.segmentHash}); quarantined instead of applied`,
      {
        authorHash: envelope.authorHash,
        stream: envelope.stream,
        seqTo: envelope.seqTo,
        expectedSegmentHash: known,
        receivedSegmentHash: envelope.segmentHash,
      },
    );
  }

  /** Segments quarantined so far (never applied). */
  quarantined(): SyncSegmentEnvelope[] {
    return [...this.quarantine];
  }

  /** Forget observed heads (used when a transport is reused for another scope). */
  clear(): void {
    this.seen.clear();
    this.quarantine.length = 0;
  }
}

function scopeKeyBytes(scopeKey: Uint8Array): Buffer {
  if (!(scopeKey instanceof Uint8Array) || scopeKey.length !== 32) {
    throw new CortexError("sync.segment_key_mismatch", "scope key must be 32 bytes");
  }
  return Buffer.from(scopeKey);
}

function deriveWrapKey(shared: Buffer, keyId: string, ephemeralPublicKeyPem: string): Buffer {
  // RFC 5869 with a non-empty salt derived deterministically from the already
  // transmitted ephemeral public key: no extra wire field, no constant salt.
  const ephemeralDer = createPublicKey(ephemeralPublicKeyPem).export({
    type: "spki",
    format: "der",
  });
  const salt = createHash("sha256").update(ephemeralDer).digest();
  return Buffer.from(
    hkdfSync("sha256", shared, salt, `${SYNC_KEY_WRAP_SCHEMA}:${keyId}`, 32),
  );
}

function wrapAad(keyId: string, ephemeralPublicKeyPem: string): string {
  return canonicalize({
    schema: SYNC_KEY_WRAP_SCHEMA,
    keyId,
    ephemeralPublicKeyPem,
  });
}

interface SegmentAadFields {
  schema: string;
  stream: SyncSegmentStream;
  scopeHash: string;
  authorHash: string;
  seqFrom: number;
  seqTo: number;
  prevSegmentHash: string | null;
  sealedAt: string;
  keyId: string;
}

function segmentAad(fields: SegmentAadFields): string {
  return canonicalize({
    schema: fields.schema,
    stream: fields.stream,
    scopeHash: fields.scopeHash,
    authorHash: fields.authorHash,
    seqFrom: fields.seqFrom,
    seqTo: fields.seqTo,
    prevSegmentHash: fields.prevSegmentHash,
    sealedAt: fields.sealedAt,
    keyId: fields.keyId,
  });
}

function blobAad(fields: {
  schema: string;
  kind: string;
  scopeHash: string;
  authorHash: string;
  sealedAt: string;
  keyId: string;
}): string {
  return canonicalize({
    schema: fields.schema,
    kind: fields.kind,
    scopeHash: fields.scopeHash,
    authorHash: fields.authorHash,
    sealedAt: fields.sealedAt,
    keyId: fields.keyId,
  });
}

function assertRange(seqFrom: number, seqTo: number): void {
  if (!Number.isInteger(seqFrom) || !Number.isInteger(seqTo)) {
    throw new CortexError("sync.segment_corrupt", "segment sequence range must be integers");
  }
  if (seqFrom < 0 || seqTo < seqFrom) {
    throw new CortexError(
      "sync.segment_corrupt",
      `segment range (${seqFrom}, ${seqTo}] is not a monotonically increasing interval`,
    );
  }
}

function assertEnvelopeShape(envelope: SyncSegmentEnvelope): void {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new CortexError("sync.segment_corrupt", "segment envelope must be a JSON object");
  }
  if (envelope.schema !== SYNC_SEGMENT_SCHEMA) {
    throw new CortexError(
      "sync.segment_corrupt",
      `segment schema ${String(envelope.schema)} is not ${SYNC_SEGMENT_SCHEMA}`,
    );
  }
  if (envelope.stream !== "tombstones" && envelope.stream !== "records") {
    throw new CortexError("sync.segment_corrupt", `segment stream ${String(envelope.stream)} is unknown`);
  }
  if (typeof envelope.scopeHash !== "string" || !isHexHash(envelope.scopeHash)) {
    throw new CortexError("sync.segment_corrupt", "segment scopeHash is not a sha256 hex digest");
  }
  if (typeof envelope.authorHash !== "string" || !isHexHash(envelope.authorHash)) {
    throw new CortexError("sync.segment_corrupt", "segment authorHash is not a sha256 hex digest");
  }
  if (
    !Number.isInteger(envelope.seqFrom) ||
    !Number.isInteger(envelope.seqTo) ||
    envelope.seqFrom < 0 ||
    envelope.seqTo < envelope.seqFrom
  ) {
    throw new CortexError("sync.segment_corrupt", "segment sequence range is invalid");
  }
  if (
    envelope.prevSegmentHash !== null &&
    (typeof envelope.prevSegmentHash !== "string" || !isHexHash(envelope.prevSegmentHash))
  ) {
    throw new CortexError("sync.segment_corrupt", "segment prevSegmentHash is invalid");
  }
  if (typeof envelope.sealedAt !== "string" || envelope.sealedAt.length === 0) {
    throw new CortexError("sync.segment_corrupt", "segment sealedAt is required");
  }
  if (!envelope.cipher || typeof envelope.cipher !== "object") {
    throw new CortexError("sync.segment_corrupt", "segment cipher metadata is required");
  }
  if (envelope.cipher.alg !== "A256GCM") {
    throw new CortexError(
      "sync.segment_corrupt",
      `segment cipher ${String(envelope.cipher.alg)} is not A256GCM`,
    );
  }
  if (
    typeof envelope.cipher.ivB64 !== "string" ||
    typeof envelope.cipher.tagB64 !== "string" ||
    typeof envelope.cipher.keyId !== "string"
  ) {
    throw new CortexError("sync.segment_corrupt", "segment cipher metadata is incomplete");
  }
  if (typeof envelope.ciphertextB64 !== "string") {
    throw new CortexError("sync.segment_corrupt", "segment ciphertextB64 is required");
  }
  if (typeof envelope.signature !== "string" || envelope.signature.length === 0) {
    throw new CortexError("sync.invalid_segment_signature", "segment signature is required");
  }
  if (typeof envelope.segmentHash !== "string" || !isHexHash(envelope.segmentHash)) {
    throw new CortexError("sync.segment_corrupt", "segment segmentHash is not a sha256 hex digest");
  }
}

function isHexHash(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}
