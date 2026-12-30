/**
 * Wave 105 p105-29 — Grounding negative counterexamples with matched recovery controls.
 *
 * Contract under test (packages/sdk/src/answer-session.ts +
 * packages/sdk/src/answer-grounding.ts):
 *   - A reader-composed claim must be supported by the cited source bytes, not
 *     merely wired to a verified source ref. Unsupported numbers, unsupported
 *     exact totals on an unclosed register, and invented approver names must be
 *     rejected with stop `invalid_generation`, and the rejected text must not
 *     leak into the returned packet.
 *   - The same reader path with a source-faithful claim must be accepted,
 *     proving the negative assertions reject fabricated content only.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { RecallItem, RecallResponse } from "../src/types.ts";
import { runAnswerSession, type AnswerReader } from "../src/answer-session.ts";

const AT = Date.UTC(2026, 11, 29, 12, 0, 0);
const SCOPE = "scope:p105-29-grounding";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeItem(id: string, content: string): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content,
    instruction: false,
    contentHash: sha256(content),
    integrity: "verified_internal",
    recordedAt: AT,
    validAt: AT,
    sourceUri: "note://p105-29-fixture",
  };
}

function reply(query: string, item: RecallItem): RecallResponse {
  return {
    status: "ok",
    items: [item],
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE,
      query,
      k: 5,
      fts: { candidates: 1, bestScore: 1 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: 1,
      returned: 1,
      abstained: false,
      elapsedMs: 0,
    },
  };
}

type Answer = Awaited<ReturnType<typeof runAnswerSession>>;

function expectSourceProvenance(answer: Answer): void {
  const refs = new Map(answer.sources.map((source) => [source.ref, source] as const));
  expect(answer.claims.length).toBeGreaterThan(0);
  for (const source of answer.sources) {
    const bytes = Buffer.from(source.quote, "utf8");
    expect(source.locator.unit).toBe("utf8_byte");
    expect(source.locator.end - source.locator.start).toBe(bytes.length);
    expect(source.locator.start).toBeGreaterThanOrEqual(0);
  }
  for (const claim of answer.claims) {
    expect(claim.text.trim().length).toBeGreaterThan(0);
    expect(claim.support.length).toBeGreaterThan(0);
    for (const ref of claim.support) {
      expect(refs.has(ref)).toBe(true);
    }
  }
}

function expectRejectedReader(
  answer: Answer,
  forbidden: readonly string[],
  expectedOutcome: Answer["outcome"],
): void {
  expect(answer.schema).toBe("cortex/answer@1");
  expect(answer.stop).toBe("invalid_generation");
  expect(answer.outcome).toBe(expectedOutcome);
  expect(answer.calls.composition).toBe(1);
  const serialized = JSON.stringify(answer);
  for (const text of forbidden) {
    expect(serialized).not.toContain(text);
  }
  expectSourceProvenance(answer);
}

function expectAcceptedReader(
  answer: Answer,
  required: readonly string[],
  expectedOutcome: Answer["outcome"],
): void {
  expect(answer.schema).toBe("cortex/answer@1");
  expect(answer.stop).not.toBe("invalid_generation");
  expect(answer.outcome).toBe(expectedOutcome);
  expect(answer.calls.composition).toBe(1);
  const serialized = JSON.stringify(answer);
  for (const text of required) {
    expect(serialized).toContain(text);
  }
  expectSourceProvenance(answer);
}

const ATLAS_HOURS_CONTENT = "Atlas maintenance takes 4 hours.";
const ATLAS_HOURS_QUERY = "How long does Atlas maintenance take?";
const APPROVER_CONTENT = "Approver: Maya Chen approved the Atlas release.";
const APPROVER_QUERY = "Who is the approver for the Atlas release?";
const SERVICES_CONTENT = "Services: Atlas and Beacon.";
const UNCLOSED_SERVICES_CONTENT =
  "Services: Atlas and Beacon. Not all services are known in this register.";
const UNCLOSED_SERVICES_QUERY = "List all services";

describe("p105-29 grounding negative counterexamples", () => {
  test("A1: reader-injected unsupported number (6 hours vs 4 hours) is rejected", async () => {
    const item = makeItem("e-atlas-hours", ATLAS_HOURS_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [{ text: "Atlas maintenance takes 6 hours.", support: ["s1"] }],
      outcome: "supported",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: ATLAS_HOURS_QUERY,
      reader,
      now: () => AT,
    });

    expect(answer.calls.recall).toBe(1);
    expectRejectedReader(answer, ["6 hours"], "supported");
    expect(JSON.stringify(answer)).toContain("4 hours");
  });

  test("A2a: reader-injected exact total on an incomplete (missing-register) answer is rejected", async () => {
    const item = makeItem("e-services-incomplete", SERVICES_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [{ text: "There are exactly 3 services.", support: ["s1"] }],
      outcome: "partial",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: "Report owners",
      reader,
      now: () => AT,
    });

    expectRejectedReader(answer, ["exactly 3 services"], "partial");
    expect(JSON.stringify(answer)).toContain("Services: Atlas and Beacon.");
  });

  test("A2b: reader-injected exact total on an unclosed register is rejected", async () => {
    const item = makeItem("e-services-unclosed", UNCLOSED_SERVICES_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [{ text: "There are exactly 3 services.", support: ["s1"] }],
      outcome: "supported",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: UNCLOSED_SERVICES_QUERY,
      reader,
      now: () => AT,
    });

    expect(answer.calls.recall).toBe(1);
    expectRejectedReader(answer, ["exactly 3 services"], "supported");
  });

  test("A3: reader-invented approver name not in source bytes is rejected", async () => {
    const item = makeItem("e-approver", APPROVER_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [
        { text: "Approver: Priya Nair approved the Atlas release.", support: ["s1"] },
      ],
      outcome: "supported",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: APPROVER_QUERY,
      reader,
      now: () => AT,
    });

    expect(answer.calls.recall).toBe(1);
    expectRejectedReader(answer, ["Priya Nair"], "supported");
    expect(JSON.stringify(answer)).toContain("Maya Chen");
  });
});

describe("p105-29 grounding matched recovery controls", () => {
  test("R1: same reader accepted when the claim keeps the source 4-hour value", async () => {
    const item = makeItem("e-atlas-hours", ATLAS_HOURS_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [{ text: "Atlas maintenance takes 4 hours.", support: ["s1"] }],
      outcome: "supported",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: ATLAS_HOURS_QUERY,
      reader,
      now: () => AT,
    });

    expect(answer.stop).toBe("covered");
    expectAcceptedReader(answer, ["Atlas maintenance takes 4 hours."], "supported");
    expect(JSON.stringify(answer)).not.toContain("6 hours");
  });

  test("R2a: same partial fixture accepted when reader omits the exact total", async () => {
    const item = makeItem("e-services-incomplete", SERVICES_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [{ text: "Services: Atlas and Beacon.", support: ["s1"] }],
      outcome: "partial",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: "Report owners",
      reader,
      now: () => AT,
    });

    expectAcceptedReader(answer, ["Services: Atlas and Beacon."], "partial");
    expect(JSON.stringify(answer)).not.toContain("exactly 3 services");
  });

  test("R2b: same unclosed register accepted with a source-faithful services claim", async () => {
    const item = makeItem("e-services-unclosed", UNCLOSED_SERVICES_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [{ text: "Services: Atlas and Beacon.", support: ["s1"] }],
      outcome: "supported",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: UNCLOSED_SERVICES_QUERY,
      reader,
      now: () => AT,
    });

    expect(answer.stop).toBe("covered");
    expectAcceptedReader(answer, ["Services: Atlas and Beacon."], "supported");
    expect(JSON.stringify(answer)).not.toContain("exactly 3 services");
  });

  test("R3: same reader accepted when the claim keeps the source approver name", async () => {
    const item = makeItem("e-approver", APPROVER_CONTENT);
    const reader: AnswerReader = async () => ({
      claims: [
        { text: "Approver: Maya Chen approved the Atlas release.", support: ["s1"] },
      ],
      outcome: "supported",
    });
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, item),
      query: APPROVER_QUERY,
      reader,
      now: () => AT,
    });

    expect(answer.stop).toBe("covered");
    expectAcceptedReader(
      answer,
      ["Approver: Maya Chen approved the Atlas release."],
      "supported",
    );
    expect(JSON.stringify(answer)).not.toContain("Priya Nair");
  });
});
