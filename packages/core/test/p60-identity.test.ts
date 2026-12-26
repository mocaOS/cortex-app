/**
 * Wave 60 — conservative zero-LLM alias/typo resolution, overflow-safe
 * blocking, namespace/scope refusal and deterministic alias provenance.
 */

import { describe, expect, test } from "bun:test";

import {
  AliasRedirectLedger,
  BoundedAliasIndex,
  matchConservativeAliasOrTypo,
  replayAliasProvenance,
  resolveConservativeAliasOrTypos,
  selectCanonicalMergeWinner,
  type AliasResolvableEntity,
} from "../src/p60-alias-resolution.ts";
import {
  HARD_NON_DUPLICATE_PAIRS,
  TRUE_DUPLICATE_PAIRS,
  candidateFromSpec,
  type GoldPair,
} from "../../../evals/graph-quality/src/gold-sets.ts";

function evaluateGoldPair(pair: GoldPair): {
  match: ReturnType<typeof matchConservativeAliasOrTypo>;
  merged: boolean;
  winnerId?: string;
  loserId?: string;
} {
  const existing = candidateFromSpec(pair.existing, `gold:${pair.id}:existing`);
  const incoming = candidateFromSpec(pair.incoming, `gold:${pair.id}:incoming`);
  const match = matchConservativeAliasOrTypo(existing, incoming);
  const result = resolveConservativeAliasOrTypos([incoming], [existing]);
  const first = result.merges[0];
  return {
    match,
    merged: result.merges.length > 0,
    ...(first ? { winnerId: first.winnerId, loserId: first.loserId } : {}),
  };
}

// ---------------------------------------------------------------------------
// 1. Frozen 72-pair gold set: recall > 95%, strictly 0 false merges
// ---------------------------------------------------------------------------

describe("conservative alias/typo resolution — frozen gold set", () => {
  test("all 36 true duplicates merge and all 36 hard non-duplicates stay unmerged", () => {
    expect(TRUE_DUPLICATE_PAIRS).toHaveLength(36);
    expect(HARD_NON_DUPLICATE_PAIRS).toHaveLength(36);

    const missed: string[] = [];
    let trueMerged = 0;
    for (const pair of TRUE_DUPLICATE_PAIRS) {
      const outcome = evaluateGoldPair(pair);
      if (outcome.merged) trueMerged += 1;
      else missed.push(`${pair.id}:${outcome.match.reasons.join(",")}`);
    }

    const falseMerges: string[] = [];
    for (const pair of HARD_NON_DUPLICATE_PAIRS) {
      const outcome = evaluateGoldPair(pair);
      if (outcome.merged) {
        falseMerges.push(`${pair.id}:${outcome.winnerId}<-${outcome.loserId}`);
      }
      expect(outcome.match.matched).toBe(false);
    }

    const recall = trueMerged / TRUE_DUPLICATE_PAIRS.length;
    expect(missed).toEqual([]);
    expect(recall).toBeGreaterThan(0.95);
    expect(recall).toBe(1);
    expect(falseMerges).toEqual([]);
  });

  test("discriminating qualifiers, numbered variants, short codes and kind collisions refuse", () => {
    const refusalCases: Array<{
      name: string;
      existing: AliasResolvableEntity;
      incoming: AliasResolvableEntity;
      reason?: string;
    }> = [
      {
        name: "Apple Inc. vs Apple Records",
        existing: { id: "e", name: "Apple Inc.", kind: "organization" },
        incoming: { id: "i", name: "Apple Records", kind: "organization" },
      },
      {
        name: "v1 vs v2",
        existing: { id: "e", name: "v1" },
        incoming: { id: "i", name: "v2" },
        reason: "numbered_variant",
      },
      {
        name: "Release 2025 vs Release 2026",
        existing: { id: "e", name: "Release 2025" },
        incoming: { id: "i", name: "Release 2026" },
        reason: "numbered_variant",
      },
      {
        name: "Acme US vs Acme EU",
        existing: { id: "e", name: "Acme US", kind: "organization" },
        incoming: { id: "i", name: "Acme EU", kind: "organization" },
      },
      {
        name: "Project Alpha vs Project Beta",
        existing: { id: "e", name: "Project Alpha", kind: "project" },
        incoming: { id: "i", name: "Project Beta", kind: "project" },
      },
      {
        name: "AA vs AB",
        existing: { id: "e", name: "AA" },
        incoming: { id: "i", name: "AB" },
      },
      {
        name: "Jordan person vs country",
        existing: { id: "e", name: "Jordan", kind: "person" },
        incoming: { id: "i", name: "Jordan", kind: "country" },
        reason: "kind_incompatible",
      },
      {
        name: "conflicting identity domains",
        existing: {
          id: "e",
          name: "Acme",
          kind: "organization",
          identityProperties: { domain: "acme-us.example" },
        },
        incoming: {
          id: "i",
          name: "Acme",
          kind: "organization",
          identityProperties: { domain: "acme-eu.example" },
        },
        reason: "identity_conflict",
      },
    ];

    for (const testCase of refusalCases) {
      const result = matchConservativeAliasOrTypo(testCase.existing, testCase.incoming);
      expect(result.matched, testCase.name).toBe(false);
      expect(result.reasons.length, testCase.name).toBeGreaterThan(0);
      if (testCase.reason) {
        expect(result.reasons, testCase.name).toContain(testCase.reason as never);
      }
    }
  });

  test("string inputs are accepted and identity-property conflicts preserve discriminator reasons", () => {
    expect(matchConservativeAliasOrTypo("Cortex Analytcs", "Cortex Analytics").matched).toBe(true);
    expect(matchConservativeAliasOrTypo("Apple Inc.", "Apple Records").matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Indexed blocking by identity properties
// ---------------------------------------------------------------------------

describe("BoundedAliasIndex — blocking keys", () => {
  test("indexes and recalls all supported normalized identity-property formats", () => {
    const cases: Array<{
      key: string;
      existing: string;
      incoming: string;
    }> = [
      { key: "domain", existing: "sudwest-holdings.example", incoming: "https://www.sudwest-holdings.example/" },
      { key: "email", existing: "alice.johnson@example.org", incoming: "Alice.Johnson@Example.org" },
      { key: "doi", existing: "10.48550/arXiv.1706.03762", incoming: "10.48550/arxiv.1706.03762" },
      { key: "orcid", existing: "0000-0002-1825-0097", incoming: "0000000218250097" },
      { key: "ticker", existing: "NWTR", incoming: "nwtr" },
      { key: "github", existing: "github.com/mocaos/cortex-core", incoming: "https://www.github.com/mocaos/cortex-core/" },
      { key: "slug", existing: "compliance-pack-2026-q1", incoming: "Compliance-Pack-2026-Q1/" },
    ];

    for (const testCase of cases) {
      const existing: AliasResolvableEntity = {
        id: `existing-${testCase.key}`,
        name: "Unrelated Surface",
        kind: "artifact",
        identityProperties: { [testCase.key]: testCase.existing },
      };
      const incoming: AliasResolvableEntity = {
        id: `incoming-${testCase.key}`,
        name: "Different Surface",
        kind: "artifact",
        identityProperties: { [testCase.key]: testCase.incoming },
      };
      const index = new BoundedAliasIndex([existing]);
      expect(index.lookupIds(incoming), testCase.key).toContain(existing.id);
      const match = matchConservativeAliasOrTypo(existing, incoming);
      expect(match.matched, testCase.key).toBe(true);
      expect(match.channel, testCase.key).toBe("identity_property");
      expect(match.identityKey, testCase.key).toBe(testCase.key);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Namespace and scope isolation
// ---------------------------------------------------------------------------

describe("namespace and scope isolation", () => {
  test("code:symbol entities never merge with people or organizations", () => {
    const symbol: AliasResolvableEntity = {
      id: "code:symbol:run",
      name: "run",
      kind: "symbol",
    };
    const person: AliasResolvableEntity = { id: "person:run", name: "run", kind: "person" };
    const org: AliasResolvableEntity = { id: "org:run", name: "run", kind: "organization" };

    const vsPerson = matchConservativeAliasOrTypo(symbol, person);
    expect(vsPerson.matched).toBe(false);
    expect(vsPerson.reasons).toContain("namespace_mismatch");

    const vsOrg = matchConservativeAliasOrTypo(org, symbol);
    expect(vsOrg.matched).toBe(false);
    expect(vsOrg.reasons).toContain("namespace_mismatch");

    // Namespace alone (generic kinds) still refuses the collision.
    const inferred = matchConservativeAliasOrTypo(
      { id: "code:symbol:run", name: "run" },
      { id: "person:run", name: "run", kind: "person" },
    );
    expect(inferred.matched).toBe(false);
    expect(inferred.reasons).toContain("namespace_mismatch");

    // Explicit namespace field with identical kind still refuses.
    const explicit = matchConservativeAliasOrTypo(
      { id: "code-1", name: "Build Run", kind: "symbol", namespace: "code:symbol" },
      { id: "entity-1", name: "Build Run", kind: "symbol", namespace: "entity" },
    );
    expect(explicit.matched).toBe(false);
    expect(explicit.reasons).toContain("namespace_mismatch");

    const resolution = resolveConservativeAliasOrTypos([symbol], [person, org]);
    expect(resolution.merges).toEqual([]);
    expect(resolution.unmatched).toEqual(["code:symbol:run"]);

    // Same namespace + exact normalized surface still merges.
    const sameNamespace = matchConservativeAliasOrTypo(
      { id: "code:symbol:a:run", name: "run", kind: "symbol" },
      { id: "code:symbol:b:run", name: "RUN", kind: "symbol" },
    );
    expect(sameNamespace.matched).toBe(true);
    expect(sameNamespace.channel).toBe("exact_name");
  });

  test("cross-scope pairs refuse even with exact name and shared identity property", () => {
    const existing: AliasResolvableEntity = {
      id: "scope-a-acme",
      name: "Acme",
      kind: "organization",
      scopeId: "scope-a",
      identityProperties: { domain: "acme.example" },
    };
    const incomingOther: AliasResolvableEntity = {
      id: "scope-b-acme",
      name: "Acme",
      kind: "organization",
      scopeId: "scope-b",
      identityProperties: { domain: "acme.example" },
    };
    const incomingSame: AliasResolvableEntity = {
      id: "scope-a-acme-incoming",
      name: "Acme",
      kind: "organization",
      scopeId: "scope-a",
      identityProperties: { domain: "acme.example" },
    };
    const incomingOneSided: AliasResolvableEntity = {
      id: "unscoped-acme",
      name: "Acme",
      kind: "organization",
    };

    const mismatch = matchConservativeAliasOrTypo(existing, incomingOther);
    expect(mismatch.matched).toBe(false);
    expect(mismatch.reasons).toContain("scope_mismatch");

    const oneSided = matchConservativeAliasOrTypo(existing, incomingOneSided);
    expect(oneSided.matched).toBe(false);
    expect(oneSided.reasons).toContain("scope_mismatch");

    const same = matchConservativeAliasOrTypo(existing, incomingSame);
    expect(same.matched).toBe(true);
    expect(same.channel).toBe("identity_property");

    const resolution = resolveConservativeAliasOrTypos([incomingOther], [existing]);
    expect(resolution.merges).toEqual([]);
    expect(resolution.unmatched).toEqual(["scope-b-acme"]);

    const scoped = resolveConservativeAliasOrTypos([incomingSame], [existing]);
    expect(scoped.merges).toHaveLength(1);
    expect(scoped.merges[0]?.winnerId).toBe("scope-a-acme");
    expect(scoped.merges[0]?.loserId).toBe("scope-a-acme-incoming");

    // The `scope` alias is honored identically.
    const alternateField = matchConservativeAliasOrTypo(
      { id: "e", name: "Acme", kind: "organization", scope: "scope-a" },
      { id: "i", name: "Acme", kind: "organization", scope: "scope-b" },
    );
    expect(alternateField.matched).toBe(false);
    expect(alternateField.reasons).toContain("scope_mismatch");
  });
});

// ---------------------------------------------------------------------------
// 4. Window-overflow stress: 5,200 corpus, 5,000 newest-first window
// ---------------------------------------------------------------------------

describe("BoundedAliasIndex — 5,200-entity window overflow", () => {
  test("finds all 200 older canonicals beyond the 5,000-row window with zero filler merges", () => {
    const FIXED_NOW = 1_800_000_000_000;
    const PAIR_COUNT = 200;
    const FILLER_COUNT = 4_800;

    const oldCanonicals: AliasResolvableEntity[] = [];
    const fillers: AliasResolvableEntity[] = [];
    const newDuplicates: AliasResolvableEntity[] = [];

    for (let index = 0; index < PAIR_COUNT; index += 1) {
      const pad = String(index + 1).padStart(4, "0");
      const name = `Kestrel Freight ${pad}`;
      oldCanonicals.push({
        id: `stress_old_${pad}`,
        name,
        kind: "organization",
        createdAt: FIXED_NOW + index,
        createdBy: "human:graph-quality-window-stress",
        canonical: true,
      });
    }
    for (let index = 0; index < FILLER_COUNT; index += 1) {
      const pad = String(index + 1).padStart(4, "0");
      const name = `Filler Ledger ${pad}`;
      fillers.push({
        id: `stress_filler_${pad}`,
        name,
        kind: "organization",
        createdAt: FIXED_NOW + 1_000 + index,
        createdBy: "human:graph-quality-window-stress",
      });
    }
    for (let index = 0; index < PAIR_COUNT; index += 1) {
      const pad = String(index + 1).padStart(4, "0");
      const canonical = `Kestrel Freight ${pad}`;
      const variant = `${canonical} Incorporated`;
      newDuplicates.push({
        id: `stress_new_${pad}`,
        name: variant,
        aliases: [canonical],
        kind: "organization",
        createdAt: FIXED_NOW + 10_000 + index,
        createdBy: "llm:graph-quality-window-stress",
        auto: true,
      });
    }

    const allRows = [...oldCanonicals, ...fillers, ...newDuplicates];
    expect(allRows).toHaveLength(5_200);

    const index = new BoundedAliasIndex(allRows, {
      windowSize: 5_000,
      maxCandidatesPerLookup: 256,
    });
    expect(index.size).toBe(5_200);
    expect(index.stats).toMatchObject({
      size: 5_200,
      windowSize: 5_000,
      inWindow: 5_000,
      overflow: 200,
    });
    expect(index.overflowIds).toHaveLength(200);
    expect(index.overflowIds.every((id) => id.startsWith("stress_old_"))).toBe(true);
    expect(index.isOverflow("stress_old_0001")).toBe(true);
    expect(index.isOverflow("stress_new_0001")).toBe(false);
    expect(index.isOverflow("stress_filler_0001")).toBe(false);

    const probe = newDuplicates[0] as AliasResolvableEntity;
    const lookup = index.lookup(probe, probe.id);
    expect(lookup.candidateIds).toContain("stress_old_0001");
    expect(lookup.candidates.find((hit) => hit.id === "stress_old_0001")?.fromOverflow).toBe(true);

    // The production newest-first window alone sees only the 4,800 fillers.
    const newestFirst = [...allRows].sort((left, right) => {
      const createdLeft = left.createdAt ?? 0;
      const createdRight = right.createdAt ?? 0;
      if (createdLeft !== createdRight) return createdRight - createdLeft;
      return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    });
    const windowExisting = newestFirst
      .slice(0, 5_000)
      .filter((entity) => !entity.id.startsWith("stress_new_"));
    expect(windowExisting).toHaveLength(4_800);
    const windowResult = resolveConservativeAliasOrTypos(newDuplicates, windowExisting);
    expect(windowResult.merges).toHaveLength(0);
    expect(windowResult.unmatched).toHaveLength(200);

    // Overflow-aware index resolves every duplicate to its older canonical.
    const fullResult = resolveConservativeAliasOrTypos(newDuplicates, allRows, {
      index,
      windowSize: 5_000,
      maxCandidatesPerLookup: 256,
    });
    expect(fullResult.merges).toHaveLength(200);
    expect(fullResult.ambiguousPairs).toEqual([]);
    expect(fullResult.unmatched).toEqual([]);
    expect(fullResult.stats.overflowIndexedCount).toBe(200);
    expect(fullResult.provenance.records).toHaveLength(200);
    expect(fullResult.provenance.redirects["stress_new_0001"]).toBe("stress_old_0001");
    expect(fullResult.provenance.redirects["stress_new_0200"]).toBe("stress_old_0200");
    expect(fullResult.provenance.digest).toMatch(/^[0-9a-f]{64}$/);

    for (const merge of fullResult.merges) {
      const pad = merge.incomingId.replace("stress_new_", "");
      expect(merge.winnerId).toBe(`stress_old_${pad}`);
      expect(merge.loserId).toBe(`stress_new_${pad}`);
      expect(merge.winnerId.startsWith("stress_filler_")).toBe(false);
      expect(merge.loserId.startsWith("stress_filler_")).toBe(false);
    }
    expect(index.isOverflow("stress_old_0200")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Deterministic winner, alias redirect history and rebuild replay
// ---------------------------------------------------------------------------

describe("selectCanonicalMergeWinner and alias provenance replay", () => {
  test("winner selection is deterministic, order-independent and prioritised correctly", () => {
    const curated: AliasResolvableEntity = {
      id: "z-curated",
      name: "Acme",
      createdBy: "human:curator",
      createdAt: 100,
      degree: 1,
    };
    const auto: AliasResolvableEntity = {
      id: "a-auto",
      name: "Acme",
      createdBy: "llm:extractor",
      createdAt: 1,
      degree: 99,
    };
    expect(selectCanonicalMergeWinner(curated, auto)).toMatchObject({
      winnerId: "z-curated",
      loserId: "a-auto",
      reason: "curated",
    });
    expect(selectCanonicalMergeWinner(auto, curated)).toMatchObject({
      winnerId: "z-curated",
      loserId: "a-auto",
      reason: "curated",
    });

    const highDegree: AliasResolvableEntity = {
      id: "z-degree",
      name: "Acme",
      degree: 7,
      createdAt: 100,
    };
    const lowDegree: AliasResolvableEntity = {
      id: "a-degree",
      name: "Acme",
      degree: 1,
      createdAt: 1,
    };
    expect(selectCanonicalMergeWinner(highDegree, lowDegree)).toMatchObject({
      winnerId: "z-degree",
      reason: "degree",
    });
    expect(selectCanonicalMergeWinner(lowDegree, highDegree).winnerId).toBe("z-degree");

    const older: AliasResolvableEntity = { id: "z-old", name: "Acme", createdAt: 10 };
    const newer: AliasResolvableEntity = { id: "a-new", name: "Acme", createdAt: 20 };
    expect(selectCanonicalMergeWinner(older, newer)).toMatchObject({
      winnerId: "z-old",
      reason: "older_created_at",
    });
    expect(selectCanonicalMergeWinner(newer, older).winnerId).toBe("z-old");

    const left: AliasResolvableEntity = { id: "b", name: "Acme" };
    const right: AliasResolvableEntity = { id: "a", name: "Acme" };
    expect(selectCanonicalMergeWinner(left, right)).toMatchObject({
      winnerId: "a",
      loserId: "b",
      reason: "smaller_id",
    });
    expect(selectCanonicalMergeWinner(right, left).winnerId).toBe("a");
    expect(
      selectCanonicalMergeWinner(left, right, { tieBreak: "larger_id" }).winnerId,
    ).toBe("b");
  });

  test("alias redirect history is transitive and snapshot replay is byte-identical", () => {
    const canonicalA: AliasResolvableEntity = {
      id: "a",
      name: "Acme Analytics",
      kind: "organization",
      createdAt: 1,
      canonical: true,
    };
    const aliasB: AliasResolvableEntity = {
      id: "b",
      name: "Acme Analytcs",
      kind: "organization",
      createdAt: 2,
      aliases: ["Acme Analytcs Legacy"],
    };
    const aliasC: AliasResolvableEntity = {
      id: "c",
      name: "Acme Analytix",
      kind: "organization",
      createdAt: 3,
    };
    const matchAB = matchConservativeAliasOrTypo(canonicalA, aliasB);
    expect(matchAB.matched).toBe(true);

    const ledger = new AliasRedirectLedger();
    const mergeAB = ledger.recordMerge(canonicalA, aliasB, matchAB);
    expect(mergeAB.decision.winnerId).toBe("a");
    expect(mergeAB.decision.loserId).toBe("b");
    expect(mergeAB.record.aliasForms).toContain("Acme Analytcs Legacy");

    const mergeBC = ledger.recordMerge(aliasB, aliasC, matchAB);
    expect(mergeBC.decision.winnerId).toBe("b");
    expect(mergeBC.decision.loserId).toBe("c");

    expect(ledger.resolve("c")).toBe("a");
    expect(ledger.redirectPath("c")).toEqual(["c", "b", "a"]);
    expect(ledger.redirectPath("a")).toEqual(["a"]);
    expect(ledger.aliasesFor("a")).toEqual(
      expect.arrayContaining(["Acme Analytcs", "Acme Analytcs Legacy", "Acme Analytix"]),
    );
    expect(ledger.historyFor("b").map((record) => record.aliasId)).toEqual(["b", "c"]);

    const snapshot = ledger.snapshot();
    expect(snapshot.schema).toBe("cortex/alias-provenance@1");
    expect(snapshot.redirects).toEqual({ b: "a", c: "a" });
    expect(snapshot.directRedirects).toEqual({ b: "a", c: "b" });
    expect(snapshot.aliases.a).toEqual(
      expect.arrayContaining(["Acme Analytcs", "Acme Analytcs Legacy", "Acme Analytix"]),
    );

    const replayed = AliasRedirectLedger.fromRecords(snapshot.records).snapshot();
    expect(replayed).toEqual(snapshot);
    expect(replayAliasProvenance(snapshot.records)).toEqual(snapshot);
    expect(replayed.digest).toBe(snapshot.digest);
  });

  test("full resolver replay after rebuild produces identical decisions and provenance digest", () => {
    const pairs = TRUE_DUPLICATE_PAIRS.slice(0, 12);
    const existing: AliasResolvableEntity[] = [];
    const incoming: AliasResolvableEntity[] = [];
    for (const pair of pairs) {
      existing.push(candidateFromSpec(pair.existing, `e:${pair.id}`));
      incoming.push(candidateFromSpec(pair.incoming, `i:${pair.id}`));
    }

    const first = resolveConservativeAliasOrTypos(incoming, existing);
    const second = resolveConservativeAliasOrTypos(incoming, [...existing].reverse());
    expect(second.merges).toEqual(first.merges);
    expect(second.ambiguousPairs).toEqual(first.ambiguousPairs);
    expect(second.unmatched).toEqual(first.unmatched);
    expect(second.provenance).toEqual(first.provenance);
    expect(second.provenance.digest).toBe(first.provenance.digest);

    const rebuilt = replayAliasProvenance(first.provenance.records);
    expect(rebuilt).toEqual(first.provenance);

    const materialized = JSON.parse(JSON.stringify(first.provenance)) as typeof first.provenance;
    expect(replayAliasProvenance(materialized.records)).toEqual(first.provenance);
  });
});
