/**
 * Independent negative/failure controls for revision identity.
 *
 * Imports only the frozen contract from ../src/p77-revision-identity.ts.
 * Proves that swapping content bytes beneath an UNCHANGED filename yields a
 * distinct revisionHash and compareDocumentRevisions classifies the pair as
 * sameRevision: false with status "content_changed_same_name".
 */

import { describe, expect, test } from "bun:test";

import {
  P77_REVISION_IDENTITY_SCHEMA,
  compareDocumentRevisions,
  computeImmutableRevisionRecord,
  type ImmutableRevisionRecord,
  type RevisionComparisonResult,
} from "../src/p77-revision-identity.ts";

const SCOPE_ID = "scope:revision-identity-negative";
const SOURCE_ID = "source:revision-identity-negative-01";
const FILENAME = "annual-report.pdf";
const LOCATOR = "locator:annual-report.pdf";
const VALID_AT = 1_735_000_000_000;
const RECORDED_AT = 1_735_000_100_000;

function buildRecord(bytes: Uint8Array | string): ImmutableRevisionRecord {
  return computeImmutableRevisionRecord({
    scopeId: SCOPE_ID,
    sourceId: SOURCE_ID,
    filename: FILENAME,
    bytes,
    locatorCanonical: LOCATOR,
    priorRevisionHash: null,
    validAt: VALID_AT,
    recordedAt: RECORDED_AT,
  });
}

function assertContentChangedSameName(
  prior: ImmutableRevisionRecord,
  current: ImmutableRevisionRecord,
): RevisionComparisonResult {
  expect(prior.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
  expect(current.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
  expect(prior.filename).toBe(FILENAME);
  expect(current.filename).toBe(FILENAME);
  expect(current.filename).toBe(prior.filename);
  expect(current.revisionHash).not.toBe(prior.revisionHash);

  const comparison = compareDocumentRevisions(prior, current);
  expect(comparison.sameRevision).toBe(false);
  expect(comparison.status).toBe("content_changed_same_name");
  expect(comparison.priorRevisionHash).toBe(prior.revisionHash);
  expect(comparison.currentRevisionHash).toBe(current.revisionHash);
  return comparison;
}

describe("p77 revision-identity independent negative controls", () => {
  test("swapping UTF-8 content bytes under an unchanged filename changes revisionHash", () => {
    const prior = buildRecord("Quarterly revenue was 100 units.");
    const current = buildRecord("Quarterly revenue was 999 units.");

    expect(prior.contentDigest).not.toBe(current.contentDigest);
    assertContentChangedSameName(prior, current);
  });

  test("swapping binary content bytes under an unchanged filename changes revisionHash", () => {
    const prior = buildRecord(
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x0a]),
    );
    const current = buildRecord(
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32, 0x0a]),
    );

    expect(prior.contentDigest).not.toBe(current.contentDigest);
    assertContentChangedSameName(prior, current);
  });

  test("a single changed byte under an unchanged filename is still content_changed_same_name", () => {
    const prior = buildRecord(new Uint8Array([0x61, 0x62, 0x63]));
    const current = buildRecord(new Uint8Array([0x61, 0x62, 0x64]));

    expect(prior.contentDigest).not.toBe(current.contentDigest);
    assertContentChangedSameName(prior, current);
  });

  test("content swap under the same name retains prior revision linkage", () => {
    const prior = buildRecord("revision one");
    const current = computeImmutableRevisionRecord({
      scopeId: SCOPE_ID,
      sourceId: SOURCE_ID,
      filename: FILENAME,
      bytes: "revision two",
      locatorCanonical: LOCATOR,
      priorRevisionHash: prior.revisionHash,
      validAt: VALID_AT,
      recordedAt: RECORDED_AT,
    });

    expect(current.priorRevisionHash).toBe(prior.revisionHash);
    assertContentChangedSameName(prior, current);
  });
});
