/**
 * Wave 34 Slice B — entity timeline ergonomics under a real corpus.
 *
 * The live 95k-entity eval surfaced three ways the Wave 32 timeline misled a
 * reader even though every row was individually correct:
 *
 *  - **ingest-time drowning** — a bulk upload writes hundreds of rows whose
 *    `validAt` is just the ingest clock, so the earliest 500 events were all
 *    uploads and the genuinely dated history never fit on the page;
 *  - **cascade pollution** — a chunk that mentions several entities made every
 *    belief derived from it show up on *each* entity's timeline, including
 *    beliefs about unrelated subjects;
 *  - **no way to ask for the dated history only**.
 *
 * Pinned here: `hasExplicitValidAt` marks only stated event times,
 * `datedOnly` keeps exactly those, a truncated page is filled dated-first and
 * then re-sorted chronologically, and a derivation-only belief must actually
 * name the entity to belong to its timeline.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import { getEntityTimeline } from "../src/conflicts-timeline.ts";
import type { PrincipalKeypair } from "../src/types.ts";

const JANUARY = Date.UTC(2026, 0, 5, 9, 0, 0);
const LATE_JANUARY = Date.UTC(2026, 0, 20, 9, 0, 0);
const FEBRUARY = Date.UTC(2026, 1, 2, 9, 0, 0);
const INGEST = Date.UTC(2026, 6, 1, 12, 0, 0);

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  scopeId: string;
  setClock: (at: number) => void;
}

function setup(scopeName: string): Fixture {
  let clock = JANUARY;
  const engine = new CortexEngine({ now: () => clock });
  const signer = generateKeypair(`human:wave34-timeline-${scopeName}`, "human");
  engine.registerPrincipal(signer);
  const scope = engine.createScope({ name: scopeName, kind: "private" }, signer);
  return {
    engine,
    signer,
    scopeId: scope.id,
    setClock: (at: number) => {
      clock = at;
    },
  };
}

/**
 * One genuinely dated evidence row, one dated belief, a relation and `bulk`
 * undated ingest-time chunks — all linked to the same entity.
 */
async function seedDatedAndBulk(fixture: Fixture, bulk: number) {
  const { engine, scopeId, signer, setClock } = fixture;
  setClock(INGEST);
  const datedEvidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Acme Corporation employed 42 people in January 2026.",
      sourceUri: "https://hr.example.test/acme/january",
      validAt: JANUARY,
    },
    signer,
  );
  const datedBelief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme corporation#headcount",
      content: "Acme Corporation has 42 employees.",
      derivedFrom: [datedEvidence.id],
      validAt: JANUARY,
      entities: [{ name: "Acme Corporation", kind: "org" }],
      relations: [{ from: "Acme Corporation", predicate: "REPORTS_TO", to: "Finance" }],
    },
    signer,
  );

  const bulkEvidenceIds: string[] = [];
  for (let index = 0; index < bulk; index += 1) {
    const row = await engine.recordEvidence(
      {
        scopeId,
        content: `Bulk upload line ${index}: quarterly archive note without a stated date.`,
        sourceUri: `https://bulk.example.test/archive/${index}.txt`,
      },
      signer,
    );
    bulkEvidenceIds.push(row.id);
  }

  const enriched = engine.enrichmentStore.upsertEnrichedEntity({
    scopeId,
    name: "Acme Corporation",
    kind: "org",
    evidenceIds: [datedEvidence.id, ...bulkEvidenceIds],
    modelId: "wave34-timeline-test",
  });
  return { datedEvidence, datedBelief, bulkEvidenceIds, entityId: enriched.id };
}

describe("getEntityTimeline dated history", () => {
  test("marks only stated event times as hasExplicitValidAt", async () => {
    const fixture = setup("wave34 timeline flags");
    const { engine, scopeId } = fixture;
    const seed = await seedDatedAndBulk(fixture, 2);

    const timeline = getEntityTimeline(engine, scopeId, seed.entityId);
    const dated = timeline.events.find((event) => event.id === seed.datedEvidence.id);
    expect(dated?.hasExplicitValidAt).toBe(true);
    expect(dated?.validAt).toBe(JANUARY);
    expect(dated?.recordedAt).toBe(INGEST);
    expect(dated?.timestamp).toBe(JANUARY);

    const belief = timeline.events.find((event) => event.id === seed.datedBelief.id);
    expect(belief?.hasExplicitValidAt).toBe(true);

    for (const evidenceId of seed.bulkEvidenceIds) {
      const bulk = timeline.events.find((event) => event.id === evidenceId);
      expect(bulk?.hasExplicitValidAt).toBe(false);
      expect(bulk?.timestamp).toBe(INGEST);
    }

    const relation = timeline.events.find((event) => event.kind === "relation");
    expect(relation?.hasExplicitValidAt).toBe(false);
    expect(relation?.predicate).toBe("REPORTS_TO");

    expect(timeline.totalEvents).toBe(timeline.events.length);
    expect(timeline.truncated).toBe(false);
  });

  test("datedOnly keeps the dated history and drops ingest-time rows", async () => {
    const fixture = setup("wave34 timeline datedOnly");
    const { engine, scopeId } = fixture;
    const seed = await seedDatedAndBulk(fixture, 5);

    const datedOnly = getEntityTimeline(engine, scopeId, seed.entityId, { datedOnly: true });
    expect(datedOnly.events.length).toBe(2);
    expect(datedOnly.events.every((event) => event.hasExplicitValidAt === true)).toBe(true);
    expect(datedOnly.events.map((event) => event.id)).toEqual([
      seed.datedEvidence.id,
      seed.datedBelief.id,
    ]);
    // The found set is still honest about what the filter dropped.
    expect(datedOnly.totalEvents).toBe(8);
    expect(datedOnly.truncated).toBe(true);
  });

  test("a truncated page is filled dated-first, then sorted chronologically", async () => {
    const fixture = setup("wave34 timeline truncation");
    const { engine, scopeId } = fixture;
    const seed = await seedDatedAndBulk(fixture, 20);

    const page = getEntityTimeline(engine, scopeId, seed.entityId, { limit: 4 });
    expect(page.events).toHaveLength(4);
    // Both real dated events survive; only two slots fall back to ingest rows.
    expect(page.events.filter((event) => event.hasExplicitValidAt === true)).toHaveLength(2);
    expect(page.events.map((event) => event.id)).toContain(seed.datedEvidence.id);
    expect(page.events.map((event) => event.id)).toContain(seed.datedBelief.id);
    const timestamps = page.events.map((event) => event.timestamp);
    expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
    expect(page.totalEvents).toBe(23);
    expect(page.truncated).toBe(true);

    // The dated rows are the two EARLIEST events, so a naive head-slice would
    // have returned them anyway here — prove the priority with a page smaller
    // than the un-dated head by dropping to the two dated slots only.
    const tightPage = getEntityTimeline(engine, scopeId, seed.entityId, { limit: 2 });
    expect(tightPage.events).toHaveLength(2);
    expect(tightPage.events.every((event) => event.hasExplicitValidAt === true)).toBe(true);
  });

  test("dated events LATER than the bulk rows still make a truncated page", async () => {
    const fixture = setup("wave34 timeline discriminating");
    const { engine, scopeId, signer, setClock } = fixture;
    // The bulk upload happens FIRST (earliest timestamps), the genuinely dated
    // rows are recorded later and are valid later still — exactly the shape
    // where `events.slice(0, limit)` returns ingest noise and drops real history.
    setClock(JANUARY);
    const bulkIds: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const row = await engine.recordEvidence(
        {
          scopeId,
          content: `Archive row ${index} with no stated date.`,
          sourceUri: `https://bulk.example.test/archive/${index}.txt`,
        },
        signer,
      );
      bulkIds.push(row.id);
    }
    setClock(FEBRUARY);
    const dated = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation employed 42 people from 20 January 2026.",
        sourceUri: "https://hr.example.test/acme/dated",
        // February clock, 20 January event time: a real retro-active statement,
        // later than every bulk row but earlier than its own ledger stamp.
        validAt: LATE_JANUARY,
      },
      signer,
    );
    const entity = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [...bulkIds, dated.id],
      modelId: "wave34-timeline-test",
    });

    const all = getEntityTimeline(engine, scopeId, entity.id);
    expect(all.events).toHaveLength(9);
    // The earliest eight events are all bulk uploads; the dated row is last.
    const naiveHead = all.events.slice(0, 3).map((event) => event.id);
    expect(naiveHead.every((id) => bulkIds.includes(id))).toBe(true);
    expect(naiveHead).not.toContain(dated.id);
    expect(all.events.at(-1)?.id).toBe(dated.id);

    const page = getEntityTimeline(engine, scopeId, entity.id, { limit: 3 });
    expect(page.events).toHaveLength(3);
    expect(page.events.map((event) => event.id)).toContain(dated.id);
    expect(page.events.filter((event) => event.hasExplicitValidAt === true)).toHaveLength(1);
    expect(page.totalEvents).toBe(9);
    expect(page.truncated).toBe(true);
  });

  test("a bulk importer stamping validAt near recordedAt stays ingest-time", async () => {
    const fixture = setup("wave34 timeline skew");
    const { engine, scopeId, signer, setClock } = fixture;
    setClock(INGEST);
    const stamped = await engine.recordEvidence(
      {
        scopeId,
        content: "Bulk row whose importer stamps validAt a few milliseconds late.",
        sourceUri: "https://bulk.example.test/stamped.txt",
        validAt: INGEST + 25,
      },
      signer,
    );
    const entity = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Bulk Stamped Entity",
      kind: "topic",
      evidenceIds: [stamped.id],
      modelId: "wave34-timeline-test",
    });

    const timeline = getEntityTimeline(engine, scopeId, entity.id);
    const event = timeline.events.find((candidate) => candidate.id === stamped.id);
    expect(event?.validAt).toBe(INGEST + 25);
    expect(event?.recordedAt).toBe(INGEST);
    // 25 ms of skew is the importer saying "now", not a date the author chose.
    expect(event?.hasExplicitValidAt).toBe(false);

    const datedOnly = getEntityTimeline(engine, scopeId, entity.id, { datedOnly: true });
    expect(datedOnly.events).toEqual([]);
  });
});

describe("getEntityTimeline cascade pollution", () => {
  test("a belief derived from a shared chunk only joins the timeline it names", async () => {
    const fixture = setup("wave34 timeline pollution");
    const { engine, scopeId, signer } = fixture;

    const shared = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Acme Corporation and Globex Industries announced a joint venture in March 2026.",
        sourceUri: "https://news.example.test/acme-globex",
      },
      signer,
    );
    // Linked to Acme only; the Globex belief is created through `entities` and
    // is therefore linked to Globex, never to Acme.
    const acme = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [shared.id],
      modelId: "wave34-timeline-test",
    });
    const globex = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Globex Industries",
      kind: "org",
      evidenceIds: [shared.id],
      modelId: "wave34-timeline-test",
    });

    const globexBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "globex industries#headquarters",
        content: "Globex Industries is headquartered in Springfield.",
        derivedFrom: [shared.id],
        entities: [{ name: "Globex Industries", kind: "org" }],
      },
      signer,
    );
    // Derivation-only for Acme, and it *does* name Acme: this one belongs.
    const acmeBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "joint venture#partners",
        content: "Acme Corporation partners with Globex Industries on the joint venture.",
        derivedFrom: [shared.id],
      },
      signer,
    );
    // Derived from the same chunk, about Acme alone: it names Acme and never
    // Globex, so it belongs to Acme's timeline and not to Globex's.
    const acmeOnlyBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme corporation#berlin",
        content: "Acme Corporation opened a Berlin office in 2026.",
        derivedFrom: [shared.id],
      },
      signer,
    );

    const acmeTimeline = getEntityTimeline(engine, scopeId, acme.id);
    const acmeIds = acmeTimeline.events.map((event) => event.id);
    expect(acmeIds).toContain(shared.id);
    expect(acmeIds).toContain(acmeBelief.id);
    expect(acmeIds).toContain(acmeOnlyBelief.id);
    expect(acmeIds).not.toContain(globexBelief.id);

    const globexTimeline = getEntityTimeline(engine, scopeId, globex.id);
    const globexIds = globexTimeline.events.map((event) => event.id);
    expect(globexIds).toContain(globexBelief.id);
    // It names both parties, so both timelines legitimately carry it...
    expect(globexIds).toContain(acmeBelief.id);
    // ...but a belief about Acme alone never leaks onto Globex.
    expect(globexIds).not.toContain(acmeOnlyBelief.id);
  });

  test("word boundaries keep a shared prefix from matching", async () => {
    const fixture = setup("wave34 timeline boundaries");
    const { engine, scopeId, signer } = fixture;

    const shared = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation acquired AcmeCorp Logistics for an undisclosed sum.",
        sourceUri: "https://news.example.test/acme-acmecorp",
      },
      signer,
    );
    const acme = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [shared.id],
      modelId: "wave34-timeline-test",
    });
    const other = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acmecorp#ownership",
        content: "AcmeCorp Logistics is owned by its founders.",
        derivedFrom: [shared.id],
      },
      signer,
    );

    const timeline = getEntityTimeline(engine, scopeId, acme.id);
    expect(timeline.events.map((event) => event.id)).not.toContain(other.id);
  });

  test("an alias-only belief stays on its canonical entity's timeline", async () => {
    const fixture = setup("wave34 timeline alias");
    const { engine, scopeId, signer } = fixture;

    const shared = await engine.recordEvidence(
      {
        scopeId,
        content:
          "International Business Machines and IBMX Logistics both reported quarterly revenue.",
        sourceUri: "https://news.example.test/ibm-revenue",
      },
      signer,
    );
    const ibm = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "International Business Machines",
      kind: "org",
      aliases: ["IBM"],
      evidenceIds: [shared.id],
      modelId: "wave34-timeline-test",
    });
    // Only the alias appears in this belief: it still belongs to the entity.
    const aliasBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "ibm#revenue",
        content: "IBM reported $60B revenue.",
        derivedFrom: [shared.id],
      },
      signer,
    );
    // A different name that merely shares the prefix must never leak in.
    const nearMiss = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "ibmx#revenue",
        content: "IBMX reported a different revenue.",
        derivedFrom: [shared.id],
      },
      signer,
    );

    const byId = getEntityTimeline(engine, scopeId, ibm.id);
    expect(byId.events.map((event) => event.id)).toContain(aliasBelief.id);
    expect(byId.events.map((event) => event.id)).not.toContain(nearMiss.id);
    expect(byId.entity.aliases).toContain("IBM");

    // The alias resolves to the same entity and the same belief.
    const byAlias = getEntityTimeline(engine, scopeId, "IBM");
    expect(byAlias.entity.id).toBe(ibm.id);
    expect(byAlias.events.map((event) => event.id)).toContain(aliasBelief.id);
  });
});
