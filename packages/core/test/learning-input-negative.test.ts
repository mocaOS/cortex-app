import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair } from "../src/index.ts";
import { validateLearningBatch, type LearningTurn } from "../src/learning-input.ts";

const T0 = 1_700_000_000_000;
const turn = (sequence: number, patch: Record<string, unknown> = {}): LearningTurn =>
  ({ eventId: `ev-${sequence}`, sequence, role: "user", final: true,
    content: `turn ${sequence}`, timestamp: T0 + sequence, ...patch }) as LearningTurn;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-28-")), engine = new CortexEngine({ dbPath: join(dir, "learning.sqlite"), now: () => T0, ensureDefaultScope: false });
  const signer = generateKeypair("human:p91-28", "human"); engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p91-28", name: "P91", kind: "private" }, signer).id;
  const profile = engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" }, signer); expect(profile.changed).toBe(true);
  engine.grantContinuity(scopeId, signer.principalId);
  const append = (events: LearningTurn[], sessionId = "sess-1", consent = true) =>
    engine.appendLearningEvents({ scopeId, sessionId, consent, events }, signer);
  return { append, done: () => { engine.close(); rmSync(dir, { recursive: true, force: true }); } };
}
function run(fn: (f: ReturnType<typeof fixture>) => void) { const f = fixture(); try { fn(f); } finally { f.done(); } }
test("validateLearningBatch normalizes valid batches and rejects invalid envelope, limits and extra fields", () => {
  const base = { scopeId: "scope:s", sessionId: "sess-s", consent: true, events: [turn(1)] };
  expect(validateLearningBatch(base)).toEqual(base);
  const roles = [turn(1), turn(2, { role: "assistant" }), turn(3, { role: "tool", speakerId: "tool:opaque" }), turn(4, { role: "unknown" })];
  expect(validateLearningBatch({ ...base, events: roles })).toEqual({ ...base, events: roles });
  expect(validateLearningBatch({ ...base, events: [turn(1, { final: false })] }).events[0]?.final).toBe(false);
  expect(validateLearningBatch({ ...base, events: Array.from({ length: 32 }, (_, i) => turn(i + 1)) }).events).toHaveLength(32);
  const bad: unknown[] = [
    null, [], {}, { ...base, consent: "true" }, { ...base, scopeId: "" }, { ...base, authority: "admin" },
    { ...base, events: "nope" }, { ...base, events: Array.from({ length: 33 }, (_, i) => turn(i + 1)) },
    { ...base, events: [turn(1, { role: "system" })] }, { ...base, events: [turn(1, { sequence: 0 })] },
    { ...base, events: [turn(1, { sequence: 1.5 })] }, { ...base, events: [turn(1, { timestamp: -1 })] },
    { ...base, events: [turn(1, { timestamp: 1.5 })] }, { ...base, events: [turn(1, { content: 42 })] },
    { ...base, events: [turn(1, { speakerId: 7 })] }, { ...base, events: [turn(1, { final: "yes" })] },
    { ...base, events: [{ ...turn(1), authority: "human" }] }, { ...base, events: [turn(1, { content: "é".repeat(33_000) })] },
  ];
  for (const input of bad) expect(() => validateLearningBatch(input)).toThrow();
});
test("partial stream refusal and sequence gap stop at contiguous staged prefix", () => run((f) => {
  const partial = f.append([turn(1), turn(2, { final: false })], "sess-partial");
  expect(partial.cursor).toBe(1);
  expect(partial.receipts.map((r) => r.status)).toEqual(["staged", "rejected"]);
  expect(partial.receipts[0]?.eventId).toBe("ev-1");
  const retry = f.append([turn(1)], "sess-partial");
  expect(retry.receipts[0]?.status).toBe("duplicate");
  expect(retry.receipts[0]?.revision).toBe(partial.receipts[0]?.revision);
  expect(retry.cursor).toBe(1);
  const gap = f.append([turn(1), turn(3)], "sess-gap");
  expect(gap.cursor).toBe(1);
  expect(gap.receipts.map((r) => r.status)).toEqual(["staged", "rejected"]);
  const resumed = f.append([turn(2), turn(3, { eventId: "ev-3b" })], "sess-gap");
  expect(resumed.cursor).toBe(3);
  expect(resumed.receipts.map((r) => r.status)).toEqual(["staged", "staged"]);
}));
test("invalid envelope throws CortexError and stages nothing atomically", () => run((f) => {
  expect(() => f.append([turn(1), turn(2, { role: "system" })], "sess-a")).toThrow(CortexError);
  expect(() => f.append([turn(1), { ...turn(2), authority: "human" } as unknown as LearningTurn], "sess-a")).toThrow(CortexError);
  expect(() => f.append([turn(1)], "sess-a", false)).toThrow(CortexError);
  const ok = f.append([turn(1)], "sess-a");
  expect(ok.cursor).toBe(1);
  expect(ok.receipts.map((r) => r.status)).toEqual(["staged"]);
}));
