/**
 * Wave 107 p107-30 — crossed question revision rejects stale apply.
 *
 * Negative controls over the real daemon question routes in
 * packages/cli/src/server.ts (`/v1/pages/:slug/preview`, PATCH `/v1/pages/:slug`,
 * POST `/v1/pages/:slug/refresh`) and the frozen revision guard in
 * packages/core/src/question-publish.ts (`stageQuestionDelta`).
 *
 * Each counterexample crosses revisions between preview and apply:
 *   preview at R1 -> concurrent mutation advances the question to R2 ->
 *   submit stale `expectedRevision: R1` must return HTTP 409 with
 *   code `question.stale_preview`, expose `currentRevision: R2` so the client
 *   can re-preview, and perform ZERO writes against R2.
 *
 * Matched recovery controls re-preview at the live revision and apply with it,
 * proving the same request shape succeeds once the revision is crossed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/server.ts";

const SLUG = "routes";
const ORDINARY = "Ordinary parcels route through Blue depot.";
const COLD = "Cold parcels route through Green depot.";
const CONTRADICTION = "Ordinary parcels route through Amber depot.";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

type Signer = ReturnType<typeof generateKeypair>;

async function call(
  server: CortexHttpServer,
  method: string,
  path: string,
  key: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await server.handle(
    new Request(`http://daemon.test${path}`, {
      method,
      headers: {
        "x-api-key": key,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

async function setup(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p107-30-${label}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.UTC(2026, 11, 29, 12);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
  cleanups.push(() => engine.close());
  const human = generateKeypair(`human:p107-30-${label}`, "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: `scope:p107-30-${label}`, name: `p107-30 ${label}`, kind: "private" },
    human,
  );
  engine.grantContinuity(scope.id, human.principalId);
  const key = new ApiKeyStore(engine.db).create({
    name: `p107-30-${label}`,
    role: "write",
    scopes: [scope.id],
    principalId: human.principalId,
  }).key;
  const server = createCortexHttpServer(engine, human);
  return { engine, human, scopeId: scope.id, key, server };
}

async function seedFact(
  engine: CortexEngine,
  human: Signer,
  scopeId: string,
  claimKey: string,
  content: string,
  suffix: string,
) {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `https://p107-30.example/${claimKey}/${suffix}`,
    },
    human,
  );
  return engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    human,
  );
}

async function defineRouteQuestion(
  server: CortexHttpServer,
  key: string,
  scopeId: string,
  claimKeys: string[],
): Promise<{ status: number; json: Record<string, any> }> {
  return call(server, "POST", "/v1/pages", key, {
    scopeId,
    question: {
      slug: SLUG,
      title: "Dispatch routes",
      question: "Where do parcels route?",
      sections: [{ sectionKey: "routes", heading: "Routes", claimKeys }],
    },
  });
}

function stableSections(sections: Array<Record<string, any>> | undefined) {
  return (sections ?? []).map((section) => ({
    sectionKey: section.sectionKey,
    status: section.status,
    text: section.text ?? null,
    supportIds: [...(section.supportIds ?? [])].sort(),
  }));
}

async function httpState(server: CortexHttpServer, key: string, scopeId: string) {
  const view = await call(server, "GET", `/v1/pages/${SLUG}?scope=${scopeId}`, key);
  const fresh = await call(server, "GET", `/v1/pages/${SLUG}/freshness?scope=${scopeId}`, key);
  return {
    viewStatus: view.status,
    viewRevision: view.json.revision,
    sections: stableSections(view.json.sections),
    preview: {
      revision: view.json.preview?.revision,
      changed: [...(view.json.preview?.changed ?? [])].sort(),
    },
    freshness: {
      revision: fresh.json.revision,
      coveredRevision: fresh.json.coveredRevision,
      changed: [...(fresh.json.changed ?? [])].sort(),
      gaps: fresh.json.gaps,
      fresh: fresh.json.fresh,
    },
    pageVersion: view.json.page?.version ?? null,
  };
}

function engineState(engine: CortexEngine, scopeId: string, slug: string) {
  const auditCount = engine.listAuditEntries(scopeId).length;
  const beliefs = engine.db
    .prepare(
      "SELECT id, claim_key, standing, content_hash, metadata_json FROM beliefs WHERE scope_id = ? ORDER BY seq ASC, id ASC",
    )
    .all(scopeId);
  const storedSections = engine.db
    .prepare(
      "SELECT section_key, fingerprint, belief_id FROM learning_sections WHERE scope_id = ? AND slug = ? ORDER BY section_key",
    )
    .all(scopeId, slug);
  const questionRows = engine.db
    .prepare(
      "SELECT slug, revision, definition_json FROM learning_questions WHERE scope_id = ? ORDER BY slug",
    )
    .all(scopeId);
  const workOrders = engine.db
    .prepare(
      "SELECT id, kind, status, generation, attempt, input_revision, result_json, updated_at FROM work_orders WHERE scope_id = ? ORDER BY id",
    )
    .all(scopeId);
  const deadlineState = engine.db
    .prepare(
      "SELECT slug, checked_at FROM learning_question_deadline_state WHERE scope_id = ? ORDER BY slug",
    )
    .all(scopeId);
  const dues = engine.db
    .prepare(
      "SELECT claim_key, due_at, source_table, source_id, clock_column FROM learning_question_dues WHERE scope_id = ? ORDER BY claim_key, due_at, source_id",
    )
    .all(scopeId);
  const preview = engine.previewQuestion(scopeId, slug);
  return {
    auditCount,
    beliefs,
    storedSections,
    questionRows,
    workOrders,
    deadlineState,
    dues,
    preview: {
      revision: preview.revision,
      changed: [...preview.changed].sort(),
    },
  };
}

async function assertStaleConflict(
  response: { status: number; json: Record<string, any> },
  staleRevision: string,
  expectedCurrentRevision: string,
): Promise<void> {
  expect(response.status).toBe(409);
  expect(response.json.success).toBe(false);
  expect(response.json.code).toBe("question.stale_preview");
  expect(response.json.error).toContain("preview revision");
  expect(response.json.details?.expectedRevision).toBe(staleRevision);
  expect(response.json.details?.currentRevision).toBe(expectedCurrentRevision);
}

describe("p107-30 crossed question revision negative controls", () => {
  test("C1: concurrent support advancing R1->R2 makes stale PATCH and POST apply fail with 409 and zero writes; fresh R2 apply updates", async () => {
    const { engine, human, scopeId, key, server } = await setup("support");
    const ordinary = await seedFact(
      engine,
      human,
      scopeId,
      "dispatch.ordinary",
      ORDINARY,
      "initial",
    );
    const defined = await defineRouteQuestion(server, key, scopeId, [
      "dispatch.ordinary",
      "dispatch.cold",
    ]);
    expect(defined.status).toBe(201);

    const previewR1 = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(previewR1.status).toBe(200);
    expect(previewR1.json.changed).toContain("routes");
    const r1 = previewR1.json.revision as string;
    expect(typeof r1).toBe("string");

    // Concurrent writer adds the missing cold support, advancing the question.
    const cold = await seedFact(
      engine,
      human,
      scopeId,
      "dispatch.cold",
      COLD,
      "concurrent",
    );
    const previewR2 = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(previewR2.status).toBe(200);
    expect(previewR2.json.changed).toContain("routes");
    const r2 = previewR2.json.revision as string;
    expect(typeof r2).toBe("string");
    expect(r2).not.toBe(r1);

    const beforeEngine = engineState(engine, scopeId, SLUG);

    // Stale apply through the PATCH apply route.
    const stalePatch = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: r1,
    });
    await assertStaleConflict(stalePatch, r1, r2);
    expect(engineState(engine, scopeId, SLUG)).toEqual(beforeEngine);

    // Stale apply through the POST /refresh route.
    const staleRefresh = await call(server, "POST", `/v1/pages/${SLUG}/refresh`, key, {
      scopeId,
      expected_revision: r1,
    });
    await assertStaleConflict(staleRefresh, r1, r2);
    expect(engineState(engine, scopeId, SLUG)).toEqual(beforeEngine);

    // Matched recovery: re-preview at the current revision R2, then apply R2.
    const repreview = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(repreview.status).toBe(200);
    expect(repreview.json.revision).toBe(r2);
    expect(repreview.json.changed).toContain("routes");
    const freshApply = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: repreview.json.revision,
    });
    expect(freshApply.status).toBe(200);
    expect(freshApply.json.success).toBe(true);
    expect(freshApply.json.outcome).toBe("updated");
    expect(freshApply.json.updated).toBe(true);
    expect(freshApply.json.withheld).toBe(false);
    expect(typeof freshApply.json.revision).toBe("string");
    const section = freshApply.json.question.sections.find(
      (entry: { sectionKey: string }) => entry.sectionKey === "routes",
    );
    expect(section.status).toBe("active");
    expect([...section.supportIds].sort()).toEqual([ordinary.id, cold.id].sort());
    expect(section.text).toContain(ORDINARY);
    expect(section.text).toContain(COLD);
    const fresh = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/freshness?scope=${scopeId}`,
      key,
    );
    expect(fresh.status).toBe(200);
    expect(fresh.json.gaps).toEqual([]);
  });

  test("C2: concurrent contradiction advancing R1->R2 leaves stale R1 409 with contested R2 intact; fresh R2 apply withholds", async () => {
    const { engine, human, scopeId, key, server } = await setup("contested");
    const defined = await defineRouteQuestion(server, key, scopeId, ["dispatch.ordinary"]);
    expect(defined.status).toBe(201);
    await seedFact(engine, human, scopeId, "dispatch.ordinary", ORDINARY, "initial");

    const previewR1 = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(previewR1.status).toBe(200);
    expect(previewR1.json.changed).toContain("routes");
    const r1 = previewR1.json.revision as string;

    // Concurrent contradiction moves the same claim to contested at R2.
    const conflict = await seedFact(
      engine,
      human,
      scopeId,
      "dispatch.ordinary",
      CONTRADICTION,
      "conflict",
    );
    const previewR2 = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(previewR2.status).toBe(200);
    expect(previewR2.json.changed).toContain("routes");
    const r2 = previewR2.json.revision as string;
    expect(r2).not.toBe(r1);

    const beforeHttp = await httpState(server, key, scopeId);
    expect(beforeHttp.sections[0]).toMatchObject({
      sectionKey: "routes",
      status: "contested",
      text: null,
    });
    const beforeEngine = engineState(engine, scopeId, SLUG);

    const stalePatch = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: r1,
    });
    await assertStaleConflict(stalePatch, r1, r2);
    expect(await httpState(server, key, scopeId)).toEqual(beforeHttp);
    expect(engineState(engine, scopeId, SLUG)).toEqual(beforeEngine);
    expect(JSON.stringify(await httpState(server, key, scopeId))).not.toContain(ORDINARY);

    const staleRefresh = await call(server, "POST", `/v1/pages/${SLUG}/refresh`, key, {
      scopeId,
      expected_revision: r1,
    });
    await assertStaleConflict(staleRefresh, r1, r2);
    expect(await httpState(server, key, scopeId)).toEqual(beforeHttp);
    expect(engineState(engine, scopeId, SLUG)).toEqual(beforeEngine);

    // Matched recovery: re-preview at R2 and apply R2 succeeds as withheld,
    // keeping the contested R2 state rather than publishing stale R1 text.
    const repreview = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(repreview.status).toBe(200);
    expect(repreview.json.revision).toBe(r2);
    const freshApply = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: repreview.json.revision,
    });
    expect(freshApply.status).toBe(200);
    expect(freshApply.json.success).toBe(true);
    expect(freshApply.json.outcome).toBe("withheld");
    expect(freshApply.json.withheld).toBe(true);
    expect(freshApply.json.updated).toBe(false);
    const section = freshApply.json.question.sections.find(
      (entry: { sectionKey: string }) => entry.sectionKey === "routes",
    );
    expect(section.status).toBe("contested");
    expect(section.text).toBeNull();
    expect(JSON.stringify(freshApply.json)).not.toContain(ORDINARY);
    const finalBeliefs = engineState(engine, scopeId, SLUG).beliefs as Array<{ id: string }>;
    expect(finalBeliefs.some((row) => row.id === conflict.id)).toBe(true);
    const fresh = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/freshness?scope=${scopeId}`,
      key,
    );
    expect(fresh.status).toBe(200);
    expect(fresh.json.gaps).toEqual([
      expect.objectContaining({ sectionKey: "routes", status: "contested" }),
    ]);
  });

  test("C3: stale R1 cannot roll back a concurrently published R2 page; re-preview reports current R3 and a fresh R3 apply is unchanged", async () => {
    const { engine, human, scopeId, key, server } = await setup("published");
    const ordinary = await seedFact(
      engine,
      human,
      scopeId,
      "dispatch.ordinary",
      ORDINARY,
      "initial",
    );
    const defined = await defineRouteQuestion(server, key, scopeId, [
      "dispatch.ordinary",
      "dispatch.cold",
    ]);
    expect(defined.status).toBe(201);
    const previewR1 = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(previewR1.status).toBe(200);
    const r1 = previewR1.json.revision as string;

    const cold = await seedFact(
      engine,
      human,
      scopeId,
      "dispatch.cold",
      COLD,
      "concurrent",
    );
    const previewR2 = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(previewR2.status).toBe(200);
    const r2 = previewR2.json.revision as string;
    expect(r2).not.toBe(r1);

    // A concurrent client legitimately applies R2, publishing page version 1.
    const concurrentApply = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: r2,
    });
    expect(concurrentApply.status).toBe(200);
    expect(concurrentApply.json.outcome).toBe("updated");
    expect(concurrentApply.json.updated).toBe(true);
    const section = concurrentApply.json.question.sections.find(
      (entry: { sectionKey: string }) => entry.sectionKey === "routes",
    );
    expect(section.status).toBe("active");
    expect([...section.supportIds].sort()).toEqual([ordinary.id, cold.id].sort());

    const afterPublish = await httpState(server, key, scopeId);
    expect(afterPublish.pageVersion).toBe(1);
    const currentPreview = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(currentPreview.status).toBe(200);
    const r3 = currentPreview.json.revision as string;
    expect(r3).not.toBe(r2);
    expect(currentPreview.json.changed).toEqual([]);

    const beforeHttp = await httpState(server, key, scopeId);
    const beforeEngine = engineState(engine, scopeId, SLUG);

    const stalePatch = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: r1,
    });
    await assertStaleConflict(stalePatch, r1, r3);
    expect(await httpState(server, key, scopeId)).toEqual(beforeHttp);
    expect(engineState(engine, scopeId, SLUG)).toEqual(beforeEngine);
    expect((await httpState(server, key, scopeId)).pageVersion).toBe(1);

    // Matched recovery: re-preview reports R3 and applying R3 succeeds as a
    // clean unchanged no-op that leaves published version 1 untouched.
    const repreview = await call(
      server,
      "GET",
      `/v1/pages/${SLUG}/preview?scope=${scopeId}`,
      key,
    );
    expect(repreview.status).toBe(200);
    expect(repreview.json.revision).toBe(r3);
    const freshApply = await call(server, "PATCH", `/v1/pages/${SLUG}`, key, {
      scopeId,
      expected_revision: repreview.json.revision,
    });
    expect(freshApply.status).toBe(200);
    expect(freshApply.json.success).toBe(true);
    expect(freshApply.json.outcome).toBe("unchanged");
    expect(freshApply.json.unchanged).toBe(true);
    expect(freshApply.json.updated).toBe(false);
    expect(freshApply.json.withheld).toBe(false);
    const afterFresh = await httpState(server, key, scopeId);
    expect(afterFresh.pageVersion).toBe(1);
    expect(afterFresh.sections).toEqual(beforeHttp.sections);
    expect(afterFresh.sections[0]).toMatchObject({
      sectionKey: "routes",
      status: "active",
    });
    expect(afterFresh.sections[0]!.supportIds).toEqual([ordinary.id, cold.id].sort());
  });
});
