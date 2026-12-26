/**
 * Adjacent sibling passage expansion + safe sibling context packing.
 *
 * Pins the opt-in `includeNeighbors` contract:
 *  - default / explicit-false recall stays byte-compatible with no neighbors;
 *  - a top-k chunk from a multi-chunk source attaches its immediate active
 *    in-scope siblings (`chunkIndex - 1`, `chunkIndex + 1`) with exact
 *    verified `{ sourceUri, startLine, endLine, page, section, quote }`
 *    locators and clearly labelled `neighbor_context`;
 *  - scope isolation, `asOfValid`/`asOfRecorded`, `forget()` tombstones and
 *    serialized `maxTokens` budget are respected, and a decisive quote is never
 *    truncated or displaced;
 *  - `evidenceOnly: true, includeNeighbors: true` keeps exact verified
 *    evidence passages only;
 *  - `p59-evidence-bundle` packs sibling context atomically from leftover
 *    budget (`neighbors` / `neighbor_context` role / `packSiblingContext`);
 *  - verbatim quote + locator conformance across code, Markdown, PDF, CSV,
 *    JSON, HTML and multi-hop evidence.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  extractEvidenceLocator,
  formatEvidenceLocator,
  generateKeypair,
  verifyEvidenceLocator,
  type EvidenceLocatorKind,
  type EvidenceRecord,
  type PrincipalKeypair,
  type RecallResponse,
  type ScopeRecord,
} from "../src/index.ts";
import { estimateTokensCount } from "../src/excerpt.ts";
import {
  EVIDENCE_BUNDLE_SCHEMA,
  packEvidenceBundle,
  packSiblingContext,
  type EvidenceBundleItem,
} from "../src/p59-evidence-bundle.ts";
import {
  NEIGHBOR_CONTEXT_ROLE,
  neighborChunkTemporalOk,
  readChunkIndex,
  selectAdjacentSiblingChunks,
  type NeighborChunkRecord,
} from "../src/neighbor-passages.ts";

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
/** FTS-only recall: a foreign embedder id skips the dense leg deterministically. */
const FTS_ONLY = { embedderId: "test:fts-only" } as const;
const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scope: (id?: string) => ScopeRecord;
}

function setup(options: { now?: () => number } = {}): Harness {
  const engine = new CortexEngine({ now: options.now ?? (() => NOW) });
  engines.push(engine);
  const human = generateKeypair("human:neighbor-curator", "human");
  engine.registerPrincipal(human);
  let scopeIndex = 0;
  return {
    engine,
    human,
    scope: (id?: string) => {
      scopeIndex += 1;
      return engine.createScope(
        { name: `Scope ${scopeIndex}`, kind: "team", ...(id ? { id } : {}) },
        human,
      );
    },
  };
}

interface ChunkSpec {
  content: string;
  sourceUri: string;
  chunkIndex?: number;
  chunkCount?: number;
  startLine?: number;
  endLine?: number;
  headingPath?: string[];
  page?: number;
  validAt?: number;
  sourceClass?: string;
  metadata?: Record<string, unknown>;
}

async function recordChunk(
  harness: Harness,
  scopeId: string,
  spec: ChunkSpec,
): Promise<EvidenceRecord> {
  const headingPath = spec.headingPath ?? ["ADR 7", "Section"];
  const heading = headingPath[headingPath.length - 1] ?? "";
  return harness.engine.recordEvidence(
    {
      scopeId,
      content: spec.content,
      sourceUri: spec.sourceUri,
      sourceClass: spec.sourceClass ?? "doc",
      ...(spec.validAt !== undefined ? { validAt: spec.validAt } : {}),
      metadata: {
        ...(spec.chunkIndex !== undefined ? { chunkIndex: spec.chunkIndex } : {}),
        ...(spec.chunkCount !== undefined ? { chunkCount: spec.chunkCount } : {}),
        ...(spec.startLine !== undefined ? { startLine: spec.startLine } : {}),
        ...(spec.endLine !== undefined ? { endLine: spec.endLine } : {}),
        ...(spec.page !== undefined ? { pageNumber: spec.page } : {}),
        headingPath,
        heading,
        ...(spec.metadata ?? {}),
      },
    },
    harness.human,
  );
}

const ADR_URI = "upload://engineering/adr-0007-lantern-ledger.md";
const ADR_CHUNKS: readonly ChunkSpec[] = [
  {
    sourceUri: ADR_URI,
    content: "# ADR 7\n\n## Context\n\nalpha opening context for the lantern ledger architecture.",
    chunkIndex: 0,
    chunkCount: 3,
    startLine: 3,
    endLine: 4,
    headingPath: ["ADR 7", "Context"],
    page: 11,
  },
  {
    sourceUri: ADR_URI,
    content: "# ADR 7\n\n## Decision\n\nsaffron zebra decision statement unique middle chunk.",
    chunkIndex: 1,
    chunkCount: 3,
    startLine: 6,
    endLine: 7,
    headingPath: ["ADR 7", "Decision"],
    page: 12,
  },
  {
    sourceUri: ADR_URI,
    content: "# ADR 7\n\n## Consequences\n\nomega consequence outcome closing passage.",
    chunkIndex: 2,
    chunkCount: 3,
    startLine: 9,
    endLine: 10,
    headingPath: ["ADR 7", "Consequences"],
    page: 13,
  },
];

async function seedAdr(harness: Harness, scopeId: string): Promise<EvidenceRecord[]> {
  const records: EvidenceRecord[] = [];
  for (const spec of ADR_CHUNKS) {
    records.push(await recordChunk(harness, scopeId, spec));
  }
  return records;
}

const ADR_QUERY = "saffron zebra";

describe("p59 safe sibling-context packing", () => {
  function requiredItem(neighbors?: EvidenceBundleItem["neighbors"]): EvidenceBundleItem {
    return {
      id: "ev-rule",
      role: "decisive_quote",
      quote: "The public API requires durations in milliseconds.",
      sourceUri: "upload://policy.md",
      contentHash: "hash-rule",
      locator: {
        kind: "section",
        sourceUri: "upload://policy.md",
        headingPath: ["3 Durations"],
        section: "3 Durations",
        startLine: 12,
        endLine: 14,
      },
      ...(neighbors !== undefined ? { neighbors } : {}),
    };
  }

  function neighbor(
    id: string,
    quote: string,
    overrides: Partial<NonNullable<EvidenceBundleItem["neighbors"]>[number]> = {},
  ): NonNullable<EvidenceBundleItem["neighbors"]>[number] {
    return {
      id,
      quote,
      sourceUri: "upload://policy.md",
      contentHash: `hash-${id}`,
      chunkIndex: 2,
      direction: "next",
      locator: {
        kind: "section",
        sourceUri: "upload://policy.md",
        headingPath: ["3 Durations"],
        section: "3 Durations",
        startLine: 16,
        endLine: 18,
      },
      ...overrides,
    };
  }

  test("packs nested sibling context whole from leftover budget with exact locators", () => {
    const small = neighbor("nb-small", "Numbers are emitted verbatim without rounding.");
    const second = neighbor("nb-second", "Seconds remain only for the legacy exporter.", {
      chunkIndex: 3,
      direction: "previous",
      locator: {
        kind: "section",
        sourceUri: "upload://policy.md",
        section: "3.2 Legacy",
        startLine: 30,
        endLine: 31,
      },
    });
    const result = packEvidenceBundle([requiredItem([small, second])], {
      maxTokens: 512,
    });

    expect(result.schema).toBe(EVIDENCE_BUNDLE_SCHEMA);
    expect(result.complete).toBe(true);
    expect(result.items).toHaveLength(1);
    const packed = result.items[0];
    expect(packed?.quote).toBe("The public API requires durations in milliseconds.");
    expect(packed?.neighbors).toHaveLength(2);
    expect(packed?.neighbors?.map((entry) => entry.id)).toEqual(["nb-small", "nb-second"]);
    expect(packed?.neighbors?.map((entry) => entry.quote)).toEqual([small.quote, second.quote]);
    expect(packed?.neighbors?.[0]?.chunkIndex).toBe(2);
    expect(packed?.neighbors?.[0]?.direction).toBe("next");
    expect(packed?.neighbors?.[1]?.locator).toMatchObject({
      sourceUri: "upload://policy.md",
      section: "3.2 Legacy",
      startLine: 30,
      endLine: 31,
    });
    expect(packed?.neighbors?.[0]?.citation).toContain("upload://policy.md");
    expect(packed?.neighbors?.[0]?.citation).toContain("L16\u2013L18");
    expect(result.packedNeighborIds).toEqual(["nb-small", "nb-second"]);
    expect(result.omittedNeighborIds).toEqual([]);
    expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(512);

    const parsed = JSON.parse(result.serialized) as {
      items: Array<{ neighbors: Array<{ quote: string; locator: Record<string, unknown> }> }>;
    };
    expect(parsed.items[0]?.neighbors[0]?.quote).toBe(small.quote);
    expect(parsed.items[0]?.neighbors[1]?.quote).toBe(second.quote);
  });

  test("never slices an oversized sibling quote and omits it whole under budget pressure", () => {
    const huge = "H".repeat(5_000);
    const small = neighbor("nb-small", "Numbers are emitted verbatim without rounding.");
    const result = packEvidenceBundle(
      [
        requiredItem([
          neighbor("nb-huge", huge),
          small,
        ]),
      ],
      { maxTokens: 512 },
    );

    expect(result.complete).toBe(true);
    expect(result.items[0]?.quote).toBe("The public API requires durations in milliseconds.");
    expect(result.omittedNeighborIds).toContain("nb-huge");
    expect(result.packedNeighborIds).toContain("nb-small");
    expect(result.items[0]?.neighbors?.map((entry) => entry.id)).toEqual(["nb-small"]);
    expect(result.items[0]?.neighbors?.[0]?.quote).toBe(small.quote);
    expect(result.serialized).not.toContain(huge.slice(0, 24));
    expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(512);

    const requiredOnly = packEvidenceBundle([requiredItem()], {
      maxTokens: 200,
      includeOptional: false,
    });
    const tight = packEvidenceBundle(
      [requiredItem([neighbor("nb-a", "First sibling passage."), neighbor("nb-b", "Second sibling passage.")])],
      { maxTokens: requiredOnly.usedTokens },
    );
    expect(tight.complete).toBe(true);
    expect(tight.items[0]?.quote).toBe(requiredOnly.items[0]?.quote);
    expect(tight.items[0]?.neighbors).toBeUndefined();
    expect(tight.omittedNeighborIds.sort()).toEqual(["nb-a", "nb-b"]);
    expect(estimateTokensCount(tight.context)).toBeLessThanOrEqual(requiredOnly.usedTokens);
  });

  test("independent optional neighbor_context role items pack only from leftover budget", () => {
    const base: EvidenceBundleItem = requiredItem();
    const asNeighborItem: EvidenceBundleItem = {
      id: "nb-role",
      role: "neighbor_context",
      quote: "Adjacent sibling clause.",
      sourceUri: "upload://policy.md",
      chunkIndex: 0,
      locator: {
        kind: "section",
        sourceUri: "upload://policy.md",
        section: "3 Durations",
        startLine: 20,
        endLine: 21,
      },
    };
    const tightBudget = packEvidenceBundle([base], {
      maxTokens: 200,
      includeOptional: false,
    }).usedTokens;
    const tight = packEvidenceBundle([base, asNeighborItem], {
      maxTokens: tightBudget,
    });
    expect(tight.complete).toBe(true);
    expect(tight.items.map((entry) => entry.id)).toEqual(["ev-rule"]);
    expect(tight.omittedOptionalItemIds).toContain("nb-role");
    expect(tight.omittedNeighborIds).toContain("nb-role");
    expect(tight.packedNeighborIds).toEqual([]);

    const roomy = packEvidenceBundle([base, asNeighborItem], { maxTokens: 512 });
    expect(roomy.items.map((entry) => entry.id)).toEqual(["ev-rule", "nb-role"]);
    expect(roomy.items[1]?.role).toBe("neighbor_context");
    expect(roomy.packedNeighborIds).toContain("nb-role");
    expect(roomy.items[0]?.quote).toBe(base.quote);
  });

  test("packSiblingContext merges per-item sibling lists and honours exact serialized budgets", () => {
    const item = requiredItem();
    const siblings = new Map([
      [
        item.id,
        [
          neighbor("nb-1", "First adjacent clause."),
          neighbor("nb-2", "Second adjacent clause.", { chunkIndex: 3, direction: "previous" }),
        ],
      ],
    ]);
    const requiredOnly = packEvidenceBundle([item], {
      maxTokens: 512,
      includeOptional: false,
    });
    for (const maxTokens of [64, 128, 192, 256, 512, 1024]) {
      const result = packSiblingContext([item], siblings, { maxTokens });
      expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(maxTokens);
      expect(result.usedTokens).toBe(estimateTokensCount(result.context));
      if (maxTokens >= requiredOnly.usedTokens) {
        expect(result.complete).toBe(true);
        for (const packedItem of result.items) expect(packedItem.quote).toBe(item.quote);
      }
      for (const packedNeighbor of result.items[0]?.neighbors ?? []) {
        const original = siblings.get(item.id)?.find((entry) => entry.id === packedNeighbor.id);
        expect(original).toBeDefined();
        expect(packedNeighbor.quote).toBe(original?.quote as string);
        expect(result.serialized).toContain(JSON.stringify(original?.quote as string).slice(1, -1));
      }
      if (result.items[0]?.neighbors !== undefined) {
        expect(result.items[0]?.neighbors?.every((entry) => entry.required === false)).toBe(true);
      }
    }
  });
});

describe("adjacent sibling selection primitives", () => {
  function chunk(
    id: string,
    chunkIndex: number | undefined,
    startLine: number,
    overrides: Partial<NeighborChunkRecord> = {},
  ): NeighborChunkRecord {
    return {
      id,
      scopeId: "scope-1",
      sourceUri: "upload://doc.md",
      content: `chunk ${id}`,
      contentHash: `hash-${id}`,
      integrity: "verified_internal",
      recordedAt: 1,
      status: "active",
      metadata: {
        ...(chunkIndex !== undefined ? { chunkIndex } : {}),
        startLine,
        endLine: startLine,
      },
      ...overrides,
    };
  }

  test("resolves exact chunkIndex - 1 / chunkIndex + 1 without skipping gaps", () => {
    const chunks: NeighborChunkRecord[] = [
      chunk("c0", 0, 1),
      chunk("c1", 1, 5),
      chunk("c2", 2, 9),
      chunk("c3", 3, 13),
    ];
    expect(selectAdjacentSiblingChunks(chunks[1] as NeighborChunkRecord, chunks)).toMatchObject({
      previous: { record: { id: "c0" }, chunkIndex: 0, offset: -1, direction: "previous" },
      next: { record: { id: "c2" }, chunkIndex: 2, offset: 1, direction: "next" },
    });
    // Retracted/forgotten middle chunk leaves a real gap: c0 sees no immediate next.
    const gapped: NeighborChunkRecord[] = chunks.map((entry) =>
      entry.id === "c1" ? { ...entry, status: "retracted" } : entry,
    );
    const selection = selectAdjacentSiblingChunks(chunks[0] as NeighborChunkRecord, gapped);
    expect(selection.previous).toBeUndefined();
    expect(selection.next).toBeUndefined();
    const afterGap = selectAdjacentSiblingChunks(chunks[2] as NeighborChunkRecord, gapped);
    expect(afterGap.previous).toBeUndefined();
    expect(afterGap.next?.record.id).toBe("c3");
  });

  test("falls back to reading order when legacy records lack chunkIndex metadata", () => {
    const chunks: NeighborChunkRecord[] = [
      chunk("c0", undefined, 1),
      chunk("c1", undefined, 5),
      chunk("c2", undefined, 9),
    ];
    const selection = selectAdjacentSiblingChunks(chunks[1] as NeighborChunkRecord, chunks);
    expect(selection.previous?.record.id).toBe("c0");
    expect(selection.next?.record.id).toBe("c2");
    expect(selection.previous?.chunkIndex).toBe(0);
    expect(selection.next?.chunkIndex).toBe(2);
    expect(readChunkIndex({ chunk_index: "4" })).toBe(4);
    expect(readChunkIndex({ chunkIndex: 0 })).toBe(0);
  });

  test("respects temporal asOf validity on neighbour records", () => {
    const base = chunk("c1", 1, 5, { recordedAt: 1_000, validAt: 2_000 });
    expect(neighborChunkTemporalOk(base, {})).toBe(true);
    expect(neighborChunkTemporalOk(base, { asOfValid: 1_999 })).toBe(false);
    expect(neighborChunkTemporalOk(base, { asOfValid: 2_000 })).toBe(true);
    expect(neighborChunkTemporalOk(base, { asOfRecorded: 999 })).toBe(false);
    expect(neighborChunkTemporalOk({ ...base, expiredAt: 1_500 }, {})).toBe(false);
    expect(neighborChunkTemporalOk({ ...base, expiredAt: 1_500 }, { asOfRecorded: 1_400 })).toBe(true);
    expect(neighborChunkTemporalOk({ ...base, status: "retracted" })).toBe(false);
  });
});

describe("engine recall includeNeighbors — opt-in adjacent passage expansion", () => {
  test("default and explicit-false recall stay byte-compatible; single-chunk source has no neighbors", async () => {
    const harness = setup();
    const scope = harness.scope();
    await seedAdr(harness, scope.id);
    const single = await recordChunk(harness, scope.id, {
      sourceUri: "upload://engineering/single-note.md",
      content: "Standalone wharf oracle note without siblings.",
      chunkIndex: 0,
      chunkCount: 1,
      startLine: 1,
      endLine: 2,
      headingPath: ["Standalone"],
    });

    const base = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      ...FTS_ONLY,
    });
    const explicitFalse = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      includeNeighbors: false,
      ...FTS_ONLY,
    });
    expect(base.status).toBe("ok");
    expect(base.items[0]?.neighbors).toBeUndefined();
    expect(explicitFalse.items).toEqual(base.items);
    expect(explicitFalse.fencedContext).toBe(base.fencedContext);
    expect(explicitFalse.stats.usedTokens).toBe(base.stats.usedTokens);
    expect(explicitFalse.stats.neighborsIncluded).toBeUndefined();

    const singleHit = await harness.engine.recall({
      scopeId: scope.id,
      query: "wharf oracle",
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(singleHit.items[0]?.id).toBe(single.id);
    expect(singleHit.items[0]?.neighbors).toBeUndefined();
    expect(singleHit.stats.neighborsIncluded).toBe(0);
  });

  test("attaches previous and next chunks with exact verified locators and labelled context", async () => {
    const harness = setup();
    const scope = harness.scope();
    const chunks = await seedAdr(harness, scope.id);
    const response = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.items).toHaveLength(1);
    const top = response.items[0];
    expect(top?.id).toBe(chunks[1]?.id);
    expect(top?.content).toBe(ADR_CHUNKS[1]?.content);
    expect(top?.locator?.sourceUri).toBe(ADR_URI);
    expect(top?.neighbors).toHaveLength(2);
    expect(response.stats.neighborsIncluded).toBe(2);
    expect((response.stats.usedTokens ?? 0)).toBeLessThanOrEqual(2000);
    expect(estimateTokensCount(response.fencedContext)).toBeLessThanOrEqual(2000);

    const [previous, next] = top?.neighbors ?? [];
    expect(previous).toMatchObject({
      id: chunks[0]?.id,
      type: "evidence",
      role: NEIGHBOR_CONTEXT_ROLE,
      adjacentTo: top?.id,
      direction: "previous",
      offset: -1,
      chunkIndex: 0,
      quote: ADR_CHUNKS[0]?.content,
      content: ADR_CHUNKS[0]?.content,
      sourceUri: ADR_URI,
      startLine: 3,
      endLine: 4,
      page: 11,
      section: "Context",
      locatorVerified: true,
    });
    expect(previous?.locator).toMatchObject({
      sourceUri: ADR_URI,
      startLine: 3,
      endLine: 4,
      page: 11,
      section: "Context",
      quote: ADR_CHUNKS[0]?.content,
    });
    expect(previous?.citation).toContain("upload://engineering/adr-0007-lantern-ledger.md");
    expect(previous?.citation).toContain("L3\u2013L4");
    expect(next).toMatchObject({
      id: chunks[2]?.id,
      role: NEIGHBOR_CONTEXT_ROLE,
      adjacentTo: top?.id,
      direction: "next",
      offset: 1,
      chunkIndex: 2,
      quote: ADR_CHUNKS[2]?.content,
      sourceUri: ADR_URI,
      startLine: 9,
      endLine: 10,
      page: 13,
      section: "Consequences",
      locatorVerified: true,
    });
    expect(next?.locator).toMatchObject({
      sourceUri: ADR_URI,
      startLine: 9,
      endLine: 10,
      page: 13,
      section: "Consequences",
      quote: ADR_CHUNKS[2]?.content,
    });

    // Exact locators independently verify against the live evidence record.
    for (const neighbor of [previous, next]) {
      const record = harness.engine.getEvidence(neighbor?.id as string) as EvidenceRecord;
      const verification = verifyEvidenceLocator(neighbor?.locator as never, {
        content: record.content ?? "",
        contentHash: record.contentHash,
        sourceUri: record.sourceUri,
        metadata: record.metadata,
      });
      expect(verification).toEqual({ verified: true, reasons: [] });
    }

    expect(response.fencedContext).toContain(`[neighbor_context ${chunks[0]?.id} of=${top?.id}`);
    expect(response.fencedContext).toContain(`direction=previous chunkIndex=0`);
    expect(response.fencedContext).toContain(ADR_CHUNKS[0]?.content as string);
    expect(response.fencedContext).toContain(ADR_CHUNKS[2]?.content as string);
    expect(response.fencedContext).toContain(`page=11`);
    expect(response.fencedContext).toContain(`section=Context`);

    // Boundary chunk: first chunk has only its next sibling.
    const head = await harness.engine.recall({
      scopeId: scope.id,
      query: "alpha opening lantern ledger",
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(head.items[0]?.id).toBe(chunks[0]?.id);
    expect(head.items[0]?.neighbors?.map((entry) => entry.direction)).toEqual(["next"]);
    expect(head.items[0]?.neighbors?.[0]?.id).toBe(chunks[1]?.id);
  });

  test("respects forget() tombstones and never resurrects a retracted sibling", async () => {
    const harness = setup();
    const scope = harness.scope();
    const chunks = await seedAdr(harness, scope.id);
    harness.engine.forget(
      {
        evidenceId: chunks[2]?.id as string,
        reason: "neighbor tombstone test",
        cryptoShred: false,
      },
      harness.human,
    );

    const response = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(response.items[0]?.id).toBe(chunks[1]?.id);
    expect(response.items[0]?.neighbors?.map((entry) => entry.id)).toEqual([
      chunks[0]?.id as string,
    ]);
    expect(response.items[0]?.neighbors?.some((entry) => entry.id === chunks[2]?.id)).toBe(false);
    expect(response.fencedContext).not.toContain(ADR_CHUNKS[2]?.content as string);

    // Forgetting the middle chunk leaves an exact-ordinal gap; edge chunks do
    // not jump over the tombstone to attach a non-adjacent sibling.
    const secondHarness = setup();
    const secondScope = secondHarness.scope();
    const secondChunks = await seedAdr(secondHarness, secondScope.id);
    secondHarness.engine.forget(
      {
        evidenceId: secondChunks[1]?.id as string,
        reason: "middle chunk tombstone",
        cryptoShred: false,
      },
      secondHarness.human,
    );
    const edge = await secondHarness.engine.recall({
      scopeId: secondScope.id,
      query: "alpha opening lantern ledger",
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(edge.items[0]?.id).toBe(secondChunks[0]?.id);
    expect(edge.items[0]?.neighbors?.map((entry) => entry.id) ?? []).toEqual([]);
  });

  test("respects asOfValid and asOfRecorded windows for sibling chunks", async () => {
    const harness = setup();
    const scope = harness.scope();
    await recordChunk(harness, scope.id, {
      ...ADR_CHUNKS[0]!,
      validAt: NOW - 3_000,
    });
    await recordChunk(harness, scope.id, {
      ...ADR_CHUNKS[1]!,
      validAt: NOW - 2_000,
    });
    await recordChunk(harness, scope.id, {
      ...ADR_CHUNKS[2]!,
      validAt: NOW + 10_000,
    });
    const asOfValid = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      asOfValid: NOW,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(asOfValid.items[0]?.neighbors?.map((entry) => entry.chunkIndex)).toEqual([0]);

    let clock = NOW;
    const recordedHarness = setup({ now: () => clock });
    const recordedScope = recordedHarness.scope();
    await recordChunk(recordedHarness, recordedScope.id, ADR_CHUNKS[0]!);
    await recordChunk(recordedHarness, recordedScope.id, ADR_CHUNKS[1]!);
    clock = NOW + 5_000;
    await recordChunk(recordedHarness, recordedScope.id, ADR_CHUNKS[2]!);
    const asOfRecorded = await recordedHarness.engine.recall({
      scopeId: recordedScope.id,
      query: ADR_QUERY,
      k: 1,
      asOfRecorded: NOW + 500,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(asOfRecorded.items[0]?.neighbors?.map((entry) => entry.chunkIndex)).toEqual([0]);
  });

  test("keeps scope-before-top-k isolation in single- and multi-scope recall", async () => {
    const harness = setup();
    const scopeA = harness.scope("scope:neighbors-a");
    const scopeB = harness.scope("scope:neighbors-b");
    const chunksA = await seedAdr(harness, scopeA.id);
    // B has the same sourceUri and an adjacent ordinal, with a foreign text.
    const foreign = await recordChunk(harness, scopeB.id, {
      sourceUri: ADR_URI,
      content: "foreign scope sibling must never leak as neighbor",
      chunkIndex: 2,
      chunkCount: 3,
      startLine: 9,
      endLine: 10,
      headingPath: ["ADR 7", "Foreign"],
      page: 13,
    });

    const single = await harness.engine.recall({
      scopeId: scopeA.id,
      query: ADR_QUERY,
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(single.items[0]?.scopeId).toBe(scopeA.id);
    expect(single.items[0]?.neighbors?.every((entry) => entry.scopeId === scopeA.id)).toBe(true);
    expect(single.items[0]?.neighbors?.some((entry) => entry.id === foreign.id)).toBe(false);
    expect(single.fencedContext).not.toContain("foreign scope sibling");

    const multi = await harness.engine.recall({
      scopeIds: [scopeA.id, scopeB.id],
      query: ADR_QUERY,
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(multi.status).toBe("ok");
    expect(multi.items[0]?.id).toBe(chunksA[1]?.id);
    expect(multi.items[0]?.neighbors?.every((entry) => entry.scopeId === scopeA.id)).toBe(true);
    expect(multi.scopeFacets?.map((facet) => facet.scopeId)).toEqual([scopeA.id]);
    expect(multi.fencedContext).toContain(`scope=${scopeA.id}`);
    expect(multi.fencedContext).not.toContain("foreign scope sibling");
  });

  test("packs neighbors atomically under maxTokens without truncating the decisive quote", async () => {
    const harness = setup();
    const scope = harness.scope();
    await seedAdr(harness, scope.id);
    const decisive = ADR_CHUNKS[1]?.content as string;

    const roomy = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      maxTokens: 512,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(roomy.items[0]?.content).toBe(decisive);
    expect(roomy.items[0]?.neighbors?.map((entry) => entry.chunkIndex)).toEqual([0, 2]);
    expect((roomy.stats.usedTokens ?? 0)).toBeLessThanOrEqual(512);
    expect(estimateTokensCount(roomy.fencedContext)).toBeLessThanOrEqual(512);

    const one = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      maxTokens: 160,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(one.items[0]?.content).toBe(decisive);
    expect(one.items[0]?.neighbors?.map((entry) => entry.chunkIndex)).toEqual([0]);
    expect(one.items[0]?.neighbors?.[0]?.quote).toBe(ADR_CHUNKS[0]?.content);
    expect((one.stats.usedTokens ?? 0)).toBeLessThanOrEqual(160);
    expect(estimateTokensCount(one.fencedContext)).toBeLessThanOrEqual(160);
    expect(one.fencedContext).not.toContain(ADR_CHUNKS[2]?.content as string);

    const none = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      maxTokens: 100,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(none.items[0]?.content).toBe(decisive);
    expect(none.items[0]?.neighbors).toBeUndefined();
    expect((none.stats.usedTokens ?? 0)).toBeLessThanOrEqual(100);
    expect(estimateTokensCount(none.fencedContext)).toBeLessThanOrEqual(100);
    expect(none.fencedContext).not.toContain(ADR_CHUNKS[0]?.content as string);
    expect(none.fencedContext).not.toContain(ADR_CHUNKS[2]?.content as string);
  });

  test("evidenceOnly + includeNeighbors keeps exact verified evidence passages only", async () => {
    const harness = setup();
    const scope = harness.scope();
    const chunks = await seedAdr(harness, scope.id);
    await harness.engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "adr#decision",
        content: "The saffron zebra decision is unique.",
        derivedFrom: [chunks[1]?.id as string],
      },
      harness.human,
    );

    const plain = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 2,
      evidenceOnly: true,
      ...FTS_ONLY,
    });
    expect(plain.items.every((item) => item.type === "evidence")).toBe(true);
    expect(plain.items.every((item) => item.neighbors === undefined)).toBe(true);

    const withNeighbors = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 2,
      evidenceOnly: true,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(withNeighbors.status).toBe("ok");
    expect(withNeighbors.items.every((item) => item.type === "evidence")).toBe(true);
    const top = withNeighbors.items.find((item) => item.id === chunks[1]?.id);
    expect(top).toBeDefined();
    expect(top?.neighbors).toHaveLength(2);
    for (const neighbor of top?.neighbors ?? []) {
      expect(neighbor.type).toBe("evidence");
      expect(neighbor.role).toBe(NEIGHBOR_CONTEXT_ROLE);
      expect(neighbor.locatorVerified).toBe(true);
      expect(neighbor.locator.quote).toBe(neighbor.quote);
      expect(neighbor.quote.length).toBeGreaterThan(0);
    }
  });

  test("fallback reading-order expansion works for legacy records without chunkIndex", async () => {
    const harness = setup();
    const scope = harness.scope();
    const uri = "upload://legacy/adr-no-index.md";
    for (const [index, spec] of ADR_CHUNKS.entries()) {
      await recordChunk(harness, scope.id, {
        ...spec,
        sourceUri: uri,
        chunkIndex: undefined,
        chunkCount: undefined,
        startLine: index * 4 + 1,
        endLine: index * 4 + 2,
      });
    }
    const response = await harness.engine.recall({
      scopeId: scope.id,
      query: ADR_QUERY,
      k: 1,
      includeNeighbors: true,
      ...FTS_ONLY,
    });
    expect(response.items[0]?.neighbors?.map((entry) => entry.direction)).toEqual([
      "previous",
      "next",
    ]);
    expect(response.items[0]?.neighbors?.map((entry) => entry.chunkIndex)).toEqual([0, 2]);
  });
});

describe("verbatim citation & locator conformance across source formats", () => {
  interface FormatCase {
    key: string;
    uri: string;
    content: string;
    metadata: Record<string, unknown>;
    quote: string;
    nonVerbatim: string;
    expectedKind: EvidenceLocatorKind;
  }
  const CASES: readonly FormatCase[] = [
    {
      key: "code",
      uri: "github://acme/repo/src/exporters/legacy.ts",
      content:
        "export function formatDuration(valueMs: number): string {\n  return `${valueMs}ms`;\n}",
      metadata: {
        headingPath: ["src/exporters/legacy.ts#formatDuration"],
        heading: "formatDuration",
        startLine: 18,
        endLine: 20,
        symbolId: "src/exporters/legacy.ts#formatDuration",
      },
      quote: "export function formatDuration(valueMs: number): string {",
      nonVerbatim: "EXPORT FUNCTION FORMATDURATION(VALUEMS: NUMBER): STRING {",
      expectedKind: "section",
    },
    {
      key: "markdown",
      uri: "upload://policy.md",
      content:
        "Security > Approvals\n\nEvery production change needs a director approval before merge.",
      metadata: {
        headingPath: ["Security", "Approvals"],
        heading: "Approvals",
        startLine: 42,
        endLine: 58,
      },
      quote: "Every production change needs a director approval before merge.",
      nonVerbatim: "every production change needs a director approval before merge.",
      expectedKind: "section",
    },
    {
      key: "pdf",
      uri: "upload://Supplier Agreement.pdf",
      content:
        "## Page 17\n\n## 8.2\n\nEither party may terminate this agreement with thirty (30) days written notice.",
      metadata: {
        format: "pdf",
        pageNumber: 17,
        headingPath: ["Page 17", "8.2"],
        heading: "8.2",
        startLine: 40,
        endLine: 42,
      },
      quote: "Either party may terminate this agreement with thirty (30) days written notice.",
      nonVerbatim: "Either party may terminate this agreement with thirty (30) days WRITTEN notice.",
      expectedKind: "page",
    },
    {
      key: "csv",
      uri: "upload://budget.csv",
      content: "# Budget 2027\n\n| Metric | Q1 |\n| --- | --- |\n| Revenue | 100 |",
      metadata: {
        format: "csv",
        headingPath: ["Budget 2027"],
        heading: "Budget 2027",
        cellRange: "B3",
        startLine: 4,
        endLine: 5,
      },
      quote: "| Revenue | 100 |",
      nonVerbatim: "| Revenue | 1000 |",
      expectedKind: "table_cell",
    },
    {
      key: "json",
      uri: "upload://config.json",
      content: "# Config\n\n## Limits\n\nThe hard quota is 70 units per tenant.",
      metadata: {
        format: "json",
        headingPath: ["Config", "Limits"],
        heading: "Limits",
        startLine: 7,
        endLine: 8,
      },
      quote: "The hard quota is 70 units per tenant.",
      nonVerbatim: "The hard quota is 71 units per tenant.",
      expectedKind: "section",
    },
    {
      key: "html",
      uri: "upload://page.html",
      content: "# Operations Handbook\n\n## Escalation\n\nPage the duty engineer within 15 minutes.",
      metadata: {
        format: "html",
        headingPath: ["Operations Handbook", "Escalation"],
        heading: "Escalation",
        startLine: 12,
        endLine: 14,
      },
      quote: "Page the duty engineer within 15 minutes.",
      nonVerbatim: "Page the duty engineer within fifteen minutes.",
      expectedKind: "section",
    },
  ];

  test("extracts, verifies and formats an exact locator for every format", () => {
    for (const entry of CASES) {
      const locator = extractEvidenceLocator({
        content: entry.content,
        sourceUri: entry.uri,
        contentHash: `hash-${entry.key}`,
        metadata: entry.metadata,
      });
      expect(locator.kind).toBe(entry.expectedKind);
      expect(locator.sourceUri).toBe(entry.uri);
      expect(locator.contentHash).toBe(`hash-${entry.key}`);
      expect(verifyEvidenceLocator(locator, {
        content: entry.content,
        contentHash: `hash-${entry.key}`,
        sourceUri: entry.uri,
        metadata: entry.metadata,
      })).toEqual({ verified: true, reasons: [] });
      const rendered = formatEvidenceLocator(locator);
      expect(rendered.length).toBeGreaterThan(0);
      if (entry.key === "pdf") {
        expect(locator.page).toBe(17);
        expect(locator.section).toBe("8.2");
        expect(rendered).toContain("p. 17");
        expect(rendered).toContain("\u00a78.2");
      }
      if (entry.key === "csv") {
        expect(locator.sheet).toBe("Budget 2027");
        expect(locator.cellRange).toBe("B3");
      }
      if (entry.key === "markdown") {
        expect(locator.startLine).toBe(42);
        expect(locator.endLine).toBe(58);
      }
    }
  });

  test("verbatim quotes accept, case/paraphrase reject, and multi-hop pinned citations resolve 100%", async () => {
    const harness = setup();
    const scope = harness.scope();
    const ids = new Map<string, string>();
    for (const entry of CASES) {
      const record = await recordChunk(harness, scope.id, {
        sourceUri: entry.uri,
        content: entry.content,
        metadata: entry.metadata,
      });
      ids.set(entry.key, record.id);
      const belief = await harness.engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: `format#${entry.key}`,
          content: entry.quote,
          derivedFrom: [record.id],
          quotes: [{ evidence_id: record.id, quote: entry.quote } as unknown as string],
        },
        harness.human,
      );
      expect(belief.metadata?.quotes).toEqual([entry.quote]);
      const resolved = await harness.engine.recall({
        scopeId: scope.id,
        query: entry.quote,
        k: 1,
        evidenceOnly: true,
        ...FTS_ONLY,
      });
      expect(resolved.items[0]?.id).toBe(record.id);
      expect(resolved.items[0]?.locator?.sourceUri).toBe(entry.uri);
      const resolvedRecord = harness.engine.getEvidence(record.id) as EvidenceRecord;
      expect(
        verifyEvidenceLocator(resolved.items[0]?.locator as never, {
          content: resolvedRecord.content ?? "",
          contentHash: resolvedRecord.contentHash,
          sourceUri: resolvedRecord.sourceUri,
          metadata: resolvedRecord.metadata,
        }),
      ).toEqual({ verified: true, reasons: [] });

      let failure: CortexError | undefined;
      try {
        await harness.engine.assertBelief(
          {
            scopeId: scope.id,
            kind: "fact",
            claimKey: `format#${entry.key}#bad`,
            content: entry.nonVerbatim,
            derivedFrom: [record.id],
            quotes: [{ evidence_id: record.id, quote: entry.nonVerbatim } as unknown as string],
          },
          harness.human,
        );
      } catch (error) {
        failure = error as CortexError;
      }
      expect(failure?.code).toBe("quote_not_verbatim");
      expect(failure?.details?.["cause"]).toBe("quote_not_verbatim");
    }

    // Multi-hop belief: every pinned quote resolves against its own parent.
    const multiHop = await harness.engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "format#multi_hop",
        content: "Durations use ms and the PDF termination clause needs thirty days.",
        derivedFrom: [ids.get("code") as string, ids.get("pdf") as string],
        quotes: [
          {
            evidence_id: ids.get("code"),
            quote: CASES[0]?.quote,
          } as unknown as string,
          {
            evidence_id: ids.get("pdf"),
            quote: CASES[2]?.quote,
          } as unknown as string,
        ],
      },
      harness.human,
    );
    expect(multiHop.standing).toBe("accepted");
    expect(multiHop.metadata?.quotes).toEqual([CASES[0]?.quote, CASES[2]?.quote]);

    // Misattribution across a sibling parent is rejected with quote_not_found.
    let misattributed: CortexError | undefined;
    try {
      await harness.engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "format#misattributed",
          content: "A misattributed multi-hop quote.",
          derivedFrom: [ids.get("code") as string, ids.get("pdf") as string],
          quotes: [
            {
              evidence_id: ids.get("code"),
              quote: CASES[2]?.quote,
            } as unknown as string,
          ],
        },
        harness.human,
      );
    } catch (error) {
      misattributed = error as CortexError;
    }
    expect(misattributed?.code).toBe("quote_not_found");
  });
});
