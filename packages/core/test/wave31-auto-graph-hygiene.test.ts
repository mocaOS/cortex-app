/**
 * Wave 31K-1 — Auto-KG hygiene on a real meeting corpus.
 *
 * Live production corpus (1,615 meeting transcripts & documents) exposed the
 * zero-LLM extractor's worst failure mode: `"Yeah"` was the top-degree hub
 * (1,359 relations across 1,116 documents), followed by `"I've"`, `"I'll"`,
 * `"It's"`, `"Okay"`, `"Sure"`, `"Actually"` and `"Basically"`.
 *
 * Three root causes are pinned here:
 *
 * 1. contractions (`I've` → `"i ve"`) passed `isStopEntity()` because `ve`,
 *    `ll`, `re`, `m`, `d`, `t` are not retrieval stopwords;
 * 2. the dialog-noise pass only ran for `User:` / `Assistant:` transcripts, so
 *    real meetings (`Rene:`, `Alex:`, `[00:12]`) never got it;
 * 3. the sentence-initial single-word heuristic kept a word whenever it
 *    recurred *in lowercase* anywhere — the exact opposite of a proper-noun
 *    signal.
 *
 * The tests are black-box over `extractAutoEntities()` plus
 * `isNoiseAutoEntity()` — the exported gate Auto-KG promotion applies to
 * stored `auto_entity_stats` names when it rebuilds the visible graph.
 */

import { describe, expect, test } from "bun:test";

import { extractAutoEntities, isNoiseAutoEntity } from "../src/index.ts";

function names(content: string): string[] {
  return extractAutoEntities(content).map((mention) => mention.normalizedName);
}

/** Surface display form of one normalized mention, or `undefined`. */
function displayOf(content: string, normalizedName: string): string | undefined {
  return extractAutoEntities(content).find((mention) => mention.normalizedName === normalizedName)
    ?.displayName;
}

/** Normalized junk that must never become an entity, in any document type. */
const JUNK = [
  "yeah", "yep", "yup", "nope", "nah", "okay", "ok", "alright", "sure", "yes",
  "no", "actually", "basically", "honestly", "literally", "obviously",
  "really", "well", "right", "just", "stuff", "things", "thing",
  // contractions (display-shaped phrases survive normalization as two tokens)
  "i ve", "i ll", "i m", "i d", "it s", "that s", "there s", "what s",
  "don t", "doesn t", "didn t", "won t", "can t", "isn t", "let s", "y all",
  // the dangling clitics themselves
  "ve", "ll", "re", "d", "t",
];

const REAL_ENTITIES = [
  "rene",
  "alex",
  "frankfurt",
  "kubernetes",
  "postgresql",
  "o reilly",
  "mcdonald s",
  "new york",
  "robert zemeckis",
  "sars-cov-2",
  "gdpr",
];

/** A realistic platform-sync transcript: participant names, no chat roles. */
const MEETING_TRANSCRIPT = [
  "Weekly Platform Sync",
  "Rene: Yeah, I've been watching the latency dashboard since Tuesday.",
  "Alex: Okay, basically the p99 spike comes from the Frankfurt replica.",
  "Rene: I'll check the Kubernetes rollout with the O'Reilly team.",
  "Alex: Sure, actually we should confirm the PostgreSQL tuning with McDonald's first.",
  "Rene: Don't forget the New York stakeholders and the GDPR review.",
  "Alex: It's fine, Robert Zemeckis already forwarded the SARS-CoV-2 report.",
  "Rene: Okay, please ping Rene about the D'Angelo migration.",
  "Alex: Sure, I'll ask Alex and then we can close it out.",
].join("\n");

describe("meeting-transcript Auto-KG hygiene", () => {
  test("contractions and fillers never become entities in a real transcript", () => {
    const extracted = names(MEETING_TRANSCRIPT);
    for (const noise of JUNK) {
      expect(extracted).not.toContain(noise);
    }
    // No entity may even pass the promotion gate.
    for (const mention of extractAutoEntities(MEETING_TRANSCRIPT)) {
      expect(isNoiseAutoEntity(mention.displayName)).toBe(false);
      expect(isNoiseAutoEntity(mention.normalizedName)).toBe(false);
    }
  });

  test("the people, places and systems in that transcript are extracted", () => {
    const extracted = names(MEETING_TRANSCRIPT);
    for (const entity of REAL_ENTITIES) {
      expect(extracted).toContain(entity);
    }
  });

  test("timestamped transcripts with no chat roles get the same pass", () => {
    const content = [
      "[00:12] Yeah, I've finished the migration on Kubernetes.",
      "[00:48] Okay, actually PostgreSQL logged two errors.",
      "[01:30] Sure, basically the Frankfurt replica recovered.",
      "[02:05] Don't worry, Alex already checked it.",
    ].join("\n");
    const extracted = names(content);
    for (const noise of ["yeah", "okay", "sure", "actually", "basically", "i ve", "don t"]) {
      expect(extracted).not.toContain(noise);
    }
    for (const entity of ["kubernetes", "postgresql", "frankfurt", "alex"]) {
      expect(extracted).toContain(entity);
    }
  });

  test("repeated name-labelled turns mark a dialogue even without timestamps", () => {
    const content = [
      "Platform Retro",
      "Rene: Yeah, the latency spike came from Frankfurt.",
      "Alex: Okay, but Kubernetes restarted.",
      "Rene: Sure, PostgreSQL handled it.",
      "Alex: Actually, ask Rene about the rollback.",
    ].join("\n");
    const extracted = names(content);
    for (const noise of ["yeah", "okay", "sure", "actually"]) {
      expect(extracted).not.toContain(noise);
    }
    for (const entity of ["rene", "alex", "frankfurt", "kubernetes", "postgresql"]) {
      expect(extracted).toContain(entity);
    }
  });
});

describe("universal single-word filter is not gated on transcript shape", () => {
  test("prose and memos drop the same fillers", () => {
    const content = [
      "Weekly Ops Memo",
      "Yeah, the latency graph looked wrong. Honestly the rollout stalled in Kubernetes.",
      "New York remains on track while Good Friday planning continues.",
      "No Country for Old Men was screened afterwards.",
    ].join("\n");
    const extracted = names(content);
    for (const noise of ["yeah", "honestly", "the", "a"]) {
      expect(extracted).not.toContain(noise);
    }
    for (const entity of ["kubernetes", "new york", "good friday", "no country for old men"]) {
      expect(extracted).toContain(entity);
    }
  });

  test("multi-word names that share a noise token stay intact", () => {
    const extracted = names(
      "The Good Friday rehearsal moved to New York. Well Fargo signed, No Country for Old Men screened.",
    );
    expect(extracted).toContain("new york");
    expect(extracted).toContain("good friday");
    expect(extracted).toContain("well fargo");
    expect(extracted).toContain("no country for old men");
    // …while the bare word is still junk on its own.
    expect(extracted).not.toContain("good");
    expect(extracted).not.toContain("well");
  });

  test("fillers are blocked mid-sentence too, not only via the sentence-start rule", () => {
    const content = [
      "Incident Review",
      "The dashboard was, honestly, completely wrong after the Kubernetes upgrade.",
      "The p99 spike, actually, came from the PostgreSQL replica in Frankfurt.",
      "Basically, the theory does not explain the Aurora cutover.",
      "The latency, however, recovered.",
    ].join("\n");
    const extracted = names(content);
    for (const noise of ["honestly", "actually", "basically", "however"]) {
      expect(extracted).not.toContain(noise);
    }
    for (const entity of ["kubernetes", "postgresql", "frankfurt", "aurora"]) {
      expect(extracted).toContain(entity);
    }
  });
});

describe("multi-word contraction spans", () => {
  test("a span that opens inside a contraction keeps only the proper noun", () => {
    const extracted = names(
      [
        "I've Got to go now.",
        "We're Going to Frankfurt.",
        "Don't Forget the Kubernetes rollout.",
      ].join("\n"),
    );
    expect(extracted).not.toContain("i ve");
    expect(extracted).not.toContain("i ve got");
    expect(extracted).not.toContain("don t");
    expect(extracted).not.toContain("don t forget");
    expect(extracted).not.toContain("don t forget the kubernetes");
    expect(extracted).not.toContain("we re going to frankfurt");
    expect(extracted).toContain("frankfurt");
    expect(extracted).toContain("kubernetes");
  });

  test("isNoiseAutoEntity rejects the whole clause-span shape", () => {
    for (const value of [
      "I've Got", "i ve got", "Don't Forget", "don t forget",
      "We're Going to Frankfurt", "we re going to frankfurt",
      "You're Right", "you re right", "They're Back", "they re back",
      "Can't Wait", "can t wait", "Won't Work", "won t work",
    ]) {
      expect(isNoiseAutoEntity(value)).toBe(true);
    }
  });

  test("apostrophe proper nouns are neither noise nor truncated", () => {
    for (const name of ["O'Reilly", "McDonald's", "Tiffany's", "D'Angelo", "St. John's", "L'Oréal"]) {
      expect(isNoiseAutoEntity(name)).toBe(false);
    }
    const extracted = names(
      [
        "The O'Reilly ledger, McDonald's outlet and Tiffany's archive moved to New York last year.",
        "The report from D'Angelo arrived late.",
      ].join("\n"),
    );
    for (const entity of ["o reilly", "mcdonald s", "tiffany s", "d angelo", "new york"]) {
      expect(extracted).toContain(entity);
    }
  });
});

describe("sentence-initial single-word heuristic", () => {
  test("a common word capitalized only by sentence position is dropped", () => {
    const content = [
      "Deployment Review",
      "Rollout stalled again after the Frankfurt cutover.",
      "The rollout resumed once Aurora signed off.",
      "Frankfurt is cold, but we flew to Frankfurt twice.",
    ].join("\n");
    const extracted = names(content);
    // "Rollout" only ever opens a sentence and recurs in lowercase → prose.
    expect(extracted).not.toContain("rollout");
    // "Aurora" recurs capitalized mid-sentence → a real name.
    expect(extracted).toContain("aurora");
    // "Frankfurt" recurs capitalized mid-sentence → a real name.
    expect(extracted).toContain("frankfurt");
  });

  test("acronyms and hyphenated identifiers survive at a sentence start", () => {
    const extracted = names(
      "GDPR compliance is tracked. SARS-CoV-2 sequencing continued in the lab.",
    );
    expect(extracted).toContain("gdpr");
    expect(extracted).toContain("sars-cov-2");
  });
});

describe("isNoiseAutoEntity", () => {
  test("rejects fillers and contractions in display and normalized form", () => {
    const noise = [
      "Yeah", "yeah", "Okay", "okay", "ok", "Sure", "sure", "Actually",
      "actually", "Basically", "basically", "Well", "well", "Right", "right",
      "I've", "i ve", "I'll", "i ll", "I'm", "i m", "It's", "it s",
      "Don't", "don t", "Doesn't", "doesn t", "Won't", "won t", "Can't",
      "can t", "Let's", "let s", "Y'all", "y all", "That's", "there s",
      "gibt s", "geht s", "ist s", "hab s", "mach s",
      "", "  ",
    ];
    for (const value of noise) {
      expect(isNoiseAutoEntity(value)).toBe(true);
    }
  });

  test("keeps apostrophe names, places, products and multi-word names", () => {
    const real = [
      "O'Reilly", "o reilly", "McDonald's", "mcdonald s", "Tiffany's",
      "D'Angelo", "d angelo", "L'Oréal", "St. John's", "Frankfurt",
      "frankfurt", "Rene", "alex", "New York", "new york", "PostgreSQL",
      "postgresql", "GDPR", "gdpr", "SARS-CoV-2", "sars-cov-2",
      "Robert Zemeckis", "robert zemeckis", "Well Fargo", "Good Friday",
      "No Country for Old Men",
    ];
    for (const value of real) {
      expect(isNoiseAutoEntity(value)).toBe(false);
    }
  });

  test("gates stored auto-graph names the promotion path rebuilt from junk", () => {
    // Exactly the normalized names the live corpus promoted as hubs.
    for (const junk of ["yeah", "i ve", "i ll", "it s", "okay", "sure", "actually", "basically", "ve", "ll", "don t"]) {
      expect(isNoiseAutoEntity(junk)).toBe(true);
    }
    for (const clean of ["rene weber", "frankfurt", "kubernetes", "postgresql", "o reilly", "new york"]) {
      expect(isNoiseAutoEntity(clean)).toBe(false);
    }
  });

  test("rejects German colloquial fillers and elisions in display form", () => {
    for (const value of [
      "Gibt's", "gibt s", "Geht's", "geht s", "Ist's", "Hab's", "Mach's",
      "Ja", "ja", "Nein", "Genau", "genau", "Eigentlich", "eigentlich",
      "Natürlich", "natuerlich", "Irgendwie", "Trotzdem", "Allerdings",
      "Hallo", "Danke", "Bitte", "Klar", "Gut", "Super",
    ]) {
      expect(isNoiseAutoEntity(value)).toBe(true);
    }
    // …while real German names still pass.
    for (const value of ["Frankfurt", "Zürcher Kantonalbank", "Deutsche Bank", "München"]) {
      expect(isNoiseAutoEntity(value)).toBe(false);
    }
  });

  test("German meeting notes drop elisions and fillers but keep the systems", () => {
    const content = [
      "Weekly Sync Notes",
      "Gibt's einen Kubernetes Cluster bei Frankfurt?",
      "Geht's schneller mit PostgreSQL?",
      "Ja, eigentlich schon, natürlich.",
    ].join("\n");
    const extracted = names(content);
    for (const noise of ["gibt s", "geht s", "ja", "eigentlich", "natürlich", "natuerlich"]) {
      expect(extracted).not.toContain(noise);
    }
    for (const entity of ["kubernetes cluster", "postgresql", "frankfurt"]) {
      expect(extracted).toContain(entity);
    }
  });
});

describe("stray surrounding punctuation in display names", () => {
  test("trailing apostrophes are stripped, interior apostrophes are kept", () => {
    expect(displayOf("The Art' collective met in New York.", "art")).toBe("Art");
    expect(displayOf("The NFTs' ledger sold in New York.", "nfts")).toBe("NFTs");
    // Genuine apostrophe names keep their spelling — including the possessive.
    expect(displayOf("O'Reilly", "o reilly")).toBe("O'Reilly");
    expect(displayOf("McDonald's", "mcdonald s")).toBe("McDonald's");
    expect(displayOf("Tiffany's", "tiffany s")).toBe("Tiffany's");
  });

  test("wrapping brackets and trailing bangs are stripped, balanced ones survive", () => {
    expect(displayOf("[Twitter]", "twitter")).toBe("Twitter");
    expect(displayOf("## MOCA LIVE !!!", "moca live")).toBe("MOCA LIVE");
    // A balanced inner parenthetical is part of the title, not stray punctuation.
    expect(displayOf("Mercury (planet)", "mercury planet")).toBe("Mercury (planet)");
  });
});

describe("standalone metadata and calendar headers are universal noise", () => {
  test("isNoiseAutoEntity rejects bare metadata labels, months and weekdays", () => {
    for (const value of [
      "Url", "URL", "url", "Author", "author", "Timestamp", "timestamp",
      "Permalink", "http", "https", "www", "Markdown", "html", "json", "csv", "pdf",
      "April", "april", "August", "august", "January", "December",
      "Montag", "montag", "Sonntag", "Monday", "Friday",
    ]) {
      expect(isNoiseAutoEntity(value)).toBe(true);
    }
    // Multi-word names that share a token stay extractable.
    for (const value of ["May Day", "April Fools", "Black Friday", "August Wilson"]) {
      expect(isNoiseAutoEntity(value)).toBe(false);
    }
  });

  test("extractAutoEntities drops them but keeps the surrounding people", () => {
    const content = [
      "Meeting Notes",
      "Url: https://example.test/notes",
      "Author: Rene Weber",
      "April",
      "August",
    ].join("\n");
    const extracted = names(content);
    for (const noise of ["url", "author", "april", "august"]) {
      expect(extracted).not.toContain(noise);
    }
    expect(extracted).toContain("rene weber");
  });
});
