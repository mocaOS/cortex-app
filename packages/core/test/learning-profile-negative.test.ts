import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, configureLearning, generateKeypair, validateLearningProfile, type LearningProfile, type PrincipalKeypair } from "../src/index.ts";

type LearningEngine = CortexEngine & {
  configureLearning(scopeId: string, profile: LearningProfile, signer: PrincipalKeypair, options?: { dryRun?: boolean; expectedRevision?: string }): { profile: LearningProfile; revision: string; changed: boolean };
};
const dirs: string[] = [];
const engines: CortexEngine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-25-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_800_000_000_000 }) as LearningEngine;
  engines.push(engine);
  const signer = generateKeypair("human:p91-25", "human");
  const other = generateKeypair("human:p91-25-other", "human");
  engine.registerPrincipal(signer);
  engine.registerPrincipal(other);
  const scopeId = engine.createScope({ name: "p91 profile", kind: "private" }, signer).id;
  engine.grantContinuity(scopeId, signer.principalId);
  const profile: LearningProfile = { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" };
  return { engine, signer, other, scopeId, profile };
}
const readProfile = (e: LearningEngine, scopeId: string) =>
  (e.getScope(scopeId) as { learningProfile?: LearningProfile } | undefined)?.learningProfile;

describe("p91-25 learning profile rejects embedded grants", () => {
  test("validate rejects grants and malformed profiles", () => {
    const base: LearningProfile = { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" };
    const bad: unknown[] = [
      { ...base, grants: { "human:p91-25": ["stage"] } },
      { ...base, grant: { principalId: "human:p91-25", purpose: "stage" } },
      { ...base, consent: true },
      { ...base, ttlMs: 999 },
      { ...base, ttlMs: 2_592_000_001 },
      { ...base, purposes: ["stage", "unknown"] },
      { ...base, privacy: "allow" },
      { purposes: ["stage"], privacy: "minimize" },
    ];
    for (const candidate of bad) expect(() => validateLearningProfile(candidate)).toThrow(CortexError);
    const clean = validateLearningProfile(base);
    expect([...clean.purposes].sort()).toEqual(["promote", "stage"]);
    expect(clean.ttlMs).toBe(60_000);
    expect(clean.privacy).toBe("minimize");
    expect(Object.keys(clean).sort()).toEqual(["privacy", "purposes", "ttlMs"]);
  });
  test("configure rejects grant-bearing profiles without writes or authority", () => {
    const { engine, signer, other, scopeId, profile } = setup();
    const first = engine.configureLearning(scopeId, profile, signer);
    expect(first.changed).toBe(true);
    expect(readProfile(engine, scopeId)).toEqual(first.profile);
    expect(engine.listAuditEntries().some((entry) => entry.entryType === "scope.update")).toBe(true);
    const audits = engine.listAuditEntries().length;
    const grantBearing = { ...profile, ttlMs: 120_000, grants: { [signer.principalId]: ["stage"] } } as unknown as LearningProfile;
    expect(() => engine.configureLearning(scopeId, grantBearing, signer)).toThrow(CortexError);
    expect(() => configureLearning(engine, scopeId, grantBearing, signer, { expectedRevision: first.revision })).toThrow(CortexError);
    expect(readProfile(engine, scopeId)).toEqual(first.profile);
    expect(engine.listAuditEntries().length).toBe(audits);
    expect(engine.configureLearning(scopeId, profile, signer)).toMatchObject({ changed: false, revision: first.revision });
    expect(engine.listAuditEntries().length).toBe(audits);
    const wider: LearningProfile = { ...profile, ttlMs: 120_000 };
    expect(() => engine.configureLearning(scopeId, wider, other)).toThrow(CortexError);
    expect(engine.listAuditEntries().length).toBe(audits);
    const second = engine.configureLearning(scopeId, wider, signer, { expectedRevision: first.revision });
    expect(second.revision).not.toBe(first.revision);
    expect(readProfile(engine, scopeId)).toEqual(wider);
    const auditsAfter = engine.listAuditEntries().length;
    expect(() => engine.configureLearning(scopeId, profile, signer, { expectedRevision: first.revision })).toThrow(CortexError);
    expect(readProfile(engine, scopeId)).toEqual(wider);
    expect(engine.listAuditEntries().length).toBe(auditsAfter);
  });
});
