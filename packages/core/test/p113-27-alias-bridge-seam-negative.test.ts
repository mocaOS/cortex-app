/**
 * Wave 113 lane 3 (p113-27) — independent negative Bun test for the strictly
 * internal alias-bridge seam.
 *
 * Counterexamples:
 *   CE1 cross-scope alias rows and cross-scope evidence roots never become
 *       alias-bridge candidates (engine recall + resolveScopedAliasBridge).
 *   CE2 retracted, withdrawn, expired (validTo <= clock) and future-valid
 *       evidence-root aliases are strictly excluded from bridge candidates.
 *   CE3 hot recall that expands a valid alias triggers engine.listEvidence
 *       (and listBeliefs / listEvidenceBySource) spies exactly zero times.
 *   CE4 packages/core/src/internal/alias-bridge-seam.ts exists, is imported
 *       by engine.ts, and is never exported/imported from index.ts.
 *
 * Matched recovery controls: a single same-scope active evidence-rooted alias
 * still expands and cites its bridge evidence; a future-valid root becomes
 * usable once asOfValid reaches it; the spy still counts a direct listEvidence
 * call; and the static detector accepts synthetic clean/rejected samples.
 *
 * No module mocking and no TypeScript check suppression.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

import { normalizeValueText } from "../src/crypto.ts";
import {
  CortexEngine,
  generateKeypair,
  resolveScopedAliasBridge,
  type AliasBridge,
  type EnrichedEntity,
  type EvidenceRecord,
  type PrincipalKeypair,
  type RecallResponse,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 29, 6, 0, 0);
const VALID_FROM = Date.UTC(2026, 11, 29, 7, 0, 0);
const NOW = Date.UTC(2026, 11, 29, 9, 0, 0);
const FUTURE = NOW + 24 * 60 * 60 * 1000;
const LATER = FUTURE + 60 * 1000;

const SCOPE_A = "scope:p113-27-atlas";
const SCOPE_B = "scope:p113-27-foreign";
const MODEL = "test:p113-27-negative";
const CORE_SRC = resolve(import.meta.dir, "../src");

interface AliasBridgeEvidenceRef {
  bridgeId: string;
  bridgeScopeId: string;
  evidenceId: string;
  evidenceScopeId: string;
  evidenceRevision?: string;
}

interface AliasResolutionSummary {
  originalSpelling: string;
  aliasSurface?: string;
  canonicalId: string;
  canonicalName?: string;
  scopeId: string;
  bridgeEvidence: AliasBridgeEvidenceRef[];
}

type BridgeAwareRecall = RecallResponse & {
  aliasResolutions?: AliasResolutionSummary[];
};

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function track(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

interface EngineFixture {
  dir: string;
  dbPath: string;
  engine: CortexEngine;
  human: PrincipalKeypair;
}

async function makeEngine(label: string): Promise<EngineFixture> {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p113-27-${label}-`));
  dirs.push(dir);
  const dbPath = join(dir, "cortex.sqlite");
  const engine = track(new CortexEngine({ dbPath, now: () => NOW }));
  const human = generateKeypair(`human:p113-27-${label}`, "human");
  engine.registerPrincipal(human);
  engine.createScope(
    { id: SCOPE_A, name: "Atlas operations", kind: "team" },
    human,
  );
  engine.createScope(
    { id: SCOPE_B, name: "Foreign operations", kind: "team" },
    human,
  );
  return { dir, dbPath, engine, human };
}

async function recordTestEvidence(
  engine: CortexEngine,
  human: PrincipalKeypair,
  input: {
    scopeId: string;
    evidenceId: string;
    content: string;
    validAt?: number;
  },
): Promise<EvidenceRecord> {
  return engine.recordEvidence(
    {
      scopeId: input.scopeId,
      evidenceId: input.evidenceId,
      content: input.content,
      sourceUri: `cortex://p113-27/${input.evidenceId}`,
      sourceClass: "test",
      ...(input.validAt !== undefined ? { validAt: input.validAt } : {}),
      recordedAt: T0,
      retrievedAt: T0,
      cryptoShred: false,
    },
    human,
  );
}

function recallA(engine: CortexEngine, query: string, asOfValid = NOW) {
  return engine.recall({
    scopeId: SCOPE_A,
    query,
    k: 10,
    maxTokens: 4000,
    minRelevance: 0,
    asOfValid,
    asOfRecorded: NOW,
  }) as Promise<BridgeAwareRecall>;
}

interface BaseAliasScenario {
  bridgeEvidence: EvidenceRecord;
  secondHopEvidence: EvidenceRecord;
  entity: EnrichedEntity;
  otherBridgeEvidence: EvidenceRecord;
  otherSecondHopEvidence: EvidenceRecord;
  otherEntity: EnrichedEntity;
}

async function seedBaseAliasScenario(
  engine: CortexEngine,
  human: PrincipalKeypair,
): Promise<BaseAliasScenario> {
  const bridgeEvidence = await recordTestEvidence(engine, human, {
    scopeId: SCOPE_A,
    evidenceId: "ev-p113-27-bridge",
    content:
      'Alias bridge: "Project Atlas" is tracked as change "CHG-412" in deployment "Atlas-Prod".',
    validAt: VALID_FROM,
  });
  const secondHopEvidence = await recordTestEvidence(engine, human, {
    scopeId: SCOPE_A,
    evidenceId: "ev-p113-27-second-hop",
    content:
      "Change CHG-412 for Atlas-Prod was authorized by Priya Nandakumar, Head of Change Management.",
    validAt: VALID_FROM,
  });
  const entity = engine.enrichmentStore.upsertEnrichedEntity({
    scopeId: SCOPE_A,
    name: "CHG-412",
    kind: "change",
    description: "Change CHG-412 for Atlas-Prod.",
    aliases: ["Project Atlas", "Atlas-Prod"],
    evidenceIds: [bridgeEvidence.id],
    modelId: MODEL,
    now: T0,
  });

  const otherBridgeEvidence = await recordTestEvidence(engine, human, {
    scopeId: SCOPE_B,
    evidenceId: "ev-p113-27-foreign-bridge",
    content:
      'Alias bridge: "Project Atlas" is tracked as change "CHG-999" in deployment "Atlas-Staging".',
    validAt: VALID_FROM,
  });
  const otherSecondHopEvidence = await recordTestEvidence(engine, human, {
    scopeId: SCOPE_B,
    evidenceId: "ev-p113-27-foreign-second-hop",
    content: "Change CHG-999 for Atlas-Staging was authorized by Omar Haddad.",
    validAt: VALID_FROM,
  });
  const otherEntity = engine.enrichmentStore.upsertEnrichedEntity({
    scopeId: SCOPE_B,
    name: "CHG-999",
    kind: "change",
    description: "Change CHG-999 for Atlas-Staging.",
    aliases: ["Project Atlas", "Atlas-Staging"],
    evidenceIds: [otherBridgeEvidence.id],
    modelId: MODEL,
    now: T0,
  });

  return {
    bridgeEvidence,
    secondHopEvidence,
    entity,
    otherBridgeEvidence,
    otherSecondHopEvidence,
    otherEntity,
  };
}

function makeBridge(overrides: Partial<AliasBridge> = {}): AliasBridge {
  return {
    id: "bridge:clean",
    scopeId: SCOPE_A,
    canonicalScopeId: SCOPE_A,
    alias: "Project Atlas",
    canonicalId: "ent:clean",
    canonicalName: "CHG-412",
    evidenceId: "ev-a",
    evidenceScopeId: SCOPE_A,
    lifecycle: "active",
    validFrom: VALID_FROM,
    ...overrides,
  };
}

function expectExpandedOnly(
  response: BridgeAwareRecall,
  expectedCanonicalId: string,
  expectedEvidenceId: string,
): void {
  expect(response.status).toBe("ok");
  const resolutions = response.aliasResolutions ?? [];
  expect(resolutions).toHaveLength(1);
  const resolution = resolutions[0];
  if (!resolution) throw new Error("expected one alias resolution");
  expect(resolution.canonicalId).toBe(expectedCanonicalId);
  expect(resolution.scopeId).toBe(SCOPE_A);
  expect(Array.isArray(resolution.bridgeEvidence)).toBe(true);
  expect(resolution.bridgeEvidence.length).toBeGreaterThan(0);
  expect(
    resolution.bridgeEvidence.some(
      (ref) =>
        ref.evidenceId === expectedEvidenceId &&
        ref.bridgeScopeId === SCOPE_A &&
        ref.evidenceScopeId === SCOPE_A,
    ),
  ).toBe(true);
  for (const ref of resolution.bridgeEvidence) {
    expect(ref.bridgeScopeId).toBe(SCOPE_A);
    expect(ref.evidenceScopeId).toBe(SCOPE_A);
  }
  expect(response.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);
}

describe("p113-27 alias-bridge seam negative controls", () => {
  test("matched clean control: unique same-scope evidence-rooted alias expands and cites its root", async () => {
    const fx = await makeEngine("clean");
    const scenario = await seedBaseAliasScenario(fx.engine, fx.human);

    const response = await recallA(fx.engine, "Who signed off on Project Atlas?");
    expectExpandedOnly(response, scenario.entity.id, scenario.bridgeEvidence.id);

    const byId = new Map(response.items.map((item) => [item.id, item]));
    expect(byId.get(scenario.secondHopEvidence.id)?.content).toContain(
      "Priya Nandakumar",
    );
    expect(byId.get(scenario.bridgeEvidence.id)?.content).toContain(
      '"Project Atlas"',
    );
    expect(byId.has(scenario.otherBridgeEvidence.id)).toBe(false);
    expect(byId.has(scenario.otherSecondHopEvidence.id)).toBe(false);
    for (const item of response.items) {
      expect(item.content).not.toContain("CHG-999");
      expect(item.content).not.toContain("Omar Haddad");
    }
  });

  test("CE1: cross-scope alias rows and cross-scope evidence roots are excluded from bridge candidates", async () => {
    const fx = await makeEngine("cross-scope");
    const scenario = await seedBaseAliasScenario(fx.engine, fx.human);

    // A row in SCOPE_A whose entity lives in SCOPE_B.
    fx.engine.writeGateway.run(
      `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)`,
      [
        SCOPE_A,
        normalizeValueText("Cross Border Codename"),
        scenario.otherEntity.id,
        "Cross Border Codename",
      ],
    );
    // A row in SCOPE_B pointing at the SCOPE_A entity (never visible in A).
    fx.engine.writeGateway.run(
      `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)`,
      [
        SCOPE_B,
        normalizeValueText("Foreign Holder Alias"),
        scenario.entity.id,
        "Foreign Holder Alias",
      ],
    );
    // Same-scope entity whose evidence root lives in SCOPE_B.
    const borrowedEntity = fx.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId: SCOPE_A,
      name: "CHG-777",
      kind: "change",
      description: "Change CHG-777 borrowed foreign root.",
      aliases: ["Borrowed Evidence Alias"],
      evidenceIds: [scenario.otherBridgeEvidence.id],
      modelId: MODEL,
      now: T0,
    });
    expect(borrowedEntity.scopeId).toBe(SCOPE_A);

    // Clean query still expands only the same-scope valid bridge.
    const cleanResponse = await recallA(
      fx.engine,
      "Who signed off on Project Atlas?",
    );
    expectExpandedOnly(
      cleanResponse,
      scenario.entity.id,
      scenario.bridgeEvidence.id,
    );

    for (const query of [
      "Cross Border Codename",
      "Foreign Holder Alias",
      "Borrowed Evidence Alias",
    ]) {
      const response = await recallA(fx.engine, query);
      expect((response.aliasResolutions ?? []).length).toBe(0);
      expect(response.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);
      expect(response.items.some((item) => item.id === scenario.otherBridgeEvidence.id)).toBe(false);
      expect(response.items.some((item) => item.id === scenario.otherSecondHopEvidence.id)).toBe(false);
      for (const item of response.items) {
        expect(item.content).not.toContain("CHG-999");
        expect(item.content).not.toContain("Omar Haddad");
      }
    }

    // Pure seam-level bridge candidates reject every cross-scope field and
    // reject an evidence root whose live scope differs.
    const bridges: AliasBridge[] = [
      makeBridge({ id: "clean", evidenceId: "ev-a" }),
      makeBridge({
        id: "cross-owner",
        scopeId: SCOPE_B,
        canonicalScopeId: SCOPE_B,
        evidenceScopeId: SCOPE_B,
        evidenceId: "ev-b",
      }),
      makeBridge({ id: "cross-canonical", canonicalScopeId: SCOPE_B, evidenceId: "ev-b" }),
      makeBridge({ id: "cross-evidence-scope", evidenceScopeId: SCOPE_B, evidenceId: "ev-b" }),
      makeBridge({ id: "cross-root", evidenceId: "ev-b" }),
    ];
    const liveEvidence = new Map([
      ["ev-a", { scopeId: SCOPE_A }],
      ["ev-b", { scopeId: SCOPE_B }],
    ]);
    const resolution = resolveScopedAliasBridge({
      surface: "Project Atlas",
      scopeId: SCOPE_A,
      bridges,
      clock: NOW,
      liveEvidenceIds: new Set(["ev-a", "ev-b"]),
      liveEvidence,
    });
    expect(resolution.outcome).toBe("expanded");
    expect(resolution.canonicalId).toBe("ent:clean");
    expect(resolution.bridgeEvidence.map((ref) => ref.bridgeId)).toEqual(["clean"]);
    expect(resolution.bridgeEvidence.map((ref) => ref.evidenceId)).toEqual(["ev-a"]);

    const onlyForeign = resolveScopedAliasBridge({
      surface: "Project Atlas",
      scopeId: SCOPE_A,
      bridges: bridges.filter((bridge) => bridge.id !== "clean"),
      clock: NOW,
      liveEvidenceIds: new Set(["ev-a", "ev-b"]),
      liveEvidence,
    });
    expect(onlyForeign.outcome).toBe("unresolved");
    expect(onlyForeign.candidates).toEqual([]);
    expect(onlyForeign.bridgeEvidence).toEqual([]);
  });

  test("CE2: retracted and expired/future evidence-root aliases are strictly excluded", async () => {
    const fx = await makeEngine("retracted-expired");
    const retractedEvidence = await recordTestEvidence(fx.engine, fx.human, {
      scopeId: SCOPE_A,
      evidenceId: "ev-p113-27-retracted-root",
      content: "Retired Codename root record was withdrawn from the registry.",
      validAt: VALID_FROM,
    });
    const forgotten = fx.engine.forget(
      {
        evidenceId: retractedEvidence.id,
        reason: "p113-27-retracted-root",
        cryptoShred: false,
      },
      fx.human,
    );
    expect(forgotten.retractedEvidenceIds).toContain(retractedEvidence.id);
    expect(fx.engine.getEvidence(retractedEvidence.id)?.status).toBe("retracted");

    const retractedEntity = fx.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId: SCOPE_A,
      name: "Legacy Canonical",
      kind: "change",
      description: "Legacy canonical rooted in retracted evidence.",
      aliases: ["Retired Codename"],
      evidenceIds: [retractedEvidence.id],
      modelId: MODEL,
      now: T0,
    });

    const futureEvidence = await recordTestEvidence(fx.engine, fx.human, {
      scopeId: SCOPE_A,
      evidenceId: "ev-p113-27-future-root",
      content: "Future Codename root record takes effect tomorrow.",
      validAt: FUTURE,
    });
    const futureEntity = fx.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId: SCOPE_A,
      name: "Upcoming Canonical",
      kind: "change",
      description: "Upcoming canonical rooted in future-valid evidence.",
      aliases: ["Future Codename"],
      evidenceIds: [futureEvidence.id],
      modelId: MODEL,
      now: T0,
    });

    // Retracted root is never a bridge candidate.
    const retiredResponse = await recallA(fx.engine, "Retired Codename");
    expect((retiredResponse.aliasResolutions ?? []).length).toBe(0);
    expect(retiredResponse.items.some((item) => item.id === retractedEvidence.id)).toBe(false);
    expect(retiredResponse.items.some((item) => item.content.includes("Retired Codename"))).toBe(false);

    // Future-valid root is excluded at the earlier asOfValid clock.
    const futureAtNow = await recallA(fx.engine, "Future Codename", NOW);
    expect((futureAtNow.aliasResolutions ?? []).length).toBe(0);
    expect(futureAtNow.items.some((item) => item.id === futureEvidence.id)).toBe(false);

    // Matched temporal recovery: once the clock reaches the root validity the
    // same alias expands and cites the future root.
    const futureLater = await recallA(fx.engine, "Future Codename", LATER);
    expectExpandedOnly(futureLater, futureEntity.id, futureEvidence.id);
    expect(futureLater.items.some((item) => item.id === futureEvidence.id)).toBe(true);

    // Pure bridge predicate checks for every lifecycle/validity exclusion.
    const liveEvidenceIds = new Set(["ev-a", "ev-future"]);
    const valid = makeBridge({ id: "valid", evidenceId: "ev-a" });
    const invalidBridges: AliasBridge[] = [
      makeBridge({ id: "lifecycle-retracted", lifecycle: "retracted", evidenceId: "ev-a" }),
      makeBridge({ id: "lifecycle-withdrawn", lifecycle: "withdrawn", evidenceId: "ev-a" }),
      makeBridge({ id: "expired-validTo", validTo: NOW, evidenceId: "ev-a" }),
      makeBridge({ id: "future-validFrom", validFrom: FUTURE, evidenceId: "ev-future" }),
      makeBridge({ id: "missing-live-root", evidenceId: "ev-missing" }),
    ];
    for (const bad of invalidBridges) {
      const single = resolveScopedAliasBridge({
        surface: "Project Atlas",
        scopeId: SCOPE_A,
        bridges: [bad],
        clock: NOW,
        liveEvidenceIds,
      });
      expect({ id: bad.id, outcome: single.outcome }).toEqual({
        id: bad.id,
        outcome: "unresolved",
      });
      expect({ id: bad.id, candidates: single.candidates }).toEqual({
        id: bad.id,
        candidates: [],
      });
      expect({ id: bad.id, evidence: single.bridgeEvidence }).toEqual({
        id: bad.id,
        evidence: [],
      });
      expect({ id: bad.id, failClosed: single.failClosed }).toEqual({
        id: bad.id,
        failClosed: true,
      });
    }

    const mixed = resolveScopedAliasBridge({
      surface: "Project Atlas",
      scopeId: SCOPE_A,
      bridges: [valid, ...invalidBridges],
      clock: NOW,
      liveEvidenceIds,
    });
    expect(mixed.outcome).toBe("expanded");
    expect(mixed.canonicalId).toBe("ent:clean");
    expect(mixed.bridgeEvidence.map((ref) => ref.bridgeId)).toEqual(["valid"]);

    // Keep references used by the fixture assertion above explicit.
    expect(retractedEntity.scopeId).toBe(SCOPE_A);
    expect(retractedEntity.id.length).toBeGreaterThan(0);
    expect(futureEntity.id.length).toBeGreaterThan(0);
  });

  test("CE3: hot recall with alias expansion triggers listEvidence spy === 0", async () => {
    const fx = await makeEngine("spy");
    const scenario = await seedBaseAliasScenario(fx.engine, fx.human);

    let listEvidenceCalls = 0;
    let listBeliefsCalls = 0;
    let listEvidenceBySourceCalls = 0;
    const originalListEvidence = fx.engine.listEvidence.bind(fx.engine);
    const originalListBeliefs = fx.engine.listBeliefs.bind(fx.engine);
    const originalListEvidenceBySource = fx.engine.listEvidenceBySource.bind(fx.engine);
    fx.engine.listEvidence = ((
      scopeId: string,
      includeRetracted = false,
      includeArchived = false,
    ) => {
      listEvidenceCalls += 1;
      return originalListEvidence(scopeId, includeRetracted, includeArchived);
    }) as CortexEngine["listEvidence"];
    fx.engine.listBeliefs = ((
      scopeId: string,
      includeRetracted = false,
    ) => {
      listBeliefsCalls += 1;
      return originalListBeliefs(scopeId, includeRetracted);
    }) as CortexEngine["listBeliefs"];
    fx.engine.listEvidenceBySource = ((
      scopeId: string,
      sourceUri: string,
      limit = 200,
    ) => {
      listEvidenceBySourceCalls += 1;
      return originalListEvidenceBySource(scopeId, sourceUri, limit);
    }) as CortexEngine["listEvidenceBySource"];

    const response = await recallA(
      fx.engine,
      "Who signed off on Project Atlas?",
    );
    expectExpandedOnly(response, scenario.entity.id, scenario.bridgeEvidence.id);
    expect(response.items.some((item) => item.id === scenario.secondHopEvidence.id)).toBe(true);

    expect(listEvidenceCalls).toBe(0);
    expect(listBeliefsCalls).toBe(0);
    expect(listEvidenceBySourceCalls).toBe(0);

    // Spy liveness control: a direct listEvidence call is observed.
    const listed = fx.engine.listEvidence(SCOPE_A);
    expect(listed.length).toBeGreaterThan(0);
    expect(listEvidenceCalls).toBe(1);
  });

  test("CE4: alias-bridge-seam is internal, imported by engine, and not exported from index.ts", () => {
    const dirtyDirect = findIndexSeamExports(
      'export * from "./internal/alias-bridge-seam.ts";',
    );
    expect(dirtyDirect.length).toBeGreaterThan(0);
    const dirtyType = findIndexSeamExports(
      'export type { AliasBridgeSeamInput } from "./internal/alias-bridge-seam.ts";',
    );
    expect(dirtyType.length).toBeGreaterThan(0);
    const dirtyIndirect = findIndexSeamExports(
      'import { buildAliasBridge } from "./internal/alias-bridge-seam.ts";\nexport { buildAliasBridge };',
    );
    expect(dirtyIndirect.length).toBeGreaterThan(0);
    expect(
      findIndexSeamExports(
        '// export * from "./internal/alias-bridge-seam.ts";',
      ),
    ).toEqual([]);
    expect(
      findIndexSeamExports('export * from "./p63-recall-finalizer.ts";'),
    ).toEqual([]);

    const seamFiles = listTsFiles(CORE_SRC).filter(
      (file) => basename(file) === "alias-bridge-seam.ts",
    );
    expect(seamFiles).toHaveLength(1);
    expect(relative(CORE_SRC, seamFiles[0] as string)).toBe(
      join("internal", "alias-bridge-seam.ts"),
    );

    const engineSource = readFileSync(join(CORE_SRC, "engine.ts"), "utf8");
    const indexSource = readFileSync(join(CORE_SRC, "index.ts"), "utf8");
    expect(importsAliasBridgeSeam(engineSource)).toBe(true);
    expect(findIndexSeamExports(indexSource)).toEqual([]);
    expect(stripComments(indexSource).includes("alias-bridge-seam")).toBe(false);
  });
});

function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let state: "code" | "single" | "double" | "template" | "line" | "block" =
    "code";
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        index += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        index += 2;
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out += ch;
      index += 1;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      } else {
        out += " ";
      }
      index += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        index += 2;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }
    if (ch === "\\") {
      out += ch + (next ?? "");
      index += 2;
      continue;
    }
    const closes =
      (state === "single" && ch === "'") ||
      (state === "double" && ch === '"') ||
      (state === "template" && ch === "`");
    if (closes) state = "code";
    out += ch;
    index += 1;
  }
  return out;
}

function findStatementsReferencing(
  source: string,
  needle: string,
): Array<{ offset: number; statement: string }> {
  const stripped = stripComments(source);
  const results: Array<{ offset: number; statement: string }> = [];
  const specifier = new RegExp(`["'][^"']*${needle}[^"']*["']`, "gu");
  for (const match of stripped.matchAll(specifier)) {
    const offset = match.index ?? 0;
    const start = stripped.lastIndexOf(";", offset) + 1;
    const nextSemicolon = stripped.indexOf(";", offset + match[0].length);
    const end = nextSemicolon < 0 ? stripped.length : nextSemicolon + 1;
    results.push({
      offset,
      statement: stripped.slice(start, end).trim(),
    });
  }
  return results;
}

function importsAliasBridgeSeam(source: string): boolean {
  return findStatementsReferencing(source, "alias-bridge-seam").some(
    (entry) => /\bimport\b/.test(entry.statement),
  );
}

function importedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\{([\s\S]*?)\}/u.exec(statement);
  if (braces !== null) {
    for (const raw of (braces[1] ?? "").split(",")) {
      const cleaned = raw
        .trim()
        .replace(/^type\s+/u, "")
        .split(/\s+as\s+/u)[0];
      if (cleaned !== undefined && /^[A-Za-z_$][\w$]*$/u.test(cleaned)) {
        names.push(cleaned);
      }
    }
  }
  const namespace = /\*\s+as\s+([A-Za-z_$][\w$]*)/u.exec(statement);
  if (namespace !== null) names.push(namespace[1]!);
  return names;
}

function exportedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\bexport\s*\{([\s\S]*?)\}/u.exec(statement);
  if (braces === null) return names;
  for (const raw of (braces[1] ?? "").split(",")) {
    const cleaned = raw
      .trim()
      .replace(/^type\s+/u, "")
      .split(/\s+as\s+/u)[0];
    if (cleaned !== undefined && /^[A-Za-z_$][\w$]*$/u.test(cleaned)) {
      names.push(cleaned);
    }
  }
  return names;
}

function findIndexSeamExports(
  indexSource: string,
): Array<{ kind: string; statement: string }> {
  const stripped = stripComments(indexSource);
  const seamStatements = findStatementsReferencing(
    stripped,
    "alias-bridge-seam",
  );
  const violations: Array<{ kind: string; statement: string }> = [];
  const importedSymbols = new Set<string>();

  for (const entry of seamStatements) {
    if (/\bexport\b/u.test(entry.statement)) {
      violations.push({ kind: "direct-export", statement: entry.statement });
    }
    if (/\bimport\b/u.test(entry.statement)) {
      for (const name of importedNamesFromStatement(entry.statement)) {
        importedSymbols.add(name);
      }
    }
  }

  if (importedSymbols.size > 0) {
    for (const match of stripped.matchAll(/\bexport\s*\{[\s\S]*?\}/gu)) {
      const statement = match[0].trim();
      if (statement.includes("alias-bridge-seam")) continue;
      for (const exported of exportedNamesFromStatement(statement)) {
        if (importedSymbols.has(exported)) {
          violations.push({ kind: "indirect-export", statement });
        }
      }
    }
  }
  return violations;
}

function listTsFiles(root: string, current = root, out: string[] = []): string[] {
  for (const entry of readdirSync(current).sort()) {
    const full = join(current, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      listTsFiles(root, full, out);
      continue;
    }
    if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}
