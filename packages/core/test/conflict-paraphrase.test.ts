/**
 * Wave 34, Slice C — paraphrase-aware conflict hygiene.
 *
 * Live evaluation of two production scopes found that the *same*
 * principal/extractor restating one fact in slightly different words minted a
 * second belief row under the same `claimKey`, which the standing math then
 * reported as `contested`: `569 / 1,338` (43 %) of the conflict groups in one
 * scope were self-paraphrases, not disagreements.
 *
 * The fix has three parts, each tested here:
 *
 *  1. `isNearDuplicateParaphrase()` — a pure, deterministic, zero-LLM test.
 *     Its three safety vetoes (numbers/dates/versions, negation/status
 *     polarity, distinct proper nouns) must *never* collapse a real
 *     contradiction; the positive gate must still fold an ordinary rewrite.
 *  2. B-1 integration — a same-author paraphrase under one claim key attaches
 *     its new evidence roots and quotes to the surviving row instead of
 *     minting a contested duplicate, in both `assertBelief()` and
 *     `assertBeliefBatch()`. Different authors, `contest`, `supersede` and a
 *     pinned `beliefId` must keep minting rows.
 *  3. Encrypted document size — crypto-shredded evidence has `content = NULL`,
 *     so the document listing reported `totalBytes: 0`; each chunk's plaintext
 *     size is now stamped as `metadata.contentBytes` (and into the encrypted
 *     payload), and the listing sums the column across all chunks. A
 *     caller-supplied document-level `metadata.byteLength` still wins.
 *
 * Every positive assertion is paired with a control that would fail if the
 * mechanism were inert.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  isNearDuplicateParaphrase,
  type BeliefRecord,
  type PrincipalKeypair,
  type ScopeKind,
} from "../src/index.ts";
import { assertZeroGenerativeCalls } from "../src/write-invariant.ts";

const NOW = 1_700_000_000_000;

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  clock: ReturnType<typeof makeClock>;
}

function setup(kind: ScopeKind = "private"): Fixture {
  const clock = makeClock();
  const engine = new CortexEngine({ now: clock.now });
  const human = generateKeypair("human:wave34", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: `wave34 ${kind}`, kind }, human);
  return { engine, human, scopeId: scope.id, clock };
}

/** Evidence parents of one belief (the support B-1 must preserve). */
function evidenceParentIds(engine: CortexEngine, beliefId: string): string[] {
  const rows = engine.db
    .prepare(
      "SELECT parent_id FROM derivations WHERE child_id = ? AND parent_type = 'evidence' ORDER BY parent_id",
    )
    .all<{ parent_id: string }>(beliefId);
  return rows.map((row) => row.parent_id);
}

/** Live (not superseded/retracted) rows of one claim key. */
function beliefRows(engine: CortexEngine, scopeId: string, claimKey: string): BeliefRecord[] {
  return engine.listBeliefs(scopeId).filter((belief) => belief.claimKey === claimKey);
}

// ---------------------------------------------------------------------------
// 1. the pure predicate
// ---------------------------------------------------------------------------

describe("isNearDuplicateParaphrase — positive equivalence gate", () => {
  test("collapses the three live MOCA GIF-start-year paraphrases", () => {
    const first =
      "A.L. Crego has been using loops to represent mental images in GIF format since 2014.";
    const second =
      "A.L. Crego has been using loops to represent his own mental images in GIF format since 2014.";
    const third = "A.L. Crego has been using loops in GIF format since 2014.";

    expect(isNearDuplicateParaphrase(first, second)).toBe(true);
    expect(isNearDuplicateParaphrase(first, third)).toBe(true);
    expect(isNearDuplicateParaphrase(third, second)).toBe(true);
    // Symmetric by construction: either stored row may arrive first.
    expect(isNearDuplicateParaphrase(second, first)).toBe(true);
  });

  test("collapses a display-venue restatement (Maple Wingnut style)", () => {
    const a = "Maple Wingnut performed at the Blue Note jazz club in New York.";
    const b = "Maple Wingnut performed at the Blue Note, a jazz club in New York.";
    expect(isNearDuplicateParaphrase(a, b)).toBe(true);
  });

  test("collapses a residence restatement (Adam Basanta style)", () => {
    // Both sides carry the direction word `in` (it is mandatory), so the pair
    // differs only by the added neutral phrase — a plain residence restatement.
    const a = "Adam Basanta lives and works in Montreal.";
    const b = "Adam Basanta lives and works in the city of Montreal.";
    expect(isNearDuplicateParaphrase(a, b)).toBe(true);
  });

  test("tolerates a possessive and a word-order rewrite of the same name", () => {
    const a = "A.L. Crego has been using loops to represent mental images in GIF format since 2014.";
    const b = "A.L. Crego's loops represent mental images in GIF format since 2014.";
    expect(isNearDuplicateParaphrase(a, b)).toBe(true);
  });

  test("collapses an actor/object reordering (installation credit)", () => {
    expect(
      isNearDuplicateParaphrase(
        "The installation was curated by Benjamin Orlow.",
        "Benjamin Orlow curated the installation.",
      ),
    ).toBe(true);
  });

  test("a quoted work title on only one side still vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "Benjamin Orlow curated the installation.",
        "The installation 'A Maple Wingnut' was curated by Benjamin Orlow.",
      ),
    ).toBe(false);
  });

  test("normalises thousands grouping in a number", () => {
    const a = "The archive holds 1,338 loops in GIF format.";
    const b = "The archive holds 1338 loops in GIF format.";
    expect(isNearDuplicateParaphrase(a, b)).toBe(true);
  });

  test("a one-sided relational preposition is still not an asymmetry", () => {
    // The passive reorder drops `by`; the infinitive shortening drops `to`.
    // Only a *differing* pair of relational prepositions vetoes.
    expect(
      isNearDuplicateParaphrase(
        "The installation was curated by Benjamin Orlow.",
        "Benjamin Orlow curated the installation.",
      ),
    ).toBe(true);
    expect(
      isNearDuplicateParaphrase(
        "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        "A.L. Crego has been using loops in GIF format since 2014.",
      ),
    ).toBe(true);
  });

  test("is pure: no network, no clock, stable on replay", () => {
    const a = "A.L. Crego has been using loops to represent mental images in GIF format since 2014.";
    const b = "A.L. Crego has been using loops in GIF format since 2014.";
    const first = assertZeroGenerativeCalls("paraphrase", () => isNearDuplicateParaphrase(a, b));
    expect(first).toBe(true);
    expect(isNearDuplicateParaphrase(a, b)).toBe(true);
    expect(isNearDuplicateParaphrase(a, b)).toBe(first);
  });

  test("never throws on empty or missing input", () => {
    expect(isNearDuplicateParaphrase("", "anything at all in GIF format")).toBe(false);
    expect(isNearDuplicateParaphrase("anything at all", "")).toBe(false);
    expect(isNearDuplicateParaphrase("   ", "   ")).toBe(false);
  });
});

describe("isNearDuplicateParaphrase — safety veto 1: numbers, dates, versions, currency", () => {
  test("a different year vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "The artwork was produced in 2014 using loops and GIF frames.",
        "The artwork was produced in 2015 using loops and GIF frames.",
      ),
    ).toBe(false);
  });

  test("different measurements veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The sample weighed 160 grams in the first trial.",
        "The sample weighed 246 grams in the first trial.",
      ),
    ).toBe(false);
  });

  test("different percentages veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The vendor SLA guarantees 10% uptime credit.",
        "The vendor SLA guarantees 30% uptime credit.",
      ),
    ).toBe(false);
  });

  test("different versions veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "Version v1 introduced the caching layer.",
        "Version v2 introduced the caching layer.",
      ),
    ).toBe(false);
    // ...while the plain spelling of the same version still collapses.
    expect(
      isNearDuplicateParaphrase(
        "Version v1 introduced the caching layer.",
        "Version 1 introduced the caching layer.",
      ),
    ).toBe(true);
  });

  test("different dates veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The document was published on 2024-12-12 by the foundation.",
        "The document was published on 2024-12-13 by the foundation.",
      ),
    ).toBe(false);
  });

  test("a number present on only one side vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "The budget is $55,555 for the gallery year.",
        "The budget is $55,555 for the gallery year and 2 exhibitions.",
      ),
    ).toBe(false);
  });

  test("a decimal comma is never stripped as a thousands separator", () => {
    // German/French decimal comma: 3,5 is not 35.
    expect(
      isNearDuplicateParaphrase(
        "Die Probe wog 3,5 Gramm im ersten Versuch.",
        "Die Probe wog 35 Gramm im ersten Versuch.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Der Anteil beträgt 1,33 Prozent im ersten Versuch.",
        "Der Anteil beträgt 133 Prozent im ersten Versuch.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The vendor SLA guarantees 10,5% uptime credit.",
        "The vendor SLA guarantees 105% uptime credit.",
      ),
    ).toBe(false);
    // The English grouping still normalises, so the same value collapses.
    expect(
      isNearDuplicateParaphrase(
        "The archive holds 1,338 loops in GIF format.",
        "The archive holds 1338 loops in GIF format.",
      ),
    ).toBe(true);
  });
});

describe("isNearDuplicateParaphrase — safety veto 2: polarity and status antonyms", () => {
  test("negated assertions never collapse", () => {
    expect(
      isNearDuplicateParaphrase(
        "The artwork is an interactive art movement installation shown in galleries.",
        "The artwork is not an interactive art movement installation shown in galleries.",
      ),
    ).toBe(false);
  });

  test("enabled vs disabled vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "Access is enabled for every account in the workspace by default.",
        "Access is disabled for every account in the workspace by default.",
      ),
    ).toBe(false);
  });

  test("contraction negation vs positive vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "The endpoint cannot be reached without a token.",
        "The endpoint can be reached with a token.",
      ),
    ).toBe(false);
  });

  test("German negation vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "Das Merkmal ist aktiv und für alle Konten sichtbar.",
        "Das Merkmal ist nicht aktiv und für alle Konten sichtbar.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Das Merkmal ist kein Problem für alle Konten.",
        "Das Merkmal ist ein Problem für alle Konten.",
      ),
    ).toBe(false);
  });

  test("approved vs rejected vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "The funding request was approved by the board this spring.",
        "The funding request was rejected by the board this spring.",
      ),
    ).toBe(false);
  });
});

describe("isNearDuplicateParaphrase — adversarial substitutions never collapse", () => {
  /**
   * The pure-subset gate makes every one-word *value* substitution fail
   * structurally (`|A \ B| >= 1` and `|B \ A| >= 1`), and the mandatory token
   * multiset catches substitutions that hide inside function words
   * (`before`/`after`, `on`/`off`, `may`/`june`). Each pair below is identical
   * except for the one word under test.
   */
  test("temporal and directional function words veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The gallery opened before the exhibition in 2014.",
        "The gallery opened after the exhibition in 2014.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The lighting system stays on during the exhibition.",
        "The lighting system stays off during the exhibition.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Beleuchtung ist an während der Ausstellung.",
        "Die Beleuchtung ist aus während der Ausstellung.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Ausstellung beginnt vor der Eröffnung im Jahr 2014.",
        "Die Ausstellung beginnt nach der Eröffnung im Jahr 2014.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The evidence hardly supports the gallery attribution in 2014.",
        "The evidence supports the gallery attribution in 2014.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The server stays over the quota for every gallery account.",
        "The server stays under the quota for every gallery account.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The reading room is above the archive for every visitor.",
        "The reading room is below the archive for every visitor.",
      ),
    ).toBe(false);
  });

  test("an added exception or condition is never a paraphrase", () => {
    expect(
      isNearDuplicateParaphrase(
        "Every gallery is open to the public on weekdays.",
        "Every gallery is open to the public on weekdays except holidays.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The export runs for every account in the workspace.",
        "The export runs for every account in the workspace when the trial ends.",
      ),
    ).toBe(false);
  });

  test("value and antonym substitutions veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The network connection is fast for every office in the building.",
        "The network connection is slow for every office in the building.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The gallery is open for every visitor during the summer.",
        "The gallery is closed for every visitor during the summer.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Prices increase for every gallery in the district.",
        "Prices decrease for every gallery in the district.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The studio is hot during every summer session.",
        "The studio is cold during every summer session.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The report lacks a section about the gallery finances.",
        "The report has a section about the gallery finances.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The build fails for every deployment on the staging cluster.",
        "The build passes for every deployment on the staging cluster.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The signature is missing from every contract page.",
        "The signature is present from every contract page.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The deployment runs in staging for every gallery release.",
        "The deployment runs in production for every gallery release.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The artist has lived in Montreal since the first exhibition.",
        "The artist has worked in Montreal since the first exhibition.",
      ),
    ).toBe(false);
  });

  test("months veto even when written in lowercase", () => {
    expect(
      isNearDuplicateParaphrase(
        "The exhibition opens in may for every gallery in the district.",
        "The exhibition opens in june for every gallery in the district.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Ausstellung öffnet im Mai für jede Galerie im Bezirk.",
        "Die Ausstellung öffnet im Juni für jede Galerie im Bezirk.",
      ),
    ).toBe(false);
  });

  test("German status antonyms veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "Das Merkmal ist aktiv für alle Konten im Workspace.",
        "Das Merkmal ist inaktiv für alle Konten im Workspace.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Sammlung ist öffentlich für alle Besucher im Haus.",
        "Die Sammlung ist privat für alle Besucher im Haus.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Aussage ist wahr für alle Berichte im Archiv.",
        "Die Aussage ist falsch für alle Berichte im Archiv.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Aussage ist keineswegs sicher für alle Berichte.",
        "Die Aussage ist sicher für alle Berichte.",
      ),
    ).toBe(false);
  });
});

describe("isNearDuplicateParaphrase — bounds, direction, frequency never collapse", () => {
  /**
   * `contentTokens()` drops only grammatical function words, so these
   * value-bearing words are content tokens *and* mandatory veto tokens. A
   * one-sided bound or direction therefore always leaves an exclusive token.
   */
  test("quantifier bounds veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The plan allows no more than 5 seats per gallery.",
        "The plan allows no less than 5 seats per gallery.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The studio has fewer than 5 seats for every workshop.",
        "The studio has more than 5 seats for every workshop.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The tour admits up to 5 visitors at a time.",
        "The tour admits at least 5 visitors at a time.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The tour admits at most 5 visitors at a time.",
        "The tour admits at least 5 visitors at a time.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Die Tour lässt höchstens 5 Gäste gleichzeitig zu.",
        "Die Tour lässt mindestens 5 Gäste gleichzeitig zu.",
      ),
    ).toBe(false);
  });

  test("direction, location and equality words veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The lift goes up to every gallery floor.",
        "The lift goes down to every gallery floor.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Every gallery uses the same lighting profile.",
        "Every gallery uses a different lighting profile.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The archive keeps the originals here for every gallery.",
        "The archive keeps the originals there for every gallery.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The equipment stays in the storage room during the show.",
        "The equipment stays out the storage room during the show.",
      ),
    ).toBe(false);
  });

  test("frequency and temporal state words veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The gallery always opens on Mondays for members.",
        "The gallery often opens on Mondays for members.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The gallery always opens on Mondays for members.",
        "The gallery sometimes opens on Mondays for members.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The exhibition currently runs in the main hall for members.",
        "The exhibition previously runs in the main hall for members.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The archive is currently open for every member.",
        "The archive is open for every member.",
      ),
    ).toBe(false);
  });
});

describe("isNearDuplicateParaphrase — safety veto 3: relational preposition asymmetry", () => {
  /**
   * Relational prepositions are grammatical, so they are dropped from the
   * content-token comparison — but `from` vs `to`, `for` vs `with`,
   * `by` vs `for`, `at` vs `with`, DE `von` vs `zu`, `mit` vs `bei` express
   * opposite directions/relations. Every pair below is identical except for
   * the preposition, so without the veto it would collapse.
   */
  test("opposite directions of travel veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The night train runs from Montreal through the frozen valley every winter.",
        "The night train runs to Montreal through the frozen valley every winter.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The cargo ferry sails from Berlin across the northern sea every summer.",
        "The cargo ferry sails to Berlin across the northern sea every summer.",
      ),
    ).toBe(false);
  });

  test("different relations to the same person veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "Alice works for the studio on the third floor every weekday.",
        "Alice works with the studio on the third floor every weekday.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The exhibition was curated by Alice during the long winter season.",
        "The exhibition was curated for Alice during the long winter season.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "The panel met with Alice in the main gallery on Monday.",
        "The panel met at Alice in the main gallery on Monday.",
      ),
    ).toBe(false);
  });

  test("a shared preposition keeps a passive reorder collapsible", () => {
    // `{by, for}` vs `{for}`: `by` is one-sided (passive reorder), so the two
    // sides are not *mutually* exclusive and the pair still collapses.
    expect(
      isNearDuplicateParaphrase(
        "The installation was curated by Benjamin Orlow for the museum.",
        "Benjamin Orlow curated the installation for the museum.",
      ),
    ).toBe(true);
  });

  test("a reversed directional frame vetoes", () => {
    // Same prepositions (`from`, `to`) and the same two places, only the
    // endpoints are swapped — no token is exclusive, so the endpoint pairing
    // is the only thing that can keep the two directions apart.
    expect(
      isNearDuplicateParaphrase(
        "The night train runs from Montreal to Toronto daily.",
        "The night train runs from Toronto to Montreal daily.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Der Nachtzug fährt von Berlin zu Hamburg täglich.",
        "Der Nachtzug fährt von Hamburg zu Berlin täglich.",
      ),
    ).toBe(false);
  });

  test("German relational asymmetry vetoes", () => {
    expect(
      isNearDuplicateParaphrase(
        "Der Nachtzug fährt von Berlin durch das ganze Tal jeden Winter.",
        "Der Nachtzug fährt zu Berlin durch das ganze Tal jeden Winter.",
      ),
    ).toBe(false);
    expect(
      isNearDuplicateParaphrase(
        "Alice arbeitet mit dem Studio im dritten Stock jeden Werktag.",
        "Alice arbeitet bei dem Studio im dritten Stock jeden Werktag.",
      ),
    ).toBe(false);
    // The contracted forms name the same relation, so this pair still collapses
    // once the rest of the sentence agrees (the veto is asymmetry, not `von`).
    expect(
      isNearDuplicateParaphrase(
        "Der Nachtzug fährt vom Berliner Hauptbahnhof durch das ganze Tal.",
        "Der Nachtzug fährt von Berliner Hauptbahnhof durch das ganze Tal.",
      ),
    ).toBe(true);
  });
});

describe("isNearDuplicateParaphrase — safety veto 4: distinct proper nouns", () => {

  test("different co-panellists veto", () => {
    expect(
      isNearDuplicateParaphrase(
        "The panel was Pablo Rodriguez-Fraile and Colborn Bell.",
        "The panel was Colborn Bell and Rene Schmidt.",
      ),
    ).toBe(false);
  });

  test("different cities veto even when the rest is identical", () => {
    expect(
      isNearDuplicateParaphrase(
        "The artist has been living and working in London since 2010 and shows regularly.",
        "The artist has been living and working in Berlin since 2010 and shows regularly.",
      ),
    ).toBe(false);
  });

  test("different first names veto even when the rest is identical", () => {
    expect(
      isNearDuplicateParaphrase(
        "Alice writes generative art with code and shows it in galleries.",
        "Bob writes generative art with code and shows it in galleries.",
      ),
    ).toBe(false);
  });
});

describe("isNearDuplicateParaphrase — short assertions are never collapsed", () => {
  test("annual vs monthly stays contested", () => {
    expect(isNearDuplicateParaphrase("The report is annual.", "The report is monthly.")).toBe(false);
  });

  test("a three-word colour assertion stays contested", () => {
    expect(isNearDuplicateParaphrase("The primary color is blue.", "The primary color is red.")).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. B-1 integration: sequential assertBelief
// ---------------------------------------------------------------------------

describe("B-1 paraphrase idempotency (sequential assertBelief)", () => {
  test("three self-paraphrases become one memory unit with all roots and quotes", async () => {
    const { engine, human, scopeId, clock } = setup("org");
    const first = await engine.recordEvidence(
      {
        scopeId,
        content: "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        sourceUri: "https://a.example.com/crego",
      },
      human,
    );
    clock.advance(1_000);
    const second = await engine.recordEvidence(
      {
        scopeId,
        content:
          "A.L. Crego has been using loops to represent his own mental images in GIF format since 2014.",
        sourceUri: "https://b.example.org/crego",
      },
      human,
    );
    clock.advance(1_000);
    const third = await engine.recordEvidence(
      {
        scopeId,
        content: "A.L. Crego has been using loops in GIF format since 2014.",
        sourceUri: "https://c.example.net/crego",
      },
      human,
    );

    const claimKey = "a_l_crego#gif_start_year";
    const survivor = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content:
          "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        derivedFrom: [first.id],
        quotes: [
          "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        ],
      },
      human,
    );
    clock.advance(1_000);
    const replay = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content:
          "A.L. Crego has been using loops to represent his own mental images in GIF format since 2014.",
        derivedFrom: [second.id],
        quotes: [
          "A.L. Crego has been using loops to represent his own mental images in GIF format since 2014.",
        ],
      },
      human,
    );
    clock.advance(1_000);
    const replayShort = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "A.L. Crego has been using loops in GIF format since 2014.",
        derivedFrom: [third.id],
        quotes: ["A.L. Crego has been using loops in GIF format since 2014."],
      },
      human,
    );

    // One memory unit, not a contested duplicate.
    expect(replay.id).toBe(survivor.id);
    expect(replayShort.id).toBe(survivor.id);
    const rows = beliefRows(engine, scopeId, claimKey);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.standing).not.toBe("contested");
    // Org scope: three distinct evidence domains corroborate the group.
    expect(rows[0]?.standing).toBe("corroborated");

    // Every evidence root survived on the one row.
    expect(evidenceParentIds(engine, survivor.id)).toEqual(
      [first.id, second.id, third.id].sort(),
    );
    // Every verified quote survived too.
    const quotes = engine.getBelief(survivor.id)?.metadata?.quotes as string[] | undefined;
    expect(Array.isArray(quotes)).toBe(true);
    expect(quotes).toHaveLength(3);
    expect(quotes).toContain("A.L. Crego has been using loops in GIF format since 2014.");
    // The row keeps the bytes its author signed (the first assertion).
    expect(engine.getBelief(survivor.id)?.content).toBe(
      "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
    );
  });

  test("genuine contradictions under one claim key stay contested", async () => {
    const { engine, human, scopeId, clock } = setup();
    const claimKey = "a_l_crego#gif_start_year";
    const evidenceA = await engine.recordEvidence(
      { scopeId, content: "Crego has used loops in GIF format since 2014.", sourceUri: "https://a.example.com/1" },
      human,
    );
    clock.advance(1_000);
    const evidenceB = await engine.recordEvidence(
      { scopeId, content: "Crego has used loops in GIF format since 2015.", sourceUri: "https://b.example.org/2" },
      human,
    );

    const beliefA = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Crego has used loops in GIF format since 2014.",
        derivedFrom: [evidenceA.id],
      },
      human,
    );
    clock.advance(1_000);
    const beliefB = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Crego has used loops in GIF format since 2015.",
        derivedFrom: [evidenceB.id],
      },
      human,
    );

    expect(beliefB.id).not.toBe(beliefA.id);
    const rows = beliefRows(engine, scopeId, claimKey);
    expect(rows).toHaveLength(2);
    expect(engine.getBelief(beliefA.id)?.standing).toBe("contested");
    expect(engine.getBelief(beliefB.id)?.standing).toBe("contested");
  });

  test("different principals still mint separate rows (Sybil accounting unchanged)", async () => {
    const { engine, human, scopeId, clock } = setup("org");
    const curator = generateKeypair("human:wave34-b", "human");
    engine.registerPrincipal(curator);
    const claimKey = "a_l_crego#gif_start_year";
    const evidenceA = await engine.recordEvidence(
      {
        scopeId,
        content: "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        sourceUri: "https://a.example.com/p",
      },
      human,
    );
    const evidenceB = await engine.recordEvidence(
      {
        scopeId,
        content: "A.L. Crego has been using loops in GIF format since 2014.",
        sourceUri: "https://b.example.org/p",
      },
      curator,
    );
    clock.advance(1_000);
    const beliefA = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content:
          "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        derivedFrom: [evidenceA.id],
      },
      human,
    );
    clock.advance(1_000);
    const beliefB = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "A.L. Crego has been using loops in GIF format since 2014.",
        derivedFrom: [evidenceB.id],
      },
      curator,
    );

    expect(beliefB.id).not.toBe(beliefA.id);
    const rows = beliefRows(engine, scopeId, claimKey);
    expect(rows).toHaveLength(2);
    const authors = new Set(rows.map((row) => row.authorPrincipalId));
    expect(authors.size).toBe(2);
  });

  test("an explicit contest never collapses into B-1", async () => {
    const { engine, human, scopeId, clock } = setup();
    const claimKey = "a_maple_wingnut#venue";
    const evidenceA = await engine.recordEvidence(
      {
        scopeId,
        content: "Maple Wingnut performed at the Blue Note jazz club in New York.",
        sourceUri: "https://a.example.com/venue",
      },
      human,
    );
    clock.advance(1_000);
    const evidenceB = await engine.recordEvidence(
      {
        scopeId,
        content: "Maple Wingnut performed at the Blue Note, a jazz club in New York.",
        sourceUri: "https://b.example.org/venue",
      },
      human,
    );
    const beliefA = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Maple Wingnut performed at the Blue Note jazz club in New York.",
        derivedFrom: [evidenceA.id],
      },
      human,
    );
    clock.advance(1_000);
    const beliefB = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Maple Wingnut performed at the Blue Note, a jazz club in New York.",
        derivedFrom: [evidenceB.id],
        operation: "contest",
      },
      human,
    );

    expect(beliefB.id).not.toBe(beliefA.id);
    expect(beliefRows(engine, scopeId, claimKey)).toHaveLength(2);
    expect(engine.getBelief(beliefA.id)?.standing).toBe("contested");
    expect(beliefB.standing).toBe("contested");
  });

  test("an explicit supersede never collapses into B-1", async () => {
    const { engine, human, scopeId, clock } = setup();
    const claimKey = "a_maple_wingnut#venue";
    const evidenceA = await engine.recordEvidence(
      {
        scopeId,
        content: "Maple Wingnut performed at the Blue Note jazz club in New York.",
        sourceUri: "https://a.example.com/venue",
      },
      human,
    );
    const beliefA = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Maple Wingnut performed at the Blue Note jazz club in New York.",
        derivedFrom: [evidenceA.id],
        validAt: NOW,
      },
      human,
    );
    clock.advance(10_000);
    const evidenceB = await engine.recordEvidence(
      {
        scopeId,
        content: "Maple Wingnut performed at the Blue Note, a jazz club in New York.",
        sourceUri: "https://b.example.org/venue",
      },
      human,
    );
    const beliefB = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Maple Wingnut performed at the Blue Note, a jazz club in New York.",
        derivedFrom: [evidenceB.id],
        operation: "supersede",
        validAt: NOW + 5_000,
      },
      human,
    );

    expect(beliefB.id).not.toBe(beliefA.id);
    expect(engine.getBelief(beliefA.id)?.standing).toBe("superseded");
    expect(engine.getBelief(beliefA.id)?.supersededBy).toBe(beliefB.id);
    expect(beliefB.standing).not.toBe("superseded");
    expect(beliefRows(engine, scopeId, claimKey)).toHaveLength(1);
  });

  test("a caller-pinned beliefId always mints its own row", async () => {
    const { engine, human, scopeId, clock } = setup();
    const claimKey = "a_l_crego#gif_start_year";
    const evidenceA = await engine.recordEvidence(
      {
        scopeId,
        content: "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        sourceUri: "https://a.example.com/pin",
      },
      human,
    );
    const beliefA = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content:
          "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
        derivedFrom: [evidenceA.id],
      },
      human,
    );
    clock.advance(1_000);
    const pinnedId = "bl_w34_pinned_paraphrase";
    const pinned = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "A.L. Crego has been using loops in GIF format since 2014.",
        derivedFrom: [evidenceA.id],
        beliefId: pinnedId,
      },
      human,
    );

    expect(pinned.id).toBe(pinnedId);
    expect(pinned.id).not.toBe(beliefA.id);
    expect(beliefRows(engine, scopeId, claimKey)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 3. B-1 integration parity: assertBeliefBatch vs sequential assertBelief
// ---------------------------------------------------------------------------

describe("B-1 paraphrase idempotency (assertBeliefBatch parity)", () => {
  const claimKey = "a_l_crego#gif_start_year";
  const contents = [
    "A.L. Crego has been using loops to represent mental images in GIF format since 2014.",
    "A.L. Crego has been using loops to represent his own mental images in GIF format since 2014.",
    "A.L. Crego has been using loops in GIF format since 2014.",
  ];

  test("a batch of self-paraphrases collapses exactly like the sequential calls", async () => {
    const sequential = setup("org");
    const sequentialEvidence: Array<{ id: string }> = [];
    for (let index = 0; index < contents.length; index += 1) {
      sequential.clock.advance(1_000);
      sequentialEvidence.push(
        await sequential.engine.recordEvidence(
          {
            scopeId: sequential.scopeId,
            content: contents[index] as string,
            sourceUri: `https://s${index}.example.com/crego`,
          },
          sequential.human,
        ),
      );
    }
    let sequentialSurvivor: BeliefRecord | undefined;
    for (let index = 0; index < contents.length; index += 1) {
      sequential.clock.advance(1_000);
      sequentialSurvivor = await sequential.engine.assertBelief(
        {
          scopeId: sequential.scopeId,
          kind: "fact",
          claimKey,
          content: contents[index] as string,
          derivedFrom: [(sequentialEvidence[index] as { id: string }).id],
        },
        sequential.human,
      );
    }

    const batch = setup("org");
    const batchEvidence: Array<{ id: string }> = [];
    for (let index = 0; index < contents.length; index += 1) {
      batch.clock.advance(1_000);
      batchEvidence.push(
        await batch.engine.recordEvidence(
          {
            scopeId: batch.scopeId,
            content: contents[index] as string,
            sourceUri: `https://s${index}.example.com/crego`,
          },
          batch.human,
        ),
      );
    }
    batch.clock.advance(1_000);
    const result = await batch.engine.assertBeliefBatch(
      contents.map((content, index) => ({
        scopeId: batch.scopeId,
        kind: "fact" as const,
        claimKey,
        content,
        derivedFrom: [(batchEvidence[index] as { id: string }).id],
      })),
      batch.human,
    );

    expect(result.failed).toHaveLength(0);
    expect(result.beliefs).toHaveLength(3);
    const batchRows = beliefRows(batch.engine, batch.scopeId, claimKey);
    expect(batchRows).toHaveLength(1);
    const sequentialRows = beliefRows(sequential.engine, sequential.scopeId, claimKey);
    expect(sequentialRows).toHaveLength(1);

    // Sequential/batch parity on identity (one surviving row), standing and support.
    expect(sequentialSurvivor).toBeDefined();
    expect(new Set(result.beliefs.map((belief) => belief.id))).toEqual(
      new Set([batchRows[0]!.id]),
    );
    expect(batchRows[0]?.standing).toBe(sequentialRows[0]?.standing);
    expect(batchRows[0]?.standing).not.toBe("contested");
    expect(evidenceParentIds(batch.engine, batchRows[0]!.id)).toHaveLength(3);
    expect(evidenceParentIds(sequential.engine, sequentialRows[0]!.id)).toHaveLength(3);
  });

  test("a batch of genuine contradictions never collapses", async () => {
    const { engine, human, scopeId, clock } = setup();
    const evidenceA = await engine.recordEvidence(
      { scopeId, content: "Crego has used loops in GIF format since 2014.", sourceUri: "https://a.example.com/1" },
      human,
    );
    const evidenceB = await engine.recordEvidence(
      { scopeId, content: "Crego has used loops in GIF format since 2015.", sourceUri: "https://b.example.org/2" },
      human,
    );
    clock.advance(1_000);
    const result = await engine.assertBeliefBatch(
      [
        {
          scopeId,
          kind: "fact",
          claimKey,
          content: "Crego has used loops in GIF format since 2014.",
          derivedFrom: [evidenceA.id],
        },
        {
          scopeId,
          kind: "fact",
          claimKey,
          content: "Crego has used loops in GIF format since 2015.",
          derivedFrom: [evidenceB.id],
        },
      ],
      human,
    );

    expect(result.failed).toHaveLength(0);
    const rows = beliefRows(engine, scopeId, claimKey);
    expect(rows).toHaveLength(2);
    // The two rows stay separate memory units; the numeric veto is what keeps
    // them apart (the same batch path does collapse a real paraphrase).
    expect(rows[0]?.id).not.toBe(rows[1]?.id);
    expect(rows.map((row) => row.content).sort()).toEqual(
      [
        "Crego has used loops in GIF format since 2014.",
        "Crego has used loops in GIF format since 2015.",
      ].sort(),
    );
  });

  test("a batched contradiction of an existing row stays contested", async () => {
    const { engine, human, scopeId, clock } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Crego has used loops in GIF format since 2014.", sourceUri: "https://a.example.com/1" },
      human,
    );
    clock.advance(1_000);
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content: "Crego has used loops in GIF format since 2014.",
        derivedFrom: [evidence.id],
      },
      human,
    );
    clock.advance(1_000);
    const result = await engine.assertBeliefBatch(
      [
        {
          scopeId,
          kind: "fact",
          claimKey,
          content: "Crego has used loops in GIF format since 2015.",
          derivedFrom: [evidence.id],
        },
      ],
      human,
    );

    expect(result.failed).toHaveLength(0);
    expect(result.beliefs[0]?.standing).toBe("contested");
    const rows = beliefRows(engine, scopeId, claimKey);
    expect(rows).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 4. plaintext chunk size for crypto-shredded evidence
// ---------------------------------------------------------------------------

describe("crypto-shredded evidence keeps its plaintext chunk size", () => {
  test("recordEvidence stamps the plaintext size and the document listing reports it", async () => {
    const { engine, human, scopeId } = setup();
    const content = "Grüße aus Montréal — 10 loops per frame.";
    const record = await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/byte-length" },
      human,
    );

    expect(record.cryptoShred).toBe(true);
    // The engine's decrypted view still serves the plaintext...
    expect(record.content).toBe(content);
    // ...while the SQLite column itself is NULL, which is why the document
    // listing could never count these bytes.
    const stored = engine.db
      .prepare("SELECT content FROM evidence WHERE id = ?")
      .get<{ content: string | null }>(record.id);
    expect(stored?.content).toBeNull();
    const expectedBytes = Buffer.byteLength(content, "utf8");
    // UTF-8 bytes, not UTF-16 code units: the umlauts/accents are 2 bytes.
    expect(expectedBytes).toBeGreaterThan(content.length);
    expect(record.metadata?.contentBytes).toBe(expectedBytes);
    expect(record.metadata?.contentBytes).not.toBe(content.length);
    // The decrypted payload carries the same value, not a different one.
    expect(engine.getEvidence(record.id)?.metadata?.contentBytes).toBe(expectedBytes);
    // The value is persisted in the row's metadata JSON, where the document
    // listing can sum it without decrypting.
    const storedMeta = engine.db
      .prepare("SELECT metadata_json FROM evidence WHERE id = ?")
      .get<{ metadata_json: string | null }>(record.id);
    expect(JSON.parse(storedMeta?.metadata_json ?? "{}").contentBytes).toBe(expectedBytes);

    const documents = engine.listDocuments(scopeId).documents;
    const document = documents.find((entry) => entry.sourceUri === "https://docs.example.com/byte-length");
    expect(document).toBeDefined();
    expect(document?.totalBytes).toBe(expectedBytes);
    expect(document?.chunkCount).toBe(1);
  });

  test("recordEvidenceBatch stamps each encrypted chunk's plaintext size", async () => {
    const { engine, human, scopeId } = setup();
    const contents = [
      "Grüße aus Montréal — 10 loops per frame.",
      "The vendor SLA guarantees 99.9 percent uptime credit.",
    ];
    const result = await engine.recordEvidenceBatch(
      contents.map((content, index) => ({
        scopeId,
        content,
        sourceUri: `https://batch-example-${index}.example.org/doc`,
      })),
      human,
    );

    expect(result.records).toHaveLength(2);
    const documents = engine.listDocuments(scopeId).documents;
    for (let index = 0; index < contents.length; index += 1) {
      const content = contents[index] as string;
      const record = result.records[index] as { metadata?: { contentBytes?: number }; id: string };
      expect(record.metadata?.contentBytes).toBe(Buffer.byteLength(content, "utf8"));
      const document = documents.find(
        (entry) => entry.sourceUri === `https://batch-example-${index}.example.org/doc`,
      );
      expect(document?.totalBytes).toBe(Buffer.byteLength(content, "utf8"));
    }
  });

  test("a multi-chunk encrypted document sums the exact chunk bytes", async () => {
    const { engine, human, scopeId } = setup();
    // ASCII so the byte counts are exactly 69 + 75.
    const chunks = ["a".repeat(69), "b".repeat(75)];
    const result = await engine.recordEvidenceBatch(
      chunks.map((content) => ({
        scopeId,
        content,
        sourceUri: "https://docs.example.com/multi-chunk",
      })),
      human,
    );
    expect(result.records).toHaveLength(2);
    const documents = engine.listDocuments(scopeId).documents.filter(
      (entry) => entry.sourceUri === "https://docs.example.com/multi-chunk",
    );
    expect(documents).toHaveLength(1);
    expect(documents[0]?.chunkCount).toBe(2);
    expect(documents[0]?.totalBytes).toBe(144);
  });

  test("a caller-provided document byteLength still wins over the chunk sum", async () => {
    const { engine, human, scopeId } = setup();
    const chunk = "a".repeat(69);
    await engine.recordEvidenceBatch(
      [
        { scopeId, content: chunk, sourceUri: "https://docs.example.com/declared", metadata: { byteLength: 500 } },
        { scopeId, content: "b".repeat(75), sourceUri: "https://docs.example.com/declared", metadata: { byteLength: 500 } },
      ],
      human,
    );
    const document = engine.listDocuments(scopeId).documents.find(
      (entry) => entry.sourceUri === "https://docs.example.com/declared",
    );
    expect(document?.chunkCount).toBe(2);
    expect(document?.totalBytes).toBe(500);
  });

  test("a caller-provided byteLength is never overwritten", async () => {
    const { engine, human, scopeId } = setup();
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: "A short excerpt of a much larger document.",
        sourceUri: "https://docs.example.com/original-size",
        metadata: { byteLength: 4096, title: "Original" },
      },
      human,
    );
    expect(record.metadata?.byteLength).toBe(4096);
    // The internal per-chunk value is still recorded beside the override.
    expect(record.metadata?.contentBytes).toBe(
      Buffer.byteLength("A short excerpt of a much larger document.", "utf8"),
    );
    const document = engine.listDocuments(scopeId).documents.find(
      (entry) => entry.sourceUri === "https://docs.example.com/original-size",
    );
    expect(document?.totalBytes).toBe(4096);
  });

  test("legacy malformed metadata never breaks the document listing", async () => {
    const { engine, human, scopeId } = setup();
    const record = await engine.recordEvidence(
      { scopeId, content: "Legacy row content.", sourceUri: "https://docs.example.com/legacy" },
      human,
    );
    engine.db
      .prepare("UPDATE evidence SET metadata_json = ? WHERE id = ?")
      .run("{not json", record.id);
    const document = engine.listDocuments(scopeId).documents.find(
      (entry) => entry.sourceUri === "https://docs.example.com/legacy",
    );
    expect(document).toBeDefined();
    expect(document?.totalBytes).toBe(0);
  });

  test("plaintext evidence is unchanged and still counts its own bytes", async () => {
    const { engine, human, scopeId } = setup();
    const content = "Grüße aus Montréal — 10 loops per frame.";
    const record = await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/plaintext", cryptoShred: false },
      human,
    );
    expect(record.cryptoShred).toBe(false);
    expect(record.metadata).toBeUndefined();
    const document = engine.listDocuments(scopeId).documents.find(
      (entry) => entry.sourceUri === "https://docs.example.com/plaintext",
    );
    expect(document?.totalBytes).toBe(Buffer.byteLength(content, "utf8"));
  });
});
