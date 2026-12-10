/**
 * Wave 28 F5 — anchor-scoped contested-sibling discovery.
 *
 * `findContestedSiblingEvidence` used to read and parse every active belief in
 * the scope on every recall. These tests pin the replacement: the derivations
 * join is the only entry point, peers are gathered from the anchors outward, and
 * a scope with no belief derived from the anchors exits after one indexed
 * lookup. The dispute semantics themselves are unchanged: same-`claim_key`
 * siblings, explicit `contradictsBeliefIds` links (both directions) and — new in
 * Wave 28 — contested beliefs on the same subject entity, always capped by
 * `maxClusterSize` and the query-token relevance gate.
 */

import { describe, expect, test } from "bun:test";

import {
  findContestedSiblingEvidence,
  protectContestedSiblings,
} from "../src/contested-surface.ts";
import { WriteGateway } from "../src/gateway.ts";
import { openDatabase, type DatabaseHandle, type SqlValue, type Statement } from "../src/sqlite.ts";

const SCOPE_ID = "scope:wave28-f5";
const OTHER_SCOPE_ID = "scope:wave28-f5-other";
const NOW = 20_000;

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  scopeId: string;
  evidenceSeq: number;
  beliefSeq: number;
}

interface Candidate {
  id: string;
  type: "evidence" | "belief";
  score: number;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => NOW });
  gateway.initSchema();
  insertScope(gateway, SCOPE_ID);
  return { db, gateway, scopeId: SCOPE_ID, evidenceSeq: 0, beliefSeq: 0 };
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
    createdBy: "human:wave28",
  });
}

function addEvidence(
  fixture: Fixture,
  id: string,
  options: { scopeId?: string; content?: string } = {},
): void {
  const content = options.content ?? `evidence content for ${id}`;
  fixture.evidenceSeq += 1;
  fixture.gateway.insertEvidence(
    {
      id,
      scopeId: options.scopeId ?? fixture.scopeId,
      content,
      contentHash: `hash:${id}`,
      sourceUri: `doc://${id}`,
      sourceClass: "test",
      recordedBy: "human:wave28",
      assertedBy: "human:wave28",
      retrievedAt: NOW,
      recordedAt: NOW,
      status: "active",
      integrity: "verified_internal",
      embedderId: "test:fts-only",
      dim: 0,
      cryptoShred: false,
      signature: "sig",
      seq: fixture.evidenceSeq,
    },
    content,
  );
}

function addBelief(
  fixture: Fixture,
  input: {
    id: string;
    claimKey: string;
    normalizedContent: string;
    standing: "proposed" | "corroborated" | "accepted" | "contested" | "superseded" | "retracted";
    scopeId?: string;
    metadata?: Record<string, unknown>;
  },
): void {
  fixture.beliefSeq += 1;
  fixture.gateway.insertBelief({
    id: input.id,
    scopeId: input.scopeId ?? fixture.scopeId,
    kind: "fact",
    claimKey: input.claimKey,
    content: input.normalizedContent,
    contentHash: `hash:${input.id}`,
    normalizedContent: input.normalizedContent,
    normalizedClaim: input.claimKey.toLowerCase(),
    integrity: "verified_internal",
    standing: input.standing,
    authorPrincipalId: "human:wave28",
    ownerPrincipalId: "human:wave28",
    recordedAt: NOW,
    payloadHash: `payload:${input.id}`,
    signature: "sig",
    seq: fixture.beliefSeq,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  });
}

function addDerivation(
  fixture: Fixture,
  beliefId: string,
  evidenceId: string,
  scopeId: string = fixture.scopeId,
): void {
  fixture.gateway.insertDerivation({
    childId: beliefId,
    parentType: "evidence",
    parentId: evidenceId,
    edgeStrength: "strict",
    scopeId,
    createdAt: NOW,
  });
}

function addEntity(fixture: Fixture, id: string, name: string): void {
  fixture.gateway.upsertEntity({
    id,
    scopeId: fixture.scopeId,
    name,
    normalizedName: name.toLowerCase(),
    createdAt: NOW,
    createdBy: "human:wave28",
  });
}

function linkBeliefToEntity(fixture: Fixture, beliefId: string, entityId: string): void {
  fixture.gateway.insertEntityLink({
    id: `el_${beliefId}_${entityId}`,
    scopeId: fixture.scopeId,
    subjectType: "belief",
    subjectId: beliefId,
    entityId,
    relation: "about",
    createdAt: NOW,
  });
}

/** Ranked candidates with strictly decreasing scores. */
function ranked(ids: readonly string[]): Candidate[] {
  return ids.map((id, index) => ({
    id,
    type: "evidence",
    score: 1 - index * 0.01,
  }));
}

interface QueryStats {
  statements: number;
  beliefRowsRead: number;
}

/**
 * Count prepared statements and `beliefs` rows actually read.
 *
 * This is the observable form of "anchor-scoped": the number of belief rows the
 * function hydrates must not grow with the number of unrelated active beliefs in
 * the scope.
 */
function instrument(db: DatabaseHandle): { db: DatabaseHandle; stats: QueryStats } {
  const stats: QueryStats = { statements: 0, beliefRowsRead: 0 };
  const wrapped: DatabaseHandle = {
    driver: db.driver,
    path: db.path,
    exec: (sql: string) => db.exec(sql),
    transaction: <T>(fn: () => T) => db.transaction(fn),
    close: () => db.close(),
    prepare: (sql: string): Statement => {
      stats.statements += 1;
      const statement = db.prepare(sql);
      const countsBeliefs = /\bFROM\s+beliefs\b/i.test(sql);
      return {
        run: (...params: SqlValue[]) => statement.run(...params),
        get: <T = Record<string, unknown>>(...params: SqlValue[]) => statement.get<T>(...params),
        all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
          const rows = statement.all<T>(...params);
          if (countsBeliefs) stats.beliefRowsRead += rows.length;
          return rows;
        },
        finalize: () => statement.finalize(),
      };
    },
  };
  return { db: wrapped, stats };
}

/**
 * Unrelated active beliefs whose metadata carries contradiction references, so
 * the pre-Wave-28 implementation would parse every one of them on every call.
 */
function seedNoiseBeliefs(fixture: Fixture, count: number): void {
  for (let index = 0; index < count; index += 1) {
    addBelief(fixture, {
      id: `b_noise_${index}`,
      claimKey: `noise.claim.${index}`,
      normalizedContent: `noise claim ${index} reports value ${index}`,
      standing: "proposed",
      metadata: { contradictsBeliefIds: [`b_noise_target_${index}`] },
    });
  }
}

function seedSameClaimDispute(
  fixture: Fixture,
  options: { anchorStanding?: "contested" | "proposed" } = {},
): void {
  addEvidence(fixture, "ev_anchor");
  addEvidence(fixture, "ev_rival");
  addBelief(fixture, {
    id: "b_anchor",
    claimKey: "claim:token-price",
    normalizedContent: "the token price is 100",
    standing: options.anchorStanding ?? "contested",
  });
  addBelief(fixture, {
    id: "b_rival",
    claimKey: "claim:token-price",
    normalizedContent: "the token price is 200",
    standing: "proposed",
  });
  addDerivation(fixture, "b_anchor", "ev_anchor");
  addDerivation(fixture, "b_rival", "ev_rival");
}

describe("findContestedSiblingEvidence — anchor-scoped dispute discovery", () => {
  test("surfaces the visible opposing evidence of a same-claim-key contested sibling", () => {
    const fixture = setup();
    try {
      seedSameClaimDispute(fixture);
      const visible = new Set(["ev_anchor", "ev_rival"]);

      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("surfaces a claim-cluster sibling even when the anchor is not marked contested", () => {
    const fixture = setup();
    try {
      seedSameClaimDispute(fixture, { anchorStanding: "proposed" });
      const visible = new Set(["ev_anchor", "ev_rival"]);

      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("follows explicit contradictsBeliefIds links across claim keys (forward)", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_alpha",
        claimKey: "claim:alpha",
        normalizedContent: "alpha is the root cause",
        standing: "accepted",
        metadata: { contradictsBeliefIds: ["b_beta"] },
      });
      addBelief(fixture, {
        id: "b_beta",
        claimKey: "claim:beta",
        normalizedContent: "beta is the root cause",
        standing: "accepted",
      });
      addDerivation(fixture, "b_alpha", "ev_anchor");
      addDerivation(fixture, "b_beta", "ev_rival");

      const map = findContestedSiblingEvidence(
        fixture.db,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor", "ev_rival"]),
      );

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("follows explicit contradictsBeliefIds links across claim keys (reverse)", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      // The anchor belief carries no metadata of its own; only the rival
      // references it, so this exercises the metadata probe.
      addBelief(fixture, {
        id: "b_alpha",
        claimKey: "claim:alpha",
        normalizedContent: "alpha is the root cause",
        standing: "accepted",
      });
      addBelief(fixture, {
        id: "b_beta",
        claimKey: "claim:beta",
        normalizedContent: "beta is the root cause",
        standing: "accepted",
        metadata: { contradictsBeliefIds: ["b_alpha"] },
      });
      addDerivation(fixture, "b_alpha", "ev_anchor");
      addDerivation(fixture, "b_beta", "ev_rival");

      const map = findContestedSiblingEvidence(
        fixture.db,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor", "ev_rival"]),
      );

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("surfaces a contested family on the same subject entity when claim keys differ", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_acme_revenue",
        claimKey: "acme#revenue",
        normalizedContent: "acme revenue is 10 million",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_acme_headcount",
        claimKey: "acme#headcount",
        normalizedContent: "acme headcount is 40 people",
        standing: "contested",
      });
      addDerivation(fixture, "b_acme_revenue", "ev_anchor");
      addDerivation(fixture, "b_acme_headcount", "ev_rival");

      const map = findContestedSiblingEvidence(
        fixture.db,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor", "ev_rival"]),
      );

      // Different claim keys, same subject entity: one live dispute family.
      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("surfaces contested peers that share a belief-level entity link", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_widget_launch",
        claimKey: "widget.launch",
        normalizedContent: "the widget launches in spring",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_widget_recall",
        claimKey: "widget.recall",
        normalizedContent: "the widget is recalled in spring",
        standing: "contested",
      });
      addEntity(fixture, "ent_widget", "Widget");
      linkBeliefToEntity(fixture, "b_widget_launch", "ent_widget");
      linkBeliefToEntity(fixture, "b_widget_recall", "ent_widget");
      addDerivation(fixture, "b_widget_launch", "ev_anchor");
      addDerivation(fixture, "b_widget_recall", "ev_rival");

      const map = findContestedSiblingEvidence(
        fixture.db,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor", "ev_rival"]),
      );

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("does not leak an oversized subject-entity family", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_acme_attr_0",
        claimKey: "acme#revenue",
        normalizedContent: "acme revenue is 10 million",
        standing: "contested",
      });
      addDerivation(fixture, "b_acme_attr_0", "ev_anchor");
      for (let index = 1; index <= 5; index += 1) {
        addBelief(fixture, {
          id: `b_acme_attr_${index}`,
          claimKey: `acme#attribute_${index}`,
          normalizedContent: `acme attribute ${index} is contested`,
          standing: "contested",
        });
      }
      addDerivation(fixture, "b_acme_attr_1", "ev_rival");
      const visible = new Set(["ev_anchor", "ev_rival"]);

      // Six contested beliefs on one entity is a hub, not one two-sided dispute.
      const capped = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(capped.size).toBe(0);

      // Raising the cap treats the same family as one dispute again.
      const relaxed = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible, {
        maxClusterSize: 8,
      });
      expect(relaxed.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("applies the query-token relevance gate to claim clusters and families", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_acme_revenue",
        claimKey: "acme#revenue",
        normalizedContent: "acme revenue is 10 million",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_acme_headcount",
        claimKey: "acme#headcount",
        normalizedContent: "acme headcount is 40 people",
        standing: "contested",
      });
      addDerivation(fixture, "b_acme_revenue", "ev_anchor");
      addDerivation(fixture, "b_acme_headcount", "ev_rival");
      const visible = new Set(["ev_anchor", "ev_rival"]);

      const unrelated = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible, {
        queryTokens: ["quantum"],
      });
      expect(unrelated.size).toBe(0);

      const related = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible, {
        queryTokens: ["revenue"],
      });
      expect(related.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("caps a generic same-claim-key cluster by maxClusterSize", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_cluster_0",
        claimKey: "study.sample_size",
        normalizedContent: "sample size is 100",
        standing: "contested",
      });
      addDerivation(fixture, "b_cluster_0", "ev_anchor");
      for (let index = 1; index <= 4; index += 1) {
        addBelief(fixture, {
          id: `b_cluster_${index}`,
          claimKey: "study.sample_size",
          normalizedContent: `sample size variant ${index} reports ${index * 100}`,
          standing: "proposed",
        });
      }
      addDerivation(fixture, "b_cluster_1", "ev_rival");
      const visible = new Set(["ev_anchor", "ev_rival"]);

      const capped = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(capped.size).toBe(0);

      const relaxed = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible, {
        maxClusterSize: 6,
      });
      expect(relaxed.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("keeps cross-scope disputes and evidence out", () => {
    const fixture = setup();
    try {
      insertScope(fixture.gateway, OTHER_SCOPE_ID);
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_cross", { scopeId: OTHER_SCOPE_ID });
      addBelief(fixture, {
        id: "b_anchor_local",
        claimKey: "acme#revenue",
        normalizedContent: "acme revenue is 10 million",
        standing: "contested",
      });
      addDerivation(fixture, "b_anchor_local", "ev_anchor");
      addBelief(fixture, {
        id: "b_cross_scope",
        claimKey: "acme#headcount",
        normalizedContent: "acme headcount is 40 people",
        standing: "contested",
        scopeId: OTHER_SCOPE_ID,
      });
      addDerivation(fixture, "b_cross_scope", "ev_cross", OTHER_SCOPE_ID);

      // Deliberately stale: the caller still claims the cross-scope id is visible.
      const visible = new Set(["ev_anchor", "ev_cross"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toBeUndefined();
      expect([...map.values()].flat()).not.toContain("ev_cross");
    } finally {
      fixture.db.close();
    }
  });

  test("never surfaces a retracted sibling even if the visible set is stale", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      addBelief(fixture, {
        id: "b_anchor",
        claimKey: "claim:token-price",
        normalizedContent: "the token price is 100",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_rival",
        claimKey: "claim:token-price",
        normalizedContent: "the token price is 200",
        standing: "retracted",
      });
      addDerivation(fixture, "b_anchor", "ev_anchor");
      addDerivation(fixture, "b_rival", "ev_rival");

      const map = findContestedSiblingEvidence(
        fixture.db,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor", "ev_rival"]),
      );

      expect(map.size).toBe(0);
    } finally {
      fixture.db.close();
    }
  });
});

describe("findContestedSiblingEvidence — anchor-scoped cost", () => {
  test("reads only anchor-adjacent belief rows with 500+ unrelated active beliefs in scope", () => {
    const fixture = setup();
    try {
      seedSameClaimDispute(fixture);
      seedNoiseBeliefs(fixture, 520);
      const { db: instrumented, stats } = instrument(fixture.db);

      const map = findContestedSiblingEvidence(
        instrumented,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor", "ev_rival"]),
      );

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
      // Under the full-scope scan this would be >= 522 hydrated belief rows.
      expect(stats.beliefRowsRead).toBeGreaterThan(0);
      expect(stats.beliefRowsRead).toBeLessThan(25);
      expect(stats.statements).toBeLessThan(10);
    } finally {
      fixture.db.close();
    }
  });

  test("exits after the anchor lookup when no belief derives from the anchor evidence", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_orphan");
      seedNoiseBeliefs(fixture, 520);
      const { db: instrumented, stats } = instrument(fixture.db);

      const map = findContestedSiblingEvidence(
        instrumented,
        fixture.scopeId,
        ["ev_orphan"],
        new Set(["ev_orphan"]),
      );

      expect(map.size).toBe(0);
      // O(anchors): one derivations-join probe, then the fast exit.
      expect(stats.statements).toBe(1);
      expect(stats.beliefRowsRead).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("exits without scanning when the only derived belief is retracted", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addBelief(fixture, {
        id: "b_retracted",
        claimKey: "claim:token-price",
        normalizedContent: "the token price is 100",
        standing: "retracted",
      });
      addDerivation(fixture, "b_retracted", "ev_anchor");
      seedNoiseBeliefs(fixture, 520);
      const { db: instrumented, stats } = instrument(fixture.db);

      const map = findContestedSiblingEvidence(
        instrumented,
        fixture.scopeId,
        ["ev_anchor"],
        new Set(["ev_anchor"]),
      );

      expect(map.size).toBe(0);
      expect(stats.statements).toBe(1);
    } finally {
      fixture.db.close();
    }
  });
});

describe("protectContestedSiblings — anchor-scoped map integration", () => {
  test("promotes the anchor-scoped sibling into the top window next to its anchor", () => {
    const fixture = setup();
    try {
      seedSameClaimDispute(fixture);
      const fillerIds: string[] = [];
      for (let index = 0; index < 8; index += 1) {
        const id = `ev_fill_${index}`;
        fillerIds.push(id);
        addEvidence(fixture, id);
      }
      const visible = new Set(["ev_anchor", "ev_rival", ...fillerIds]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);

      const orderedIds = ["ev_anchor", ...fillerIds, "ev_rival"];
      const protectedList = protectContestedSiblings(ranked(orderedIds), map);
      const protectedIds = protectedList.map((candidate) => candidate.id);

      expect(protectedIds[0]).toBe("ev_anchor");
      const rivalIndex = protectedIds.indexOf("ev_rival");
      expect(rivalIndex).toBeGreaterThan(0);
      expect(rivalIndex).toBeLessThan(5);
      expect(protectedIds).toHaveLength(orderedIds.length);
      expect(new Set(protectedIds).size).toBe(protectedIds.length);
    } finally {
      fixture.db.close();
    }
  });
});
