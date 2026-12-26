/**
 * Immutable revision identity: content and locator digests bound to a
 * filename-independent revision hash, and revision comparison statuses.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  P77_REVISION_IDENTITY_SCHEMA,
  compareDocumentRevisions,
  computeImmutableRevisionRecord,
  type ImmutableRevisionRecord,
} from "../src/p77-revision-identity.ts";

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

const BASE_INPUT = {
  scopeId: "scope-alpha",
  sourceId: "source-1",
  filename: "policy.pdf",
  bytes: "immutable contract text",
  locatorCanonical: "page=1;section=definitions",
  validAt: 1000,
  recordedAt: 2000,
};

describe("computeImmutableRevisionRecord", () => {
  test("carries schema, identity fields and parsed timestamps", () => {
    const record = computeImmutableRevisionRecord(BASE_INPUT);
    expect(record.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
    expect(record.schema).toBe("cortex/p77-revision-identity@1");
    expect(record.scopeId).toBe("scope-alpha");
    expect(record.sourceId).toBe("source-1");
    expect(record.filename).toBe("policy.pdf");
    expect(record.validAt).toBe(1000);
    expect(record.recordedAt).toBe(2000);
    expect(record.priorRevisionHash).toBeNull();
  });

  test("computes deterministic SHA-256 hex digests over UTF-8 bytes", () => {
    const record = computeImmutableRevisionRecord(BASE_INPUT);
    const contentDigest = sha256(Buffer.from(BASE_INPUT.bytes, "utf8"));
    const locatorDigest = sha256(Buffer.from(BASE_INPUT.locatorCanonical, "utf8"));
    expect(record.contentDigest).toBe(contentDigest);
    expect(record.locatorDigest).toBe(locatorDigest);
    expect(record.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(record.locatorDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(record.revisionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.revisionHash).toBe(
      sha256(
        JSON.stringify({
          scopeId: BASE_INPUT.scopeId,
          sourceId: BASE_INPUT.sourceId,
          contentDigest,
          locatorDigest,
        }),
      ),
    );
  });

  test("handles Uint8Array input and string UTF-8 equivalence", () => {
    const text = "caf\u00e9 \u2014 \u4e2d\u6587";
    const fromString = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      bytes: text,
    });
    const fromBytes = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      bytes: new TextEncoder().encode(text),
    });
    expect(fromString.contentDigest).toBe(fromBytes.contentDigest);
    expect(fromString.revisionHash).toBe(fromBytes.revisionHash);
  });

  test("defaults absent locator to hash of empty string and timestamps/flags", () => {
    const record = computeImmutableRevisionRecord({
      scopeId: "scope-alpha",
      sourceId: "source-1",
      filename: "policy.pdf",
      bytes: "immutable contract text",
    });
    expect(record.locatorDigest).toBe(sha256(""));
    expect(record.priorRevisionHash).toBeNull();
    expect(record.validAt).toBe(0);
    expect(record.recordedAt).toBe(0);
  });

  test("preserves explicit priorRevisionHash and rejects elapsed-time drift", () => {
    const first = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      priorRevisionHash: "a".repeat(64),
    });
    expect(first.priorRevisionHash).toBe("a".repeat(64));
    const second = computeImmutableRevisionRecord(BASE_INPUT);
    expect(second.contentDigest).toBe(first.contentDigest);
    expect(second.revisionHash).toBe(first.revisionHash);
    expect(second).toEqual(computeImmutableRevisionRecord(BASE_INPUT));
  });

  test("revisionHash is independent of filename", () => {
    const original = computeImmutableRevisionRecord(BASE_INPUT);
    const renamed = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      filename: "renamed-policy.pdf",
    });
    expect(renamed.filename).toBe("renamed-policy.pdf");
    expect(renamed.contentDigest).toBe(original.contentDigest);
    expect(renamed.locatorDigest).toBe(original.locatorDigest);
    expect(renamed.revisionHash).toBe(original.revisionHash);
  });

  test("swapping content under the same filename changes contentDigest and revisionHash", () => {
    const original = computeImmutableRevisionRecord(BASE_INPUT);
    const swapped = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      bytes: "replacement contract text",
    });
    expect(swapped.filename).toBe(original.filename);
    expect(swapped.contentDigest).not.toBe(original.contentDigest);
    expect(swapped.revisionHash).not.toBe(original.revisionHash);
  });

  test("scope, source and locator participate in revision identity", () => {
    const original = computeImmutableRevisionRecord(BASE_INPUT);

    const otherScope = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      scopeId: "scope-beta",
    });
    const otherSource = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      sourceId: "source-2",
    });
    const otherLocator = computeImmutableRevisionRecord({
      ...BASE_INPUT,
      locatorCanonical: "page=2;section=definitions",
    });

    expect(otherScope.revisionHash).not.toBe(original.revisionHash);
    expect(otherSource.revisionHash).not.toBe(original.revisionHash);
    expect(otherLocator.locatorDigest).not.toBe(original.locatorDigest);
    expect(otherLocator.revisionHash).not.toBe(original.revisionHash);
  });
});

describe("compareDocumentRevisions", () => {
  function make(overrides: Partial<Parameters<typeof computeImmutableRevisionRecord>[0]> = {}): ImmutableRevisionRecord {
    return computeImmutableRevisionRecord({ ...BASE_INPUT, ...overrides });
  }

  test("unchanged revision and filename", () => {
    const prior = make();
    const current = make();
    expect(compareDocumentRevisions(prior, current)).toEqual({
      sameRevision: true,
      status: "unchanged",
      priorRevisionHash: prior.revisionHash,
      currentRevisionHash: current.revisionHash,
    });
  });

  test("same content renamed", () => {
    const prior = make();
    const current = make({ filename: "renamed-policy.pdf" });
    const result = compareDocumentRevisions(prior, current);
    expect(result.sameRevision).toBe(true);
    expect(result.status).toBe("same_content_renamed");
    expect(result.priorRevisionHash).toBe(prior.revisionHash);
    expect(result.currentRevisionHash).toBe(current.revisionHash);
  });

  test("content changed under the same name", () => {
    const prior = make();
    const current = make({ bytes: "amended contract text" });
    const result = compareDocumentRevisions(prior, current);
    expect(result.sameRevision).toBe(false);
    expect(result.status).toBe("content_changed_same_name");
    expect(result.priorRevisionHash).not.toBe(result.currentRevisionHash);
  });

  test("content and name both changed", () => {
    const prior = make();
    const current = make({
      filename: "renamed-policy.pdf",
      bytes: "amended contract text",
    });
    const result = compareDocumentRevisions(prior, current);
    expect(result.sameRevision).toBe(false);
    expect(result.status).toBe("content_and_name_changed");
    expect(result.priorRevisionHash).toBe(prior.revisionHash);
    expect(result.currentRevisionHash).toBe(current.revisionHash);
  });
});
