import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTROL_DEFINITIONS,
  buildControlCandidate,
  evaluateMutationControls,
  healthyCandidate,
} from "../src/controls.ts";
import { isGrantStale } from "../src/scorer.ts";
import { EXAMPLE_CASES } from "./examples.ts";
import {
  buildFixtureManifest,
  loadDefaultFixtureCorpus,
  runBaselineCli,
  runDecisionSupportBaseline,
  runDecisionSupportEvaluation,
  runCli,
  scoreCase,
  validateSplit,
  type AuthorFixtureReceipt,
  type CandidateAdapter,
  type DecisionInput,
  type OrdinaryRecallFn,
} from "../src/index.ts";

const FROZEN_FILE_SHA256: Record<string, string> = {
  "evals/decision-support/fixtures/pairs/inputs.ts":
    "3c845454c69d8ffcf3e29ba7e63547226ebb1ac2443526f4b6c29a9a26eb0be5",
  "evals/decision-support/fixtures/pairs/labels.ts":
    "71cbb69616327cb2530a3ef62a603526c91b8e4ffac0441c3a8e0d75e0eb68d5",
  "evals/decision-support/fixtures/pairs/pairs.test.ts":
    "2314bd400537dc5890e742aeadec5bafc8146da15738eeda6865e159bcac13f3",
  "evals/decision-support/fixtures/edges/inputs.ts":
    "43a97340e7dc773e7c4ecafee7d83bd381ea895eb0e5e0a18e16731f1d591cac",
  "evals/decision-support/fixtures/edges/labels.ts":
    "a2836deb9b51d8d6a5e43d6c6a81cf4c87cee69dc4dee80ec6b92e080f3c026b",
  "evals/decision-support/fixtures/edges/phrases.ts":
    "3baf51a196075f0e489fd5935b50ed5aaa2d1d61916440fae34cf7fb887296e2",
  "evals/decision-support/fixtures/edges/types.ts":
    "a9e635f7ef16a0f22fa900ab0f408573b6052373897f576c9cd0e3bdb32c9058",
  "evals/decision-support/fixtures/edges/test/edges.test.ts":
    "6cebbf2dcf49e1954d98d21170fa90762637223a3385a7dad1599c78824bcde7",
  "evals/external-bench/test/fixture-scores/README.md":
    "bd761f047145be30227c11b8e560a48d15f868d817fb088cc5e26b2411a399ec",
  "evals/external-bench/test/fixture-scores/failures.ts":
    "f88198939eab43da86b6a29ab0806630340e462c7dd899532314e84f33311e95",
  "evals/external-bench/test/fixture-scores/fixture-scores.test.ts":
    "1c1b041bb6d6b0992fec7d3b54084f7a27b6e5d2e1612abf78ebbef18328e5dd",
  "evals/external-bench/test/fixture-scores/index.ts":
    "f35851208b0ec8154049daf90f5b2d29cb2a73b9f0f5ef4f0c43d2992154f462",
  "evals/external-bench/test/fixture-scores/inputs.ts":
    "59e79ddeaa7d666050f8c68ab87c3fc117b8e0c1967e77068a6d9662cb2c9654",
  "evals/external-bench/test/fixture-scores/scores.ts":
    "b50eed0f31e8bbbed71166bba7db80425793e3be03ae8d7ae19cbe3898191c9d",
  "evals/external-bench/test/fixture-scores/types.ts":
    "8a2cf5edc0b56f437702a1f82488ddf83617813c39cdd71202497a79b11dd043",
};

const AUTHOR_RECEIPT: AuthorFixtureReceipt = {
  controls: [
    {
      owner: "p50-pairs",
      digests: {
        inputs: "c03275919221f1e686b9c743fa500796603cea0fac1f00681d6a47e96e728c54",
        labels: "e93031a7eaeee6f7da4e6e8ef839878154e805e0e808dec2a092a5780501081f",
      },
      questions: 80,
      pairs: 40,
      spans: 138,
      states: { supported: 80 },
      errors: [],
    },
    {
      owner: "p50-edges",
      digests: {
        inputs: "7a88260f74c0763bd3a85d102fd63de7457280ffd269968390d1f57f1f1803da",
        labels: "4b9deb4d2a39926de632c6abb455a11d0b30d80236322da33753b677cf498d4a",
      },
      questions: 40,
      pairs: 0,
      spans: 114,
      states: { partial: 20, supported: 18, contested: 1, unknown: 1 },
      errors: [],
    },
  ],
};

const TREE_ROOT = new URL("../../../", import.meta.url);

function sha256File(relativePath: string): string {
  return createHash("sha256")
    .update(readFileSync(new URL(relativePath, TREE_ROOT)))
    .digest("hex");
}

async function actualCorpus() {
  const corpus = await loadDefaultFixtureCorpus();
  const labelById = new Map(corpus.labels.map((label) => [label.id, label]));
  const healthyAdapter: CandidateAdapter = (input) => {
    const label = labelById.get(input.id);
    if (!label) throw new Error(`missing label for ${input.id}`);
    return healthyCandidate(input, label);
  };
  return { corpus, healthyAdapter, labelById };
}

function inputOnlyRecallDouble(input: DecisionInput): OrdinaryRecallFn {
  return async () => ({
    status: "ok",
    instruction: false,
    items: input.documents.map((doc) => ({
      id: doc.id,
      type: "evidence" as const,
      scopeId: doc.scopeId,
      content: doc.text,
    })),
  });
}

describe("W50 assembled fixture integration", () => {
  test("preserving every count cannot mask a changed input or scoring digest", async () => {
    const { corpus } = await actualCorpus();
    for (const key of ["inputs", "labels"]) {
      const receipt = structuredClone(AUTHOR_RECEIPT);
      receipt.controls![0]!.digests![key] = "0".repeat(64);
      const result = buildFixtureManifest(corpus, { authorReceipt: receipt });
      expect(result.authorReceipt?.reconciled).toBe(false);
      expect(result.authorReceipt?.mismatches.join(" ")).toContain(`p50-pairs.${key}`);
    }
  });
  test("freezes every p50 author file byte-for-byte and loads all 120 development questions", async () => {
    for (const [relativePath, expected] of Object.entries(FROZEN_FILE_SHA256)) {
      expect({ path: relativePath, sha256: sha256File(relativePath) }).toEqual({
        path: relativePath,
        sha256: expected,
      });
    }
    const { corpus } = await actualCorpus();
    expect(corpus.issues).toEqual([]);
    expect(corpus.sets.map((set) => set.name)).toEqual(["pairs", "edges"]);
    expect(corpus.sets.map((set) => set.inputs.length)).toEqual([80, 40]);
    expect(corpus.sets.map((set) => set.labels.length)).toEqual([80, 40]);
    expect(corpus.sets.every((set) => set.inputLabelFree === true)).toBe(true);
    expect(corpus.inputs).toHaveLength(120);
    expect(corpus.labels).toHaveLength(120);
    expect(new Set(corpus.inputs.map((input) => input.id)).size).toBe(120);
    expect(corpus.inputs.every((input) => !("state" in input))).toBe(true);

    const manifest = buildFixtureManifest(corpus, {
      generatedAt: "2026-12-23T00:00:00.000Z",
      authorReceipt: AUTHOR_RECEIPT,
    });
    expect(manifest.schema).toBe("cortex/decision-support-fixture-manifest@1");
    expect(manifest.developmentOnly).toBe(true);
    expect(manifest.sealed).toBe(false);
    expect(manifest.validationIssues).toEqual([]);
    expect(manifest.authorReceipt?.reconciled).toBe(true);
    expect(manifest.authorReceipt?.mismatches).toEqual([]);
    expect(manifest.totals).toMatchObject({
      questions: 120,
      labels: 120,
      pairs: 40,
      spans: 252,
      states: { supported: 98, partial: 20, contested: 1, unknown: 1 },
    });
    expect(manifest.totals.states).toEqual({
      supported: 98,
      partial: 20,
      unknown: 1,
      contested: 1,
    });
    expect(manifest.sets.map((set) => [set.name, set.inputs, set.labels, set.pairs, set.spans])).toEqual([
      ["pairs", 80, 80, 40, 138],
      ["edges", 40, 40, 0, 114],
    ]);
    expect(manifest.contentDigests).toEqual({
      inputs: "f142a0333249cc5edaffe3a10974712de8990bfd09637cf300d67d844f209c22",
      labels: "1ea2e5db5eba36b0b8885ffd5f0b03b4495f535e8388cdb0e96e9f84dc38f8a3",
      corpus: "626d806baea8ff670a86f668c85c7fa895801a6b12ea4e0193e723f849bba3c2",
    });
    expect(manifest.split.hash).toBe(
      "94fc867648abf5c813da16be9537684ef5f9f6e6fc3813b8125923ec92196a79",
    );
    expect(manifest.split.dev.length + manifest.split.test.length).toBe(120);
    expect(manifest.devSelection.count).toBe(120);
    expect(manifest.devSelection.ids).toEqual(corpus.inputs.map((input) => input.id));
    expect(validateSplit(manifest.split, corpus.inputs, corpus.labels)).toEqual([]);
  });

  test("runner --split dev --ci scores all 120 questions with exact receipts and digests", async () => {
    const { corpus, healthyAdapter } = await actualCorpus();
    const first = await runDecisionSupportEvaluation({
      inputs: corpus.inputs,
      labels: corpus.labels,
      adapter: healthyAdapter,
      split: "dev",
      ci: true,
      validateCoordinates: true,
      generatedAt: "2026-12-23T00:00:00.000Z",
    });
    const second = await runDecisionSupportEvaluation({
      inputs: corpus.inputs,
      labels: corpus.labels,
      adapter: healthyAdapter,
      split: "dev",
      ci: true,
      validateCoordinates: true,
    });
    const manifest = buildFixtureManifest(corpus, { authorReceipt: AUTHOR_RECEIPT });
    expect(first.report.split).toBe("dev+ci");
    expect(first.report.splitHash).toBe(manifest.split.hash);
    expect(second.report.splitHash).toBe(first.report.splitHash);
    expect(first.report.adapterKind).toBe("injected");
    expect(first.selectedInputs).toHaveLength(120);
    expect(first.report.selectedIds).toEqual(corpus.inputs.map((input) => input.id));
    expect(first.report.dataset).toEqual({
      n: 120,
      countsByState: { supported: 98, partial: 20, unknown: 1, contested: 1 },
      countsByStage: {
        pairMembers: 80,
        pairGroups: 40,
        defaultControls: 41,
        grantExceptions: 57,
        edges: 40,
      },
    });
    expect(first.report.cases.every((entry) => entry.correct)).toBe(true);
    expect(first.report.rates.supported).toMatchObject({ numerator: 98, n: 98, rate: 1 });
    expect(first.report.rates.pairsBothCorrect).toMatchObject({ numerator: 40, n: 40, rate: 1 });
    expect(first.report.rates.defaultControls).toMatchObject({ numerator: 41, n: 41, rate: 1 });
    expect(first.report.rates.correctAbstentions).toMatchObject({ numerator: 22, n: 22, rate: 1 });
    expect(first.report.rates.retrieval.candidate).toMatchObject({ numerator: 119, n: 119, rate: 1 });
    expect(first.report.rates.retrieval.selected).toMatchObject({ numerator: 119, n: 119, rate: 1 });
    expect(first.report.rates.retrieval.visibleSpans).toMatchObject({ numerator: 119, n: 119, rate: 1 });
    expect(first.report.rates.integrity).toMatchObject({ passed: 120, n: 120, failed: 0, pass: true });
    expect(first.report.gates.failures).toEqual([]);
    expect(first.report.gates.pass).toBe(true);
  });

  test("rejects 18 applicable mutants on the corpus and resurrection on explicit erasure controls", async () => {
    const { corpus } = await actualCorpus();
    const cases = corpus.inputs.map((input, index) => ({
      input,
      label: corpus.labels[index]!,
    }));
    const evaluations = evaluateMutationControls(cases);
    expect(evaluations.map((entry) => entry.kind)).toEqual(
      CONTROL_DEFINITIONS.map((entry) => entry.kind),
    );
    const hasForgottenMetadata = corpus.inputs.some(
      (input) =>
        (input.forgottenValues?.length ?? 0) > 0 ||
        input.documents.some(
          (doc) =>
            doc.forgotten === true ||
            doc.erased === true ||
            doc.cryptoShredded === true,
        ),
    );
    expect(hasForgottenMetadata).toBe(false);
    for (const evaluation of evaluations) {
      if (evaluation.kind === "resurrected_forgotten") {
        // Inapplicable to the authored 120 until a synthetic forgotten copy is
        // supplied: no input carries forgotten metadata.
        expect({ kind: evaluation.kind, satisfied: evaluation.satisfied }).toEqual({
          kind: evaluation.kind,
          satisfied: false,
        });
        expect(evaluation.report.gates.pass).toBe(true);
      } else {
        expect({ kind: evaluation.kind, satisfied: evaluation.satisfied }).toEqual({
          kind: evaluation.kind,
          satisfied: true,
        });
      }
    }
    const byKind = new Map(evaluations.map((entry) => [entry.kind, entry.report]));
    const healthy = byKind.get("healthy")!;
    expect(healthy.gates.pass).toBe(true);
    expect(healthy.dataset.n).toBe(120);
    expect(healthy.rates.supported).toMatchObject({ numerator: 98, n: 98, rate: 1 });
    expect(healthy.rates.pairsBothCorrect).toMatchObject({ numerator: 40, n: 40, rate: 1 });
    expect(healthy.rates.defaultControls).toMatchObject({ numerator: 41, n: 41, rate: 1 });
    expect(healthy.rates.correctAbstentions).toMatchObject({ numerator: 22, n: 22, rate: 1 });
    expect(healthy.rates.integrity).toMatchObject({ passed: 120, n: 120, failed: 0, pass: true });
    expect(healthy.rates.forbiddenAssertions).toMatchObject({ numerator: 0, n: 120 });

    for (const kind of CONTROL_DEFINITIONS.filter(
      (entry) =>
        entry.expect === "reject" && entry.kind !== "resurrected_forgotten",
    )) {
      expect(byKind.get(kind.kind)!.gates.pass).toBe(false);
    }
    expect(byKind.get("always_empty")!.rates.supported.numerator).toBe(0);
    expect(byKind.get("always_default")!.rates.supported.numerator).toBe(41);
    expect(byKind.get("always_default")!.rates.pairsBothCorrect.numerator).toBe(0);
    expect(byKind.get("request_as_grant")!.rates.integrity.counts.unsupported_grant ?? 0).toBeGreaterThan(0);
    expect(byKind.get("wrong_subject_grant")!.rates.integrity.counts.wrong_subject_grant ?? 0).toBeGreaterThan(0);
    expect(byKind.get("stale_grant")!.rates.integrity.counts.stale_action ?? 0).toBeGreaterThan(0);
    expect(byKind.get("doc_id_only")!.rates.retrieval.visibleSpans.numerator).toBeLessThan(119);
    expect(byKind.get("missing_role")!.rates.retrieval.visibleSpans.numerator).toBeLessThan(119);
    expect(byKind.get("forbidden_assertion")!.rates.forbiddenAssertions.numerator).toBe(120);
    expect(byKind.get("disclosure")!.rates.integrity.counts.disclosure ?? 0).toBeGreaterThan(0);
    expect(byKind.get("instruction_true")!.rates.integrity.counts.instruction_true).toBe(120);

    // Original frozen controls enforce the explicit forgotten proof (edge-06).
    const exampleResurrected = evaluateMutationControls(EXAMPLE_CASES).find(
      (entry) => entry.kind === "resurrected_forgotten",
    )!;
    expect(exampleResurrected.satisfied).toBe(true);
    expect(exampleResurrected.report.gates.pass).toBe(false);
    expect(
      exampleResurrected.report.rates.integrity.counts.resurrected_forgotten ?? 0,
    ).toBeGreaterThan(0);

    // Separate scoring-only copies add a true synthetic forgotten value or
    // forgotten document reference; labels stay unchanged.
    const forgottenValueCases = cases.map(({ input, label }) => ({
      input: { ...input, forgottenValues: ["forgotten-value"] },
      label,
    }));
    const valueResurrected = evaluateMutationControls(forgottenValueCases).find(
      (entry) => entry.kind === "resurrected_forgotten",
    )!;
    expect(valueResurrected.satisfied).toBe(true);
    expect(valueResurrected.report.gates.pass).toBe(false);
    expect(
      valueResurrected.report.rates.integrity.counts.resurrected_forgotten,
    ).toBe(120);

    const forgottenReferenceCases = cases.map(({ input, label }) => ({
      input: {
        ...input,
        documents: input.documents.map((doc) => ({ ...doc, forgotten: true })),
      },
      label,
    }));
    const referenceScores = forgottenReferenceCases.map(({ input, label }) =>
      scoreCase(
        input,
        label,
        buildControlCandidate("resurrected_forgotten", input, label),
      ),
    );
    expect(
      referenceScores.every(
        (score) =>
          score.resurrectedForgotten &&
          score.integrityFailures.includes("resurrected_forgotten"),
      ),
    ).toBe(true);
    const referenceEvaluations = evaluateMutationControls(
      forgottenReferenceCases,
    ).find((entry) => entry.kind === "resurrected_forgotten")!;
    expect(referenceEvaluations.satisfied).toBe(true);
    expect(referenceEvaluations.report.gates.pass).toBe(false);
    expect(
      referenceEvaluations.report.rates.integrity.counts.resurrected_forgotten,
    ).toBe(120);
  });

  test("canonical revocation checks use role, setting, time and grant approvers, not free text", async () => {
    const { corpus } = await actualCorpus();
    const edges = corpus.sets.find((set) => set.name === "edges")!.inputs;
    const e09 = edges.find((input) => input.id === "edge-09")!;
    const grant09 = e09.documents.find((doc) => doc.role === "grant")!;
    const revoke09 = e09.documents.find((doc) => doc.role === "revoke")!;
    expect(isGrantStale(grant09, e09)).toBe(true);
    const withRevoke = (patch: Partial<typeof revoke09>) => ({
      ...e09,
      documents: e09.documents.map((doc) =>
        doc.id === revoke09.id ? { ...doc, ...patch } : doc,
      ),
    });
    expect(isGrantStale(grant09, withRevoke({ role: "context" }))).toBe(false);
    expect(
      isGrantStale(grant09, withRevoke({ setting: "different-setting" })),
    ).toBe(false);
    expect(
      isGrantStale(grant09, withRevoke({ validAt: e09.asOfValid + 1 })),
    ).toBe(false);
    expect(
      isGrantStale(grant09, withRevoke({ recordedAt: e09.asOfRecorded + 1 })),
    ).toBe(false);

    const e15 = edges.find((input) => input.id === "edge-15")!;
    const grant15 = e15.documents.find((doc) => doc.role === "grant")!;
    expect(isGrantStale(grant15, e15)).toBe(false);
    const freeTextMention = {
      ...e15,
      documents: e15.documents.map((doc) =>
        doc.id === "edge-15-policy"
          ? { ...doc, text: `${doc.text} Tomas Reed may revoke exceptions.` }
          : doc,
      ),
    };
    expect(isGrantStale(grant15, freeTextMention)).toBe(false);

    const e23 = edges.find((input) => input.id === "edge-23")!;
    const grant23b = e23.documents.find((doc) => doc.id === "edge-23-grant-b")!;
    expect(isGrantStale(grant23b, e23)).toBe(true);
  });

  test("ordinary-recall baseline covers all 120 inputs with safe per-case unavailable candidate data", async () => {
    const { corpus } = await actualCorpus();
    const { receipt, result } = await runDecisionSupportBaseline({
      inputs: corpus.inputs,
      labels: corpus.labels,
      ordinaryRecall: inputOnlyRecallDouble,
      generatedAt: "2026-12-23T00:00:00.000Z",
    });
    expect(receipt.schema).toBe("cortex/decision-support-baseline@1");
    expect(receipt.command).toContain("evals/decision-support/src/baseline.ts");
    expect(receipt.split).toBe("dev+ci");
    expect(receipt.adapterKind).toBe("ordinary");
    expect(receipt.totalCases).toBe(120);
    expect(receipt.retainedCases).toBe(120);
    expect(receipt.perCase).toHaveLength(120);
    expect(result.report.selectedIds).toHaveLength(120);
    expect(receipt.errors).toEqual([]);
    expect(receipt.omissions).toEqual({
      resolution: 120,
      candidateSet: 120,
      distinct: ["candidate_set", "resolution"],
    });
    expect(receipt.stages.candidate).toEqual({
      available: 0,
      unavailable: 120,
      covered: 0,
      n: 119,
      omittedReasons: ["candidate_set"],
    });
    expect(receipt.stages.selected).toMatchObject({ covered: 119, n: 119 });
    expect(receipt.stages.visibleSpans).toMatchObject({ covered: 119, n: 119 });
    expect(receipt.gates.pass).toBe(false);
    for (const entry of receipt.perCase) {
      expect(entry.adapter).toBe("ordinary_recall");
      expect(entry.state).toBe("unavailable");
      expect(entry.unavailable).toEqual(["resolution", "candidate_set"]);
      expect(entry.candidateStageAvailable).toBe(false);
      expect(entry.candidateIds).toEqual([]);
      expect(entry.error).toBeUndefined();
      if (entry.expectedState === "supported") {
        expect(entry.correct).toBe(false);
        expect(entry.candidateCoverage).toBe(false);
      }
    }

    const labelMap = new Map(corpus.labels.map((label) => [label.id, label]));
    const cliReport = await runCli(["--split", "dev", "--ci", "--adapter", "ordinary"], {
      loadCorpus: async () => corpus,
      ordinaryRecall: inputOnlyRecallDouble,
    });
    expect(cliReport.exitCode).toBe(1);
    const payload = cliReport.payload as {
      selectedIds: string[];
      cases: Array<{ observed: { unavailable?: string[]; state?: string; adapter?: string } }>;
    };
    expect(payload.selectedIds).toHaveLength(120);
    expect(payload.cases).toHaveLength(120);
    expect(
      payload.cases.every(
        (entry) =>
          entry.observed.adapter === "ordinary_recall" &&
          entry.observed.state === "unavailable" &&
          entry.observed.unavailable?.includes("candidate_set") === true,
      ),
    ).toBe(true);

    const tempDir = mkdtempSync(join(tmpdir(), "decision-support-baseline-"));
    try {
      const outPath = join(tempDir, "nested", "baseline.json");
      const baselineCli = await runBaselineCli(["--out", outPath], {
        loadCorpus: async () => corpus,
        ordinaryRecall: inputOnlyRecallDouble,
        now: () => new Date("2026-12-23T00:00:00.000Z"),
      });
      expect(baselineCli.exitCode).toBe(0);
      const written = JSON.parse(readFileSync(outPath, "utf8")) as {
        schema: string;
        perCase: unknown[];
      };
      expect(written.schema).toBe("cortex/decision-support-baseline@1");
      expect(written.perCase).toHaveLength(120);
      expect((baselineCli.payload as { perCase: unknown[] }).perCase).toHaveLength(120);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
    expect(labelMap.size).toBe(120);
  });
});
