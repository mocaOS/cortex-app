/**
 * Multilingual tokenizer — script profiling, normalisation, CJK/subword
 * tokenization, code-switching and script-aware lexical match scoring.
 */

import { describe, expect, test } from "bun:test";

import {
  detectScriptProfile,
  isFts5SafeToken,
  normalizeMultilingualText,
  scoreMultilingualLexicalMatch,
  tokenizeMultilingual,
  type ScriptName,
} from "../src/p66-multilingual-tokenizer.ts";

describe("detectScriptProfile", () => {
  test("classifies single-script text across major writing systems", () => {
    const cases: Array<[string, ScriptName]> = [
      ["The quick brown fox jumps", "latin"],
      ["Überprüfung der Kündigungsfrist", "latin"],
      ["El niño come mañana", "latin"],
      ["Le café est déjà prêt", "latin"],
      ["部署服务器", "cjk"],
      ["こんにちは", "hiragana_katakana"],
      ["한국어 검색", "hangul"],
      ["مرحبا بالعالم", "arabic"],
      ["שלום עולם", "hebrew"],
      ["नमस्ते दुनिया", "devanagari"],
      ["Привет мир", "cyrillic"],
      ["Αθήνα", "greek"],
    ];
    for (const [text, expected] of cases) {
      const profile = detectScriptProfile(text);
      expect(profile.dominant).toBe(expected);
      expect(profile.scripts[0]).toBe(expected);
      expect(profile.isMixed).toBe(false);
      expect(profile.isCodeSwitched).toBe(false);
      expect(profile.totalLetters).toBeGreaterThan(0);
      expect(profile.ratios[expected as keyof typeof profile.ratios]).toBe(1);
    }
  });

  test("treats Han + Kana as one Japanese writing system, not a code switch", () => {
    const profile = detectScriptProfile("日本語のテスト");
    expect(profile.dominant).not.toBe("mixed_code_switch");
    expect(profile.isMixed).toBe(false);
    expect(profile.families).toEqual(["east_asian"]);
    expect(profile.hasJapaneseMix).toBe(true);
    expect(profile.counts.cjk).toBe(3);
    expect(profile.counts.hiragana_katakana).toBe(4);
    expect(profile.scripts).toEqual(["hiragana_katakana", "cjk"]);
  });

  test("detects code-switched queries as mixed_code_switch", () => {
    const mixed = [
      "deploy 日本語 API",
      "مرحبا TypeScript",
      "Привет world",
      "hello 世界",
      "APIキー",
    ];
    for (const text of mixed) {
      const profile = detectScriptProfile(text);
      expect(profile.dominant).toBe("mixed_code_switch");
      expect(profile.isMixed).toBe(true);
      expect(profile.isCodeSwitched).toBe(true);
      expect(profile.families.length).toBeGreaterThanOrEqual(2);
    }
    const japanese = detectScriptProfile("deploy 日本語 API");
    expect(japanese.scripts).toContain("latin");
    expect(japanese.scripts).toContain("cjk");
    expect(japanese.counts.latin).toBe(9);
    expect(japanese.counts.cjk).toBe(3);
    expect(japanese.ratios.latin).toBeCloseTo(0.75, 5);
    expect(japanese.ratios.cjk).toBeCloseTo(0.25, 5);
    const arabic = detectScriptProfile("مرحبا TypeScript");
    expect(arabic.counts.arabic).toBe(5);
    expect(arabic.counts.latin).toBe(10);
  });

  test("folds full-width Latin into the Latin profile and ignores digits/punctuation", () => {
    const fullWidth = detectScriptProfile("ＡＰＩ");
    expect(fullWidth.dominant).toBe("latin");
    expect(fullWidth.totalLetters).toBe(3);
    const empty = detectScriptProfile("12345 !!! --- 42");
    expect(empty.dominant).toBe("none");
    expect(empty.scripts).toEqual([]);
    expect(empty.totalLetters).toBe(0);
    expect(empty.isMixed).toBe(false);
    expect(empty.ratios.latin).toBe(0);
  });

  test("runs well under 0.1 ms per call", () => {
    const sample =
      "deploy 日本語 API مرحبا TypeScript привет Αθήνα 한국어 검색 नमस्ते दुनिया";
    for (let index = 0; index < 100; index += 1) detectScriptProfile(sample);
    const iterations = 1000;
    const started = performance.now();
    for (let index = 0; index < iterations; index += 1) {
      detectScriptProfile(sample);
    }
    const averageMs = (performance.now() - started) / iterations;
    expect(averageMs).toBeLessThan(0.1);
  });
});

describe("normalizeMultilingualText", () => {
  test("NFKC-folds full-width ASCII and half-width Katakana", () => {
    const full = normalizeMultilingualText("Ｃａｆé ２０２６");
    expect(full.normalized).toBe("café 2026");
    expect(full.folded).toBe("cafe 2026");
    const kana = normalizeMultilingualText("ｶﾀｶﾅ");
    expect(kana.normalized).toBe("カタカナ");
  });

  test("keeps exact Latin diacritics in normalized and folds them in folded", () => {
    const cases: Array<[string, string, string]> = [
      ["Café", "café", "cafe"],
      ["Straße", "straße", "strasse"],
      ["Überprüfung", "überprüfung", "uberprufung"],
      ["Kündigungsfrist", "kündigungsfrist", "kundigungsfrist"],
      ["niño", "niño", "nino"],
      ["mañana", "mañana", "manana"],
      ["cœur", "cœur", "coeur"],
      ["Élève", "élève", "eleve"],
      ["Gdańsk", "gdańsk", "gdansk"],
    ];
    for (const [input, normalized, folded] of cases) {
      const result = normalizeMultilingualText(input);
      expect(result.normalized).toBe(normalized);
      expect(result.folded).toBe(folded);
    }
  });

  test("canonicalises Arabic alef, teh marbuta, tashkeel and tatweel", () => {
    expect(normalizeMultilingualText("مَرْحَبًا").normalized).toBe("مرحبا");
    expect(normalizeMultilingualText("أَحْمَد").normalized).toBe("احمد");
    expect(normalizeMultilingualText("إبراهيم").normalized).toBe("ابراهيم");
    expect(normalizeMultilingualText("آمن").normalized).toBe("امن");
    expect(normalizeMultilingualText("مدرسة").normalized).toBe("مدرسه");
    expect(normalizeMultilingualText("مُدَرِّسَةٌ").normalized).toBe("مدرسه");
    expect(normalizeMultilingualText("مــرحبــا").normalized).toBe("مرحبا");
    expect(normalizeMultilingualText("مصطفى").normalized).toBe("مصطفي");
  });

  test("folds Cyrillic ё→е and Greek accents/final sigma", () => {
    const russian = normalizeMultilingualText("ёлка Ёж йогурт");
    expect(russian.normalized).toBe("ёлка ёж йогурт");
    expect(russian.folded).toBe("елка еж йогурт");
    const greek = normalizeMultilingualText("Αθήνα άλφα ΐ ς");
    expect(greek.normalized).toBe("αθήνα άλφα ΐ ς");
    expect(greek.folded).toBe("αθηνα αλφα ι σ");
    const extended = normalizeMultilingualText("ᾅ");
    expect(extended.folded).toBe("α");
  });

  test("preserves empty input", () => {
    expect(normalizeMultilingualText("")).toEqual({ normalized: "", folded: "" });
  });
});

describe("tokenizeMultilingual", () => {
  test("tokenizes English and preserves connector-aware identifiers", () => {
    const tokens = tokenizeMultilingual("foo_bar v2.1.0 HTTP-200 foo--bar");
    expect(tokens).toContain("foo_bar");
    expect(tokens).toContain("foo");
    expect(tokens).toContain("bar");
    expect(tokens).toContain("v2.1.0");
    expect(tokens).toContain("v2");
    expect(tokens).toContain("http-200");
    expect(tokens).toContain("http");
    expect(tokens).toContain("200");
    expect(tokens).not.toContain("foo--bar");
    const english = tokenizeMultilingual("The quick brown fox!");
    expect(english).toEqual(["the", "quick", "brown", "fox"]);
  });

  test("emits exact and folded forms for Latin, Cyrillic and Greek", () => {
    const tokens = tokenizeMultilingual("Straße niño café ёлка Αθήνα");
    expect(tokens).toEqual([
      "straße",
      "strasse",
      "niño",
      "nino",
      "café",
      "cafe",
      "ёлка",
      "елка",
      "αθήνα",
      "αθηνα",
    ]);
    expect(tokens.indexOf("café")).toBeLessThan(tokens.indexOf("cafe"));
    expect(tokens.indexOf("ёлка")).toBeLessThan(tokens.indexOf("елка"));
  });

  test("tokenizes space-delimited scripts across the globe", () => {
    expect(tokenizeMultilingual("한국어 검색")).toEqual(["한국어", "검색"]);
    expect(tokenizeMultilingual("مَرْحَبًا بالعالم")).toEqual(["مرحبا", "بالعالم"]);
    expect(tokenizeMultilingual("שלום עולם")).toEqual(["שלום", "עולם"]);
    expect(tokenizeMultilingual("नमस्ते दुनिया")).toEqual(["नमस्ते", "दुनिया"]);
    expect(tokenizeMultilingual("Привет мир")).toEqual(["привет", "мир"]);
    expect(tokenizeMultilingual("Γειά σου")).toEqual(["γειά", "γεια", "σου"]);
  });

  test("emits CJK/Kana unigrams, overlapping bigrams and bounded trigrams", () => {
    const full = tokenizeMultilingual("日本語");
    expect(full).toEqual(["日", "本", "語", "日本", "本語", "日本語"]);
    const unigrams = tokenizeMultilingual("日本語", {
      includeCjkBigrams: false,
      includeTrigrams: false,
    });
    expect(unigrams).toEqual(["日", "本", "語"]);
    const bigramsOnly = tokenizeMultilingual("日本語", {
      includeCjkBigrams: true,
      includeTrigrams: false,
    });
    expect(bigramsOnly).toEqual(["日", "本", "語", "日本", "本語"]);
    const japanese = tokenizeMultilingual("東京都の天気");
    expect(japanese).toContain("東京");
    expect(japanese).toContain("都の");
    expect(japanese).toContain("天気");
    expect(japanese).toContain("東京都");
    expect(japanese).toContain("の天気");
  });

  test("bounds trigrams per contiguous CJK run", () => {
    let longRun = "";
    for (let index = 0; index < 100; index += 1) {
      longRun += String.fromCodePoint(0x4e00 + index);
    }
    const tokens = tokenizeMultilingual(longRun);
    expect(tokens.length).toBe(100 + 99 + 64);
    const noTrigrams = tokenizeMultilingual(longRun, { includeTrigrams: false });
    expect(noTrigrams.length).toBe(100 + 99);
  });

  test("segments code-switched strings cleanly at script boundaries", () => {
    const mixed = tokenizeMultilingual("deploy 日本語 API");
    expect(mixed).toEqual([
      "deploy",
      "日",
      "本",
      "語",
      "日本",
      "本語",
      "日本語",
      "api",
    ]);
    const glued = tokenizeMultilingual("APIキー");
    expect(glued).toEqual(["api", "キ", "ー", "キー"]);
    const arabic = tokenizeMultilingual("مرحبا TypeScript");
    expect(arabic).toEqual(["مرحبا", "typescript"]);
    for (const token of mixed) {
      expect(/[\p{Script=Latin}]/u.test(token) && /[\p{Script=Han}]/u.test(token)).toBe(
        false,
      );
    }
  });

  test("produces only FTS5-safe tokens and strips adversarial punctuation", () => {
    const corpus = [
      ' "quoted" (paren): foo*bar ^NOT AND OR -- !! ',
      "foo--bar...baz",
      " -edge- _mid_ .dot. ",
      "Café_Au-Lait v2.1.0 HTTP-200",
      "日本語、API：テスト！",
      "مَرْحَبًا، بالعالم؟",
      "नमस्ते, दुनिया!",
      "Привет — мир",
      "Αθήνα · Ελλάδα",
      "한국어 / 검색",
    ];
    for (const text of corpus) {
      const tokens = tokenizeMultilingual(text);
      expect(tokens.length).toBeGreaterThan(0);
      for (const token of tokens) {
        expect(isFts5SafeToken(token)).toBe(true);
        expect(token).not.toContain('"');
        expect(token).not.toContain("*");
        expect(token).not.toContain("^");
        expect(token).not.toContain("(");
        expect(token).not.toContain(")");
        expect(token).not.toContain(":");
        expect(token).toBe(token.toLowerCase());
        expect(token[0]).toMatch(/[\p{L}\p{N}]/u);
        expect(token[token.length - 1]).toMatch(/[\p{L}\p{N}\p{M}]/u);
      }
    }
    expect(tokenizeMultilingual("foo--bar...baz")).toEqual(["foo", "bar", "baz"]);
    expect(tokenizeMultilingual(" -edge- _mid_ .dot. ")).toEqual(["edge", "mid", "dot"]);
    expect(isFts5SafeToken("foo-")).toBe(false);
    expect(isFts5SafeToken('"foo"')).toBe(false);
    expect(isFts5SafeToken("")).toBe(false);
    expect(isFts5SafeToken("日本語")).toBe(true);
  });
});

describe("scoreMultilingualLexicalMatch", () => {
  test("matches English and recognises morphological/identifier variants", () => {
    const exact = scoreMultilingualLexicalMatch(
      "deploy tokenizer",
      "We deploy the multilingual tokenizer service",
    );
    expect(exact.score).toBeGreaterThan(0.8);
    expect(exact.score).toBeLessThanOrEqual(1);
    expect(exact.queryCoverage).toBe(1);
    expect(exact.isCrossScriptPair).toBe(false);
    expect(scoreMultilingualLexicalMatch("the and of", "the and of").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("deploy", "deployment").score).toBeGreaterThan(0.6);
    expect(scoreMultilingualLexicalMatch("HTTP-200", "http 200").score).toBeGreaterThan(0.8);
    expect(scoreMultilingualLexicalMatch("foo_bar", "foo bar").score).toBeGreaterThan(0.8);
    expect(scoreMultilingualLexicalMatch("deploy", "invoice").score).toBe(0);
  });

  test("scores German, Spanish, French, Russian and Greek after folding", () => {
    expect(scoreMultilingualLexicalMatch("Überprüfung", "uberprufung").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("Straße", "strasse").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("Kündigungsfrist", "kundigung").score).toBeGreaterThan(0);
    expect(scoreMultilingualLexicalMatch("niño", "nino").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("mañana", "manana").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("café", "cafe").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("cœur", "coeur").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("ёлка", "елка").score).toBe(1);
    expect(
      scoreMultilingualLexicalMatch("Привет", "привет мир").score,
    ).toBeGreaterThan(0.8);
    expect(scoreMultilingualLexicalMatch("Αθήνα", "αθηνα").score).toBe(1);
    expect(
      scoreMultilingualLexicalMatch("Αθήνα", "Αθήνα Ελλάδα").score,
    ).toBeGreaterThan(0.8);
    // Negative same-script controls.
    expect(scoreMultilingualLexicalMatch("café", "cheval").score).toBe(0);
    expect(scoreMultilingualLexicalMatch("Привет", "слово").score).toBe(0);
    expect(scoreMultilingualLexicalMatch("Αθήνα", "Σόφια").score).toBe(0);
    expect(scoreMultilingualLexicalMatch("café", "cheval").isCrossScriptPair).toBe(false);
  });

  test("scores Chinese, Japanese, Korean, Arabic and Hindi with script-aware subwords", () => {
    expect(scoreMultilingualLexicalMatch("東京大学", "東京大学").score).toBe(1);
    expect(scoreMultilingualLexicalMatch("東京", "東京都").score).toBeGreaterThan(0.75);
    const relatedCjk = scoreMultilingualLexicalMatch("東京大学", "京都大学").score;
    expect(relatedCjk).toBeGreaterThan(0.15);
    expect(relatedCjk).toBeLessThan(0.6);
    expect(scoreMultilingualLexicalMatch("東京大学", "飛行機").score).toBe(0);

    expect(
      scoreMultilingualLexicalMatch("日本語", "日本語の検索").score,
    ).toBeGreaterThan(0.7);
    expect(
      scoreMultilingualLexicalMatch("한국어 검색", "한국어 검색 엔진").score,
    ).toBeGreaterThan(0.8);
    expect(scoreMultilingualLexicalMatch("한국어", "일본어").score).toBe(0);

    expect(
      scoreMultilingualLexicalMatch("مَرْحَبًا", "مرحبا بالعالم").score,
    ).toBeGreaterThan(0.8);
    expect(scoreMultilingualLexicalMatch("مرحبا", "شكرا").score).toBe(0);
    expect(
      scoreMultilingualLexicalMatch("नमस्ते", "नमस्ते दुनिया").score,
    ).toBeGreaterThan(0.8);
    expect(scoreMultilingualLexicalMatch("नमस्ते", "धन्यवाद").score).toBe(0);
    // Negative CJK control sharing no subwords.
    expect(scoreMultilingualLexicalMatch("日本語", "飛行機").score).toBe(0);
  });

  test("flags cross-script pairs for adaptive neural routing", () => {
    const latinVsCjk = scoreMultilingualLexicalMatch("deploy", "東京");
    expect(latinVsCjk.score).toBe(0);
    expect(latinVsCjk.isCrossScriptPair).toBe(true);

    const arabicVsLatin = scoreMultilingualLexicalMatch("مرحبا", "TypeScript");
    expect(arabicVsLatin.score).toBe(0);
    expect(arabicVsLatin.isCrossScriptPair).toBe(true);

    const cyrillicVsLatin = scoreMultilingualLexicalMatch("Привет", "hello");
    expect(cyrillicVsLatin.score).toBe(0);
    expect(cyrillicVsLatin.isCrossScriptPair).toBe(true);

    const hanVsKana = scoreMultilingualLexicalMatch("東京", "こんにちは");
    expect(hanVsKana.isCrossScriptPair).toBe(false);

    const sameLatin = scoreMultilingualLexicalMatch("deploy", "deployment");
    expect(sameLatin.isCrossScriptPair).toBe(false);
  });

  test("matches code-switched queries and documents across scripts", () => {
    const latinJp = scoreMultilingualLexicalMatch(
      "deploy 日本語 API",
      "API 日本語 deploy",
    );
    expect(latinJp.score).toBe(1);
    expect(latinJp.isCrossScriptPair).toBe(false);
    expect(latinJp.matchedTokens).toContain("日本語");

    const arabicLatin = scoreMultilingualLexicalMatch(
      "مرحبا TypeScript",
      "TypeScript مرحبا",
    );
    expect(arabicLatin.score).toBe(1);
    expect(arabicLatin.isCrossScriptPair).toBe(false);

    const partial = scoreMultilingualLexicalMatch("مرحبا TypeScript", "TypeScript only");
    expect(partial.score).toBeGreaterThan(0.4);
    expect(partial.score).toBeLessThan(0.8);

    const crossMixed = scoreMultilingualLexicalMatch("deploy 日本語 API", "تطبيق");
    expect(crossMixed.score).toBe(0);
    expect(crossMixed.isCrossScriptPair).toBe(true);
  });

  test("returns bounded scores for empty/adversarial inputs", () => {
    const emptyQuery = scoreMultilingualLexicalMatch("", "deploy");
    expect(emptyQuery.score).toBe(0);
    expect(emptyQuery.isCrossScriptPair).toBe(false);
    const emptyDoc = scoreMultilingualLexicalMatch("deploy", "");
    expect(emptyDoc.score).toBe(0);
    const punctuationOnly = scoreMultilingualLexicalMatch("!!! ---", "deploy");
    expect(punctuationOnly.score).toBe(0);
    const same = scoreMultilingualLexicalMatch("日本語", "日本語");
    expect(same.score).toBe(1);
    expect(same.score).toBeGreaterThanOrEqual(0);
    expect(same.score).toBeLessThanOrEqual(1);
  });
});
