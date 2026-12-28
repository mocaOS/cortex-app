import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { admitLearningText } from "../src/learning-privacy.ts";
import { getLearningEvent } from "../src/learning-events.ts";
const EMAIL = "p91.synthetic@example.test", LOCAL = "p91.synthetic", PW = "synthetic-pw-91", MARK = "p91 synthetic marker";
const CLEAN = "Blue routes ordinary parcels at 18:00.", NOW = 1_700_000_000_000;
const RAW = `mail ${EMAIL}; password=${PW}; [[private:${MARK}]]; ${CLEAN}`, SECRETS = [EMAIL, LOCAL, PW, MARK];
function setup(privacy: "reject" | "minimize") {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-30-"));
  const engine = new CortexEngine({ dbPath: join(dir, "learning.sqlite"), now: () => NOW });
  const signer = generateKeypair("human:p91-30", "human"); engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p91-30", name: "P91 learning", kind: "private" }, signer).id;
  engine.grantContinuity(scopeId, signer.principalId);
  const configured = engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy }, signer);
  return { engine, signer, scopeId, configured, done: () => { engine.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const errorOf = (fn: () => unknown) => { try { fn(); return ""; } catch (e) { return e instanceof Error ? e.message : String(e); } };
const noSecrets = (v: string) => { for (const s of SECRETS) expect(v).not.toContain(s); };
const envelope = (scopeId: string, content: string) => ({
  scopeId, sessionId: "session:p91-30", consent: true as const,
  events: [{ eventId: "evt-1", sequence: 1, role: "user" as const, content, timestamp: NOW, final: true as const }],
});
test("admitLearningText masks markers/emails/fields, rejects unsafe input, keeps clean text", () => {
  const out = admitLearningText(RAW, "minimize");
  noSecrets(out); expect(out).toContain("[redacted]"); expect(out).toContain(CLEAN);
  expect(admitLearningText(CLEAN, "minimize")).toBe(CLEAN);
  expect(admitLearningText(CLEAN, "reject")).toBe(CLEAN);
  for (const raw of [`mail ${EMAIL}`, `password=${PW}`, `[[private:${MARK}]]`]) {
    const msg = errorOf(() => admitLearningText(raw, "reject"));
    expect(msg.length).toBeGreaterThan(0); noSecrets(msg);
  }
  for (const mode of ["reject", "minimize"] as const) for (const raw of [`[[private:${MARK}`, `[[unknown:${MARK}]]`, "[[private:]]"]) {
    const msg = errorOf(() => admitLearningText(raw, mode));
    expect(msg.length).toBeGreaterThan(0); expect(msg).not.toContain(MARK);
  }
});
test("minimize stages, promotes, and leaves no raw marked text in evidence or audit", async () => {
  const f = setup("minimize"); try {
    expect(f.configured.profile.privacy).toBe("minimize");
    const appended = f.engine.appendLearningEvents(envelope(f.scopeId, RAW), f.signer);
    expect(appended.cursor).toBe(1);
    const receipt = appended.receipts[0], revision = receipt?.revision ?? "";
    expect(receipt?.status).toBe("staged"); expect(revision.length).toBeGreaterThan(0);
    const promoted = await f.engine.promoteLearningEvent({ scopeId: f.scopeId, sessionId: "session:p91-30", eventId: "evt-1", revision, consent: true }, f.signer);
    expect(promoted.duplicate).toBe(false);
    const evidence = f.engine.getEvidence(promoted.evidenceId);
    expect(evidence?.content).toContain(CLEAN); expect(evidence?.content).toContain("[redacted]");
    const audit = JSON.stringify(f.engine.listAuditEntries(f.scopeId));
    noSecrets(`${evidence?.content ?? ""}\n${JSON.stringify(f.engine.listEvidence(f.scopeId))}\n${audit}`);
  } finally { f.done(); }
});
test("reject profile refuses marked event before staging with no raw sink", () => {
  const f = setup("reject"); try {
    expect(f.configured.profile.privacy).toBe("reject");
    const appended = f.engine.appendLearningEvents(envelope(f.scopeId, RAW), f.signer);
    expect(appended.cursor).toBe(0);
    const receipt = appended.receipts[0];
    expect(receipt?.status).toBe("rejected"); expect(receipt?.revision).toBeUndefined();
    noSecrets(receipt?.reason ?? "");
    expect(f.engine.listEvidence(f.scopeId)).toEqual([]);
    noSecrets(JSON.stringify(f.engine.listAuditEntries(f.scopeId)));
  } finally { f.done(); }
});

test("multiword labelled secrets and authorization schemes redact the entire value", () => {
  const cases: Array<[string, string[], string]> = [
    ["Authorization: Bearer sk-live-SECRET123", ["SECRET123", "sk-live"], "Authorization: [redacted]"],
    ["Authorization: Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz", "Basic"], "Authorization: [redacted]"],
    ["password: my super secret", ["super", "secret"], "password: [redacted]"],
    ["api_key=alpha beta gamma", ["beta", "gamma"], "api_key=[redacted]"],
  ];
  for (const [raw, parts, expected] of cases) {
    const out = admitLearningText(raw, "minimize");
    expect(out).toBe(expected);
    for (const part of parts) expect(out).not.toContain(part);
    expect(() => admitLearningText(raw, "reject")).toThrow();
  }
});

test("speakerId obeys privacy admission and forget scrubs speaker metadata", async () => {
  const f = setup("minimize");
  try {
    const appended = f.engine.appendLearningEvents({
      scopeId: f.scopeId,
      sessionId: "session:p91-30",
      consent: true,
      events: [{ eventId: "evt-1", sequence: 1, role: "user", content: CLEAN, timestamp: NOW, speakerId: "speaker.alice@example.test", final: true }],
    }, f.signer);
    expect(appended.cursor).toBe(1);
    const row = getLearningEvent(f.engine, f.scopeId, f.signer.principalId, "session:p91-30", "evt-1");
    expect(row?.speaker_id).toBe("[redacted]");
    expect(JSON.stringify(row)).not.toContain("alice@example.test");
    const promoted = await f.engine.promoteLearningEvent({
      scopeId: f.scopeId, sessionId: "session:p91-30", eventId: "evt-1", revision: appended.receipts[0]?.revision ?? "", consent: true,
    }, f.signer);
    const beforeForget = f.engine.getEvidence(promoted.evidenceId);
    expect((beforeForget?.metadata as { learning?: { speakerId?: string } })?.learning?.speakerId).toBe("[redacted]");
    f.engine.forget({ scopeId: f.scopeId, evidenceId: promoted.evidenceId, reason: "erase speaker" }, f.signer);
    expect(getLearningEvent(f.engine, f.scopeId, f.signer.principalId, "session:p91-30", "evt-1")?.speaker_id).toBeNull();
    const rawEvidence = f.engine.db.prepare("SELECT metadata_json FROM evidence WHERE id = ?").get(promoted.evidenceId) as { metadata_json: string | null };
    expect(rawEvidence.metadata_json ?? "").not.toContain("speakerId");
    expect(rawEvidence.metadata_json ?? "").not.toContain("alice@example.test");
    const afterForget = f.engine.getEvidence(promoted.evidenceId);
    expect((afterForget?.metadata as { learning?: Record<string, unknown> })?.learning ?? {}).not.toHaveProperty("speakerId");
  } finally { f.done(); }
  const r = setup("reject");
  try {
    const rejected = r.engine.appendLearningEvents({
      scopeId: r.scopeId, sessionId: "session:p91-30", consent: true,
      events: [{ eventId: "evt-1", sequence: 1, role: "user", content: CLEAN, timestamp: NOW, speakerId: "speaker.bob@example.test", final: true }],
    }, r.signer);
    expect(rejected.cursor).toBe(0);
    expect(rejected.receipts[0]?.status).toBe("rejected");
  } finally { r.done(); }
});
