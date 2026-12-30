import { describe, expect, test } from "bun:test";

import {
  P105_ANSWER_EVAL_SCHEMA,
  runP105AnswerEval,
  scoreAnswerPacket,
} from "../src/p105-16-answer-eval.ts";
import type { ProofParent, RequiredProofFact } from "../src/p99-proof.ts";

describe("wave105 lane8 answer-eval proposal surface", () => {
  test("live loopback daemon runs TS and Python answer sessions at 1024 tokens", async () => {
    const report = await runP105AnswerEval({ budgets: [1024] });
    expect(report.schema).toBe(P105_ANSWER_EVAL_SCHEMA);
    expect(report.host).toBe("127.0.0.1");
    expect(report.reopenedReadback).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.budgets).toHaveLength(1);
    const row = report.budgets[0] as any;
    expect(row.candidateHit).toBe(true);
    expect(row.verifiedUtf8ProofSurvival).toBe(true);
    expect(row.finalDecision).toBe("correct");
    expect(row.packetValid).toBe(true);
    expect(row.python?.packetValid).toBe(true);
  });

  test("scoreAnswerPacket rejects uncited guesses and accepts proven answers", () => {
    const parent: ProofParent = {
      scopeId: "scope:s",
      evidenceId: "e1",
      revision: "r1",
      content: "Prüfvermerk — Atlas maintenance takes 4 hours.",
    };
    const required: RequiredProofFact[] = [
      {
        claim: "Atlas maintenance takes 4 hours.",
        quote: "Atlas maintenance takes 4 hours.",
        evidenceId: "e1",
      },
    ];
    const quote = required[0]!.quote;
    const start = new TextEncoder().encode("Prüfvermerk — ").length;
    const goodPacket = {
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      claims: [{ text: quote, support: ["s1"] }],
      sources: [
        {
          ref: "s1",
          scopeId: "scope:s",
          evidenceId: "e1",
          revision: "r1",
          quote,
          locator: { unit: "utf8_byte", start, end: start + new TextEncoder().encode(quote).length },
        },
      ],
      missing: [],
      calls: { recall: 1, composition: 0 },
    };
    const good = scoreAnswerPacket({
      packet: goodPacket,
      parents: [parent],
      required,
      expectedOutcome: "supported",
      rawRecallItems: [{ id: "e1", content: parent.content }],
      goldEvidence: [{ evidenceId: "e1", quote }],
    });
    expect(good.verifiedUtf8ProofSurvival).toBe(true);
    expect(good.finalDecision).toBe("correct");

    const guessed = { ...goodPacket, sources: [] };
    const bad = scoreAnswerPacket({
      packet: guessed,
      parents: [parent],
      required,
      expectedOutcome: "supported",
      rawRecallItems: [{ id: "e1", content: parent.content }],
      goldEvidence: [{ evidenceId: "e1", quote }],
    });
    expect(bad.finalDecision).toBe("wrong");
    expect(bad.ungroundedGuess).toBe(true);
  });
});
