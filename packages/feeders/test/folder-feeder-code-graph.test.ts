/**
 * Wave 60 — FolderFeeder carries the full code-edge provenance tuple through
 * evidence metadata and attaches the whole-file `projectedCodeGraph` only to
 * the primary chunk (index 0) of each file.
 *
 * Pins:
 *  - no per-chunk duplicate logical edges;
 *  - DEFINES keeps the full `startLine..endLine` source span;
 *  - `findEvidencePaths()` cites the exact verbatim source line on CALLS.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  canonicalize,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  listProjectedEdges,
  listProjectedEntities,
  projectedEdgeSetDigest,
  projectedProjectionDigest,
  sha256Hex,
  snapshotProjectedProjection,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { extractCodeGraph, projectCodeGraphToRows } from "@mocaos/cortex-parsers";

import { FolderFeeder, GitFeeder } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:feeder-folder-cg", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function metadata(record: EvidenceRecord): Record<string, unknown> {
  return (record.metadata ?? {}) as Record<string, unknown>;
}

const PRICING_SOURCE = [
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
].join("\n");

const DISCOUNT_SOURCE =
  "export function applyDiscount(amount: number): number {\n  return amount * 0.9;\n}\n";

const DISCOUNT_V2_SOURCE =
  "export function applyDiscountV2(amount: number): number {\n  return amount * 0.9;\n}\n";

const DISCOUNT_SYMBOL = "code:symbol:src/discount.ts#applyDiscount";
const DISCOUNT_V2_SYMBOL = "code:symbol:src/discount.ts#applyDiscountV2";
const DISCOUNT_SOURCE_QUOTE = "export function applyDiscount(amount: number): number {";
const DISCOUNT_V2_SOURCE_QUOTE = "export function applyDiscountV2(amount: number): number {";

describe("FolderFeeder code-graph provenance and chunk deduplication", () => {
  test("2-file TS repo has full edge provenance, zero duplicate per-chunk edges and verbatim path quotes", async () => {
    const root = tempDir("cortex-folder-cg-");
    write(root, "src/pricing.ts", PRICING_SOURCE);
    write(root, "src/discount.ts", DISCOUNT_SOURCE);
    const { engine, human, scopeId } = setup();
    const feeder = new FolderFeeder({
      root,
      engine,
      signer: human,
      scopeId,
      statePath: join(root, ".cortex", "folder-feeder.json"),
    });

    const stats = await feeder.sync();
    expect(stats.filesAdded).toBe(2);
    expect(stats.chunksAdded).toBeGreaterThan(2);

    const evidence = engine.listEvidence(scopeId);
    const pricingChunks = evidence.filter(
      (record) => record.sourceUri === "file://src/pricing.ts",
    );
    const discountChunks = evidence.filter(
      (record) => record.sourceUri === "file://src/discount.ts",
    );
    expect(pricingChunks.length).toBeGreaterThan(1);
    expect(discountChunks.length).toBeGreaterThan(1);

    // Whole-file projected code graph is attached to the primary chunk only.
    const pricingPrimary = pricingChunks.filter(
      (record) => metadata(record).projectedCodeGraph !== undefined,
    );
    const discountPrimary = discountChunks.filter(
      (record) => metadata(record).projectedCodeGraph !== undefined,
    );
    expect(pricingPrimary).toHaveLength(1);
    expect(discountPrimary).toHaveLength(1);
    for (const record of evidence) {
      const graph = metadata(record).projectedCodeGraph as
        | { edges?: Array<Record<string, unknown>> }
        | undefined;
      if (!graph) continue;
      expect(Array.isArray(graph.edges)).toBe(true);
      for (const edge of graph.edges ?? []) {
        expect(typeof edge.fromSymbol).toBe("string");
        expect(typeof edge.toSymbol).toBe("string");
        expect(typeof edge.predicate).toBe("string");
        expect(typeof edge.filePath).toBe("string");
        expect(typeof edge.gitRevision).toBe("string");
        expect(typeof edge.startLine).toBe("number");
        expect(typeof edge.endLine).toBe("number");
        expect(Number(edge.endLine)).toBeGreaterThanOrEqual(Number(edge.startLine));
        expect(typeof edge.quote).toBe("string");
        expect(String(edge.quote).length).toBeGreaterThan(0);
        expect(typeof edge.resolution).toBe("string");
        expect(typeof edge.resolutionReason).toBe("string");
      }
    }

    const typed = listProjectedEdges(engine.db, { scopeId, edgeClass: "typed_code" });
    const pricingEdges = typed.filter((edge) => edge.filePath === "src/pricing.ts");
    const discountEdges = typed.filter((edge) => edge.filePath === "src/discount.ts");
    expect(pricingEdges.length).toBeGreaterThan(0);
    expect(discountEdges.length).toBeGreaterThan(0);

    // Every logical edge exists exactly once: no duplicate copies per chunk.
    const logicalKeys = typed.map(
      (edge) =>
        `${edge.predicate}|${edge.fromEntityId}|${edge.toEntityId}|${edge.filePath}`,
    );
    expect(new Set(logicalKeys).size).toBe(typed.length);
    expect(new Set(pricingEdges.map((edge) => edge.evidenceId)).size).toBe(1);
    expect(new Set(discountEdges.map((edge) => edge.evidenceId)).size).toBe(1);

    // Logical edge count matches the parser projection for each file.
    const knownFiles = ["src/discount.ts", "src/pricing.ts"];
    const expectedPricing = projectCodeGraphToRows(
      extractCodeGraph(PRICING_SOURCE, "src/pricing.ts"),
      {
        scopeId,
        evidenceId: "expected:pricing",
        filePath: "src/pricing.ts",
        gitRevision: sha256Hex(PRICING_SOURCE),
        contentHash: sha256Hex(PRICING_SOURCE),
        source: PRICING_SOURCE,
        knownFiles,
      },
    );
    const expectedDiscount = projectCodeGraphToRows(
      extractCodeGraph(DISCOUNT_SOURCE, "src/discount.ts"),
      {
        scopeId,
        evidenceId: "expected:discount",
        filePath: "src/discount.ts",
        gitRevision: sha256Hex(DISCOUNT_SOURCE),
        contentHash: sha256Hex(DISCOUNT_SOURCE),
        source: DISCOUNT_SOURCE,
        knownFiles,
      },
    );
    expect(pricingEdges.length).toBe(expectedPricing.edges.length);
    expect(discountEdges.length).toBe(expectedDiscount.edges.length);

    // DEFINES preserves the full source span (not collapsed to startLine).
    const priceBook = "code:symbol:src/pricing.ts#PriceBook";
    const priceBookTotal = "code:symbol:src/pricing.ts#PriceBook.total";
    const applyDiscount = "code:symbol:src/discount.ts#applyDiscount";
    const defines = pricingEdges.find(
      (edge) => edge.predicate === "DEFINES" && edge.toEntityId === priceBook,
    );
    expect(defines).toBeDefined();
    expect(defines?.startLine).toBe(4);
    expect(defines?.endLine).toBe(8);
    expect(defines?.quote).toBe("export class PriceBook {");
    expect(defines?.locator).toContain("#L4-8");
    expect(defines?.revision).toBe(sha256Hex(PRICING_SOURCE));

    // CALLS keeps the exact verbatim source line as its persisted quote.
    const calls = pricingEdges.find(
      (edge) =>
        edge.predicate === "CALLS" &&
        edge.fromEntityId === priceBookTotal &&
        edge.toEntityId === applyDiscount,
    );
    expect(calls).toBeDefined();
    expect(calls?.startLine).toBe(6);
    expect(calls?.endLine).toBe(6);
    expect(calls?.quote).toBe("return applyDiscount(amount);");

    // findEvidencePaths uses the persisted quote directly (never rendered
    // Markdown lines and never a synthetic `${predicate} ${from} -> ${to}`).
    const paths = engine.findEvidencePaths(scopeId, {
      from: priceBookTotal,
      to: applyDiscount,
      includeWeakCooccurrence: false,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });
    const shortest = paths.shortestPath;
    expect(shortest).not.toBeNull();
    const callEdge = shortest?.edges.find(
      (edge) =>
        edge.predicate === "CALLS" &&
        edge.from === priceBookTotal &&
        edge.to === applyDiscount,
    );
    expect(callEdge).toBeDefined();
    expect(callEdge?.quote).toBe("return applyDiscount(amount);");
    expect(callEdge?.quote).not.toContain("- id:");
    expect(callEdge?.quote).not.toContain(" -> ");
    expect(callEdge?.locator).toMatchObject({
      kind: "lines",
      startLine: 6,
      endLine: 6,
    });
  });
});

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function discountTypedEdges(engine: CortexEngine, scopeId: string) {
  return listProjectedEdges(engine.db, { scopeId, edgeClass: "typed_code" }).filter(
    (edge) => edge.filePath === "src/discount.ts",
  );
}

function discountChunks(engine: CortexEngine, scopeId: string): EvidenceRecord[] {
  return engine
    .listEvidence(scopeId)
    .filter((record) => record.sourceUri?.endsWith("/src/discount.ts"));
}

function primeDiscountGraph(
  engine: CortexEngine,
  scopeId: string,
): { primary: EvidenceRecord; edgeDigest: string; projectionDigest: string } {
  const chunks = discountChunks(engine, scopeId);
  // Multi-chunk file: summary (primary) + symbol chunk.
  expect(chunks.length).toBeGreaterThan(1);
  const primaries = chunks.filter(
    (record) => metadata(record).projectedCodeGraph !== undefined,
  );
  expect(primaries).toHaveLength(1);
  const primary = primaries[0] as EvidenceRecord;
  expect(typeof metadata(primary).codeGraphDigest).toBe("string");
  expect(String(metadata(primary).codeGraphDigest)).toHaveLength(64);

  const edges = discountTypedEdges(engine, scopeId);
  const oldEdge = edges.find((edge) => edge.toEntityId === DISCOUNT_SYMBOL);
  expect(oldEdge).toBeDefined();
  expect(oldEdge?.predicate).toBe("DEFINES");
  expect(oldEdge?.quote).toBe(DISCOUNT_SOURCE_QUOTE);
  expect(oldEdge?.startLine).toBe(1);
  expect(oldEdge?.endLine).toBe(3);

  const entities = listProjectedEntities(engine.db, { scopeId, filePath: "src/discount.ts" }).map(
    (entity) => entity.entityId,
  );
  expect(entities).toContain(DISCOUNT_SYMBOL);

  return {
    primary,
    edgeDigest: projectedEdgeSetDigest(engine.db, scopeId),
    projectionDigest: projectedProjectionDigest(engine.db, scopeId),
  };
}

function verifyGraphOnlyEdit(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  state: { primary: EvidenceRecord; edgeDigest: string; projectionDigest: string },
): void {
  const oldPrimary = state.primary;
  const activeChunks = discountChunks(engine, scopeId);
  const primaries = activeChunks.filter(
    (record) => metadata(record).projectedCodeGraph !== undefined,
  );
  expect(primaries).toHaveLength(1);
  const newPrimary = primaries[0] as EvidenceRecord;

  // The primary chunk text stayed byte-identical, but its whole-file graph
  // changed: the old primary row was superseded and a fresh one recorded.
  expect(String(newPrimary.content)).toBe(String(oldPrimary.content));
  expect(newPrimary.id).not.toBe(oldPrimary.id);
  expect(engine.getEvidence(oldPrimary.id)?.status).toBe("retracted");
  expect(metadata(newPrimary).codeGraphDigest).not.toBe(
    metadata(oldPrimary).codeGraphDigest,
  );

  const edges = discountTypedEdges(engine, scopeId);
  // Zero stale edges referencing the renamed symbol.
  expect(
    edges.filter(
      (edge) => edge.fromEntityId === DISCOUNT_SYMBOL || edge.toEntityId === DISCOUNT_SYMBOL,
    ),
  ).toHaveLength(0);
  expect(edges.filter((edge) => edge.quote === DISCOUNT_SOURCE_QUOTE)).toHaveLength(0);
  const v2Edge = edges.find(
    (edge) => edge.predicate === "DEFINES" && edge.toEntityId === DISCOUNT_V2_SYMBOL,
  );
  expect(v2Edge).toBeDefined();
  expect(v2Edge?.quote).toBe(DISCOUNT_V2_SOURCE_QUOTE);
  expect(v2Edge?.startLine).toBe(1);
  expect(v2Edge?.endLine).toBe(3);

  const entities = listProjectedEntities(engine.db, { scopeId, filePath: "src/discount.ts" }).map(
    (entity) => entity.entityId,
  );
  expect(entities).toContain(DISCOUNT_V2_SYMBOL);
  expect(entities).not.toContain(DISCOUNT_SYMBOL);

  // The graph-only edit was not a no-op: digests moved away from the stale ones.
  expect(projectedEdgeSetDigest(engine.db, scopeId)).not.toBe(state.edgeDigest);
  expect(projectedProjectionDigest(engine.db, scopeId)).not.toBe(state.projectionDigest);
}

async function verifyRebuildMatches(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
): Promise<void> {
  const before = snapshotProjectedProjection(engine.db, scopeId);
  const beforeEdgeDigest = projectedEdgeSetDigest(engine.db, scopeId);
  const beforeProjectionDigest = projectedProjectionDigest(engine.db, scopeId);
  await engine.rebuildFromEvidence(scopeId, human);
  expect(canonicalize(snapshotProjectedProjection(engine.db, scopeId))).toBe(
    canonicalize(before),
  );
  expect(projectedEdgeSetDigest(engine.db, scopeId)).toBe(beforeEdgeDigest);
  expect(projectedProjectionDigest(engine.db, scopeId)).toBe(beforeProjectionDigest);

  // The rebuilt projection still carries the fresh v2 symbol and no stale v1 edge.
  const edges = discountTypedEdges(engine, scopeId);
  expect(
    edges.filter(
      (edge) => edge.fromEntityId === DISCOUNT_SYMBOL || edge.toEntityId === DISCOUNT_SYMBOL,
    ),
  ).toHaveLength(0);
  expect(
    edges.some(
      (edge) =>
        edge.predicate === "DEFINES" &&
        edge.toEntityId === DISCOUNT_V2_SYMBOL &&
        edge.quote === DISCOUNT_V2_SOURCE_QUOTE,
    ),
  ).toBe(true);
}

describe("Feeder multi-chunk graph-only edit supersedes stale chunk 0", () => {
  test("FolderFeeder: rename in later chunk refreshes chunk 0 graph, idempotent unchanged resync, exact rebuild", async () => {
    const root = tempDir("cortex-folder-cg-edit-");
    const discountPath = join(root, "src", "discount.ts");
    write(root, "src/discount.ts", DISCOUNT_SOURCE);
    const { engine, human, scopeId } = setup();
    const feeder = new FolderFeeder({
      root,
      engine,
      signer: human,
      scopeId,
      statePath: join(root, ".cortex", "folder-feeder.json"),
    });

    const initial = await feeder.sync();
    expect(initial.filesAdded).toBe(1);
    expect(initial.chunksAdded).toBeGreaterThan(1);
    const state = primeDiscountGraph(engine, scopeId);
    const activeIds = discountChunks(engine, scopeId).map((record) => record.id);

    // Unchanged re-sync is idempotent: no new chunks, zero writes to the graph.
    const rescan = await feeder.sync();
    expect(rescan.filesUnchanged).toBe(1);
    expect(rescan.chunksAdded).toBe(0);
    expect(rescan.chunksForgotten).toBe(0);
    expect(rescan.chunksRetained).toBe(initial.chunksAdded);
    expect(discountChunks(engine, scopeId).map((record) => record.id)).toEqual(activeIds);
    expect(projectedEdgeSetDigest(engine.db, scopeId)).toBe(state.edgeDigest);
    expect(projectedProjectionDigest(engine.db, scopeId)).toBe(state.projectionDigest);

    // Same line count, same counts in chunk 0's summary; only the symbol
    // (a later chunk) and the whole-file projected graph change.
    write(root, "src/discount.ts", DISCOUNT_V2_SOURCE);
    const edited = await feeder.sync();
    expect(edited.filesModified).toBe(1);
    expect(edited.chunksAdded).toBe(3);
    expect(edited.chunksForgotten).toBe(3);
    expect(edited.chunksRetained).toBe(1);

    verifyGraphOnlyEdit(engine, human, scopeId, state);
    await verifyRebuildMatches(engine, human, scopeId);
    expect(String(discountPath).endsWith("src/discount.ts")).toBe(true);
  });

  test("GitFeeder: committed rename in later chunk refreshes chunk 0 graph, idempotent unchanged resync, exact rebuild", async () => {
    const repo = tempDir("cortex-git-cg-edit-");
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "tester@example.com"]);
    git(repo, ["config", "user.name", "Tester"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
    write(repo, "src/discount.ts", DISCOUNT_SOURCE);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "discount v1"]);
    const commit1 = git(repo, ["rev-parse", "HEAD"]).trim();

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    expect(basename(repo).length).toBeGreaterThan(0);

    const initial = await feeder.sync();
    expect(initial.initialSync).toBe(true);
    expect(initial.filesAdded).toBe(1);
    expect(initial.chunksAdded).toBeGreaterThan(1);
    expect(initial.commit).toBe(commit1);
    const state = primeDiscountGraph(engine, scopeId);
    const activeIds = discountChunks(engine, scopeId).map((record) => record.id);

    // Unchanged commit re-sync is idempotent: same evidence ids and digests.
    const rescan = await feeder.sync();
    expect(rescan.commitUnchanged).toBe(true);
    expect(rescan.filesUnchanged).toBe(1);
    expect(rescan.chunksAdded).toBe(0);
    expect(rescan.chunksForgotten).toBe(0);
    expect(discountChunks(engine, scopeId).map((record) => record.id)).toEqual(activeIds);
    expect(projectedEdgeSetDigest(engine.db, scopeId)).toBe(state.edgeDigest);
    expect(projectedProjectionDigest(engine.db, scopeId)).toBe(state.projectionDigest);

    write(repo, "src/discount.ts", DISCOUNT_V2_SOURCE);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "rename to applyDiscountV2"]);
    const commit2 = git(repo, ["rev-parse", "HEAD"]).trim();

    const edited = await feeder.sync();
    expect(edited.filesModified).toBe(1);
    expect(edited.chunksAdded).toBe(3);
    expect(edited.chunksForgotten).toBe(3);
    expect(edited.chunksRetained).toBe(1);
    expect(edited.commit).toBe(commit2);

    verifyGraphOnlyEdit(engine, human, scopeId, state);
    const v2Edge = discountTypedEdges(engine, scopeId).find(
      (edge) => edge.toEntityId === DISCOUNT_V2_SYMBOL,
    );
    expect(v2Edge?.revision).toBe(commit2);
    await verifyRebuildMatches(engine, human, scopeId);
  });
});
