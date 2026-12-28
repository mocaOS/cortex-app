import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPageDelta,
  CortexEngine,
  createKnowledgePage,
  generateKeypair,
  inspectPageFreshness,
  loadKnowledgePage,
  type KnowledgePage,
  type Statement,
  type SqlValue,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const UNRELATED_COUNT = 120;
const MAX_LOAD_BELIEF_ROWS = 24;
const MAX_LOAD_BELIEF_BYTES = 65_536;

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface BeliefReadMeasurement {
  rows: number;
  bytes: number;
}

function rowBytes(row: unknown): number {
  const serialized =
    JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? value.toString() : value)) ?? "";
  return Buffer.byteLength(serialized, "utf8");
}

function expectBoundedLoad(label: string, read: BeliefReadMeasurement): void {
  expect({
    label,
    rowsObserved: read.rows > 0,
    rowsBounded: read.rows <= MAX_LOAD_BELIEF_ROWS,
  }).toEqual({
    label,
    rowsObserved: true,
    rowsBounded: true,
  });
  expect({ label, bytesBounded: read.bytes <= MAX_LOAD_BELIEF_BYTES }).toEqual({
    label,
    bytesBounded: true,
  });
}

function sectionOf(page: KnowledgePage, sectionKey: string) {
  const section = page.sections.find((entry) => entry.sectionKey === sectionKey);
  if (!section) throw new Error(`section '${sectionKey}' is missing from page '${page.slug}'`);
  return section;
}

describe("live101 sparse positive", () => {
  test("one edit refreshes only matching sections with bounded page reads and legacy page intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-sparse-positive-"));
    dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
    engines.push(engine);
    const human = generateKeypair("human:live101-sparse", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "live101 sparse positive", kind: "private" }, human);
    const scopeId = scope.id;

    const billingEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Billing settles nightly at 02:00 UTC in the primary ledger.",
        sourceUri: "https://docs.example.com/service-handbook/billing",
      },
      human,
    );
    const supportEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Support answers tier-one questions within one business day.",
        sourceUri: "https://docs.example.com/service-handbook/support",
      },
      human,
    );
    const escalationEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Escalation goes to the duty manager after one business day.",
        sourceUri: "https://docs.example.com/service-handbook/escalation",
      },
      human,
    );
    const mainCreated = await createKnowledgePage(engine, human, {
      scopeId,
      slug: "service-handbook",
      title: "Service Handbook",
      sections: [
        {
          sectionKey: "billing",
          heading: "Billing",
          body: "Billing settles nightly at 02:00 UTC in the primary ledger.",
          derivedFromIds: [billingEvidence.id],
          quotes: [{ evidenceId: billingEvidence.id, quote: "02:00 UTC" }],
          order: 0,
        },
        {
          sectionKey: "support",
          heading: "Support",
          body: "Support answers tier-one questions within one business day.",
          derivedFromIds: [supportEvidence.id],
          quotes: [{ evidenceId: supportEvidence.id, quote: "one business day" }],
          order: 1,
        },
        {
          sectionKey: "escalation",
          heading: "Escalation",
          body: "Escalation goes to the duty manager after one business day.",
          derivedFromIds: [escalationEvidence.id],
          quotes: [{ evidenceId: escalationEvidence.id, quote: "duty manager" }],
          order: 2,
        },
      ],
    });
    expect(mainCreated.version).toBe(1);
    expect(mainCreated.sections.map((section) => section.sectionKey)).toEqual([
      "billing",
      "support",
      "escalation",
    ]);
    const billingBefore = sectionOf(mainCreated, "billing");
    const supportBefore = sectionOf(mainCreated, "support");
    const escalationBefore = sectionOf(mainCreated, "escalation");

    const siblingEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Sibling page lists the depot contacts.",
        sourceUri: "https://docs.example.com/neighbor-handbook/contacts",
      },
      human,
    );
    const siblingCreated = await createKnowledgePage(engine, human, {
      scopeId,
      slug: "neighbor-handbook",
      title: "Neighbor Handbook",
      sections: [
        {
          sectionKey: "contacts",
          heading: "Contacts",
          body: "Sibling page lists the depot contacts.",
          derivedFromIds: [siblingEvidence.id],
          quotes: [{ evidenceId: siblingEvidence.id, quote: "depot contacts" }],
          order: 0,
        },
      ],
    });
    expect(siblingCreated.version).toBe(1);

    // Legacy metadata-mapped page shape: the belief claim keys are not
    // `page:<slug>...`; only metadata.pageSlug maps these rows to the page.
    const legacyEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Legacy notes are retained for the archive.",
        sourceUri: "https://docs.example.com/legacy-notes/overview",
      },
      human,
    );
    const legacySectionBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "legacy-notes:overview",
        content: "Legacy notes are retained for the archive.",
        derivedFrom: [legacyEvidence.id],
        metadata: {
          pageSlug: "legacy-notes",
          pageTitle: "Legacy Notes",
          sectionKey: "overview",
          heading: "Overview",
          pageOrder: 0,
          derivedFromIds: [legacyEvidence.id],
          pageQuotes: [{ evidenceId: legacyEvidence.id, quote: "retained for the archive" }],
        },
      },
      human,
    );
    const legacyManifestBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "legacy-notes:manifest",
        content: "page legacy-notes — v2: Legacy Notes",
        derivedFrom: [legacyEvidence.id],
        metadata: {
          pageSlug: "legacy-notes",
          pageTitle: "Legacy Notes",
          pageVersion: 2,
          pageMeta: true,
        },
      },
      human,
    );
    expect(legacyManifestBelief.id.length).toBeGreaterThan(0);

    const unrelatedEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Unrelated archive record.",
        sourceUri: "https://docs.example.com/unrelated/archive",
      },
      human,
    );
    const unrelatedIds: string[] = [];
    const unrelatedBodies: string[] = [];
    const padding = "x".repeat(2000);
    for (let index = 0; index < UNRELATED_COUNT; index += 1) {
      const content = `Unrelated note ${index}: ${padding}`;
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: `unrelated.note.${index}`,
          content,
          derivedFrom: [unrelatedEvidence.id],
        },
        human,
      );
      unrelatedIds.push(belief.id);
      unrelatedBodies.push(content);
    }

    // Instrument SQLite statements through the real gateway handle so every
    // belief row hydrated by a measured load counts toward rows and bytes.
    const database = engine.writeGateway.db as unknown as {
      prepare(sql: string): Statement;
    };
    const originalPrepare = engine.writeGateway.db.prepare.bind(engine.writeGateway.db);
    const reads: BeliefReadMeasurement = { rows: 0, bytes: 0 };
    database.prepare = (sql: string): Statement => {
      const statement = originalPrepare(sql);
      const readsBeliefs = /\bFROM\s+["`]?beliefs["`]?\b/i.test(sql);
      const record = (row: unknown): void => {
        if (!readsBeliefs) return;
        reads.rows += 1;
        reads.bytes += rowBytes(row);
      };
      return {
        run: (...params: SqlValue[]) => statement.run(...params),
        get: <T = Record<string, unknown>>(...params: SqlValue[]) => {
          const row = statement.get<T>(...params);
          if (row !== undefined) record(row);
          return row;
        },
        all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
          const rows = statement.all<T>(...params);
          for (const row of rows) record(row);
          return rows;
        },
        finalize: () => statement.finalize(),
      };
    };
    const measuredLoad = (
      slug: string,
    ): { page: KnowledgePage; rows: number; bytes: number } => {
      reads.rows = 0;
      reads.bytes = 0;
      const page = loadKnowledgePage(engine, scopeId, slug);
      return { page, rows: reads.rows, bytes: reads.bytes };
    };

    const mainBaseline = measuredLoad("service-handbook");
    expectBoundedLoad("main baseline", mainBaseline);
    expect(mainBaseline.page.pageId).toBe(mainCreated.pageId);
    expect(mainBaseline.page).toMatchObject({
      scopeId,
      slug: "service-handbook",
      title: "Service Handbook",
      version: 1,
    });
    expect(mainBaseline.page.sections.map((section) => section.sectionKey)).toEqual([
      "billing",
      "support",
      "escalation",
    ]);
    expect(sectionOf(mainBaseline.page, "billing")).toEqual(billingBefore);
    expect(sectionOf(mainBaseline.page, "support")).toEqual(supportBefore);
    expect(sectionOf(mainBaseline.page, "escalation")).toEqual(escalationBefore);

    const siblingBaseline = measuredLoad("neighbor-handbook");
    expectBoundedLoad("sibling baseline", siblingBaseline);
    expect(siblingBaseline.page).toEqual(siblingCreated);

    const legacyBaseline = measuredLoad("legacy-notes");
    expectBoundedLoad("legacy baseline", legacyBaseline);
    expect(legacyBaseline.page.pageId).toStartWith("pg_");
    expect(legacyBaseline.page).toMatchObject({
      scopeId,
      slug: "legacy-notes",
      title: "Legacy Notes",
      version: 2,
      updatedAt: T0,
    });
    expect(legacyBaseline.page.sections).toEqual([
      {
        sectionKey: "overview",
        heading: "Overview",
        body: "Legacy notes are retained for the archive.",
        derivedFromIds: [legacyEvidence.id],
        quotes: [{ evidenceId: legacyEvidence.id, quote: "retained for the archive" }],
        beliefId: legacySectionBelief.id,
        order: 0,
        proofCount: { distinctEvidenceRoots: 1, distinctPrincipals: 1, distinctSources: 1 },
      },
    ]);

    // One edit changes only the billing section. The sibling sections, the
    // sibling page and the legacy metadata-mapped page must stay byte-stable.
    const updatedBillingEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Billing settles nightly at 03:00 UTC after the ledger migration.",
        sourceUri: "https://docs.example.com/service-handbook/billing-v2",
      },
      human,
    );
    const updatedBillingBody = "Billing settles nightly at 03:00 UTC after the ledger migration.";
    const edited = await applyPageDelta(engine, human, scopeId, "service-handbook", [
      {
        op: "upsert_section",
        sectionKey: "billing",
        heading: "Billing",
        body: updatedBillingBody,
        derivedFromIds: [updatedBillingEvidence.id],
        quotes: [
          {
            evidenceId: updatedBillingEvidence.id,
            quote: "03:00 UTC after the ledger migration",
          },
        ],
      },
    ]);

    expect(edited.pageId).toBe(mainCreated.pageId);
    expect(edited.title).toBe("Service Handbook");
    expect(edited.version).toBe(2);
    expect(edited.sections.map((section) => section.sectionKey)).toEqual([
      "billing",
      "support",
      "escalation",
    ]);
    const billingAfter = sectionOf(edited, "billing");
    expect(billingAfter.beliefId).not.toBe(billingBefore.beliefId);
    expect(billingAfter).toMatchObject({
      sectionKey: "billing",
      heading: "Billing",
      body: updatedBillingBody,
      derivedFromIds: [updatedBillingEvidence.id],
      quotes: [
        { evidenceId: updatedBillingEvidence.id, quote: "03:00 UTC after the ledger migration" },
      ],
      order: 0,
      proofCount: { distinctEvidenceRoots: 1, distinctPrincipals: 1, distinctSources: 1 },
    });
    expect(sectionOf(edited, "support")).toEqual(supportBefore);
    expect(sectionOf(edited, "escalation")).toEqual(escalationBefore);
    expect(engine.getBelief(billingBefore.beliefId)?.standing).toBe("superseded");

    const mainAfter = measuredLoad("service-handbook");
    expectBoundedLoad("main after edit", mainAfter);
    expect(mainAfter.page).toEqual(edited);

    const siblingAfter = measuredLoad("neighbor-handbook");
    expectBoundedLoad("sibling after edit", siblingAfter);
    expect(siblingAfter.page).toEqual(siblingBaseline.page);

    const legacyAfter = measuredLoad("legacy-notes");
    expectBoundedLoad("legacy after edit", legacyAfter);
    expect(legacyAfter.page).toEqual(legacyBaseline.page);

    const freshness = inspectPageFreshness(engine, scopeId, "service-handbook");
    expect(freshness.fresh).toBe(true);
    expect(freshness.staleSections).toEqual([]);
    expect([...freshness.freshSections].sort()).toEqual(["billing", "escalation", "support"]);

    const unrelatedAfter = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => unrelatedIds.includes(belief.id))
      .map((belief) => [belief.id, belief.content]);
    expect(unrelatedAfter).toEqual(unrelatedIds.map((id, index) => [id, unrelatedBodies[index]!]));

    // A new unrelated row must neither change the page nor make its reload
    // fall back to a full-scope scan (and no stale cache may hide the edit).
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "unrelated.note.after-edit",
        content: `Unrelated note after edit: ${padding}`,
        derivedFrom: [unrelatedEvidence.id],
      },
      human,
    );
    const mainStable = measuredLoad("service-handbook");
    expectBoundedLoad("main after unrelated growth", mainStable);
    expect(mainStable.page).toEqual(edited);
  });
});
