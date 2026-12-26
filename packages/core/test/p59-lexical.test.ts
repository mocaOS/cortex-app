/**
 * Wave 59 (Spec 24 §6) — zero-key structured lexical candidates.
 *
 * Pinned here:
 *  1. Structure-preserving tokenization of camelCase, snake_case, kebab-case,
 *     qualified paths/symbols, versions, codes and dotted keys alongside their
 *     split sub-tokens; rare-token IDF weighting is observable.
 *  2. Tiered FTS5 builder safety against SQLite FTS5 syntax and punctuation
 *     (`#`, `:`, `/`, `.`, `-`, quotes, operators, wildcards).
 *  3. Version collision resistance: querying `v2.1.0` ranks `v2.1.0` above
 *     `v1.2.0`; FTS exact/phrase and relaxed tiers never collapse versions.
 *  4. German umlaut and compound normalization/recall.
 *  5. Near-name negative control (`legacy_tax` vs `legacy_tariff`).
 *  6. Code definition vs incidental comment discrimination (including
 *     qualified path metadata + comment vs definition).
 *  7. Property-aware dotted-key scoring (`duration.unit` vs `duration.value`).
 *  8. BM25, rare-token IDF coverage and bigram proximity fusion.
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  DEFAULT_STRUCTURED_LEXICAL_WEIGHTS,
  buildStructuredFtsQueries,
  escapeFts5Phrase,
  extractStructuredLexicalTokens,
  normalizeLexicalSurface,
  scoreStructuredLexicalCandidates,
  scoreStructuredLexicalMatch,
  type StructuredLexicalCandidate,
} from "../src/p59-lexical.ts";

function tokenKinds(query: string): string[] {
  return extractStructuredLexicalTokens(query).map((token) => `${token.kind}:${token.canonical}`);
}

describe("extractStructuredLexicalTokens", () => {
  test("preserves exact identifiers alongside split sub-tokens", () => {
    const tokens = extractStructuredLexicalTokens("formatDuration legacy_tax legacy-exporter PascalCase");
    const byRaw = new Map(tokens.map((token) => [token.raw, token]));

    const camel = byRaw.get("formatDuration");
    expect(camel?.kind).toBe("identifier");
    expect(camel?.exact).toBe(true);
    expect(camel?.canonical).toBe("formatduration");
    expect(camel?.subtokens).toEqual(["format", "duration"]);

    const snake = byRaw.get("legacy_tax");
    expect(snake?.kind).toBe("identifier");
    expect(snake?.exact).toBe(true);
    expect(snake?.subtokens).toEqual(["legacy", "tax"]);

    const kebab = byRaw.get("legacy-exporter");
    expect(kebab?.kind).toBe("identifier");
    expect(kebab?.canonical).toBe("legacy-exporter");
    expect(kebab?.subtokens).toEqual(["legacy", "exporter"]);

    const pascal = byRaw.get("PascalCase");
    expect(pascal?.kind).toBe("identifier");
    expect(pascal?.subtokens).toEqual(["pascal", "case"]);
  });

  test("preserves qualified paths/symbols, versions, codes and dotted keys", () => {
    const tokens = extractStructuredLexicalTokens(
      "src/foo/bar.ts#fn v2.1.5 OB-14 ISO-8601 duration.unit",
    );
    const byRaw = new Map(tokens.map((token) => [token.raw, token]));

    const path = byRaw.get("src/foo/bar.ts#fn");
    expect(path?.kind).toBe("path");
    expect(path?.exact).toBe(true);
    expect(path?.canonical).toBe("src/foo/bar.ts#fn");
    expect(path?.pathPart).toBe("src/foo/bar.ts");
    expect(path?.fragment).toBe("fn");
    expect(path?.subtokens).toEqual(["src", "foo", "bar", "ts", "fn"]);

    const version = byRaw.get("v2.1.5");
    expect(version?.kind).toBe("version");
    expect(version?.exact).toBe(true);
    expect(version?.canonical).toBe("v2.1.5");
    expect(version?.segments).toEqual(["v2", "1", "5"]);

    expect(byRaw.get("OB-14")?.kind).toBe("code");
    expect(byRaw.get("OB-14")?.exact).toBe(true);
    expect(byRaw.get("ISO-8601")?.kind).toBe("code");
    expect(byRaw.get("duration.unit")?.kind).toBe("dotted_key");
    expect(byRaw.get("duration.unit")?.segments).toEqual(["duration", "unit"]);
  });

  test("deduplicates repeated tokens and filters bilingual stopwords", () => {
    const tokens = extractStructuredLexicalTokens("the duration.unit and die duration.unit");
    expect(tokens.map((token) => token.raw)).toEqual(["duration.unit"]);
    expect(tokens[0]?.frequency).toBe(2);

    const kept = extractStructuredLexicalTokens("the duration.unit", { keepStopwords: true });
    expect(kept.map((token) => token.raw)).toEqual(["the", "duration.unit"]);
    expect(kept[0]?.stopword).toBe(true);
  });

  test("rare-token IDF weighting favors structured/rare tokens over common words", () => {
    const tokens = extractStructuredLexicalTokens("exporter src/foo/bar.ts#fn v2.1.5 OB-14");
    const byRaw = new Map(tokens.map((token) => [token.raw, token]));
    const word = byRaw.get("exporter");
    const path = byRaw.get("src/foo/bar.ts#fn");
    const version = byRaw.get("v2.1.5");
    const code = byRaw.get("OB-14");
    expect(word).toBeDefined();
    expect((path?.idf ?? 0) > (word?.idf ?? 0)).toBe(true);
    expect((version?.idf ?? 0) > (word?.idf ?? 0)).toBe(true);
    expect((code?.weight ?? 0) > (word?.weight ?? 0)).toBe(true);

    // Supplied corpus frequencies sharpen rarity further.
    const observed = extractStructuredLexicalTokens("exporter abcdef", {
      corpusSize: 1000,
      documentFrequencies: new Map([
        ["exporter", 800],
        ["abcdef", 1],
      ]),
    });
    const obsByRaw = new Map(observed.map((token) => [token.raw, token]));
    expect((obsByRaw.get("abcdef")?.idf ?? 0) > (obsByRaw.get("exporter")?.idf ?? 0)).toBe(true);
  });

  test("German umlaut/eszett variants and compound splits", () => {
    const umlaut = extractStructuredLexicalTokens("Kündigungsfrist Straße");
    const first = umlaut.find((token) => token.raw === "Kündigungsfrist");
    expect(first?.canonical).toBe("kuendigungsfrist");
    expect(first?.variants).toContain("kuendigungsfrist");
    expect(first?.variants).toContain("kundigungsfrist");
    expect(first?.compoundParts).toEqual(["kuendigung", "frist"]);

    const street = umlaut.find((token) => token.raw === "Straße");
    expect(street?.canonical).toBe("strasse");
    expect(street?.variants).toContain("strasse");

    expect(normalizeLexicalSurface("Überprüfung")).toBe("ueberpruefung");
  });
});

describe("buildStructuredFtsQueries", () => {
  test("builds exact, rare-AND and relaxed-OR tiers", () => {
    const set = buildStructuredFtsQueries("release v2.1.0 formatDuration legacy_tax file");
    expect(set.hasTerms).toBe(true);
    expect(set.tiers.map((tier) => tier.tier)).toEqual(["exact", "rare_and", "relaxed_or"]);
    expect(set.exact).toContain('"v2.1.0"');
    expect(set.exact).toContain('"formatDuration"');
    expect(set.exact).toContain('"legacy_tax"');
    expect(set.exact).toContain(" AND ");
    expect(set.rareAnd).toContain(" AND ");
    expect(set.relaxedOr).toContain(" OR ");
    expect(set.expressions).toEqual([set.exact, set.rareAnd, set.relaxedOr].filter(Boolean));
  });

  test("quotes every term and escapes special characters safely", () => {
    expect(escapeFts5Phrase('a"b')).toBe('"a""b"');
    expect(escapeFts5Phrase("   ")).toBe("");
    expect(escapeFts5Phrase("...")).toBe("");
    expect(escapeFts5Phrase("src/foo/bar.ts#fn")).toBe('"src/foo/bar.ts#fn"');
    expect(escapeFts5Phrase("a\u0000b")).toBe('"a b"');

    const tricky = buildStructuredFtsQueries(
      'src/foo/bar.ts#fn "OR" NOT ( ) * ^ : - v2.1.0 duration.unit',
    );
    for (const expression of tricky.expressions) {
      // No unquoted operator/wildcard leakage: every term is double-quoted.
      expect(expression.startsWith('"') || expression.startsWith("(")).toBe(true);
      expect(expression.includes('"OR"')).toBe(true);
      expect(expression.includes('"NOT"')).toBe(true);
      expect(expression.includes('"v2.1.0"')).toBe(true);
    }

    const empty = buildStructuredFtsQueries("the and or ()");
    expect(empty.hasTerms).toBe(false);
    expect(empty.expressions).toEqual([]);
  });

  test("versions stay atomic and never OR numeric sub-tokens", () => {
    const set = buildStructuredFtsQueries("v2.1.0");
    expect(set.exact).toBe('"v2.1.0"');
    expect(set.rareAnd).toBe('"v2.1.0"');
    expect(set.relaxedOr).toBe('"v2.1.0"');
    expect(set.relaxedOr).not.toContain('"v2"');
    expect(set.relaxedOr).not.toContain('"1"');
    expect(set.relaxedOr).not.toContain('"0"');
  });

  test("expressions execute cleanly against real SQLite FTS5", () => {
    const db = new Database(":memory:");
    try {
      db.run("CREATE VIRTUAL TABLE docs_fts USING fts5(content, tokenize='unicode61')");
      const insert = db.prepare("INSERT INTO docs_fts(content) VALUES (?)");
      const rows = [
        "export function formatDuration(ms) in src/foo/bar.ts#fn",
        "legacy exporter writes v1.2.0 seconds",
        "public exporter writes v2.1.0 milliseconds",
        "Kündigungsfrist und Kuendigungsfrist details",
        "setting duration.unit defaults to ms",
        'weird "OR" NOT ( ) * ^ : - tokens',
      ];
      for (const row of rows) insert.run(row);

      const match = (expression: string): number[] =>
        (db.query("SELECT rowid FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rowid").all(expression) as Array<{
          rowid: number;
        }>).map((row) => row.rowid);

      const pathSet = buildStructuredFtsQueries("src/foo/bar.ts#fn");
      expect(match(pathSet.exact)).toContain(1);

      const versionSet = buildStructuredFtsQueries("v2.1.0");
      const versionHits = match(versionSet.exact);
      expect(versionHits).toContain(3);
      expect(versionHits).not.toContain(2);

      const germanSet = buildStructuredFtsQueries("Kündigungsfrist");
      const germanHits = match(germanSet.exact);
      expect(germanHits).toContain(4);

      const propertySet = buildStructuredFtsQueries("duration.unit");
      expect(match(propertySet.exact)).toContain(5);

      const trickySet = buildStructuredFtsQueries('"OR" NOT ( ) * ^ : - tokens');
      expect(() => match(trickySet.relaxedOr)).not.toThrow();
    } finally {
      db.close();
    }
  });
});

describe("scoreStructuredLexicalMatch", () => {
  test("camelCase/snake_case/qualified path queries reward exact symbols", () => {
    const camelQuery = "formatDuration";
    const exactDef: StructuredLexicalCandidate = {
      id: "camel-def",
      content: "export function formatDuration(ms: number) { return ms; }",
      kind: "code_definition",
    };
    const commentOnly: StructuredLexicalCandidate = {
      id: "camel-comment",
      content: "// formatDuration is used by the exporter",
      kind: "comment",
    };
    const camelScores = scoreStructuredLexicalCandidates(camelQuery, [commentOnly, exactDef]);
    expect(camelScores.map((score) => score.id)).toEqual(["camel-def", "camel-comment"]);
    expect(camelScores[0]!.score).toBeGreaterThan(camelScores[1]!.score + 0.2);

    const pathQuery = "src/foo/bar.ts#fn";
    const exactPath: StructuredLexicalCandidate = {
      id: "path-exact",
      content: "export function fn() {}",
      path: "src/foo/bar.ts",
      symbol: "src/foo/bar.ts#fn",
      kind: "code_definition",
    };
    const wrongPath: StructuredLexicalCandidate = {
      id: "path-wrong-scope",
      content: "export function fn() {}",
      path: "src/other/bar.ts",
      kind: "code_definition",
    };
    const wrongFragment: StructuredLexicalCandidate = {
      id: "path-wrong-fragment",
      content: "export function otherFn() {}",
      path: "src/foo/bar.ts",
      kind: "code_definition",
    };
    const pathScores = scoreStructuredLexicalCandidates(pathQuery, [
      wrongPath,
      wrongFragment,
      exactPath,
    ]);
    expect(pathScores[0]!.id).toBe("path-exact");
    expect(pathScores[0]!.matchedExact).toContain("src/foo/bar.ts#fn");
    expect(pathScores[0]!.score).toBeGreaterThan(pathScores[1]!.score + 0.15);
    const wrongScope = pathScores.find((score) => score.id === "path-wrong-scope");
    expect(wrongScope?.symbolPenalty ?? 0).toBeGreaterThan(0);
  });

  test("version collision resistance: v2.1.0 beats v1.2.0 and mismatch is penalized", () => {
    const query = "release v2.1.0 exporter";
    const current: StructuredLexicalCandidate = {
      id: "v2.1.0",
      content: "release v2.1.0 exporter writes milliseconds",
    };
    const stale: StructuredLexicalCandidate = {
      id: "v1.2.0",
      content: "release v1.2.0 exporter writes seconds",
    };
    const unversioned: StructuredLexicalCandidate = {
      id: "unversioned",
      content: "release exporter writes milliseconds",
    };
    const ranked = scoreStructuredLexicalCandidates(query, [stale, unversioned, current]);
    expect(ranked[0]!.id).toBe("v2.1.0");
    expect(ranked[0]!.versionMatches).toContain("v2.1.0");
    const staleScore = ranked.find((score) => score.id === "v1.2.0")!;
    expect(staleScore.versionPenalty).toBeGreaterThan(0);
    expect(staleScore.versionMismatches).toContain("v1.2.0");
    expect(ranked[0]!.score).toBeGreaterThan(staleScore.score + 0.2);
    // Wrong version is penalized below missing version.
    expect(staleScore.score).toBeLessThan(ranked.find((score) => score.id === "unversioned")!.score);

    // A shorter version must not exact-match a longer one (v2.1 vs v2.1.5).
    const shortVersion = scoreStructuredLexicalMatch("v2.1", {
      id: "long",
      content: "release v2.1.5",
    });
    expect(shortVersion.versionMatches).toEqual([]);
    expect(shortVersion.exactScore).toBe(0);
  });

  test("German umlaut and compound matching", () => {
    const query = "Kündigungsfrist";
    const asciiTranslit: StructuredLexicalCandidate = {
      id: "kuendigung",
      content: "Die Kuendigungsfrist beträgt zwei Wochen.",
    };
    const umlaut: StructuredLexicalCandidate = {
      id: "umlaut",
      content: "Die Kündigungsfrist beträgt zwei Wochen.",
    };
    const analytic: StructuredLexicalCandidate = {
      id: "analytic",
      content: "Die Frist für die Kündigung beträgt zwei Wochen.",
    };
    const unrelated: StructuredLexicalCandidate = {
      id: "unrelated",
      content: "Die Zahlung erfolgt monatlich.",
    };
    const ranked = scoreStructuredLexicalCandidates(query, [unrelated, analytic, asciiTranslit, umlaut]);
    // `Kündigungsfrist` and `Kuendigungsfrist` are the same normalized key;
    // both beat the analytic/compound and unrelated controls.
    expect(["umlaut", "kuendigung"]).toContain(ranked[0]!.id);
    const umlautScore = ranked.find((score) => score.id === "umlaut")!;
    expect(umlautScore.score).toBeGreaterThan(0.5);
    const asciiScore = ranked.find((score) => score.id === "kuendigung")!;
    expect(asciiScore.score).toBeGreaterThan(0.5);
    expect(umlautScore.score).toBeCloseTo(asciiScore.score, 6);
    const analyticScore = ranked.find((score) => score.id === "analytic")!;
    expect(analyticScore.score).toBeGreaterThan(0.15);
    expect(analyticScore.score).toBeGreaterThan(ranked.find((score) => score.id === "unrelated")!.score);

    // Querying a constituent also reaches the closed compound.
    const constituent = scoreStructuredLexicalMatch("Frist", {
      id: "compound",
      content: "Die Kündigungsfrist beträgt zwei Wochen.",
    });
    expect(constituent.rareIdfScore).toBeGreaterThan(0.5);
  });

  test("near-name negative control: legacy_tax vs legacy_tariff", () => {
    const query = "legacy_tax";
    const exact: StructuredLexicalCandidate = {
      id: "exact",
      content: "export const legacy_tax = 0.19;",
      kind: "code_definition",
    };
    const nearName: StructuredLexicalCandidate = {
      id: "near-name",
      content: "export const legacy_tariff = 0.19;",
      kind: "code_definition",
    };
    const ranked = scoreStructuredLexicalCandidates(query, [nearName, exact]);
    expect(ranked[0]!.id).toBe("exact");
    expect(ranked[0]!.matchedExact).toContain("legacy_tax");
    const nearScore = ranked.find((score) => score.id === "near-name")!;
    expect(nearScore.exactScore).toBe(0);
    expect(nearScore.nearNamePenalty).toBeGreaterThan(0);
    expect(nearScore.score).toBeLessThan(ranked[0]!.score * 0.5);
    expect(nearScore.matchedExact).toEqual([]);
  });

  test("code definitions beat incidental comments", () => {
    const query = "formatDuration";
    const definition: StructuredLexicalCandidate = {
      id: "definition",
      content: "export function formatDuration(ms: number) {\n  return ms;\n}",
    };
    const comment: StructuredLexicalCandidate = {
      id: "comment",
      content: "// formatDuration converts milliseconds for legacy callers",
    };
    const pythonComment: StructuredLexicalCandidate = {
      id: "python-comment",
      content: "# formatDuration converts milliseconds",
    };
    const reference: StructuredLexicalCandidate = {
      id: "reference",
      content: "const label = formatDuration(1200);",
    };
    const ranked = scoreStructuredLexicalCandidates(query, [comment, pythonComment, reference, definition]);
    expect(ranked[0]!.id).toBe("definition");
    const defScore = ranked[0]!;
    expect(defScore.matchContext).toBe("definition");
    expect(defScore.definitionBonus).toBeGreaterThan(0);
    const commentScore = ranked.find((score) => score.id === "comment")!;
    expect(commentScore.matchContext).toBe("comment");
    expect(commentScore.incidentalCommentOnly).toBe(true);
    expect(commentScore.commentPenalty).toBeGreaterThan(0);
    expect(defScore.score).toBeGreaterThan(commentScore.score + 0.25);
    const pythonScore = ranked.find((score) => score.id === "python-comment")!;
    expect(pythonScore.incidentalCommentOnly).toBe(true);

    // Qualified path identity from metadata does not rescue a comment mention.
    const pathMetaDef: StructuredLexicalCandidate = {
      id: "path-def",
      content: "export function formatDuration(ms: number) { return ms; }",
      path: "src/export/legacy-duration.ts",
      kind: "code_definition",
    };
    const pathMetaComment: StructuredLexicalCandidate = {
      id: "path-comment",
      content: "// formatDuration emits seconds for the legacy exporter",
      path: "src/export/legacy-duration.ts",
      kind: "comment",
    };
    const pathRanked = scoreStructuredLexicalCandidates(
      "src/export/legacy-duration.ts#formatDuration",
      [pathMetaComment, pathMetaDef],
    );
    expect(pathRanked[0]!.id).toBe("path-def");
    expect(pathRanked[0]!.score).toBeGreaterThan(pathRanked[1]!.score + 0.2);
  });

  test("property-aware dotted key scoring distinguishes wrong-property siblings", () => {
    const query = "duration.unit";
    const exact: StructuredLexicalCandidate = {
      id: "unit",
      content: 'setting duration.unit = "ms" is required by the public API',
      kind: "config",
    };
    const wrongProperty: StructuredLexicalCandidate = {
      id: "value",
      content: 'setting duration.value = "ms" is required by the public API',
      kind: "config",
    };
    const bareLeaf: StructuredLexicalCandidate = {
      id: "bare",
      content: "the unit is mentioned without a namespace",
      kind: "prose",
    };
    const ranked = scoreStructuredLexicalCandidates(query, [wrongProperty, bareLeaf, exact]);
    expect(ranked[0]!.id).toBe("unit");
    expect(ranked[0]!.propertyMatches).toContain("duration.unit");
    const wrongScore = ranked.find((score) => score.id === "value")!;
    expect(wrongScore.propertyPenalty).toBeGreaterThan(0);
    expect(wrongScore.propertyMismatches).toContain("duration.value");
    expect(ranked[0]!.score).toBeGreaterThan(wrongScore.score + 0.25);
    expect(wrongScore.score).toBeGreaterThanOrEqual(0);

    const propsRanked = scoreStructuredLexicalMatch("duration.unit", {
      id: "props",
      content: "configuration reference",
      properties: { "duration.unit": "ms" },
      kind: "config",
    });
    expect(propsRanked.propertyMatches.length).toBeGreaterThan(0);
    expect(propsRanked.score).toBeGreaterThan(0.5);
  });

  test("fuses BM25, rare-token IDF coverage and bigram proximity", () => {
    const query = "legacy exporter duration.unit";
    const base: StructuredLexicalCandidate = {
      id: "a",
      content: "legacy exporter duration.unit writes milliseconds",
      bm25: 1,
    };
    const strongerBm25: StructuredLexicalCandidate = { ...base, id: "b", bm25: 10 };
    const a = scoreStructuredLexicalMatch(query, base);
    const b = scoreStructuredLexicalMatch(query, strongerBm25);
    expect(b.bm25Score).toBeGreaterThan(a.bm25Score);
    expect(b.score).toBeGreaterThan(a.score);

    expect(DEFAULT_STRUCTURED_LEXICAL_WEIGHTS.exact).toBeGreaterThan(0);
    const exactOnly = scoreStructuredLexicalMatch(query, base, {
      weights: { exact: 1, rareIdf: 0, proximity: 0, bm25: 0 },
    });
    expect(exactOnly.score).toBeCloseTo(
      exactOnly.exactScore + exactOnly.definitionBonus - exactOnly.totalPenalty,
      6,
    );

    // Bigram proximity: adjacent query terms beat widely separated terms.
    const adjacent: StructuredLexicalCandidate = {
      id: "adjacent",
      content: "the legacy exporter is the configured path",
    };
    const separated: StructuredLexicalCandidate = {
      id: "separated",
      content: `legacy ${"filler ".repeat(80)}exporter`,
    };
    const adjacentScore = scoreStructuredLexicalMatch("legacy exporter", adjacent);
    const separatedScore = scoreStructuredLexicalMatch("legacy exporter", separated);
    expect(adjacentScore.bigramScore).toBeGreaterThan(0.9);
    expect(separatedScore.bigramScore).toBeLessThan(0.5);
    expect(adjacentScore.score).toBeGreaterThan(separatedScore.score);

    // Rare-token IDF: matching the rare identifier outweighs a common word.
    const queryTokens = extractStructuredLexicalTokens("duration.unit exporter");
    const rareIdfScore = scoreStructuredLexicalMatch(queryTokens, {
      id: "rare",
      content: "duration.unit is configured here",
    });
    expect(rareIdfScore.rareIdfScore).toBeGreaterThan(0.5);
    expect(rareIdfScore.matchedRare).toContain("duration.unit");
  });

  test("empty queries and punctuation produce a safe zero score", () => {
    const empty = scoreStructuredLexicalMatch("the and or ()", { id: "x", content: "anything" });
    expect(empty.score).toBe(0);
    expect(empty.matchContext).toBe("none");
    expect(scoreStructuredLexicalCandidates("the and or", [{ id: "x", content: "anything" }])).toEqual([]);
  });
});
