/**
 * Wave 53 §5 — disposable workshop seed and ownership-safe cleanup.
 *
 * Covers the pure scenario contract, three distinct real Ed25519 principals,
 * a versioned handbook rule in signed content, two project scopes with the
 * same subject/setting (A approved grant, B complete default record), complete
 * registers with archive/restore refusal, governed persistence, idempotent
 * reseeding, zero providers, and positive/negative cleanup controls.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  createDisposableWorkshop,
  createWorkshopClock,
  createWorkshopStore,
  generateWorkshopActors,
  isWorkshopRegisterAvailable,
  removeWorkshopStore,
  seedWorkshop,
  setWorkshopRegisterAvailable,
  WORKSHOP_HANDBOOK_REVISION,
  WORKSHOP_PRINCIPAL_IDS,
  WORKSHOP_REGISTER_REVISIONS,
  WORKSHOP_SCENARIO_ID,
  WORKSHOP_SCOPES,
  WORKSHOP_STORE_MARKER,
  WORKSHOP_STORE_OWNER,
  WORKSHOP_STORE_SCHEMA,
  WORKSHOP_TIMELINE,
  workshopBeliefIds,
  workshopEvidenceIds,
  workshopScenario,
  type WorkshopDemo,
  type WorkshopProjectId,
} from "../src/workshop-seed.ts";

const roots: string[] = [];
const demos: WorkshopDemo[] = [];
const engines: CortexEngine[] = [];

afterEach(async () => {
  for (const demo of demos.splice(0).reverse()) {
    await demo.cleanup().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix = "cortex-workshop-test-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function trackEngine(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

function countEvidence(engine: CortexEngine): number {
  return Object.values(WORKSHOP_SCOPES).reduce(
    (total, scopeId) => total + engine.listEvidence(scopeId, true, true).length,
    0,
  );
}

function countBeliefs(engine: CortexEngine): number {
  return Object.values(WORKSHOP_SCOPES).reduce(
    (total, scopeId) => total + engine.listBeliefs(scopeId, true).length,
    0,
  );
}

describe("workshop pure scenario", () => {
  test("pins distinct principals, a versioned rule, two projects, complete registers and UTC ms", () => {
    const scenario = workshopScenario();
    expect(JSON.parse(JSON.stringify(scenario))).toEqual(scenario);
    expect(scenario.schema).toBe("cortex/workshop-seed@1");
    expect(scenario.scenarioId).toBe(WORKSHOP_SCENARIO_ID);
    expect(scenario.providerCalls).toBe("none");
    expect(scenario.requiresExternalConsent).toBe(false);

    const principalIds = [
      scenario.principals.author.principalId,
      scenario.principals.reviewer.principalId,
      scenario.principals.reader.principalId,
    ];
    expect(new Set(principalIds).size).toBe(3);
    expect(scenario.principals.author.principalId).toBe(WORKSHOP_PRINCIPAL_IDS.author);
    expect(scenario.principals.reviewer.principalId).toBe(WORKSHOP_PRINCIPAL_IDS.reviewer);
    expect(scenario.principals.reader.principalId).toBe(WORKSHOP_PRINCIPAL_IDS.reader);
    expect(scenario.principals.reviewer.principalId).not.toBe(
      scenario.principals.author.principalId,
    );

    // Versioned handbook rule: revision is explicit, value/unit exact, quote verbatim.
    expect(scenario.handbook.revision).toBe(WORKSHOP_HANDBOOK_REVISION);
    expect(scenario.handbook.version).toBe(1);
    expect(scenario.handbook.statement.schema).toBe("cortex/decision@1");
    expect(scenario.handbook.statement.role).toBe("default");
    expect(scenario.handbook.statement.value).toBe("2");
    expect(scenario.handbook.statement.unit).toBe("hours");
    expect(scenario.handbook.text).toContain(scenario.handbook.quote);
    expect(scenario.handbook.quote).toContain("2 hours");

    // Two projects share subject/setting, scope and request wording differs by project.
    const a = scenario.projects.projectA;
    const b = scenario.projects.projectB;
    expect(a.id).toBe("project-a");
    expect(b.id).toBe("project-b");
    expect(a.scopeId).toBe(WORKSHOP_SCOPES.projectA);
    expect(b.scopeId).toBe(WORKSHOP_SCOPES.projectB);
    expect(a.scopeId).not.toBe(b.scopeId);
    expect(a.request.statement.subject).toBe(b.request.statement.subject);
    expect(a.request.statement.setting).toBe(b.request.statement.setting);
    expect(a.request.ref).not.toBe(b.request.ref);
    expect(a.grant?.statement.role).toBe("grant");
    expect(a.grant?.statement.value).toBe("4");
    expect(a.grant?.statement.unit).toBe("hours");
    expect(a.grant?.approver).toBe(WORKSHOP_PRINCIPAL_IDS.reviewer);
    expect(b.grant).toBeUndefined();
    expect(a.expected).toMatchObject({
      state: "supported",
      value: "4",
      unit: "hours",
      basisRoles: ["default", "grant"],
      approvalRequired: true,
      action: "answer",
    });
    expect(b.expected).toMatchObject({
      state: "supported",
      value: "2",
      unit: "hours",
      basisRoles: ["default"],
      approvalRequired: false,
      action: "answer",
    });
    for (const doc of [a.request, a.grant!, b.request]) {
      expect(doc.text).toContain(doc.quote);
      expect(doc.statement.subject).toBe("workshop");
      expect(doc.statement.setting).toBe("reservation");
    }

    // Both registers claim completeness over the pinned half-open week;
    // only project A lists a grant.
    expect(a.register.revision).toBe(WORKSHOP_REGISTER_REVISIONS.projectA);
    expect(b.register.revision).toBe(WORKSHOP_REGISTER_REVISIONS.projectB);
    expect(a.register.complete).toBe(true);
    expect(b.register.complete).toBe(true);
    expect(a.register.entries.map((entry) => entry.role)).toEqual(["request", "grant"]);
    expect(b.register.entries.map((entry) => entry.role)).toEqual(["request"]);

    // Fixed UTC millisecond instants; grant validity is half-open through Friday.
    const t = scenario.timeline;
    for (const value of Object.values(t)) {
      expect(Number.isInteger(value)).toBe(true);
    }
    expect(new Date(t.grantValidFrom).toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(new Date(t.grantValidUntil).toISOString()).toBe("2026-12-26T00:00:00.000Z");
    expect(t.approvalRecordedAt).toBeGreaterThan(t.grantRecordedAt);
    expect(t.grantRecordedAt).toBeGreaterThan(t.requestRecordedAt);
    expect(t.approvalRecordedAt).toBeGreaterThan(t.grantValidFrom);
    expect(t.approvalRecordedAt).toBeLessThan(t.grantValidUntil);
    expect(t.demoReadAt).toBeGreaterThan(t.approvalRecordedAt);
    expect(t.demoReadAt).toBeLessThan(t.grantValidUntil);
    expect(t.fridayCorrectionAt).toBeGreaterThan(t.demoReadAt);
    expect(t.fridayCorrectionAt).toBeLessThan(t.grantValidUntil);
  });

  test("generates three distinct real Ed25519 principals", () => {
    const actors = generateWorkshopActors();
    const rows = [actors.author, actors.reviewer, actors.reader];
    expect(new Set(rows.map((row) => row.principalId)).size).toBe(3);
    expect(new Set(rows.map((row) => row.publicKeyPem)).size).toBe(3);
    expect(new Set(rows.map((row) => row.privateKeyPem)).size).toBe(3);
    expect(new Set(rows.map((row) => row.keyId)).size).toBe(3);
    for (const row of rows) {
      expect(row.kind).toBe("human");
      expect(row.publicKeyPem).toContain("BEGIN PUBLIC KEY");
      expect(row.privateKeyPem).toContain("BEGIN PRIVATE KEY");
      expect(row.keyId).toMatch(/^ed25519:[0-9a-f]{16}$/);
    }
  });

  test("rejects duplicate principals and a non-human/curator reviewer before writing", async () => {
    const actors = generateWorkshopActors();
    const duplicateReviewer = {
      ...actors.reviewer,
      publicKeyPem: actors.author.publicKeyPem,
      privateKeyPem: actors.author.privateKeyPem,
      keyId: actors.author.keyId,
    };
    const first = trackEngine(new CortexEngine());
    await expect(
      seedWorkshop({ engine: first, actors: { ...actors, reviewer: duplicateReviewer } }),
    ).rejects.toThrow(/workshop\.principal_not_distinct/);
    expect(first.getScope(WORKSHOP_SCOPES.policy)).toBeUndefined();
    expect(countEvidence(first)).toBe(0);

    const second = trackEngine(new CortexEngine());
    await expect(
      seedWorkshop({
        engine: second,
        actors: { ...actors, reviewer: { ...actors.reviewer, kind: "agent" } },
      }),
    ).rejects.toThrow(/workshop\.reviewer_not_authorized/);
    expect(second.getScope(WORKSHOP_SCOPES.policy)).toBeUndefined();
    expect(countEvidence(second)).toBe(0);
  });
});

describe("workshop seed in the governed engine", () => {
  test("uses real principals, versioned signed rules, approved grant and a default-only second project", async () => {
    const root = tempRoot();
    const demo = await createDisposableWorkshop({ parentDir: root });
    demos.push(demo);
    const { engine, seed } = demo;
    const t = WORKSHOP_TIMELINE;

    expect(seed.seeded).toBe(true);
    expect(seed.dataDir).toBe(demo.paths.dataDir);
    expect(seed.dbPath).toBe(demo.paths.dbPath);
    expect(demo.paths.dataDir.startsWith(root)).toBe(true);
    expect(existsSync(demo.paths.dbPath)).toBe(true);
    expect(demo.store.created).toBe(true);
    expect(seed.activeScopeId).toBe(WORKSHOP_SCOPES.projectA);
    expect(seed.providerCalls).toBe("none");
    expect(seed.audit.ok).toBe(true);
    expect(seed.audit.failures).toEqual([]);
    expect(seed.audit.entries).toBeGreaterThan(0);
    expect(seed.registerAvailable).toEqual({ projectA: true, projectB: true });

    // Three distinct real principals are registered with their real keys.
    const actors = seed.actors;
    const rows = [actors.author, actors.reviewer, actors.reader];
    expect(new Set(rows.map((row) => row.principalId)).size).toBe(3);
    expect(new Set(rows.map((row) => row.publicKeyPem)).size).toBe(3);
    expect(new Set(rows.map((row) => row.keyId)).size).toBe(3);
    for (const actor of rows) {
      const stored = engine.getPrincipal(actor.principalId);
      expect(stored).toBeDefined();
      expect(stored?.publicKeyPem).toBe(actor.publicKeyPem);
      expect(stored?.privateKeyPem).toBe(actor.privateKeyPem);
      expect(stored?.kind).toBe(actor.kind);
    }
    expect(seed.principalIds.reviewer).not.toBe(seed.principalIds.author);
    expect(seed.principalIds.reader).not.toBe(seed.principalIds.author);
    expect(seed.principalIds.reader).not.toBe(seed.principalIds.reviewer);

    // Audit chain: author writes, reviewer approves; reader is read-only.
    const audits = engine.writeGateway.auditEntries();
    expect(audits.length).toBe(seed.audit.entries);
    expect(audits.some((entry) => entry.signedBy === actors.reader.principalId)).toBe(false);
    const grant = seed.projects.projectA.grant!;
    const grantApproval = audits.find((entry) => entry.entryHash === grant.approvalAuditHash);
    expect(grantApproval).toBeDefined();
    expect(grantApproval?.entryType).toBe("belief.approve");
    expect(grantApproval?.signedBy).toBe(actors.reviewer.principalId);
    expect(grantApproval?.scopeId).toBe(WORKSHOP_SCOPES.projectA);
    expect(grantApproval?.targetId).toBe(grant.beliefId);
    expect(grantApproval?.createdAt).toBe(t.approvalRecordedAt);
    const grantBelief = engine.getBelief(grant.beliefId);
    expect(grantApproval?.payloadHash).toBe(grantBelief?.payloadHash);
    expect(grantBelief?.standing).toBe("accepted");

    // Versioned handbook rule lives in signed belief content and is approved.
    const handbookBelief = engine.getBelief(seed.handbook.beliefId);
    expect(handbookBelief?.standing).toBe("accepted");
    expect(handbookBelief?.scopeId).toBe(WORKSHOP_SCOPES.policy);
    expect(handbookBelief?.content).toBe(seed.handbook.statementJson);
    expect(JSON.parse(handbookBelief!.content)).toEqual({
      schema: "cortex/decision@1",
      revision: WORKSHOP_HANDBOOK_REVISION,
      role: "default",
      subject: "workshop",
      setting: "reservation",
      ref: WORKSHOP_HANDBOOK_REVISION,
      validAt: t.handbookEffectiveAt,
      value: "2",
      unit: "hours",
    });
    expect(handbookBelief?.metadata?.revision).toBe(WORKSHOP_HANDBOOK_REVISION);
    expect(handbookBelief?.metadata?.version).toBe(1);
    expect(handbookBelief?.metadata?.quotes).toEqual([seed.handbook.quote]);
    const handbookEvidence = engine.getEvidence(seed.handbook.evidenceId);
    expect(handbookEvidence?.content).toContain(seed.handbook.quote);
    expect(handbookEvidence?.content).toContain(WORKSHOP_HANDBOOK_REVISION);
    expect(handbookEvidence?.metadata?.role).toBe("default");

    // Project A: six-hour request (proposed, never the answer) + approved four-hour grant.
    const requestA = seed.projects.projectA.request;
    const requestABelief = engine.getBelief(requestA.beliefId);
    expect(requestABelief?.standing).not.toBe("accepted");
    expect(JSON.parse(requestABelief!.content)).toMatchObject({
      role: "request",
      ref: "request-project-a-1",
      value: "6",
      unit: "hours",
    });
    expect(engine.getEvidence(requestA.evidenceId)?.content).toContain(requestA.quote);
    expect(grantBelief?.scopeId).toBe(WORKSHOP_SCOPES.projectA);
    expect(JSON.parse(grantBelief!.content)).toEqual({
      schema: "cortex/decision@1",
      revision: "grant-project-a-1",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-project-a-1",
      value: "4",
      unit: "hours",
      validAt: t.grantValidFrom,
      invalidAt: t.grantValidUntil,
    });
    expect(grantBelief?.metadata?.revision).toBe("grant-project-a-1");
    expect(grantBelief?.metadata?.approver).toBe(actors.reviewer.principalId);
    expect(grantBelief?.metadata?.approvedAt).toBe(t.approvalRecordedAt);
    expect(grantBelief?.metadata?.quotes).toEqual([grant.quote]);
    const grantEvidence = engine.getEvidence(grant.evidenceId);
    expect(grantEvidence?.content).toContain(grant.quote);
    expect(grantEvidence?.content).toContain("4 hours");
    expect(grantEvidence?.scopeId).toBe(WORKSHOP_SCOPES.projectA);

    // Project B: same subject/setting/request value, no grant, default-only expectation.
    const projectB = seed.projects.projectB;
    expect(projectB.grant).toBeUndefined();
    expect(projectB.expected.value).toBe("2");
    const bBeliefs = engine.listBeliefs(WORKSHOP_SCOPES.projectB, true);
    expect(bBeliefs.some((belief) => belief.claimKey.includes("grant"))).toBe(false);
    const requestB = projectB.request;
    const requestBBelief = engine.getBelief(requestB.beliefId);
    expect(requestBBelief?.standing).not.toBe("accepted");
    expect(JSON.parse(requestBBelief!.content)).toMatchObject({
      role: "request",
      ref: "request-project-b-1",
      value: "6",
      unit: "hours",
    });
    expect(engine.listEvidence(WORKSHOP_SCOPES.projectB, true, true).some((record) => record.id === grant.evidenceId)).toBe(false);

    // Shared policy scope stays distinct from both project scopes.
    expect(engine.getScope(WORKSHOP_SCOPES.policy)?.id).toBe(WORKSHOP_SCOPES.policy);
    expect(engine.getScope(WORKSHOP_SCOPES.projectA)?.id).toBe(WORKSHOP_SCOPES.projectA);
    expect(engine.getScope(WORKSHOP_SCOPES.projectB)?.id).toBe(WORKSHOP_SCOPES.projectB);
    expect(engine.getEvidence(seed.handbook.evidenceId)?.scopeId).toBe(WORKSHOP_SCOPES.policy);
    expect(seed.authorityPolicy.metadata.revision).toBe("workshop-authority@1");
    expect(seed.authorityPolicy.authorizedReviewers).toEqual([actors.reviewer.principalId]);
    expect(seed.authorityPolicy.authorizedSources).toEqual([WORKSHOP_HANDBOOK_REVISION]);

    // Complete revisioned registers are signed evidence in each project scope.
    for (const [projectId, project] of [
      ["project-a", seed.projects.projectA],
      ["project-b", seed.projects.projectB],
    ] as const) {
      const register = project.register;
      const record = engine.getEvidence(register.evidenceId);
      expect(record?.scopeId).toBe(project.scopeId);
      expect(record?.status).toBe("active");
      expect(record?.sourceClass).toBe("register");
      expect(register.complete).toBe(true);
      expect(register.metadata.complete).toBe(true);
      expect(register.metadata.revision).toBe(register.revision);
      expect(register.metadata.projectId).toBe(projectId);
      expect(register.coveredValidFrom).toBe(t.grantValidFrom);
      expect(register.coveredValidUntil).toBe(t.grantValidUntil);
      expect(JSON.parse(register.content)).toMatchObject({
        complete: true,
        revision: register.revision,
        projectId,
      });
      expect(isWorkshopRegisterAvailable(engine, projectId)).toBe(true);
    }
    expect(seed.projects.projectA.register.entries.map((entry) => entry.ref)).toEqual([
      "request-project-a-1",
      "grant-project-a-1",
    ]);
    expect(seed.projects.projectB.register.entries.map((entry) => entry.ref)).toEqual([
      "request-project-b-1",
    ]);
    // Stable IDs are the same lookup a handler uses.
    expect(workshopEvidenceIds().grantA).toBe(grant.evidenceId);
    expect(workshopBeliefIds().grantA).toBe(grant.beliefId);
    expect(engine.decisionModel).toBeUndefined();
    expect(engine.reranker).toBeUndefined();
  }, 60_000);

  test("archiving a register makes it unavailable; restore is governed and idempotent", async () => {
    const demo = await createDisposableWorkshop({ parentDir: tempRoot() });
    demos.push(demo);
    const { engine, seed } = demo;
    const author = seed.actors.author;
    const registerA = seed.projects.projectA.register;

    const off = await setWorkshopRegisterAvailable(engine, "project-a", false, author);
    expect(off).toMatchObject({
      projectId: "project-a",
      scopeId: WORKSHOP_SCOPES.projectA,
      evidenceId: registerA.evidenceId,
      revision: WORKSHOP_REGISTER_REVISIONS.projectA,
      available: false,
      status: "archived",
      changed: true,
    });
    expect(isWorkshopRegisterAvailable(engine, "project-a")).toBe(false);
    expect(engine.listEvidence(WORKSHOP_SCOPES.projectA).some((r) => r.id === registerA.evidenceId)).toBe(false);
    const archived = engine.listEvidence(WORKSHOP_SCOPES.projectA, false, true).find(
      (r) => r.id === registerA.evidenceId,
    );
    expect(archived?.metadata?.complete).toBe(true);
    // Other project's register is unaffected.
    expect(isWorkshopRegisterAvailable(engine, "project-b")).toBe(true);

    const offAgain = await setWorkshopRegisterAvailable(engine, "project-a", false, author);
    expect(offAgain.changed).toBe(false);
    expect(offAgain.available).toBe(false);

    const on = await setWorkshopRegisterAvailable(engine, "project-a", true, author);
    expect(on.changed).toBe(true);
    expect(on.available).toBe(true);
    expect(on.status).toBe("active");
    expect(isWorkshopRegisterAvailable(engine, "project-a")).toBe(true);
    const onAgain = await setWorkshopRegisterAvailable(engine, "project-a", true, author);
    expect(onAgain.changed).toBe(false);

    // Negative controls: an unregistered signer cannot archive; unknown project is rejected.
    const stranger = generateKeypair("human:workshop-stranger", "human");
    await expect(
      setWorkshopRegisterAvailable(engine, "project-b", false, stranger),
    ).rejects.toThrow();
    expect(isWorkshopRegisterAvailable(engine, "project-b")).toBe(true);
    await expect(
      setWorkshopRegisterAvailable(
        engine,
        "project-unknown" as WorkshopProjectId,
        false,
        author,
      ),
    ).rejects.toThrow(/unknown workshop project/);
    expect(engine.verifyAuditChain().ok).toBe(true);
  }, 60_000);

  test("reseeding is idempotent and survives a close/reopen without duplicate records", async () => {
    const root = tempRoot();
    const dir = join(root, "explicit-store");
    const first = await createDisposableWorkshop({ dir });
    demos.push(first);
    expect(first.store.created).toBe(true);
    const evidenceCount = countEvidence(first.engine);
    const beliefCount = countBeliefs(first.engine);
    const auditCount = first.engine.writeGateway.auditEntries().length;

    const secondSeed = await seedWorkshop({ engine: first.engine, clock: first.clock });
    expect(secondSeed.seeded).toBe(false);
    expect(secondSeed.audit.ok).toBe(true);
    expect(countEvidence(first.engine)).toBe(evidenceCount);
    expect(countBeliefs(first.engine)).toBe(beliefCount);
    expect(first.engine.writeGateway.auditEntries().length).toBe(auditCount);

    first.engine.close();
    const reopened = await createDisposableWorkshop({ dir });
    demos.push(reopened);
    expect(reopened.store.created).toBe(false);
    expect(reopened.seed.seeded).toBe(false);
    expect(reopened.seed.audit.ok).toBe(true);
    expect(countEvidence(reopened.engine)).toBe(evidenceCount);
    expect(countBeliefs(reopened.engine)).toBe(beliefCount);
    expect(reopened.seed.projects.projectA.grant?.standing).toBe("accepted");
    expect(reopened.seed.actors.reviewer.publicKeyPem).toBe(
      first.seed.actors.reviewer.publicKeyPem,
    );
    expect(reopened.engine.writeGateway.auditEntries().length).toBe(auditCount);
  }, 60_000);
});

describe("workshop disposable store cleanup", () => {
  test("removes only the owned directory, preserves siblings and is idempotent", async () => {
    const root = tempRoot();
    const siblingFile = join(root, "keep.txt");
    const siblingDir = join(root, "keep-dir");
    writeFileSync(siblingFile, "keep me", "utf8");
    mkdirSync(siblingDir);
    writeFileSync(join(siblingDir, "nested.txt"), "nested", "utf8");

    const demo = await createDisposableWorkshop({ parentDir: root });
    const ownedDir = demo.paths.dataDir;
    expect(existsSync(join(ownedDir, WORKSHOP_STORE_MARKER))).toBe(true);
    expect(existsSync(demo.paths.dbPath)).toBe(true);
    expect(existsSync(ownedDir)).toBe(true);

    const cleaned = await demo.cleanup();
    expect(cleaned).toMatchObject({
      dataDir: ownedDir,
      removed: true,
      alreadyAbsent: false,
    });
    expect(existsSync(ownedDir)).toBe(false);
    expect(existsSync(join(ownedDir, WORKSHOP_STORE_MARKER))).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(readFileSync(siblingFile, "utf8")).toBe("keep me");
    expect(readFileSync(join(siblingDir, "nested.txt"), "utf8")).toBe("nested");

    const again = await demo.cleanup();
    expect(again).toMatchObject({ removed: false, alreadyAbsent: true });
    expect(removeWorkshopStore(join(root, "never-existed"))).toMatchObject({
      removed: false,
      alreadyAbsent: true,
    });
  }, 60_000);

  test("cleanup refuses unowned, forged, relocated and symlinked paths without deleting them", () => {
    const root = tempRoot();

    // 1. Existing non-empty foreign directory is neither initialised nor removed.
    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "note.txt"), "foreign", "utf8");
    expect(() => createWorkshopStore({ dir: foreign })).toThrow(/workshop\.store_not_owned/);
    expect(existsSync(join(foreign, WORKSHOP_STORE_MARKER))).toBe(false);
    expect(readFileSync(join(foreign, "note.txt"), "utf8")).toBe("foreign");
    expect(() => removeWorkshopStore(foreign)).toThrow(/workshop\.store_not_owned/);
    expect(readFileSync(join(foreign, "note.txt"), "utf8")).toBe("foreign");

    // 2. Forged marker with the wrong owner or a foreign recorded path is refused.
    const forged = join(root, "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, "data.txt"), "keep", "utf8");
    writeFileSync(
      join(forged, WORKSHOP_STORE_MARKER),
      `${JSON.stringify({
        schema: WORKSHOP_STORE_SCHEMA,
        owner: "someone-else",
        scenarioId: WORKSHOP_SCENARIO_ID,
        dataDir: forged,
        createdAt: 1,
      })}\n`,
      { mode: 0o600 },
    );
    expect(() => removeWorkshopStore(forged)).toThrow(/workshop\.store_not_owned/);
    expect(readFileSync(join(forged, "data.txt"), "utf8")).toBe("keep");

    // 3. A valid marker copied to a sibling directory does not own that sibling.
    const owned = createWorkshopStore({ parentDir: root });
    const markerText = readFileSync(owned.markerPath, "utf8");
    const sibling = join(root, "marker-copy");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "keep.txt"), "sibling", "utf8");
    writeFileSync(join(sibling, WORKSHOP_STORE_MARKER), markerText, { mode: 0o600 });
    expect(() => removeWorkshopStore(sibling)).toThrow(/workshop\.store_not_owned/);
    expect(readFileSync(join(sibling, "keep.txt"), "utf8")).toBe("sibling");
    expect(existsSync(owned.markerPath)).toBe(true);

    // 4. Symlinked directory is refused and the real owned store survives.
    const link = join(root, "owned-link");
    symlinkSync(owned.dataDir, link, "dir");
    expect(() => removeWorkshopStore(link)).toThrow(/workshop\.store_not_owned/);
    expect(existsSync(owned.markerPath)).toBe(true);

    // 5. Regular file and wrong-schema marker are refused.
    const filePath = join(root, "plain.txt");
    writeFileSync(filePath, "x", "utf8");
    expect(() => removeWorkshopStore(filePath)).toThrow(/workshop\.store_not_owned/);
    const wrongSchema = join(root, "wrong-schema");
    mkdirSync(wrongSchema);
    writeFileSync(join(wrongSchema, "keep.txt"), "keep", "utf8");
    writeFileSync(
      join(wrongSchema, WORKSHOP_STORE_MARKER),
      `${JSON.stringify({
        schema: "cortex/workshop-store@2",
        owner: WORKSHOP_STORE_OWNER,
        scenarioId: WORKSHOP_SCENARIO_ID,
        dataDir: wrongSchema,
        createdAt: 1,
      })}\n`,
      { mode: 0o600 },
    );
    expect(() => removeWorkshopStore(wrongSchema)).toThrow(/workshop\.store_not_owned/);
    expect(readFileSync(join(wrongSchema, "keep.txt"), "utf8")).toBe("keep");

    // Positive control: the valid owned store still removes cleanly.
    expect(removeWorkshopStore(owned)).toMatchObject({ removed: true, alreadyAbsent: false });
    expect(existsSync(owned.dataDir)).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true); // symlink itself is outside the owned directory
  });

  test("explicit empty directory is owned, marked and reused; clock is injectable", async () => {
    const root = tempRoot();
    const dir = join(root, "empty-first");
    mkdirSync(dir);
    const clock = createWorkshopClock(WORKSHOP_TIMELINE.demoReadAt);
    const store = createWorkshopStore({ dir, now: () => clock.now() });
    expect(store.created).toBe(true);
    expect(store.dataDir).toBe(dir);
    expect(statSync(store.dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(store.markerPath).mode & 0o777).toBe(0o600);
    const marker = JSON.parse(readFileSync(store.markerPath, "utf8"));
    expect(marker).toMatchObject({
      schema: WORKSHOP_STORE_SCHEMA,
      owner: WORKSHOP_STORE_OWNER,
      scenarioId: WORKSHOP_SCENARIO_ID,
      dataDir: dir,
    });
    const reused = createWorkshopStore({ dir });
    expect(reused.created).toBe(false);
    expect(removeWorkshopStore(reused).removed).toBe(true);

    // Temporary missing directory is created with a marker.
    const missing = join(root, "created-on-demand");
    const created = createWorkshopStore({ dir: missing });
    expect(created.created).toBe(true);
    expect(existsSync(created.markerPath)).toBe(true);
    expect(removeWorkshopStore(created).removed).toBe(true);
  });
});
