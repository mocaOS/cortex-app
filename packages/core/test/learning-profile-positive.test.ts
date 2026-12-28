import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, validateLearningProfile, type LearningProfile } from "../src/index.ts";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
afterAll(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-17-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_767_000_000_000 });
  engines.push(engine);
  const human = generateKeypair("human:p91-17", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "p91-17 profile", kind: "private" }, human);
  engine.grantContinuity(scope.id, human.principalId);
  return { engine, human, scopeId: scope.id };
}

const PROFILE: LearningProfile = { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" };

describe("p91-17 scope learning profile", () => {
  test("reapplying an unchanged profile has zero effects", () => {
    const { engine, human, scopeId } = setup();
    expect(validateLearningProfile(PROFILE)).toEqual(PROFILE);
    expect(() => validateLearningProfile({ ...PROFILE, ttlMs: 999 })).toThrow(CortexError);
    const baseline = engine.listAuditEntries(scopeId).length;
    const beforeScope = JSON.stringify(engine.getScope(scopeId));
    const grantBearing = { ...PROFILE, grants: ["stage"], consent: true } as unknown as LearningProfile;
    expect(() => validateLearningProfile(grantBearing)).toThrow(CortexError);
    expect(() => engine.configureLearning(scopeId, grantBearing, human)).toThrow(CortexError);
    expect(JSON.stringify(engine.getScope(scopeId))).toBe(beforeScope);
    expect(engine.listAuditEntries(scopeId).length).toBe(baseline);
    const applied = engine.configureLearning(scopeId, PROFILE, human);
    expect(applied.changed).toBe(true);
    expect(applied.profile).toEqual(PROFILE);
    expect(typeof applied.revision).toBe("string");
    expect(applied.revision.length).toBeGreaterThan(0);
    expect(engine.getScope(scopeId)?.learningProfile).toEqual(PROFILE);
    const auditAfterApply = engine.listAuditEntries(scopeId).length;
    expect(auditAfterApply).toBeGreaterThan(baseline);
    const snapshot = JSON.stringify(engine.getScope(scopeId));

    const reapplied = engine.configureLearning(scopeId, PROFILE, human);
    expect(reapplied).toEqual({ profile: PROFILE, revision: applied.revision, changed: false });
    expect(JSON.stringify(engine.getScope(scopeId))).toBe(snapshot);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditAfterApply);

    const preview = engine.configureLearning(scopeId, { ...PROFILE, ttlMs: 120_000 }, human, { dryRun: true });
    expect(preview.changed).toBe(true);
    expect(preview.revision).not.toBe(applied.revision);
    expect(JSON.stringify(engine.getScope(scopeId))).toBe(snapshot);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditAfterApply);

    const changed = { ...PROFILE, ttlMs: 120_000 };
    expect(() => engine.configureLearning(scopeId, changed, human, { expectedRevision: "stale" })).toThrow(CortexError);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditAfterApply);
  });
});
