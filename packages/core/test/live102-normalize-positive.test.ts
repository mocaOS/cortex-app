/**
 * p102-17 positive consumer test — Core recall restriction normalization.
 *
 * Each of the seven restrictions in `RECALL_RESTRICTION_FIELDS` is normalized
 * once through the public `normalizeRecallRestrictions` export and then
 * exercised against a real SQLite-backed `CortexEngine` store. Every expected
 * result is stated independently from the fixture: the rows that satisfy the
 * restriction alone, or all seven together, are hardcoded by id / page slug.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  RECALL_RESTRICTION_FIELDS,
  generateKeypair,
  normalizeRecallRestrictions,
  recallRestrictionReceipt,
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed by the test */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(now = T0, scopeId = "scope:live102-positive") {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live102-positive-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
  engines.push(engine);
  const human = generateKeypair("human:live102-positive", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: "live102 positive", kind: "private" }, human);
  return { engine, human, scopeId };
}

const sortedIds = (items: readonly { id: string }[]): string[] =>
  items.map((item) => item.id).sort();

describe("live102 core restriction normalization positive", () => {
  test("keeps the seven-field manifest and canonicalizes camel, snake, declared aliases and ISO timestamps", () => {
    expect([...RECALL_RESTRICTION_FIELDS]).toEqual([
      "asOfRecorded",
      "pageSlug",
      "referenceTime",
      "timeZone",
      "eventInterval",
      "labels",
      "sourceContextTokens",
    ]);
    expect(normalizeRecallRestrictions({})).toEqual({});

    const start = T0;
    const end = T0 + HOUR;
    const isoStart = new Date(start).toISOString();
    const isoEnd = new Date(end).toISOString();
    const expected = {
      labels: { all: { route: "cold" } },
      referenceTime: start,
      timeZone: "Europe/Berlin",
      eventInterval: { start, end },
      pageSlug: "dispatch-routes",
      sourceContextTokens: 64,
      asOfRecorded: end,
    };

    const snake = normalizeRecallRestrictions({
      labels: { all: [{ key: "route", value: "cold" }] },
      reference_time: isoStart,
      time_zone: "Europe/Berlin",
      event_interval: { start_at: isoStart, end_at: isoEnd },
      page_slug: "dispatch-routes",
      source_context_tokens: 64,
      as_of_recorded: isoEnd,
    });
    expect(snake).toEqual(expected);

    // CamelCase, finite epoch-ms, declared startAt/endAt aliases and agreeing
    // duplicate spellings all canonicalize to the same request object.
    const camel = normalizeRecallRestrictions({
      labels: { all: { route: "cold" } },
      referenceTime: start,
      reference_time: isoStart,
      timeZone: "Europe/Berlin",
      time_zone: "Europe/Berlin",
      eventInterval: { start, end },
      event_interval: { startAt: isoStart, endAt: isoEnd },
      pageSlug: "dispatch-routes",
      page_slug: "dispatch-routes",
      sourceContextTokens: 64,
      source_context_tokens: 64,
      asOfRecorded: end,
      as_of_recorded: isoEnd,
    });
    expect(camel).toEqual(expected);

    expect(requestedRecallRestrictionFields(camel)).toEqual([...RECALL_RESTRICTION_FIELDS]);
    const receipt = recallRestrictionReceipt(RECALL_RESTRICTION_FIELDS);
    expect(recallRestrictionReceiptMatches(RECALL_RESTRICTION_FIELDS, { recallRestrictions: receipt })).toBe(true);
  });

  test("labels restriction matches only rows carrying the declared metadata labels", async () => {
    const { engine, human, scopeId } = await setup();
    const query = "atlas dispatch route parcel policy";
    const seed = (evidenceId: string, token: string, metadata?: Record<string, unknown>) =>
      engine.recordEvidence(
        {
          scopeId,
          evidenceId,
          content: `${query} ${token}`,
          ...(metadata !== undefined ? { metadata } : {}),
        },
        human,
      );
    await seed("ev-label-cold", "cold", { labels: { route: "cold", env: "prod" } });
    await seed("ev-label-staging", "staging", { labels: { route: "cold", env: "staging" } });
    await seed("ev-label-warm", "warm", { labels: { route: "warm", env: "prod" } });
    await seed("ev-label-plain", "plain");

    // A matching row in another scope is never widened into the restricted read.
    const other = engine.createScope({ id: "scope:other", name: "other", kind: "private" }, human);
    await engine.recordEvidence(
      {
        scopeId: other.id,
        evidenceId: "ev-label-foreign",
        content: `${query} foreign`,
        metadata: { labels: { route: "cold", env: "prod" } },
      },
      human,
    );

    const recall = async (raw: Record<string, unknown>) => {
      const restrictions = normalizeRecallRestrictions(raw);
      const response = await engine.recall({
        scopeId,
        query,
        k: 10,
        evidenceOnly: true,
        ...restrictions,
      });
      return sortedIds(response.items);
    };

    await expect(recall({ labels: { all: { route: "cold" } } })).resolves.toEqual([
      "ev-label-cold",
      "ev-label-staging",
    ]);
    await expect(recall({ labels: { any: [{ key: "env", value: "prod" }] } })).resolves.toEqual([
      "ev-label-cold",
      "ev-label-warm",
    ]);
    await expect(
      recall({
        labels: { all: [{ key: "route", value: "cold" }], none: { env: "staging" } },
      }),
    ).resolves.toEqual(["ev-label-cold"]);

    const baseline = await engine.recall({ scopeId, query, k: 10, evidenceOnly: true });
    expect(sortedIds(baseline.items)).toEqual([
      "ev-label-cold",
      "ev-label-plain",
      "ev-label-staging",
      "ev-label-warm",
    ]);
  });

  test("asOfRecorded restriction selects only rows recorded at or before the cutoff", async () => {
    const { engine, human, scopeId } = await setup(T0 + 6 * HOUR);
    const query = "cobalt dispatch route parcel memo";
    await engine.recordEvidence(
      { scopeId, evidenceId: "ev-rec-early", content: `${query} early`, recordedAt: T0 },
      human,
    );
    await engine.recordEvidence(
      { scopeId, evidenceId: "ev-rec-mid", content: `${query} mid`, recordedAt: T0 + HOUR },
      human,
    );
    await engine.recordEvidence(
      { scopeId, evidenceId: "ev-rec-late", content: `${query} late`, recordedAt: T0 + 4 * HOUR },
      human,
    );

    const cutoff = T0 + 2 * HOUR;
    const restrictions = normalizeRecallRestrictions({
      as_of_recorded: new Date(cutoff).toISOString(),
    });
    expect(restrictions).toEqual({ asOfRecorded: cutoff });

    const out = await engine.recall({ scopeId, query, k: 10, evidenceOnly: true, ...restrictions });
    expect(sortedIds(out.items)).toEqual(["ev-rec-early", "ev-rec-mid"]);

    const all = await engine.recall({ scopeId, query, k: 10, evidenceOnly: true });
    expect(sortedIds(all.items)).toEqual(["ev-rec-early", "ev-rec-late", "ev-rec-mid"]);
  });

  test("eventInterval restriction selects only occurrences in the half-open valid-time window", async () => {
    const { engine, human, scopeId } = await setup(T0 + DAY);
    const query = "amber dispatch route parcel occurrence";
    const seed = (evidenceId: string, suffix: string, validAt?: number) =>
      engine.recordEvidence(
        {
          scopeId,
          evidenceId,
          content: `${query} ${suffix}`,
          ...(validAt !== undefined ? { validAt } : {}),
        },
        human,
      );
    await seed("ev-occ-start", "start", T0);
    await seed("ev-occ-inside", "inside", T0 + 30 * 60_000);
    await seed("ev-occ-end", "end", T0 + HOUR);
    await seed("ev-occ-before", "before", T0 - 1);
    await seed("ev-occ-undated", "undated");

    const restrictions = normalizeRecallRestrictions({
      event_interval: {
        start_at: new Date(T0).toISOString(),
        end_at: new Date(T0 + HOUR).toISOString(),
      },
    });
    expect(restrictions).toEqual({ eventInterval: { start: T0, end: T0 + HOUR } });

    const out = await engine.recall({ scopeId, query, k: 10, evidenceOnly: true, ...restrictions });
    expect(sortedIds(out.items)).toEqual(["ev-occ-inside", "ev-occ-start"]);
    expect(out.timeInterpretation?.eventInterval).toEqual({ start: T0, end: T0 + HOUR });
  });

  test("referenceTime restriction anchors relative today selection to the declared day", async () => {
    const { engine, human, scopeId } = await setup(Date.UTC(2026, 0, 15, 12));
    const query = "User assistant dispatch route today";
    const dayA = Date.UTC(2026, 11, 28, 12);
    const dayB = Date.UTC(2026, 11, 31, 12);
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-ref-a",
        content: "User: dispatch route plan alpha\nAssistant: dispatch route plan alpha",
        validAt: dayA,
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-ref-b",
        content: "User: dispatch route plan bravo\nAssistant: dispatch route plan bravo",
        validAt: dayB,
      },
      human,
    );

    const instantA = Date.UTC(2026, 11, 28, 2);
    const toA = normalizeRecallRestrictions({
      reference_time: new Date(instantA).toISOString(),
    });
    expect(toA).toEqual({ referenceTime: instantA });
    const a = await engine.recall({ scopeId, query, k: 1, evidenceOnly: true, ...toA });
    expect(a.items.map((item) => item.id)).toEqual(["ev-ref-a"]);
    expect(a.timeInterpretation).toMatchObject({
      referenceTime: instantA,
      timeZone: "UTC",
      anchorSource: "referenceTime",
      relativeWindow: {
        start: Date.UTC(2026, 11, 28),
        end: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
      },
    });

    const instantB = Date.UTC(2026, 11, 31, 2);
    const toB = normalizeRecallRestrictions({ referenceTime: instantB });
    expect(toB).toEqual({ referenceTime: instantB });
    const b = await engine.recall({ scopeId, query, k: 1, evidenceOnly: true, ...toB });
    expect(b.items.map((item) => item.id)).toEqual(["ev-ref-b"]);
    expect(b.timeInterpretation?.relativeWindow).toEqual({
      start: Date.UTC(2026, 11, 31),
      end: Date.UTC(2026, 11, 31, 23, 59, 59, 999),
    });
  });

  test("timeZone restriction resolves today's window in the named zone and selects that day's row", async () => {
    const { engine, human, scopeId } = await setup(Date.UTC(2026, 0, 15, 12));
    const query = "User assistant dispatch route today";
    const dec27 = Date.UTC(2026, 11, 27, 12);
    const dec28 = Date.UTC(2026, 11, 28, 12);
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-tz-dec27",
        content: "User: dispatch route plan gamma\nAssistant: dispatch route plan gamma",
        validAt: dec27,
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-tz-dec28",
        content: "User: dispatch route plan delta\nAssistant: dispatch route plan delta",
        validAt: dec28,
      },
      human,
    );

    const instant = Date.UTC(2026, 11, 28, 2);
    const utc = normalizeRecallRestrictions({ reference_time: instant, time_zone: "UTC" });
    expect(utc).toEqual({ referenceTime: instant, timeZone: "UTC" });
    const utcOut = await engine.recall({ scopeId, query, k: 1, evidenceOnly: true, ...utc });
    expect(utcOut.items.map((item) => item.id)).toEqual(["ev-tz-dec28"]);
    expect(utcOut.timeInterpretation).toMatchObject({
      referenceTime: instant,
      timeZone: "UTC",
      anchorSource: "referenceTime",
      relativeWindow: {
        start: Date.UTC(2026, 11, 28),
        end: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
      },
    });

    const ny = normalizeRecallRestrictions({
      reference_time: instant,
      time_zone: "America/New_York",
    });
    expect(ny).toEqual({ referenceTime: instant, timeZone: "America/New_York" });
    const nyOut = await engine.recall({ scopeId, query, k: 1, evidenceOnly: true, ...ny });
    expect(nyOut.items.map((item) => item.id)).toEqual(["ev-tz-dec27"]);
    expect(nyOut.timeInterpretation).toMatchObject({
      referenceTime: instant,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      relativeWindow: {
        start: Date.UTC(2026, 11, 27, 5, 0, 0, 0),
        end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
      },
    });
  });

  test("pageSlug restriction selects only the matching living page side blocks", async () => {
    const { engine, human, scopeId } = await setup();
    const seedPage = async (prefix: string, slug: string, topic: string, content: string) => {
      const evidence = await engine.recordEvidence(
        { scopeId, evidenceId: `ev-${prefix}`, content },
        human,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          beliefId: `belief-${prefix}`,
          kind: "fact",
          claimKey: `${topic}.rule`,
          content,
          derivedFrom: [evidence.id],
          quotes: [content],
          standing: "accepted",
          metadata: { livingTopic: topic, heading: topic },
        },
        human,
      );
      engine.refreshLivingPage({
        scopeId,
        slug,
        title: slug,
        sourceRevision: `r-${prefix}`,
        now: T0,
        observations: [
          {
            id: belief.id,
            topic,
            heading: topic,
            content,
            kind: belief.kind,
            claimKey: belief.claimKey,
            derivedFromIds: [evidence.id],
            quotes: [{ evidenceId: evidence.id, quote: content }],
            standing: belief.standing,
            verified: true,
            active: true,
            recordedAt: belief.recordedAt,
            seq: belief.seq,
          },
        ],
      });
    };
    const smallContent = "Routes parcels small blue depot note.";
    const largeContent = `Routes parcels large green depot note. ${"Padding route parcel detail. ".repeat(120)}`;
    await seedPage("side-small", "a-small", "dispatch", smallContent);
    await seedPage("side-large", "b-large", "cold", largeContent);

    const query = "routes parcels";
    const baseline = await engine.recall({ scopeId, query, k: 2, maxTokens: 4000 });
    expect(baseline.status).toBe("ok");
    expect((baseline.livingBlocks?.activeBlocks ?? []).map((block) => block.slug).sort()).toEqual([
      "a-small",
      "b-large",
    ]);

    const restrictions = normalizeRecallRestrictions({ page_slug: "b-large" });
    expect(restrictions).toEqual({ pageSlug: "b-large" });
    const out = await engine.recall({ scopeId, query, k: 2, maxTokens: 4000, ...restrictions });
    expect(out.status).toBe("ok");
    const blocks = out.livingBlocks?.activeBlocks ?? [];
    expect(blocks.map((block) => block.slug)).toEqual(["b-large"]);
    expect(blocks[0]?.text).toContain("large green depot");
    expect(JSON.stringify(out.livingBlocks)).not.toContain("small blue depot");
  });

  test("sourceContextTokens restriction keeps only side blocks that fit the declared sublimit", async () => {
    const { engine, human, scopeId } = await setup();
    const seedPage = async (prefix: string, slug: string, topic: string, content: string) => {
      const evidence = await engine.recordEvidence(
        { scopeId, evidenceId: `ev-${prefix}`, content },
        human,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          beliefId: `belief-${prefix}`,
          kind: "fact",
          claimKey: `${topic}.rule`,
          content,
          derivedFrom: [evidence.id],
          quotes: [content],
          standing: "accepted",
          metadata: { livingTopic: topic, heading: topic },
        },
        human,
      );
      engine.refreshLivingPage({
        scopeId,
        slug,
        title: slug,
        sourceRevision: `r-${prefix}`,
        now: T0,
        observations: [
          {
            id: belief.id,
            topic,
            heading: topic,
            content,
            kind: belief.kind,
            claimKey: belief.claimKey,
            derivedFromIds: [evidence.id],
            quotes: [{ evidenceId: evidence.id, quote: content }],
            standing: belief.standing,
            verified: true,
            active: true,
            recordedAt: belief.recordedAt,
            seq: belief.seq,
          },
        ],
      });
    };
    const smallContent = "Routes parcels small blue depot note.";
    const largeContent = `Routes parcels large green depot note. ${"Padding route parcel detail. ".repeat(120)}`;
    await seedPage("budget-small", "a-small", "dispatch", smallContent);
    await seedPage("budget-large", "b-large", "cold", largeContent);

    const query = "routes parcels";
    const baseline = await engine.recall({ scopeId, query, k: 2, maxTokens: 4000 });
    expect(baseline.status).toBe("ok");
    expect((baseline.livingBlocks?.activeBlocks ?? []).map((block) => block.slug).sort()).toEqual([
      "a-small",
      "b-large",
    ]);

    const restrictions = normalizeRecallRestrictions({ source_context_tokens: 500 });
    expect(restrictions).toEqual({ sourceContextTokens: 500 });
    const out = await engine.recall({ scopeId, query, k: 2, maxTokens: 4000, ...restrictions });
    expect(out.status).toBe("ok");
    expect((out.livingBlocks?.activeBlocks ?? []).map((block) => block.slug)).toEqual(["a-small"]);
  });

  test("all seven normalized restrictions compose to the independently expected row and stay request-local", async () => {
    const { engine, human, scopeId } = await setup(T0 + 10 * HOUR);
    const query = "User assistant dispatch route today";
    const day = Date.UTC(2026, 11, 28, 12);
    const dialogue = (tag: string) =>
      `User: dispatch route plan ${tag}\nAssistant: dispatch route plan ${tag}`;
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-all-selected",
        content: dialogue("selected"),
        validAt: day,
        recordedAt: T0,
        metadata: { labels: { route: "cold" } },
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-all-late-record",
        content: dialogue("later"),
        validAt: day,
        recordedAt: T0 + 5 * HOUR,
        metadata: { labels: { route: "cold" } },
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-all-warm-label",
        content: dialogue("warm"),
        validAt: day,
        recordedAt: T0,
        metadata: { labels: { route: "warm" } },
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev-all-other-day",
        content: dialogue("other"),
        validAt: Date.UTC(2026, 11, 27, 12),
        recordedAt: T0,
        metadata: { labels: { route: "cold" } },
      },
      human,
    );

    const intervalStart = Date.UTC(2026, 11, 28);
    const intervalEnd = Date.UTC(2026, 11, 29);
    const restrictions = normalizeRecallRestrictions({
      labels: { all: [{ key: "route", value: "cold" }] },
      as_of_recorded: new Date(T0 + HOUR).toISOString(),
      event_interval: {
        start: new Date(intervalStart).toISOString(),
        end: new Date(intervalEnd).toISOString(),
      },
      reference_time: Date.UTC(2026, 11, 28, 2),
      time_zone: "UTC",
      page_slug: "dispatch-routes",
      source_context_tokens: 64,
    });
    expect(restrictions).toEqual({
      labels: { all: { route: "cold" } },
      asOfRecorded: T0 + HOUR,
      eventInterval: { start: intervalStart, end: intervalEnd },
      referenceTime: Date.UTC(2026, 11, 28, 2),
      timeZone: "UTC",
      pageSlug: "dispatch-routes",
      sourceContextTokens: 64,
    });
    expect(requestedRecallRestrictionFields(restrictions)).toEqual([...RECALL_RESTRICTION_FIELDS]);

    const out = await engine.recall({ scopeId, query, k: 10, evidenceOnly: true, ...restrictions });
    expect(out.status).toBe("ok");
    expect(sortedIds(out.items)).toEqual(["ev-all-selected"]);
    expect(out.timeInterpretation).toMatchObject({
      referenceTime: Date.UTC(2026, 11, 28, 2),
      timeZone: "UTC",
      anchorSource: "referenceTime",
      eventInterval: { start: intervalStart, end: intervalEnd },
      relativeWindow: {
        start: intervalStart,
        end: Date.UTC(2026, 11, 28, 23, 59, 59, 999),
      },
    });

    const plain = await engine.recall({ scopeId, query, k: 10, evidenceOnly: true });
    expect(sortedIds(plain.items)).toEqual([
      "ev-all-late-record",
      "ev-all-other-day",
      "ev-all-selected",
      "ev-all-warm-label",
    ]);
  });
});
