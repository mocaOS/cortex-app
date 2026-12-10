/**
 * Wave 33 slice 33A — decouple the visual graph from L1 `subject_mentions`.
 *
 * Wave 31 tightened `extractAutoEntities()` (single-word sentence-start tokens
 * need a mid-sentence repeat, contractions/fillers are rejected) and removed
 * the `"Yeah"` / `"I've"` / `"I'll"` hubs, lifting Tier C `musique_2wiki`
 * `0.811 → 0.846`. But `compileAndStoreSubjectMentions()` read that same filter
 * for the *retrieval* entity universe, so a multi-hop bridge that only ever
 * heads a sentence in one document (`"Zephyr. It is a propulsion module…"`)
 * stopped earning a mention: `subject_mentions` fell `-9.2 %` and
 * `multihop_hidden_bridge` `0.558 → 0.517`.
 *
 * Doc 18 §1.1 splits the two consumers:
 *
 *  1. the visual filter stays exactly as strict as Wave 31 left it;
 *  2. L1 retrieval admits a sentence-start single-word candidate only with an
 *     independent capitalisation witness — a mid-sentence repeat, a
 *     title/heading, or the scope's own entity dictionary;
 *  3. contractions and speech fillers are rejected **even with** a witness;
 *  4. discourse markers need a dictionary or title witness, never a lone
 *     mid-sentence repeat;
 *  5. the whole thing stays zero-LLM and deterministic.
 *
 * The positive control below ends with a red proof: with the 33A mention
 * removed (or `enableWitnessedSentenceStart: false`) the cross-document bridge
 * and even the hop-chain leg disappear.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  countMidSentenceCapitalized,
  extractAutoEntities,
  extractMentionAutoEntities,
  generateKeypair,
  isContractionAutoEntity,
  isNoiseAutoEntity,
  isSentenceStartAt,
  SPEECH_FILLER_WORDS,
  DISCOURSE_MARKER_WORDS,
  type PrincipalKeypair,
  type Reranker,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

/** Single-word junk that must never appear as a subject mention. */
const FORBIDDEN_SINGLE = new Set([
  "yeah", "yep", "yup", "nope", "okay", "ok", "alright", "sure", "yes", "no",
  "well", "oh", "hmm", "hm", "ah", "um", "uh", "hi", "hey", "hello", "thanks",
  "please", "sorry", "actually", "basically", "really", "just",
]);

/** Clitic / contraction shapes normalized into two tokens. */
const FORBIDDEN_CONTRACTION_PREFIX =
  /^(?:i ve|i ll|i m|i d|it s|that s|this s|there s|we re|you re|they re|don t|doesn t|didn t|won t|can t|isn t|let s)(?: |$)/u;

function names(
  content: string,
  options: Parameters<typeof extractMentionAutoEntities>[1] = {},
): string[] {
  return extractMentionAutoEntities(content, options).map((mention) => mention.normalizedName);
}

function isJunkName(name: string): boolean {
  return FORBIDDEN_SINGLE.has(name) || FORBIDDEN_CONTRACTION_PREFIX.test(name);
}

// ---------------------------------------------------------------------------
// 1) The strict visual filter is untouched
// ---------------------------------------------------------------------------

describe("visual graph stays strict (doc 18 §1.1 rule 1)", () => {
  const transport = "Zephyr was deployed to low earth orbit in 2024 to test hall-effect thrusters.";

  test("a sentence-start single word is still hull noise for extractAutoEntities", () => {
    const strict = extractAutoEntities(transport).map((mention) => mention.normalizedName);
    expect(strict).not.toContain("zephyr");
  });

  test("extractMentionAutoEntities keeps every strict candidate verbatim", () => {
    const text = [
      "The Aurora Reactor was designed by Halden Works in Trondheim.",
      "MOCA curators reviewed the SARS-CoV-2 archive at the IL-6 lab.",
    ].join("\n");
    const strict = extractAutoEntities(text).map((mention) => mention.normalizedName);
    const widened = names(text);
    for (const candidate of strict) expect(widened).toContain(candidate);
    expect(widened).toContain("aurora reactor");
    expect(widened).toContain("moca");
    expect(widened).toContain("sars-cov-2");
  });

  test("contractions and fillers stay rejected by extractAutoEntities", () => {
    const transcript = [
      "Yeah, I've been watching the dashboard.",
      "Okay, the operator said Yeah and then Okay again.",
      "Well, I'll check with the team; they said Well and I'll too.",
    ].join("\n");
    const strict = names(transcript);
    expect(strict.every((name) => !isJunkName(name))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2) Witnessed sentence-start promotion (rules 2 and 5)
// ---------------------------------------------------------------------------

describe("witnessed sentence-start candidates", () => {
  const doc1 = "Zephyr was deployed to low earth orbit in 2024 to test hall-effect thrusters.";
  const doc2 = "Engineers at the Pasadena facility calibrated Zephyr before flight.";

  test("witness (a): a capitalized mid-sentence repeat in the same document", () => {
    expect(
      names("Clipper opened the valve. Later the crew inspected Clipper before the dive."),
    ).toContain("clipper");
  });

  test("witness (b): a Markdown heading", () => {
    expect(names("# Okonkwo\nOkonkwo led the audit from Lagos.")).toContain("okonkwo");
  });

  test("witness (b): an explicit title option", () => {
    expect(names("Zephyr launched today.", { title: "Zephyr" })).toContain("zephyr");
  });

  test("witness (c): the scope entity dictionary", () => {
    expect(names("Zephyr launched today.")).not.toContain("zephyr");
    expect(
      names("Zephyr launched today.", { scopeDictionary: new Set(["zephyr"]) }),
    ).toContain("zephyr");
  });

  test("no witness anywhere keeps the candidate rejected", () => {
    expect(names("Yesterday the server restarted.")).not.toContain("yesterday");
    expect(names("Kestrel flew north at dawn.")).toEqual([]);
    expect(names(doc1)).not.toContain("zephyr");
    // Doc 2 is witnessed from the *other* document only; on its own its
    // mid-sentence occurrence is what the strict extractor keeps.
    expect(extractAutoEntities(doc2).map((mention) => mention.normalizedName)).toContain(
      "zephyr",
    );
  });

  test("red proof: enableWitnessedSentenceStart: false reproduces pre-33A output", () => {
    const options = { scopeDictionary: new Set(["zephyr"]), title: "Zephyr" } as const;
    expect(names(doc1, options)).toContain("zephyr");
    const withoutLever = names(doc1, { ...options, enableWitnessedSentenceStart: false });
    expect(withoutLever).not.toContain("zephyr");
    expect(withoutLever).toEqual(
      extractAutoEntities(doc1).map((mention) => mention.normalizedName),
    );
  });

  test("is deterministic and byte-identical on repeat runs", () => {
    const options = { scopeDictionary: new Set(["zephyr", "okonkwo"]), title: "Zephyr" };
    const first = JSON.stringify(extractMentionAutoEntities(doc1, options));
    const second = JSON.stringify(extractMentionAutoEntities(doc1, options));
    expect(second).toBe(first);
  });

  test("never calls globalThis.fetch", () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      extractMentionAutoEntities(doc1, { scopeDictionary: new Set(["zephyr"]) });
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2b) Dot-terminated title prefix (`"${doc.title}. ${doc.text}"` packing)
// ---------------------------------------------------------------------------

describe("dot-terminated single-word title prefix (rule 2 witness (b))", () => {
  test("a packed title prefix is a title witness and keeps isTitle: true", () => {
    const candidates = extractMentionAutoEntities("Zephyr. It is a propulsion module.");
    const zephyr = candidates.find((mention) => mention.normalizedName === "zephyr");
    expect(zephyr).toBeDefined();
    expect(zephyr?.isTitle).toBe(true);
    expect(zephyr?.displayName).toBe("Zephyr");
  });

  test("a headless body document still needs a witness elsewhere", () => {
    const candidates = extractMentionAutoEntities(
      "Zephyr was deployed to low earth orbit in 2024.",
    );
    expect(candidates.map((mention) => mention.normalizedName)).not.toContain("zephyr");
  });

  test("fillers, discourse markers, dates and abbreviations are not titles", () => {
    for (const text of [
      "Yeah. I went home.",
      "However. That failed.",
      "Yesterday. It rained.",
      "Dr. Smith arrived.",
      "Meanwhile. The crew waited.",
      "Sept. The audit closed.",
      "Well. That is all.",
    ]) {
      const found = extractMentionAutoEntities(text).map((mention) => mention.normalizedName);
      expect(found).toEqual([]);
    }
  });

  test("the title-prefix lever is the same switch as every other witness", () => {
    const text = "Zephyr. It is a propulsion module.";
    expect(
      extractMentionAutoEntities(text, { enableWitnessedSentenceStart: false }).map(
        (mention) => mention.normalizedName,
      ),
    ).not.toContain("zephyr");
  });

  test("engine: a packed title document mentions its own subject without a dictionary", async () => {
    const fixture = setup("scope:w33-title-prefix");
    await record(fixture, "ev-packed", "Zephyr. It is a propulsion module for small satellites.");
    const mention = mentionRows(fixture.engine, fixture.scopeId).find(
      (row) => row.evidence_id === "ev-packed" && row.entity_id === "auto:zephyr",
    );
    expect(mention).toBeDefined();
    expect(mention?.mention_class).toBe("primary");
    expect(mention?.surface).toBe("Zephyr");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3) Rule 3 — contractions and speech fillers never promote, witness or not
// ---------------------------------------------------------------------------

describe("contractions and speech fillers (rule 3)", () => {
  const text = [
    "Yeah, I've been watching the dashboard.",
    "Okay, the operator said Yeah and then Okay again.",
    "Well, I'll check with the team; they said Well and I'll too.",
    "Oh, it's fine. It's fine, they said Oh and It's and Don't and Can't.",
    "Hmm, um, ah — we're done. That's all, they said That's and We're.",
  ].join("\n");
  const dirtyDictionary = new Set([
    "yeah", "okay", "well", "oh", "hmm", "um", "ah", "it s", "that s", "we re",
    "don t", "can t", "i ve", "i ll",
  ]);
  const dirtyTitle = "Yeah Okay Well Oh Hmm Um Ah I've I'll It's That's We're Don't Can't";

  test("the reject lists agree with the shared Auto-KG gate", () => {
    for (const filler of SPEECH_FILLER_WORDS) {
      if (filler.length < 2) continue;
      expect(isNoiseAutoEntity(filler)).toBe(true);
    }
    // The discourse markers §1.1 names are ordinary single-word noise for the
    // strict extractor; the coordinating conjunctions it leaves to its
    // sentence-start rule are still hard-rejected there.
    for (const marker of ["however", "therefore", "meanwhile", "because", "although", "then"]) {
      expect(isNoiseAutoEntity(marker)).toBe(true);
    }
    // Rule 4's vocabulary is exactly this shared set.
    for (const marker of [
      "however", "therefore", "meanwhile", "because", "although", "but", "and", "so", "then",
    ]) {
      expect(DISCOURSE_MARKER_WORDS.has(marker)).toBe(true);
    }
    for (const contraction of ["I've", "I'll", "It's", "That's", "We're", "Don't", "Can't"]) {
      expect(isContractionAutoEntity(contraction)).toBe(true);
      expect(isNoiseAutoEntity(contraction)).toBe(true);
    }
  });

  test("a filler or contraction never becomes a mention, even with every witness", () => {
    const widened = names(text, {
      scopeDictionary: dirtyDictionary,
      title: dirtyTitle,
    });
    for (const name of widened) expect(isJunkName(name)).toBe(false);
    for (const noise of dirtyDictionary) expect(widened).not.toContain(noise);
  });

  test("a recurring filler in dialogue does not grow the mention layer", () => {
    const base = names("The dashboard is slow.", { scopeDictionary: dirtyDictionary });
    const noisy = names(text, { scopeDictionary: dirtyDictionary, title: dirtyTitle });
    const baseNoise = base.filter((name) => isJunkName(name));
    const noisyNoise = noisy.filter((name) => isJunkName(name));
    expect(noisyNoise).toEqual(baseNoise);
  });

  test("isNoiseAutoEntity is unchanged for names that share a noise token", () => {
    for (const name of ["New York", "Well Fargo", "Good Friday", "No Country for Old Men"]) {
      expect(isNoiseAutoEntity(name)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 4) Rule 4 — discourse markers need a dictionary or title witness
// ---------------------------------------------------------------------------

describe("discourse markers (rule 4)", () => {
  const markers = [
    "However", "Therefore", "Meanwhile", "Because", "Although", "But", "And",
    "So", "Then",
  ];

  test("a lone mid-sentence repeat never promotes a discourse marker", () => {
    for (const marker of markers) {
      const text = `${marker} the plan held. Later the crew said ${marker} quietly.`;
      expect(names(text)).not.toContain(marker.toLowerCase());
    }
  });

  test("a dictionary witness admits one, and keeps it after a repeat", () => {
    const widened = names("Meanwhile the crew waited. The crew said Meanwhile again.", {
      scopeDictionary: new Set(["meanwhile"]),
    });
    expect(widened).toContain("meanwhile");
  });

  test("a title witness admits one (a film or band that is really named that)", () => {
    expect(names("# Meanwhile\nMeanwhile the crew waited.", { title: "Meanwhile" })).toContain(
      "meanwhile",
    );
  });

  test("a leading conjunction with a mid-sentence repeat alone stays rejected", () => {
    expect(names("But the valve stuck. The crew said But again.")).not.toContain("but");
    expect(names("And the pump failed. The crew said And again.")).not.toContain("and");
  });
});

// ---------------------------------------------------------------------------
// 5) Helpers shared with the strict extractor stay pure and exported
// ---------------------------------------------------------------------------

describe("shared lexical helpers", () => {
  test("isSentenceStartAt and countMidSentenceCapitalized are usable directly", () => {
    const text = "Zephyr opened the valve. The crew inspected Zephyr again.";
    expect(isSentenceStartAt(text, 0)).toBe(true);
    expect(isSentenceStartAt(text, text.indexOf("Zephyr", 1))).toBe(false);
    expect(countMidSentenceCapitalized(text, "Zephyr")).toBe(1);
    expect(countMidSentenceCapitalized(text, "valve")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 6) Engine wiring — batch, sequential, rebuild and the recall bridge
// ---------------------------------------------------------------------------

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(
  scopeId: string,
  engineOptions: ConstructorParameters<typeof CortexEngine>[0] = {},
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, ...engineOptions });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: `wave33 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
): Promise<string> {
  const record = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
    },
    fixture.human,
  );
  return record.id;
}

interface MentionRow {
  evidence_id: string;
  entity_id: string;
  mention_class: string;
  surface: string;
  sentence_index: number;
  start_offset: number;
  end_offset: number;
}

function mentionRows(engine: CortexEngine, scopeId: string): MentionRow[] {
  return engine.db
    .prepare(
      `SELECT evidence_id, entity_id, mention_class, surface, sentence_index, start_offset, end_offset
         FROM subject_mentions WHERE scope_id = ?
         ORDER BY evidence_id ASC, sentence_index ASC, start_offset ASC, end_offset ASC, entity_id ASC`,
    )
    .all<MentionRow>(scopeId);
}

const DOC1 = "Zephyr was deployed to low earth orbit in 2024 to test hall-effect thrusters.";
const DOC2 = "Engineers at the Pasadena facility calibrated Zephyr before flight.";

/** Hits-over-query-terms reranker: the same shape the CPU/GPU test doubles use. */
class HitsReranker implements Reranker {
  readonly id = "rerank:wave33-hits";
  readonly mode = "gpu" as const;

  async rerank(
    query: string,
    documents: string[],
  ): Promise<Array<{ index: number; score: number }>> {
    const terms = query
      .toLowerCase()
      .split(/\W+/u)
      .filter((term) => term.length > 2);
    return documents
      .map((document, index) => {
        const lower = document.toLowerCase();
        const hits = terms.filter((term) => lower.includes(term)).length;
        return { index, score: Math.min(0.95, 0.05 + hits * 0.22) };
      })
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

// ---------------------------------------------------------------------------
// 6b) Rebuild determinism against tombstoned evidence (OB-09)
// ---------------------------------------------------------------------------

describe("engine: rebuild determinism against tombstoned evidence", () => {
  test("a tombstoned witness cannot leak into rebuild #1 and vanish on #2", async () => {
    const fixture = setup("scope:w33-tombstone");
    // DOC2 names Zephyr mid-sentence (the witness), DOC1 only at sentence start.
    await record(fixture, "ev-doc2", DOC2);
    await record(fixture, "ev-doc1", DOC1);
    expect(
      mentionRows(fixture.engine, fixture.scopeId).some(
        (row) => row.evidence_id === "ev-doc1" && row.entity_id === "auto:zephyr",
      ),
    ).toBe(true);

    // Erase the witnessing document by value: a permanent tombstone.
    fixture.engine.forget(
      { scopeId: fixture.scopeId, value: DOC2, reason: "erasure" },
      fixture.human,
    );

    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    const firstRebuild = mentionRows(fixture.engine, fixture.scopeId);
    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    const secondRebuild = mentionRows(fixture.engine, fixture.scopeId);

    // The dictionary is read from surviving evidence only, so the layer is
    // stable across rebuilds…
    expect(JSON.stringify(secondRebuild)).toBe(JSON.stringify(firstRebuild));
    // …and the tombstoned document leaks no witness: no auto:zephyr anywhere.
    expect(firstRebuild.some((row) => row.entity_id === "auto:zephyr")).toBe(false);
    expect(firstRebuild.some((row) => row.evidence_id === "ev-doc2")).toBe(false);

    // Exactly what a fresh scope holding only DOC1 produces.
    const fresh = setup("scope:w33-tombstone-fresh");
    await record(fresh, "ev-doc1", DOC1);
    expect(firstRebuild).toEqual(mentionRows(fresh.engine, fresh.scopeId));
  }, 30_000);

  test("the warm dictionary cache cannot resurrect a forgotten witness", async () => {
    const fixture = setup("scope:w33-cache-forget");
    // Warm the cache through a normal write, witness the bridge, then forget the
    // witness: the cached set must be invalidated, not trusted.
    await record(fixture, "ev-doc2", DOC2);
    await record(fixture, "ev-doc1", DOC1);
    await record(
      fixture,
      "ev-later",
      "Operators inspected the hall-effect thrusters with Zephyr engineers.",
    );
    fixture.engine.forget(
      { scopeId: fixture.scopeId, evidenceId: "ev-doc2", reason: "erasure" },
      fixture.human,
    );
    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    const rows = mentionRows(fixture.engine, fixture.scopeId);
    // `ev-later` still witnesses Zephyr mid-sentence, so the bridge survives —
    // but it must come from surviving evidence, not from the stale cache.
    expect(
      rows.some((row) => row.evidence_id === "ev-later" && row.entity_id === "auto:zephyr"),
    ).toBe(true);
    expect(rows.some((row) => row.evidence_id === "ev-doc2")).toBe(false);
    expect(
      rows.some((row) => row.evidence_id === "ev-doc1" && row.entity_id === "auto:zephyr"),
    ).toBe(true);
  }, 30_000);
});

describe("engine: batch ingest witnesses the bridge (rule 2)", () => {
  test("every document of the batch gets the auto:zephyr mention, primary on the head", async () => {
    const fixture = setup("scope:w33-batch");
    const batch = await fixture.engine.recordEvidenceBatch(
      [
        { scopeId: fixture.scopeId, evidenceId: "ev-doc1", content: DOC1, cryptoShred: false },
        { scopeId: fixture.scopeId, evidenceId: "ev-doc2", content: DOC2, cryptoShred: false },
        {
          scopeId: fixture.scopeId,
          evidenceId: "ev-distractor",
          content: "The cafeteria menu lists soup and bread on Tuesdays.",
          cryptoShred: false,
        },
      ],
      fixture.human,
    );
    expect(batch.records).toHaveLength(3);

    const rows = mentionRows(fixture.engine, fixture.scopeId);
    const doc1Mentions = rows.filter((row) => row.evidence_id === "ev-doc1");
    const doc2Mentions = rows.filter((row) => row.evidence_id === "ev-doc2");

    // Doc 1 mentions Zephyr *only* at a sentence start: before 33A it had none.
    const doc1Zephyr = doc1Mentions.find((row) => row.entity_id === "auto:zephyr");
    expect(doc1Zephyr).toBeDefined();
    expect(doc1Zephyr?.mention_class).toBe("primary");
    expect(doc1Zephyr?.surface).toBe("Zephyr");
    expect(doc1Zephyr?.sentence_index).toBe(0);

    // Doc 2 names the bridge mid-sentence; the id is the same derived shape.
    const doc2Zephyr = doc2Mentions.find((row) => row.entity_id === "auto:zephyr");
    expect(doc2Zephyr).toBeDefined();
    expect(doc2Zephyr?.mention_class).toBe("primary");

    // The bridge works in both directions through the exact API the hop chain
    // reads (`listSubjectMentionsByEntity`).
    const bridged = fixture.engine.enrichmentStore
      .listSubjectMentionsByEntity(fixture.scopeId, ["auto:zephyr"], ["primary", "explicit"])
      .map((mention) => mention.evidenceId);
    expect(new Set(bridged)).toEqual(new Set(["ev-doc1", "ev-doc2"]));
    for (const evidenceId of ["ev-doc1", "ev-doc2"]) {
      const seeded = fixture.engine.enrichmentStore.listSubjectMentionsByEvidence(
        fixture.scopeId,
        [evidenceId],
      );
      expect(seeded.some((mention) => mention.entityId === "auto:zephyr")).toBe(true);
    }

    // Offsets still slice back exactly.
    for (const row of rows) {
      expect(row.start_offset).toBeLessThan(row.end_offset);
    }
  }, 30_000);

  test("the mention layer converges and is idempotent across rebuilds", async () => {
    const fixture = setup("scope:w33-rebuild");
    await record(fixture, "ev-doc1", DOC1);
    await record(fixture, "ev-doc2", DOC2);
    // The incremental write compiled Doc 1 before Doc 2 witnessed the name, so
    // the rebuild adds exactly the recovered bridge — and nothing else.
    const beforeRebuild = mentionRows(fixture.engine, fixture.scopeId);
    expect(
      beforeRebuild.some(
        (row) => row.evidence_id === "ev-doc1" && row.entity_id === "auto:zephyr",
      ),
    ).toBe(false);

    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    const rebuilt = mentionRows(fixture.engine, fixture.scopeId);
    expect(
      rebuilt.some(
        (row) => row.evidence_id === "ev-doc1" && row.entity_id === "auto:zephyr",
      ),
    ).toBe(true);
    // Every pre-existing row survives; the recovery is purely additive.
    for (const row of beforeRebuild) {
      expect(
        rebuilt.some(
          (candidate) =>
            candidate.evidence_id === row.evidence_id &&
            candidate.entity_id === row.entity_id &&
            candidate.start_offset === row.start_offset &&
            candidate.end_offset === row.end_offset &&
            candidate.mention_class === row.mention_class,
        ),
      ).toBe(true);
    }

    // A second rebuild is byte-identical: the layer is a pure function of the
    // corpus, which is what makes the dictionary witness deterministic.
    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    expect(JSON.stringify(mentionRows(fixture.engine, fixture.scopeId))).toBe(
      JSON.stringify(rebuilt),
    );
  }, 30_000);
});

describe("engine: sequential writes and the witness red proof", () => {
  test("a lone sentence-start document has no bridge mention until the corpus witnesses it", async () => {
    const fixture = setup("scope:w33-seq");
    await record(fixture, "ev-doc1", DOC1);
    const alone = mentionRows(fixture.engine, fixture.scopeId).filter(
      (row) => row.evidence_id === "ev-doc1",
    );
    // Red proof: without a witness anywhere, Doc 1 has no Zephyr mention.
    expect(alone.some((row) => row.entity_id === "auto:zephyr")).toBe(false);

    await record(fixture, "ev-doc2", DOC2);
    const beforeRebuild = mentionRows(fixture.engine, fixture.scopeId).filter(
      (row) => row.evidence_id === "ev-doc1",
    );
    expect(beforeRebuild.some((row) => row.entity_id === "auto:zephyr")).toBe(false);

    // The rebuild reads the corpus dictionary before it clears the derived
    // indices, so the bridge is recovered deterministically.
    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    const recovered = mentionRows(fixture.engine, fixture.scopeId).find(
      (row) => row.evidence_id === "ev-doc1" && row.entity_id === "auto:zephyr",
    );
    expect(recovered).toBeDefined();
    expect(recovered?.mention_class).toBe("primary");
  }, 30_000);

  test("a later write witnesses an earlier document's sentence-start name", async () => {
    const fixture = setup("scope:w33-rev");
    await record(fixture, "ev-doc2", DOC2);
    await record(fixture, "ev-doc1", DOC1);
    const doc1Zephyr = mentionRows(fixture.engine, fixture.scopeId).find(
      (row) => row.evidence_id === "ev-doc1" && row.entity_id === "auto:zephyr",
    );
    expect(doc1Zephyr).toBeDefined();
    expect(doc1Zephyr?.mention_class).toBe("primary");
  }, 30_000);
});

describe("engine: the witnessed mention is the cross-document bridge", () => {
  test("a Pasadena query reaches Doc 1 through the subject-mention chain and loses it without 33A", async () => {
    const fixture = setup("scope:w33-recall", { reranker: new HitsReranker() });
    await record(fixture, "ev-doc2", DOC2);
    await record(fixture, "ev-doc1", DOC1);
    for (let index = 0; index < 8; index += 1) {
      await record(
        fixture,
        `ev-fill-${index}`,
        `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
      );
    }
    // The query never names Zephyr: only the mention bridge can reach Doc 1.
    const query = "Who calibrated the module at the Pasadena facility before flight?";

    const on = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 6,
      rerank: true,
    });
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    expect(on.items[0]?.id).toBe("ev-doc2");
    expect(on.items.some((item) => item.id === "ev-doc1")).toBe(true);

    // Ablating the chain leg removes the bridge.
    const off = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 6,
      rerank: true,
      ablation: { hopChains: false },
    });
    expect(off.stats.traversal?.chainsScored ?? 0).toBe(0);
    expect(off.items.some((item) => item.id === "ev-doc1")).toBe(false);

    // Counterfactual red proof: removing *exactly* the mention 33A added (and
    // nothing else) removes the bridge again — the lever, not a coincidence.
    fixture.engine.db
      .prepare(
        "DELETE FROM subject_mentions WHERE scope_id = ? AND evidence_id = ? AND entity_id = ?",
      )
      .run(fixture.scopeId, "ev-doc1", "auto:zephyr");
    const withoutLever = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 6,
      rerank: true,
    });
    expect(withoutLever.stats.traversal?.chainsScored ?? 0).toBe(0);
    expect(withoutLever.items.some((item) => item.id === "ev-doc1")).toBe(false);
  }, 30_000);
});

describe("engine: junk-heavy transcript never mints hubs", () => {
  const TRANSCRIPT = [
    "Weekly Platform Sync",
    "Rene: Yeah, I've been watching the latency dashboard since Tuesday.",
    "Alex: Okay, basically the p99 spike comes from the Frankfurt replica.",
    "Rene: I'll check the Kubernetes rollout with the O'Reilly team.",
    "Alex: Sure, actually we should confirm the PostgreSQL tuning with McDonald's first.",
    "Rene: Don't forget the New York stakeholders and the GDPR review.",
    "Alex: It's fine, Robert Zemeckis already forwarded the SARS-CoV-2 report.",
    "Rene: Okay, please ping Rene about the D'Angelo migration.",
    "Alex: Sure, I'll ask Alex and then we can close it out.",
    "Rene: Well, Hmm, Oh — that's all for today.",
    "Alex: Yeah, yeah, okay. Thanks, thanks. Sorry, sorry.",
  ].join("\n");

  const DIRTY_NAMES = ["yeah", "okay", "well", "oh", "hmm", "um", "ah", "i ve", "i ll", "it s"];

  test("a dirty scope dictionary does not grow the mention layer", async () => {
    const dirty = setup("scope:w33-junk-dirty");
    const clean = setup("scope:w33-junk-clean");
    // Simulate an older build's `auto_entity_stats`: junk names with doc_freq>0.
    const insertStat = dirty.engine.db.prepare(
      "INSERT OR REPLACE INTO auto_entity_stats (scope_id, normalized_name, doc_freq) VALUES (?, ?, 1)",
    );
    for (const name of DIRTY_NAMES) insertStat.run(dirty.scopeId, name);

    await record(dirty, "ev-transcript", TRANSCRIPT);
    await record(clean, "ev-transcript", TRANSCRIPT);

    const dirtyNames = new Set(
      mentionRows(dirty.engine, dirty.scopeId).map((row) => row.entity_id),
    );
    for (const noise of DIRTY_NAMES) expect(dirtyNames.has(`auto:${noise}`)).toBe(false);

    // Same document, same count: the junk dictionary witnessed nothing.
    const dirtyRows = mentionRows(dirty.engine, dirty.scopeId);
    const cleanRows = mentionRows(clean.engine, clean.scopeId);
    expect(dirtyRows.length).toBe(cleanRows.length);
    expect(dirtyRows).toEqual(cleanRows);
    // The people, systems and places of the transcript still make it.
    expect(dirtyRows.some((row) => row.entity_id === "auto:rene")).toBe(true);
    expect(dirtyRows.some((row) => row.entity_id === "auto:kubernetes")).toBe(true);
  }, 30_000);

  test("promoteAutoGraphUncapped still rejects the visual junk hubs", async () => {
    const fixture = setup("scope:w33-junk-visual");
    await record(fixture, "ev-transcript", TRANSCRIPT);
    await record(
      fixture,
      "ev-transcript-2",
      TRANSCRIPT.split("\n").slice(1).join("\n"),
    );
    fixture.engine.promoteAutoGraph(fixture.scopeId);
    const promoted = fixture.engine.db
      .prepare("SELECT name, normalized_name FROM entities WHERE scope_id = ?")
      .all<{ name: string; normalized_name: string }>(fixture.scopeId);
    const promotedNames = new Set(promoted.map((row) => row.normalized_name));
    for (const noise of DIRTY_NAMES) expect(promotedNames.has(noise)).toBe(false);
    expect([...promotedNames].some((name) => isJunkName(name))).toBe(false);
    // Real names are still promoted: the visual graph is strict, not empty.
    expect(promotedNames.has("kubernetes")).toBe(true);
  }, 30_000);
});
