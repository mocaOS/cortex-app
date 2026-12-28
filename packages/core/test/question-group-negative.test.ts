import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, buildLearningCandidate, consolidateObservationsDeterministic, generateKeypair, learningGroupKey, type ObservationCandidate, type PrincipalKeypair } from "../src/index.ts";
const T0 = Date.UTC(2026, 11, 28, 12);
const dirs: string[] = []; const engines: CortexEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-25-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 }); engines.push(engine);
  const signer = generateKeypair("human:p92-25", "human"); engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p92-25", name: "P92-25", kind: "private" }, signer).id;
  engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" }, signer);
  engine.grantContinuity(scopeId, signer.principalId);
  return { engine, signer, scopeId };
}
async function promote(engine: CortexEngine, signer: PrincipalKeypair, scopeId: string, eventId: string, sequence: number, content: string, speakerId: string, role: "user" | "assistant"): Promise<string> {
  const sessionId = "sess-p92-25";
  const receipt = engine.appendLearningEvents({ scopeId, sessionId, consent: true, events: [{ eventId, sequence, role, content, speakerId, timestamp: T0 + sequence, final: true }] }, signer).receipts[0];
  expect(receipt?.status).toBe("staged"); expect(typeof receipt?.revision).toBe("string");
  const promoted = await engine.promoteLearningEvent({ scopeId, sessionId, eventId, revision: receipt?.revision ?? "", consent: true }, signer);
  return promoted.evidenceId;
}
const evidenceIdOf = (candidate: ObservationCandidate): string | undefined => candidate.evidenceId ?? candidate.sources?.[0]?.evidenceId;
test("learningGroupKey keeps same text separate across context, identity, scope and time", () => {
  const base = { scopeId: "scope:p92-25", subject: "dispatch", attribute: "route", context: "ordinary", speakerId: "person:alice", role: "user", validAt: T0, invalidAt: T0 + 60_000 };
  const key = learningGroupKey(base); expect(key.length).toBeGreaterThan(0);
  expect(learningGroupKey({ ...base })).toBe(key);
  const reordered = { invalidAt: T0 + 60_000, validAt: T0, role: "user", speakerId: "person:alice", context: "ordinary", attribute: "route", subject: "dispatch", scopeId: "scope:p92-25" };
  expect(learningGroupKey(reordered)).toBe(key);
  const variants = [
    { ...base, scopeId: "scope:other" }, { ...base, context: "refrigerated" }, { ...base, context: undefined },
    { ...base, speakerId: "person:bob" }, { ...base, speakerId: "Person:Alice" }, { ...base, role: "assistant" },
    { ...base, validAt: T0 + 1 }, { ...base, validAt: 0 }, { ...base, invalidAt: T0 + 60_001 }, { ...base, invalidAt: undefined },
  ];
  for (const variant of variants) expect(learningGroupKey(variant)).not.toBe(key);
});
test("same text in different speaker or role context stays separate and never infers acceptance", async () => {
  const { engine, signer, scopeId } = setup(); const content = "Route ordinary parcels through Blue depot.";
  const ids = [
    await promote(engine, signer, scopeId, "ev-a", 1, content, "person:alice", "user"),
    await promote(engine, signer, scopeId, "ev-b", 2, content, "person:alice", "assistant"),
    await promote(engine, signer, scopeId, "ev-c", 3, content, "person:bob", "user"),
  ];
  const candidates = ids.map((id) => buildLearningCandidate(engine, id));
  expect(candidates.map(evidenceIdOf)).toEqual(ids);
  expect(candidates.map((candidate) => candidate.scopeId)).toEqual([scopeId, scopeId, scopeId]);
  expect(candidates.every((candidate) => candidate.approvedByHuman !== true)).toBe(true);
  const result = consolidateObservationsDeterministic(candidates, []);
  expect(result.rejectedCandidates).toHaveLength(0); expect(result.observations).toHaveLength(3);
  expect(result.observations.map((obs) => obs.sources[0]?.evidenceId).sort()).toEqual([...ids].sort());
  for (const observation of result.observations) { expect(observation.standing).toBe("proposed"); expect(observation.approvedByHuman).not.toBe(true); expect(observation.sources[0]?.quote).toBe(content); }
});
test("candidate rejects plain, missing and forgotten evidence", async () => {
  const { engine, signer, scopeId } = setup();
  const promoted = await promote(engine, signer, scopeId, "ev-live", 1, "Live learning turn.", "person:alice", "user");
  const plain = await engine.recordEvidence({ scopeId, content: "Plain note without learning metadata." }, signer);
  expect(() => buildLearningCandidate(engine, plain.id)).toThrow();
  expect(() => buildLearningCandidate(engine, "ev_missing")).toThrow();
  engine.forget({ scopeId, evidenceId: promoted, reason: "p92-25 negative" }, signer);
  expect(() => buildLearningCandidate(engine, promoted)).toThrow();
});
