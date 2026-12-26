/**
 * Spec 24 §7 (p60-index) — rebuildable scoped edge projection and incremental
 * zero-LLM mention promotion over real in-memory SQLite.
 *
 * Pins:
 *  1. Insert projects qualified symbols/files/imports as `typed_code`, with
 *     DEFINES/IMPORTS resolved and inferred imported CALLS as candidates.
 *  2. File edit and file rename deltas scrub stale rows and locators.
 *  3. `forget` retraction (including old-binary trigger-only scrub) leaves
 *     zero orphan locators; separately supported neighbors survive.
 *  4. Full rebuild from retained evidence reproduces byte-identical edge sets
 *     and digests (and repeated rebuilds are idempotent).
 *  5. Incremental sentence-window promotion promotes clean entities and PMI
 *     threshold-qualified weak `co_occurs` edges immediately at Tier A; weak
 *     edges cannot masquerade as typed relationships or approvals.
 *  6. Explicit symbol-to-decision grounding requires one retained evidence
 *     record citing both, with strict single-scope isolation.
 *  7. Read helpers perform zero writes and never lazily create schema.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { extractCodeGraph } from "../../parsers/src/code-graph.ts";
import { canonicalize, generateKeypair, sha256Hex } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import { WriteGateway } from "../src/gateway.ts";
import {
  DECISION_BINDING_PREDICATE,
  ProjectedProjectionError,
  bindSymbolToDecisionEvidence,
  deleteProjectedEdgesForEvidence,
  ensureProjectedEdgeTables,
  listProjectedEdges,
  listProjectedEntities,
  promoteIncrementalMentions,
  projectedEdgeSetDigest,
  projectedProjectionDigest,
  rebuildProjectedEdgesFromRetained,
  reconcileWeakProjectionForScope,
  snapshotProjectedProjection,
  upsertProjectedEdgesForEvidence,
  type ProjectedEdgeRow,
} from "../src/p60-edge-projection.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const SCOPE_A = "scope:p60-a";
const SCOPE_B = "scope:p60-b";
const NOW = 1_770_000_000_000;

const TS_V1 = `import { helper } from "./helper";

export function loadConfig(): number {
  return helper();
}

export function legacyExporter(): number {
  return 1;
}
`;

const TS_V2 = `import { helper } from "./helper";

export function loadConfig(): number {
  return helper();
}

export function modernExporter(): number {
  return 2;
}
`;

const MENTION_DOC = [
  "Aurora Team coordinates with Bravo Group on telemetry.",
  "Aurora Team reviews Bravo Group metrics.",
  "Cobalt Bank publishes notes.",
].join(" ");

const NEIGHBOR_DOC = [
  "Delta Team discusses Alpha Group at the harbor.",
  "Delta Team reviews Alpha Group on the archive format.",
  "Cobalt Bank publishes notes.",
].join(" ");

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  evidenceSeq: number;
  beliefSeq: number;
}

const openFixtures: Fixture[] = [];

afterEach(() => {
  while (openFixtures.length > 0) {
    const fixture = openFixtures.pop() as Fixture;
    try {
      fixture.db.close();
    } catch {
      /* ignore */
    }
  }
});

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => NOW });
  gateway.initSchema();
  insertScope(gateway, SCOPE_A);
  insertScope(gateway, SCOPE_B);
  const fixture: Fixture = { db, gateway, evidenceSeq: 0, beliefSeq: 0 };
  openFixtures.push(fixture);
  return fixture;
}

function insertScope(gateway: WriteGateway, scopeId: string): void {
  gateway.insertScope({
    id: scopeId,
    name: scopeId,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: NOW,
    createdBy: "human:p60",
  });
}

function addEvidence(
  fixture: Fixture,
  id: string,
  options: {
    scopeId?: string;
    content?: string;
    sourceUri?: string;
    metadata?: Record<string, unknown>;
    recordedAt?: number;
  } = {},
): void {
  fixture.evidenceSeq += 1;
  const content = options.content ?? "";
  const recordedAt = options.recordedAt ?? NOW;
  fixture.gateway.insertEvidence(
    {
      id,
      scopeId: options.scopeId ?? SCOPE_A,
      content,
      contentHash: sha256Hex(content || id),
      ...(options.sourceUri ? { sourceUri: options.sourceUri } : {}),
      sourceClass: "test:p60",
      recordedBy: "human:p60",
      assertedBy: "human:p60",
      retrievedAt: recordedAt,
      recordedAt,
      status: "active",
      integrity: "verified_internal",
      embedderId: "test:p60",
      dim: 0,
      cryptoShred: false,
      signature: "sig",
      seq: fixture.evidenceSeq,
      ...(options.metadata ? { metadata: options.metadata } : {}),
    } as never,
    content,
  );
}

function addBelief(
  fixture: Fixture,
  id: string,
  options: {
    scopeId?: string;
    claimKey?: string;
    content?: string;
    standing?: "proposed" | "corroborated" | "accepted" | "contested" | "superseded" | "retracted";
  } = {},
): void {
  fixture.beliefSeq += 1;
  const content = options.content ?? `belief content ${id}`;
  const claimKey = options.claimKey ?? `claim.${id}`;
  fixture.gateway.insertBelief({
    id,
    scopeId: options.scopeId ?? SCOPE_A,
    kind: "fact",
    claimKey,
    content,
    contentHash: sha256Hex(content),
    normalizedContent: content.toLowerCase(),
    normalizedClaim: claimKey.toLowerCase(),
    integrity: "verified_internal",
    standing: options.standing ?? "accepted",
    authorPrincipalId: "human:p60",
    ownerPrincipalId: "human:p60",
    recordedAt: NOW,
    payloadHash: sha256Hex(`payload:${id}`),
    signature: `sig:${id}`,
    seq: fixture.beliefSeq,
  });
}

function codeMetadata(
  source: string,
  filePath: string,
  revision: string,
): Record<string, unknown> {
  const extraction = extractCodeGraph(source, filePath);
  return {
    gitCommit: revision,
    gitPath: filePath,
    projectedCodeGraph: extraction,
  };
}

function sourceUriFor(path: string): string {
  return `git://repo/${path}`;
}

function orphanProjectionRows(fixture: Fixture): {
  entities: number;
  edges: number;
  stats: number;
} {
  const count = (table: string): number =>
    Number(
      fixture.db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${table} p
           WHERE NOT EXISTS (
             SELECT 1 FROM evidence e
             WHERE e.id = p.evidence_id AND e.scope_id = p.scope_id
               AND e.status IN ('active', 'archived')
           )`,
        )
        .get<{ n: number }>()?.n ?? 0,
    );
  return {
    entities: count("projected_code_entities"),
    edges: count("projected_code_edges"),
    stats: count("sentence_pair_stats"),
  };
}

function canonicalSnapshot(fixture: Fixture, scopeId?: string): string {
  return canonicalize(snapshotProjectedProjection(fixture.db, scopeId));
}

function weakEdges(fixture: Fixture, scopeId = SCOPE_A): ProjectedEdgeRow[] {
  return listProjectedEdges(fixture.db, {
    scopeId,
    edgeClass: "weak_cooccurrence",
  });
}

function findWeakPair(
  edges: ProjectedEdgeRow[],
  left: string,
  right: string,
): ProjectedEdgeRow | undefined {
  return edges.find((edge) => {
    const from = String(edge.fromQualifiedName ?? "").toLowerCase();
    const to = String(edge.toQualifiedName ?? "").toLowerCase();
    return (
      (from === left && to === right) ||
      (from === right && to === left)
    );
  });
}

function symbolIdFor(source: string, filePath: string, name: string): string {
  const symbol = extractCodeGraph(source, filePath).symbols.find(
    (entry) => entry.name === name,
  );
  if (!symbol) throw new Error(`symbol ${name} not found`);
  return symbol.id;
}

describe("p60 edge projection — additive insert and edit/rename deltas", () => {
  test("projects typed code symbols, imports and calls with exact provenance", () => {
    const fixture = setup();
    const filePath = "src/app.ts";
    addEvidence(fixture, "ev-app-v1", {
      content: TS_V1,
      sourceUri: sourceUriFor(filePath),
      metadata: codeMetadata(TS_V1, filePath, "rev-1"),
      recordedAt: NOW,
    });

    const extraction = extractCodeGraph(TS_V1, filePath);
    const result = upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-app-v1",
      codeGraph: extraction,
      filePath,
      revision: "rev-1",
      contentHash: sha256Hex(TS_V1),
      sourceUri: sourceUriFor(filePath),
      recordedAt: NOW,
      content: undefined,
    });
    expect(result.skipped).toBe(false);
    expect(result.entities).toBeGreaterThanOrEqual(4);
    expect(result.edges).toBeGreaterThan(0);

    const entities = listProjectedEntities(fixture.db, { scopeId: SCOPE_A });
    const configSymbolId = symbolIdFor(TS_V1, filePath, "loadConfig");
    const exporterSymbolId = symbolIdFor(TS_V1, filePath, "legacyExporter");
    const configNode = `code:symbol:${configSymbolId}`;
    const exporterNode = `code:symbol:${exporterSymbolId}`;
    const configEntity = entities.find((entity) => entity.entityId === configNode);
    expect(configEntity).toBeDefined();
    expect(configEntity?.entityClass).toBe("code_symbol");
    expect(configEntity?.qualifiedName).toBe(`${filePath}#loadConfig`);
    expect(configEntity?.filePath).toBe(filePath);
    expect(configEntity?.revision).toBe("rev-1");
    expect(configEntity?.locator).toContain(sourceUriFor(filePath));
    expect(configEntity?.locator).toContain("#L");
    expect(entities.some((entity) => entity.entityId === exporterNode)).toBe(true);
    expect(
      entities.some(
        (entity) => entity.entityClass === "code_file" && entity.entityId === `code:file:${filePath}`,
      ),
    ).toBe(true);

    const typedEdges = listProjectedEdges(fixture.db, {
      scopeId: SCOPE_A,
      edgeClass: "typed_code",
    });
    expect(typedEdges.length).toBeGreaterThanOrEqual(3);
    for (const edge of typedEdges) {
      expect(edge.edgeClass).toBe("typed_code");
      expect(["DEFINES", "IMPORTS", "CALLS"]).toContain(edge.predicate);
      expect(edge.evidenceId).toBe("ev-app-v1");
      expect(edge.scopeId).toBe(SCOPE_A);
      expect(edge.filePath).toBe(filePath);
      expect(edge.revision).toBe("rev-1");
      expect(edge.locator).toContain(sourceUriFor(filePath));
      expect(edge.locator).toContain("#L");
      expect(edge.fromEntityId.length).toBeGreaterThan(0);
      expect(edge.toEntityId.length).toBeGreaterThan(0);
    }
    const defines = typedEdges.find(
      (edge) => edge.predicate === "DEFINES" && edge.toEntityId === exporterNode,
    );
    expect(defines?.resolution).toBe("resolved");
    const imports = typedEdges.find((edge) => edge.predicate === "IMPORTS");
    expect(imports?.resolution).toBe("resolved");
    const calls = typedEdges.find((edge) => edge.predicate === "CALLS");
    expect(calls).toBeDefined();
    expect(calls?.fromEntityId).toBe(configNode);
    expect(calls?.resolution).toBe("candidate");
    expect(calls?.toEntityId.startsWith("code:import:")).toBe(true);
  });

  test("file edit and file rename scrub stale rows with zero stale paths or locators", () => {
    const fixture = setup();
    const oldPath = "src/app.ts";
    const renamedPath = "src/renamed.ts";
    addEvidence(fixture, "ev-edit-old", {
      content: TS_V1,
      sourceUri: sourceUriFor(oldPath),
      metadata: codeMetadata(TS_V1, oldPath, "rev-1"),
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-edit-old",
    });
    const oldSymbolId = symbolIdFor(TS_V1, oldPath, "legacyExporter");
    expect(
      listProjectedEntities(fixture.db, {
        scopeId: SCOPE_A,
        entityId: `code:symbol:${oldSymbolId}`,
      }).length,
    ).toBe(1);

    // Edit: a new evidence revision replaces the old file chunk.
    addEvidence(fixture, "ev-edit-new", {
      content: TS_V2,
      sourceUri: sourceUriFor(oldPath),
      metadata: codeMetadata(TS_V2, oldPath, "rev-2"),
      recordedAt: NOW + 10,
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-edit-new",
    });
    const deleted = deleteProjectedEdgesForEvidence(fixture.db, SCOPE_A, "ev-edit-old");
    expect(deleted.entities).toBeGreaterThan(0);
    expect(deleted.edges).toBeGreaterThan(0);
    fixture.gateway.setEvidenceRetracted("ev-edit-old", NOW + 11);

    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, evidenceId: "ev-edit-old" }),
    ).toEqual([]);
    const editEdges = listProjectedEdges(fixture.db, {
      scopeId: SCOPE_A,
      edgeClass: "typed_code",
    });
    expect(editEdges.length).toBeGreaterThan(0);
    expect(editEdges.every((edge) => edge.evidenceId === "ev-edit-new")).toBe(true);
    expect(editEdges.every((edge) => edge.revision === "rev-2")).toBe(true);
    expect(
      editEdges.some((edge) => edge.locator.includes(`code:symbol:${oldSymbolId}`)),
    ).toBe(false);
    const modernSymbolId = symbolIdFor(TS_V2, oldPath, "modernExporter");
    expect(
      listProjectedEntities(fixture.db, {
        scopeId: SCOPE_A,
        entityId: `code:symbol:${modernSymbolId}`,
      }).length,
    ).toBe(1);
    expect(
      listProjectedEntities(fixture.db, {
        scopeId: SCOPE_A,
        entityId: `code:symbol:${oldSymbolId}`,
      }),
    ).toEqual([]);

    // Rename: same content moves to a new qualified path.
    addEvidence(fixture, "ev-renamed", {
      content: TS_V2,
      sourceUri: sourceUriFor(renamedPath),
      metadata: codeMetadata(TS_V2, renamedPath, "rev-3"),
      recordedAt: NOW + 20,
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-renamed",
    });
    // Trigger-only retraction, then explicit delete/reconcile.
    fixture.gateway.setEvidenceRetracted("ev-edit-new", NOW + 21);
    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, evidenceId: "ev-edit-new" }),
    ).toEqual([]);
    deleteProjectedEdgesForEvidence(fixture.db, SCOPE_A, "ev-edit-new");
    fixture.gateway.setEvidenceRetracted("ev-renamed", NOW + 22);
    // Keep the renamed row active again so we inspect its surviving edges.
    fixture.db
      .prepare("UPDATE evidence SET status = 'active', expired_at = NULL WHERE id = ?")
      .run("ev-renamed");
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-renamed",
    });

    const renamedEdges = listProjectedEdges(fixture.db, {
      scopeId: SCOPE_A,
      edgeClass: "typed_code",
    });
    expect(renamedEdges.length).toBeGreaterThan(0);
    expect(renamedEdges.every((edge) => edge.filePath === renamedPath)).toBe(true);
    expect(renamedEdges.every((edge) => !edge.locator.includes(oldPath))).toBe(true);
    expect(renamedEdges.every((edge) => edge.revision === "rev-3")).toBe(true);
    const allSnapshot = snapshotProjectedProjection(fixture.db, SCOPE_A);
    expect(canonicalize(allSnapshot)).not.toContain(oldPath);
    expect(orphanProjectionRows(fixture)).toEqual({ entities: 0, edges: 0, stats: 0 });
  });
});

describe("p60 edge projection — forget scrub and full rebuild", () => {
  test("forget scrub removes projected rows atomically and leaves zero orphans", () => {
    const fixture = setup();
    addEvidence(fixture, "ev-code", {
      content: TS_V1,
      sourceUri: sourceUriFor("src/app.ts"),
      metadata: codeMetadata(TS_V1, "src/app.ts", "rev-1"),
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-code",
    });
    addEvidence(fixture, "ev-mention", { content: MENTION_DOC });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-mention",
    });
    addEvidence(fixture, "ev-neighbor", { content: NEIGHBOR_DOC });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-neighbor",
    });
    expect(weakEdges(fixture).length).toBeGreaterThanOrEqual(2);
    expect(orphanProjectionRows(fixture)).toEqual({ entities: 0, edges: 0, stats: 0 });

    // Simulate an old v2.2.0 binary retracting evidence without calling any
    // p60 helper: the additive trigger must scrub the owned projection rows.
    fixture.gateway.setEvidenceRetracted("ev-code", NOW + 1);
    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, evidenceId: "ev-code" }),
    ).toEqual([]);
    expect(
      listProjectedEntities(fixture.db, { scopeId: SCOPE_A, evidenceId: "ev-code" }),
    ).toEqual([]);
    const codeStats = fixture.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sentence_pair_stats WHERE scope_id = ? AND evidence_id = ?",
      )
      .get<{ n: number }>(SCOPE_A, "ev-code")?.n;
    expect(codeStats).toBe(0);

    // Forgetting the mention evidence scrubs its rows and reconciles the weak
    // projection while the independently supported neighbor survives.
    const deleted = deleteProjectedEdgesForEvidence(fixture.db, SCOPE_A, "ev-mention");
    expect(deleted.entities).toBeGreaterThan(0);
    expect(deleted.edges).toBeGreaterThan(0);
    expect(deleted.sentenceStats).toBeGreaterThan(0);
    fixture.gateway.setEvidenceRetracted("ev-mention", NOW + 2);
    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, evidenceId: "ev-mention" }),
    ).toEqual([]);
    expect(
      listProjectedEntities(fixture.db, { scopeId: SCOPE_A, evidenceId: "ev-mention" }),
    ).toEqual([]);
    expect(orphanProjectionRows(fixture)).toEqual({ entities: 0, edges: 0, stats: 0 });

    const survivingWeak = weakEdges(fixture);
    expect(survivingWeak.some((edge) => edge.evidenceId === "ev-neighbor")).toBe(true);
    expect(findWeakPair(survivingWeak, "delta team", "alpha group")).toBeDefined();

    // The forgotten pair's auto entity and co_occurs relation are gone; the
    // surviving neighbor's auto entity/relation remain usable.
    const aurora = fixture.db
      .prepare(
        "SELECT id FROM entities WHERE scope_id = ? AND normalized_name = 'aurora team'",
      )
      .get<{ id: string }>(SCOPE_A);
    expect(aurora).toBeFalsy();
    const neighborEntity = fixture.db
      .prepare(
        "SELECT id FROM entities WHERE scope_id = ? AND normalized_name = 'delta team'",
      )
      .get<{ id: string }>(SCOPE_A);
    expect(neighborEntity).toBeDefined();
    const neighborRelation = fixture.db
      .prepare(
        "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate = 'co_occurs'",
      )
      .get<{ n: number }>(SCOPE_A)?.n;
    expect(Number(neighborRelation)).toBeGreaterThan(0);
  });

  test("full rebuild from retained evidence is byte-identical and idempotent", () => {
    const fixture = setup();
    const filePath = "src/app.ts";
    const extraction = extractCodeGraph(TS_V2, filePath);
    addEvidence(fixture, "ev-code", {
      content: TS_V2,
      sourceUri: sourceUriFor(filePath),
      metadata: codeMetadata(TS_V2, filePath, "rev-2"),
      recordedAt: NOW,
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-code",
    });
    addEvidence(fixture, "ev-p1", { content: MENTION_DOC, recordedAt: NOW + 1 });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-p1",
    });
    addEvidence(fixture, "ev-p2", { content: NEIGHBOR_DOC, recordedAt: NOW + 2 });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-p2",
    });
    addBelief(fixture, "bel-duration-policy", {
      claimKey: "duration.public_api_ms",
      content: "Public API durations are milliseconds.",
    });
    const loadConfigId = extraction.symbols.find((s) => s.name === "loadConfig")?.id as string;
    addEvidence(fixture, "ev-ground", {
      content: "loadConfig is governed by duration.public_api_ms.",
      recordedAt: NOW + 3,
      metadata: {
        groundedCitations: [
          {
            symbolNodeId: `code:symbol:${loadConfigId}`,
            beliefId: "bel-duration-policy",
          },
        ],
      },
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-ground",
    });
    // Retract one prose evidence, scrub + reconcile before rebuild to model a
    // surviving edge set after a deletion.
    fixture.gateway.setEvidenceRetracted("ev-p2", NOW + 4);
    deleteProjectedEdgesForEvidence(fixture.db, SCOPE_A, "ev-p2");

    const before = snapshotProjectedProjection(fixture.db, SCOPE_A);
    const beforeEdgesDigest = projectedEdgeSetDigest(fixture.db, SCOPE_A);
    const beforeDigest = projectedProjectionDigest(fixture.db, SCOPE_A);
    expect(weakEdges(fixture).length).toBeGreaterThan(0);
    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_A,
        edgeClass: "explicit_decision_binding",
      }).length,
    ).toBe(1);
    expect(before.edges.some((edge) => edge.edge_class === "typed_code")).toBe(true);
    expect(before.edges.some((edge) => edge.edge_class === "weak_cooccurrence")).toBe(true);
    expect(before.edges.some((edge) => edge.edge_class === "explicit_decision_binding")).toBe(true);

    const first = rebuildProjectedEdgesFromRetained(fixture.db);
    expect(first.scopes).toEqual([SCOPE_A]);
    expect(first.evidenceProcessed).toBe(3);
    expect(first.entities).toBeGreaterThan(0);
    expect(first.edges).toBeGreaterThan(0);
    expect(first.sentenceStats).toBeGreaterThan(0);
    expect(first.bindings).toBe(1);
    expect(first.edgeSetDigest).toBe(beforeEdgesDigest);
    expect(first.digest).toBe(beforeDigest);
    expect(canonicalSnapshot(fixture, SCOPE_A)).toBe(canonicalize(before));
    expect(projectedEdgeSetDigest(fixture.db, SCOPE_A)).toBe(beforeEdgesDigest);
    expect(projectedProjectionDigest(fixture.db, SCOPE_A)).toBe(beforeDigest);

    const second = rebuildProjectedEdgesFromRetained(fixture.db, { scopeId: SCOPE_A });
    expect(second.evidenceProcessed).toBe(3);
    expect(second.edgeSetDigest).toBe(beforeEdgesDigest);
    expect(second.digest).toBe(beforeDigest);
    expect(canonicalSnapshot(fixture, SCOPE_A)).toBe(canonicalize(before));
  });
});

describe("p60 incremental mention promotion — Tier A and edge-class separation", () => {
  test("promotes clean entities and PMI-qualified weak co_occurs edges immediately", () => {
    const fixture = setup();
    addEvidence(fixture, "ev-mention", { content: MENTION_DOC });
    const result = promoteIncrementalMentions(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-mention",
      content: MENTION_DOC,
      recordedAt: NOW,
      now: NOW,
      sourceUri: "upload://mentions.md",
    });
    expect(result.sentenceStats).toBeGreaterThan(0);
    expect(result.promotedEntities).toBeGreaterThanOrEqual(2);
    expect(result.pmiThreshold).toBe(0.25);
    expect(result.qualifiedPairs).toBeGreaterThanOrEqual(1);
    expect(result.promotedEdges).toBeGreaterThanOrEqual(1);

    const weak = weakEdges(fixture);
    const pair = findWeakPair(weak, "aurora team", "bravo group");
    expect(pair).toBeDefined();
    expect(pair?.edgeClass).toBe("weak_cooccurrence");
    expect(pair?.predicate).toBe("co_occurs");
    expect(pair?.resolution).toBe("unresolved");
    expect(pair?.evidenceId).toBe("ev-mention");
    expect(pair?.filePath).toBe("upload://mentions.md");
    expect(pair?.revision).toBe(sha256Hex(MENTION_DOC));
    expect(pair?.locator).toContain("evidence:ev-mention#sentence=");
    expect(pair?.sentenceCount).toBe(2);
    expect(pair?.weight).toBe(2);
    expect(Number(pair?.pmi)).toBeGreaterThan(0.25);
    expect(pair?.targetBeliefId).toBeUndefined();

    // No batch promotion ran: Tier A visible graph already carries the clean
    // entity and weak relation.
    const visibleEntity = fixture.db
      .prepare(
        "SELECT id, name, kind FROM entities WHERE scope_id = ? AND normalized_name = ?",
      )
      .get<{ id: string; name: string; kind: string }>(SCOPE_A, "aurora team");
    expect(visibleEntity?.kind).toBe("auto");
    const relation = fixture.db
      .prepare(
        `SELECT id, weight, belief_id FROM relations
         WHERE scope_id = ? AND predicate = 'co_occurs' AND weight >= 2`,
      )
      .get<{ id: string; weight: number; belief_id: string | null }>(SCOPE_A);
    expect(relation).toBeDefined();
    expect(relation?.belief_id).toBeNull();
    const degrees = fixture.db
      .prepare("SELECT COUNT(*) AS n FROM entity_degrees WHERE scope_id = ? AND degree > 0")
      .get<{ n: number }>(SCOPE_A)?.n;
    expect(Number(degrees)).toBeGreaterThan(0);

    // Weak edges never masquerade as typed relationships or approvals.
    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, edgeClass: "typed_code" }),
    ).toEqual([]);
    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_A,
        edgeClass: "explicit_decision_binding",
      }),
    ).toEqual([]);
    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, edgeClass: "typed_ontology" }),
    ).toEqual([]);

    // Raising the PMI threshold removes the weak edge on the next write.
    const strict = promoteIncrementalMentions(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-mention",
      content: MENTION_DOC,
      recordedAt: NOW,
      options: { minPmi: 10 },
    });
    expect(strict.promotedEdges).toBe(0);
    expect(weakEdges(fixture)).toEqual([]);
    // Restoring the threshold restores the edge.
    const restored = promoteIncrementalMentions(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-mention",
      content: MENTION_DOC,
      recordedAt: NOW,
    });
    expect(restored.promotedEdges).toBeGreaterThanOrEqual(1);
    expect(findWeakPair(weakEdges(fixture), "aurora team", "bravo group")).toBeDefined();

    // A single co-occurrence is below the default minCooccurrence=2.
    addEvidence(fixture, "ev-single", {
      content: "Echo Team meets Foxtrot Group. Golf Bank publishes notes.",
    });
    const single = promoteIncrementalMentions(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-single",
      content: "Echo Team meets Foxtrot Group. Golf Bank publishes notes.",
      recordedAt: NOW + 10,
    });
    expect(single.promotedEntities).toBeGreaterThanOrEqual(2);
    expect(findWeakPair(weakEdges(fixture), "echo team", "foxtrot group")).toBeUndefined();
  });

  test("weak edge SQL constraints reject typed predicates on weak_cooccurrence rows", () => {
    const fixture = setup();
    ensureProjectedEdgeTables(fixture.db);
    expect(() =>
      fixture.db
        .prepare(
          `INSERT INTO projected_code_edges
           (scope_id, evidence_id, edge_id, edge_class, predicate, from_entity_id,
            to_entity_id, resolution, file_path, revision, locator, created_at)
           VALUES (?, ?, ?, 'weak_cooccurrence', 'DEFINES', ?, ?, 'unresolved', ?, ?, ?, ?)`,
        )
        .run(
          SCOPE_A,
          "ev-bad",
          "edge-bad",
          "ent_a",
          "ent_b",
          "src/bad.ts",
          "rev-1",
          "bad-locator",
          NOW,
        ),
    ).toThrow();
  });
});

describe("p60 explicit symbol-to-decision grounding — single-scope isolation", () => {
  test("binds only when one grounded evidence record cites both symbol and belief", () => {
    const fixture = setup();
    const filePath = "src/exporter.ts";
    const source = `export function legacyExporter(): number {\n  return 1;\n}\n`;
    addEvidence(fixture, "ev-exporter", {
      content: source,
      sourceUri: sourceUriFor(filePath),
      metadata: codeMetadata(source, filePath, "rev-1"),
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-exporter",
    });
    const symbolId = symbolIdFor(source, filePath, "legacyExporter");
    const symbolNodeId = `code:symbol:${symbolId}`;

    addBelief(fixture, "bel-legacy-exception", {
      claimKey: "duration.legacy_exporter_seconds",
      content: "The legacy exporter may emit seconds during the compatibility window.",
    });
    addEvidence(fixture, "ev-grounding", {
      content:
        "legacyExporter is governed by duration.legacy_exporter_seconds under the approved exception.",
      recordedAt: NOW + 5,
      metadata: {
        groundedCitations: [
          {
            symbolNodeId,
            beliefId: "bel-legacy-exception",
          },
        ],
      },
    });
    const bound = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_A,
      symbolNodeId: symbolId,
      beliefId: "bel-legacy-exception",
      evidenceId: "ev-grounding",
      now: NOW + 6,
    });
    expect(bound.bound).toBe(true);
    expect(bound.symbolNodeId).toBe(symbolNodeId);
    expect(bound.edgeId).toBeDefined();
    expect(bound.reason).toBeUndefined();

    const bindings = listProjectedEdges(fixture.db, {
      scopeId: SCOPE_A,
      edgeClass: "explicit_decision_binding",
    });
    expect(bindings).toHaveLength(1);
    const edge = bindings[0] as ProjectedEdgeRow;
    expect(edge.edgeClass).toBe("explicit_decision_binding");
    expect(edge.predicate).toBe(DECISION_BINDING_PREDICATE);
    expect(edge.fromEntityId).toBe(symbolNodeId);
    expect(edge.toEntityId).toBe("belief:bel-legacy-exception");
    expect(edge.targetBeliefId).toBe("bel-legacy-exception");
    expect(edge.resolution).toBe("resolved");
    expect(edge.evidenceId).toBe("ev-grounding");
    expect(edge.filePath).toBe(filePath);
    expect(edge.revision).toBe("rev-1");
    expect(edge.locator).toContain("evidence:ev-grounding");
    expect(edge.metadata).toMatchObject({
      beliefId: "bel-legacy-exception",
      claimKey: "duration.legacy_exporter_seconds",
      grounding: "explicit_evidence",
    });

    // Prose co-mention without an explicit grounded citation fails closed.
    addEvidence(fixture, "ev-prose-only", {
      content: "legacyExporter relates to bel-legacy-exception somehow.",
    });
    const ungrounded = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_A,
      symbolNodeId,
      beliefId: "bel-legacy-exception",
      evidenceId: "ev-prose-only",
    });
    expect(ungrounded.bound).toBe(false);
    expect(ungrounded.reason).toBe("evidence_not_grounded");
    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_A,
        edgeClass: "explicit_decision_binding",
      }),
    ).toHaveLength(1);

    // Half-citation also fails closed.
    addEvidence(fixture, "ev-half", {
      content: "only names the belief",
      metadata: { symbolIds: [symbolNodeId], beliefIds: [] },
    });
    const half = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_A,
      symbolNodeId,
      beliefId: "bel-legacy-exception",
      evidenceId: "ev-half",
    });
    expect(half.bound).toBe(false);
    expect(half.reason).toBe("evidence_not_grounded");
  });

  test("cross-scope symbol, belief, evidence and extra-edge writes are refused", () => {
    const fixture = setup();
    const filePath = "src/cross.ts";
    const source = `export function crossSymbol(): number {\n  return 3;\n}\n`;
    addEvidence(fixture, "ev-cross-code", {
      scopeId: SCOPE_A,
      content: source,
      sourceUri: sourceUriFor(filePath),
      metadata: codeMetadata(source, filePath, "rev-1"),
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-cross-code",
    });
    const symbolId = symbolIdFor(source, filePath, "crossSymbol");
    const symbolNodeId = `code:symbol:${symbolId}`;
    addBelief(fixture, "bel-cross-b", { scopeId: SCOPE_B });
    addBelief(fixture, "bel-cross-a", { scopeId: SCOPE_A });

    // Evidence in A explicitly cites symbol in A and belief in B -> belief is
    // in another scope, so the binding is refused with zero cross-scope rows.
    addEvidence(fixture, "ev-ground-cross-belief", {
      scopeId: SCOPE_A,
      content: "crossSymbol is governed by bel-cross-b",
      metadata: {
        groundedCitations: [{ symbolNodeId, beliefId: "bel-cross-b" }],
      },
    });
    const crossBelief = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_A,
      symbolNodeId,
      beliefId: "bel-cross-b",
      evidenceId: "ev-ground-cross-belief",
    });
    expect(crossBelief.bound).toBe(false);
    expect(crossBelief.reason).toBe("scope_mismatch");

    // Calling from B with an A-scoped symbol fails closed as well.
    addEvidence(fixture, "ev-ground-b", {
      scopeId: SCOPE_B,
      content: "crossSymbol is governed by bel-cross-b",
      metadata: {
        groundedCitations: [{ symbolNodeId, beliefId: "bel-cross-b" }],
      },
    });
    const crossSymbol = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_B,
      symbolNodeId,
      beliefId: "bel-cross-b",
      evidenceId: "ev-ground-b",
    });
    expect(crossSymbol.bound).toBe(false);
    expect(crossSymbol.reason).toBe("scope_mismatch");

    // Evidence from A cannot bind against B-scoped evidence id either.
    const crossEvidence = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_B,
      symbolNodeId,
      beliefId: "bel-cross-a",
      evidenceId: "ev-ground-cross-belief",
    });
    expect(crossEvidence.bound).toBe(false);
    expect(crossEvidence.reason).toBe("scope_mismatch");

    // Extra edge carrying another scope is rejected before any write.
    expect(() =>
      upsertProjectedEdgesForEvidence(fixture.db, {
        scopeId: SCOPE_A,
        evidenceId: "ev-ground-cross-belief",
        edges: [
          {
            scopeId: SCOPE_B,
            edgeClass: "typed_ontology",
            predicate: "PART_OF",
            fromEntityId: symbolNodeId,
            toEntityId: "belief:bel-cross-b",
          },
        ],
      }),
    ).toThrow(ProjectedProjectionError);

    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_A,
        edgeClass: "explicit_decision_binding",
      }),
    ).toEqual([]);
    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_B,
        edgeClass: "explicit_decision_binding",
      }),
    ).toEqual([]);
    expect(
      listProjectedEdges(fixture.db, { scopeId: SCOPE_A, edgeClass: "typed_ontology" }),
    ).toEqual([]);
  });

  test("retracting a belief hides its binding on read without any write", () => {
    const fixture = setup();
    const filePath = "src/policy.ts";
    const source = `export function policySymbol(): number {\n  return 4;\n}\n`;
    addEvidence(fixture, "ev-policy-code", {
      content: source,
      sourceUri: sourceUriFor(filePath),
      metadata: codeMetadata(source, filePath, "rev-1"),
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-policy-code",
    });
    const symbolId = symbolIdFor(source, filePath, "policySymbol");
    addBelief(fixture, "bel-revocable");
    addEvidence(fixture, "ev-policy-ground", {
      content: "policySymbol is governed by bel-revocable",
      metadata: {
        groundedCitations: [{ symbolNodeId: `code:symbol:${symbolId}`, beliefId: "bel-revocable" }],
      },
    });
    const bound = bindSymbolToDecisionEvidence(fixture.db, {
      scopeId: SCOPE_A,
      symbolNodeId: symbolId,
      beliefId: "bel-revocable",
      evidenceId: "ev-policy-ground",
    });
    expect(bound.bound).toBe(true);
    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_A,
        edgeClass: "explicit_decision_binding",
      }),
    ).toHaveLength(1);

    fixture.db
      .prepare("UPDATE beliefs SET standing = 'retracted' WHERE id = ?")
      .run("bel-revocable");
    const beforeWrites = fixture.db.busyMetrics?.().totalWrites ?? 0;
    expect(
      listProjectedEdges(fixture.db, {
        scopeId: SCOPE_A,
        edgeClass: "explicit_decision_binding",
      }),
    ).toEqual([]);
    expect(fixture.db.busyMetrics?.().totalWrites ?? 0).toBe(beforeWrites);
  });
});

describe("p60 read path — zero writes and no lazy schema creation", () => {
  test("reads issue SELECTs only and never create projection tables", () => {
    const fixture = setup();
    const beforeTables = fixture.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'projected_%' OR name = 'sentence_pair_stats'",
      )
      .get<{ n: number }>()?.n;
    const writesBeforeEmpty = fixture.db.busyMetrics?.().totalWrites ?? 0;
    expect(listProjectedEdges(fixture.db, { scopeId: SCOPE_A })).toEqual([]);
    expect(listProjectedEntities(fixture.db, { scopeId: SCOPE_A })).toEqual([]);
    expect(snapshotProjectedProjection(fixture.db, SCOPE_A)).toEqual({
      entities: [],
      edges: [],
      sentenceStats: [],
    });
    expect(projectedEdgeSetDigest(fixture.db, SCOPE_A)).toBe(
      sha256Hex(canonicalize([])),
    );
    expect(fixture.db.busyMetrics?.().totalWrites ?? 0).toBe(writesBeforeEmpty);
    const afterTables = fixture.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND (name LIKE 'projected_%' OR name = 'sentence_pair_stats')",
      )
      .get<{ n: number }>()?.n;
    expect(afterTables).toBe(beforeTables);

    // Populate a projection, then prove every read helper performs zero writes.
    addEvidence(fixture, "ev-read", {
      content: NEIGHBOR_DOC,
      sourceUri: sourceUriFor("src/read.ts"),
    });
    upsertProjectedEdgesForEvidence(fixture.db, {
      scopeId: SCOPE_A,
      evidenceId: "ev-read",
      content: NEIGHBOR_DOC,
    });
    const writesBefore = fixture.db.busyMetrics?.().totalWrites ?? 0;
    const statementsBefore = fixture.db.busyMetrics?.().totalStatements ?? 0;
    expect(listProjectedEdges(fixture.db, { scopeId: SCOPE_A }).length).toBeGreaterThan(0);
    expect(listProjectedEntities(fixture.db, { scopeId: SCOPE_A }).length).toBeGreaterThan(0);
    expect(weakEdges(fixture).length).toBeGreaterThan(0);
    expect(snapshotProjectedProjection(fixture.db, SCOPE_A).edges.length).toBeGreaterThan(0);
    expect(projectedEdgeSetDigest(fixture.db, SCOPE_A).length).toBe(64);
    expect(projectedProjectionDigest(fixture.db, SCOPE_A).length).toBe(64);
    const metricsAfter = fixture.db.busyMetrics?.();
    expect(metricsAfter?.totalWrites ?? 0).toBe(writesBefore);
    expect(metricsAfter?.totalStatements ?? 0).toBeGreaterThan(statementsBefore);
  });
});

describe("p60 v2.3.1 — write-proportional weak reconcile & legacy Auto-KG preservation", () => {
  function seedLegacyAutoKg(
    db: DatabaseHandle,
    scopeId: string,
    entityCount: number,
    relationCount: number,
  ): void {
    db.transaction(() => {
      const insEntity = db.prepare(
        `INSERT OR IGNORE INTO entities
         (id, scope_id, name, normalized_name, kind, created_at, created_by)
         VALUES (?, ?, ?, ?, 'auto', ?, 'system:auto-kg')`,
      );
      const insAutoLink = db.prepare(
        `INSERT OR IGNORE INTO auto_entity_links
         (scope_id, owner_id, normalized_name, display_name, weight)
         VALUES (?, ?, ?, ?, 2.0)`,
      );
      const insRelation = db.prepare(
        `INSERT OR IGNORE INTO relations
         (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
         VALUES (?, ?, ?, ?, 'co_occurs', NULL, 2, ?)`,
      );
      const insDegree = db.prepare(
        `INSERT OR REPLACE INTO entity_degrees (scope_id, entity_id, degree)
         VALUES (?, ?, ?)`,
      );
      const degrees = new Map<string, number>();
      for (let i = 0; i < entityCount; i += 1) {
        const name = `legacy node ${i}`;
        const id = `ent_auto_legacy_${i}`;
        insEntity.run(id, scopeId, `Legacy Node ${i}`, name, NOW);
        insAutoLink.run(scopeId, `ev_legacy_${i % 100}`, name, `Legacy Node ${i}`);
      }
      let inserted = 0;
      for (let i = 0; i < entityCount && inserted < relationCount; i += 1) {
        for (let j = i + 1; j < entityCount && inserted < relationCount; j += 1) {
          const fromId = `ent_auto_legacy_${i}`;
          const toId = `ent_auto_legacy_${j}`;
          insRelation.run(`rel_auto_legacy_${inserted}`, scopeId, fromId, toId, NOW);
          degrees.set(fromId, (degrees.get(fromId) ?? 0) + 1);
          degrees.set(toId, (degrees.get(toId) ?? 0) + 1);
          inserted += 1;
        }
      }
      for (const [entityId, degree] of degrees) {
        insDegree.run(scopeId, entityId, degree);
      }
    });
  }

  test("governed recordEvidence, batch, forget & supersede stay O(write) and preserve legacy rel_auto_% relations", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    try {
      const signer = generateKeypair("human:p60-legacy", "human");
      engine.registerPrincipal(signer);
      const scopeId = "scope:legacy-scale";
      engine.createScope({ id: scopeId, name: "legacy-scale", kind: "private" }, signer);

      // Reproduce an upgraded pre-2.3.0 store: thousands of legacy Auto-KG
      // `rel_auto_%` relations + `entities` + `entity_degrees`, with an empty
      // `sentence_pair_stats` table.
      ensureProjectedEdgeTables(engine.db);
      const LEGACY_ENTITIES = 200;
      const LEGACY_RELATIONS = 5_000;
      seedLegacyAutoKg(engine.db, scopeId, LEGACY_ENTITIES, LEGACY_RELATIONS);

      const relCount = (): number =>
        Number(
          engine.db
            .prepare(
              "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate = 'co_occurs' AND id LIKE 'rel_auto_%'",
            )
            .get<{ n: number }>(scopeId)?.n ?? 0,
        );
      const entityCount = (): number =>
        Number(
          engine.db
            .prepare(
              "SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND COALESCE(kind, '') = 'auto' AND created_by = 'system:auto-kg'",
            )
            .get<{ n: number }>(scopeId)?.n ?? 0,
        );
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);

      // 1. Direct empty-table reconcile with default syncVisible=true returns in O(1)
      //    and never deletes legacy Auto-KG relations.
      const tEmpty0 = performance.now();
      const emptyReconcile = reconcileWeakProjectionForScope(engine.db, scopeId);
      const emptyMs = performance.now() - tEmpty0;
      expect(emptyReconcile).toEqual({ qualifiedPairs: 0, promotedEdges: 0 });
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);
      expect(emptyMs).toBeLessThan(100);

      // 2. Governed `recordEvidence` commits rapidly without sweeping legacy relations.
      const tWrite0 = performance.now();
      const ev1 = await engine.recordEvidence(
        {
          scopeId,
          content: "Aurora Team coordinates with Bravo Group on the telemetry rollout.",
          sourceClass: "hermes_note",
          integrity: "agent_derived",
        },
        signer,
      );
      const writeMs = performance.now() - tWrite0;
      expect(writeMs).toBeLessThan(1_000);
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);

      // 3. Second evidence brings (aurora team, bravo group) to pair_count=2
      //    in projected_code_edges (syncVisible=false -> visible relations untouched).
      const ev2 = await engine.recordEvidence(
        {
          scopeId,
          content:
            "Aurora Team reviews Bravo Group telemetry metrics. Cobalt Bank publishes notes.",
          sourceClass: "hermes_note",
          integrity: "agent_derived",
        },
        signer,
      );
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);
      expect(
        listProjectedEdges(engine.db, { scopeId, edgeClass: "weak_cooccurrence" }).length,
      ).toBeGreaterThanOrEqual(2);

      // 4. Forgetting ev2 drops (aurora team, bravo group) below minCooccurrence=2
      //    and removes ev1's stale projected weak edge without touching legacy relations.
      engine.forget({ evidenceId: ev2.id, reason: "retract second witness" }, signer);
      expect(
        listProjectedEdges(engine.db, { scopeId, edgeClass: "weak_cooccurrence" }),
      ).toEqual([]);
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);

      // 5. Batch record + supersede preserve every legacy relation and entity.
      const batch = await engine.recordEvidenceBatch(
        [
          {
            scopeId,
            content: MENTION_DOC,
            sourceClass: "hermes_note",
            integrity: "agent_derived",
          },
          {
            scopeId,
            content: NEIGHBOR_DOC,
            sourceClass: "hermes_note",
            integrity: "agent_derived",
          },
        ],
        signer,
      );
      expect(batch.records).toHaveLength(2);
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);

      engine.supersedeEvidence(
        {
          scopeId,
          evidenceId: ev1.id,
          reason: "updated status",
        },
        signer,
      );
      expect(relCount()).toBe(LEGACY_RELATIONS);
      expect(entityCount()).toBe(LEGACY_ENTITIES);

      // 6. Direct `promoteIncrementalMentions` (syncVisible=true) adds only the
      //    touched pair to visible relations and updates degrees cleanly without
      //    wiping the 5,000 legacy rel_auto_% relations.
      const ev3 = await engine.recordEvidence(
        {
          scopeId,
          content:
            "Helios Labs partners with Orion Guild on routing. Helios Labs audits Orion Guild latency. Zenith Port logs metrics.",
          sourceClass: "hermes_note",
          integrity: "agent_derived",
        },
        signer,
      );
      const tPromote0 = performance.now();
      const promoted = promoteIncrementalMentions(engine.db, {
        scopeId,
        evidenceId: ev3.id,
        content:
          "Helios Labs partners with Orion Guild on routing. Helios Labs audits Orion Guild latency. Zenith Port logs metrics.",
        recordedAt: NOW + 100,
      });
      const promoteMs = performance.now() - tPromote0;
      expect(promoteMs).toBeLessThan(500);
      expect(promoted.qualifiedPairs).toBeGreaterThanOrEqual(1);
      expect(relCount()).toBeGreaterThanOrEqual(LEGACY_RELATIONS + 1);
      expect(entityCount()).toBeGreaterThanOrEqual(LEGACY_ENTITIES);
      const heliosEntity = engine.db
        .prepare("SELECT id FROM entities WHERE scope_id = ? AND normalized_name = 'helios labs'")
        .get<{ id: string }>(scopeId);
      expect(heliosEntity).toBeDefined();
      const heliosDegree = engine.db
        .prepare("SELECT degree FROM entity_degrees WHERE scope_id = ? AND entity_id = ?")
        .get<{ degree: number }>(scopeId, heliosEntity?.id as string)?.degree;
      const expectedHeliosDegree = Number(
        engine.db
          .prepare(
            "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND (from_entity_id = ? OR to_entity_id = ?)",
          )
          .get<{ n: number }>(scopeId, heliosEntity?.id as string, heliosEntity?.id as string)?.n ??
          0,
      );
      expect(expectedHeliosDegree).toBeGreaterThanOrEqual(1);
      expect(heliosDegree).toBe(expectedHeliosDegree);

      // Untouched legacy node degree stays intact.
      const legacyDegree = engine.db
        .prepare("SELECT degree FROM entity_degrees WHERE scope_id = ? AND entity_id = ?")
        .get<{ degree: number }>(scopeId, "ent_auto_legacy_0")?.degree;
      expect(legacyDegree).toBe(LEGACY_ENTITIES - 1);
    } finally {
      engine.close();
    }
  });
});
