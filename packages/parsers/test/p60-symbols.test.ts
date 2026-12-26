/**
 * Spec 24 §2/§7 — deterministic symbol projection precision and provenance.
 *
 * Pins:
 * 1. namespaced `code:file:` / `code:symbol:` entities;
 * 2. typed DEFINES / IMPORTS / strictly-resolved CALLS with exact provenance;
 * 3. local vs external imports and >=98% DEFINES/IMPORTS precision;
 * 4. >=95% precision on resolved CALLS, ambiguous names staying unresolved;
 * 5. comment/string masking, edit line-locator updates and byte-identical replay;
 * 6. per-file caps with explicit truncation counters.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { extractCodeGraph } from "../src/code-graph.ts";
import {
  codeEdgeId,
  codeEntityId,
  projectCodeGraphToRows,
  type CodeEdgeRow,
  type CodeGraphProjection,
} from "../src/p60-symbol-projection.ts";

const TS_HELPER = [
  "export function helper(value: number): number {", // 1
  "  return value + 1;", // 2
  "}", // 3
  "", // 4
  "export class Service {", // 5
  "  run(value: number): number {", // 6
  "    return helper(value);", // 7
  "  }", // 8
  "}", // 9
  "",
].join("\n");

const TS_APP = [
  'import { helper, Service } from "./helper";', // 1
  'import { readFileSync } from "node:fs";', // 2
  "", // 3
  "// helper(); ghost();", // 4
  "export function compute(path: string): number {", // 5
  "  const data = readFileSync(path);", // 6
  "  const svc = new Service();", // 7
  '  console.log("helper() ghost()");', // 8
  "  return helper(data.length);", // 9
  "}", // 10
  "",
].join("\n");

const PY_CONFIG = [
  "def parse(text):", // 1
  "    return text.strip()", // 2
  "",
].join("\n");

const PY_APP = [
  "from .config import parse", // 1
  "from pathlib import Path", // 2
  "", // 3
  '# parse("x")', // 4
  "def load(path):", // 5
  "    data = Path(path).read_text()", // 6
  '    doc = "parse(x)"', // 7
  "    return parse(data)", // 8
  "",
].join("\n");

const TS_AMBIGUOUS = [
  "export class A {", // 1
  "  run(): number {", // 2
  "    return 1;", // 3
  "  }", // 4
  "}", // 5
  "", // 6
  "export class B {", // 7
  "  run(): number {", // 8
  "    return 2;", // 9
  "  }", // 10
  "}", // 11
  "", // 12
  "export function invoke(worker: { run(): number }): number {", // 13
  "  return worker.run();", // 14
  "}", // 15
  "",
].join("\n");

const PY_AMBIGUOUS = [
  "class A:", // 1
  "    def run(self):", // 2
  "        return 1", // 3
  "", // 4
  "class B:", // 5
  "    def run(self):", // 6
  "        return 2", // 7
  "", // 8
  "def invoke(worker):", // 9
  "    return worker.run()", // 10
  "",
].join("\n");

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function options(
  filePath: string,
  source: string,
  overrides: Record<string, unknown> = {},
): Parameters<typeof projectCodeGraphToRows>[1] {
  return {
    scopeId: "scope:test",
    evidenceId: `ev:${filePath}`,
    filePath,
    gitRevision: "rev1",
    contentHash: sha(source),
    source,
    ...overrides,
  };
}

function projectTsHelper(): CodeGraphProjection {
  return projectCodeGraphToRows(
    extractCodeGraph(TS_HELPER, "src/helper.ts"),
    options("src/helper.ts", TS_HELPER),
  );
}

function projectTsApp(): CodeGraphProjection {
  return projectCodeGraphToRows(
    extractCodeGraph(TS_APP, "src/app.ts"),
    options("src/app.ts", TS_APP),
  );
}

function projectPyConfig(): CodeGraphProjection {
  return projectCodeGraphToRows(
    extractCodeGraph(PY_CONFIG, "src/config.py"),
    options("src/config.py", PY_CONFIG),
  );
}

function projectPyApp(): CodeGraphProjection {
  return projectCodeGraphToRows(
    extractCodeGraph(PY_APP, "src/app.py"),
    options("src/app.py", PY_APP),
  );
}

function keyOfEdge(edge: CodeEdgeRow): string {
  return `${edge.predicate}\u0000${edge.fromKey}\u0000${edge.toKey}\u0000${edge.startLine}`;
}

function precision(emitted: readonly CodeEdgeRow[], gold: ReadonlySet<string>): number {
  const emittedKeys = emitted.map(keyOfEdge);
  if (emittedKeys.length === 0) return 1;
  const truePositives = emittedKeys.filter((key) => gold.has(key)).length;
  return truePositives / emittedKeys.length;
}

function resolvedCalls(rows: readonly CodeGraphProjection[]): CodeEdgeRow[] {
  return rows.flatMap((row) =>
    row.edges.filter(
      (edge) => edge.predicate === "CALLS" && edge.resolutionStatus === "resolved",
    ),
  );
}

function unresolvedCalls(rows: readonly CodeGraphProjection[]): CodeEdgeRow[] {
  return rows.flatMap((row) =>
    row.edges.filter(
      (edge) => edge.predicate === "CALLS" && edge.resolutionStatus === "unresolved_candidate",
    ),
  );
}

describe("p60 symbol projection — namespaced entities and DEFINES", () => {
  test("emits code:file and qualified code:symbol entities with provenance", () => {
    const projection = projectTsHelper();
    const keys = projection.entities.map((entity) => entity.entityKey);
    expect(keys).toEqual([
      "code:file:src/helper.ts",
      "code:symbol:src/helper.ts#helper",
      "code:symbol:src/helper.ts#Service",
      "code:symbol:src/helper.ts#Service.run",
    ]);
    for (const key of keys) {
      expect(key.startsWith("code:file:") || key.startsWith("code:symbol:")).toBe(true);
    }

    const method = projection.entities.find((entity) => entity.entityKey.endsWith("#Service.run"))!;
    expect(method.entityKind).toBe("symbol");
    expect(method.symbolKind).toBe("method");
    expect(method.parentKey).toBe("code:symbol:src/helper.ts#Service");
    expect(method.startLine).toBe(6);
    expect(method.endLine).toBe(8);
    expect(method.quote).toBe("  run(value: number): number {".trim());
    expect(method.evidenceId).toBe("ev:src/helper.ts");
    expect(method.gitRevision).toBe("rev1");
    expect(method.contentHash).toBe(sha(TS_HELPER));
    expect(method.provenance.locator).toBe("src/helper.ts:6-8");

    const file = projection.entities.find((entity) => entity.entityKind === "file")!;
    expect(file.entityKey).toBe("code:file:src/helper.ts");
    expect(file.id).toBe(codeEntityId("scope:test", "code:file:src/helper.ts"));
  });

  test("DEFINES covers file -> symbol and class -> method deterministically", () => {
    const projection = projectTsHelper();
    const defines = projection.edges.filter((edge) => edge.predicate === "DEFINES");
    expect(defines.map(keyOfEdge)).toEqual([
      "DEFINES\u0000code:file:src/helper.ts\u0000code:symbol:src/helper.ts#helper\u00001",
      "DEFINES\u0000code:file:src/helper.ts\u0000code:symbol:src/helper.ts#Service\u00005",
      "DEFINES\u0000code:symbol:src/helper.ts#Service\u0000code:symbol:src/helper.ts#Service.run\u00006",
    ]);
    const ownsMethod = defines.find((edge) => edge.toKey.endsWith("#Service.run"))!;
    expect(ownsMethod.fromKey).toBe("code:symbol:src/helper.ts#Service");
    expect(ownsMethod.startLine).toBe(6);
    expect(ownsMethod.endLine).toBe(8);
    expect(ownsMethod.quote).toBe("  run(value: number): number {".trim());
    expect(ownsMethod.resolutionStatus).toBe("resolved");
    for (const edge of defines) {
      expect(edge.evidenceId).toBe("ev:src/helper.ts");
      expect(edge.filePath).toBe("src/helper.ts");
      expect(edge.gitRevision).toBe("rev1");
      expect(edge.provenance.scopeId).toBe("scope:test");
    }
  });
});

describe("p60 symbol projection — IMPORTS local vs external", () => {
  test("resolves local TypeScript modules and distinguishes external packages", () => {
    const helper = projectTsHelper();
    const app = projectTsApp();
    const imports = app.edges.filter((edge) => edge.predicate === "IMPORTS");
    expect(imports.map(keyOfEdge)).toEqual([
      "IMPORTS\u0000code:file:src/app.ts\u0000code:symbol:src/helper.ts#Service\u00001",
      "IMPORTS\u0000code:file:src/app.ts\u0000code:symbol:src/helper.ts#helper\u00001",
      "IMPORTS\u0000code:file:src/app.ts\u0000code:external:node:fs#readFileSync\u00002",
    ]);
    const localHelper = imports.find((edge) => edge.importedName === "helper")!;
    expect(localHelper.importKind).toBe("local");
    expect(localHelper.specifier).toBe("./helper");
    expect(localHelper.moduleKey).toBe("code:file:src/helper.ts");
    expect(localHelper.quote).toBe('import { helper, Service } from "./helper";');
    expect(localHelper.resolutionStatus).toBe("resolved");

    const external = imports.find((edge) => edge.specifier === "node:fs")!;
    expect(external.importKind).toBe("external");
    expect(external.moduleKey).toBe("code:external:node:fs");
    expect(external.toKey).toBe("code:external:node:fs#readFileSync");
    expect(external.quote).toBe('import { readFileSync } from "node:fs";');

    const helperEntityKeys = new Set(helper.entities.map((entity) => entity.entityKey));
    expect(helperEntityKeys.has(localHelper.toKey)).toBe(true);
    const helperDefines = precision(
      helper.edges.filter((edge) => edge.predicate === "DEFINES"),
      new Set([
        "DEFINES\u0000code:file:src/helper.ts\u0000code:symbol:src/helper.ts#helper\u00001",
        "DEFINES\u0000code:file:src/helper.ts\u0000code:symbol:src/helper.ts#Service\u00005",
        "DEFINES\u0000code:symbol:src/helper.ts#Service\u0000code:symbol:src/helper.ts#Service.run\u00006",
      ]),
    );
    const appDefines = precision(
      app.edges.filter((edge) => edge.predicate === "DEFINES"),
      new Set([
        "DEFINES\u0000code:file:src/app.ts\u0000code:symbol:src/app.ts#compute\u00005",
      ]),
    );
    const importPrecision = precision(
      [helper, app].flatMap((row) => row.edges.filter((edge) => edge.predicate === "IMPORTS")),
      new Set([
        "IMPORTS\u0000code:file:src/app.ts\u0000code:symbol:src/helper.ts#helper\u00001",
        "IMPORTS\u0000code:file:src/app.ts\u0000code:symbol:src/helper.ts#Service\u00001",
        "IMPORTS\u0000code:file:src/app.ts\u0000code:external:node:fs#readFileSync\u00002",
      ]),
    );
    expect(helperDefines).toBeGreaterThanOrEqual(0.98);
    expect(appDefines).toBeGreaterThanOrEqual(0.98);
    expect(importPrecision).toBeGreaterThanOrEqual(0.98);
  });

  test("resolves Python relative imports and external packages", () => {
    const config = projectPyConfig();
    const app = projectPyApp();
    const imports = app.edges.filter((edge) => edge.predicate === "IMPORTS");
    expect(imports.map(keyOfEdge)).toEqual([
      "IMPORTS\u0000code:file:src/app.py\u0000code:symbol:src/config.py#parse\u00001",
      "IMPORTS\u0000code:file:src/app.py\u0000code:external:pathlib#Path\u00002",
    ]);
    const local = imports.find((edge) => edge.specifier === ".config")!;
    expect(local.importKind).toBe("local");
    expect(local.moduleKey).toBe("code:file:src/config.py");
    expect(local.toKey).toBe("code:symbol:src/config.py#parse");
    expect(config.entities.map((entity) => entity.entityKey)).toContain(local.toKey);
    const external = imports.find((edge) => edge.specifier === "pathlib")!;
    expect(external.importKind).toBe("external");
    expect(external.toKey).toBe("code:external:pathlib#Path");
  });
});

describe("p60 symbol projection — strict CALLS resolution", () => {
  test("resolved TypeScript calls hit imported symbols and same-file definitions", () => {
    const helper = projectTsHelper();
    const app = projectTsApp();
    const resolved = resolvedCalls([helper, app]);
    expect(resolved.map(keyOfEdge)).toEqual([
      "CALLS\u0000code:symbol:src/helper.ts#Service.run\u0000code:symbol:src/helper.ts#helper\u00007",
      "CALLS\u0000code:symbol:src/app.ts#compute\u0000code:external:node:fs#readFileSync\u00006",
      "CALLS\u0000code:symbol:src/app.ts#compute\u0000code:symbol:src/helper.ts#Service\u00007",
      "CALLS\u0000code:symbol:src/app.ts#compute\u0000code:symbol:src/helper.ts#helper\u00009",
    ]);
    for (const edge of resolved) expect(edge.resolutionStatus).toBe("resolved");
    const readCall = resolved.find((edge) => edge.startLine === 6)!;
    expect(readCall.resolutionReason).toBe("imported_symbol");
    expect(readCall.quote).toBe("const data = readFileSync(path);");
    expect(readCall.provenance.locator).toBe("src/app.ts:6-6");

    const gold = new Set([
      "CALLS\u0000code:symbol:src/helper.ts#Service.run\u0000code:symbol:src/helper.ts#helper\u00007",
      "CALLS\u0000code:symbol:src/app.ts#compute\u0000code:external:node:fs#readFileSync\u00006",
      "CALLS\u0000code:symbol:src/app.ts#compute\u0000code:symbol:src/helper.ts#Service\u00007",
      "CALLS\u0000code:symbol:src/app.ts#compute\u0000code:symbol:src/helper.ts#helper\u00009",
    ]);
    expect(precision(resolved, gold)).toBeGreaterThanOrEqual(0.95);
  });

  test("resolved Python calls hit imported symbols and same-file definitions", () => {
    const config = projectPyConfig();
    const app = projectPyApp();
    const resolved = resolvedCalls([config, app]);
    expect(resolved.map(keyOfEdge)).toEqual([
      "CALLS\u0000code:symbol:src/app.py#load\u0000code:external:pathlib#Path\u00006",
      "CALLS\u0000code:symbol:src/app.py#load\u0000code:symbol:src/config.py#parse\u00008",
    ]);
    const parseCall = resolved.find((edge) => edge.startLine === 8)!;
    expect(parseCall.toKey).toBe("code:symbol:src/config.py#parse");
    expect(parseCall.resolutionReason).toBe("imported_symbol");
    expect(parseCall.quote).toBe("return parse(data)");
    expect(config.entities.map((entity) => entity.entityKey)).toContain(parseCall.toKey);

    const gold = new Set([
      "CALLS\u0000code:symbol:src/app.py#load\u0000code:external:pathlib#Path\u00006",
      "CALLS\u0000code:symbol:src/app.py#load\u0000code:symbol:src/config.py#parse\u00008",
    ]);
    expect(precision(resolved, gold)).toBeGreaterThanOrEqual(0.95);
  });

  test("ambiguous same-file names stay unresolved_candidate (TS and Python)", () => {
    const ts = projectCodeGraphToRows(
      extractCodeGraph(TS_AMBIGUOUS, "src/amb.ts"),
      options("src/amb.ts", TS_AMBIGUOUS),
    );
    const tsResolved = resolvedCalls([ts]);
    expect(tsResolved).toHaveLength(0);
    const tsUnresolved = unresolvedCalls([ts]);
    expect(tsUnresolved.length).toBeGreaterThan(0);
    for (const edge of tsUnresolved) {
      expect(edge.toKey).toBe("code:unresolved:src/amb.ts#run");
      expect(edge.resolutionReason).toBe("ambiguous_same_file_name");
      expect(edge.candidateKeys).toEqual([
        "code:symbol:src/amb.ts#A.run",
        "code:symbol:src/amb.ts#B.run",
      ]);
      expect(edge.startLine).toBeGreaterThanOrEqual(13);
    }

    const py = projectCodeGraphToRows(
      extractCodeGraph(PY_AMBIGUOUS, "src/amb.py"),
      options("src/amb.py", PY_AMBIGUOUS),
    );
    expect(resolvedCalls([py])).toHaveLength(0);
    const pyUnresolved = unresolvedCalls([py]);
    expect(pyUnresolved).toHaveLength(1);
    expect(pyUnresolved[0]!.toKey).toBe("code:unresolved:src/amb.py#run");
    expect(pyUnresolved[0]!.candidateKeys).toEqual([
      "code:symbol:src/amb.py#A.run",
      "code:symbol:src/amb.py#B.run",
    ]);
    expect(pyUnresolved[0]!.startLine).toBe(10);
  });

  test("external untyped receiver stays unresolved_candidate", () => {
    const source = [
      "import pathlib as pl", // 1
      "def load(p):", // 2
      "    return pl.Path(p)", // 3
      "",
    ].join("\n");
    const projection = projectCodeGraphToRows(
      extractCodeGraph(source, "src/ext.py"),
      options("src/ext.py", source),
    );
    const calls = projection.edges.filter((edge) => edge.predicate === "CALLS");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.resolutionStatus).toBe("unresolved_candidate");
    expect(calls[0]!.resolutionReason).toBe("external_untyped_receiver");
    expect(calls[0]!.toKey).toBe("code:external:pathlib#Path");
    expect(resolvedCalls([projection])).toHaveLength(0);
  });
});

describe("p60 symbol projection — masking, replay, edits and caps", () => {
  test("comments and strings never create phantom symbols or calls", () => {
    const projection = projectTsApp();
    const names = projection.entities.map((entity) => entity.name);
    expect(names).not.toContain("ghost");
    expect(projection.edges.some((edge) => edge.toKey.includes("ghost"))).toBe(false);
    const callLines = projection.edges
      .filter((edge) => edge.predicate === "CALLS")
      .map((edge) => edge.startLine);
    expect(callLines).toEqual([6, 7, 9]);
    expect(resolvedCalls([projection])).toHaveLength(3);
  });

  test("replay is byte-identical and edge/entity ids use canonical SHA-256", () => {
    const parsed = extractCodeGraph(TS_APP, "src/app.ts");
    const opts = options("src/app.ts", TS_APP);
    const first = projectCodeGraphToRows(parsed, opts);
    const second = projectCodeGraphToRows(parsed, opts);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));

    for (const edge of first.edges) {
      expect(edge.id).toMatch(/^[0-9a-f]{64}$/);
      expect(edge.id).toBe(
        sha(
          JSON.stringify([
            edge.scopeId,
            edge.predicate,
            edge.fromKey,
            edge.toKey,
            edge.locator,
          ]),
        ),
      );
      expect(edge.id).toBe(
        codeEdgeId({
          scopeId: edge.scopeId,
          predicate: edge.predicate,
          fromKey: edge.fromKey,
          toKey: edge.toKey,
          locator: edge.locator,
        }),
      );
    }
    for (const entity of first.entities) {
      expect(entity.id).toBe(codeEntityId("scope:test", entity.entityKey));
    }

    // Re-ingest with a new evidence/revision/content hash keeps the same IDs
    // for the same scope/predicate/from/to/locator tuple.
    const reingested = projectCodeGraphToRows(
      parsed,
      options("src/app.ts", TS_APP, {
        evidenceId: "ev:reingest",
        gitRevision: "rev2",
        contentHash: sha("other"),
      }),
    );
    expect(reingested.edges.map((edge) => edge.id)).toEqual(first.edges.map((edge) => edge.id));
    expect(reingested.entities.map((entity) => entity.id)).toEqual(
      first.entities.map((entity) => entity.id),
    );
    expect(reingested.edges[0]!.evidenceId).toBe("ev:reingest");
    expect(reingested.edges[0]!.gitRevision).toBe("rev2");

    const otherScope = projectCodeGraphToRows(parsed, options("src/app.ts", TS_APP, { scopeId: "scope:other" }));
    expect(otherScope.edges.map((edge) => edge.id)).not.toEqual(first.edges.map((edge) => edge.id));
  });

  test("file edit updates line locators while entity identity survives", () => {
    const beforeSource = [
      "export function helper(value: number): number {", // 1
      "  return value + 1;", // 2
      "}", // 3
      "export function caller(): number {", // 4
      "  return helper(1);", // 5
      "}", // 6
      "",
    ].join("\n");
    const afterSource = [
      "// new header line 1", // 1
      "// new header line 2", // 2
      "export function helper(value: number): number {", // 3
      "  return value + 1;", // 4
      "}", // 5
      "export function caller(): number {", // 6
      "  return helper(1);", // 7
      "}", // 8
      "",
    ].join("\n");
    const before = projectCodeGraphToRows(
      extractCodeGraph(beforeSource, "src/edit.ts"),
      options("src/edit.ts", beforeSource, { gitRevision: "revA", contentHash: sha(beforeSource) }),
    );
    const after = projectCodeGraphToRows(
      extractCodeGraph(afterSource, "src/edit.ts"),
      options("src/edit.ts", afterSource, { gitRevision: "revB", contentHash: sha(afterSource) }),
    );

    expect(after.entities.map((entity) => entity.entityKey)).toEqual(
      before.entities.map((entity) => entity.entityKey),
    );
    expect(after.entities.map((entity) => entity.id)).toEqual(
      before.entities.map((entity) => entity.id),
    );
    const helperBefore = before.entities.find((entity) => entity.name === "helper")!;
    const helperAfter = after.entities.find((entity) => entity.name === "helper")!;
    expect(helperBefore.startLine).toBe(1);
    expect(helperAfter.startLine).toBe(3);
    expect(helperAfter.provenance.locator).toBe("src/edit.ts:3-5");
    expect(helperAfter.quote).toBe("export function helper(value: number): number {");

    const callBefore = before.edges.find((edge) => edge.predicate === "CALLS")!;
    const callAfter = after.edges.find((edge) => edge.predicate === "CALLS")!;
    expect(callBefore.startLine).toBe(5);
    expect(callAfter.startLine).toBe(7);
    expect(callAfter.locator).toBe("src/edit.ts:7-7");
    expect(callAfter.quote).toBe("return helper(1);");
    expect(callAfter.id).not.toBe(callBefore.id);
    expect(after.edges.some((edge) => edge.locator === "src/edit.ts:5-5")).toBe(false);
    expect(after.edges.every((edge) => edge.gitRevision === "revB")).toBe(true);
    expect(after.edges.every((edge) => edge.evidenceId === "ev:src/edit.ts")).toBe(true);
  });

  test("caps truncate symbols and edges with explicit counters", () => {
    const parsed = extractCodeGraph(TS_HELPER, "src/helper.ts");
    const symbolCapped = projectCodeGraphToRows(
      parsed,
      options("src/helper.ts", TS_HELPER, { maxSymbolsPerFile: 2 }),
    );
    expect(symbolCapped.entities.map((entity) => entity.entityKey)).toEqual([
      "code:file:src/helper.ts",
      "code:symbol:src/helper.ts#helper",
      "code:symbol:src/helper.ts#Service",
    ]);
    expect(symbolCapped.truncation.symbolsDiscovered).toBe(3);
    expect(symbolCapped.truncation.symbolsEmitted).toBe(2);
    expect(symbolCapped.truncation.symbolsTruncated).toBe(1);
    expect(symbolCapped.truncation.edgesTruncatedBySymbolCap).toBe(2);
    expect(symbolCapped.truncation.edgesTruncatedByEdgeCap).toBe(0);
    expect(symbolCapped.truncation.edgesEmitted).toBe(2);
    expect(symbolCapped.truncated).toBe(true);

    const edgeCapped = projectCodeGraphToRows(
      parsed,
      options("src/helper.ts", TS_HELPER, { maxEdgesPerFile: 2 }),
    );
    expect(edgeCapped.edges).toHaveLength(2);
    expect(edgeCapped.edges.every((edge) => edge.predicate === "DEFINES")).toBe(true);
    expect(edgeCapped.truncation.edgesDiscovered).toBe(4);
    expect(edgeCapped.truncation.edgesEmitted).toBe(2);
    expect(edgeCapped.truncation.edgesTruncated).toBe(2);
    expect(edgeCapped.truncation.edgesTruncatedByEdgeCap).toBe(2);
    expect(edgeCapped.truncated).toBe(true);

    const replay = projectCodeGraphToRows(
      parsed,
      options("src/helper.ts", TS_HELPER, { maxEdgesPerFile: 2 }),
    );
    expect(JSON.stringify(replay)).toBe(JSON.stringify(edgeCapped));

    const noSymbols = projectCodeGraphToRows(
      parsed,
      options("src/helper.ts", TS_HELPER, { maxSymbols: 0 }),
    );
    expect(noSymbols.entities).toHaveLength(1);
    expect(noSymbols.entities[0]!.entityKind).toBe("file");
    expect(noSymbols.truncation.symbolsTruncated).toBe(3);
    expect(noSymbols.edges).toHaveLength(0);
  });
});
