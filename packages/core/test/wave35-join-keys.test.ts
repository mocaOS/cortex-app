/**
 * Wave 35 slice 35-3 (W35-J3) — the rare cross-document join-key index.
 *
 * The proofs are pure where the lever is pure and store-backed where the lever
 * writes:
 *
 *  1. **Four high-precision families.** `date` (`YYYY-MM-DD`,
 *     `Month DD, YYYY`, `DD. Monat YYYY`, month + year), `code`
 *     (`ISO-27001`, `Node-3`, `CVE-2024-1234`, `v2.4`), `quantity`
 *     (`55,555`, `1.4 nm`, `240 GB`, `12 km`) and `identifier`
 *     (`\d{6,}`, `[A-Z]{1,4}\d{4,}`) — and **never** a bare four-digit year.
 *  2. **Idempotency.** `join_key_mentions` is keyed by
 *     `(scope, evidence, family, key, offset)` and short-circuits on an
 *     unchanged `content_hash`, so a re-run of an unchanged chunk writes
 *     nothing; a changed hash replaces exactly that chunk's rows.
 *  3. **The df gate.** A key is a bridge only at
 *     `2 <= df <= min(8, max(3, ceil(0.03 · activeEvidence)))`, counted in
 *     documents, not chunks — a hub is suppressed automatically.
 *  4. **Both directions and I11.** Every bridge becomes `src → dst` *and*
 *     `dst → src` with the weaker endpoint integrity, and the PPR weight of an
 *     `untrusted_external` link is a tenth of its base.
 *  5. **Atomic scrub.** `forget()` deletes the retracted chunk's mentions and
 *     both directions of every link it touched, and `clearAdditiveIndices`
 *     empties the index for a rebuild.
 *  6. **Track 35-4 readers.** `listBridgeEntityIndex` groups `subject_mentions`
 *     by `(entity, surface)` with a document-frequency window and drops
 *     stopword/sub-3-char junk surfaces before its cap, and
 *     `listDeterministicContextTargets` / `ensureDeterministicContext(s)` let
 *     ingest skip evidence that already carries a context.
 */

import { describe, expect, test } from "bun:test";

import {
  bidirectionalJoinKeyLinks,
  extractJoinKeys,
  JOIN_KEY_DF_CEILING,
  joinKeyDfCeiling,
  MAX_JOIN_KEY_MENTIONS_PER_CHUNK,
  MAX_JOIN_KEY_SCAN_CHARS,
  planJoinKeyBridges,
  type JoinKeyMentionRef,
} from "../src/join-keys.ts";
import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  ensureEnrichmentSchema,
  evidenceLinkEdgeWeight,
  generateKeypair,
  type PrincipalKeypair,
} from "../src/index.ts";

const SCOPE = "scope:w35-jk";

/* -------------------------------------------------------- 1. the extractor */

describe("Wave 35 — extractJoinKeys", () => {
  test("extracts the four families with canonical keys", () => {
    const text = [
      "On 2024-03-01 the auditor confirmed ISO-27001 compliance; CVE-2024-1234 was patched.",
      "Release v2.4 added Node-3 support on March 5, 2024 and on 12. März 2024 in Berlin.",
      "The limit is 55,555 requests, a 1.4 nm process, 240 GB of memory and a 12 km range.",
      "Identifiers 123456 and ABC1234 belong to DOC-0007.",
    ].join("\n");
    const mentions = extractJoinKeys(text);
    const byFamily = (family: string) =>
      mentions.filter((mention) => mention.family === family).map((mention) => mention.normalized);

    expect(byFamily("date")).toEqual(["2024-03-01", "2024-03-05", "2024-03-12"]);
    expect(byFamily("code")).toEqual(["iso-27001", "cve-2024-1234", "v2.4", "node-3", "doc-0007"]);
    expect(byFamily("quantity")).toEqual(["55555", "1.4 nm", "240 gb", "12 km"]);
    expect(byFamily("identifier")).toEqual(["123456", "ABC1234"]);
  });

  test("never emits a bare four-digit year", () => {
    const mentions = extractJoinKeys("In 2024 the team grew. Between 2019 and 2021 nothing moved.");
    expect(mentions).toHaveLength(0);
    // A year with a month is a real key.
    expect(extractJoinKeys("Published March 2024.").map((mention) => mention.normalized)).toEqual([
      "2024-03",
    ]);
  });

  test("normalizes units, decimal commas and thousands groups", () => {
    const mentions = extractJoinKeys(
      "Uptime was 3.5 % with a 5 GB/s peak, 12,50 EUR cost, 3000 rpm fan and 55,555 hits.",
    );
    const quantities = mentions
      .filter((mention) => mention.family === "quantity")
      .map((mention) => mention.normalized);
    expect(quantities).toContain("3.5%");
    expect(quantities).toContain("3000 rpm");
    expect(quantities).toContain("55555");
    expect(quantities).toContain("12.5 eur");
  });

  test("drops an invalid calendar date instead of indexing it", () => {
    expect(extractJoinKeys("The stamp 2024-13-40 is malformed.")).toHaveLength(0);
  });

  test("caps mentions per chunk and scans only the head of a huge chunk", () => {
    const dense = Array.from({ length: 60 }, (_, index) => `item-${index + 10}`).join(" ");
    const mentions = extractJoinKeys(dense);
    expect(mentions.length).toBeLessThanOrEqual(MAX_JOIN_KEY_MENTIONS_PER_CHUNK);
    expect(mentions[0]?.family).toBe("code");

    const tail = `${"x".repeat(MAX_JOIN_KEY_SCAN_CHARS)} ISO-27001`;
    expect(extractJoinKeys(tail).some((mention) => mention.normalized === "iso-27001")).toBe(false);
  });

  test("is deterministic and never throws on junk input", () => {
    const text = "240 GB, 240 GB, ISO-27001";
    expect(extractJoinKeys(text)).toEqual(extractJoinKeys(text));
    expect(extractJoinKeys("")).toEqual([]);
    expect(extractJoinKeys("    ")).toEqual([]);
  });

  test("the df ceiling scales with the corpus and stops at 8", () => {
    expect(joinKeyDfCeiling(0)).toBe(3);
    expect(joinKeyDfCeiling(10)).toBe(3);
    expect(joinKeyDfCeiling(100)).toBe(3);
    expect(joinKeyDfCeiling(1_000)).toBe(8);
    expect(joinKeyDfCeiling(1_000_000)).toBe(JOIN_KEY_DF_CEILING);
  });
});

/* ------------------------------------------------------- 2. the df planner */

function planWith(
  mentions: JoinKeyMentionRef[],
  options: { activeEvidenceCount?: number; dfCeiling?: number } = {},
) {
  return planJoinKeyBridges({
    scopeId: SCOPE,
    mentions,
    documentKeyOf: (evidenceId) => `doc:${evidenceId}`,
    activeEvidenceCount: options.activeEvidenceCount ?? 100,
    ...(options.dfCeiling !== undefined ? { dfCeiling: options.dfCeiling } : {}),
  });
}

describe("Wave 35 — planJoinKeyBridges", () => {
  test("bridges a key carried by exactly two documents", () => {
    const plan = planWith([
      { evidenceId: "ev_a", family: "date", normalized: "2024-03-01" },
      { evidenceId: "ev_b", family: "date", normalized: "2024-03-01" },
    ]);
    expect(plan.bridges).toHaveLength(1);
    expect(plan.bridges[0]).toEqual({
      family: "date",
      normalized: "2024-03-01",
      srcEvidenceId: "ev_a",
      dstEvidenceId: "ev_b",
      documentFrequency: 2,
    });
  });

  test("suppresses a single-document key (df floor)", () => {
    const plan = planWith([
      { evidenceId: "ev_a", family: "code", normalized: "iso-27001" },
      { evidenceId: "ev_a", family: "code", normalized: "iso-27001" },
    ]);
    expect(plan.bridges).toHaveLength(0);
    expect(plan.suppressed).toEqual([
      { normalized: "iso-27001", family: "code", df: 1, reason: "floor" },
    ]);
  });

  test("suppresses a hub (df above the ceiling) instead of bridging it", () => {
    const mentions = Array.from({ length: 9 }, (_, index) => ({
      evidenceId: `ev_${index}`,
      family: "quantity" as const,
      normalized: "240 gb",
    }));
    const plan = planWith(mentions, { activeEvidenceCount: 1_000, dfCeiling: 8 });
    expect(plan.bridges).toHaveLength(0);
    expect(plan.suppressed[0]?.reason).toBe("ceiling");
    expect(plan.suppressed[0]?.df).toBe(9);
  });

  test("ten chunks of one document are one document, not ten", () => {
    const mentions = Array.from({ length: 10 }, (_, index) => ({
      evidenceId: "ev_a",
      family: "code" as const,
      normalized: "v2.4",
    }));
    mentions.push({ evidenceId: "ev_b", family: "code", normalized: "v2.4" });
    const plan = planJoinKeyBridges({
      scopeId: SCOPE,
      mentions,
      documentKeyOf: () => "doc:one",
      activeEvidenceCount: 100,
    });
    expect(plan.bridges).toHaveLength(0);
    expect(plan.suppressed[0]?.df).toBe(1);
  });

  test("caps the directed links touching one evidence id at 6", () => {
    const mentions: JoinKeyMentionRef[] = [];
    for (let key = 0; key < 12; key += 1) {
      mentions.push({ evidenceId: "ev_a", family: "code", normalized: `key-${key}` });
      mentions.push({ evidenceId: `ev_b${key}`, family: "code", normalized: `key-${key}` });
    }
    const plan = planJoinKeyBridges({
      scopeId: SCOPE,
      mentions,
      documentKeyOf: (evidenceId) => (evidenceId === "ev_a" ? "doc:a" : `doc:${evidenceId}`),
      activeEvidenceCount: 100,
      dfCeiling: 8,
    });
    const links = bidirectionalJoinKeyLinks(plan.bridges);
    const touchingA = links.filter(
      (link) => link.srcEvidenceId === "ev_a" || link.dstEvidenceId === "ev_a",
    );
    expect(touchingA.length).toBeLessThanOrEqual(6);
    expect(plan.cappedBy).toBe("links-per-evidence");
  });

  test("expands every bridge to both directions, deterministically", () => {
    const plan = planWith([
      { evidenceId: "ev_a", family: "date", normalized: "2024-03-01" },
      { evidenceId: "ev_b", family: "date", normalized: "2024-03-01" },
    ]);
    const links = bidirectionalJoinKeyLinks(plan.bridges);
    expect(links.map((link) => `${link.srcEvidenceId}->${link.dstEvidenceId}`)).toEqual([
      "ev_a->ev_b",
      "ev_b->ev_a",
    ]);
    expect(bidirectionalJoinKeyLinks(plan.bridges)).toEqual(links);
  });
});

/* --------------------------------------------- 3. store-level index and links */

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  evidenceIds: string[];
}

async function fixture(contents: string[]): Promise<Fixture> {
  const engine = new CortexEngine();
  const human = generateKeypair("human:w35-jk", "human");
  engine.registerPrincipal(human);
  ensureEnrichmentSchema(engine.db);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const evidenceIds: string[] = [];
  for (const [index, content] of contents.entries()) {
    const evidence = await engine.recordEvidence(
      { scopeId, content, sourceUri: `https://docs.example.com/w35-jk-${index}.md` },
      human,
    );
    evidenceIds.push(evidence.id);
  }
  return { engine, human, scopeId, evidenceIds };
}

function joinKeyLinkCount(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ? AND kind = 'join_key'")
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

describe("Wave 35 — join_key_mentions store", () => {
  test("is idempotent by content hash and replaces a changed hash", async () => {
    const { engine, scopeId, evidenceIds } = await fixture([
      "The audit of 2024-03-01 confirmed ISO-27001 compliance for the Meridian Vault platform.",
    ]);
    const evidenceId = evidenceIds[0];
    if (evidenceId === undefined) throw new Error("fixture");
    const store = engine.enrichmentStore;
    const mentions = extractJoinKeys(
      "The audit of 2024-03-01 confirmed ISO-27001 compliance for the Meridian Vault platform.",
    ).map((mention) => ({
      family: mention.family,
      normalized: mention.normalized,
      surface: mention.surface,
      startOffset: mention.startOffset,
    }));
    expect(mentions.length).toBeGreaterThanOrEqual(2);

    const first = store.upsertJoinKeyMentions(scopeId, evidenceId, "hash:v1", mentions);
    expect(first).toBe(mentions.length);
    // Same hash: one indexed read, zero writes.
    const replay = store.upsertJoinKeyMentions(scopeId, evidenceId, "hash:v1", mentions);
    expect(replay).toBe(0);
    expect(store.countJoinKeyMentions(scopeId)).toBe(mentions.length);

    // A changed hash replaces exactly this chunk's rows.
    const replaced = store.upsertJoinKeyMentions(scopeId, evidenceId, "hash:v2", [
      { family: "date", normalized: "2024-03-01", surface: "2024-03-01", startOffset: 10 },
    ]);
    expect(replaced).toBe(1);
    expect(store.countJoinKeyMentions(scopeId)).toBe(1);
    const rows = store.listJoinKeyMentions(scopeId, { families: ["date"] });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.contentHash).toBe("hash:v2");
    expect(rows[0]?.normalizedKey).toBe("2024-03-01");

    engine.close();
  }, 30_000);

  test("writes both directions with the weaker endpoint integrity (I11)", async () => {
    const { engine, human, scopeId, evidenceIds } = await fixture([
      "The audit of 2024-03-01 confirmed the platform ledger for the team.",
      "A second document cites 2024-03-01 as the certification date of the ledger.",
    ]);
    const [first, second] = evidenceIds;
    if (first === undefined || second === undefined) throw new Error("fixture");
    const store = engine.enrichmentStore;
    // Mark the second chunk untrusted through a supersession-free rewrite.
    engine.db
      .prepare("UPDATE evidence SET integrity = 'untrusted_external' WHERE id = ?")
      .run(second);

    const plan = planJoinKeyBridges({
      scopeId,
      mentions: [
        { evidenceId: first, family: "date", normalized: "2024-03-01" },
        { evidenceId: second, family: "date", normalized: "2024-03-01" },
      ],
      documentKeyOf: (evidenceId) => `doc:${evidenceId}`,
      activeEvidenceCount: 2,
    });
    expect(plan.bridges).toHaveLength(1);
    const integrityOf = new Map([
      [first, "verified_internal"],
      [second, "untrusted_external"],
    ]);
    const weakest = (left: string, right: string): string =>
      integrityOf.get(left) === "untrusted_external" ||
      integrityOf.get(right) === "untrusted_external"
        ? "untrusted_external"
        : "verified_internal";
    for (const link of bidirectionalJoinKeyLinks(plan.bridges)) {
      store.upsertEvidenceLink({
        scopeId,
        srcEvidenceId: link.srcEvidenceId,
        dstEvidenceId: link.dstEvidenceId,
        kind: "join_key",
        predicate: link.family.toUpperCase(),
        confidence: 0.8,
        integrity: weakest(link.srcEvidenceId, link.dstEvidenceId),
      });
    }
    expect(joinKeyLinkCount(engine, scopeId)).toBe(2);
    const fromFirst = store.listEvidenceLinksFrom(scopeId, [first], { kind: "join_key" });
    const fromSecond = store.listEvidenceLinksFrom(scopeId, [second], { kind: "join_key" });
    expect(fromFirst[0]?.dstEvidenceId).toBe(second);
    expect(fromSecond[0]?.dstEvidenceId).toBe(first);
    expect(fromFirst[0]?.integrity).toBe("untrusted_external");
    expect(fromFirst[0]?.predicate).toBe("DATE");

    // I11 at query time: the poisoned bridge is worth a tenth of its base.
    expect(evidenceLinkEdgeWeight("join_key", 0.8, "verified_internal")).toBeCloseTo(
      0.9 * 0.9,
      10,
    );
    expect(evidenceLinkEdgeWeight("join_key", 0.8, "untrusted_external")).toBeCloseTo(
      0.9 * 0.9 * 0.1,
      10,
    );

    engine.close();
  }, 30_000);

  test("forget() scrubs the retracted chunk's mentions and both link directions", async () => {
    const { engine, human, scopeId, evidenceIds } = await fixture([
      "The certification on 2024-03-01 confirms ISO-27001 for the platform.",
      "A second document repeats 2024-03-01 and ISO-27001 for the same platform.",
      "A third document cites 2019-07-04 only.",
    ]);
    const [first, second, third] = evidenceIds;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("fixture");
    }
    const store = engine.enrichmentStore;
    for (const [evidenceId, keys] of [
      [first, ["2024-03-01", "iso-27001"]],
      [second, ["2024-03-01", "iso-27001"]],
      [third, ["2019-07-04"]],
    ] as const) {
      store.upsertJoinKeyMentions(
        scopeId,
        evidenceId,
        `hash:${evidenceId}`,
        keys.map((key, index) => ({
          family: key.startsWith("20") ? "date" : "code",
          normalized: key,
          surface: key,
          startOffset: index,
        })),
      );
    }
    const plan = planJoinKeyBridges({
      scopeId,
      mentions: [
        { evidenceId: first, family: "date", normalized: "2024-03-01" },
        { evidenceId: second, family: "date", normalized: "2024-03-01" },
      ],
      documentKeyOf: (evidenceId) => `doc:${evidenceId}`,
      activeEvidenceCount: 3,
    });
    for (const link of bidirectionalJoinKeyLinks(plan.bridges)) {
      store.upsertEvidenceLink({
        scopeId,
        srcEvidenceId: link.srcEvidenceId,
        dstEvidenceId: link.dstEvidenceId,
        kind: "join_key",
        predicate: "DATE",
        confidence: 0.8,
        integrity: "verified_internal",
      });
    }
    expect(joinKeyLinkCount(engine, scopeId)).toBe(2);
    expect(store.countJoinKeyMentions(scopeId)).toBe(5);

    engine.forget(
      { scopeId, evidenceId: first, reason: "Wave 35 join-key scrub probe" },
      human,
    );

    // Only the retracted chunk's two mentions are gone.
    expect(store.countJoinKeyMentions(scopeId)).toBe(3);
    const survivors = store.listJoinKeyMentions(scopeId).map((row) => row.evidenceId);
    expect(survivors).not.toContain(first);
    expect(survivors.filter((id) => id === second)).toHaveLength(2);
    // Both directions of the bridge are gone because either endpoint retracted.
    expect(joinKeyLinkCount(engine, scopeId)).toBe(0);

    engine.close();
  }, 30_000);

  test("clearAdditiveIndices empties the join-key index for a rebuild", async () => {
    const { engine, scopeId, evidenceIds } = await fixture([
      "The audit of 2024-03-01 confirmed ISO-27001 compliance for the platform.",
    ]);
    const evidenceId = evidenceIds[0];
    if (evidenceId === undefined) throw new Error("fixture");
    const store = engine.enrichmentStore;
    store.upsertJoinKeyMentions(scopeId, evidenceId, "hash:a", [
      { family: "date", normalized: "2024-03-01", surface: "2024-03-01", startOffset: 14 },
    ]);
    expect(store.countJoinKeyMentions(scopeId)).toBe(1);
    store.clearAdditiveIndices(scopeId);
    expect(store.countJoinKeyMentions(scopeId)).toBe(0);
    expect(store.listJoinKeyMentions(scopeId)).toEqual([]);

    engine.close();
  }, 30_000);
});

/* ------------------------------------------ 4. Track 35-4 additive readers */

describe("Wave 35 — additive store readers for Track 35-4", () => {
  test("listBridgeEntityIndex groups mentions by entity and surface with a df window", async () => {
    const { engine, scopeId, evidenceIds } = await fixture([
      "Meridian Vault stores the ledger.",
      "Meridian Vault publishes an audit digest.",
      "Halcyon Labs certifies the ledger for Meridian Vault.",
    ]);
    const store = engine.enrichmentStore;
    const [first, second, third] = evidenceIds;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("fixture");
    }
    const mention = (surface: string, entityId: string) => ({
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: surface.length,
      entityId,
      surface,
      normalizedSurface: surface.toLowerCase(),
      mentionClass: "primary" as const,
      sentenceText: `${surface} …`,
    });
    store.upsertSubjectMentions(scopeId, first, [mention("Meridian Vault", "ent_meridian")]);
    store.upsertSubjectMentions(scopeId, second, [mention("Meridian Vault", "ent_meridian")]);
    store.upsertSubjectMentions(scopeId, third, [
      mention("Meridian Vault", "ent_meridian"),
      mention("Halcyon Labs", "ent_halcyon"),
    ]);

    const shared = store.listBridgeEntityIndex(scopeId, { minDf: 2, maxDf: 5 });
    expect(shared).toHaveLength(1);
    expect(shared[0]).toEqual({
      entityId: "ent_meridian",
      normalizedSurface: "meridian vault",
      documentFrequency: 3,
      mentionCount: 3,
      surface: "Meridian Vault",
    });
    // GBR's `1 <= df <= 5` band keeps df = 1 too: a pair carried by a single
    // document is that document's *unique* entity bridge, not noise.
    expect(
      store
        .listBridgeEntityIndex(scopeId, { minDf: 1, maxDf: 5 })
        .map((row) => [row.entityId, row.documentFrequency]),
    ).toEqual([
      ["ent_meridian", 3],
      ["ent_halcyon", 1],
    ]);
    // Narrowing the band is the caller's tool: a df floor above the observed
    // frequency returns nothing.
    expect(store.listBridgeEntityIndex(scopeId, { minDf: 4, maxDf: 5 })).toHaveLength(0);
    expect(store.listBridgeEntityIndex(scopeId, { minDf: 1, maxDf: 1 })).toHaveLength(1);
    // An incidental mention is not counted by default.
    expect(store.listBridgeEntityIndex(scopeId, { classes: ["incidental"] })).toHaveLength(0);

    engine.close();
  }, 30_000);

  test("listBridgeEntityIndex drops stopword and sub-3-char surfaces before the cap", async () => {
    const { engine, scopeId, evidenceIds } = await fixture([
      "Kosovo and Aleksandar Petrović discuss the two sites in Montmorency County.",
      "Montmorency County and Kosovo share the report Aleksandar Petrović wrote on two sites.",
      "Aleksandar Petrović filed the Kosovo report, and the two sites stay in Montmorency County.",
    ]);
    const store = engine.enrichmentStore;
    const mention = (surface: string, entityId: string) => ({
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: surface.length,
      entityId,
      surface,
      normalizedSurface: surface.toLowerCase(),
      mentionClass: "primary" as const,
      sentenceText: `${surface} …`,
    });
    // Wave 37 W37-1: the same df = 3 carries real entity bridges *and* the
    // function words a live Wave 35 snapshot had indexed (`auto:the` df 132,
    // `auto:two` df 5, `"a"` df 3).
    for (const evidenceId of evidenceIds) {
      store.upsertSubjectMentions(scopeId, evidenceId, [
        mention("Kosovo", "ent_kosovo"),
        mention("Aleksandar Petrović", "ent_aleksandar"),
        mention("Montmorency County", "ent_montmorency"),
        mention("the", "auto:the"),
        mention("two", "auto:two"),
        mention("a", "auto:a"),
      ]);
    }

    const rows = store.listBridgeEntityIndex(scopeId, { minDf: 1, maxDf: 10 });
    expect(rows.map((row) => row.normalizedSurface)).toEqual([
      "aleksandar petrović",
      "kosovo",
      "montmorency county",
    ]);
    expect(rows.map((row) => row.documentFrequency)).toEqual([3, 3, 3]);
    // The junk never occupies a slot: the cap applies to the filtered set.
    expect(store.listBridgeEntityIndex(scopeId, { minDf: 1, maxDf: 10, limit: 2 })).toHaveLength(2);
    // A wider band still finds no junk surface at any frequency.
    for (const row of store.listBridgeEntityIndex(scopeId, { minDf: 1, maxDf: 500 })) {
      expect(["the", "two", "a"]).not.toContain(row.normalizedSurface);
    }

    engine.close();
  }, 30_000);

  test("a high-df stopword never crowds a real bridge out of the limit", async () => {
    const { engine, scopeId, evidenceIds } = await fixture([
      "Kosovo and the two delegations met.",
      "The two delegations met again.",
      "The two delegations signed in Pristina.",
      "The two delegations reviewed the annex.",
      "The two delegations closed the session.",
    ]);
    const store = engine.enrichmentStore;
    const mention = (surface: string, entityId: string) => ({
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: surface.length,
      entityId,
      surface,
      normalizedSurface: surface.toLowerCase(),
      mentionClass: "primary" as const,
      sentenceText: `${surface} …`,
    });
    for (const evidenceId of evidenceIds) {
      store.upsertSubjectMentions(scopeId, evidenceId, [
        mention("the", "auto:the"),
        mention("two", "auto:two"),
      ]);
    }
    const first = evidenceIds[0];
    if (first === undefined) throw new Error("fixture");
    store.upsertSubjectMentions(scopeId, first, [mention("Kosovo", "ent_kosovo")]);

    // `the` (df = 5) and `two` (df = 3) outrank the real df = 1 bridge, yet the
    // filter runs before the caller's limit, so the single slot is Kosovo.
    expect(store.listBridgeEntityIndex(scopeId, { minDf: 1, maxDf: 10, limit: 1 })).toEqual([
      {
        entityId: "ent_kosovo",
        normalizedSurface: "kosovo",
        documentFrequency: 1,
        mentionCount: 1,
        surface: "Kosovo",
      },
    ]);

    engine.close();
  }, 30_000);

  test("context readers let ingest skip a row that already has a context", async () => {
    const { engine, scopeId, evidenceIds } = await fixture([
      "Meridian Vault stores the ledger.",
      "Halcyon Labs certifies Meridian Vault.",
    ]);
    const store = engine.enrichmentStore;
    const [first, second] = evidenceIds;
    if (first === undefined || second === undefined) throw new Error("fixture");

    expect(store.hasEvidenceContext(scopeId, first)).toBe(false);
    const targets = store.listDeterministicContextTargets(scopeId, 50);
    expect(targets.sort()).toEqual([first, second].sort());

    expect(
      store.ensureDeterministicContext({
        evidenceId: first,
        scopeId,
        contextText: "Deterministic header for the first chunk.",
        modelId: "deterministic:w35",
      }),
    ).toBe(true);
    // A replay is a no-op, so the embedded vector never churns.
    expect(
      store.ensureDeterministicContext({
        evidenceId: first,
        scopeId,
        contextText: "A different header that must not overwrite.",
        modelId: "deterministic:w35",
      }),
    ).toBe(false);
    expect(store.getEvidenceContext(first)?.contextText).toBe(
      "Deterministic header for the first chunk.",
    );
    expect(store.hasEvidenceContext(scopeId, first)).toBe(true);
    expect(store.listEvidenceContextIds(scopeId)).toEqual([first]);
    expect(store.listDeterministicContextTargets(scopeId, 50)).toEqual([second]);

    // The batch helper writes only the rows that still need one.
    expect(
      store.ensureDeterministicContexts([
        { evidenceId: first, scopeId, contextText: "ignored", modelId: "deterministic:w35" },
        { evidenceId: second, scopeId, contextText: "Second header.", modelId: "deterministic:w35" },
      ]),
    ).toBe(1);
    expect(store.listDeterministicContextTargets(scopeId, 50)).toEqual([]);

    engine.close();
  }, 30_000);
});
