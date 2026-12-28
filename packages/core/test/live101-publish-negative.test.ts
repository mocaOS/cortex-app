/**
 * p101-28 negative consumer control — publication is all-or-none.
 *
 * Real multi-section question refresh over the managed knowledge-page path.
 * Matched control: uninterrupted manual refresh publishes both revised sections
 * and leaves the untouched sibling byte-identical in one page version.
 * Known-bad counterexample: interrupt the second managed section after the
 * first section has been prepared/written; a publish-as-you-go implementation
 * leaves the first revised section visible. The corrected staged delta must
 * leave page beliefs, ledger rows, audit and public views unchanged and must
 * not settle the matching open refresh work intent.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  CortexError,
  generateKeypair,
  loadKnowledgePage,
  type WorkOrder,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const SLUG = "dispatch-routes";
const ORDINARY_CLAIM = "route.ordinary";
const COLD_CLAIM = "route.cold";
const FRAGILE_CLAIM = "route.fragile";
const ORDINARY_V1 = "Ordinary parcels route through Blue depot.";
const COLD_V1 = "Cold parcels route through Green depot.";
const FRAGILE_V1 = "Fragile parcels route through Violet depot.";
const ORDINARY_V2 = "Ordinary parcels route through Amber depot.";
const COLD_V2 = "Cold parcels route through Teal depot.";

const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p101-28-"));
  const clock = { now: T0 };
  const engine = new CortexEngine({
    dbPath: join(dir, "cortex.db"),
    now: () => clock.now,
  });
  cleanups.push({ engine, dir });
  const human = generateKeypair("human:p101-28", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { name: "p101-28 publication", kind: "private" },
    human,
  ).id;
  const seed = async (claimKey: string, content: string) => {
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri: `doc://p101-28/${claimKey}`,
        sourceClass: "test",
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
  };
  const ordinary = await seed(ORDINARY_CLAIM, ORDINARY_V1);
  const cold = await seed(COLD_CLAIM, COLD_V1);
  const fragile = await seed(FRAGILE_CLAIM, FRAGILE_V1);
  engine.defineQuestion(
    {
      scopeId,
      slug: SLUG,
      title: "Dispatch routes",
      question: "Where do parcels route?",
      sections: [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: [ORDINARY_CLAIM] },
        { sectionKey: "cold", heading: "Cold", claimKeys: [COLD_CLAIM] },
        { sectionKey: "fragile", heading: "Fragile", claimKeys: [FRAGILE_CLAIM] },
      ],
    },
    human,
  );
  const baselinePreview = engine.previewQuestion(scopeId, SLUG);
  expect([...baselinePreview.changed].sort()).toEqual([
    "cold",
    "fragile",
    "ordinary",
  ]);
  const baselineView = await engine.refreshQuestion(
    scopeId,
    SLUG,
    baselinePreview.revision,
    human,
  );
  expect(
    baselineView.sections.find((entry) => entry.sectionKey === "ordinary"),
  ).toMatchObject({
    status: "active",
    text: ORDINARY_V1,
    supportIds: [ordinary.id],
  });
  expect(
    baselineView.sections.find((entry) => entry.sectionKey === "cold"),
  ).toMatchObject({
    status: "active",
    text: COLD_V1,
    supportIds: [cold.id],
  });
  expect(
    baselineView.sections.find((entry) => entry.sectionKey === "fragile"),
  ).toMatchObject({
    status: "active",
    text: FRAGILE_V1,
    supportIds: [fragile.id],
  });
  return { engine, human, scopeId, clock, ordinary, cold, fragile };
}

async function revise(
  fixture: Awaited<ReturnType<typeof setup>>,
  claimKey: string,
  content: string,
) {
  fixture.clock.now += 10;
  const evidence = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      content,
      sourceUri: `doc://p101-28/${claimKey}/v2`,
      sourceClass: "test",
    },
    fixture.human,
  );
  return fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      operation: "supersede",
      validAt: fixture.clock.now,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    fixture.human,
  );
}

function pageBeliefSnapshot(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
) {
  const manifest = `page:${slug}`;
  return engine
    .listBeliefs(scopeId, true)
    .filter(
      (belief) =>
        belief.claimKey === manifest ||
        belief.claimKey.startsWith(`${manifest}#`),
    )
    .map((belief) => ({
      id: belief.id,
      claimKey: belief.claimKey,
      content: belief.content,
      standing: belief.standing,
      supersededBy: belief.supersededBy ?? null,
    }))
    .sort(
      (a, b) =>
        a.id.localeCompare(b.id) || a.claimKey.localeCompare(b.claimKey),
    );
}

function ledgerSnapshot(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): string[] {
  const present = engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_sections'",
    [],
  );
  if (!present) return [];
  return engine.writeGateway
    .all<Record<string, unknown>>(
      "SELECT * FROM learning_sections WHERE scope_id = ? AND slug = ? ORDER BY section_key",
      [scopeId, slug],
    )
    .map((row) => JSON.stringify(row));
}

function openMatchingRefreshIntents(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): WorkOrder[] {
  return engine
    .listWorkOrders(scopeId, {
      kind: "learning.refresh_question",
      status: "open",
    })
    .filter((order) => order.operation["target"] === slug);
}

function expectNoNewTextVisible(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): void {
  const page = loadKnowledgePage(engine, scopeId, slug);
  const view = engine.readQuestion(scopeId, slug);
  for (const section of page.sections) {
    expect(section.body === ORDINARY_V2 || section.body === COLD_V2).toBe(false);
  }
  for (const section of view.sections) {
    expect(section.text === ORDINARY_V2 || section.text === COLD_V2).toBe(false);
  }
}

/**
 * Interrupt publication on the second managed section belief insert. In a
 * publish-as-you-go implementation the first revised section is already
 * committed (or left live) when the second throws.
 */
function interruptSecondManagedSection(engine: CortexEngine, slug: string) {
  const gateway = engine.writeGateway;
  const original = gateway.insertBelief;
  const target = gateway as unknown as {
    insertBelief: typeof gateway.insertBelief;
  };
  const prefix = `page:${slug}#`;
  let sectionWrites = 0;
  let fired = false;
  target.insertBelief = ((
    record: Parameters<typeof gateway.insertBelief>[0],
  ) => {
    const claimKey = String(record?.claimKey ?? "");
    if (claimKey.startsWith(prefix)) {
      sectionWrites += 1;
      if (sectionWrites === 2) {
        fired = true;
        throw new Error("injected interruption after first prepared section");
      }
    }
    return original.call(gateway, record);
  }) as typeof gateway.insertBelief;
  return {
    fired: () => fired,
    restore: () => {
      target.insertBelief = original;
    },
  };
}

describe("p101-28 question publication negative", () => {
  test("matched control: uninterrupted multi-section manual refresh publishes one consistent revision", async () => {
    const fixture = await setup();
    const { engine, human, scopeId } = fixture;
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageBefore.version).toBe(1);
    const fragileBefore = pageBefore.sections.find(
      (section) => section.sectionKey === "fragile",
    );
    expect(fragileBefore?.body).toBe(FRAGILE_V1);

    await revise(fixture, ORDINARY_CLAIM, ORDINARY_V2);
    await revise(fixture, COLD_CLAIM, COLD_V2);
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toEqual(["ordinary", "cold"]);
    const matchingIntents = openMatchingRefreshIntents(
      engine,
      scopeId,
      SLUG,
    );
    expect(matchingIntents.length).toBeGreaterThan(0);

    const refreshed = await engine.refreshQuestion(
      scopeId,
      SLUG,
      preview.revision,
      human,
    );
    expect(
      refreshed.sections.find((entry) => entry.sectionKey === "ordinary"),
    ).toMatchObject({ status: "active", text: ORDINARY_V2 });
    expect(
      refreshed.sections.find((entry) => entry.sectionKey === "cold"),
    ).toMatchObject({ status: "active", text: COLD_V2 });
    expect(
      refreshed.sections.find((entry) => entry.sectionKey === "fragile"),
    ).toMatchObject({ status: "active", text: FRAGILE_V1 });

    const pageAfter = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageAfter.version).toBe(2);
    expect(
      pageAfter.sections.find((section) => section.sectionKey === "ordinary")
        ?.body,
    ).toBe(ORDINARY_V2);
    expect(
      pageAfter.sections.find((section) => section.sectionKey === "cold")?.body,
    ).toBe(COLD_V2);
    const fragileAfter = pageAfter.sections.find(
      (section) => section.sectionKey === "fragile",
    );
    expect(fragileAfter?.beliefId).toBe(fragileBefore?.beliefId);
    expect(fragileAfter?.body).toBe(FRAGILE_V1);
    for (const intent of matchingIntents) {
      expect(engine.getWorkOrder(intent.id)?.status).toBe("done");
    }
  });

  test("negative: interrupt after first prepared section leaves none visible and the matching open job unsettled", async () => {
    const fixture = await setup();
    const { engine, human, scopeId } = fixture;
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageBefore.version).toBe(1);

    await revise(fixture, ORDINARY_CLAIM, ORDINARY_V2);
    await revise(fixture, COLD_CLAIM, COLD_V2);
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toEqual(["ordinary", "cold"]);
    const matchingIntents = openMatchingRefreshIntents(
      engine,
      scopeId,
      SLUG,
    );
    expect(matchingIntents.length).toBeGreaterThan(0);

    const pageBeliefsBefore = pageBeliefSnapshot(engine, scopeId, SLUG);
    const ledgerBefore = ledgerSnapshot(engine, scopeId, SLUG);
    const auditBefore = engine.listAuditEntries(scopeId).length;
    const hook = interruptSecondManagedSection(engine, SLUG);
    let rejected: unknown;
    try {
      await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
    } catch (error) {
      rejected = error;
    } finally {
      hook.restore();
    }

    expect(hook.fired()).toBe(true);
    expect(rejected).toBeInstanceOf(Error);
    expect(pageBeliefSnapshot(engine, scopeId, SLUG)).toEqual(
      pageBeliefsBefore,
    );
    expect(ledgerSnapshot(engine, scopeId, SLUG)).toEqual(ledgerBefore);
    expect(engine.listAuditEntries(scopeId)).toHaveLength(auditBefore);
    expect(loadKnowledgePage(engine, scopeId, SLUG).version).toBe(1);
    expectNoNewTextVisible(engine, scopeId, SLUG);
    for (const intent of matchingIntents) {
      const current = engine.getWorkOrder(intent.id);
      expect(current?.status).toBe("open");
      expect(current?.result).toBeUndefined();
    }
  });

  test("negative: stale expected revision leaves page, ledger and matching job untouched", async () => {
    const fixture = await setup();
    const { engine, human, scopeId } = fixture;

    await revise(fixture, ORDINARY_CLAIM, ORDINARY_V2);
    await revise(fixture, COLD_CLAIM, COLD_V2);
    const stale = engine.previewQuestion(scopeId, SLUG);
    expect(stale.changed).toEqual(["ordinary", "cold"]);
    const matchingIntents = openMatchingRefreshIntents(
      engine,
      scopeId,
      SLUG,
    );
    expect(matchingIntents.length).toBeGreaterThan(0);

    await revise(
      fixture,
      ORDINARY_CLAIM,
      "Ordinary parcels route through Silver depot.",
    );
    const pageBeliefsBefore = pageBeliefSnapshot(engine, scopeId, SLUG);
    const ledgerBefore = ledgerSnapshot(engine, scopeId, SLUG);
    const auditBefore = engine.listAuditEntries(scopeId).length;

    const rejected = await engine
      .refreshQuestion(scopeId, SLUG, stale.revision, human)
      .catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(CortexError);
    expect((rejected as CortexError).code).toBe("question.stale_preview");
    expect(pageBeliefSnapshot(engine, scopeId, SLUG)).toEqual(
      pageBeliefsBefore,
    );
    expect(ledgerSnapshot(engine, scopeId, SLUG)).toEqual(ledgerBefore);
    expect(engine.listAuditEntries(scopeId)).toHaveLength(auditBefore);
    expect(loadKnowledgePage(engine, scopeId, SLUG).version).toBe(1);
    expectNoNewTextVisible(engine, scopeId, SLUG);
    for (const intent of matchingIntents) {
      const current = engine.getWorkOrder(intent.id);
      expect(current?.status).toBe("open");
      expect(current?.result).toBeUndefined();
    }
  });
});
