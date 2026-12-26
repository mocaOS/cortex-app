/**
 * Wave 65 — L6 versioned portable memory archive (`cortex/portable-archive@1`).
 *
 * Pins the complete lifecycle:
 *  1. canonical deterministic export + SHA-256 digest + credential-free
 *     `requiresRebind: true` source cursors;
 *  2. preview -> dry-run -> real isolated-scope apply -> idempotent second
 *     apply;
 *  3. tombstone-first anti-resurrection for existing and incoming tombstones;
 *  4. tamper/schema error atomic rollback (digest, evidence content hash,
 *     schema, cursor credential/rebind);
 *  5. model-free Markdown + OKF v0.2 directory projection.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  canonicalize,
  normalizeClaimValueKey,
  normalizeValueKey,
  sha256Hex,
} from "../src/crypto.ts";
import {
  PORTABLE_ARCHIVE_SCHEMA,
  PortableArchiveError,
  applyPortableArchive,
  computePortableArchiveDigest,
  createEmptyPortableTargetState,
  derivePortableTargetScopeId,
  exportPortableArchive,
  previewArchiveApply,
  projectArchiveToMarkdown,
  serializePortableArchive,
  validatePortableArchive,
  verifyPortableArchiveDigest,
  writePortableArchiveMarkdown,
  type PortableArchive,
  type PortableArchiveSnapshot,
  type PortableArchiveTargetState,
  type PortableBeliefRecord,
  type PortableEvidenceRecord,
} from "../src/p65-portable-archive.ts";

const T0 = 1_767_000_000_000;
const T1 = T0 + 60_000;
const SOURCE_SCOPE = "scope:handbook";
const TARGET_SCOPE = "scope:handbook-restored";

const EV_KEEP_CONTENT = "Workshop reservations last two hours.";
const EV_FORGOTTEN_CONTENT = "Parking is free after 6pm on Fridays.";
const EV_TARGET_BLOCKED_CONTENT = "The old entrance is closed.";
const BELIEF_KEEP_CONTENT = "Workshop reservations last two hours.";
const BELIEF_FORGOTTEN_CONTENT = "Parking is free after 6pm on Fridays.";

const SECRET_VALUES = [
  "token-secret-value",
  "api-key-secret-value",
  "password-secret-value",
  "nested-secret-value",
  "cred-secret-value",
  "header-secret-value",
  "deep-secret-value",
];

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p65-archive-"));
  tempDirs.push(dir);
  return dir;
}

function evidence(
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
): PortableEvidenceRecord {
  return {
    id,
    scopeId: SOURCE_SCOPE,
    content,
    contentHash: sha256Hex(content),
    signature: `sig:${id}`,
    status: "active",
    sourceUri: "https://handbook.example/workshop",
    sourceClass: "handbook",
    recordedBy: "agent:curator-writer",
    assertedBy: "agent:curator-writer",
    retrievedAt: T0,
    recordedAt: T0,
    integrity: "verified_internal",
    embedderId: "hash-embedder",
    dim: 8,
    cryptoShred: false,
    seq: 1,
    ...overrides,
  };
}

function belief(
  id: string,
  claimKey: string,
  content: string,
  overrides: Record<string, unknown> = {},
): PortableBeliefRecord {
  return {
    id,
    scopeId: SOURCE_SCOPE,
    kind: "fact",
    claimKey,
    content,
    contentHash: sha256Hex(content),
    standing: "accepted",
    integrity: "verified_internal",
    authorPrincipalId: "agent:curator-writer",
    ownerPrincipalId: "human:curator",
    recordedAt: T0,
    payloadHash: sha256Hex(`payload:${id}`),
    signature: `sig:${id}`,
    seq: 1,
    ...overrides,
  };
}

function makeSnapshot(): PortableArchiveSnapshot {
  return {
    archiveId: "archive:handbook:1",
    scopeId: SOURCE_SCOPE,
    createdAt: T0,
    exportedAt: T1,
    evidence: [
      evidence("ev-keep", EV_KEEP_CONTENT, { seq: 1, metadata: { nested: { a: 1, b: 2 } } }),
      evidence("ev-forgotten", EV_FORGOTTEN_CONTENT, { seq: 2 }),
      evidence("ev-target-blocked", EV_TARGET_BLOCKED_CONTENT, { seq: 3 }),
    ],
    beliefs: [
      belief("bl-keep", "workshop.allowance", BELIEF_KEEP_CONTENT, {
        seq: 1,
        metadata: {
          quotes: [
            { evidenceId: "ev-keep", quote: "Workshop reservations last two hours." },
          ],
        },
      }),
      belief("bl-forgotten", "parking.rule", BELIEF_FORGOTTEN_CONTENT, { seq: 2 }),
    ],
    derivations: [
      {
        childId: "bl-keep",
        parentType: "evidence",
        parentId: "ev-keep",
        edgeStrength: "strict",
        scopeId: SOURCE_SCOPE,
        createdAt: T0,
      },
      {
        childId: "bl-forgotten",
        parentType: "evidence",
        parentId: "ev-forgotten",
        edgeStrength: "strict",
        scopeId: SOURCE_SCOPE,
        createdAt: T0,
      },
    ],
    tombstones: [
      {
        id: "ts-value",
        scopeId: SOURCE_SCOPE,
        valueHash: normalizeValueKey(EV_FORGOTTEN_CONTENT),
        targetId: "ev-forgotten",
        reason: "user_forget",
        signedBy: "human:curator",
        signature: "sig:ts-value",
        createdAt: T1,
        seq: 1,
      },
      {
        id: "ts-claim",
        scopeId: SOURCE_SCOPE,
        valueHash: normalizeClaimValueKey("parking.rule", BELIEF_FORGOTTEN_CONTENT),
        targetId: "bl-forgotten",
        reason: "user_forget_claim",
        signedBy: "human:curator",
        signature: "sig:ts-claim",
        createdAt: T1,
        seq: 2,
      },
    ],
    curationOverlays: [
      {
        id: "ov-keep",
        scopeId: SOURCE_SCOPE,
        targetType: "belief",
        targetId: "bl-keep",
        action: "edit",
        patch: { heading: "Workshop allowance", note: "curated" },
        reversible: true,
        status: "active",
        createdAt: T1,
      },
    ],
    feedback: [
      {
        eventId: "fb-used",
        scopeId: SOURCE_SCOPE,
        sessionId: "sess-1",
        recipientId: "agent:curator-writer",
        decisionId: "decision-1",
        decisionRevision: "rev-1",
        actor: "human:curator",
        recordedAt: T1,
        kind: "used",
      },
      {
        eventId: "fb-outdated",
        scopeId: SOURCE_SCOPE,
        sessionId: "sess-1",
        decisionId: "decision-2",
        decisionRevision: "rev-2",
        actor: "human:curator",
        recordedAt: T1,
        kind: "outdated",
      },
    ],
    livingPages: [
      {
        pageId: "pg-handbook",
        scopeId: SOURCE_SCOPE,
        slug: "handbook",
        title: "Workshop Handbook",
        version: 3,
        updatedAt: T1,
        sections: [
          {
            sectionKey: "parking",
            heading: "Parking",
            body: "Free after 6pm on Fridays.",
            derivedFromIds: ["ev-forgotten"],
            quotes: [{ evidenceId: "ev-forgotten", quote: "Parking is free after 6pm on Fridays." }],
            beliefId: "bl-forgotten",
            order: 1,
            proofCount: { distinctEvidenceRoots: 1, distinctPrincipals: 1, distinctSources: 1 },
          },
          {
            sectionKey: "allowance",
            heading: "Allowance",
            body: "Two hours.",
            derivedFromIds: ["ev-keep"],
            quotes: [{ evidenceId: "ev-keep", quote: "Workshop reservations last two hours." }],
            beliefId: "bl-keep",
            order: 0,
            proofCount: { distinctEvidenceRoots: 1, distinctPrincipals: 1, distinctSources: 1 },
          },
        ],
      },
    ],
    sourceCursors: [
      {
        id: "cursor-notion",
        sourceId: "notion-handbook",
        pluginId: "notion",
        scopeId: SOURCE_SCOPE,
        name: "Handbook source",
        cursor: "page-token-123",
        itemHashes: { "page-1": "hash-1" },
        requiresRebind: false,
        token: "token-secret-value",
        apiKey: "api-key-secret-value",
        password: "password-secret-value",
        secrets: { apiToken: "nested-secret-value" },
        credentials: { accessToken: "cred-secret-value" },
        headers: { Authorization: "Bearer header-secret-value", "x-safe": "kept-header" },
        privateKeyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
        metadata: { nested: { token: "deep-secret-value", keep: "kept" } },
        lastSyncedAt: T0,
      },
    ],
  };
}

function makeTargetState(): PortableArchiveTargetState {
  const state = createEmptyPortableTargetState(TARGET_SCOPE);
  state.evidence = [
    evidence("ev-existing", EV_FORGOTTEN_CONTENT, {
      scopeId: TARGET_SCOPE,
      seq: 9,
      signature: "sig:ev-existing",
    }),
  ];
  state.beliefs = [
    belief("bl-existing", "parking.rule", BELIEF_FORGOTTEN_CONTENT, {
      scopeId: TARGET_SCOPE,
      seq: 9,
      signature: "sig:bl-existing",
    }),
  ];
  state.tombstones = [
    {
      id: "ts-existing",
      scopeId: TARGET_SCOPE,
      valueHash: normalizeValueKey(EV_TARGET_BLOCKED_CONTENT),
      targetId: "ev-target-blocked",
      reason: "local_forget",
      signedBy: "human:local",
      signature: "sig:ts-existing",
      createdAt: T1,
      seq: 1,
    },
  ];
  return state;
}

function makeShuffledSnapshot(snapshot: PortableArchiveSnapshot): PortableArchiveSnapshot {
  const reverse = (value: unknown): unknown[] => [...(value as unknown[])].reverse();
  return {
    ...snapshot,
    evidence: reverse(snapshot.evidence),
    beliefs: reverse(snapshot.beliefs),
    derivations: reverse(snapshot.derivations),
    tombstones: reverse(snapshot.tombstones),
    curationOverlays: reverse(snapshot.curationOverlays),
    feedback: reverse(snapshot.feedback),
    livingPages: reverse(snapshot.livingPages),
    sourceCursors: reverse(snapshot.sourceCursors),
  };
}

function importedTotal(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

function credentialKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) credentialKeys(entry, out);
    return out;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
      if (
        normalized.includes("secret") ||
        normalized.includes("token") ||
        normalized.includes("password") ||
        normalized.includes("credential") ||
        normalized.includes("apikey") ||
        normalized.includes("privatekey") ||
        normalized === "authorization"
      ) {
        out.push(key);
      }
      credentialKeys(child, out);
    }
  }
  return out;
}

describe("L6 portable archive export", () => {
  test("canonical deterministic JSON contains every collection and a SHA-256 digest", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const shuffledSnapshot = makeShuffledSnapshot(makeSnapshot());
    const page = (shuffledSnapshot.livingPages as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    shuffledSnapshot.livingPages = [
      { ...page, sections: [...(page.sections as unknown[])].reverse() },
    ];
    const reordered = exportPortableArchive(shuffledSnapshot);

    expect(archive.schema).toBe(PORTABLE_ARCHIVE_SCHEMA);
    expect(archive.archiveDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(reordered.archiveDigest).toBe(archive.archiveDigest);
    expect(serializePortableArchive(reordered)).toBe(serializePortableArchive(archive));
    expect(archive.counts).toEqual({
      evidence: 3,
      beliefs: 2,
      derivations: 2,
      tombstones: 2,
      curationOverlays: 1,
      feedback: 2,
      livingPages: 1,
      sourceCursors: 1,
    });
    for (const key of [
      "evidence",
      "beliefs",
      "derivations",
      "tombstones",
      "curationOverlays",
      "feedback",
      "livingPages",
      "sourceCursors",
    ] as const) {
      expect(Array.isArray(archive[key])).toBe(true);
    }
    const { archiveDigest, ...body } = archive;
    expect(archiveDigest).toBe(sha256Hex(canonicalize(body)));
    expect(computePortableArchiveDigest(archive)).toBe(archiveDigest);
    expect(verifyPortableArchiveDigest(archive)).toEqual({
      ok: true,
      expected: archiveDigest,
      actual: archiveDigest,
    });
    expect(validatePortableArchive(archive)).toMatchObject({
      ok: true,
      evidenceHashesChecked: 3,
      evidenceHashesVerified: 3,
    });
    const sections = archive.livingPages[0]?.sections as Array<Record<string, unknown>>;
    expect(sections.map((section) => section.sectionKey)).toEqual(["allowance", "parking"]);
    expect(archive.tombstones.map((entry) => entry.id)).toEqual(["ts-value", "ts-claim"]);
  });

  test("source cursors are credential-free and marked requiresRebind", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const serialized = serializePortableArchive(archive);
    const cursor = archive.sourceCursors[0] as Record<string, unknown>;

    expect(cursor.id).toBe("cursor-notion");
    expect(cursor.requiresRebind).toBe(true);
    expect(cursor.cursor).toBe("page-token-123");
    expect(cursor.itemHashes).toEqual({ "page-1": "hash-1" });
    expect(cursor.headers).toEqual({ "x-safe": "kept-header" });
    expect((cursor.metadata as Record<string, unknown>).nested).toEqual({ keep: "kept" });
    expect(credentialKeys(cursor)).toEqual([]);
    for (const secret of SECRET_VALUES) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain("BEGIN PRIVATE KEY");
    expect(serialized).not.toContain("Authorization");
  });
});

describe("L6 portable archive preview, dry-run and apply", () => {
  test("roundtrip export -> preview -> dry-run -> apply -> idempotent second apply", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const serialized = serializePortableArchive(archive);
    const target = makeTargetState();
    const before = canonicalize(target);

    const preview = previewArchiveApply(serialized, target);
    expect(preview.ok).toBe(true);
    expect(preview.dryRun).toBe(true);
    expect(preview.digestVerified).toBe(true);
    expect(preview.targetScopeId).toBe(TARGET_SCOPE);
    expect(preview.isolated).toBe(true);
    expect(preview.archiveCounts).toEqual({
      evidence: 3,
      beliefs: 2,
      derivations: 2,
      tombstones: 2,
      curationOverlays: 1,
      feedback: 2,
      livingPages: 1,
      sourceCursors: 1,
    });
    expect(preview.imported).toEqual({
      evidence: 1,
      beliefs: 1,
      derivations: 1,
      tombstones: 2,
      curationOverlays: 1,
      feedback: 2,
      livingPages: 1,
      sourceCursors: 1,
    });
    expect(preview.duplicates).toEqual({
      evidence: 0,
      beliefs: 0,
      derivations: 0,
      tombstones: 0,
      curationOverlays: 0,
      feedback: 0,
      livingPages: 0,
      sourceCursors: 0,
    });
    expect(preview.tombstoneBlocked).toEqual(["bl-forgotten", "ev-forgotten", "ev-target-blocked"]);
    expect(preview.tombstoneBlockedEvidence).toEqual(["ev-forgotten", "ev-target-blocked"]);
    expect(preview.tombstoneBlockedBeliefs).toEqual(["bl-forgotten"]);
    expect(preview.retractedByTombstone).toEqual(["bl-existing", "ev-existing"]);
    expect(preview.derivationsSkipped).toEqual(["evidence:ev-forgotten->bl-forgotten"]);
    expect(preview.requiresRebind).toEqual(["cursor-notion"]);
    expect(preview.idempotent).toBe(false);
    expect(canonicalize(target)).toBe(before);

    const previewAgain = previewArchiveApply(archive, target);
    expect(previewAgain).toEqual(preview);
    expect(canonicalize(target)).toBe(before);

    const dryRun = applyPortableArchive(archive, target, {
      targetScopeId: TARGET_SCOPE,
      dryRun: true,
      rollbackOnError: true,
    });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.applied).toBe(false);
    expect(dryRun.imported).toEqual(preview.imported);
    expect(dryRun.tombstoneBlocked).toEqual(preview.tombstoneBlocked);
    expect(canonicalize(target)).toBe(before);

    const applied = applyPortableArchive(archive, target, {
      targetScopeId: TARGET_SCOPE,
      dryRun: false,
      rollbackOnError: true,
    });
    expect(applied.ok).toBe(true);
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toBe(true);
    expect(applied.idempotent).toBe(false);
    expect(applied.imported).toEqual(preview.imported);
    expect(applied.rollback).toEqual({ enabled: true, performed: false });
    expect(applied.state).toBe(target);
    expect(target.scopeId).toBe(TARGET_SCOPE);

    const evidenceById = new Map((target.evidence ?? []).map((record) => [record.id, record]));
    expect([...evidenceById.keys()].sort()).toEqual(["ev-existing", "ev-keep"]);
    expect(evidenceById.get("ev-keep")?.scopeId).toBe(TARGET_SCOPE);
    expect(evidenceById.get("ev-keep")?.status).toBe("active");
    expect(evidenceById.get("ev-existing")?.status).toBe("retracted");
    expect(evidenceById.has("ev-forgotten")).toBe(false);
    expect(evidenceById.has("ev-target-blocked")).toBe(false);

    const beliefById = new Map((target.beliefs ?? []).map((record) => [record.id, record]));
    expect([...beliefById.keys()].sort()).toEqual(["bl-existing", "bl-keep"]);
    expect(beliefById.get("bl-keep")?.scopeId).toBe(TARGET_SCOPE);
    expect(beliefById.get("bl-keep")?.standing).toBe("accepted");
    expect(beliefById.get("bl-existing")?.standing).toBe("retracted");
    expect(beliefById.has("bl-forgotten")).toBe(false);

    expect((target.tombstones ?? []).map((entry) => entry.id)).toEqual([
      "ts-existing",
      "ts-value",
      "ts-claim",
    ]);
    expect((target.tombstones ?? []).every((entry) => entry.scopeId === TARGET_SCOPE)).toBe(true);
    expect((target.derivations ?? []).map((edge) => `${edge.parentId}->${edge.childId}`)).toEqual([
      "ev-keep->bl-keep",
    ]);
    expect((target.curationOverlays ?? []).map((overlay) => overlay.id)).toEqual(["ov-keep"]);
    expect((target.curationOverlays ?? [])[0]?.scopeId).toBe(TARGET_SCOPE);
    expect((target.feedback ?? []).map((entry) => entry.id).sort()).toEqual(["fb-outdated", "fb-used"]);
    expect((target.feedback ?? []).every((entry) => entry.scopeId === TARGET_SCOPE)).toBe(true);
    expect((target.livingPages ?? [])[0]?.scopeId).toBe(TARGET_SCOPE);
    const restoredCursor = (target.sourceCursors ?? [])[0] as Record<string, unknown>;
    expect(restoredCursor.id).toBe("cursor-notion");
    expect(restoredCursor.requiresRebind).toBe(true);
    expect(restoredCursor.scopeId).toBe(TARGET_SCOPE);
    expect(credentialKeys(restoredCursor)).toEqual([]);
    for (const secret of SECRET_VALUES) {
      expect(canonicalize(target)).not.toContain(secret);
    }

    const afterFirst = canonicalize(target);
    const second = applyPortableArchive(archive, target, {
      targetScopeId: TARGET_SCOPE,
      dryRun: false,
      rollbackOnError: true,
    });
    expect(second.ok).toBe(true);
    expect(second.applied).toBe(true);
    expect(second.idempotent).toBe(true);
    expect(importedTotal(second.imported as unknown as Record<string, number>)).toBe(0);
    expect(second.duplicates).toEqual({
      evidence: 1,
      beliefs: 1,
      derivations: 1,
      tombstones: 2,
      curationOverlays: 1,
      feedback: 2,
      livingPages: 1,
      sourceCursors: 1,
    });
    expect(second.tombstoneBlocked).toEqual(["bl-forgotten", "ev-forgotten", "ev-target-blocked"]);
    expect(second.retractedByTombstone).toEqual([]);
    expect(canonicalize(target)).toBe(afterFirst);

    const secondPreview = previewArchiveApply(archive, target);
    expect(secondPreview.ok).toBe(true);
    expect(secondPreview.idempotent).toBe(true);
    expect(importedTotal(secondPreview.imported as unknown as Record<string, number>)).toBe(0);
    expect(canonicalize(target)).toBe(afterFirst);
  });

  test("dry-run derives a deterministic isolated target scope when none is supplied", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const derived = derivePortableTargetScopeId(archive);
    expect(derived).toMatch(/^scope_portable_[0-9a-f]{16}$/u);
    const preview = previewArchiveApply(archive, createEmptyPortableTargetState());
    expect(preview.targetScopeId).toBe(derived);
    const dryRun = applyPortableArchive(archive, createEmptyPortableTargetState(), {
      targetScopeId: derived,
      dryRun: true,
    });
    expect(dryRun.targetScopeId).toBe(derived);
    expect(dryRun.ok).toBe(true);
  });

  test("tombstone-first anti-resurrection keeps forgotten values out of active state", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const emptyTarget = createEmptyPortableTargetState(TARGET_SCOPE);
    const preview = previewArchiveApply(archive, emptyTarget);
    expect(preview.tombstoneBlockedEvidence).toEqual(["ev-forgotten"]);
    expect(preview.tombstoneBlockedBeliefs).toEqual(["bl-forgotten"]);
    expect(preview.derivationsSkipped).toEqual(["evidence:ev-forgotten->bl-forgotten"]);

    const applied = applyPortableArchive(archive, emptyTarget, {
      targetScopeId: TARGET_SCOPE,
      dryRun: false,
    });
    expect(applied.ok).toBe(true);
    expect((emptyTarget.evidence ?? []).map((record) => record.id)).toEqual([
      "ev-keep",
      "ev-target-blocked",
    ]);
    expect((emptyTarget.beliefs ?? []).map((record) => record.id)).toEqual(["bl-keep"]);
    expect((emptyTarget.derivations ?? []).map((edge) => edge.childId)).toEqual(["bl-keep"]);
    expect((emptyTarget.tombstones ?? []).map((entry) => entry.id)).toEqual([
      "ts-value",
      "ts-claim",
    ]);
    expect((emptyTarget.evidence ?? []).some((record) => record.status === "active" && record.id === "ev-forgotten")).toBe(false);
    expect((emptyTarget.beliefs ?? []).some((record) => record.standing === "accepted" && record.id === "bl-forgotten")).toBe(false);
  });

  test("an existing target tombstone blocks a matching archive record", () => {
    const archive = exportPortableArchive({
      ...makeSnapshot(),
      tombstones: [],
      beliefs: [],
      derivations: [],
    });
    const target = createEmptyPortableTargetState(TARGET_SCOPE);
    target.tombstones = [
      {
        id: "ts-local",
        scopeId: TARGET_SCOPE,
        valueHash: normalizeValueKey("PARKING IS FREE AFTER 6PM ON FRIDAYS"),
        reason: "local_ban",
        signedBy: "human:local",
        signature: "sig:ts-local",
        createdAt: T1,
        seq: 1,
      },
    ];
    const preview = previewArchiveApply(archive, target);
    expect(preview.tombstoneBlockedEvidence).toEqual(["ev-forgotten"]);
    applyPortableArchive(archive, target, { targetScopeId: TARGET_SCOPE, dryRun: false });
    expect((target.evidence ?? []).map((record) => record.id)).toEqual(["ev-keep", "ev-target-blocked"]);
  });
});

describe("L6 portable archive tamper and error rollback", () => {
  function cloneArchive(archive: PortableArchive): PortableArchive {
    return JSON.parse(JSON.stringify(archive)) as PortableArchive;
  }

  function redigest(archive: PortableArchive): PortableArchive {
    archive.archiveDigest = computePortableArchiveDigest(archive);
    return archive;
  }

  test("digest mismatch throws before any write and leaves target byte-identical", () => {
    const target = makeTargetState();
    const before = canonicalize(target);
    const tampered = cloneArchive(exportPortableArchive(makeSnapshot()));
    const victim = tampered.evidence.find((entry) => entry.id === "ev-keep") as Record<string, unknown>;
    victim.content = "Workshop reservations last three hours.";

    let caught: unknown;
    try {
      applyPortableArchive(tampered, target, {
        targetScopeId: TARGET_SCOPE,
        dryRun: false,
        rollbackOnError: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PortableArchiveError);
    expect((caught as PortableArchiveError).code).toBe("archive.digest_mismatch");
    expect((caught as PortableArchiveError).rolledBack).toBe(true);
    expect(canonicalize(target)).toBe(before);

    const preview = previewArchiveApply(tampered, target);
    expect(preview.ok).toBe(false);
    expect(preview.digestVerified).toBe(false);
    expect(preview.errors.some((issue) => issue.code === "archive.digest_mismatch")).toBe(true);
    expect(canonicalize(target)).toBe(before);
  });

  test("re-sealed archive with tampered evidence content fails content-hash verification", () => {
    const target = makeTargetState();
    const before = canonicalize(target);
    const tampered = cloneArchive(exportPortableArchive(makeSnapshot()));
    const victim = tampered.evidence.find((entry) => entry.id === "ev-keep") as Record<string, unknown>;
    victim.content = "Workshop reservations last three hours.";
    redigest(tampered);

    expect(verifyPortableArchiveDigest(tampered).ok).toBe(true);
    const validation = validatePortableArchive(tampered);
    expect(validation.ok).toBe(false);
    expect(validation.digest?.ok).toBe(true);
    expect(validation.contentHashFailures).toHaveLength(1);
    expect(validation.contentHashFailures[0]?.id).toBe("ev-keep");

    let caught: unknown;
    try {
      applyPortableArchive(tampered, target, {
        targetScopeId: TARGET_SCOPE,
        dryRun: false,
        rollbackOnError: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PortableArchiveError);
    expect((caught as PortableArchiveError).code).toBe("archive.content_hash_mismatch");
    expect((caught as PortableArchiveError).rolledBack).toBe(true);
    expect(canonicalize(target)).toBe(before);
  });

  test("unsupported schema and malformed shapes roll back atomically", () => {
    const target = makeTargetState();
    const before = canonicalize(target);

    const wrongSchema = cloneArchive(exportPortableArchive(makeSnapshot()));
    (wrongSchema as unknown as Record<string, unknown>).schema = "cortex/portable-archive@2";
    redigest(wrongSchema);
    expect(() =>
      applyPortableArchive(wrongSchema, target, { targetScopeId: TARGET_SCOPE, dryRun: false }),
    ).toThrow(PortableArchiveError);
    try {
      applyPortableArchive(wrongSchema, target, { targetScopeId: TARGET_SCOPE, dryRun: false });
    } catch (error) {
      expect((error as PortableArchiveError).code).toBe("archive.unsupported_schema");
      expect((error as PortableArchiveError).rolledBack).toBe(true);
    }
    expect(canonicalize(target)).toBe(before);

    const wrongShape = cloneArchive(exportPortableArchive(makeSnapshot()));
    (wrongShape as unknown as Record<string, unknown>).beliefs = { entries: [] };
    redigest(wrongShape);
    try {
      applyPortableArchive(wrongShape, target, { targetScopeId: TARGET_SCOPE, dryRun: false });
      throw new Error("expected schema shape failure");
    } catch (error) {
      expect(error).toBeInstanceOf(PortableArchiveError);
      expect((error as PortableArchiveError).code).toBe("archive.invalid_field");
    }
    expect(canonicalize(target)).toBe(before);

    expect(() =>
      applyPortableArchive("{not valid json", target, {
        targetScopeId: TARGET_SCOPE,
        dryRun: false,
      }),
    ).toThrow(PortableArchiveError);
    expect(canonicalize(target)).toBe(before);
    const malformedPreview = previewArchiveApply("{not valid json", target);
    expect(malformedPreview.ok).toBe(false);
    expect(malformedPreview.errors[0]?.code).toBe("archive.malformed_json");
  });

  test("credential leakage or a missing requiresRebind marker fails closed", () => {
    const target = makeTargetState();
    const before = canonicalize(target);

    const leaked = cloneArchive(exportPortableArchive(makeSnapshot()));
    (leaked.sourceCursors[0] as Record<string, unknown>).token = "leaked-token";
    redigest(leaked);
    let caught: unknown;
    try {
      applyPortableArchive(leaked, target, { targetScopeId: TARGET_SCOPE, dryRun: false });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PortableArchiveError);
    expect((caught as PortableArchiveError).code).toBe("archive.cursor_credential");
    expect(canonicalize(target)).toBe(before);

    const unbound = cloneArchive(exportPortableArchive(makeSnapshot()));
    (unbound.sourceCursors[0] as Record<string, unknown>).requiresRebind = false;
    redigest(unbound);
    try {
      applyPortableArchive(unbound, target, { targetScopeId: TARGET_SCOPE, dryRun: false });
      throw new Error("expected requiresRebind failure");
    } catch (error) {
      expect(error).toBeInstanceOf(PortableArchiveError);
      expect((error as PortableArchiveError).code).toBe("archive.cursor_requires_rebind");
    }
    expect(canonicalize(target)).toBe(before);
  });

  test("dry-run on a tampered archive reports ok:false without mutating", () => {
    const target = makeTargetState();
    const before = canonicalize(target);
    const tampered = cloneArchive(exportPortableArchive(makeSnapshot()));
    (tampered.curationOverlays[0] as Record<string, unknown>).action = "tampered";
    const result = applyPortableArchive(tampered, target, {
      targetScopeId: TARGET_SCOPE,
      dryRun: true,
      rollbackOnError: true,
    });
    expect(result.ok).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.errors.some((issue) => issue.code === "archive.digest_mismatch")).toBe(true);
    expect(canonicalize(target)).toBe(before);
  });
});

describe("L6 portable archive Markdown + OKF projection", () => {
  test("projects readable OKF Markdown without secrets or Cortex", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const bundle = projectArchiveToMarkdown(serializePortableArchive(archive));
    const paths = Object.keys(bundle);

    expect(paths).toEqual([
      "README.md",
      "okf/beliefs/bl-forgotten.md",
      "okf/beliefs/bl-keep.md",
      "okf/curation-overlays.md",
      "okf/derivations.md",
      "okf/evidence/ev-forgotten.md",
      "okf/evidence/ev-keep.md",
      "okf/evidence/ev-target-blocked.md",
      "okf/feedback.md",
      "okf/index.md",
      "okf/living-pages/handbook.md",
      "okf/source-cursors.md",
      "okf/tombstones.md",
    ]);
    expect(bundle["README.md"]).toContain(PORTABLE_ARCHIVE_SCHEMA);
    expect(bundle["README.md"]).toContain(archive.archiveDigest);
    expect(bundle["README.md"]).toContain("Requires Cortex to read: **no**");
    expect(bundle["README.md"]).toContain("| Evidence | 3 |");
    expect(bundle["okf/index.md"]).toContain('okf_version: "0.2"');
    expect(bundle["okf/index.md"]).toContain("[ev-keep](evidence/ev-keep.md)");
    expect(bundle["okf/index.md"]).toContain("[Workshop Handbook](living-pages/handbook.md)");

    const keepEvidence = bundle["okf/evidence/ev-keep.md"] as string;
    expect(keepEvidence).toContain('okf_version: "0.2"');
    expect(keepEvidence).toContain('type: "evidence"');
    expect(keepEvidence).toContain(EV_KEEP_CONTENT);
    expect(keepEvidence).toContain('status: "active"');
    const forgottenEvidence = bundle["okf/evidence/ev-forgotten.md"] as string;
    expect(forgottenEvidence).toContain('status: "retracted"');
    expect(forgottenEvidence).toContain("tombstoned: true");
    expect(forgottenEvidence).toContain("OB-09");

    const keepBelief = bundle["okf/beliefs/bl-keep.md"] as string;
    expect(keepBelief).toContain('type: "belief"');
    expect(keepBelief).toContain('standing: "accepted"');
    expect(keepBelief).toContain('derived_from: ["ev-keep"]');
    expect(keepBelief).toContain(BELIEF_KEEP_CONTENT);
    const forgottenBelief = bundle["okf/beliefs/bl-forgotten.md"] as string;
    expect(forgottenBelief).toContain('standing: "retracted"');
    expect(forgottenBelief).toContain("tombstoned: true");

    const page = bundle["okf/living-pages/handbook.md"] as string;
    expect(page).toContain("# Workshop Handbook");
    expect(page).toContain("## Allowance");
    expect(page).toContain("## Parking");
    expect(page.indexOf("## Allowance")).toBeLessThan(page.indexOf("## Parking"));
    expect(page).toContain("_Sources: ev-keep_");

    expect(bundle["okf/tombstones.md"]).toContain("ts-value");
    expect(bundle["okf/tombstones.md"]).toContain("user_forget");
    expect(bundle["okf/derivations.md"]).toContain("`evidence:ev-keep` → `bl-keep`");
    expect(bundle["okf/curation-overlays.md"]).toContain("ov-keep");
    expect(bundle["okf/feedback.md"]).toContain("fb-outdated");
    const cursorDoc = bundle["okf/source-cursors.md"] as string;
    expect(cursorDoc).toContain("requiresRebind: true");
    expect(cursorDoc).toContain("cursor-notion");
    expect(cursorDoc).toContain("page-token-123");
    expect(cursorDoc).not.toContain("Authorization");
    expect(cursorDoc).not.toContain("token-secret-value");

    const joined = Object.values(bundle).join("\n");
    for (const secret of SECRET_VALUES) {
      expect(joined).not.toContain(secret);
    }
    expect(joined).not.toContain("BEGIN PRIVATE KEY");
    expect(projectArchiveToMarkdown(archive)).toEqual(bundle);
  });

  test("writes the Markdown/OKF directory bundle to disk", () => {
    const archive = exportPortableArchive(makeSnapshot());
    const outDir = tempDir();
    const written = writePortableArchiveMarkdown(archive, outDir);
    expect(written).toContain("README.md");
    expect(written).toContain("okf/index.md");
    expect(written).toContain("okf/evidence/ev-keep.md");
    expect(written).toContain("okf/living-pages/handbook.md");
    for (const relativePath of written) {
      expect(existsSync(join(outDir, ...relativePath.split("/")))).toBe(true);
    }
    expect(readFileSync(join(outDir, "okf", "evidence", "ev-keep.md"), "utf8")).toContain(
      EV_KEEP_CONTENT,
    );
    const cursorMarkdown = readFileSync(join(outDir, "okf", "source-cursors.md"), "utf8");
    expect(cursorMarkdown).toContain("requiresRebind: true");
    for (const secret of SECRET_VALUES) {
      expect(cursorMarkdown).not.toContain(secret);
    }
  });
});
