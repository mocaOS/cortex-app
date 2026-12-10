/**
 * W28-1A — sentence-scoped subject mentions, acronym & demonym canonicalisation.
 *
 * Ontology-RAG (arXiv:2612.05414) contract under test:
 *  - sentence splitting is offset-exact and survives abbreviations/decimals;
 *  - the surface → entity cascade is exact → alias → acronym → demonym and
 *    fails closed on ambiguity;
 *  - mention class follows grammatical position (primary > explicit >
 *    incidental), never frequency;
 *  - the module is pure: no LLM, no fetch, byte-identical on repeat runs.
 */

import { describe, expect, test } from "bun:test";

import { normalizeAutoEntityName } from "../src/auto-graph.ts";
import {
  canonicalizeSurface,
  classifyMention,
  compileSubjectMentions,
  expandDemonymBase,
  matchesAcronym,
  prioritizeMentionBridges,
  splitIntoSentences,
  type KnownEntity,
  type SentenceSpan,
  type SubjectMention,
} from "../src/subject-mentions.ts";

function entity(id: string, name: string, aliases?: string[]): KnownEntity {
  return {
    id,
    name,
    normalizedName: normalizeAutoEntityName(name),
    ...(aliases !== undefined ? { aliases } : {}),
  };
}

const MOCA = entity("ent-moca", "Museum of Crypto Art", ["the Museum"]);
const ALICE = entity("ent-alice", "Alice Weber");
const BERLIN = entity("ent-berlin", "Berlin");
const JAPAN = entity("ent-japan", "Japan");
const KEYNES = entity("ent-keynes", "John Maynard Keynes", ["Keynes"]);

describe("splitIntoSentences", () => {
  test("keeps abbreviation-internal full stops inside one sentence", () => {
    const text = "Dr. Smith arrived. He met Prof. Jones on 3.14 acres.";
    const spans = splitIntoSentences(text);
    expect(spans.map((span) => span.text)).toEqual([
      "Dr. Smith arrived.",
      "He met Prof. Jones on 3.14 acres.",
    ]);
  });

  test("does not split dotted country abbreviations", () => {
    const text = "The U.S. economy grew. Then it slowed.";
    const spans = splitIntoSentences(text);
    expect(spans.map((span) => span.text)).toEqual([
      "The U.S. economy grew.",
      "Then it slowed.",
    ]);
  });

  test("does not split 'et al.', 'e.g.' or 'i.e.'", () => {
    const text = "The survey by Smith et al. covers i.e. the e.g. cases. It ends here.";
    const spans = splitIntoSentences(text);
    expect(spans).toHaveLength(2);
    expect(spans[0]?.text).toBe("The survey by Smith et al. covers i.e. the e.g. cases.");
  });

  test("every span's offsets slice exactly back to its text", () => {
    const text = "Heading\n\nProf. Ada Lovelace wrote notes. She cited 2.5 examples, i.e. two!\nNext line?";
    const spans = splitIntoSentences(text);
    expect(spans.length).toBeGreaterThan(2);
    for (const [position, span] of spans.entries()) {
      expect(span.index).toBe(position);
      expect(text.slice(span.startOffset, span.endOffset)).toBe(span.text);
      expect(span.text.trim()).toBe(span.text);
      expect(span.endOffset).toBeGreaterThan(span.startOffset);
    }
  });

  test("treats markdown headings as their own sentence without shifting offsets", () => {
    const text = "# Museum of Crypto Art\n\nMOCA was founded in 2019.";
    const spans = splitIntoSentences(text);
    expect(spans.map((span) => span.text)).toEqual([
      "# Museum of Crypto Art",
      "MOCA was founded in 2019.",
    ]);
    const heading = spans[0] as SentenceSpan;
    expect(text.slice(heading.startOffset, heading.endOffset)).toBe(heading.text);
  });
});

describe("matchesAcronym", () => {
  test("matches initialisms including interior connectors", () => {
    expect(matchesAcronym("MOCA", "Museum of Crypto Art")).toBe(true);
    expect(matchesAcronym("MCA", "Museum of Crypto Art")).toBe(true);
    expect(matchesAcronym("MIT", "Massachusetts Institute of Technology")).toBe(true);
    expect(matchesAcronym("EU", "European Union")).toBe(true);
  });

  test("never matches a single-token name or a non-initialism", () => {
    expect(matchesAcronym("MOCA", "MOCA")).toBe(false);
    expect(matchesAcronym("XYZ", "Museum of Crypto Art")).toBe(false);
    expect(matchesAcronym("", "Museum of Crypto Art")).toBe(false);
  });

  test("matches clipped prefixes only when they are short or articled", () => {
    expect(matchesAcronym("the Fed", "Federal Reserve")).toBe(true);
    expect(matchesAcronym("Fed", "Federal Reserve")).toBe(true);
    expect(matchesAcronym("Crypto", "Cryptocurrency Alliance")).toBe(false);
  });
});

describe("expandDemonymBase", () => {
  test("recovers irregular place and person stems", () => {
    expect(expandDemonymBase("Berliner")).toContain("berlin");
    expect(expandDemonymBase("Japanese")).toContain("japan");
    expect(expandDemonymBase("Keynesian")).toContain("keynes");
    expect(expandDemonymBase("British")).toContain("britain");
    expect(expandDemonymBase("Viennese")).toContain("vienna");
  });

  test("recovers regular suffix stems and is deduplicated", () => {
    const bases = expandDemonymBase("American");
    expect(bases).toContain("america");
    expect(new Set(bases).size).toBe(bases.length);
    expect(expandDemonymBase("Notademonymatall")).toEqual([]);
  });

  test("only inflects the last word of a multi-word demonym", () => {
    expect(expandDemonymBase("New Yorker")).toContain("new york");
  });
});

describe("canonicalizeSurface — cascade", () => {
  test("resolves exact names and strips leading articles", () => {
    const exact = canonicalizeSurface("Museum of Crypto Art", [MOCA]);
    expect(exact.entityId).toBe("ent-moca");
    expect(exact.matchedVia).toBe("exact");
    expect(exact.canonicalName).toBe("Museum of Crypto Art");

    const articled = canonicalizeSurface("the Museum of Crypto Art", [MOCA]);
    expect(articled.entityId).toBe("ent-moca");
    expect(articled.matchedVia).toBe("exact");
  });

  test("resolves aliases via entity aliases and the caller alias map", () => {
    const declared = canonicalizeSurface("the Museum", [MOCA]);
    expect(declared.entityId).toBe("ent-moca");
    expect(declared.matchedVia).toBe("alias");

    const mapped = canonicalizeSurface("Big Tent", [MOCA], new Map([["big tent", "ent-moca"]]));
    expect(mapped.entityId).toBe("ent-moca");
    expect(mapped.matchedVia).toBe("alias");
  });

  test("resolves acronyms and clipped prefixes to the single owning entity", () => {
    const acronym = canonicalizeSurface("MOCA", [MOCA, ALICE]);
    expect(acronym.entityId).toBe("ent-moca");
    expect(acronym.matchedVia).toBe("acronym");

    const federalReserve = entity("ent-fed", "Federal Reserve");
    const clipped = canonicalizeSurface("the Fed", [federalReserve]);
    expect(clipped.entityId).toBe("ent-fed");
    expect(clipped.matchedVia).toBe("acronym");
  });

  test("resolves demonyms to their base entity", () => {
    const berliner = canonicalizeSurface("Berliner", [BERLIN, JAPAN]);
    expect(berliner.entityId).toBe("ent-berlin");
    expect(berliner.matchedVia).toBe("demonym");

    const japanese = canonicalizeSurface("Japanese", [BERLIN, JAPAN]);
    expect(japanese.entityId).toBe("ent-japan");

    const keynesian = canonicalizeSurface("Keynesian", [KEYNES]);
    expect(keynesian.entityId).toBe("ent-keynes");
    expect(keynesian.matchedVia).toBe("demonym");
  });

  test("fails closed on a shared acronym and resolves when only one is in scope", () => {
    const alpha = entity("ent-alpha", "Alpha Beta Corp");
    const atlantic = entity("ent-atlantic", "Atlantic Bio Center");

    const both = canonicalizeSurface("ABC", [alpha, atlantic]);
    expect(both.entityId).toBeNull();
    expect(both.matchedVia).toBe("ambiguous");
    expect(both.candidateIds).toEqual(["ent-alpha", "ent-atlantic"]);

    const single = canonicalizeSurface("ABC", [alpha]);
    expect(single.entityId).toBe("ent-alpha");
    expect(single.matchedVia).toBe("acronym");
  });

  test("returns unresolved for unknown surfaces", () => {
    const miss = canonicalizeSurface("Zzyzx Holdings", [MOCA]);
    expect(miss).toEqual({ entityId: null, matchedVia: "unresolved" });
  });
});

describe("classifyMention", () => {
  const sentenceOf = (text: string): SentenceSpan => ({
    index: 0,
    text,
    startOffset: 0,
    endOffset: text.length,
  });

  test("title sentences are always primary", () => {
    const span = sentenceOf("Museum of Crypto Art");
    expect(classifyMention(span, 0, 21, MOCA, true)).toBe("primary");
  });

  test("subject position is primary", () => {
    const text = "Museum of Crypto Art was founded in 2019.";
    const span = sentenceOf(text);
    expect(classifyMention(span, 0, 21, MOCA, false)).toBe("primary");
  });

  test("the patient of a relation verb is primary", () => {
    const text = "The museum was founded by Alice Weber in 2019.";
    const span = sentenceOf(text);
    const start = text.indexOf("Alice Weber");
    expect(classifyMention(span, start, start + "Alice Weber".length, ALICE, false)).toBe("primary");
  });

  test("relation arguments are primary wherever they appear", () => {
    const text = "The collection opened in 1990 and its archive lists many works by Berlin.";
    const span = sentenceOf(text);
    const start = text.indexOf("Berlin");
    const args = new Set([BERLIN.normalizedName]);
    expect(classifyMention(span, start, start + "Berlin".length, BERLIN, false, args)).toBe("primary");
  });

  test("a full name elsewhere in the sentence is explicit, not primary", () => {
    const text = "The gallery opened in 1990 and its archive lists many works by the Museum of Crypto Art.";
    const span = sentenceOf(text);
    const start = text.indexOf("Museum");
    expect(
      classifyMention(span, start, start + "Museum of Crypto Art".length, MOCA, false),
    ).toBe("explicit");
  });

  test("prepositional objects and partial forms are incidental", () => {
    const text = "Works by Berliner artists were shown.";
    const span = sentenceOf(text);
    const start = text.indexOf("Berliner");
    expect(classifyMention(span, start, start + "Berliner".length, BERLIN, false)).toBe("incidental");
  });
});

describe("compileSubjectMentions", () => {
  const text = [
    "# Museum of Crypto Art",
    "",
    "The Museum of Crypto Art was founded in 2019.",
    "MOCA was founded by Alice Weber in Berlin.",
    "Works by Berliner artists were shown, and the archive lists many works by Alice Weber.",
    "It later partnered with Japanese collectors.",
  ].join("\n");

  test("produces primary, explicit and incidental mentions in one document", () => {
    const mentions = compileSubjectMentions({
      text,
      title: "Museum of Crypto Art",
      evidenceId: "ev-1",
      entities: [MOCA, ALICE, BERLIN, JAPAN],
    });
    expect(mentions.length).toBeGreaterThan(4);
    expect(mentions.every((mention) => mention.evidenceId === "ev-1")).toBe(true);

    const heading = mentions.find(
      (mention) => mention.sentenceIndex === 0 && mention.entityId === "ent-moca",
    );
    expect(heading?.mentionClass).toBe("primary");

    const subject = mentions.find(
      (mention) => mention.sentenceIndex === 1 && mention.entityId === "ent-moca",
    );
    expect(subject?.mentionClass).toBe("primary");

    const patient = mentions.find(
      (mention) => mention.sentenceIndex === 2 && mention.entityId === "ent-alice",
    );
    expect(patient?.mentionClass).toBe("primary");

    const explicit = mentions.find(
      (mention) => mention.sentenceIndex === 3 && mention.entityId === "ent-alice",
    );
    expect(explicit?.mentionClass).toBe("explicit");

    const incidental = mentions.find(
      (mention) => mention.entityId === "ent-berlin" && mention.matchedVia === "demonym",
    );
    expect(incidental?.mentionClass).toBe("incidental");

    const acronymMention = mentions.find(
      (mention) => mention.matchedVia === "acronym" && mention.entityId === "ent-moca",
    );
    expect(acronymMention?.sentenceIndex).toBe(2);
    expect(acronymMention?.surface).toBe("MOCA");

    const demonym = mentions.find(
      (mention) => mention.matchedVia === "demonym" && mention.entityId === "ent-japan",
    );
    expect(demonym?.surface).toBe("Japanese");
  });

  test("offsets slice back to the surface for body mentions", () => {
    const mentions = compileSubjectMentions({ text, entities: [MOCA, ALICE, BERLIN, JAPAN] });
    for (const mention of mentions) {
      if (mention.sentenceIndex < 0) continue;
      expect(text.slice(mention.startOffset, mention.endOffset)).toBe(mention.surface);
      expect(mention.surface.trim()).toBe(mention.surface);
      expect(mention.surface.length).toBeGreaterThan(1);
    }
  });

  test("scans a supplied title that is not in the body without moving body offsets", () => {
    const body = "MOCA was founded in 2019.";
    const mentions = compileSubjectMentions({
      text: body,
      title: "Museum of Crypto Art",
      entities: [MOCA],
    });
    const titleMention = mentions.find((mention) => mention.sentenceIndex === -1);
    expect(titleMention?.entityId).toBe("ent-moca");
    expect(titleMention?.mentionClass).toBe("primary");
    expect(titleMention?.sentenceText).toBe("Museum of Crypto Art");

    const bodyMention = mentions.find((mention) => mention.sentenceIndex === 0);
    expect(bodyMention?.startOffset).toBe(0);
    expect(body.slice(bodyMention?.startOffset ?? 0, bodyMention?.endOffset ?? 0)).toBe("MOCA");
  });

  test("drops ambiguous acronym mentions entirely (fail closed)", () => {
    const alpha = entity("ent-alpha", "Alpha Beta Corp");
    const atlantic = entity("ent-atlantic", "Atlantic Bio Center");
    const mentions = compileSubjectMentions({
      text: "ABC reported record growth.",
      entities: [alpha, atlantic],
    });
    expect(mentions).toEqual([]);

    const single = compileSubjectMentions({
      text: "ABC reported record growth.",
      entities: [alpha],
    });
    expect(single).toHaveLength(1);
    expect(single[0]?.entityId).toBe("ent-alpha");
    expect(single[0]?.matchedVia).toBe("acronym");
  });

  test("sorts and deduplicates deterministically", () => {
    const mentions = compileSubjectMentions({ text, entities: [MOCA, ALICE, BERLIN, JAPAN] });
    for (let index = 1; index < mentions.length; index += 1) {
      const prev = mentions[index - 1] as SubjectMention;
      const next = mentions[index] as SubjectMention;
      const ordered =
        prev.sentenceIndex < next.sentenceIndex ||
        (prev.sentenceIndex === next.sentenceIndex && prev.startOffset < next.startOffset) ||
        (prev.sentenceIndex === next.sentenceIndex &&
          prev.startOffset === next.startOffset &&
          prev.endOffset > next.endOffset) ||
        (prev.sentenceIndex === next.sentenceIndex &&
          prev.startOffset === next.startOffset &&
          prev.endOffset === next.endOffset &&
          prev.entityId <= next.entityId);
      expect(ordered).toBe(true);
      expect(
        `${prev.sentenceIndex}:${prev.startOffset}:${prev.entityId}` ===
          `${next.sentenceIndex}:${next.startOffset}:${next.entityId}`,
      ).toBe(false);
    }
  });

  test("is byte-identical across identical runs", () => {
    const input = {
      text,
      title: "Museum of Crypto Art",
      entities: [MOCA, ALICE, BERLIN, JAPAN],
    };
    const first = JSON.stringify(compileSubjectMentions(input));
    const second = JSON.stringify(compileSubjectMentions(input));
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
      compileSubjectMentions({ text, entities: [MOCA, ALICE, BERLIN, JAPAN] });
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toBe(0);
  });
});

describe("prioritizeMentionBridges", () => {
  test("keeps primary and explicit ahead of incidental", () => {
    const make = (mentionClass: SubjectMention["mentionClass"], id: string): SubjectMention => ({
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: 1,
      entityId: id,
      surface: "x",
      normalizedSurface: "x",
      mentionClass,
      sentenceText: "x",
      matchedVia: "exact",
    });
    const ordered = prioritizeMentionBridges([
      make("incidental", "i-1"),
      make("explicit", "e-1"),
      make("primary", "p-1"),
      make("incidental", "i-2"),
      make("primary", "p-2"),
    ]);
    expect(ordered.preferred.map((mention) => mention.entityId)).toEqual(["p-1", "p-2", "e-1"]);
    expect(ordered.fallback.map((mention) => mention.entityId)).toEqual(["i-1", "i-2"]);
  });
});
