/**
 * Filename-independent immutable revision identity.
 *
 * Revision lineage is bound to content and canonical locator digests rather
 * than to a display filename:
 *
 *  - `contentDigest` is the SHA-256 hex digest over the exact UTF-8 bytes of
 *    the source payload.
 *  - `locatorDigest` is the SHA-256 hex digest over the canonical locator
 *    string (the empty string when absent).
 *  - `revisionHash` is the SHA-256 hex digest over the canonical JSON tuple
 *    `{ scopeId, sourceId, contentDigest, locatorDigest }`. It deliberately
 *    excludes `filename`, so renaming a file with identical content yields the
 *    same `contentDigest` and `revisionHash`, while swapping content beneath
 *    the same filename changes both.
 *
 * The module is pure and deterministic: it reads no environment variables,
 * performs no I/O and depends on no clock unless the caller supplies explicit
 * timestamps.
 */

import { createHash } from "node:crypto";

export const P77_REVISION_IDENTITY_SCHEMA =
  "cortex/p77-revision-identity@1" as const;

export interface ImmutableRevisionRecord {
  schema: typeof P77_REVISION_IDENTITY_SCHEMA;
  scopeId: string;
  sourceId: string;
  filename: string;
  contentDigest: string;
  locatorDigest: string;
  revisionHash: string;
  priorRevisionHash: string | null;
  validAt: number;
  recordedAt: number;
}

export interface RevisionComparisonResult {
  sameRevision: boolean;
  status:
    | "unchanged"
    | "same_content_renamed"
    | "content_changed_same_name"
    | "content_and_name_changed";
  priorRevisionHash: string;
  currentRevisionHash: string;
}

function sha256Hex(value: string | Uint8Array): string {
  const hash = createHash("sha256");
  if (typeof value === "string") {
    hash.update(value, "utf8");
  } else {
    hash.update(value);
  }
  return hash.digest("hex");
}

export function computeImmutableRevisionRecord(input: {
  scopeId: string;
  sourceId: string;
  filename: string;
  bytes: Uint8Array | string;
  locatorCanonical?: string;
  priorRevisionHash?: string | null;
  validAt?: number;
  recordedAt?: number;
}): ImmutableRevisionRecord {
  const contentDigest = sha256Hex(input.bytes);
  const locatorDigest = sha256Hex(input.locatorCanonical ?? "");

  // Canonical tuple with a fixed key order; filename is intentionally absent.
  const canonicalRevision = JSON.stringify({
    scopeId: input.scopeId,
    sourceId: input.sourceId,
    contentDigest,
    locatorDigest,
  });
  const revisionHash = sha256Hex(canonicalRevision);

  const validAt = input.validAt ?? 0;

  return {
    schema: P77_REVISION_IDENTITY_SCHEMA,
    scopeId: input.scopeId,
    sourceId: input.sourceId,
    filename: input.filename,
    contentDigest,
    locatorDigest,
    revisionHash,
    priorRevisionHash: input.priorRevisionHash ?? null,
    validAt,
    recordedAt: input.recordedAt ?? validAt,
  };
}

export function compareDocumentRevisions(
  prior: ImmutableRevisionRecord,
  current: ImmutableRevisionRecord,
): RevisionComparisonResult {
  const sameRevision = prior.revisionHash === current.revisionHash;
  const sameName = prior.filename === current.filename;

  let status: RevisionComparisonResult["status"];
  if (sameRevision) {
    status = sameName ? "unchanged" : "same_content_renamed";
  } else {
    status = sameName ? "content_changed_same_name" : "content_and_name_changed";
  }

  return {
    sameRevision,
    status,
    priorRevisionHash: prior.revisionHash,
    currentRevisionHash: current.revisionHash,
  };
}
