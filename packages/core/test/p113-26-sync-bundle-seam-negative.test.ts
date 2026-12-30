/**
 * Wave 113 lane 2 negative controls: the strictly internal sync bundle seam.
 *
 * Independent Bun test for `packages/core/src/internal/sync-bundle-seam.ts`
 * exercised through the public CortexEngine sync import surface. No module
 * mocking and no TypeScript check suppression.
 *
 * Counterexamples:
 *   CE1: malformed bundle envelopes (missing/non-array collections) are
 *   rejected fail-closed as `sync.invalid_bundle` before any write, tombstone,
 *   entity, evidence, belief or cache invalidation escapes.
 *   CE2: bundles carrying records from another scope are rejected as
 *   `sync.scope_mismatch` (or `sync.invalid_bundle`) with zero partial DB
 *   mutations and zero projection-invalidator callbacks.
 *   CE3: a tampered top-level signature for a not-yet-known scope does not
 *   leave behind a freshly created scope/audit row.
 *   CE4: a late invalid per-record signature after an earlier admissible row
 *   rolls back every row/audit/trigger write and emits no cache invalidation.
 *   CE5: static source ownership confirms `sync-bundle-seam.ts` is strictly
 *   internal, contains zero SQLite/WriteGateway calls, is imported by
 *   engine.ts and is never exported (directly or indirectly) from index.ts.
 *
 * Matched clean controls: a valid same-scope bundle imports successfully
 * (records visible, projection generation and registered invalidator fire);
 * rejecting a malformed clone leaves the DB/cache untouched; a corrected
 * bundle then recovers cleanly. Synthetic static-detector controls reject
 * injected SQL/WriteGateway calls and seam re-exports while accepting clean
 * sources.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  getScopeInvalidationGeneration,
  registerScopeProjectionInvalidator,
  type PrincipalKeypair,
  type SyncBundle,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const TARGET_SCOPE = "scope:p113-26-target";
const OTHER_SCOPE = "scope:p113-26-other";
const NEW_SCOPE = "scope:p113-26-new";
const LOCAL_CONTENT = "Local baseline evidence remains untouched.";
const SYNC_ONE_CONTENT = "Alpha baseline note one for sync seam.";
const SYNC_TWO_CONTENT = "Beta baseline note two for sync seam.";
const SYNC_BELIEF_CONTENT = "The sync seam keeps writes atomic.";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeEngine(): CortexEngine {
  const engine = new CortexEngine({ now: () => NOW });
  cleanups.push(() => engine.close());
  return engine;
}

function makePrincipal(): PrincipalKeypair {
  return generateKeypair("human:p113-26", "human");
}

function cloneBundle(bundle: SyncBundle): SyncBundle {
  return JSON.parse(JSON.stringify(bundle)) as SyncBundle;
}

function snapshotDatabase(engine: CortexEngine): Record<string, string[]> {
  const tables = engine.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>()
    .map((row) => row.name);
  const snapshot: Record<string, string[]> = {};
  for (const table of tables) {
    const quoted = table.replaceAll('"', '""');
    const rows = engine.db.prepare(`SELECT * FROM "${quoted}"`).all<Record<string, unknown>>();
    snapshot[table] = rows
      .map((row) =>
        JSON.stringify(row, (_key, value) => {
          if (typeof value === "bigint") return `${value.toString()}n`;
          if (value instanceof Uint8Array) {
            return Buffer.from(value).toString("base64");
          }
          return value;
        }),
      )
      .sort();
  }
  return snapshot;
}

interface SourceFixture {
  source: CortexEngine;
  human: PrincipalKeypair;
  evidenceOneId: string;
  evidenceTwoId: string;
  beliefId: string;
  newScopeEvidenceId: string;
  signedTargetBundle: SyncBundle;
  unsignedTargetBundle: SyncBundle;
  signedNewScopeBundle: SyncBundle;
}

async function buildSourceFixture(): Promise<SourceFixture> {
  const source = makeEngine();
  const human = makePrincipal();
  source.registerPrincipal(human);
  source.createScope({ id: TARGET_SCOPE, name: "P113-26 Target", kind: "team" }, human);
  source.createScope({ id: OTHER_SCOPE, name: "P113-26 Other", kind: "team" }, human);
  source.createScope({ id: NEW_SCOPE, name: "P113-26 New", kind: "team" }, human);

  const evidenceOne = await source.recordEvidence(
    {
      scopeId: TARGET_SCOPE,
      content: SYNC_ONE_CONTENT,
      sourceUri: "evidence://p113-26-one",
    },
    human,
  );
  const evidenceTwo = await source.recordEvidence(
    {
      scopeId: TARGET_SCOPE,
      content: SYNC_TWO_CONTENT,
      sourceUri: "evidence://p113-26-two",
    },
    human,
  );
  const belief = await source.assertBelief(
    {
      scopeId: TARGET_SCOPE,
      kind: "fact",
      claimKey: "p113-26.sync.fact",
      content: SYNC_BELIEF_CONTENT,
      derivedFrom: [evidenceOne.id],
    },
    human,
  );
  const newScopeEvidence = await source.recordEvidence(
    {
      scopeId: NEW_SCOPE,
      content: "New scope note for tampered signature.",
      sourceUri: "evidence://p113-26-new",
    },
    human,
  );

  return {
    source,
    human,
    evidenceOneId: evidenceOne.id,
    evidenceTwoId: evidenceTwo.id,
    beliefId: belief.id,
    newScopeEvidenceId: newScopeEvidence.id,
    signedTargetBundle: source.exportSyncBundle(TARGET_SCOPE, 0, human),
    unsignedTargetBundle: source.exportSyncBundle(TARGET_SCOPE, 0),
    signedNewScopeBundle: source.exportSyncBundle(NEW_SCOPE, 0, human),
  };
}

interface DestinationFixture {
  dest: CortexEngine;
  human: PrincipalKeypair;
  seedEvidenceId: string;
}

async function buildDestination(human: PrincipalKeypair): Promise<DestinationFixture> {
  const dest = makeEngine();
  dest.registerPrincipal(human);
  dest.createScope({ id: TARGET_SCOPE, name: "P113-26 Target", kind: "team" }, human);
  const seed = await dest.recordEvidence(
    {
      scopeId: TARGET_SCOPE,
      content: LOCAL_CONTENT,
      sourceUri: "evidence://p113-26-local",
    },
    human,
  );
  return { dest, human, seedEvidenceId: seed.id };
}

async function expectRejectedWithoutSideEffects(
  dest: CortexEngine,
  human: PrincipalKeypair,
  bundle: SyncBundle,
  expectedCode: RegExp,
  watchedScopeId: string = TARGET_SCOPE,
): Promise<CortexError> {
  const before = snapshotDatabase(dest);
  const generationBefore = getScopeInvalidationGeneration(dest.db, watchedScopeId);
  const invalidations: string[] = [];
  registerScopeProjectionInvalidator(dest.db, (scopeId) => {
    invalidations.push(scopeId ?? "*");
  });

  let caught: unknown;
  try {
    await dest.importSyncBundle(bundle, human);
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(CortexError);
  expect((caught as CortexError).code).toMatch(expectedCode);
  expect(snapshotDatabase(dest)).toEqual(before);
  expect(getScopeInvalidationGeneration(dest.db, watchedScopeId)).toBe(generationBefore);
  expect(invalidations).toEqual([]);
  return caught as CortexError;
}

describe("p113-26 sync bundle seam negative controls", () => {
  test("CE1 malformed bundle envelopes reject fail-closed with zero DB mutation or invalidations", async () => {
    const fixture = await buildSourceFixture();
    const malformedCases: Array<{ name: string; mutate: (bundle: SyncBundle) => void }> = [
      {
        name: "missing tombstones collection",
        mutate: (bundle) => {
          const raw = bundle as unknown as Record<string, unknown>;
          delete raw["tombstones"];
        },
      },
      {
        name: "null relations collection after otherwise admissible records",
        mutate: (bundle) => {
          (bundle as unknown as Record<string, unknown>)["relations"] = null;
        },
      },
      {
        name: "non-array entities collection",
        mutate: (bundle) => {
          (bundle as unknown as Record<string, unknown>)["entities"] = "not-an-array";
        },
      },
    ];

    for (const malformedCase of malformedCases) {
      const destination = await buildDestination(fixture.human);
      const bundle = cloneBundle(fixture.unsignedTargetBundle);
      malformedCase.mutate(bundle);
      await expectRejectedWithoutSideEffects(
        destination.dest,
        fixture.human,
        bundle,
        /^sync\.invalid_bundle$/u,
      );
      expect(destination.dest.getEvidence(fixture.evidenceOneId)).toBeUndefined();
      expect(destination.dest.getEvidence(destination.seedEvidenceId)?.content).toBe(LOCAL_CONTENT);
    }
  });

  test("CE2 mismatched-scope bundles reject fail-closed with zero DB mutation or invalidations", async () => {
    const fixture = await buildSourceFixture();
    const scopeMismatchCode = /^sync\.(?:scope_mismatch|invalid_bundle)$/u;

    // A single mismatched-scope entity appended to an otherwise valid bundle.
    {
      const destination = await buildDestination(fixture.human);
      const bundle = cloneBundle(fixture.unsignedTargetBundle);
      bundle.entities = [
        ...bundle.entities,
        {
          id: "entity:p113-26-mismatch",
          scopeId: OTHER_SCOPE,
          name: "Foreign Entity",
          normalizedName: "foreign entity",
          createdAt: NOW,
          createdBy: fixture.human.principalId,
        },
      ];
      await expectRejectedWithoutSideEffects(
        destination.dest,
        fixture.human,
        bundle,
        scopeMismatchCode,
      );
      expect(destination.dest.getEvidence(fixture.evidenceOneId)).toBeUndefined();
    }

    // A target bundle relabeled to a foreign scope the destination does not
    // know yet: rejection must happen before creating that scope row.
    {
      const destination = await buildDestination(fixture.human);
      const bundle = cloneBundle(fixture.unsignedTargetBundle);
      bundle.scopeId = OTHER_SCOPE;
      await expectRejectedWithoutSideEffects(
        destination.dest,
        fixture.human,
        bundle,
        scopeMismatchCode,
      );
      expect(destination.dest.getScope(OTHER_SCOPE)).toBeUndefined();
      expect(destination.dest.getEvidence(fixture.evidenceOneId)).toBeUndefined();
      expect(destination.dest.getEvidence(fixture.evidenceTwoId)).toBeUndefined();
    }

    // A per-record evidence scope mismatch (the signature preimage binds the
    // original scope, but validation must fail before any earlier row lands).
    {
      const destination = await buildDestination(fixture.human);
      const bundle = cloneBundle(fixture.unsignedTargetBundle);
      const firstEvidence = bundle.evidence[0];
      expect(firstEvidence).toBeDefined();
      firstEvidence!.scopeId = OTHER_SCOPE;
      await expectRejectedWithoutSideEffects(
        destination.dest,
        fixture.human,
        bundle,
        scopeMismatchCode,
      );
      expect(destination.dest.getEvidence(fixture.evidenceOneId)).toBeUndefined();
      expect(destination.dest.getEvidence(fixture.evidenceTwoId)).toBeUndefined();
    }
  });

  test("CE3 tampered top-level signature does not create the destination scope", async () => {
    const fixture = await buildSourceFixture();
    const destination = await buildDestination(fixture.human);
    expect(destination.dest.getScope(NEW_SCOPE)).toBeUndefined();
    const bundle = cloneBundle(fixture.signedNewScopeBundle);
    bundle.signature = "00".repeat(64);

    await expectRejectedWithoutSideEffects(
      destination.dest,
      fixture.human,
      bundle,
      /^sync\.invalid_signature$/u,
      NEW_SCOPE,
    );
    expect(destination.dest.getScope(NEW_SCOPE)).toBeUndefined();
    expect(destination.dest.getEvidence(fixture.newScopeEvidenceId)).toBeUndefined();
  });

  test("CE4 late invalid record signature rolls back prior writes with no escaped cache invalidation", async () => {
    const fixture = await buildSourceFixture();
    const destination = await buildDestination(fixture.human);
    const bundle = cloneBundle(fixture.unsignedTargetBundle);
    expect(bundle.evidence.length).toBeGreaterThanOrEqual(2);
    const lateRecord = bundle.evidence[bundle.evidence.length - 1]!;
    lateRecord.signature = "00".repeat(64);

    await expectRejectedWithoutSideEffects(
      destination.dest,
      fixture.human,
      bundle,
      /^sync\.invalid_record_signature$/u,
    );
    expect(destination.dest.getEvidence(fixture.evidenceOneId)).toBeUndefined();
    expect(destination.dest.getEvidence(fixture.evidenceTwoId)).toBeUndefined();
    expect(destination.dest.getBelief(fixture.beliefId)).toBeUndefined();
    expect(destination.dest.getEvidence(destination.seedEvidenceId)?.content).toBe(LOCAL_CONTENT);
  });

  test("clean control and paired recovery: valid import commits, rejected clone leaves no residue", async () => {
    const fixture = await buildSourceFixture();
    const destination = await buildDestination(fixture.human);
    const dest = destination.dest;
    const invalidations: string[] = [];
    registerScopeProjectionInvalidator(dest.db, (scopeId) => {
      invalidations.push(scopeId ?? "*");
    });

    // Step 1: malformed clone is rejected fail-closed before first commit.
    const malformed = cloneBundle(fixture.unsignedTargetBundle);
    (malformed as unknown as Record<string, unknown>)["relations"] = null;
    const before = snapshotDatabase(dest);
    const generationBefore = getScopeInvalidationGeneration(dest.db, TARGET_SCOPE);
    let malformedCaught: unknown;
    try {
      await dest.importSyncBundle(malformed, fixture.human);
    } catch (error) {
      malformedCaught = error;
    }
    expect(malformedCaught).toBeInstanceOf(CortexError);
    expect((malformedCaught as CortexError).code).toBe("sync.invalid_bundle");
    expect(snapshotDatabase(dest)).toEqual(before);
    expect(getScopeInvalidationGeneration(dest.db, TARGET_SCOPE)).toBe(generationBefore);
    expect(invalidations).toEqual([]);

    // Step 2: matched clean control — the same records imported intact.
    const imported = await dest.importSyncBundle(
      cloneBundle(fixture.signedTargetBundle),
      fixture.human,
    );
    expect(imported.signatureValid).toBe(true);
    expect(imported.evidenceImported).toBeGreaterThanOrEqual(2);
    expect(imported.beliefsImported).toBeGreaterThanOrEqual(1);
    expect(dest.getEvidence(fixture.evidenceOneId)?.content).toBe(SYNC_ONE_CONTENT);
    expect(dest.getEvidence(fixture.evidenceTwoId)?.content).toBe(SYNC_TWO_CONTENT);
    expect(dest.getBelief(fixture.beliefId)?.content).toBe(SYNC_BELIEF_CONTENT);
    expect(dest.getEvidence(destination.seedEvidenceId)?.content).toBe(LOCAL_CONTENT);
    expect(snapshotDatabase(dest)).not.toEqual(before);
    expect(invalidations).toContain(TARGET_SCOPE);
    const generationAfter = getScopeInvalidationGeneration(dest.db, TARGET_SCOPE);
    expect(generationAfter).toBeGreaterThan(generationBefore);
    expect(imported.projectionGeneration).toBe(generationAfter);

    // Step 3: after the committed import, another malformed bundle is still
    // rejected with zero new mutations or cache invalidations.
    const invalidationsAfterCommit = invalidations.length;
    const afterCommitSnapshot = snapshotDatabase(dest);
    const afterCommitGeneration = getScopeInvalidationGeneration(dest.db, TARGET_SCOPE);
    const secondMalformed = cloneBundle(fixture.unsignedTargetBundle);
    secondMalformed.scopeId = OTHER_SCOPE;
    let secondCaught: unknown;
    try {
      await dest.importSyncBundle(secondMalformed, fixture.human);
    } catch (error) {
      secondCaught = error;
    }
    expect(secondCaught).toBeInstanceOf(CortexError);
    expect((secondCaught as CortexError).code).toMatch(
      /^sync\.(?:scope_mismatch|invalid_bundle)$/u,
    );
    expect(snapshotDatabase(dest)).toEqual(afterCommitSnapshot);
    expect(getScopeInvalidationGeneration(dest.db, TARGET_SCOPE)).toBe(afterCommitGeneration);
    expect(invalidations.length).toBe(invalidationsAfterCommit);
  });
});

// ---------------------------------------------------------------------------
// Static ownership seam check
// ---------------------------------------------------------------------------

const CORE_SRC = resolve(import.meta.dir, "../src");

function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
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

function analyzeSeamSource(source: string): string[] {
  const stripped = stripComments(source);
  const rules: Array<{ kind: string; regex: RegExp }> = [
    { kind: "write-gateway-identifier", regex: /\b(?:WriteGateway|writeGateway)\b/u },
    {
      kind: "sqlite-or-engine-identifier",
      regex: /\b(?:DatabaseHandle|CortexEngine|sqlite|SQLite)\b/u,
    },
    { kind: "db-method-call", regex: /\.(?:prepare|exec)\s*\(/u },
    {
      kind: "sql-keyword",
      regex: /\b(?:SELECT|INSERT|UPDATE|DELETE|PRAGMA|CREATE\s+TABLE)\b/u,
    },
    {
      kind: "db-module-import",
      regex: /\bfrom\s+["'][^"']*(?:sqlite|gateway|engine)[^"']*["']/u,
    },
  ];
  const violations: string[] = [];
  for (const rule of rules) {
    const match = rule.regex.exec(stripped);
    if (match !== null) violations.push(`${rule.kind}: ${match[0]}`);
  }
  return violations;
}

function statementsReferencing(source: string, needle: string): string[] {
  const stripped = stripComments(source);
  const results: string[] = [];
  const specifier = new RegExp(`["'][^"']*${needle}[^"']*["']`, "gu");
  for (const match of stripped.matchAll(specifier)) {
    const offset = match.index ?? 0;
    const start = stripped.lastIndexOf(";", offset) + 1;
    const nextSemicolon = stripped.indexOf(";", offset + match[0].length);
    const end = nextSemicolon < 0 ? stripped.length : nextSemicolon + 1;
    results.push(stripped.slice(start, end).trim());
  }
  return results;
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

function findIndexSeamExports(indexSource: string): string[] {
  const stripped = stripComments(indexSource);
  const seamStatements = statementsReferencing(stripped, "sync-bundle-seam");
  const violations: string[] = [];
  const importedSymbols = new Set<string>();
  for (const statement of seamStatements) {
    if (/\bexport\b/u.test(statement)) {
      violations.push(`direct-export: ${statement}`);
    }
    if (/\bimport\b/u.test(statement)) {
      for (const name of importedNamesFromStatement(statement)) importedSymbols.add(name);
    }
  }
  if (importedSymbols.size > 0) {
    for (const match of stripped.matchAll(/\bexport\s*\{[\s\S]*?\}/gu)) {
      const statement = match[0].trim();
      if (statement.includes("sync-bundle-seam")) continue;
      for (const exported of exportedNamesFromStatement(statement)) {
        if (importedSymbols.has(exported)) {
          violations.push(`indirect-export: ${statement}`);
        }
      }
    }
  }
  return violations;
}

function importsSeam(source: string, seamName = "sync-bundle-seam"): boolean {
  const stripped = stripComments(source);
  const specifier = new RegExp(
    `\\bfrom\\s+["'][^"']*${seamName}(?:\\.ts)?["']`,
    "u",
  );
  return specifier.test(stripped);
}

describe("p113-26 sync bundle seam static ownership", () => {
  test("seam file exists, is pure of SQLite/WriteGateway, imported by engine, and hidden from index.ts", () => {
    const seamPath = resolve(CORE_SRC, "internal/sync-bundle-seam.ts");
    expect(existsSync(seamPath)).toBe(true);
    const seamSource = readFileSync(seamPath, "utf8");
    expect(analyzeSeamSource(seamSource)).toEqual([]);

    const engineSource = readFileSync(resolve(CORE_SRC, "engine.ts"), "utf8");
    expect(importsSeam(engineSource)).toBe(true);

    const indexSource = readFileSync(resolve(CORE_SRC, "index.ts"), "utf8");
    expect(findIndexSeamExports(indexSource)).toEqual([]);
  });

  test("static detector controls reject injected gateway/SQL calls and seam re-exports", () => {
    const cleanSeam = [
      "export interface SeamBundleRow { id: string; scopeId: string }",
      "export function planRows(rows: readonly SeamBundleRow[]): SeamBundleRow[] {",
      "  return rows.filter((row) => row.id.length > 0 && row.scopeId.length > 0);",
      "}",
    ].join("\n");
    expect(analyzeSeamSource(cleanSeam)).toEqual([]);

    const dirtyGatewaySeam = [
      'import { WriteGateway } from "../gateway.ts";',
      "export function leak(gateway: WriteGateway, db: { prepare: (sql: string) => unknown }) {",
      '  db.prepare("SELECT * FROM scopes");',
      "  return gateway;",
      "}",
    ].join("\n");
    const gatewayHits = analyzeSeamSource(dirtyGatewaySeam);
    expect(gatewayHits.some((hit) => hit.startsWith("write-gateway-identifier"))).toBe(true);
    expect(gatewayHits.some((hit) => hit.startsWith("db-method-call"))).toBe(true);
    expect(gatewayHits.some((hit) => hit.startsWith("sql-keyword"))).toBe(true);
    expect(gatewayHits.some((hit) => hit.startsWith("db-module-import"))).toBe(true);

    const dirtySqlImport = 'import { DatabaseHandle } from "../sqlite.ts";\nexport const x = 1;\n';
    const sqlHits = analyzeSeamSource(dirtySqlImport);
    expect(sqlHits.some((hit) => hit.startsWith("sqlite-or-engine-identifier"))).toBe(true);
    expect(sqlHits.some((hit) => hit.startsWith("db-module-import"))).toBe(true);

    const cleanIndex = 'export * from "./types.ts";\nexport * from "./engine.ts";\n';
    expect(findIndexSeamExports(cleanIndex)).toEqual([]);

    const directExportIndex =
      'export * from "./internal/sync-bundle-seam.ts";\n';
    const directHits = findIndexSeamExports(directExportIndex);
    expect(directHits.some((hit) => hit.startsWith("direct-export"))).toBe(true);

    const indirectExportIndex = [
      'import { planRows } from "./internal/sync-bundle-seam.ts";',
      "export { planRows };",
    ].join("\n");
    const indirectHits = findIndexSeamExports(indirectExportIndex);
    expect(indirectHits.some((hit) => hit.startsWith("indirect-export"))).toBe(true);

    expect(importsSeam('import { planRows } from "./internal/sync-bundle-seam.ts";')).toBe(true);
    expect(importsSeam('import { planRows } from "./other-seam.ts";')).toBe(false);
  });
});
