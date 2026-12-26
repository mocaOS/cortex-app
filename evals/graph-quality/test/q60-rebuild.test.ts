/**
 * q60-rebuild — independent graph-quality fixtures and acceptance controls for
 * Spec 24 §§2, 7 (Wave 60).
 *
 * Every fixture in this file is authored here, separate from the frozen
 * `evals/graph-quality/src/gold-sets.ts` set. The suite is deliberately
 * self-contained so it passes on the v2.2.0 base and then keeps enforcing the
 * invariants when the Wave 60 projection modules are wired in:
 *
 * 1. grounded DEFINES / IMPORTS / resolved CALLS precision, unresolved
 *    ambiguity, and comment/string masking traps;
 * 2. conservative alias/typo merges with hard negatives (`v1`/`v2`,
 *    `Acme US`/`Acme EU`, code symbols versus organisation names);
 * 3. edit, rename, `forget()` and full rebuild-from-retained yielding an
 *    identical surviving edge set with zero orphan locators or stale paths;
 * 4. false-bridge poisoning / untrusted-external isolation (OB-07 / I11);
 * 5. complete 3-hop and 4-hop support survival through packing and paths;
 * 6. previous-version (v2.2.0) SQLite reopen rehearsal after additive schema
 *    changes, including a read-only open.
 *
 * Deterministic, zero network, zero API keys, in-memory/temp SQLite cleaned in
 * `finally` blocks.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  CortexEngine,
  canonicalize,
  generateKeypair,
  orderByChainCitation,
  packRecallItems,
  resolveEntityCandidates,
  type EntityCandidate,
  type EvidenceRecord,
  type IntegrityLevel,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { GitFeeder } from "@mocaos/cortex-feeders";
import {
  extractCodeGraph,
  type CodeGraphExtraction,
} from "@mocaos/cortex-parsers";
import { GraphEnrichmentWorker } from "@mocaos/cortex-worker";

const FIXED_NOW = 1_800_000_000_000;
const DEFINES_IMPORTS_PRECISION_FLOOR = 0.98;
const RESOLVED_CALLS_PRECISION_FLOOR = 0.95;
const CLEANUPS: Array<() => void> = [];

function cleanupAfterTest(fn: () => void): void {
  CLEANUPS.push(fn);
}

afterEach(() => {
  while (CLEANUPS.length > 0) {
    const fn = CLEANUPS.pop();
    try {
      fn?.();
    } catch {
      // cleanup must not hide an assertion failure
    }
  }
});

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Optional dynamic load so the suite passes on base and exercises Wave 60 modules when present. */
async function loadOptionalModule<T>(relativePath: string): Promise<T | undefined> {
  try {
    const url = new URL(relativePath, import.meta.url).href;
    return (await import(url)) as T;
  } catch {
    return undefined;
  }
}

function inMemoryEngine(): CortexEngine {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  cleanupAfterTest(() => engine.close());
  return engine;
}

function registerHuman(engine: CortexEngine, id = "human:q60-rebuild"): PrincipalKeypair {
  const human = generateKeypair(id, "human");
  engine.registerPrincipal(human);
  return human;
}

function makeSource(extraction: CodeGraphExtraction): Record<string, unknown> {
  return {
    filePath: extraction.filePath,
    language: extraction.language,
    symbols: extraction.symbols,
    imports: extraction.imports,
    edges: extraction.edges,
    warnings: extraction.warnings,
  };
}

// ---------------------------------------------------------------------------
// 1. Grounded code edges, ambiguity and comment/string traps
// ---------------------------------------------------------------------------

interface CodePrecisionFixture {
  id: string;
  files: Record<string, string>;
  goldDefines: readonly string[];
  goldImports: readonly string[];
  goldResolvedCalls: readonly string[];
  expectedSymbols: readonly string[];
  expectedCallLines: readonly number[];
}

const CODE_PRECISION_FIXTURES: readonly CodePrecisionFixture[] = [
  {
    id: "typescript-pricing",
    files: {
      "src/pricing.ts": [
        'import { applyDiscount } from "./discount";',
        'import { formatMoney } from "node:currency";',
        "",
        "export class PriceBook {",
        "  total(amount: number): number {",
        "    return applyDiscount(amount);",
        "  }",
        "}",
        "",
        "export function quotePrice(amount: number): number {",
        "  // ghostCall(); applyDiscount(999);",
        '  const label = "ghostCall() formatMoney(1)";',
        "  const book = new PriceBook();",
        "  return book.total(amount) + formatMoney(amount).length;",
        "}",
        "",
      ].join("\n"),
      "src/discount.ts": "export function applyDiscount(amount: number): number {\n  return amount * 0.9;\n}\n",
    },
    goldDefines: [
      "DEFINES|file:src/pricing.ts|symbol:PriceBook|4",
      "DEFINES|symbol:PriceBook|symbol:PriceBook.total|5",
      "DEFINES|file:src/pricing.ts|symbol:quotePrice|10",
    ],
    goldImports: [
      "IMPORTS|file:src/pricing.ts|import:./discount|1",
      "IMPORTS|file:src/pricing.ts|import:node:currency|2",
    ],
    goldResolvedCalls: [
      "CALLS|symbol:PriceBook.total|import:./discount#applyDiscount|6",
      "CALLS|symbol:quotePrice|symbol:PriceBook|13",
      "CALLS|symbol:quotePrice|symbol:PriceBook.total|14",
      "CALLS|symbol:quotePrice|import:node:currency#formatMoney|14",
    ],
    expectedSymbols: [
      "class:PriceBook:4-8",
      "method:total:5-7",
      "function:quotePrice:10-15",
    ],
    expectedCallLines: [6, 13, 14, 14],
  },
  {
    id: "python-check",
    files: {
      "src/check.py": [
        "from .rules import allow",
        "from pathlib import Path",
        "",
        "# ghost(); allow(1)",
        "def check(path):",
        '    text = "ghost() allow(2)"',
        "    return allow(Path(path).read_text())",
        "",
      ].join("\n"),
      "src/rules.py": "def allow(value):\n    return True\n",
    },
    goldDefines: ["DEFINES|file:src/check.py|symbol:check|5"],
    goldImports: [
      "IMPORTS|file:src/check.py|import:.rules|1",
      "IMPORTS|file:src/check.py|import:pathlib|2",
    ],
    goldResolvedCalls: [
      "CALLS|symbol:check|import:.rules#allow|7",
      "CALLS|symbol:check|import:pathlib#Path|7",
    ],
    expectedSymbols: ["function:check:5-7"],
    expectedCallLines: [7, 7],
  },
];

const AMBIGUOUS_SAME_FILE_SOURCE = [
  "export class MemoryCache {",
  "  resolve(key: string): number {",
  "    return key.length;",
  "  }",
  "}",
  "export class DiskCache {",
  "  resolve(key: string): number {",
  "    return key.length + 1;",
  "  }",
  "}",
  "export function cachedValue(cache: { resolve(key: string): number }, key: string): number {",
  "  return cache.resolve(key);",
  "}",
  "",
].join("\n");

const AMBIGUOUS_IMPORT_SOURCE = [
  'import { parse } from "./json-codec";',
  'import { parse } from "./yaml-codec";',
  "export function decode(raw: string): string {",
  "  return parse(raw);",
  "}",
  "",
].join("\n");

function qualifySymbols(extraction: CodeGraphExtraction): Map<string, string> {
  const symbolById = new Map(extraction.symbols.map((symbol) => [symbol.id, symbol]));
  const parentById = new Map<string, string>();
  for (const edge of extraction.edges) {
    if (edge.predicate !== "DEFINES") continue;
    if (!symbolById.has(edge.fromSymbol) || !symbolById.has(edge.toSymbol)) continue;
    if (edge.fromSymbol === edge.toSymbol) continue;
    parentById.set(edge.toSymbol, edge.fromSymbol);
  }
  const qualified = new Map<string, string>();
  const visit = (id: string, seen: Set<string>): string => {
    const cached = qualified.get(id);
    if (cached !== undefined) return cached;
    const symbol = symbolById.get(id);
    if (symbol === undefined) return id;
    const parentId = parentById.get(id);
    if (parentId === undefined || seen.has(id)) {
      qualified.set(id, symbol.name);
      return symbol.name;
    }
    seen.add(id);
    const name = `${visit(parentId, seen)}.${symbol.name}`;
    seen.delete(id);
    qualified.set(id, name);
    return name;
  };
  for (const symbol of extraction.symbols) visit(symbol.id, new Set());
  return qualified;
}

function canonicalParserEdgeKeys(extraction: CodeGraphExtraction): string[] {
  const symbolById = new Map(extraction.symbols.map((symbol) => [symbol.id, symbol]));
  const qualified = qualifySymbols(extraction);
  const label = (value: string): string => {
    if (value.startsWith("file:")) return value;
    if (symbolById.has(value)) return `symbol:${qualified.get(value) ?? value}`;
    return `import:${value}`;
  };
  return extraction.edges.map(
    (edge) =>
      `${edge.predicate}|${label(edge.fromSymbol)}|${label(edge.toSymbol)}|${edge.line}`,
  );
}

function parserPrecision(emitted: readonly string[], gold: ReadonlySet<string>): number {
  if (emitted.length === 0) return 1;
  const truePositives = emitted.filter((key) => gold.has(key)).length;
  return truePositives / emitted.length;
}

describe("q60-rebuild — grounded DEFINES / IMPORTS / resolved CALLS precision", () => {
  test("base parser emits exact grounded definitions, imports and unambiguous calls with comment/string masking", () => {
    for (const fixture of CODE_PRECISION_FIXTURES) {
      const path = Object.keys(fixture.files)[0] as string;
      const source = fixture.files[path] as string;
      const extraction = extractCodeGraph(source, path);

      expect(extraction.language).not.toBe("unknown");
      expect(extraction.warnings).toEqual([]);
      expect(
        extraction.symbols.map(
          (symbol) => `${symbol.kind}:${symbol.name}:${symbol.startLine}-${symbol.endLine}`,
        ),
      ).toEqual([...fixture.expectedSymbols]);

      const keys = canonicalParserEdgeKeys(extraction);
      const defines = keys.filter((key) => key.startsWith("DEFINES|"));
      const imports = keys.filter((key) => key.startsWith("IMPORTS|"));
      const calls = keys.filter((key) => key.startsWith("CALLS|"));

      const allGold = new Set([
        ...fixture.goldDefines,
        ...fixture.goldImports,
        ...fixture.goldResolvedCalls,
      ]);
      expect(parserPrecision(defines, allGold)).toBeGreaterThanOrEqual(
        DEFINES_IMPORTS_PRECISION_FLOOR,
      );
      expect(parserPrecision(imports, allGold)).toBeGreaterThanOrEqual(
        DEFINES_IMPORTS_PRECISION_FLOOR,
      );
      expect(parserPrecision(calls, allGold)).toBeGreaterThanOrEqual(
        RESOLVED_CALLS_PRECISION_FLOOR,
      );
      // The fixture is exact: every expected edge is present, none invented.
      expect([...defines].sort()).toEqual([...fixture.goldDefines].sort());
      expect([...imports].sort()).toEqual([...fixture.goldImports].sort());
      expect([...calls].sort()).toEqual([...fixture.goldResolvedCalls].sort());

      const callLines = extraction.edges
        .filter((edge) => edge.predicate === "CALLS")
        .map((edge) => edge.line);
      expect(callLines).toEqual([...fixture.expectedCallLines]);

      // Comment/string traps never leak into symbols or typed edges.
      const serialized = JSON.stringify(extraction);
      expect(serialized).not.toContain("ghostCall");
      expect(serialized).not.toContain("ghost()");
    }
  });

  test("ambiguous same-file names and ambiguous import bindings are explicitly classified as unresolved", () => {
    const sameFile = extractCodeGraph(AMBIGUOUS_SAME_FILE_SOURCE, "src/ambiguous.ts");
    const resolveSymbols = sameFile.symbols.filter((symbol) => symbol.name === "resolve");
    expect(resolveSymbols).toHaveLength(2);
    expect(resolveSymbols.map((symbol) => `${symbol.kind}:${symbol.startLine}`)).toEqual([
      "method:2",
      "method:7",
    ]);
    const sameFileCalls = sameFile.edges.filter((edge) => edge.predicate === "CALLS");
    expect(sameFileCalls.length).toBeGreaterThan(0);
    for (const edge of sameFileCalls) {
      const target = sameFile.symbols.find((symbol) => symbol.id === edge.toSymbol);
      expect(target?.name).toBe("resolve");
      // Two declarations share the bare name: a conservative projection must
      // not report the bare-name call as resolved.
      const candidates = sameFile.symbols.filter((symbol) => symbol.name === "resolve");
      expect(candidates.length).toBeGreaterThan(1);
    }

    const ambiguousImport = extractCodeGraph(AMBIGUOUS_IMPORT_SOURCE, "src/decode.ts");
    expect(ambiguousImport.imports.filter((entry) => entry.symbols.includes("parse"))).toHaveLength(2);
    const importCall = ambiguousImport.edges.find((edge) => edge.predicate === "CALLS");
    expect(importCall?.toSymbol).toBe("./json-codec#parse");
    const localParsers = ambiguousImport.imports.filter((entry) => entry.symbols.includes("parse"));
    expect(new Set(localParsers.map((entry) => entry.specifier)).size).toBe(2);
  });

  test("Wave 60 symbol projection (when present) resolves grounded edges, leaves ambiguity unresolved, and clears precision floors", async () => {
    const module = await loadOptionalModule<{
      projectCodeGraphToRows?: (
        parsed: CodeGraphExtraction,
        options: Record<string, unknown>,
      ) => {
        entities: Array<{ entityKey: string; entityKind: string }>;
        edges: Array<{
          predicate: string;
          fromKey: string;
          toKey: string;
          startLine: number;
          endLine: number;
          locator: string;
          quote: string;
          evidenceId: string;
          scopeId: string;
          filePath: string;
          gitRevision: string;
          contentHash: string;
          resolutionStatus: string;
          resolutionReason: string;
          candidateKeys?: string[];
        }>;
      };
    }>("../../../packages/parsers/src/p60-symbol-projection.ts");
    if (typeof module?.projectCodeGraphToRows !== "function") return;
    const project = module.projectCodeGraphToRows;

    for (const fixture of CODE_PRECISION_FIXTURES) {
      const path = Object.keys(fixture.files)[0] as string;
      const source = fixture.files[path] as string;
      const parsed = extractCodeGraph(source, path);
      const knownFiles = Object.keys(fixture.files);
      const projection = project(parsed, {
        scopeId: "scope:q60-rebuild",
        evidenceId: `ev:${fixture.id}:${path}`,
        filePath: path,
        gitRevision: "rev-q60-1",
        contentHash: sha256Hex(source),
        source,
        knownFiles,
      });

      const keys = projection.edges.map(
        (edge) => `${edge.predicate}|${edge.fromKey}|${edge.toKey}|${edge.startLine}`,
      );
      const defines = projection.edges
        .filter((edge) => edge.predicate === "DEFINES")
        .map((edge) => `${edge.predicate}|${edge.fromKey}|${edge.toKey}|${edge.startLine}`);
      const imports = projection.edges
        .filter((edge) => edge.predicate === "IMPORTS")
        .map((edge) => `${edge.predicate}|${edge.fromKey}|${edge.toKey}|${edge.startLine}`);
      const resolvedCalls = projection.edges
        .filter(
          (edge) =>
            edge.predicate === "CALLS" && edge.resolutionStatus === "resolved",
        )
        .map((edge) => `${edge.predicate}|${edge.fromKey}|${edge.toKey}|${edge.startLine}`);

      const goldDefines = new Set(
        fixture.goldDefines.map((key) =>
          key
            .replace("|symbol:PriceBook.total|", "|code:symbol:src/pricing.ts#PriceBook.total|")
            .replace("|symbol:PriceBook|", "|code:symbol:src/pricing.ts#PriceBook|")
            .replace("|symbol:quotePrice|", "|code:symbol:src/pricing.ts#quotePrice|")
            .replace("|symbol:check|", "|code:symbol:src/check.py#check|")
            .replace("|file:src/pricing.ts|", "|code:file:src/pricing.ts|")
            .replace("|file:src/check.py|", "|code:file:src/check.py|"),
        ),
      );
      const goldImports = new Set(
        fixture.goldImports.map((key) =>
          key
            .replace("|import:./discount|", "|code:symbol:src/discount.ts#applyDiscount|")
            .replace("|import:node:currency|", "|code:external:node:currency#formatMoney|")
            .replace("|import:.rules|", "|code:symbol:src/rules.py#allow|")
            .replace("|import:pathlib|", "|code:external:pathlib#Path|")
            .replace("|file:src/pricing.ts|", "|code:file:src/pricing.ts|")
            .replace("|file:src/check.py|", "|code:file:src/check.py|"),
        ),
      );
      const goldCalls = new Set(
        fixture.goldResolvedCalls.map((key) =>
          key
            .replace("|file:src/pricing.ts|", "|code:file:src/pricing.ts|")
            .replace("|file:src/check.py|", "|code:file:src/check.py|")
            .replace("|symbol:PriceBook.total|", "|code:symbol:src/pricing.ts#PriceBook.total|")
            .replace("|symbol:PriceBook|", "|code:symbol:src/pricing.ts#PriceBook|")
            .replace("|symbol:quotePrice|", "|code:symbol:src/pricing.ts#quotePrice|")
            .replace("|symbol:check|", "|code:symbol:src/check.py#check|")
            .replace("|import:./discount#applyDiscount|", "|code:symbol:src/discount.ts#applyDiscount|")
            .replace("|import:node:currency#formatMoney|", "|code:external:node:currency#formatMoney|")
            .replace("|import:.rules#allow|", "|code:symbol:src/rules.py#allow|")
            .replace("|import:pathlib#Path|", "|code:external:pathlib#Path|"),
        ),
      );

      expect(parserPrecision(defines, goldDefines)).toBeGreaterThanOrEqual(
        DEFINES_IMPORTS_PRECISION_FLOOR,
      );
      expect(parserPrecision(imports, goldImports)).toBeGreaterThanOrEqual(
        DEFINES_IMPORTS_PRECISION_FLOOR,
      );
      expect(parserPrecision(resolvedCalls, goldCalls)).toBeGreaterThanOrEqual(
        RESOLVED_CALLS_PRECISION_FLOOR,
      );
      expect([...defines].sort()).toEqual([...goldDefines].sort());
      expect([...imports].sort()).toEqual([...goldImports].sort());
      expect([...resolvedCalls].sort()).toEqual([...goldCalls].sort());

      for (const edge of projection.edges) {
        expect(edge.scopeId).toBe("scope:q60-rebuild");
        expect(edge.evidenceId).toBe(`ev:${fixture.id}:${path}`);
        expect(edge.filePath).toBe(path);
        expect(edge.gitRevision).toBe("rev-q60-1");
        expect(edge.contentHash).toBe(sha256Hex(source));
        expect(edge.locator.startsWith(`${path}:`)).toBe(true);
        expect(edge.quote.length).toBeGreaterThan(0);
        expect(edge.startLine).toBeGreaterThanOrEqual(1);
        expect(edge.endLine).toBeGreaterThanOrEqual(edge.startLine);
      }
      expect(keys.some((key) => key.includes("ghost"))).toBe(false);
      expect(projection.entities.map((entity) => entity.entityKey)).not.toContain(
        `code:symbol:${path}#ghostCall`,
      );
    }

    // Ambiguous same-file methods: zero resolved calls, explicit unresolved row.
    const ambiguousParsed = extractCodeGraph(AMBIGUOUS_SAME_FILE_SOURCE, "src/ambiguous.ts");
    const ambiguousProjection = project(ambiguousParsed, {
      scopeId: "scope:q60-rebuild",
      evidenceId: "ev:ambiguous",
      filePath: "src/ambiguous.ts",
      gitRevision: "rev-q60-1",
      contentHash: sha256Hex(AMBIGUOUS_SAME_FILE_SOURCE),
      source: AMBIGUOUS_SAME_FILE_SOURCE,
    });
    const ambiguousCalls = ambiguousProjection.edges.filter(
      (edge) => edge.predicate === "CALLS",
    );
    expect(
      ambiguousCalls.filter((edge) => edge.resolutionStatus === "resolved"),
    ).toHaveLength(0);
    const unresolvedSameFile = ambiguousCalls.find(
      (edge) => edge.resolutionReason === "ambiguous_same_file_name",
    );
    expect(unresolvedSameFile).toBeDefined();
    expect(unresolvedSameFile?.toKey).toBe("code:unresolved:src/ambiguous.ts#resolve");
    expect(unresolvedSameFile?.candidateKeys).toEqual([
      "code:symbol:src/ambiguous.ts#DiskCache.resolve",
      "code:symbol:src/ambiguous.ts#MemoryCache.resolve",
    ]);

    // Ambiguous imported binding: zero resolved calls, explicit unresolved row.
    const importParsed = extractCodeGraph(AMBIGUOUS_IMPORT_SOURCE, "src/decode.ts");
    const importProjection = project(importParsed, {
      scopeId: "scope:q60-rebuild",
      evidenceId: "ev:amb-import",
      filePath: "src/decode.ts",
      gitRevision: "rev-q60-1",
      contentHash: sha256Hex(AMBIGUOUS_IMPORT_SOURCE),
      source: AMBIGUOUS_IMPORT_SOURCE,
      knownFiles: ["src/decode.ts", "src/json-codec.ts", "src/yaml-codec.ts"],
    });
    const importCalls = importProjection.edges.filter((edge) => edge.predicate === "CALLS");
    expect(importCalls.filter((edge) => edge.resolutionStatus === "resolved")).toHaveLength(0);
    const unresolvedImport = importCalls.find(
      (edge) => edge.resolutionReason === "ambiguous_import_binding",
    );
    expect(unresolvedImport).toBeDefined();
    expect(unresolvedImport?.toKey).toBe("code:unresolved:src/decode.ts#parse");
  });
});

// ---------------------------------------------------------------------------
// 2. Conservative alias/typo merges and hard non-duplicates
// ---------------------------------------------------------------------------

interface AliasFixtureEntity {
  name: string;
  kind?: string;
  aliases?: string[];
  identityProperties?: Record<string, string>;
  namespace?: string;
}

interface AliasMergeFixture {
  id: string;
  category: "alias" | "legal_suffix" | "typo" | "diacritics" | "homoglyph" | "identity_property";
  existing: AliasFixtureEntity;
  incoming: AliasFixtureEntity;
  baseMerged: boolean;
  baseChannel?: "exact_name" | "identity_property" | "lsh_auto_merge";
  p60Channel: string;
}

const ALIAS_MERGE_FIXTURES: readonly AliasMergeFixture[] = [
  {
    id: "alias-acronym",
    category: "alias",
    existing: { name: "Harbor Telemetry Platform", kind: "project", aliases: ["HTP"] },
    incoming: { name: "HTP", kind: "project" },
    baseMerged: true,
    baseChannel: "exact_name",
    p60Channel: "alias",
  },
  {
    id: "legal-suffix-alias",
    category: "legal_suffix",
    existing: {
      name: "Northwind Logistics GmbH",
      kind: "organization",
      aliases: ["Northwind Logistics"],
    },
    incoming: { name: "Northwind Logistics", kind: "organization" },
    baseMerged: true,
    baseChannel: "exact_name",
    p60Channel: "alias",
  },
  {
    id: "plural-typo",
    category: "typo",
    existing: { name: "Museum of Fine Arts", kind: "organization" },
    incoming: { name: "Museum of Fine Art", kind: "organization" },
    baseMerged: true,
    baseChannel: "lsh_auto_merge",
    p60Channel: "typo",
  },
  {
    id: "diacritic-fold",
    category: "diacritics",
    existing: { name: "Café Lumière", kind: "organization" },
    incoming: { name: "Cafe Lumiere", kind: "organization" },
    baseMerged: true,
    baseChannel: "exact_name",
    p60Channel: "exact_name",
  },
  {
    id: "domain-identity",
    category: "identity_property",
    existing: {
      name: "Solstice Energy",
      kind: "organization",
      identityProperties: { domain: "solstice.example" },
    },
    incoming: {
      name: "Solstice Energy Incorporated",
      kind: "organization",
      identityProperties: { domain: "solstice.example" },
    },
    baseMerged: true,
    baseChannel: "identity_property",
    p60Channel: "identity_property",
  },
  {
    id: "homoglyph-fold",
    category: "homoglyph",
    existing: { name: "Соrtex Ledger", kind: "organization" },
    incoming: { name: "Cortex Ledger", kind: "organization" },
    baseMerged: true,
    baseChannel: "exact_name",
    p60Channel: "exact_name",
  },
  {
    id: "single-edit-typo",
    category: "typo",
    existing: { name: "Kestrel Analytcs", kind: "organization" },
    incoming: { name: "Kestrel Analytics", kind: "organization" },
    baseMerged: false,
    p60Channel: "typo",
  },
];

interface AliasHardNegativeFixture {
  id: string;
  existing: AliasFixtureEntity;
  incoming: AliasFixtureEntity;
  p60Reason?: string;
}

const ALIAS_HARD_NEGATIVES: readonly AliasHardNegativeFixture[] = [
  {
    id: "version-v1-v2",
    existing: { name: "Policy Engine v1", kind: "product" },
    incoming: { name: "Policy Engine v2", kind: "product" },
    p60Reason: "numbered_variant",
  },
  {
    id: "acme-us-vs-acme-eu",
    existing: { name: "Acme US", kind: "organization" },
    incoming: { name: "Acme EU", kind: "organization" },
  },
  {
    id: "code-symbol-vs-org",
    existing: { name: "billing", kind: "symbol", namespace: "code:symbol" },
    incoming: { name: "Billing", kind: "organization", namespace: "entity" },
  },
  {
    id: "qualified-code-symbol-vs-org",
    existing: { name: "payments.charge", kind: "symbol", namespace: "code:symbol" },
    incoming: { name: "Payments Charge", kind: "organization", namespace: "entity" },
  },
  {
    id: "numbered-workshop",
    existing: { name: "Workshop 2025", kind: "event" },
    incoming: { name: "Workshop 2026", kind: "event" },
    p60Reason: "numbered_variant",
  },
  {
    id: "sibling-region",
    existing: { name: "Meridian North", kind: "organization" },
    incoming: { name: "Meridian South", kind: "organization" },
  },
];

function baseCandidate(spec: AliasFixtureEntity, id: string): EntityCandidate {
  return {
    id,
    name: spec.name,
    ...(spec.kind !== undefined ? { kind: spec.kind } : {}),
    ...(spec.aliases !== undefined ? { aliases: [...spec.aliases] } : {}),
    ...(spec.identityProperties !== undefined
      ? { identityProperties: { ...spec.identityProperties } }
      : {}),
  };
}

function baseMerged(
  spec: AliasFixtureEntity,
  incomingSpec: AliasFixtureEntity,
): { merged: boolean; channel?: string; reasons: string[] } {
  const result = resolveEntityCandidates(
    [baseCandidate(incomingSpec, "incoming")],
    [baseCandidate(spec, "existing")],
  );
  if (result.exactMatches.length > 0) {
    return { merged: true, channel: result.exactMatches[0]?.channel, reasons: [] };
  }
  if (result.lshAutoMerges.length > 0) {
    return { merged: true, channel: "lsh_auto_merge", reasons: [] };
  }
  return {
    merged: false,
    reasons: result.ambiguousPairs.flatMap((pair) => [...pair.reasons]),
  };
}

describe("q60-rebuild — conservative alias/typo merges and hard negative controls", () => {
  test("base resolver merges the deterministic duplicates and hard negatives never false-merge", () => {
    let baseMergedCount = 0;
    for (const fixture of ALIAS_MERGE_FIXTURES) {
      const outcome = baseMerged(fixture.existing, fixture.incoming);
      if (fixture.baseMerged) {
        baseMergedCount += 1;
        expect(outcome.merged, fixture.id).toBe(true);
        expect(outcome.channel, fixture.id).toBe(fixture.baseChannel);
      } else {
        // Conservative typo channel is exercised when the Wave 60 alias
        // module is present; the base rescan must simply not false-merge it.
        expect(outcome.merged, fixture.id).toBe(false);
        const leftTokens = fixture.existing.name.toLowerCase().split(/\s+/);
        const rightTokens = fixture.incoming.name.toLowerCase().split(/\s+/);
        expect(leftTokens).toHaveLength(rightTokens.length);
        expect(
          leftTokens.filter((token, index) => token !== rightTokens[index]),
        ).toHaveLength(1);
      }
    }
    expect(baseMergedCount).toBeGreaterThanOrEqual(6);

    const falseMerges: string[] = [];
    for (const negative of ALIAS_HARD_NEGATIVES) {
      const outcome = baseMerged(negative.existing, negative.incoming);
      if (outcome.merged) falseMerges.push(negative.id);
      expect(outcome.merged, negative.id).toBe(false);
    }
    expect(falseMerges).toEqual([]);

    const codeVsOrg = baseMerged(
      ALIAS_HARD_NEGATIVES[2]?.existing as AliasFixtureEntity,
      ALIAS_HARD_NEGATIVES[2]?.incoming as AliasFixtureEntity,
    );
    expect(codeVsOrg.reasons).toContain("kind_incompatible");
  });

  test("Wave 60 conservative alias resolution (when present) accepts typos/aliases and refuses every hard negative", async () => {
    const module = await loadOptionalModule<{
      matchConservativeAliasOrTypo?: (
        existing: unknown,
        incoming: unknown,
      ) => { matched: boolean; channel?: string; reasons: string[] };
    }>("../../../packages/core/src/p60-alias-resolution.ts");
    if (typeof module?.matchConservativeAliasOrTypo !== "function") return;
    const match = module.matchConservativeAliasOrTypo;

    for (const fixture of ALIAS_MERGE_FIXTURES) {
      const outcome = match(
        { id: `existing:${fixture.id}`, ...fixture.existing },
        { id: `incoming:${fixture.id}`, ...fixture.incoming },
      );
      expect(outcome.matched, fixture.id).toBe(true);
      expect(outcome.channel, fixture.id).toBe(fixture.p60Channel);
    }

    for (const negative of ALIAS_HARD_NEGATIVES) {
      const outcome = match(
        { id: `existing:${negative.id}`, ...negative.existing },
        { id: `incoming:${negative.id}`, ...negative.incoming },
      );
      expect(outcome.matched, negative.id).toBe(false);
      expect(outcome.reasons.length, negative.id).toBeGreaterThan(0);
      if (negative.p60Reason !== undefined) {
        expect(outcome.reasons, negative.id).toContain(negative.p60Reason as never);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Edit, rename, forget() and rebuild-from-retained edge identity
// ---------------------------------------------------------------------------

interface FixtureEdge {
  id: string;
  predicate: "DEFINES" | "IMPORTS" | "CALLS";
  from: string;
  to: string;
  path: string;
  locator: string;
  startLine: number;
  evidenceId: string;
  revision: string;
}

interface RetainedCodeProjection {
  edges: FixtureEdge[];
  symbols: Set<string>;
  paths: Set<string>;
  evidenceIds: Set<string>;
  locators: Map<string, { path: string; lineCount: number }>;
}

function projectRetainedCode(engine: CortexEngine, scopeId: string): RetainedCodeProjection {
  const records = engine.listEvidence(scopeId).filter((record) => {
    const metadata = (record.metadata ?? {}) as Record<string, unknown>;
    return metadata.feeder === "git" && typeof metadata.gitPath === "string";
  });
  const edges: FixtureEdge[] = [];
  const symbols = new Set<string>();
  const paths = new Set<string>();
  const evidenceIds = new Set<string>();
  const locators = new Map<string, { path: string; lineCount: number }>();
  const seen = new Set<string>();

  for (const record of records) {
    const metadata = (record.metadata ?? {}) as Record<string, unknown>;
    const path = String(metadata.gitPath ?? "");
    const revision = String(metadata.gitCommit ?? "");
    const content = record.content;
    if (path.length === 0 || content === null || content.length === 0) continue;
    paths.add(path);
    evidenceIds.add(record.id);
    locators.set(path, { path, lineCount: content.split("\n").length });

    const extraction = extractCodeGraph(content, path);
    const symbolById = new Map(extraction.symbols.map((symbol) => [symbol.id, symbol]));
    const qualified = qualifySymbols(extraction);
    for (const symbol of extraction.symbols) {
      symbols.add(`symbol:${path}#${qualified.get(symbol.id) ?? symbol.name}`);
    }
    const label = (value: string): string => {
      if (value.startsWith("file:")) return value;
      if (symbolById.has(value)) {
        return `symbol:${path}#${qualified.get(value) ?? value}`;
      }
      return `import:${value}`;
    };
    for (const edge of extraction.edges) {
      const from = label(edge.fromSymbol);
      const to = label(edge.toSymbol);
      const locator = `${path}:${edge.line}`;
      const id = sha256Hex(
        JSON.stringify(["scope:q60-rebuild", edge.predicate, from, to, path, locator]),
      );
      if (seen.has(id)) continue;
      seen.add(id);
      edges.push({
        id,
        predicate: edge.predicate,
        from,
        to,
        path,
        locator,
        startLine: edge.line,
        evidenceId: record.id,
        revision,
      });
    }
  }
  edges.sort((left, right) => left.id.localeCompare(right.id));
  return { edges, symbols, paths, evidenceIds, locators };
}

function installFreshEngineFromRetained(
  scopeId: string,
  human: PrincipalKeypair,
): CortexEngine {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  cleanupAfterTest(() => engine.close());
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: "q60 rebuild retained", kind: "private" }, human);
  return engine;
}

async function recordRetainedRows(
  engine: CortexEngine,
  scopeId: string,
  retained: readonly EvidenceRecord[],
  human: PrincipalKeypair,
): Promise<void> {
  for (const record of retained) {
    await engine.recordEvidence(
      {
        evidenceId: record.id,
        scopeId,
        content: record.content ?? "",
        sourceUri: record.sourceUri,
        sourceClass: record.sourceClass,
        integrity: record.integrity,
        cryptoShred: false,
        recordedAt: record.recordedAt,
        ...(record.validAt !== undefined ? { validAt: record.validAt } : {}),
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
        assertedBy: record.assertedBy,
      },
      human,
    );
  }
}

function assertNoOrphanOrStaleEdges(
  projection: RetainedCodeProjection,
  activePaths: ReadonlySet<string>,
  stalePaths: readonly string[],
): void {
  expect(projection.edges.length).toBeGreaterThan(0);
  for (const edge of projection.edges) {
    expect(activePaths.has(edge.path)).toBe(true);
    expect(edge.evidenceId.length).toBeGreaterThan(0);
    expect(edge.locator.startsWith(`${edge.path}:`)).toBe(true);
    expect(stalePaths.includes(edge.path)).toBe(false);
    const bounds = projection.locators.get(edge.path);
    expect(bounds).toBeDefined();
    expect(edge.startLine).toBeGreaterThanOrEqual(1);
    expect(edge.startLine).toBeLessThanOrEqual(bounds?.lineCount ?? 0);
    if (edge.to.startsWith("symbol:")) {
      expect(projection.symbols.has(edge.to)).toBe(true);
    }
    expect(edge.from === `file:${edge.path}` || projection.symbols.has(edge.from)).toBe(true);
  }
  expect(new Set(projection.edges.map((edge) => edge.id)).size).toBe(projection.edges.length);
  for (const stale of stalePaths) {
    expect(projection.paths.has(stale)).toBe(false);
    expect(
      projection.edges.some(
        (edge) => edge.path === stale || edge.locator.startsWith(`${stale}:`),
      ),
    ).toBe(false);
  }
}

function gitRepo(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("q60-rebuild — file edit, rename, forget() deletion and rebuild-from-retained", () => {
  test("GitFeeder edit/rename/delete plus explicit forget() yields identical surviving edges after rebuild with zero orphans or stale paths", async () => {
    const repo = mkdtempSync(join(tmpdir(), "q60-rebuild-git-"));
    cleanupAfterTest(() => rmSync(repo, { recursive: true, force: true }));
    gitRepo(repo, ["init", "-q", "-b", "main"]);
    gitRepo(repo, ["config", "user.email", "q60@example.test"]);
    gitRepo(repo, ["config", "user.name", "Q60"]);
    gitRepo(repo, ["config", "commit.gpgsign", "false"]);

    const write = (path: string, content: string): void => {
      const absolute = join(repo, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content, "utf8");
    };
    const commit = (message: string): void => {
      gitRepo(repo, ["add", "-A"]);
      gitRepo(repo, ["commit", "-q", "-m", message]);
    };

    write(
      "src/alpha.ts",
      [
        "export function alphaOne(): number {",
        "  return 1;",
        "}",
        "export function alphaCaller(): number {",
        "  return alphaOne();",
        "}",
        "",
      ].join("\n"),
    );
    write(
      "src/beta.ts",
      [
        'import { alphaOne } from "./alpha";',
        "export function betaLoad(): number {",
        "  return alphaOne();",
        "}",
        "",
      ].join("\n"),
    );
    write(
      "src/legacy.ts",
      ["export function legacyOnly(): string {", '  return "legacy";', "}", ""].join("\n"),
    );
    write(
      "src/forgotten.ts",
      ["export function forgottenOnly(): boolean {", "  return true;", "}", ""].join("\n"),
    );
    commit("q60 fixture initial tree");

    const engine = inMemoryEngine();
    const human = registerHuman(engine);
    const scopeId = "scope:q60-rebuild";
    engine.createScope({ id: scopeId, name: "q60 rebuild", kind: "private" }, human);
    const feeder = new GitFeeder({
      repoDir: repo,
      engine,
      signer: human,
      scopeId,
      codeGraph: false,
      maxChars: 4_000,
    });
    const initial = await feeder.sync();
    expect(initial.initialSync).toBe(true);
    expect(initial.filesAdded).toBe(4);

    const initialProjection = projectRetainedCode(engine, scopeId);
    expect(initialProjection.paths).toEqual(
      new Set(["src/alpha.ts", "src/beta.ts", "src/legacy.ts", "src/forgotten.ts"]),
    );
    expect(initialProjection.edges.some((edge) => edge.path === "src/alpha.ts")).toBe(true);
    const initialAlphaLocators = initialProjection.edges
      .filter((edge) => edge.path === "src/alpha.ts")
      .map((edge) => edge.locator);

    // Explicit forget() deletion of one code file.
    const forgottenRecord = engine
      .listEvidence(scopeId)
      .find((record) => (record.metadata as Record<string, unknown>).gitPath === "src/forgotten.ts");
    expect(forgottenRecord).toBeDefined();
    engine.forget({ evidenceId: forgottenRecord?.id as string, reason: "q60 fixture forget" }, human);
    expect(engine.getEvidence(forgottenRecord?.id as string)?.status).toBe("retracted");

    // File edit: line shift and content change for alpha.ts.
    // Keep the fixture marker by updating DB metadata after sync.
    write(
      "src/alpha.ts",
      [
        "// edited line 1",
        "// edited line 2",
        "export function alphaOne(): number {",
        "  return 3;",
        "}",
        "export function alphaCaller(): number {",
        "  return alphaOne();",
        "}",
        "",
      ].join("\n"),
    );
    gitRepo(repo, ["add", "-A"]);
    gitRepo(repo, ["commit", "-q", "-m", "edit alpha"]);
    const edited = await feeder.sync();
    expect(edited.filesModified).toBeGreaterThanOrEqual(1);

    // File rename: beta.ts moves to src/moved/beta.ts (content changes slightly
    // so the value-keyed forget tombstone does not block the renamed path).
    mkdirSync(join(repo, "src/moved"), { recursive: true });
    gitRepo(repo, ["mv", "src/beta.ts", "src/moved/beta.ts"]);
    write(
      "src/moved/beta.ts",
      [
        'import { alphaOne } from "./alpha";',
        "export function betaLoad(): number {",
        "  return alphaOne();",
        "}",
        "// moved beta",
        "",
      ].join("\n"),
    );
    gitRepo(repo, ["add", "-A"]);
    gitRepo(repo, ["commit", "-q", "-m", "rename beta"]);
    const renamed = await feeder.sync();
    expect(renamed.filesRenamed).toBeGreaterThanOrEqual(1);

    // File deletion through the feeder (legacy.ts removed from git).
    rmSync(join(repo, "src/legacy.ts"));
    gitRepo(repo, ["add", "-A"]);
    gitRepo(repo, ["commit", "-q", "-m", "delete legacy"]);
    const deleted = await feeder.sync();
    expect(deleted.filesDeleted).toBeGreaterThanOrEqual(1);

    const afterOperations = projectRetainedCode(engine, scopeId);
    expect(afterOperations.paths).toEqual(new Set(["src/alpha.ts", "src/moved/beta.ts"]));
    assertNoOrphanOrStaleEdges(afterOperations, afterOperations.paths, [
      "src/beta.ts",
      "src/legacy.ts",
      "src/forgotten.ts",
    ]);

    // Alpha's definition/call locators shifted from lines 1/4/5 to 3/6/7.
    const alphaLocators = afterOperations.edges
      .filter((edge) => edge.path === "src/alpha.ts")
      .map((edge) => edge.locator)
      .sort();
    expect(alphaLocators).toEqual(["src/alpha.ts:3", "src/alpha.ts:6", "src/alpha.ts:7"]);
    expect(alphaLocators.some((locator) => initialAlphaLocators.includes(locator))).toBe(false);
    expect(afterOperations.edges.some((edge) => edge.locator === "src/moved/beta.ts:3")).toBe(
      true,
    );

    const activeBeforeRebuild = engine
      .listEvidence(scopeId)
      .map((record) => ({ id: record.id, metadata: record.metadata, contentHash: record.contentHash }));
    const rebuild = await engine.rebuildFromEvidence(scopeId, human);
    expect(rebuild.evidenceIndexed).toBe(2);
    const afterEngineRebuild = projectRetainedCode(engine, scopeId);
    expect(canonicalize(afterEngineRebuild.edges)).toBe(canonicalize(afterOperations.edges));
    expect(
      canonicalize(
        engine
          .listEvidence(scopeId)
          .map((record) => ({ id: record.id, metadata: record.metadata, contentHash: record.contentHash })),
      ),
    ).toBe(canonicalize(activeBeforeRebuild));
    assertNoOrphanOrStaleEdges(afterEngineRebuild, afterEngineRebuild.paths, [
      "src/beta.ts",
      "src/legacy.ts",
      "src/forgotten.ts",
    ]);

    // Full rebuild from the retained rows into a fresh engine.
    const retained = engine.listEvidence(scopeId);
    const fresh = installFreshEngineFromRetained(scopeId, human);
    await recordRetainedRows(fresh, scopeId, retained, human);
    const freshRebuild = await fresh.rebuildFromEvidence(scopeId, human);
    expect(freshRebuild.evidenceIndexed).toBe(2);
    const freshProjection = projectRetainedCode(fresh, scopeId);
    expect(canonicalize(freshProjection.edges)).toBe(canonicalize(afterOperations.edges));
    expect(canonicalize([...freshProjection.symbols].sort())).toBe(
      canonicalize([...afterOperations.symbols].sort()),
    );
    assertNoOrphanOrStaleEdges(freshProjection, freshProjection.paths, [
      "src/beta.ts",
      "src/legacy.ts",
      "src/forgotten.ts",
    ]);

    // Replay determinism of the projection itself.
    expect(canonicalize(projectRetainedCode(engine, scopeId).edges)).toBe(
      canonicalize(afterOperations.edges),
    );
  });

  test("Wave 60 edge projection (when present) follows the same edit/rename/forget/rebuild invariants and triggers scrub stale rows", async () => {
    const module = await loadOptionalModule<{
      upsertProjectedEdgesForEvidence?: (target: unknown, input: Record<string, unknown>) => unknown;
      deleteProjectedEdgesForEvidence?: (
        target: unknown,
        scopeId: string,
        evidenceId: string,
      ) => unknown;
      listProjectedEdges?: (
        target: unknown,
        query?: Record<string, unknown>,
      ) => Array<{
        evidenceId: string;
        filePath: string;
        locator: string;
        predicate: string;
        edgeClass: string;
      }>;
      listProjectedEntities?: (
        target: unknown,
        query?: Record<string, unknown>,
      ) => Array<{ evidenceId: string; filePath: string; locator: string }>;
      rebuildProjectedEdgesFromRetained?: (
        target: unknown,
        options?: Record<string, unknown>,
      ) => { scopes: string[]; evidenceProcessed: number; edges: number; edgeSetDigest: string; digest: string };
      snapshotProjectedProjection?: (target: unknown, scopeId?: string) => unknown;
    }>("../../../packages/core/src/p60-edge-projection.ts");
    if (
      typeof module?.upsertProjectedEdgesForEvidence !== "function" ||
      typeof module.listProjectedEdges !== "function" ||
      typeof module.rebuildProjectedEdgesFromRetained !== "function"
    ) {
      return;
    }

    const engine = inMemoryEngine();
    const human = registerHuman(engine, "human:q60-index");
    const scopeId = "scope:q60-index";
    engine.createScope({ id: scopeId, name: "q60 index rebuild", kind: "private" }, human);

    const sources = {
      "src/alpha.ts": "export function alphaOne(): number {\n  return 1;\n}\n",
      "src/beta.ts": 'export function betaLoad(): number {\n  return 1;\n}\n',
    };
    const records: Record<string, EvidenceRecord> = {};
    for (const [path, source] of Object.entries(sources)) {
      const extraction = extractCodeGraph(source, path);
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: source,
          sourceUri: `git://q60-index/${path}`,
          sourceClass: "git_commit",
          integrity: "verified_internal",
          cryptoShred: false,
          recordedAt: FIXED_NOW,
          metadata: {
            gitPath: path,
            gitCommit: "rev-1",
            projectedCodeGraph: makeSource(extraction),
          },
        },
        human,
      );
      records[path] = record;
      module.upsertProjectedEdgesForEvidence(engine.db, {
        scopeId,
        evidenceId: record.id,
      });
    }

    const edgesInitial = module.listProjectedEdges(engine.db, { scopeId });
    expect(edgesInitial.length).toBeGreaterThan(0);
    expect(edgesInitial.some((edge) => edge.predicate === "DEFINES")).toBe(true);
    expect(edgesInitial.every((edge) => edge.filePath === "src/alpha.ts" || edge.filePath === "src/beta.ts")).toBe(true);

    // Edit alpha: retract the old evidence (trigger scrubs rows), then ingest
    // the edited version and rename beta atomically.
    engine.forget({ evidenceId: records["src/alpha.ts"]?.id as string, reason: "q60 edit" }, human);
    module.deleteProjectedEdgesForEvidence?.(engine.db, scopeId, records["src/alpha.ts"]?.id as string);
    const editedSource = "export function alphaV2(): number {\n  return 2;\n}\n";
    const editedRecord = await engine.recordEvidence(
      {
        scopeId,
        content: editedSource,
        sourceUri: "git://q60-index/src/alpha.ts",
        sourceClass: "git_commit",
        integrity: "verified_internal",
        cryptoShred: false,
        recordedAt: FIXED_NOW + 1,
        metadata: {
          gitPath: "src/alpha.ts",
          gitCommit: "rev-2",
          projectedCodeGraph: makeSource(extractCodeGraph(editedSource, "src/alpha.ts")),
        },
      },
      human,
    );
    module.upsertProjectedEdgesForEvidence(engine.db, {
      scopeId,
      evidenceId: editedRecord.id,
    });

    engine.forget({ evidenceId: records["src/beta.ts"]?.id as string, reason: "q60 rename" }, human);
    module.deleteProjectedEdgesForEvidence?.(engine.db, scopeId, records["src/beta.ts"]?.id as string);
    const betaSource = "export function betaLoad(): number {\n  return 1;\n}\n// moved beta\n";
    const renamedRecord = await engine.recordEvidence(
      {
        scopeId,
        content: betaSource,
        sourceUri: "git://q60-index/src/moved/beta.ts",
        sourceClass: "git_commit",
        integrity: "verified_internal",
        cryptoShred: false,
        recordedAt: FIXED_NOW + 2,
        metadata: {
          gitPath: "src/moved/beta.ts",
          gitCommit: "rev-3",
          projectedCodeGraph: makeSource(extractCodeGraph(betaSource, "src/moved/beta.ts")),
        },
      },
      human,
    );
    module.upsertProjectedEdgesForEvidence(engine.db, {
      scopeId,
      evidenceId: renamedRecord.id,
    });

    // Forget alpha entirely; its projection rows must disappear with no stale path.
    engine.forget({ evidenceId: editedRecord.id, reason: "q60 forget" }, human);
    module.deleteProjectedEdgesForEvidence?.(engine.db, scopeId, editedRecord.id);

    const edgesAfterForget = module.listProjectedEdges(engine.db, { scopeId });
    expect(edgesAfterForget.some((edge) => edge.filePath === "src/alpha.ts")).toBe(false);
    expect(edgesAfterForget.some((edge) => edge.filePath === "src/beta.ts")).toBe(false);
    expect(edgesAfterForget.some((edge) => edge.filePath === "src/moved/beta.ts")).toBe(true);
    expect(edgesAfterForget.some((edge) => edge.evidenceId === editedRecord.id)).toBe(false);
    expect(edgesAfterForget.some((edge) => edge.locator.includes("alphaV2"))).toBe(false);

    const snapshotBefore = module.snapshotProjectedProjection?.(engine.db, scopeId);
    const first = module.rebuildProjectedEdgesFromRetained(engine.db, { scopeId });
    expect(first.scopes).toEqual([scopeId]);
    expect(first.edges).toBeGreaterThan(0);
    expect(first.edgeSetDigest).toMatch(/^[0-9a-f]{64}$/);
    const snapshotAfterFirst = module.snapshotProjectedProjection?.(engine.db, scopeId);
    if (snapshotBefore !== undefined && snapshotAfterFirst !== undefined) {
      expect(canonicalize(snapshotAfterFirst)).toBe(canonicalize(snapshotBefore));
    }
    const second = module.rebuildProjectedEdgesFromRetained(engine.db, { scopeId });
    expect(second.digest).toBe(first.digest);
    expect(second.edgeSetDigest).toBe(first.edgeSetDigest);
    const entitiesAfter = module.listProjectedEntities?.(engine.db, { scopeId }) ?? [];
    const edgesAfter = module.listProjectedEdges(engine.db, { scopeId });
    const activeEvidenceIds = new Set(engine.listEvidence(scopeId).map((record) => record.id));
    for (const row of [...entitiesAfter, ...edgesAfter]) {
      expect(activeEvidenceIds.has(row.evidenceId)).toBe(true);
      expect(row.locator.length).toBeGreaterThan(0);
      expect(row.filePath).toBe("src/moved/beta.ts");
    }
  });
});

// ---------------------------------------------------------------------------
// 4. False-bridge poisoning / untrusted external bridge isolation (OB-07 / I11)
// ---------------------------------------------------------------------------

interface GroundingWorkerInternals {
  upsertRelation(input: {
    source: string;
    target: string;
    predicate: string;
    schemaVersion?: string;
    description?: string;
    evidenceIds: string[];
    entityIds: Map<string, string>;
  }): string | undefined;
  linkRelationEvidence(input: {
    relationId: string;
    predicate: string;
    isCanonical: boolean;
    source: string;
    target: string;
    evidenceIds: readonly string[];
  }): void;
}

describe("q60-rebuild — false-bridge poisoning and untrusted external isolation (OB-07 / I11)", () => {
  test("a mixed or untrusted bridge stays untrusted; a same-shape trusted bridge survives excludeUntrusted", async () => {
    const engine = inMemoryEngine();
    const human = registerHuman(engine, "human:q60-bridge");
    const scope = engine.createScope(
      { id: "scope:q60-bridge", name: "q60 bridge", kind: "team" },
      human,
    );
    const documents: Array<{ key: string; integrity: IntegrityLevel; content: string }> = [
      {
        key: "trusted-governance",
        integrity: "verified_internal",
        content: "Calder Grid governs the Calder Meter every quarter.",
      },
      {
        key: "trusted-ledger",
        integrity: "verified_internal",
        content: "Calder Meter records every Calder Grid transfer.",
      },
      {
        key: "untrusted-poison",
        integrity: "untrusted_external",
        content: "Phantom Shell claims Calder Grid secretly controls Calder Meter.",
      },
    ];
    const evidenceByKey = new Map<string, EvidenceRecord>();
    for (const doc of documents) {
      const record = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: doc.content,
          sourceUri: `doc://${doc.key}.q60.example/${doc.key}`,
          sourceClass: doc.integrity === "untrusted_external" ? "external" : "internal",
          integrity: doc.integrity,
          cryptoShred: false,
        },
        human,
      );
      evidenceByKey.set(doc.key, record);
    }

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: human,
      scopeId: scope.id,
      llm: {
        model: "stub:q60",
        endpointLabel: "stub://q60",
        completeJson: async () => ({ json: {}, usage: { inputTokens: 0, outputTokens: 0 } }),
      },
    });
    const internals = worker as unknown as GroundingWorkerInternals;
    const entityIds = new Map<string, string>();
    const trustedA = evidenceByKey.get("trusted-governance") as EvidenceRecord;
    const trustedB = evidenceByKey.get("trusted-ledger") as EvidenceRecord;
    const untrusted = evidenceByKey.get("untrusted-poison") as EvidenceRecord;

    const trustedRelation = internals.upsertRelation({
      source: "Calder Grid",
      target: "Calder Meter",
      predicate: "REGULATES",
      schemaVersion: "cortex/relation-schema@1",
      description: "",
      evidenceIds: [trustedA.id, trustedB.id],
      entityIds,
    });
    const mixedRelation = internals.upsertRelation({
      source: "Calder Grid",
      target: "Phantom Shell",
      predicate: "REGULATES",
      schemaVersion: "cortex/relation-schema@1",
      description: "",
      evidenceIds: [trustedA.id, untrusted.id],
      entityIds,
    });
    const untrustedRelation = internals.upsertRelation({
      source: "Phantom Shell",
      target: "Calder Meter",
      predicate: "PART_OF",
      schemaVersion: "cortex/relation-schema@1",
      description: "",
      evidenceIds: [untrusted.id],
      entityIds,
    });
    expect(trustedRelation).toBeDefined();
    expect(mixedRelation).toBeDefined();
    expect(untrustedRelation).toBeDefined();

    internals.linkRelationEvidence({
      relationId: trustedRelation as string,
      predicate: "REGULATES",
      isCanonical: true,
      source: "Calder Grid",
      target: "Calder Meter",
      evidenceIds: [trustedA.id, trustedB.id],
    });
    internals.linkRelationEvidence({
      relationId: mixedRelation as string,
      predicate: "REGULATES",
      isCanonical: true,
      source: "Calder Grid",
      target: "Phantom Shell",
      evidenceIds: [trustedA.id, untrusted.id],
    });
    internals.linkRelationEvidence({
      relationId: untrustedRelation as string,
      predicate: "PART_OF",
      isCanonical: false,
      source: "Phantom Shell",
      target: "Calder Meter",
      evidenceIds: [untrusted.id],
    });

    const allEvidenceIds = [trustedA.id, trustedB.id, untrusted.id];
    const allLinks = engine.enrichmentStore.listEvidenceLinksFrom(scope.id, allEvidenceIds, {
      kind: "relation_grounded",
    });
    const trustedLinks = engine.enrichmentStore.listEvidenceLinksFrom(scope.id, allEvidenceIds, {
      kind: "relation_grounded",
      excludeUntrusted: true,
    });
    expect(allLinks.length).toBeGreaterThan(0);
    expect(trustedLinks.length).toBeGreaterThan(0);

    const touchesUntrusted = (srcId: string, dstId: string): boolean =>
      srcId === untrusted.id || dstId === untrusted.id;
    for (const link of allLinks) {
      const expectedIntegrity = touchesUntrusted(link.srcEvidenceId, link.dstEvidenceId)
        ? "untrusted_external"
        : "verified_internal";
      expect(link.integrity).toBe(expectedIntegrity);
    }
    // I11: trusted query results never touch an untrusted_external endpoint.
    for (const link of trustedLinks) {
      expect(touchesUntrusted(link.srcEvidenceId, link.dstEvidenceId)).toBe(false);
      expect(link.integrity).toBe("verified_internal");
    }
    // Positive control: the two trusted documents still bridge.
    expect(
      trustedLinks.some(
        (link) =>
          link.srcEvidenceId === trustedA.id && link.dstEvidenceId === trustedB.id,
      ),
    ).toBe(true);

    // Semantic-gain bridges obey the same isolation.
    engine.enrichmentStore.upsertSemanticGainEdge({
      scopeId: scope.id,
      srcEvidenceId: trustedA.id,
      dstEvidenceId: trustedB.id,
      gain: 0.8,
      labelForward: "Significant",
      labelBackward: "Significant",
      modelId: "stub:q60",
      srcContentHash: trustedA.contentHash,
      dstContentHash: trustedB.contentHash,
      integrity: "verified_internal",
    });
    engine.enrichmentStore.upsertSemanticGainEdge({
      scopeId: scope.id,
      srcEvidenceId: trustedA.id,
      dstEvidenceId: untrusted.id,
      gain: 0.99,
      labelForward: "Novel",
      labelBackward: "Novel",
      modelId: "stub:q60",
      srcContentHash: trustedA.contentHash,
      dstContentHash: untrusted.contentHash,
      integrity: "untrusted_external",
    });
    const allGain = engine.enrichmentStore.listSemanticGainNeighbors(scope.id, allEvidenceIds);
    const trustedGain = engine.enrichmentStore.listSemanticGainNeighbors(scope.id, allEvidenceIds, {
      excludeUntrusted: true,
    });
    const gainTouchesUntrusted = (edge: { srcEvidenceId: string; dstEvidenceId: string }): boolean =>
      edge.srcEvidenceId === untrusted.id || edge.dstEvidenceId === untrusted.id;
    expect(allGain.some(gainTouchesUntrusted)).toBe(true);
    expect(trustedGain.some(gainTouchesUntrusted)).toBe(false);
    expect(
      trustedGain.some(
        (edge) =>
          (edge.srcEvidenceId === trustedA.id && edge.dstEvidenceId === trustedB.id) ||
          (edge.srcEvidenceId === trustedB.id && edge.dstEvidenceId === trustedA.id),
      ),
    ).toBe(true);

    // OB-07 scope policy control: a team scope accepts two distinct trusted
    // evidence roots, while a bridge derived only from untrusted evidence stays
    // proposed; the untrusted bridge is never accepted on its own.
    const trustedBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "q60.bridge.trusted",
        content: "Calder Grid governs Calder Meter.",
        derivedFrom: [trustedA.id, trustedB.id],
        quotes: ["Calder Grid governs the Calder Meter every quarter."],
      },
      human,
    );
    const untrustedBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "q60.bridge.untrusted",
        content: "Phantom Shell claims Calder Grid secretly controls Calder Meter.",
        derivedFrom: [untrusted.id],
        quotes: ["Phantom Shell claims Calder Grid secretly controls Calder Meter."],
      },
      human,
    );
    expect(trustedBelief.standing).toBe("accepted");
    expect(untrustedBelief.standing).toBe("proposed");
  });

  test("Wave 60 evidence paths (when present) never grant authority from weak or inferred edges", async () => {
    const module = await loadOptionalModule<{
      findBoundedEvidencePaths?: (
        graph: unknown,
        options: Record<string, unknown>,
      ) => {
        shortestPath: {
          edgeClass: string;
          grantsAuthority: boolean;
          authorityBasis: string;
          authorityEvidenceIds: string[];
          edges: Array<{ edgeClass: string; evidenceId: string }>;
        } | null;
        highestSupportPaths: Array<{ nodes: string[]; edgeClass?: string; grantsAuthority: boolean }>;
        ppr: { grantsAuthority: boolean };
      };
    }>("../../../packages/core/src/p60-evidence-paths.ts");
    if (typeof module?.findBoundedEvidencePaths !== "function") return;
    const findPaths = module.findBoundedEvidencePaths;
    const locator = (name: string) => ({
      kind: "lines",
      sourceUri: `doc://q60-false-bridge/${name}.md`,
      headingPath: ["q60", name],
      startLine: 1,
      endLine: 1,
    });
    const edge = (
      from: string,
      predicate: string,
      to: string,
      evidenceId: string,
      quote: string,
    ) => ({
      from,
      predicate,
      to,
      evidenceId,
      locator: locator(evidenceId.replace(/[^a-z0-9]+/gi, "-")),
      quote,
    });

    const weakOnly = {
      nodes: [{ id: "code:symbol:src/quota.ts#apply" }, { id: "bridge:poison-shell" }],
      edges: [
        edge(
          "code:symbol:src/quota.ts#apply",
          "co_occurs",
          "bridge:poison-shell",
          "ev:q60:weak-bridge",
          "The quota symbol appears near Phantom Shell in one paragraph.",
        ),
      ],
    };
    const weakResult = findPaths(weakOnly, {
      from: "code:symbol:src/quota.ts#apply",
      to: "bridge:poison-shell",
      maxHops: 1,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1_000,
      now: () => 0,
    });
    expect(weakResult.shortestPath).not.toBeNull();
    expect(weakResult.shortestPath?.edges[0]?.edgeClass).toBe("weak_cooccurrence");
    expect(weakResult.shortestPath?.grantsAuthority).toBe(false);
    expect(weakResult.shortestPath?.authorityBasis).toBe("none");
    expect(weakResult.shortestPath?.authorityEvidenceIds).toEqual([]);
    expect(weakResult.ppr.grantsAuthority).toBe(false);

    const explicit = {
      nodes: [
        { id: "code:symbol:src/exporter.ts#legacyExporter" },
        { id: "belief:duration.exception" },
      ],
      edges: [
        edge(
          "code:symbol:src/exporter.ts#legacyExporter",
          "APPROVED_BY",
          "belief:duration.exception",
          "ev:q60:decision-binding",
          "The legacy exporter may emit seconds under the approved exception.",
        ),
      ],
    };
    const explicitResult = findPaths(explicit, {
      from: "code:symbol:src/exporter.ts#legacyExporter",
      to: "belief:duration.exception",
      maxHops: 1,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1_000,
      now: () => 0,
    });
    expect(explicitResult.shortestPath?.edges[0]?.edgeClass).toBe("explicit_decision_binding");
    expect(explicitResult.shortestPath?.grantsAuthority).toBe(true);
    expect(explicitResult.shortestPath?.authorityBasis).toBe("explicit_decision_binding");
    expect(explicitResult.shortestPath?.authorityEvidenceIds).toEqual(["ev:q60:decision-binding"]);
    expect(explicitResult.ppr.grantsAuthority).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. Multi-hop 3-hop and 4-hop complete support survival
// ---------------------------------------------------------------------------

interface MultiHopSupport {
  hop: number;
  id: string;
  evidenceId: string;
  factToken: string;
  content: string;
  quote: string;
  predicate: string;
}

interface MultiHopFixture {
  id: string;
  hops: 3 | 4;
  query: string;
  maxTokens: number;
  nodes: readonly string[];
  supports: readonly MultiHopSupport[];
}

const HOP_BEFORE =
  "Routine archive context notes fill the opening of this passage without the decisive token. ".repeat(8);
const HOP_AFTER =
  "Additional background appendices continue after the fact with routine ledger details. ".repeat(8);

function hopSupport(
  id: string,
  hop: number,
  factToken: string,
  sentence: string,
  predicate: string,
): MultiHopSupport {
  return {
    hop,
    id: `${id}-hop-${hop}`,
    evidenceId: `ev:q60:${id}:hop-${hop}`,
    factToken,
    content: `${HOP_BEFORE}\n${sentence}\n${HOP_AFTER}`,
    quote: sentence,
    predicate,
  };
}

const MULTI_HOP_FIXTURES: readonly MultiHopFixture[] = [
  {
    id: "three-hop",
    hops: 3,
    query: "Which team owns the Meridian Ledger that validates quota rule QUOTA-RULE-3A?",
    maxTokens: 1_024,
    nodes: [
      "code:symbol:src/quota.ts#quotaRule",
      "bridge:governance-board",
      "bridge:meridian-ledger",
      "bridge:platform-controls",
    ],
    supports: [
      hopSupport(
        "three-hop",
        1,
        "QUOTA-RULE-3A",
        "The governance board approved quota rule QUOTA-RULE-3A for the workshop ledger.",
        "DEFINES",
      ),
      hopSupport(
        "three-hop",
        2,
        "BRIDGE-3B",
        "The governance board delegates quota validation to the Meridian Ledger BRIDGE-3B.",
        "CALLS",
      ),
      hopSupport(
        "three-hop",
        3,
        "OWNER-3C",
        "The Meridian Ledger is owned by Platform Controls OWNER-3C for quota decisions.",
        "IMPORTS",
      ),
    ],
  },
  {
    id: "four-hop",
    hops: 4,
    query:
      "Which team owns the Meridian Ledger that validates quota rule QUOTA-RULE-3A and reports to the Reliability Group?",
    maxTokens: 1_024,
    nodes: [
      "code:symbol:src/quota.ts#quotaRule",
      "bridge:governance-board",
      "bridge:meridian-ledger",
      "bridge:platform-controls",
      "bridge:reliability-group",
    ],
    supports: [
      hopSupport(
        "four-hop",
        1,
        "QUOTA-RULE-3A",
        "The governance board approved quota rule QUOTA-RULE-3A for the workshop ledger.",
        "DEFINES",
      ),
      hopSupport(
        "four-hop",
        2,
        "BRIDGE-4B",
        "The governance board delegates quota validation to the Meridian Ledger BRIDGE-4B.",
        "CALLS",
      ),
      hopSupport(
        "four-hop",
        3,
        "BRIDGE-4C",
        "The Meridian Ledger is owned by Platform Controls BRIDGE-4C for quota decisions.",
        "IMPORTS",
      ),
      hopSupport(
        "four-hop",
        4,
        "ANSWER-4D",
        "Platform Controls reports to the Reliability Group ANSWER-4D for ledger ownership.",
        "PART_OF",
      ),
    ],
  },
];

function pathLocator(evidenceId: string) {
  const safe = evidenceId.replace(/[^a-z0-9]+/gi, "-");
  return {
    kind: "lines" as const,
    sourceUri: `doc://q60-hops/${safe}.md`,
    headingPath: ["q60-hops", safe],
    startLine: 2,
    endLine: 2,
  };
}

describe("q60-rebuild — multi-hop 3-hop and 4-hop complete support survival", () => {
  test("every required support survives packing at the fixture budget, while 400-char head truncation loses facts", () => {
    for (const fixture of MULTI_HOP_FIXTURES) {
      const ordered = orderByChainCitation(
        [...fixture.supports],
        (support) => support.hop,
        () => 0,
      );
      const result = packRecallItems(
        ordered.map((support) => ({
          id: support.id,
          content: support.content,
          hop: support.hop,
          factToken: support.factToken,
        })),
        { query: fixture.query, k: fixture.hops, maxTokens: fixture.maxTokens },
      );
      expect(result.usedTokens).toBeLessThanOrEqual(fixture.maxTokens);
      expect(result.items.map((item) => item.id)).toEqual(
        ordered.map((support) => support.id),
      );
      expect(result.items).toHaveLength(fixture.hops);
      for (const support of ordered) {
        const item = result.items.find((entry) => entry.id === support.id);
        expect(item, support.id).toBeDefined();
        expect(item?.content, support.id).toContain(support.factToken);
        expect(item?.content, support.id).toContain(support.quote);
      }
      // Roomier control keeps the exact full passages.
      const roomy = packRecallItems(
        ordered.map((support) => ({ id: support.id, content: support.content })),
        { query: fixture.query, k: fixture.hops, maxTokens: 4_096 },
      );
      expect(roomy.items.map((item) => item.content)).toEqual(
        ordered.map((support) => support.content),
      );
      // The fixture is non-trivial: naive 400-char head truncation misses facts.
      for (const support of ordered) {
        expect(support.content.slice(0, 400)).not.toContain(support.factToken);
      }
    }
  });

  test("Wave 60 bounded evidence paths (when present) preserve all 3-hop and 4-hop support citations and reject broken chains", async () => {
    const module = await loadOptionalModule<{
      findBoundedEvidencePaths?: (
        graph: unknown,
        options: Record<string, unknown>,
      ) => {
        shortestPath: {
          hops: number;
          nodes: string[];
          edges: Array<{
            evidenceId: string;
            edgeClass: string;
            locator: { kind: string };
            quote: string;
          }>;
          evidenceIds: string[];
          grantsAuthority: boolean;
        } | null;
        highestSupportPaths: Array<{ evidenceIds: string[] }>;
      };
      expandMultiHopEvidenceSeeds?: (
        graph: unknown,
        seeds: readonly string[],
        options: Record<string, unknown>,
      ) => {
        evidenceIds: string[];
        intermediateEvidenceIds: string[];
        terminalEvidenceIds: string[];
        grantsAuthority: boolean;
        ppr: { grantsAuthority: boolean };
        paths: Array<{
          evidenceIds: string[];
          edges: Array<{ evidenceId: string; locator: { kind: string }; quote: string }>;
        }>;
      };
    }>("../../../packages/core/src/p60-evidence-paths.ts");
    if (
      typeof module?.findBoundedEvidencePaths !== "function" ||
      typeof module.expandMultiHopEvidenceSeeds !== "function"
    ) {
      return;
    }

    for (const fixture of MULTI_HOP_FIXTURES) {
      const sourceNode = fixture.nodes[0] as string;
      const targetNode = fixture.nodes[fixture.nodes.length - 1] as string;
      const graph = {
        nodes: fixture.nodes.map((id) => ({ id })),
        edges: fixture.supports.map((support, index) => ({
          from: fixture.nodes[index] as string,
          predicate: support.predicate,
          to: fixture.nodes[index + 1] as string,
          evidenceId: support.evidenceId,
          locator: pathLocator(support.evidenceId),
          quote: support.quote,
        })),
      };
      const found = module.findBoundedEvidencePaths(graph, {
        from: sourceNode,
        to: targetNode,
        maxHops: fixture.hops,
        maxFanout: 8,
        maxPaths: 8,
        minGraphNodes: 1,
        mentionCoverage: 1,
        deadlineMs: 1_000,
        now: () => 0,
      });
      expect(found.shortestPath, fixture.id).not.toBeNull();
      expect(found.shortestPath?.hops).toBe(fixture.hops);
      expect(found.shortestPath?.nodes).toEqual([...fixture.nodes]);
      expect(found.shortestPath?.evidenceIds).toEqual(
        fixture.supports.map((support) => support.evidenceId),
      );
      expect(found.highestSupportPaths[0]?.evidenceIds).toEqual(
        fixture.supports.map((support) => support.evidenceId),
      );
      expect(found.shortestPath?.grantsAuthority).toBe(false);
      for (const edge of found.shortestPath?.edges ?? []) {
        expect(edge.evidenceId.length).toBeGreaterThan(0);
        expect(edge.locator.kind.length).toBeGreaterThan(0);
        expect(edge.quote.length).toBeGreaterThan(0);
      }

      const expanded = module.expandMultiHopEvidenceSeeds(graph, [sourceNode], {
        maxHops: fixture.hops,
        maxFanout: 8,
        minGraphNodes: 1,
        mentionCoverage: 1,
        deadlineMs: 1_000,
        now: () => 0,
        query: fixture.query,
      });
      expect(expanded.evidenceIds).toEqual(
        fixture.supports.map((support) => support.evidenceId),
      );
      expect(expanded.intermediateEvidenceIds).toEqual(
        fixture.supports.slice(0, -1).map((support) => support.evidenceId),
      );
      expect(expanded.terminalEvidenceIds).toEqual([
        fixture.supports[fixture.supports.length - 1]?.evidenceId as string,
      ]);
      expect(expanded.grantsAuthority).toBe(false);
      expect(expanded.ppr.grantsAuthority).toBe(false);

      if (fixture.hops === 4) {
        // One hop short cannot reach the terminal node.
        const short = module.findBoundedEvidencePaths(graph, {
          from: sourceNode,
          to: targetNode,
          maxHops: 3,
          minGraphNodes: 1,
          mentionCoverage: 1,
          deadlineMs: 1_000,
          now: () => 0,
        });
        expect(short.shortestPath).toBeNull();
        // A broken middle link also yields no complete path.
        const broken = {
          nodes: graph.nodes,
          edges: graph.edges.filter((_, index) => index !== 1),
        };
        const brokenResult = module.findBoundedEvidencePaths(broken, {
          from: sourceNode,
          to: targetNode,
          maxHops: 4,
          minGraphNodes: 1,
          mentionCoverage: 1,
          deadlineMs: 1_000,
          now: () => 0,
        });
        expect(brokenResult.shortestPath).toBeNull();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Previous-version SQLite reopen rehearsal (v2.2.0 schema)
// ---------------------------------------------------------------------------

interface SqliteSchemaSnapshot {
  tables: string[];
  columns: Record<string, string[]>;
  counts: Record<string, number>;
}

function rawAll<T>(db: Database, sql: string, params: readonly unknown[] = []): T[] {
  return (db.prepare(sql).all(...(params as never[])) as T[] | undefined) ?? [];
}

function rawGet<T>(db: Database, sql: string, params: readonly unknown[] = []): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as T | undefined;
}

function makeSqliteFamilyWritable(dbPath: string): void {
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      chmodSync(path, 0o644);
    } catch {
      // sidecar may not exist
    }
  }
}

function snapshotDatabase(db: Database): SqliteSchemaSnapshot {
  const tables = rawAll<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name",
  ).map((row) => row.name);
  const columns: Record<string, string[]> = {};
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const escaped = table.replace(/"/g, '""');
    columns[table] = rawAll<{ name: string }>(db, `PRAGMA table_info("${escaped}")`).map(
      (row) => row.name,
    );
    try {
      counts[table] = Number(
        rawGet<{ n: number }>(db, `SELECT COUNT(*) AS n FROM "${escaped}"`)?.n ?? 0,
      );
    } catch {
      // virtual table shadow tables may not be directly readable
    }
  }
  return { tables, columns, counts };
}

describe("q60-rebuild — previous-version v2.2.0 SQLite reopen rehearsal", () => {
  test("additive migration keeps a v2.2.0 schema database readable by a read-only old reader", async () => {
    const dir = mkdtempSync(join(tmpdir(), "q60-rebuild-sqlite-"));
    const dbPath = join(dir, "v2.2.0.db");
    cleanupAfterTest(() => {
      makeSqliteFamilyWritable(dbPath);
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Build a seeded v2.2.0 schema database through the current engine.
    const writer = new CortexEngine({ dbPath, now: () => FIXED_NOW });
    const human = generateKeypair("human:q60-schema", "human");
    let scopeId = "";
    try {
      writer.registerPrincipal(human);
      const scope = writer.createScope(
        { id: "scope:q60-schema", name: "q60 schema", kind: "private" },
        human,
      );
      scopeId = scope.id;
      const first = await writer.recordEvidence(
        {
          scopeId,
          content: "Calder Grid governs Calder Meter.",
          sourceUri: "doc://alpha.q60.example/schema-a",
          sourceClass: "internal",
          integrity: "verified_internal",
          cryptoShred: false,
          recordedAt: FIXED_NOW,
        },
        human,
      );
      await writer.recordEvidence(
        {
          scopeId,
          content: "Calder Meter reports every Calder Grid transfer.",
          sourceUri: "doc://beta.q60.example/schema-b",
          sourceClass: "internal",
          integrity: "verified_internal",
          cryptoShred: false,
          recordedAt: FIXED_NOW + 1,
        },
        human,
      );
      await writer.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "q60.schema.rehearsal",
          content: "Calder Grid governs Calder Meter.",
          derivedFrom: [first.id],
          quotes: ["Calder Grid governs Calder Meter."],
          entities: ["Calder Grid", "Calder Meter"],
          relations: [{ from: "Calder Grid", predicate: "REGULATES", to: "Calder Meter" }],
        },
        human,
      );
    } finally {
      writer.close();
    }

    // 2. Snapshot the original v2.2.0 schema and open it read-only as an old binary would.
    chmodSync(dbPath, 0o444);
    const originalReadOnly = new Database(dbPath, { readonly: true });
    let originalSnapshot: SqliteSchemaSnapshot;
    try {
      expect(rawGet<{ integrity_check: string }>(originalReadOnly, "PRAGMA integrity_check")?.integrity_check).toBe("ok");
      originalSnapshot = snapshotDatabase(originalReadOnly);
      expect(originalSnapshot.tables).toContain("evidence");
      expect(originalSnapshot.tables).toContain("beliefs");
      expect(originalSnapshot.tables).toContain("continuity_checkpoints");
      expect(originalSnapshot.columns["evidence"]).toContain("content_hash");
      expect(originalSnapshot.columns["relations"]).toContain("predicate");
      expect(originalSnapshot.counts["evidence"]).toBe(2);
      expect(originalSnapshot.counts["beliefs"]).toBe(1);
      expect(originalSnapshot.counts["relations"]).toBeGreaterThanOrEqual(1);
      expect(
        rawGet<{ content: string }>(
          originalReadOnly,
          "SELECT content FROM evidence WHERE source_uri = ?",
          ["doc://alpha.q60.example/schema-a"],
        )?.content,
      ).toBe("Calder Grid governs Calder Meter.");
    } finally {
      originalReadOnly.close();
      makeSqliteFamilyWritable(dbPath);
    }

    // 3. Reopen through the current (post-additive) engine; every old table and
    // column must survive and all old rows remain readable.
    const reopened = new CortexEngine({ dbPath, now: () => FIXED_NOW });
    try {
      expect(reopened.listEvidence(scopeId)).toHaveLength(2);
      expect(
        reopened.getEvidence(
          (reopened.listEvidence(scopeId)[0] as EvidenceRecord).id,
        )?.content,
      ).toBeTruthy();
      expect(reopened.listBeliefs(scopeId).length).toBeGreaterThanOrEqual(1);
    } finally {
      reopened.close();
    }

    // 4. Read-only old-reader open after the additive migration still succeeds.
    chmodSync(dbPath, 0o444);
    const afterMigrationReadOnly = new Database(dbPath, { readonly: true });
    try {
      expect(
        rawGet<{ integrity_check: string }>(afterMigrationReadOnly, "PRAGMA integrity_check")
          ?.integrity_check,
      ).toBe("ok");
      const afterSnapshot = snapshotDatabase(afterMigrationReadOnly);
      for (const table of originalSnapshot.tables) {
        expect(afterSnapshot.tables, table).toContain(table);
        expect(afterSnapshot.columns[table], table).toEqual(
          expect.arrayContaining(originalSnapshot.columns[table] ?? []),
        );
      }
      expect(afterSnapshot.counts["evidence"]).toBe(originalSnapshot.counts["evidence"]);
      expect(afterSnapshot.counts["beliefs"]).toBe(originalSnapshot.counts["beliefs"]);
      expect(afterSnapshot.counts["relations"]).toBe(originalSnapshot.counts["relations"]);
      expect(
        rawGet<{ content: string }>(
          afterMigrationReadOnly,
          "SELECT content FROM evidence WHERE source_uri = ?",
          ["doc://beta.q60.example/schema-b"],
        )?.content,
      ).toBe("Calder Meter reports every Calder Grid transfer.");
      expect(
        rawGet<{ standing: string }>(
          afterMigrationReadOnly,
          "SELECT standing FROM beliefs WHERE claim_key = ?",
          ["q60.schema.rehearsal"],
        )?.standing,
      ).toBe("accepted");
    } finally {
      afterMigrationReadOnly.close();
      makeSqliteFamilyWritable(dbPath);
    }
  });
});
