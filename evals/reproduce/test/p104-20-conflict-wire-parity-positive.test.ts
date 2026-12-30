/**
 * W104 p104-20 positive control: contested conflict proof + full 84-case
 * Bun/Python wire parity.
 *
 * Lane 4 requires two independently supported opposing claims to remain
 * distinct and separately cited on both sides of a contested `cortex/answer@1`
 * packet, and every frozen `p99-wire.json` case to pass identically through
 * the public Bun and Python observers. The Python side is run in-process via
 * a stdlib-only `python3 -B` child so both observatories are exercised over
 * the identical fixture bytes and their observations are compared field by
 * field.
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import {
  runAnswerSession,
  validateCortexAnswer,
  type RecallItem,
  type RecallResponse,
} from "@mocaos/cortex-client";

import {
  observeWireCase,
  validateWireObservation,
  type WireObservation,
} from "../src/p99-observe-wire.ts";
import { loadWireCases, type WireCase } from "../src/p99-wire.ts";

const CORPUS_URL = new URL("../../conformance/fixtures/p99-wire.json", import.meta.url);
const CORPUS_PATH = fileURLToPath(CORPUS_URL);
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const SCOPE_ID = "scope:p104-20-workshop";
const NOW = Date.UTC(2026, 11, 28, 18, 15, 0);
const QUERY = "How long is the workshop reserved?";

interface ContestedSide {
  evidenceId: string;
  revision: string;
  contentHash: string;
  quote: string;
}

const FOUR_HOURS = "The workshop is reserved for four hours.";
const SIX_HOURS = "The workshop is reserved for six hours.";
const SIDES: readonly ContestedSide[] = [
  {
    evidenceId: "ev-4h",
    revision: "rev-workshop-4h",
    contentHash: "a".repeat(64),
    quote: FOUR_HOURS,
  },
  {
    evidenceId: "ev-6h",
    revision: "rev-workshop-6h",
    contentHash: "b".repeat(64),
    quote: SIX_HOURS,
  },
];

function contestedItem(side: ContestedSide): RecallItem {
  const uri = `file:///policies/${side.evidenceId}.md`;
  const locator = {
    kind: "document" as const,
    revision: side.revision,
    sourceUri: uri,
    contentHash: side.contentHash,
  };
  return {
    id: side.evidenceId,
    type: "evidence",
    scopeId: SCOPE_ID,
    score: 1,
    content: side.quote,
    instruction: false,
    contentHash: side.contentHash,
    integrity: "verified_internal",
    recordedAt: NOW - 60_000,
    validAt: NOW - 120_000,
    sourceUri: uri,
    standing: "contested",
    locator,
    citations: [
      {
        evidenceId: side.evidenceId,
        contentHash: side.contentHash,
        quote: side.quote,
        quoteDigest: side.contentHash,
        verifiedAt: "2026-12-28T18:12:00Z",
        quoteStatus: "verified",
        sourceUri: uri,
        locator,
      },
    ],
  };
}

function contestedRecall(query: string): RecallResponse {
  const items = SIDES.map(contestedItem);
  return {
    status: "ok",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE_ID,
      query,
      k: 8,
      fts: { candidates: items.length, bestScore: 1 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: false,
      elapsedMs: 1,
    },
  };
}

function assertObservedMatchesExpected(
  entry: WireCase,
  observation: WireObservation,
): WireObservation {
  const validated = validateWireObservation(observation);
  expect(validated.ok).toBe(entry.expected.ok);
  if (entry.expected.ok) {
    expect(validated.code).toBeUndefined();
  } else {
    expect(typeof validated.code).toBe("string");
    expect((validated.code ?? "").trim().length).toBeGreaterThan(0);
  }
  if (entry.expected.code !== undefined) {
    expect(validated.code).toBe(entry.expected.code);
  }
  if (entry.expected.rendered !== undefined) {
    expect(validated.rendered).toBe(entry.expected.rendered);
  } else {
    expect(validated.rendered).toBeUndefined();
  }
  return validated;
}

const PYTHON_PROBE = `
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
corpus = Path(sys.argv[2])
sys.path.insert(0, str(root))
sys.path.insert(0, str(root / "packages" / "sdk-python"))

from cortex_memory import validate_cortex_answer
from evals.lib.p99_observe_wire import observe_wire_case, validate_wire_observation
from evals.lib.p99_wire import load_wire_cases

contested = json.load(sys.stdin)
answer = contested["answer"]
result = validate_cortex_answer(answer)
assert result == {"ok": True, "errors": []}, result
assert answer.get("outcome") == "contested", answer.get("outcome")
alternatives = answer.get("alternatives")
assert isinstance(alternatives, list) and len(alternatives) == 2, alternatives
texts = [alt.get("text") for alt in alternatives]
assert len(set(texts)) == 2, texts
sources = {src["ref"]: src for src in answer.get("sources", [])}
side_supports = []
side_evidence = []
for alt in alternatives:
    support = alt.get("support")
    assert isinstance(support, list) and len(support) == 1, support
    ref = support[0]
    assert ref in sources, ref
    src = sources[ref]
    assert src["scopeId"] == "scope:p104-20-workshop", src
    assert src["quote"] == alt["text"], (src, alt)
    assert src["locator"]["unit"] == "utf8_byte", src
    assert src["locator"]["end"] - src["locator"]["start"] == len(src["quote"].encode("utf-8")), src
    side_supports.append(ref)
    side_evidence.append(src["evidenceId"])
assert len(set(side_supports)) == 2, side_supports
assert set(side_evidence) == {"ev-4h", "ev-6h"}, side_evidence

cases = load_wire_cases(corpus.read_text(encoding="utf-8"))
assert len(cases) == 84, len(cases)
families = {}
observations = {}
for case in cases:
    family = case["family"]
    families[family] = families.get(family, 0) + 1
    observation = validate_wire_observation(observe_wire_case(case))
    expected = case["expected"]
    assert observation["ok"] is expected["ok"], (case["id"], observation, expected)
    if expected["ok"]:
        assert "code" not in observation, (case["id"], observation)
    else:
        code = observation.get("code")
        assert isinstance(code, str) and code.strip(), (case["id"], observation)
    if "code" in expected:
        assert observation.get("code") == expected["code"], (case["id"], observation, expected)
    if "rendered" in expected:
        assert observation.get("rendered") == expected["rendered"], (case["id"], observation, expected)
    else:
        assert "rendered" not in observation, (case["id"], observation)
    observations[case["id"]] = observation
assert families == {"answer": 26, "fence": 15, "resolution": 19, "restrictions": 24}, families
assert observations["answer-float-one"] == {"ok": True}, observations["answer-float-one"]
assert observations["answer-float-composition-zero"] == {"ok": True}, observations["answer-float-composition-zero"]
assert observations["answer-empty-support"]["ok"] is False, observations["answer-empty-support"]
assert (
    isinstance(observations["answer-empty-support"].get("code"), str)
    and observations["answer-empty-support"]["code"].strip()
), observations["answer-empty-support"]
print(
    json.dumps(
        {
            "count": len(cases),
            "families": families,
            "observations": observations,
            "contested": {
                "ok": True,
                "sideSupportCount": len(set(side_supports)),
                "evidenceIds": sorted(side_evidence),
            },
        },
        sort_keys=True,
    )
)
`;

describe("w104 p104-20 positive: contested conflict proof and 84-case Bun/Python wire parity", () => {
  test("two independently supported opposing claims stay distinct and cited on both contested sides", async () => {
    let recalls = 0;
    const answer = await runAnswerSession({
      query: QUERY,
      maxTokens: 512,
      now: () => NOW,
      recall: async (query) => {
        recalls += 1;
        return contestedRecall(query);
      },
    });
    expect(recalls).toBe(1);
    expect(answer.schema).toBe("cortex/answer@1");
    expect(answer.instruction).toBe(false);
    expect(answer.outcome).toBe("contested");
    expect(answer.stop).toBe("contested");
    expect(answer.calls).toEqual({ recall: 1, composition: 0 });
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });

    const alternatives = answer.alternatives ?? [];
    expect(alternatives).toHaveLength(2);
    const alternativeByText = new Map(alternatives.map((alt) => [alt.text, alt]));
    expect(alternativeByText.size).toBe(2);
    expect([...alternativeByText.keys()].sort()).toEqual([FOUR_HOURS, SIX_HOURS].sort());

    const sourceByRef = new Map(answer.sources.map((source) => [source.ref, source]));
    const supportRefs: string[] = [];
    for (const side of SIDES) {
      const alternative = alternativeByText.get(side.quote);
      expect(alternative).toBeDefined();
      if (alternative === undefined) throw new Error(`missing contested side ${side.quote}`);
      expect(alternative.support).toHaveLength(1);
      const ref = alternative.support[0];
      if (ref === undefined) throw new Error(`missing support ref for ${side.quote}`);
      supportRefs.push(ref);
      const source = sourceByRef.get(ref);
      expect(source).toBeDefined();
      if (source === undefined) throw new Error(`missing source ${ref}`);
      expect(source.scopeId).toBe(SCOPE_ID);
      expect(source.evidenceId).toBe(side.evidenceId);
      expect(source.revision).toBe(side.revision);
      expect(source.quote).toBe(side.quote);
      expect(source.quote).not.toBe(
        side.evidenceId === "ev-4h" ? SIX_HOURS : FOUR_HOURS,
      );
      expect(source.locator.unit).toBe("utf8_byte");
      expect(source.locator.start).toBe(0);
      expect(source.locator.end).toBe(Buffer.byteLength(side.quote, "utf8"));
      expect(
        Buffer.from(source.quote, "utf8")
          .subarray(source.locator.start, source.locator.end)
          .toString("utf8"),
      ).toBe(side.quote);
    }
    expect(new Set(supportRefs).size).toBe(2);
    expect(new Set(answer.sources.map((source) => source.evidenceId))).toEqual(
      new Set(["ev-4h", "ev-6h"]),
    );
    expect(new Set(answer.sources.map((source) => source.revision))).toEqual(
      new Set(["rev-workshop-4h", "rev-workshop-6h"]),
    );
    for (const claim of answer.claims) {
      expect(claim.support.length).toBeGreaterThan(0);
      for (const ref of claim.support) expect(sourceByRef.has(ref)).toBe(true);
    }
    const serialized = JSON.stringify(answer);
    expect(serialized).toContain(FOUR_HOURS);
    expect(serialized).toContain(SIX_HOURS);

    const python = spawnSync(
      "python3",
      ["-B", "-c", PYTHON_PROBE, REPO_ROOT, CORPUS_PATH],
      {
        cwd: REPO_ROOT,
        input: JSON.stringify({ answer }),
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "/tmp",
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      },
    );
    if (python.error) throw python.error;
    if (python.status !== 0) {
      throw new Error(
        `p104-20 python probe failed (status ${String(python.status)}): ${python.stderr}`,
      );
    }
    const output = python.stdout.trim().split("\n").filter(Boolean);
    const parsed = JSON.parse(output[output.length - 1] ?? "{}") as {
      count: number;
      families: Record<string, number>;
      observations: Record<string, WireObservation>;
      contested: {
        ok: boolean;
        sideSupportCount: number;
        evidenceIds: string[];
      };
    };
    expect(parsed.contested).toEqual({
      ok: true,
      sideSupportCount: 2,
      evidenceIds: ["ev-4h", "ev-6h"],
    });

    const cases = loadWireCases(readFileSync(CORPUS_URL, "utf8"));
    expect(cases).toHaveLength(84);
    const bunObservations: Record<string, WireObservation> = {};
    for (const entry of cases) {
      bunObservations[entry.id] = assertObservedMatchesExpected(
        entry,
        observeWireCase(entry),
      );
    }
    expect(bunObservations["answer-float-one"]).toEqual({ ok: true });
    expect(bunObservations["answer-float-composition-zero"]).toEqual({ ok: true });
    expect(bunObservations["answer-empty-support"]?.ok).toBe(false);
    expect((bunObservations["answer-empty-support"]?.code ?? "").trim().length).toBeGreaterThan(0);
    expect(parsed.count).toBe(84);
    expect(parsed.families).toEqual({
      answer: 26,
      fence: 15,
      resolution: 19,
      restrictions: 24,
    });
    expect(Object.keys(parsed.observations).sort()).toEqual(
      cases.map((entry) => entry.id).sort(),
    );
    expect(parsed.observations).toEqual(bunObservations);
  });
});
