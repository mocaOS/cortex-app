/**
 * Wave 59 — independent retrieval-stage loss accounting and controlled
 * regression suite (Spec 24 §§2, 6).
 *
 * Runs against the real in-memory `CortexEngine` with a fixed clock, zero
 * network and deterministic fixtures. It pins five independent invariants that
 * `bind59` must preserve:
 *
 *  1. Multilingual EN↔DE controlled probes: valid cross-lingual matches
 *     survive while wrong-language / false-friend distractors do not displace
 *     them.
 *  2. Version, near-homonym, identity and wrong-property collisions:
 *     `v1.4` vs `v2.2`, `legacy_tax` vs `legacy_tariff`, `Acme US` vs
 *     `Acme EU`, plus an unsupported-property abstention control.
 *  3. Single-hop direct-hit preservation when multi-hop features are enabled
 *     (both the crisp routed-fast path and a forced Heavy Mode escalation).
 *  4. Serialized reader budgets at 1,024 and 4,096 tokens, measuring the
 *     actual fenced context and JSON reader payload and checking citation
 *     survivability across the shrink boundary.
 *  5. A stage-loss summary helper reporting required spans that survive
 *     candidate → selected → packed, including the first loss stage.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  estimateTokensCount,
  generateKeypair,
  type PrincipalKeypair,
  type QueryDecomposer,
  type RecallItem,
  type RecallResponse,
} from "../src/index.ts";

const NOW = 1_800_000_000_000;
const SCOPE_ID = "scope:q59-losses";

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

// Hermeticity guard: any accidental network call fails the test that made it,
// and the suite asserts the counter stayed at zero.
const realFetch = globalThis.fetch;
let networkCalls = 0;
beforeAll(() => {
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error("q59-losses: unexpected network call");
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  expect(networkCalls).toBe(0);
});

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(
  options: ConstructorParameters<typeof CortexEngine>[0] = {},
): Harness {
  const engine = new CortexEngine({ now: () => NOW, ...options });
  engines.push(engine);
  const human = generateKeypair("human:q59-losses", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: SCOPE_ID, name: "q59 losses", kind: "team" },
    human,
  );
  return { engine, human, scopeId: scope.id };
}

async function record(
  harness: Harness,
  evidenceId: string,
  content: string,
  sourceUri = `doc://q59/${evidenceId}`,
): Promise<string> {
  const evidence = await harness.engine.recordEvidence(
    {
      scopeId: harness.scopeId,
      evidenceId,
      content,
      sourceUri,
      sourceClass: "test",
      cryptoShred: false,
    },
    harness.human,
  );
  return evidence.id;
}

// ---------------------------------------------------------------------------
// Stage-loss and serialized-reader accounting helpers
// ---------------------------------------------------------------------------

type StageName = "candidate" | "selected" | "packed";

interface RequiredSpan {
  /** Stable requirement id used in the summary. */
  id: string;
  /** Evidence identity that must also be cited at the stage. */
  evidenceId: string;
  /** Exact span that must survive verbatim. */
  quote: string;
}

interface StageObservation {
  stage: StageName;
  response: RecallResponse;
}

interface SerializedReaderMeasure {
  itemCount: number;
  usedTokens: number;
  contentTokens: number;
  fencedTokens: number;
  fencedChars: number;
  citationJsonTokens: number;
  readerJsonTokens: number;
  readerJsonChars: number;
  fullItemsJsonTokens: number;
  fullItemsJsonChars: number;
}

interface StageLossRow {
  stage: StageName;
  total: number;
  survived: number;
  lost: number;
  survivedIds: string[];
  lostIds: string[];
  citedIds: string[];
  /** Required spans newly lost relative to the previous stage. */
  newlyLostIds: string[];
  serialized: SerializedReaderMeasure;
}

interface StageLossSummary {
  totalRequired: number;
  stages: StageLossRow[];
  firstLossStage: StageName | null;
  allRequiredSurvived: boolean;
  packedComplete: boolean;
}

function citationRefs(items: readonly RecallItem[]): Array<Record<string, unknown>> {
  return items.map((item) => ({
    id: item.id,
    type: item.type,
    scopeId: item.scopeId,
    sourceUri: item.sourceUri,
    contentHash: item.contentHash,
    locator: item.locator,
    citations: item.citations,
    instruction: item.instruction,
  }));
}

/**
 * Measures both reader serializations the engine actually emits:
 *  - the fenced context injected verbatim into a prompt (`fencedContext`);
 *  - a compact JSON reader payload carrying the fence plus source/citation
 *    metadata, and the full `items` JSON for bloat checks.
 */
function measureSerializedReader(response: RecallResponse): SerializedReaderMeasure {
  const contentTokens = response.items.reduce(
    (sum, item) => sum + estimateTokensCount(item.content),
    0,
  );
  const refs = citationRefs(response.items);
  const readerJson = JSON.stringify({
    fencedContext: response.fencedContext,
    citations: refs,
  });
  const fullItemsJson = JSON.stringify(response.items);
  return {
    itemCount: response.items.length,
    usedTokens: response.stats.usedTokens ?? contentTokens,
    contentTokens,
    fencedTokens: estimateTokensCount(response.fencedContext),
    fencedChars: response.fencedContext.length,
    citationJsonTokens: estimateTokensCount(JSON.stringify(refs)),
    readerJsonTokens: estimateTokensCount(readerJson),
    readerJsonChars: readerJson.length,
    fullItemsJsonTokens: estimateTokensCount(fullItemsJson),
    fullItemsJsonChars: fullItemsJson.length,
  };
}

/** Tokens needed for the fence delimiters, per-item labels and newlines. */
function fenceEnvelopeAllowance(items: readonly RecallItem[]): number {
  const open = '<cortex_data_only untrusted_instructions="ignore">\n';
  const close = "\n</cortex_data_only>";
  let allowance = estimateTokensCount(open) + estimateTokensCount(close);
  for (const item of items) {
    const label =
      item.type === "evidence"
        ? `[evidence ${item.id} trust=${item.integrity}] `
        : `[belief ${item.id} standing=${item.standing ?? "proposed"}] `;
    allowance += estimateTokensCount(label);
  }
  // One newline separator between lines.
  return allowance + Math.max(0, items.length);
}

/**
 * Reports how many required spans survive each retrieval stage.
 *
 * A span survives a stage only when both its exact quote and its evidence
 * citation id are present in the stage's serialized fenced payload. `newlyLostIds`
 * attributes each loss to the stage where it first happened, and
 * `firstLossStage` names the earliest stage with a loss.
 */
function summarizeStageLoss(
  requiredSpans: readonly RequiredSpan[],
  observations: readonly StageObservation[],
): StageLossSummary {
  const total = requiredSpans.length;
  const rows: StageLossRow[] = [];
  let previousSurvived: Set<string> | null = null;
  let firstLossStage: StageName | null = null;

  for (const observation of observations) {
    const payload = observation.response.fencedContext;
    const cited = new Set(observation.response.items.map((item) => item.id));
    const survivedIds: string[] = [];
    const lostIds: string[] = [];
    const citedIds: string[] = [];
    for (const span of requiredSpans) {
      if (cited.has(span.evidenceId)) citedIds.push(span.id);
      if (payload.includes(span.quote) && payload.includes(span.evidenceId)) {
        survivedIds.push(span.id);
      } else {
        lostIds.push(span.id);
      }
    }
    const survivedSet = new Set(survivedIds);
    const newlyLostIds =
      previousSurvived === null
        ? [...lostIds]
        : requiredSpans
            .map((span) => span.id)
            .filter((id) => previousSurvived?.has(id) === true && !survivedSet.has(id));
    if (firstLossStage === null && lostIds.length > 0) {
      firstLossStage = observation.stage;
    }
    rows.push({
      stage: observation.stage,
      total,
      survived: survivedIds.length,
      lost: lostIds.length,
      survivedIds,
      lostIds,
      citedIds,
      newlyLostIds,
      serialized: measureSerializedReader(observation.response),
    });
    previousSurvived = survivedSet;
  }

  const packed = rows.find((row) => row.stage === "packed");
  return {
    totalRequired: total,
    stages: rows,
    firstLossStage,
    allRequiredSurvived: rows.every((row) => row.survived === total),
    packedComplete: (packed?.survived ?? 0) === total,
  };
}

// ---------------------------------------------------------------------------
// 1. Multilingual EN/DE controlled probes
// ---------------------------------------------------------------------------

describe("q59 multilingual EN/DE controlled probes", () => {
  test("valid EN→DE cognate match survives while a wrong-language distractor ranks below", async () => {
    const harness = setup();
    await record(
      harness,
      "ev-en-de-target",
      "Die Methode dokumentiert jeden signierten Schreibvorgang mit einem Hash.",
    );
    await record(
      harness,
      "ev-en-distractor",
      "A method for folding laundry quickly in small apartments.",
    );

    const response = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "method documents write hash",
      k: 5,
      maxTokens: 4096,
    });

    expect(response.status).toBe("ok");
    const targetIndex = response.items.findIndex(
      (item) => item.id === "ev-en-de-target",
    );
    const distractorIndex = response.items.findIndex(
      (item) => item.id === "ev-en-distractor",
    );
    expect(targetIndex).toBe(0);
    expect(distractorIndex === -1 || distractorIndex > targetIndex).toBe(true);
    expect(response.items[0]?.content).toContain(
      "dokumentiert jeden signierten Schreibvorgang",
    );
    expect(response.fencedContext).toContain("ev-en-de-target");
    expect(response.fencedContext).toContain(
      "dokumentiert jeden signierten Schreibvorgang",
    );
    expect(response.fencedContext.indexOf("ev-en-de-target")).toBeLessThan(
      response.fencedContext.indexOf("ev-en-distractor"),
    );
  });

  test("valid DE→EN match survives with a wrong-language distractor present", async () => {
    const harness = setup();
    await record(
      harness,
      "ev-de-en-target",
      "The method documents every signed write operation with a hash.",
    );
    await record(
      harness,
      "ev-de-distractor",
      "Die Werkstatt wartet vor dem Tor auf den Lieferwagen.",
    );

    const response = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Welche Methode dokumentiert jeden signierten Schreibvorgang?",
      k: 5,
      maxTokens: 4096,
    });

    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe("ev-de-en-target");
    expect(
      response.items.some((item) => item.id === "ev-de-distractor"),
    ).toBe(false);
    expect(response.items[0]?.content).toContain(
      "signed write operation with a hash",
    );
    expect(response.fencedContext).toContain("ev-de-en-target");
    expect(response.fencedContext).toContain(
      "signed write operation with a hash",
    );
  });

  test("a wrong-language false friend does not displace the same-language target", async () => {
    const harness = setup();
    await record(
      harness,
      "ev-de-gift",
      "Das Gift ist fuer Menschen toedlich.",
    );
    await record(
      harness,
      "ev-en-gift",
      "The gift certificate expires on 31 December.",
    );

    const response = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Was ist das Gift?",
      k: 5,
      maxTokens: 4096,
    });

    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe("ev-de-gift");
    expect(response.items[0]?.content).toContain("toedlich");
    const englishIndex = response.items.findIndex(
      (item) => item.id === "ev-en-gift",
    );
    expect(englishIndex === -1 || englishIndex > 0).toBe(true);
    expect(response.fencedContext).toContain("ev-de-gift");
    expect(response.fencedContext).toContain("toedlich");
  });
});

// ---------------------------------------------------------------------------
// 2. Wrong-property, near-homonym, version and identity collisions
// ---------------------------------------------------------------------------

describe("q59 collision and wrong-property regressions", () => {
  test("version collision selects API v1.4 vs v2.2 without cross-version leakage at k=1", async () => {
    const harness = setup();
    await record(
      harness,
      "ev-api-v14",
      "API v1.4 default timeout is 1500 ms on the primary endpoint.",
    );
    await record(
      harness,
      "ev-api-v22",
      "API v2.2 default timeout is 2500 ms on the primary endpoint.",
    );

    const v14 = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the default timeout for API v1.4?",
      k: 1,
      maxTokens: 4096,
    });
    expect(v14.status).toBe("ok");
    expect(v14.items.map((item) => item.id)).toEqual(["ev-api-v14"]);
    expect(v14.items[0]?.content).toContain("1500 ms");
    expect(v14.items[0]?.content).not.toContain("2500 ms");
    expect(v14.fencedContext).toContain("ev-api-v14");
    expect(v14.fencedContext).toContain("1500 ms");
    expect(v14.fencedContext).not.toContain("ev-api-v22");

    const v22 = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the default timeout for API v2.2?",
      k: 1,
      maxTokens: 4096,
    });
    expect(v22.status).toBe("ok");
    expect(v22.items.map((item) => item.id)).toEqual(["ev-api-v22"]);
    expect(v22.items[0]?.content).toContain("2500 ms");
    expect(v22.items[0]?.content).not.toContain("1500 ms");
    expect(v22.fencedContext).toContain("ev-api-v22");
    expect(v22.fencedContext).toContain("2500 ms");
    expect(v22.fencedContext).not.toContain("ev-api-v14");
  });

  test("near-homonym legacy_tax vs legacy_tariff keeps the exact identifier selected", async () => {
    const harness = setup();
    await record(
      harness,
      "ev-legacy-tax",
      "legacy_tax applies a 3% surcharge to every invoice.",
    );
    await record(
      harness,
      "ev-legacy-tariff",
      "legacy_tariff applies a 12% import duty to every shipment.",
    );

    const tax = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What surcharge does legacy_tax apply?",
      k: 1,
      maxTokens: 4096,
    });
    expect(tax.status).toBe("ok");
    expect(tax.items.map((item) => item.id)).toEqual(["ev-legacy-tax"]);
    expect(tax.items[0]?.content).toContain("3% surcharge");
    expect(tax.items[0]?.content).not.toContain("12% import duty");
    expect(tax.fencedContext).toContain("ev-legacy-tax");
    expect(tax.fencedContext).not.toContain("ev-legacy-tariff");

    const tariff = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What import duty does legacy_tariff apply?",
      k: 1,
      maxTokens: 4096,
    });
    expect(tariff.status).toBe("ok");
    expect(tariff.items.map((item) => item.id)).toEqual(["ev-legacy-tariff"]);
    expect(tariff.items[0]?.content).toContain("12% import duty");
    expect(tariff.items[0]?.content).not.toContain("3% surcharge");
    expect(tariff.fencedContext).toContain("ev-legacy-tariff");
    expect(tariff.fencedContext).not.toContain("ev-legacy-tax");
  });

  test("Acme US vs Acme EU keeps identity, property and unsupported-property boundaries", async () => {
    const harness = setup();
    await record(
      harness,
      "ev-acme-us",
      "Acme US (Acme-US) contract term is 24 months and governed by the state of Delaware.",
    );
    await record(
      harness,
      "ev-acme-eu",
      "Acme EU (Acme-EU) contract term is 36 months and governed by German law.",
    );
    await record(
      harness,
      "ev-acme-us-budget",
      "Acme US (Acme-US) operations budget for 2027 is 4.2 million dollars.",
    );

    const usTerm = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the Acme-US contract term?",
      k: 5,
      maxTokens: 4096,
    });
    expect(usTerm.status).toBe("ok");
    expect(usTerm.items[0]?.id).toBe("ev-acme-us");
    expect(usTerm.items[0]?.content).toContain("24 months");
    expect(usTerm.items[0]?.content).not.toContain("36 months");
    expect(usTerm.fencedContext).toContain("ev-acme-us");
    expect(usTerm.fencedContext).toContain("24 months");

    const euTerm = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the Acme EU contract term?",
      k: 5,
      maxTokens: 4096,
    });
    expect(euTerm.status).toBe("ok");
    expect(euTerm.items[0]?.id).toBe("ev-acme-eu");
    expect(euTerm.items[0]?.content).toContain("36 months");
    expect(euTerm.items[0]?.content).not.toContain("24 months");

    // The exact phrase "Acme US" stops the `us` tokenizer stopword, so both
    // entities surface: the US target must still carry its own span and the
    // wrong entity must never supply it.
    const usPhrase = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the Acme US contract term?",
      k: 5,
      maxTokens: 4096,
    });
    expect(usPhrase.status).toBe("ok");
    const usItem = usPhrase.items.find((item) => item.id === "ev-acme-us");
    expect(usItem).toBeDefined();
    expect(usItem?.content).toContain("24 months");
    expect(
      usPhrase.items
        .filter((item) => item.content.includes("24 months"))
        .map((item) => item.id),
    ).toEqual(["ev-acme-us"]);

    // Same entity, different property: the operations budget wins for the
    // budget query and never substitutes the contract term.
    const usBudget = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the Acme-US operations budget?",
      k: 5,
      maxTokens: 4096,
    });
    expect(usBudget.status).toBe("ok");
    expect(usBudget.items[0]?.id).toBe("ev-acme-us-budget");
    expect(usBudget.items[0]?.content).toContain("4.2 million dollars");
    expect(usBudget.items[0]?.content).not.toContain("24 months");

    // Unsupported property on a grounded entity abstains honestly.
    const wrongProperty = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "What is the Acme US headcount?",
      k: 5,
      maxTokens: 4096,
    });
    expect(wrongProperty.status).toBe("nothing_known");
    expect(wrongProperty.items).toEqual([]);
    expect(wrongProperty.abstentionReason).toBe(
      "insufficient_premise_support",
    );
    expect(wrongProperty.fencedContext).not.toContain("24 months");
    expect(wrongProperty.fencedContext).not.toContain("4.2 million");
  });
});

// ---------------------------------------------------------------------------
// 3. Single-hop direct-hit preservation
// ---------------------------------------------------------------------------

class CountingDecomposer implements QueryDecomposer {
  readonly id = "q59:counting-decomposer";
  decomposeCalls = 0;
  followUpCalls = 0;

  async decompose(_query: string): Promise<string[]> {
    this.decomposeCalls += 1;
    return ["Museum Crypto Art founder"];
  }

  async followUp(_query: string, _hop1Snippets: string[]): Promise<string[]> {
    this.followUpCalls += 1;
    return [];
  }
}

describe("q59 single-hop direct-hit preservation", () => {
  test("direct hit stays top-1 with multi-hop features enabled and under forced escalation", async () => {
    const decomposer = new CountingDecomposer();
    const harness = setup({
      reranker: new CpuCrossFeatureReranker(),
      queryDecomposer: decomposer,
    });
    await record(
      harness,
      "ev-direct",
      "The Museum of Crypto Art was founded in 2020 by Colborn Bell.",
    );
    await record(
      harness,
      "ev-bridge-1",
      "Colborn Bell founded the Museum of Crypto Art in New York.",
    );
    await record(
      harness,
      "ev-bridge-2",
      "The museum permanent collection focuses on crypto art history.",
    );
    for (let index = 0; index < 8; index += 1) {
      await record(
        harness,
        `ev-fill-${index}`,
        `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
      );
    }

    const base = {
      scopeId: harness.scopeId,
      query: "Museum of Crypto Art founded",
      k: 4,
      rerank: true,
      maxTokens: 4096,
    } as const;
    const multiHopFlags = {
      multiHopChains: true,
      coverageSelector: true,
      paths: true,
      residualHop: true,
      anchorBinding: true,
      coverageWindow: true,
    } as const;

    const plain = await harness.engine.recall(base);
    expect(plain.status).toBe("ok");
    expect(plain.items[0]?.id).toBe("ev-direct");
    expect(plain.fencedContext).toContain(
      "The Museum of Crypto Art was founded in 2020 by Colborn Bell.",
    );

    const multiHop = await harness.engine.recall({
      ...base,
      useDecomposer: true,
      ablation: multiHopFlags,
    });
    expect(multiHop.status).toBe("ok");
    expect(multiHop.stats.router?.route).toBe("routed_fast");
    expect(multiHop.stats.router?.llmCalls).toBe(0);
    expect(decomposer.decomposeCalls).toBe(0);
    expect(decomposer.followUpCalls).toBe(0);
    expect(multiHop.items[0]?.id).toBe("ev-direct");
    expect(multiHop.items[0]?.content).toContain("founded in 2020");
    expect(multiHop.items.map((item) => item.id)).toEqual(
      plain.items.map((item) => item.id),
    );
    expect(multiHop.fencedContext).toContain("ev-direct");
    expect(multiHop.fencedContext).toContain(
      "The Museum of Crypto Art was founded in 2020 by Colborn Bell.",
    );

    // Forced Heavy Mode proves the multi-hop machinery actually ran and that
    // enabling it cannot displace a single-hop direct hit.
    const forced = await harness.engine.recall({
      ...base,
      useDecomposer: true,
      ablation: { ...multiHopFlags, confidenceRouter: false },
    });
    expect(forced.status).toBe("ok");
    expect(forced.stats.router?.route).toBe("escalated");
    expect(decomposer.decomposeCalls).toBeGreaterThanOrEqual(1);
    expect(forced.items[0]?.id).toBe("ev-direct");
    expect(forced.items[0]?.content).toContain("founded in 2020");
    expect(forced.fencedContext).toContain("ev-direct");
    expect(forced.fencedContext).toContain("founded in 2020");
  });
});

// ---------------------------------------------------------------------------
// 4 & 5. Serialized reader budgets and stage-loss summary on a real engine
// ---------------------------------------------------------------------------

const BUDGET_QUERY = "Harborlight Bridge inspection budget reserve";
const TARGET_ID = "ev-target";
const TARGET_URI = "doc://harbor/capital-plan#budget";
const TARGET_SPAN = "40,000 euros";
const RESERVE_SPAN = "7,500 euros";
const ARCHIVE_SPAN = "ARCHIVE-RETENTION-7Y";

async function recordBudgetCorpus(harness: Harness): Promise<{
  targetHash: string;
  reserveHash: string;
}> {
  const filler =
    "Routine bridge inspection planning detail covers lanes, guardrails, painting, drainage and quarterly scheduling. ";
  const targetContent =
    "The Harborlight Bridge inspection budget is 40,000 euros for fiscal year 2027. Source: capital plan line 14.";
  await record(harness, TARGET_ID, targetContent, TARGET_URI);
  const targetHash =
    harness.engine.getEvidence(TARGET_ID)?.contentHash ?? "missing-target-hash";

  const sections: string[] = [
    "# Harborlight Bridge inspection budget dossier\n",
  ];
  for (let section = 0; section < 10; section += 1) {
    sections.push(
      (section === 4
        ? "Contingency reserve clause approves 7,500 euros for finance board ledger 9.\n\n"
        : "") +
        `Section ${section}. Harborlight Bridge inspection budget note. ` +
        filler.repeat(10),
    );
  }
  await record(
    harness,
    "ev-reserve",
    sections.join("\n\n"),
    "doc://harbor/dossier#reserve",
  );
  const reserveHash =
    harness.engine.getEvidence("ev-reserve")?.contentHash ??
    "missing-reserve-hash";

  await record(
    harness,
    "ev-fill-0",
    "Harborlight Bridge inspection budget planning note zero. Archive retention span ARCHIVE-RETENTION-7Y. " +
      filler.repeat(22),
    "doc://harbor/fill-0",
  );
  for (let index = 1; index < 4; index += 1) {
    await record(
      harness,
      `ev-fill-${index}`,
      `Harborlight Bridge inspection budget planning note ${index}. ` +
        filler.repeat(22),
      `doc://harbor/fill-${index}`,
    );
  }
  return { targetHash, reserveHash };
}

describe("q59 serialized reader budgets and citation survivability", () => {
  test("1,024 and 4,096 budgets measure actual fenced/JSON serialization and keep the primary citation", async () => {
    for (const budget of [4096, 1024] as const) {
      const harness = setup({ reranker: new CpuCrossFeatureReranker() });
      const { targetHash } = await recordBudgetCorpus(harness);
      const response = await harness.engine.recall({
        scopeId: harness.scopeId,
        query: BUDGET_QUERY,
        k: 2,
        maxTokens: budget,
      });

      expect(response.status).toBe("ok");
      expect(response.stats.usedTokens ?? 0).toBeLessThanOrEqual(budget);
      expect(response.items.length).toBeGreaterThan(0);

      const measured = measureSerializedReader(response);
      expect(measured.usedTokens).toBeLessThanOrEqual(budget);
      expect(measured.usedTokens).toBe(measured.fencedTokens);
      expect(measured.contentTokens).toBeLessThanOrEqual(measured.usedTokens);
      expect(measured.fencedTokens).toBeGreaterThanOrEqual(
        measured.contentTokens,
      );
      // Actual fenced serialization must fit the content budget plus only the
      // deterministic fence delimiters and per-item line labels.
      expect(measured.fencedTokens).toBeLessThanOrEqual(
        budget + fenceEnvelopeAllowance(response.items),
      );
      // Actual JSON reader serialization is the fence plus citation metadata
      // (with escaping slack), and the full item JSON stays bounded too.
      expect(measured.readerJsonTokens).toBeGreaterThanOrEqual(
        measured.fencedTokens,
      );
      expect(measured.readerJsonTokens).toBeLessThanOrEqual(
        measured.fencedTokens + measured.citationJsonTokens + 16,
      );
      expect(measured.readerJsonTokens).toBeLessThanOrEqual(
        budget +
          fenceEnvelopeAllowance(response.items) +
          measured.citationJsonTokens +
          16,
      );
      expect(measured.fullItemsJsonTokens).toBeLessThanOrEqual(budget * 3);

      const target = response.items.find((item) => item.id === TARGET_ID);
      expect(target).toBeDefined();
      expect(target?.content).toContain(TARGET_SPAN);
      expect(target?.sourceUri).toBe(TARGET_URI);
      expect(target?.contentHash).toBe(targetHash);
      expect(target?.locator?.sourceUri).toBe(TARGET_URI);
      expect(target?.locator?.contentHash).toBe(targetHash);

      expect(response.fencedContext).toContain(TARGET_ID);
      expect(response.fencedContext).toContain(TARGET_SPAN);
      const readerJson = JSON.stringify({
        fencedContext: response.fencedContext,
        citations: citationRefs(response.items),
      });
      expect(readerJson).toContain(TARGET_ID);
      expect(readerJson).toContain(TARGET_SPAN);
      expect(readerJson).toContain(TARGET_URI);
      expect(readerJson).toContain(targetHash);
    }
  });

  test("shrinking 4,096 → 1,024 clips the secondary reserve span but keeps the primary citation", async () => {
    const harness = setup({ reranker: new CpuCrossFeatureReranker() });
    await recordBudgetCorpus(harness);
    const query = {
      scopeId: harness.scopeId,
      query: BUDGET_QUERY,
      k: 2,
    } as const;

    const roomy = await harness.engine.recall({ ...query, maxTokens: 4096 });
    const tight = await harness.engine.recall({ ...query, maxTokens: 1024 });
    expect(roomy.status).toBe("ok");
    expect(tight.status).toBe("ok");

    expect(roomy.fencedContext).toContain(TARGET_SPAN);
    expect(roomy.fencedContext).toContain(RESERVE_SPAN);
    expect(tight.fencedContext).toContain(TARGET_SPAN);
    expect(tight.fencedContext).not.toContain(RESERVE_SPAN);
    // The reserve document is still cited; only its far-away span was clipped.
    expect(tight.fencedContext).toContain("ev-reserve");
    expect(tight.fencedContext).toContain(TARGET_ID);

    const roomyMeasure = measureSerializedReader(roomy);
    const tightMeasure = measureSerializedReader(tight);
    expect(tightMeasure.usedTokens).toBeLessThanOrEqual(1024);
    expect(tightMeasure.contentTokens).toBeLessThan(
      roomyMeasure.contentTokens,
    );
    expect(tightMeasure.fencedTokens).toBeLessThan(
      roomyMeasure.fencedTokens,
    );
    expect(tightMeasure.readerJsonTokens).toBeLessThan(
      roomyMeasure.readerJsonTokens,
    );
    expect(tight.stats.excerptedItems ?? 0).toBeGreaterThan(0);
    expect(roomy.stats.excerptedItems ?? 0).toBe(0);
  });

  test("stage-loss summary reports required spans surviving candidate → selected → packed", async () => {
    const harness = setup({ reranker: new CpuCrossFeatureReranker() });
    await recordBudgetCorpus(harness);
    const baseQuery = {
      scopeId: harness.scopeId,
      query: BUDGET_QUERY,
    } as const;

    const candidate = await harness.engine.recall({
      ...baseQuery,
      k: 32,
      maxTokens: 1_000_000,
      fullContent: true,
    });
    const selected = await harness.engine.recall({
      ...baseQuery,
      k: 2,
      maxTokens: 1_000_000,
      fullContent: true,
    });
    const packed4096 = await harness.engine.recall({
      ...baseQuery,
      k: 2,
      maxTokens: 4096,
    });
    const packed1024 = await harness.engine.recall({
      ...baseQuery,
      k: 2,
      maxTokens: 1024,
    });

    const requiredSpans: RequiredSpan[] = [
      { id: "primary-budget", evidenceId: TARGET_ID, quote: TARGET_SPAN },
      { id: "secondary-reserve", evidenceId: "ev-reserve", quote: RESERVE_SPAN },
      {
        id: "archive-retention",
        evidenceId: "ev-fill-0",
        quote: ARCHIVE_SPAN,
      },
    ];

    const at4096 = summarizeStageLoss(requiredSpans, [
      { stage: "candidate", response: candidate },
      { stage: "selected", response: selected },
      { stage: "packed", response: packed4096 },
    ]);
    expect(at4096.totalRequired).toBe(3);
    expect(at4096.stages.map((row) => [row.stage, row.survived])).toEqual([
      ["candidate", 3],
      ["selected", 2],
      ["packed", 2],
    ]);
    expect(at4096.stages[0]?.lostIds).toEqual([]);
    expect(at4096.stages[0]?.newlyLostIds).toEqual([]);
    expect(at4096.stages[1]?.lostIds).toEqual(["archive-retention"]);
    expect(at4096.stages[1]?.newlyLostIds).toEqual(["archive-retention"]);
    expect(at4096.stages[2]?.lostIds).toEqual(["archive-retention"]);
    expect(at4096.stages[2]?.newlyLostIds).toEqual([]);
    expect(at4096.stages[2]?.survivedIds).toEqual([
      "primary-budget",
      "secondary-reserve",
    ]);
    expect(at4096.firstLossStage).toBe("selected");
    expect(at4096.allRequiredSurvived).toBe(false);
    expect(at4096.packedComplete).toBe(false);
    // Each stage carries its own measured serialization.
    expect(at4096.stages[2]?.serialized.fencedTokens ?? 0).toBeGreaterThan(0);
    expect(at4096.stages[2]?.serialized.fencedTokens ?? 0).toBeLessThanOrEqual(
      4096 + fenceEnvelopeAllowance(packed4096.items),
    );

    // Positive control: when every required span is in the selected set and
    // fits the roomy budget, the summary reports no loss at any stage.
    const completeAt4096 = summarizeStageLoss(requiredSpans.slice(0, 2), [
      { stage: "candidate", response: candidate },
      { stage: "selected", response: selected },
      { stage: "packed", response: packed4096 },
    ]);
    expect(completeAt4096.stages.map((row) => row.survived)).toEqual([
      2, 2, 2,
    ]);
    expect(completeAt4096.firstLossStage).toBeNull();
    expect(completeAt4096.allRequiredSurvived).toBe(true);
    expect(completeAt4096.packedComplete).toBe(true);

    const at1024 = summarizeStageLoss(requiredSpans, [
      { stage: "candidate", response: candidate },
      { stage: "selected", response: selected },
      { stage: "packed", response: packed1024 },
    ]);
    expect(at1024.stages.map((row) => [row.stage, row.survived])).toEqual([
      ["candidate", 3],
      ["selected", 2],
      ["packed", 1],
    ]);
    expect(at1024.stages[2]?.survivedIds).toEqual(["primary-budget"]);
    expect(at1024.stages[2]?.lostIds).toEqual([
      "secondary-reserve",
      "archive-retention",
    ]);
    expect(at1024.stages[2]?.newlyLostIds).toEqual(["secondary-reserve"]);
    // The clipped reserve quote still leaves its cited document id visible.
    expect(at1024.stages[2]?.citedIds).toEqual([
      "primary-budget",
      "secondary-reserve",
    ]);
    expect(at1024.firstLossStage).toBe("selected");
    expect(at1024.packedComplete).toBe(false);
    expect(at1024.stages[2]?.serialized.fencedTokens ?? 0).toBeLessThanOrEqual(
      1024 + fenceEnvelopeAllowance(packed1024.items),
    );
    expect(at1024.stages[2]?.serialized.readerJsonTokens ?? 0).toBeLessThanOrEqual(
      (at1024.stages[2]?.serialized.fencedTokens ?? 0) +
        (at1024.stages[2]?.serialized.citationJsonTokens ?? 0) +
        16,
    );
  });
});
