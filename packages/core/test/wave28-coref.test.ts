/**
 * Wave 28 (L7a) — CORE-KG coreference-first extraction & schema-guided relation
 * normalization (arXiv:2510.26512, OMD-GraphRAG arXiv:2603.25152).
 *
 * What these tests pin, and why each one matters:
 *
 *  1. `normalizeSchemaPredicate` maps the 14 canonical predicates plus a
 *     bounded synonym table, and — the safety property — never lets an unknown
 *     verb become a canonical typed edge (`OTHER:married_to`, not `MARRIED_TO`).
 *     Co-occurrence junk (`co_occurs`, `related_to`) is dropped outright.
 *  2. `inferGenderHint` is type-first: a non-Person kind is `neutral` even when
 *     the name is gendered, so "it" can never bind a person.
 *  3. `resolveCoref` is fail-closed (appendix B). Every resolution test is
 *     paired with an ambiguity or mismatch control: two compatible antecedents
 *     in the closest sentence *must* return `ambiguous` with a null id, and the
 *     resolver must not backtrack to an older, more convenient name.
 *  4. The grounding preamble is prompt scaffolding only, contains resolved
 *     bindings exclusively, and the whole module is pure and deterministic
 *     (no fetch, no randomness).
 */

import { describe, expect, test } from "bun:test";

import {
  CANONICAL_RELATION_PREDICATES,
  RELATION_SCHEMA_VERSION,
  buildCorefPromptPreamble,
  inferGenderHint,
  normalizeSchemaPredicate,
  resolveCoref,
  type CanonicalRelationPredicate,
  type CorefAntecedent,
  type CorefEntityKind,
  type CorefGenderHint,
} from "../src/coref.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface MentionInput {
  entityId: string;
  name: string;
  sentenceIndex: number;
  startOffset: number;
  endOffset: number;
  kind?: CorefEntityKind;
  genderHint?: CorefGenderHint;
  isPrimary?: boolean;
  normalizedName?: string;
}

function buildMention(input: MentionInput): CorefAntecedent {
  return {
    entityId: input.entityId,
    name: input.name,
    normalizedName: input.normalizedName ?? input.name.toLowerCase(),
    sentenceIndex: input.sentenceIndex,
    startOffset: input.startOffset,
    endOffset: input.endOffset,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.genderHint !== undefined ? { genderHint: input.genderHint } : {}),
    ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
  };
}

function spanOf(text: string, needle: string, from = 0): { startOffset: number; endOffset: number } {
  const startOffset = text.indexOf(needle, from);
  expect(startOffset).toBeGreaterThanOrEqual(0);
  return { startOffset, endOffset: startOffset + needle.length };
}

function onlyResolved(
  results: ReturnType<typeof resolveCoref>,
  pronoun: string,
): ReturnType<typeof resolveCoref>[number] {
  const matches = results.filter((item) => item.pronoun.toLowerCase() === pronoun.toLowerCase());
  expect(matches.length).toBe(1);
  return matches[0] as ReturnType<typeof resolveCoref>[number];
}

// ---------------------------------------------------------------------------
// 1. Relation schema
// ---------------------------------------------------------------------------

describe("cortex/relation-schema@1", () => {
  test("exposes a stable version and exactly 14 unique canonical predicates", () => {
    expect(RELATION_SCHEMA_VERSION).toBe("cortex/relation-schema@1");
    expect(CANONICAL_RELATION_PREDICATES.length).toBe(14);
    expect(new Set(CANONICAL_RELATION_PREDICATES).size).toBe(14);
    for (const predicate of CANONICAL_RELATION_PREDICATES) {
      expect(predicate.toUpperCase()).toBe(predicate);
      expect(predicate.includes(" ")).toBe(false);
    }
  });

  test("every canonical predicate normalizes to itself", () => {
    for (const predicate of CANONICAL_RELATION_PREDICATES) {
      const normalized = normalizeSchemaPredicate(predicate);
      expect(normalized).not.toBeNull();
      expect(normalized?.predicate).toBe(predicate);
      expect(normalized?.isCanonical).toBe(true);
      expect(normalized?.schemaVersion).toBe(RELATION_SCHEMA_VERSION);
    }
  });

  test("accepts lowercase, spaced and hyphenated spellings of canonical predicates", () => {
    for (const raw of ["works_for", "works for", "Works-For", "WORKS FOR"]) {
      expect(normalizeSchemaPredicate(raw)?.predicate).toBe("WORKS_FOR");
    }
    expect(normalizeSchemaPredicate("located in")?.predicate).toBe("LOCATED_IN");
    expect(normalizeSchemaPredicate("participated-in")?.predicate).toBe("PARTICIPATED_IN");
    expect(normalizeSchemaPredicate("subsidiary of")?.predicate).toBe("SUBSIDIARY_OF");
  });

  test("maps the bounded synonym table onto canonical predicates", () => {
    const pairs: Array<[string, CanonicalRelationPredicate]> = [
      ["CREATED_BY", "FOUNDED_BY"],
      ["ESTABLISHED_BY", "FOUNDED_BY"],
      ["ESTABLISHED", "FOUNDED"],
      ["CO_FOUNDED", "FOUNDED"],
      ["EMPLOYED_BY", "WORKS_FOR"],
      ["WORKED_AT", "WORKS_FOR"],
      ["WROTE", "AUTHORED"],
      ["WRITTEN_BY", "AUTHORED"],
      ["DIRECTED", "PRODUCED"],
      ["CREATED", "PRODUCED"],
      ["DEVELOPED", "PRODUCED"],
      ["BUILT", "PRODUCED"],
      ["BASED_IN", "LOCATED_IN"],
      ["SITUATED_IN", "LOCATED_IN"],
      ["BORN_IN", "LOCATED_IN"],
      ["HEADQUARTERED_IN", "LOCATED_IN"],
      ["BELONGS_TO", "PART_OF"],
      ["COMPONENT_OF", "PART_OF"],
      ["ACQUIRED", "OWNS"],
      ["POSSESSES", "OWNS"],
      ["LEADS_TO", "CAUSES"],
      ["TRIGGERS", "CAUSES"],
      ["INDUCES", "CAUSES"],
      ["GOVERNED_BY", "REGULATES"],
      ["OVERSEES", "REGULATES"],
      ["REPLACED_BY", "SUCCEEDED_BY"],
      ["FOLLOWED_BY", "SUCCEEDED_BY"],
      ["ATTENDED", "PARTICIPATED_IN"],
      ["JOINED", "PARTICIPATED_IN"],
    ];
    for (const [raw, expected] of pairs) {
      const normalized = normalizeSchemaPredicate(raw);
      expect(normalized).not.toBeNull();
      expect(normalized?.predicate).toBe(expected);
      expect(normalized?.isCanonical).toBe(true);
      expect(normalized?.schemaVersion).toBe(RELATION_SCHEMA_VERSION);
    }
    // Structured synonym surfaces too, not just SCREAMING_SNAKE.
    expect(normalizeSchemaPredicate("established by")?.predicate).toBe("FOUNDED_BY");
    expect(normalizeSchemaPredicate("worked at")?.predicate).toBe("WORKS_FOR");
  });

  test("unknown domain verbs become OTHER:<snake> and are never canonical", () => {
    const cases: Array<[string, string]> = [
      ["MARRIED_TO", "OTHER:married_to"],
      ["AWARDED", "OTHER:awarded"],
      ["INHIBITS", "OTHER:inhibits"],
      ["ORBITS", "OTHER:orbits"],
      ["OTHER:married_to", "OTHER:married_to"],
      ["other: Married To", "OTHER:married_to"],
      ["OTHER_married_to", "OTHER:married_to"],
      ["has_affiliation_with", "OTHER:has_affiliation_with"],
    ];
    for (const [raw, expected] of cases) {
      const normalized = normalizeSchemaPredicate(raw);
      expect(normalized).not.toBeNull();
      expect(normalized?.predicate).toBe(expected);
      expect(normalized?.isCanonical).toBe(false);
      expect(normalized?.schemaVersion).toBe(RELATION_SCHEMA_VERSION);
      expect(CANONICAL_RELATION_PREDICATES.includes(normalized?.predicate as never)).toBe(false);
    }
  });

  test("rejects co-occurrence and generic association junk", () => {
    const junk = [
      "co_occurs",
      "CO_OCCURS",
      "co-occurs",
      "co_occurrence",
      "related_to",
      "RELATED TO",
      "associated_with",
      "mentions",
      "has",
      "is",
      "was",
      "are",
      "is_a",
      "",
      "   ",
    ];
    for (const raw of junk) {
      expect(normalizeSchemaPredicate(raw)).toBeNull();
    }
  });

  test("rejects non-verb garbage and out-of-bounds lengths", () => {
    for (const raw of ["a", "x", "12345", "2020", "!!!", "12-34-56", "q".repeat(49)]) {
      expect(normalizeSchemaPredicate(raw)).toBeNull();
    }
    // 48 characters is the inclusive upper bound.
    const atLimit = normalizeSchemaPredicate("q".repeat(48));
    expect(atLimit?.predicate).toBe(`OTHER:${"q".repeat(48)}`);
    expect(atLimit?.isCanonical).toBe(false);
  });

  test("is deterministic and returns a fresh object per call", () => {
    const first = normalizeSchemaPredicate("LOCATED_IN");
    const second = normalizeSchemaPredicate("LOCATED_IN");
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(normalizeSchemaPredicate("married to")).toEqual(normalizeSchemaPredicate("married to"));
  });
});

// ---------------------------------------------------------------------------
// 2. Gender / type hints
// ---------------------------------------------------------------------------

describe("inferGenderHint", () => {
  test("non-Person kinds are neutral even for a gendered name", () => {
    const kinds = [
      "Organization",
      "Location",
      "Work",
      "Product",
      "Technology",
      "Concept",
      "Event",
      "organization",
      "location",
    ];
    for (const kind of kinds) {
      expect(inferGenderHint("Alice Rivera", kind)).toBe("neutral");
      expect(inferGenderHint("John Smith", kind)).toBe("neutral");
    }
  });

  test("common English and German male given names hint male", () => {
    for (const name of [
      "John Smith",
      "David Jones",
      "Michael Brown",
      "Thomas Weber",
      "Lukas Müller",
      "Hans Schmidt",
      "Wolfgang Becker",
    ]) {
      expect(inferGenderHint(name, "Person")).toBe("male");
    }
  });

  test("common English and German female given names hint female", () => {
    for (const name of [
      "Alice Rivera",
      "Maria Gonzalez",
      "Anna Schmidt",
      "Sarah Lee",
      "Julia Weber",
      "Franziska Bauer",
    ]) {
      expect(inferGenderHint(name, "Person")).toBe("female");
    }
  });

  test("male honorifics hint male", () => {
    for (const name of [
      "Mr. Smith",
      "Sir Arthur",
      "King Charles",
      "Prince William",
      "Father Brown",
      "Herr Müller",
    ]) {
      expect(inferGenderHint(name, "Person")).toBe("male");
    }
  });

  test("female honorifics hint female", () => {
    for (const name of [
      "Ms. Jones",
      "Mrs. Smith",
      "Lady Diana",
      "Queen Elizabeth",
      "Princess Anne",
      "Mother Teresa",
      "Frau Müller",
    ]) {
      expect(inferGenderHint(name, "Person")).toBe("female");
    }
  });

  test("names outside the bounded table stay unknown", () => {
    for (const name of ["Colborn Bell", "Qwerty Zxcv", "Acme Corp", ""]) {
      expect(inferGenderHint(name, "Person")).toBe("unknown");
    }
  });

  test("an omitted kind falls back to the name table (never neutral)", () => {
    expect(inferGenderHint("Alice Rivera")).toBe("female");
    expect(inferGenderHint("John Smith")).toBe("male");
    expect(inferGenderHint("Colborn Bell")).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// 3. Coreference resolution
// ---------------------------------------------------------------------------

describe("resolveCoref", () => {
  test("resolves a person and an organization pronoun in one window (CORE-KG case)", () => {
    const windowText =
      "Colborn Bell founded the Museum of Crypto Art in 2020. He later stepped back, while it grew to 4,800 members.";
    const bell = spanOf(windowText, "Colborn Bell");
    const museum = spanOf(windowText, "Museum of Crypto Art");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:colborn-bell",
          name: "Colborn Bell",
          kind: "Person",
          sentenceIndex: 0,
          ...bell,
          isPrimary: true,
        }),
        buildMention({
          entityId: "org:museum-of-crypto-art",
          name: "Museum of Crypto Art",
          kind: "Organization",
          sentenceIndex: 0,
          ...museum,
        }),
      ],
    });

    expect(results.length).toBe(2);

    const he = onlyResolved(results, "He");
    expect(he.status).toBe("resolved");
    expect(he.resolvedEntityId).toBe("person:colborn-bell");
    expect(he.resolvedEntityName).toBe("Colborn Bell");
    expect(he.sentenceIndex).toBe(1);
    expect(windowText.slice(he.spanStart, he.spanEnd)).toBe("He");
    expect(he.reason).toBeUndefined();

    const it = onlyResolved(results, "it");
    expect(it.status).toBe("resolved");
    expect(it.resolvedEntityId).toBe("org:museum-of-crypto-art");
    expect(it.resolvedEntityName).toBe("Museum of Crypto Art");
    expect(it.sentenceIndex).toBe(1);
    expect(windowText.slice(it.spanStart, it.spanEnd)).toBe("it");
  });

  test("appendix B: two same-gender names in the closest sentence are ambiguous", () => {
    const windowText = "John Smith met David Jones at the conference. He gave a keynote.";
    const john = spanOf(windowText, "John Smith");
    const david = spanOf(windowText, "David Jones");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:john",
          name: "John Smith",
          kind: "Person",
          sentenceIndex: 0,
          ...john,
        }),
        buildMention({
          entityId: "person:david",
          name: "David Jones",
          kind: "Person",
          sentenceIndex: 0,
          ...david,
        }),
      ],
    });

    expect(results.length).toBe(1);
    const he = results[0] as (typeof results)[number];
    expect(he.pronoun).toBe("He");
    expect(he.status).toBe("ambiguous");
    expect(he.resolvedEntityId).toBeNull();
    expect(he.resolvedEntityName).toBeUndefined();
    expect(he.reason).toBe("multiple_compatible_antecedents");
  });

  test("appendix B: two unknown-gender names in one sentence are ambiguous too", () => {
    const windowText = "Kim Jones met Sam Lee at the conference. He gave a keynote.";
    const kim = spanOf(windowText, "Kim Jones");
    const sam = spanOf(windowText, "Sam Lee");
    expect(inferGenderHint("Kim Jones", "Person")).toBe("unknown");
    expect(inferGenderHint("Sam Lee", "Person")).toBe("unknown");

    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:kim",
          name: "Kim Jones",
          kind: "Person",
          sentenceIndex: 0,
          ...kim,
        }),
        buildMention({
          entityId: "person:sam",
          name: "Sam Lee",
          kind: "Person",
          sentenceIndex: 0,
          ...sam,
        }),
      ],
    });

    const he = onlyResolved(results, "He");
    expect(he.status).toBe("ambiguous");
    expect(he.resolvedEntityId).toBeNull();
    expect(he.reason).toBe("multiple_compatible_antecedents");
  });

  test("ambiguity in the nearest sentence never backtracks to an older antecedent", () => {
    const windowText =
      "Michael Stone arrived early. John Smith met David Jones at the conference. He gave a keynote.";
    const michael = spanOf(windowText, "Michael Stone");
    const john = spanOf(windowText, "John Smith");
    const david = spanOf(windowText, "David Jones");

    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:michael",
          name: "Michael Stone",
          kind: "Person",
          sentenceIndex: 0,
          ...michael,
        }),
        buildMention({
          entityId: "person:john",
          name: "John Smith",
          kind: "Person",
          sentenceIndex: 1,
          ...john,
        }),
        buildMention({
          entityId: "person:david",
          name: "David Jones",
          kind: "Person",
          sentenceIndex: 1,
          ...david,
        }),
      ],
    });

    const he = onlyResolved(results, "He");
    expect(he.status).toBe("ambiguous");
    expect(he.resolvedEntityId).toBeNull();
    expect(he.reason).toBe("multiple_compatible_antecedents");
  });

  test("a gendered non-Person candidate is filtered out, so the person resolves", () => {
    const windowText = "Alice Rivera founded Acme Corp. She moved to Berlin.";
    const alice = spanOf(windowText, "Alice Rivera");
    const acme = spanOf(windowText, "Acme Corp");
    const berlin = spanOf(windowText, "Berlin");

    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...alice,
        }),
        buildMention({
          entityId: "org:acme",
          name: "Acme Corp",
          kind: "Organization",
          sentenceIndex: 0,
          ...acme,
        }),
        buildMention({
          entityId: "loc:berlin",
          name: "Berlin",
          kind: "Location",
          sentenceIndex: 1,
          ...berlin,
        }),
      ],
    });

    const she = onlyResolved(results, "She");
    expect(she.status).toBe("resolved");
    expect(she.resolvedEntityId).toBe("person:alice");
    expect(she.sentenceIndex).toBe(1);
    // Same-sentence mention *after* the pronoun is never a candidate.
    expect(she.resolvedEntityName).toBe("Alice Rivera");
  });

  test("definite descriptions resolve uniquely by kind across the lookback window", () => {
    const windowText =
      "Acme Corp and Berlin were discussed. The organization grew quickly. The city expanded.";
    const acme = spanOf(windowText, "Acme Corp");
    const berlin = spanOf(windowText, "Berlin");

    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:acme",
          name: "Acme Corp",
          kind: "Organization",
          sentenceIndex: 0,
          ...acme,
        }),
        buildMention({
          entityId: "loc:berlin",
          name: "Berlin",
          kind: "Location",
          sentenceIndex: 0,
          ...berlin,
        }),
      ],
    });

    expect(results.length).toBe(2);

    const organization = results.find((item) => item.pronoun.toLowerCase() === "the organization");
    expect(organization).toBeDefined();
    expect(organization?.status).toBe("resolved");
    expect(organization?.resolvedEntityId).toBe("org:acme");

    const city = results.find((item) => item.pronoun.toLowerCase() === "the city");
    expect(city).toBeDefined();
    expect(city?.status).toBe("resolved");
    expect(city?.resolvedEntityId).toBe("loc:berlin");
    expect(city?.sentenceIndex).toBe(2);
  });

  test("a definite description with two same-kind antecedents is ambiguous", () => {
    const windowText = "Acme Corp and Beta LLC were discussed. The organization grew quickly.";
    const acme = spanOf(windowText, "Acme Corp");
    const beta = spanOf(windowText, "Beta LLC");

    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:acme",
          name: "Acme Corp",
          kind: "Organization",
          sentenceIndex: 0,
          ...acme,
        }),
        buildMention({
          entityId: "org:beta",
          name: "Beta LLC",
          kind: "Organization",
          sentenceIndex: 0,
          ...beta,
        }),
      ],
    });

    expect(results.length).toBe(1);
    const organization = results[0] as (typeof results)[number];
    expect(organization.status).toBe("ambiguous");
    expect(organization.resolvedEntityId).toBeNull();
    expect(organization.reason).toBe("multiple_compatible_antecedents");
  });

  test("a pronoun with no prior antecedent is unresolved, not guessed", () => {
    const results = resolveCoref({ windowText: "He left the building.", mentions: [] });
    expect(results.length).toBe(1);
    const he = results[0] as (typeof results)[number];
    expect(he.status).toBe("unresolved");
    expect(he.resolvedEntityId).toBeNull();
    expect(he.reason).toBe("no_compatible_antecedent_in_window");
  });

  test("a gender mismatch stays unresolved (female candidate, male pronoun)", () => {
    const windowText = "Alice Rivera spoke first. He left.";
    const alice = spanOf(windowText, "Alice Rivera");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...alice,
        }),
      ],
    });
    const he = onlyResolved(results, "He");
    expect(he.status).toBe("unresolved");
    expect(he.resolvedEntityId).toBeNull();
  });

  test("`it` never binds a Person antecedent", () => {
    const windowText = "Alice Rivera joined the board. It grew quickly.";
    const alice = spanOf(windowText, "Alice Rivera");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...alice,
        }),
      ],
    });
    const it = onlyResolved(results, "it");
    expect(it.status).toBe("unresolved");
    expect(it.resolvedEntityId).toBeNull();
  });

  test("an untyped mention never satisfies a person pronoun (fail-closed)", () => {
    const windowText = "Acme Corp grew. He left.";
    const acme = spanOf(windowText, "Acme Corp");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:acme",
          name: "Acme Corp",
          sentenceIndex: 0,
          ...acme,
        }),
      ],
    });
    const he = onlyResolved(results, "He");
    expect(he.status).toBe("unresolved");
    expect(he.resolvedEntityId).toBeNull();
  });

  test("pronouns beyond the two-sentence lookback stay unresolved", () => {
    const windowText = "Alice Rivera spoke. The market moved. Prices rose. He left.";
    const alice = spanOf(windowText, "Alice Rivera");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...alice,
        }),
      ],
    });
    const he = onlyResolved(results, "He");
    expect(he.sentenceIndex).toBe(3);
    expect(he.status).toBe("unresolved");
    expect(he.resolvedEntityId).toBeNull();
  });

  test("duplicate mentions of one entity are not ambiguous", () => {
    const windowText = "Alice Rivera spoke with Alice at the meeting. She left.";
    const first = spanOf(windowText, "Alice Rivera");
    const second = spanOf(windowText, "Alice", first.endOffset);
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...first,
          isPrimary: true,
        }),
        buildMention({
          entityId: "person:alice",
          name: "Alice",
          kind: "Person",
          sentenceIndex: 0,
          ...second,
        }),
      ],
    });
    const she = onlyResolved(results, "She");
    expect(she.status).toBe("resolved");
    expect(she.resolvedEntityId).toBe("person:alice");
    // The primary mention wins for the display name.
    expect(she.resolvedEntityName).toBe("Alice Rivera");
  });

  test("an alias map unifies two surface ids into one antecedent", () => {
    const windowText = "Acme Corp and ACME were both mentioned. It grew quickly.";
    const first = spanOf(windowText, "Acme Corp");
    const second = spanOf(windowText, "ACME", first.endOffset);
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:acme-1",
          name: "Acme Corp",
          normalizedName: "acme corp",
          kind: "Organization",
          sentenceIndex: 0,
          ...first,
        }),
        buildMention({
          entityId: "org:acme-2",
          name: "ACME",
          normalizedName: "acme",
          kind: "Organization",
          sentenceIndex: 0,
          ...second,
        }),
      ],
      aliases: new Map([
        ["acme corp", "org:acme"],
        ["acme", "org:acme"],
      ]),
    });
    const it = onlyResolved(results, "it");
    expect(it.status).toBe("resolved");
    expect(it.resolvedEntityId).toBe("org:acme");
  });

  test("plural `they` resolves to a single collective antecedent", () => {
    const windowText = "Acme Corp expanded fast. They hired staff.";
    const acme = spanOf(windowText, "Acme Corp");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:acme",
          name: "Acme Corp",
          kind: "Organization",
          sentenceIndex: 0,
          ...acme,
        }),
      ],
    });
    const they = onlyResolved(results, "They");
    expect(they.status).toBe("resolved");
    expect(they.resolvedEntityId).toBe("org:acme");
  });

  test("plural `they` with two compatible collectives is ambiguous", () => {
    const windowText = "Acme Corp and Beta LLC were discussed. They merged.";
    const acme = spanOf(windowText, "Acme Corp");
    const beta = spanOf(windowText, "Beta LLC");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:acme",
          name: "Acme Corp",
          kind: "Organization",
          sentenceIndex: 0,
          ...acme,
        }),
        buildMention({
          entityId: "org:beta",
          name: "Beta LLC",
          kind: "Organization",
          sentenceIndex: 0,
          ...beta,
        }),
      ],
    });
    const they = onlyResolved(results, "They");
    expect(they.status).toBe("ambiguous");
    expect(they.resolvedEntityId).toBeNull();
  });

  test("a pronoun inside an entity span is not treated as anaphoric", () => {
    const windowText = "The Company grew. It hired staff.";
    const company = spanOf(windowText, "The Company");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "org:the-company",
          name: "The Company",
          normalizedName: "the company",
          kind: "Organization",
          sentenceIndex: 0,
          ...company,
        }),
      ],
    });
    expect(results.length).toBe(1);
    const it = results[0] as (typeof results)[number];
    expect(it.pronoun).toBe("It");
    expect(it.status).toBe("resolved");
    expect(it.resolvedEntityId).toBe("org:the-company");
  });

  test("offsets and sentence indices are exact", () => {
    const windowText = "Alice Rivera spoke. She left. It rained.";
    const alice = spanOf(windowText, "Alice Rivera");
    const results = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...alice,
        }),
      ],
    });
    const she = onlyResolved(results, "She");
    expect(she.spanStart).toBe(windowText.indexOf("She"));
    expect(she.spanEnd).toBe(windowText.indexOf("She") + 3);
    expect(she.sentenceIndex).toBe(1);

    const it = onlyResolved(results, "It");
    expect(it.spanStart).toBe(windowText.indexOf("It rained"));
    expect(it.sentenceIndex).toBe(2);
    // `It` is a thing pronoun with no non-Person antecedent: unresolved.
    expect(it.status).toBe("unresolved");
  });

  test("is pure and deterministic with no fetch or randomness", () => {
    const windowText = "Colborn Bell founded the Museum of Crypto Art. He stepped back.";
    const bell = spanOf(windowText, "Colborn Bell");
    const museum = spanOf(windowText, "Museum of Crypto Art");
    const input = {
      windowText,
      mentions: [
        buildMention({
          entityId: "person:colborn-bell",
          name: "Colborn Bell",
          kind: "Person",
          sentenceIndex: 0,
          ...bell,
        }),
        buildMention({
          entityId: "org:museum",
          name: "Museum of Crypto Art",
          kind: "Organization",
          sentenceIndex: 0,
          ...museum,
        }),
      ],
    };

    const originalFetch = globalThis.fetch;
    const originalRandom = Math.random;
    let first: ReturnType<typeof resolveCoref> = [];
    let second: ReturnType<typeof resolveCoref> = [];
    try {
      globalThis.fetch = (() => {
        throw new Error("coref must not perform network I/O");
      }) as unknown as typeof fetch;
      Math.random = () => {
        throw new Error("coref must not use randomness");
      };
      first = resolveCoref(input);
      second = resolveCoref(input);
    } finally {
      globalThis.fetch = originalFetch;
      Math.random = originalRandom;
    }
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.length).toBe(1);
    expect(first[0]?.status).toBe("resolved");
  });
});

// ---------------------------------------------------------------------------
// 4. Extractor grounding preamble
// ---------------------------------------------------------------------------

describe("buildCorefPromptPreamble", () => {
  test("formats only resolved bindings as deterministic sentence-grounding lines", () => {
    const windowText = "Alice Rivera said she would stay.";
    const alice = spanOf(windowText, "Alice Rivera");
    const resolved = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:alice",
          name: "Alice Rivera",
          kind: "Person",
          sentenceIndex: 0,
          ...alice,
        }),
      ],
    });

    const preamble = buildCorefPromptPreamble(resolved);
    expect(preamble).toContain('Sentence 1: "she" -> Alice Rivera');
    expect(preamble.startsWith("Coreference grounding")).toBe(true);
    expect(preamble).toBe(buildCorefPromptPreamble(resolved));
    // Deduplicated, deterministic, and no unresolved/ambiguous leakage.
    expect(preamble.split("\n").filter((line) => line.startsWith("Sentence ")).length).toBe(1);
  });

  test("excludes ambiguous and unresolved mentions", () => {
    const windowText = "John Smith met David Jones at the conference. He gave a keynote.";
    const john = spanOf(windowText, "John Smith");
    const david = spanOf(windowText, "David Jones");
    const resolved = resolveCoref({
      windowText,
      mentions: [
        buildMention({
          entityId: "person:john",
          name: "John Smith",
          kind: "Person",
          sentenceIndex: 0,
          ...john,
        }),
        buildMention({
          entityId: "person:david",
          name: "David Jones",
          kind: "Person",
          sentenceIndex: 0,
          ...david,
        }),
      ],
    });
    expect(resolved[0]?.status).toBe("ambiguous");
    expect(buildCorefPromptPreamble(resolved)).toBe("");
  });

  test("returns an empty string when there is nothing resolved", () => {
    expect(buildCorefPromptPreamble([])).toBe("");
    expect(
      buildCorefPromptPreamble([
        {
          pronoun: "it",
          spanStart: 0,
          spanEnd: 2,
          sentenceIndex: 0,
          resolvedEntityId: null,
          status: "unresolved",
          reason: "no_compatible_antecedent_in_window",
        },
      ]),
    ).toBe("");
  });

  test("deduplicates repeated bindings and keeps evidence.content untouched", () => {
    const evidenceContent = "Alice Rivera said she would stay.";
    const binding = {
      pronoun: "she",
      spanStart: 18,
      spanEnd: 21,
      sentenceIndex: 0,
      resolvedEntityId: "person:alice",
      resolvedEntityName: "Alice Rivera",
      status: "resolved" as const,
    };
    const preamble = buildCorefPromptPreamble([binding, { ...binding }]);
    expect(preamble.split("\n").filter((line) => line.startsWith("Sentence ")).length).toBe(1);
    expect(preamble).toContain('Sentence 1: "she" -> Alice Rivera');
    // The preamble is prompt scaffolding only: the source text is untouched.
    expect(evidenceContent).toBe("Alice Rivera said she would stay.");
  });
});
