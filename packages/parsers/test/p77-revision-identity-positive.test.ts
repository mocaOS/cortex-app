/**
 * Independent positive control for the Wave 77 revision identity contract.
 *
 * Exercises only the frozen symbols from ../src/p77-revision-identity.ts:
 * 1. Reparsing the exact same revision is reproducible: contentDigest,
 *    locatorDigest and revisionHash are byte-identical, and comparison reports
 *    sameRevision true with status unchanged.
 * 2. Renaming the file while keeping identical content preserves
 *    sameRevision true and reports status same_content_renamed.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_REVISION_IDENTITY_SCHEMA,
  compareDocumentRevisions,
  computeImmutableRevisionRecord,
  type ImmutableRevisionRecord,
  type RevisionComparisonResult,
} from "../src/p77-revision-identity.ts";

const SCOPE_ID = "scope:contracts-2026";
const SOURCE_ID = "source:master-services-agreement";
const ORIGINAL_FILENAME = "master-services-agreement.pdf";
const RENAMED_FILENAME = "master-services-agreement-renamed.pdf";
const VALID_AT = 1_700_000_000_000;
const RECORDED_AT = 1_700_000_060_000;

const DOCUMENT_BYTES = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a,
  0x41, 0x72, 0x74, 0x69, 0x63, 0x6c, 0x65, 0x20, 0x31, 0x0a,
]);

const DOCUMENT_TEXT = "Article 1. Services are reimbursed at $50 per day.\n";

describe("p77 revision identity positive control", () => {
  test("reparsing the exact same revision is reproducible and unchanged", () => {
    const prior: ImmutableRevisionRecord = computeImmutableRevisionRecord({
      scopeId: SCOPE_ID,
      sourceId: SOURCE_ID,
      filename: ORIGINAL_FILENAME,
      bytes: DOCUMENT_BYTES.slice(),
      validAt: VALID_AT,
      recordedAt: RECORDED_AT,
    });
    const current: ImmutableRevisionRecord = computeImmutableRevisionRecord({
      scopeId: SCOPE_ID,
      sourceId: SOURCE_ID,
      filename: ORIGINAL_FILENAME,
      bytes: DOCUMENT_BYTES.slice(),
      validAt: VALID_AT,
      recordedAt: RECORDED_AT,
    });

    expect(prior.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
    expect(current.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
    expect(prior.contentDigest.length).toBeGreaterThan(0);
    expect(prior.locatorDigest.length).toBeGreaterThan(0);
    expect(prior.revisionHash.length).toBeGreaterThan(0);

    expect(current.contentDigest).toBe(prior.contentDigest);
    expect(current.locatorDigest).toBe(prior.locatorDigest);
    expect(current.revisionHash).toBe(prior.revisionHash);

    const comparison: RevisionComparisonResult =
      compareDocumentRevisions(prior, current);

    expect(comparison.sameRevision).toBe(true);
    expect(comparison.status).toBe("unchanged");
    expect(comparison.priorRevisionHash).toBe(prior.revisionHash);
    expect(comparison.currentRevisionHash).toBe(current.revisionHash);
    expect(comparison.priorRevisionHash).toBe(comparison.currentRevisionHash);
  });

  test("renaming the file with identical content keeps sameRevision true as same_content_renamed", () => {
    const prior: ImmutableRevisionRecord = computeImmutableRevisionRecord({
      scopeId: SCOPE_ID,
      sourceId: SOURCE_ID,
      filename: ORIGINAL_FILENAME,
      bytes: DOCUMENT_TEXT,
      validAt: VALID_AT,
      recordedAt: RECORDED_AT,
    });
    const current: ImmutableRevisionRecord = computeImmutableRevisionRecord({
      scopeId: SCOPE_ID,
      sourceId: SOURCE_ID,
      filename: RENAMED_FILENAME,
      bytes: DOCUMENT_TEXT,
      validAt: VALID_AT,
      recordedAt: RECORDED_AT,
    });

    expect(current.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
    expect(current.filename).toBe(RENAMED_FILENAME);
    expect(current.contentDigest).toBe(prior.contentDigest);

    const comparison: RevisionComparisonResult =
      compareDocumentRevisions(prior, current);

    expect(comparison.sameRevision).toBe(true);
    expect(comparison.status).toBe("same_content_renamed");
    expect(comparison.priorRevisionHash).toBe(prior.revisionHash);
    expect(comparison.currentRevisionHash).toBe(current.revisionHash);
  });
});
