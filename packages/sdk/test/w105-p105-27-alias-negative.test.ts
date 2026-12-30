/**
 * Wave 105 lane 3 negative controls — alias identity binding.
 *
 * (1) An ambiguous entity name mapping to two distinct active projects in the
 *     queried scope must ask one clarification (`clarify`), never silently
 *     choose a branch.
 * (2) An alias bridge whose supporting evidence was forgotten/retracted must
 *     fail closed after the store is reopened.
 * (3) A same-name entity in another scope must never expand into the queried
 *     scope or supply a claim/source to its answer.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  matchConservativeAliasOrTypo,
  normalizeValueText,
  resolveConservativeAliasOrTypos,
  type AliasResolvableEntity,
  type PrincipalKeypair,
  type RecallItem,
  type RecallResponse,
} from "@mocaos/cortex-core";

import { validateCortexAnswer } from "../src/answer-contract.ts";
import { runAnswerSession } from "../src/answer-session.ts";

const NOW = 1_780_000_000_000;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      fn();
    } catch {
      /* best-effort cleanup */
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openEngine(dbPath: string): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  cleanup.push(() => {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  });
  return engine;
}

function registerHuman(engine: CortexEngine, label: string): PrincipalKeypair {
  const human = generateKeypair(`human:p105-27-${label}`, "human");
  engine.registerPrincipal(human);
  return human;
}

function makeScope(engine: CortexEngine, human: PrincipalKeypair, id: string): string {
  return engine.createScope({ id, name: id, kind: "team" }, human).id;
}

async function seedProject(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  id: string,
  name: string,
  content: string,
  aliases: string[] = [],
): Promise<string> {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceClass: "human_document",
      integrity: "trusted_human",
    },
    human,
  );
  engine.writeGateway.upsertEntity({
    id,
    scopeId,
    name,
    normalizedName: normalizeValueText(name),
    kind: "project",
    createdAt: engine.now(),
    createdBy: human.principalId,
  });
  if (aliases.length > 0) {
    engine.writeGateway.run(
      "UPDATE entities SET aliases_json = ? WHERE id = ?",
      [JSON.stringify(aliases), id],
    );
    for (const alias of aliases) {
      engine.writeGateway.run(
        `INSERT OR REPLACE INTO entity_aliases
           (scope_id, normalized_alias, entity_id, alias_display)
         VALUES (?, ?, ?, ?)`,
        [scopeId, normalizeValueText(alias), id, alias],
      );
    }
  }
  return evidence.id;
}

function recallItem(
  id: string,
  scopeId: string,
  content: string,
  hash: string,
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId,
    score: 1,
    content,
    instruction: false,
    contentHash: hash,
    integrity: "verified_internal",
    recordedAt: NOW,
    validAt: NOW,
    sourceUri: `note://w105-p105-27/${id}`,
    locator: {
      kind: "document",
      revision: `rev-${id}`,
      contentHash: hash,
      sourceUri: `note://w105-p105-27/${id}`,
    },
  };
}

function recallResponse(
  scopeId: string,
  query: string,
  items: RecallItem[],
  scopesQueried?: string[],
): RecallResponse {
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    ...(scopesQueried !== undefined ? { scopesQueried } : {}),
    stats: {
      scopeId,
      query,
      k: 5,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Ambiguous entity name maps to two distinct active projects → clarify.
// ---------------------------------------------------------------------------

describe("p105-27 counterexample 1: ambiguous project name asks one clarification", () => {
  test("two active projects named Atlas in one scope require one clarify, matched single-project scope answers", async () => {
    const dir = tempDir("cortex-p105-27-ambiguous-");
    const dbPath = join(dir, "cortex.db");
    const engine = openEngine(dbPath);
    const human = registerHuman(engine, "ambiguous");
    const scopeId = makeScope(engine, human, "scope:p105-27:ambiguous");

    const projectA = "ent:atlas-alpha";
    const projectB = "ent:atlas-beta";
    await seedProject(
      engine,
      human,
      scopeId,
      projectA,
      "Atlas Alpha",
      "Atlas Alpha maintenance is Monday at 09:00 in the Alpha project.",
      ["Atlas"],
    );
    await seedProject(
      engine,
      human,
      scopeId,
      projectB,
      "Atlas Beta",
      "Atlas Beta maintenance is Tuesday at 10:00 in the Beta project.",
      ["Atlas"],
    );

    // Pure alias resolution must never silently pick one candidate when the
    // nickname maps to two distinct active projects in the same scope.
    const candidates: AliasResolvableEntity[] = [
      {
        id: projectA,
        name: "Atlas Alpha",
        kind: "project",
        scopeId,
        aliases: ["Atlas"],
      },
      {
        id: projectB,
        name: "Atlas Beta",
        kind: "project",
        scopeId,
        aliases: ["Atlas"],
      },
    ];
    const incoming: AliasResolvableEntity = {
      id: "query:atlas",
      name: "Atlas",
      kind: "project",
      scopeId,
    };
    for (const existing of candidates) {
      const pair = matchConservativeAliasOrTypo(existing, incoming);
      expect(pair.matched).toBe(true);
      expect(pair.channel).toBe("alias");
    }
    const resolution = resolveConservativeAliasOrTypos([incoming], candidates);
    expect(resolution.merges).toEqual([]);
    expect(resolution.ambiguousPairs).toHaveLength(1);
    expect(resolution.ambiguousPairs[0]?.reasons).toContain("multiple_alias_winners");
    expect(resolution.ambiguousPairs[0]?.candidateIds).toEqual([
      projectA,
      projectB,
    ]);

    // The session must surface engine ambiguity as one `clarify` question.
    const answer = await runAnswerSession({
      query: "When is Atlas maintenance?",
      recall: async (query) => engine.recall({ scopeId, query, k: 5 }),
      now: () => NOW,
    });
    expect(answer.outcome).toBe("clarify");
    expect(answer.stop).not.toBe("covered");
    expect((answer.clarification ?? "").trim().length).toBeGreaterThan(0);
    expect(answer.clarification ?? "").toContain("?");
    expect(answer.claims).toEqual([]);
    expect(answer.sources).toEqual([]);
    expect(answer.outcome).not.toBe("supported");
    expect(JSON.stringify(answer)).not.toMatch(/Monday at 09:00|Tuesday at 10:00/);
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });

    // Matched recovery control: one active project under the same name answers
    // with a cited claim instead of clarifying or abstaining.
    const uniqueScope = makeScope(engine, human, "scope:p105-27:unique");
    await seedProject(
      engine,
      human,
      uniqueScope,
      "ent:atlas-gamma",
      "Atlas Gamma",
      "Atlas Gamma maintenance is Monday at 09:00 in the Gamma project.",
      ["Atlas"],
    );
    const unique = await runAnswerSession({
      query: "When is Atlas maintenance?",
      recall: async (query) => engine.recall({ scopeId: uniqueScope, query, k: 5 }),
      now: () => NOW,
    });
    expect(unique.outcome).toBe("supported");
    expect(unique.stop).toBe("covered");
    expect(unique.clarification).toBeUndefined();
    expect(unique.claims.length).toBeGreaterThan(0);
    expect(unique.sources.length).toBeGreaterThan(0);
    expect(unique.sources.every((source) => source.scopeId === uniqueScope)).toBe(true);
    expect(validateCortexAnswer(unique)).toEqual({ ok: true, errors: [] });
  });
});

// ---------------------------------------------------------------------------
// 2. Forgotten/retracted bridge evidence fails closed after reopen.
// ---------------------------------------------------------------------------

describe("p105-27 counterexample 2: removed alias bridge fails closed after reopen", () => {
  test("alias bridge backed only by forgotten evidence stops resolving after close/reopen; live bridge control still resolves", async () => {
    const dir = tempDir("cortex-p105-27-bridge-");
    const dbPath = join(dir, "cortex.db");
    const firstEngine = openEngine(dbPath);
    const human = registerHuman(firstEngine, "bridge");
    const scopeId = makeScope(firstEngine, human, "scope:p105-27:bridge");
    const bridgeEvidence = await firstEngine.recordEvidence(
      {
        scopeId,
        content:
          "Northwind Lab, also known as NL, operates the Kestrel maintenance program.",
        sourceClass: "human_document",
        integrity: "trusted_human",
      },
      human,
    );
    const targetEvidence = await firstEngine.recordEvidence(
      {
        scopeId,
        content: "NL maintenance window is Monday 03:00 to 04:00.",
        sourceClass: "human_document",
        integrity: "trusted_human",
      },
      human,
    );
    firstEngine.writeGateway.upsertEntity({
      id: "ent:northwind",
      scopeId,
      name: "Northwind Lab",
      normalizedName: normalizeValueText("Northwind Lab"),
      kind: "organization",
      createdAt: firstEngine.now(),
      createdBy: human.principalId,
    });
    firstEngine.writeGateway.upsertEntity({
      id: "ent:kestrel",
      scopeId,
      name: "Kestrel Program",
      normalizedName: normalizeValueText("Kestrel Program"),
      kind: "project",
      createdAt: firstEngine.now(),
      createdBy: human.principalId,
    });
    firstEngine.writeGateway.run(
      "UPDATE entities SET source_evidence_ids_json = ?, aliases_json = ? WHERE id = ?",
      [JSON.stringify([bridgeEvidence.id]), JSON.stringify(["NL"]), "ent:northwind"],
    );
    firstEngine.writeGateway.run(
      `INSERT OR REPLACE INTO entity_aliases
         (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)`,
      [scopeId, normalizeValueText("NL"), "ent:northwind", "NL"],
    );
    firstEngine.writeGateway.insertRelation({
      id: "rel:northwind-kestrel",
      scopeId,
      fromEntityId: "ent:northwind",
      toEntityId: "ent:kestrel",
      predicate: "OPERATES",
      weight: 1,
      createdAt: firstEngine.now(),
    });
    firstEngine.writeGateway.run(
      "UPDATE relations SET source_evidence_ids_json = ? WHERE scope_id = ? AND id = ?",
      [JSON.stringify([bridgeEvidence.id]), scopeId, "rel:northwind-kestrel"],
    );
    firstEngine.close();

    // Control: while the supporting bridge evidence is still active, reopening
    // the store keeps the scoped alias bridge resolvable.
    const live = openEngine(dbPath);
    live.registerPrincipal(human);
    const liveLookup = live.lookupEntity(scopeId, "NL");
    expect(liveLookup.matches.map((match) => match.id)).toContain("ent:northwind");

    // Forget the sole supporting bridge evidence, then reopen a fresh process.
    await live.forget(
      {
        evidenceId: bridgeEvidence.id,
        reason: "p105-27 supporting bridge evidence retracted",
      },
      human,
    );
    live.close();

    const reopened = openEngine(dbPath);
    reopened.registerPrincipal(human);
    const staleLookup = reopened.lookupEntity(scopeId, "NL");
    expect(staleLookup.matches.map((match) => match.id)).not.toContain("ent:northwind");
    const stalePaths = reopened.findEvidencePaths(scopeId, {
      from: "NL",
      to: "Kestrel Program",
      maxHops: 2,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });
    expect(stalePaths.resolvedFrom).not.toContain("ent:northwind");

    const staleAnswer = await runAnswerSession({
      query: "When is Northwind Lab maintenance?",
      recall: async (query) => reopened.recall({ scopeId, query, k: 5 }),
      now: () => NOW,
    });
    expect(staleAnswer.sources.some((source) => source.evidenceId === targetEvidence.id)).toBe(false);
    expect(staleAnswer.claims.some((claim) => /03:00|NL maintenance/i.test(claim.text))).toBe(false);

    // Matched recovery control: a fresh scope with live supporting bridge
    // evidence resolves the alias after reopen and cites the second hop.
    const liveScope = makeScope(reopened, human, "scope:p105-27:bridge-live");
    await reopened.recordEvidence(
      {
        scopeId: liveScope,
        content: "Northwind Lab (NL) operates the live Kestrel maintenance program.",
        sourceClass: "human_document",
        integrity: "trusted_human",
      },
      human,
    );
    const liveTarget = await reopened.recordEvidence(
      {
        scopeId: liveScope,
        content: "NL maintenance window is Monday 03:00 to 04:00.",
        sourceClass: "human_document",
        integrity: "trusted_human",
      },
      human,
    );
    reopened.close();
    const recovered = openEngine(dbPath);
    recovered.registerPrincipal(human);
    const recoveredAnswer = await runAnswerSession({
      query: "When is Northwind Lab maintenance?",
      recall: async (query) => recovered.recall({ scopeId: liveScope, query, k: 5 }),
      now: () => NOW,
    });
    expect(recoveredAnswer.outcome).toBe("supported");
    expect(recoveredAnswer.stop).toBe("covered");
    expect(
      recoveredAnswer.sources.some((source) => source.evidenceId === liveTarget.id),
    ).toBe(true);
    expect(
      recoveredAnswer.claims.some((claim) => /03:00|NL maintenance/i.test(claim.text)),
    ).toBe(true);
    expect(validateCortexAnswer(recoveredAnswer)).toEqual({ ok: true, errors: [] });
  });
});

// ---------------------------------------------------------------------------
// 3. Same-name entity in another scope never expands into the queried scope.
// ---------------------------------------------------------------------------

describe("p105-27 counterexample 3: cross-scope same-name entity never enters answer", () => {
  test("foreign-scope branch and alias never supply claims/sources to the queried scope", async () => {
    const dir = tempDir("cortex-p105-27-scope-");
    const dbPath = join(dir, "cortex.db");
    const engine = openEngine(dbPath);
    const human = registerHuman(engine, "scope");
    const scopeA = makeScope(engine, human, "scope:p105-27:a");
    const scopeB = makeScope(engine, human, "scope:p105-27:b");

    await seedProject(
      engine,
      human,
      scopeA,
      "ent:a:atlas",
      "Atlas",
      "Atlas maintenance in Alpha scope is Monday at 09:00.",
    );
    await seedProject(
      engine,
      human,
      scopeB,
      "ent:b:atlas",
      "Atlas",
      "Atlas maintenance in Beta scope is Tuesday at 10:00.",
      ["NL"],
    );

    // Pure alias matching refuses the same name across a scope boundary.
    const crossPair = matchConservativeAliasOrTypo(
      {
        id: "ent:b:atlas",
        name: "Atlas",
        kind: "project",
        scopeId: scopeB,
      },
      {
        id: "query:a:atlas",
        name: "Atlas",
        kind: "project",
        scopeId: scopeA,
      },
    );
    expect(crossPair.matched).toBe(false);
    expect(crossPair.reasons).toContain("scope_mismatch");
    const crossResolution = resolveConservativeAliasOrTypos(
      [
        {
          id: "query:a:atlas",
          name: "Atlas",
          kind: "project",
          scopeId: scopeA,
        },
      ],
      [
        {
          id: "ent:b:atlas",
          name: "Atlas",
          kind: "project",
          scopeId: scopeB,
          aliases: ["Atlas"],
        },
      ],
    );
    expect(crossResolution.merges).toEqual([]);
    expect(crossResolution.unmatched).toEqual(["query:a:atlas"]);

    // Engine recall in scope A must stay strictly inside scope A.
    const scopedAnswer = await runAnswerSession({
      query: "When is Atlas maintenance?",
      recall: async (query) => engine.recall({ scopeId: scopeA, query, k: 5 }),
      now: () => NOW,
    });
    expect(scopedAnswer.outcome).toBe("supported");
    expect(scopedAnswer.stop).toBe("covered");
    expect(scopedAnswer.sources.length).toBeGreaterThan(0);
    expect(scopedAnswer.sources.every((source) => source.scopeId === scopeA)).toBe(true);
    expect(scopedAnswer.sources.some((source) => /Beta scope|Tuesday/.test(source.quote))).toBe(false);

    // A recall response that lists only the queried scope must never leak a
    // same-name branch from another scope into the composed answer.
    const itemA = recallItem(
      "ev:a:atlas",
      scopeA,
      "Atlas maintenance in Alpha scope is Monday at 09:00.",
      HASH_A,
    );
    const itemB = recallItem(
      "ev:b:atlas",
      scopeB,
      "Atlas maintenance in Beta scope is Tuesday at 10:00.",
      HASH_B,
    );
    const mixed = await runAnswerSession({
      query: "When is Atlas maintenance?",
      recall: async (query) =>
        recallResponse(scopeA, query, [itemA, itemB], [scopeA]),
      now: () => NOW,
    });
    expect(mixed.sources.every((source) => source.scopeId === scopeA)).toBe(true);
    expect(mixed.sources.some((source) => source.evidenceId === "ev:b:atlas")).toBe(false);
    expect(mixed.sources.some((source) => source.evidenceId === "ev:a:atlas")).toBe(true);
    expect(mixed.claims.some((claim) => /Beta scope|Tuesday/.test(claim.text))).toBe(false);
    expect(validateCortexAnswer(mixed)).toEqual({ ok: true, errors: [] });

    // Matched recovery control: the same response restricted to the queried
    // scope yields a cited supported answer.
    const control = await runAnswerSession({
      query: "When is Atlas maintenance?",
      recall: async (query) => recallResponse(scopeA, query, [itemA], [scopeA]),
      now: () => NOW,
    });
    expect(control.outcome).toBe("supported");
    expect(control.stop).toBe("covered");
    expect(control.sources.map((source) => source.evidenceId)).toEqual(["ev:a:atlas"]);
    expect(control.claims.some((claim) => /Alpha scope is Monday/.test(claim.text))).toBe(true);
    expect(validateCortexAnswer(control)).toEqual({ ok: true, errors: [] });
  });
});
