/**
 * Wave 105 regression — `supersede` must still find an active target whose
 * validity interval ends exactly where the replacement starts.
 *
 * `add` keeps the non-overlapping valid-time exclusion so adjacent intervals
 * `[T1, T2)` and `[T2, +Inf)` never contest each other. `supersede` explicitly
 * names a replacement boundary, so active different-content beliefs remain
 * eligible targets even when `invalidAt === validAt`.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";

const T1 = Date.UTC(2026, 0, 5, 9, 0, 0);
const T2 = Date.UTC(2026, 1, 2, 9, 0, 0);

function setup(scopeName: string) {
  let clock = T1;
  const engine = new CortexEngine({ now: () => clock });
  const alice = generateKeypair("human:w105-supersede-alice", "human");
  engine.registerPrincipal(alice);
  const scope = engine.createScope({ name: scopeName, kind: "private" }, alice);
  return {
    engine,
    alice,
    scopeId: scope.id,
    setClock: (at: number) => {
      clock = at;
    },
  };
}

describe("Wave 105 supersede adjacent invalidAt", () => {
  test("add with adjacent [T1,T2) and [T2,+Inf) intervals does not contest", async () => {
    const { engine, alice, scopeId, setClock } = setup("w105 adjacent add");

    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme's headcount changed from 42 to 57 employees.",
        sourceUri: "https://hr.example.com/headcount",
      },
      alice,
    );

    const v1 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme#headcount",
        content: "Acme has 42 employees.",
        derivedFrom: [evidence.id],
        validAt: T1,
        invalidAt: T2,
      },
      alice,
    );

    setClock(T2);
    const v2 = await engine.assertBelief(
      {
        scopeId,
        operation: "add",
        kind: "fact",
        claimKey: "acme#headcount",
        content: "Acme has 57 employees.",
        derivedFrom: [evidence.id],
        validAt: T2,
      },
      alice,
    );

    expect(engine.getBelief(v1.id)?.standing).not.toBe("contested");
    expect(engine.getBelief(v2.id)?.standing).not.toBe("contested");
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("supersede with validAt T2 targets an active belief with validAt T1, invalidAt T2", async () => {
    const { engine, alice, scopeId, setClock } = setup("w105 adjacent supersede");

    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme's headcount changed from 42 to 57 employees.",
        sourceUri: "https://hr.example.com/headcount",
      },
      alice,
    );

    const v1 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme#headcount",
        content: "Acme has 42 employees.",
        derivedFrom: [evidence.id],
        validAt: T1,
        invalidAt: T2,
      },
      alice,
    );

    setClock(T2);
    const v2 = await engine.assertBelief(
      {
        scopeId,
        operation: "supersede",
        kind: "fact",
        claimKey: "acme#headcount",
        content: "Acme has 57 employees.",
        derivedFrom: [evidence.id],
        validAt: T2,
      },
      alice,
    );

    expect(v2.id).not.toBe(v1.id);
    expect(engine.getBelief(v1.id)?.standing).toBe("superseded");
    expect(engine.getBelief(v2.id)?.standing).toBe("accepted");
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});
