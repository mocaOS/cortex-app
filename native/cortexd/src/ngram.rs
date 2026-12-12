//! Deterministic n-gram hash embedder `cortex-ngram-hash-v2@256`.
//!
//! Byte-for-byte port of `DeterministicMultilingualEmbedder` in
//! `packages/core/src/embedder.ts` (the Tier 0 embedder, no model, no ONNX):
//!
//! - NFKC → lower-case, then `[\p{L}\p{N}]+` tokenization;
//! - bilingual retrieval stopwords dropped *without* losing their position,
//!   so `budget of finance` and `budget finance` never share a bigram;
//! - content-word, boundary-padded character 3–5 gram, German compound and
//!   adjacent content-bigram features, plus a light length/first-word shape
//!   signal;
//! - FNV-1a over UTF-16 code units (the JS `charCodeAt` unit, not the Rust
//!   `char`), two independent salts for index and sign;
//! - `f64` feature accumulation rounded to `f32` per slot, exactly like a
//!   `Float32Array` store, then L2 normalisation.
//!
//! The output is a 256-dimensional unit vector. Binary quantization
//! ([`crate::vector::quantize_binary`]) is therefore 8 × `u32` = 32 bytes, the
//! row size in docs/v2/11 §6.4.1.

use std::collections::HashSet;
use std::sync::OnceLock;

use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;

use crate::model::{OwnerType, VectorInput};
use crate::vector;

/// Embedder id stamped on every native vector row.
pub const EMBEDDER_ID: &str = "cortex-ngram-hash-v2@256";

/// Vector width. A multiple of 32 by contract.
pub const DIM: u32 = 256;

const WORD_WEIGHT: f64 = 1.2;
const BIGRAM_WEIGHT: f64 = 0.8;
const GRAM_WEIGHT: f64 = 0.35;
const MIN_GRAM: usize = 3;
const MAX_GRAM: usize = 5;
const COMPOUND_WEIGHT: f64 = WORD_WEIGHT * 0.6;
const SHAPE_LENGTH_WEIGHT: f64 = 0.1;
const SHAPE_FIRST_WEIGHT: f64 = 0.15;

const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;
const SIGN_SALT: u32 = 0x9e37_79b9;

// ---------------------------------------------------------------------------
// Shared bilingual vocabulary (packages/core/src/stopwords.ts)
// ---------------------------------------------------------------------------

/// English + German function words that carry no retrieval signal.
/// Kept literal so a reviewer can diff it against `stopwords.ts`.
const RETRIEVAL_STOPWORDS: &[&str] = &[
    // English articles / determiners / quantifiers
    "a",
    "an",
    "the",
    "this",
    "that",
    "these",
    "those",
    "each",
    "every",
    "either",
    "neither",
    "both",
    "all",
    "any",
    "some",
    "no",
    "none",
    "such",
    "own",
    "same",
    "other",
    "another",
    "much",
    "many",
    "more",
    "most",
    "few",
    "fewer",
    "several",
    // English pronouns
    "i",
    "me",
    "my",
    "mine",
    "myself",
    "you",
    "your",
    "yours",
    "yourself",
    "he",
    "him",
    "his",
    "himself",
    "she",
    "her",
    "hers",
    "herself",
    "it",
    "its",
    "itself",
    "we",
    "us",
    "our",
    "ours",
    "ourselves",
    "they",
    "them",
    "their",
    "theirs",
    "themselves",
    "one",
    "ones",
    "who",
    "whom",
    "whose",
    "which",
    "what",
    "whatever",
    "whoever",
    "someone",
    "somebody",
    "something",
    "anyone",
    "anybody",
    "anything",
    "everyone",
    "everybody",
    "everything",
    "nobody",
    "nothing",
    // English auxiliaries / modals / copulas
    "be",
    "am",
    "is",
    "are",
    "was",
    "were",
    "been",
    "being",
    "do",
    "does",
    "did",
    "done",
    "doing",
    "have",
    "has",
    "had",
    "having",
    "will",
    "would",
    "shall",
    "should",
    "can",
    "could",
    "may",
    "might",
    "must",
    "ought",
    "need",
    "needs",
    "let",
    "lets",
    "get",
    "gets",
    "got",
    "gotten",
    // English prepositions / particles / conjunctions
    "of",
    "in",
    "on",
    "at",
    "to",
    "for",
    "from",
    "by",
    "with",
    "without",
    "within",
    "into",
    "onto",
    "upon",
    "over",
    "under",
    "above",
    "below",
    "between",
    "among",
    "through",
    "throughout",
    "during",
    "before",
    "after",
    "since",
    "until",
    "till",
    "about",
    "against",
    "around",
    "across",
    "along",
    "behind",
    "beside",
    "besides",
    "beyond",
    "near",
    "off",
    "out",
    "up",
    "down",
    "per",
    "via",
    "versus",
    "vs",
    "and",
    "or",
    "but",
    "nor",
    "so",
    "yet",
    "if",
    "then",
    "than",
    "because",
    "while",
    "whereas",
    "although",
    "though",
    "unless",
    "whether",
    "as",
    "also",
    "too",
    "very",
    "just",
    "only",
    "even",
    "still",
    "again",
    "ever",
    "never",
    "not",
    "here",
    "there",
    "when",
    "where",
    "why",
    "how",
    "however",
    "therefore",
    "thus",
    "hence",
    "moreover",
    "furthermore",
    "meanwhile",
    "otherwise",
    "instead",
    "already",
    "almost",
    "quite",
    "rather",
    "perhaps",
    "maybe",
    "indeed",
    "according",
    "regarding",
    "concerning",
    "respectively",
    "etc",
    "eg",
    "ie",
    // German articles / determiners / pronouns
    "der",
    "die",
    "das",
    "den",
    "dem",
    "des",
    "ein",
    "eine",
    "einen",
    "einem",
    "einer",
    "eines",
    "kein",
    "keine",
    "keinen",
    "keinem",
    "keiner",
    "dieser",
    "diese",
    "dieses",
    "diesen",
    "diesem",
    "jener",
    "jene",
    "jenes",
    "welcher",
    "welche",
    "welches",
    "welchen",
    "welchem",
    "mancher",
    "manche",
    "manches",
    "jeder",
    "jede",
    "jedes",
    "alle",
    "alles",
    "beide",
    "einige",
    "etliche",
    "mehrere",
    "ich",
    "du",
    "er",
    "sie",
    "es",
    "wir",
    "ihr",
    "mich",
    "dich",
    "sich",
    "uns",
    "euch",
    "mir",
    "dir",
    "ihm",
    "ihnen",
    "mein",
    "meine",
    "meinen",
    "meinem",
    "dein",
    "deine",
    "deinen",
    "sein",
    "seine",
    "seinen",
    "seinem",
    "ihre",
    "ihren",
    "ihrem",
    "unser",
    "unsere",
    "unseren",
    "euer",
    "eure",
    "euren",
    // German auxiliaries / modals / copulas
    "bin",
    "bist",
    "ist",
    "sind",
    "seid",
    "war",
    "waren",
    "gewesen",
    "werde",
    "werden",
    "wird",
    "wurde",
    "wurden",
    "worden",
    "habe",
    "hast",
    "hat",
    "haben",
    "hatte",
    "hatten",
    "gehabt",
    "kann",
    "kannst",
    "können",
    "konnte",
    "konnten",
    "muss",
    "musst",
    "müssen",
    "musste",
    "soll",
    "sollst",
    "sollen",
    "sollte",
    "will",
    "willst",
    "wollen",
    "wollte",
    "darf",
    "darfst",
    "dürfen",
    "durfte",
    "mag",
    "mögen",
    "möchte",
    "lässt",
    "lassen",
    "würde",
    "würden",
    // German prepositions / conjunctions / adverbs
    "und",
    "oder",
    "aber",
    "sondern",
    "denn",
    "weil",
    "obwohl",
    "während",
    "falls",
    "sofern",
    "dass",
    "daß",
    "ob",
    "als",
    "wie",
    "wenn",
    "dann",
    "doch",
    "auch",
    "nicht",
    "keineswegs",
    "nur",
    "noch",
    "schon",
    "bereits",
    "sehr",
    "so",
    "zu",
    "zum",
    "zur",
    "im",
    "am",
    "auf",
    "aus",
    "bei",
    "beim",
    "mit",
    "nach",
    "von",
    "vom",
    "vor",
    "für",
    "fur",
    "über",
    "uber",
    "unter",
    "neben",
    "zwischen",
    "gegen",
    "ohne",
    "um",
    "durch",
    "seit",
    "bis",
    "hier",
    "dort",
    "da",
    "damit",
    "dabei",
    "dafür",
    "dazu",
    "daher",
    "deshalb",
    "deswegen",
    "jedoch",
    "zudem",
    "außerdem",
    "allerdings",
    "etwa",
    "circa",
    "ca",
    "bzw",
    "usw",
    "zwar",
    "eben",
    "halt",
    "mal",
];

fn stopwords() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| RETRIEVAL_STOPWORDS.iter().copied().collect())
}

/// German compound morphemes used by the deterministic splitter
/// (`GERMAN_COMPOUND_MORPHEMES` in `stopwords.ts`).
const GERMAN_COMPOUND_MORPHEMES: &[&str] = &[
    "datenschutz",
    "kündigung",
    "verwaltung",
    "sicherheit",
    "richtlinie",
    "zahlung",
    "löschung",
    "prüfung",
    "notfall",
    "speicher",
    "zugriff",
    "bericht",
    "antrag",
    "freigabe",
    "betrieb",
    "störung",
    "netzwerk",
    "schlüssel",
    "vertrag",
    "dienst",
    "frist",
    "system",
    "daten",
    "konto",
    "kunde",
    "projekt",
    "stelle",
    "kosten",
    "grenze",
    "regel",
    "schutz",
    "punkt",
    "recht",
    "pflicht",
    "dauer",
    "preis",
    "liste",
    "zeit",
    "team",
    "wert",
    "plan",
    "fall",
];

const GERMAN_INTERFIXES: &[&str] = &["es", "en", "s", "e", "n"];

/// Latin/English tails that mark a word as not a German compound.
const NON_GERMAN_TAILS: &[&str] = &[
    "ic", "al", "ou", "iv", "at", "is", "iz", "ing", "ed", "ly", "ness", "ment", "able", "ible",
];

// ---------------------------------------------------------------------------
// Character classes
// ---------------------------------------------------------------------------

fn is_letter(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
    )
}

fn is_number(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::DecimalNumber
            | GeneralCategory::LetterNumber
            | GeneralCategory::OtherNumber
    )
}

/// True when `token` is a bilingual function word or a lone alphabetic letter.
pub fn is_retrieval_stopword(token: &str) -> bool {
    if token.is_empty() {
        return true;
    }
    if stopwords().contains(token) {
        return true;
    }
    token.encode_utf16().count() == 1
        && token.chars().next().map(is_letter).unwrap_or(false)
}

/// `[\p{L}\p{N}]+` tokenization over an already NFKC/lower-cased string.
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if is_letter(ch) || is_number(ch) {
            current.push(ch);
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

// ---------------------------------------------------------------------------
// German compound splitter (stopwords.ts::splitGermanCompound)
// ---------------------------------------------------------------------------

fn fold_german(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            'ä' => out.push('a'),
            'ö' => out.push('o'),
            'ü' => out.push('u'),
            'ß' => out.push_str("ss"),
            other => out.push(other),
        }
    }
    out
}

fn folded_morphemes() -> &'static [(String, String)] {
    static SET: OnceLock<Vec<(String, String)>> = OnceLock::new();
    SET.get_or_init(|| {
        let mut entries: Vec<(String, String)> = GERMAN_COMPOUND_MORPHEMES
            .iter()
            .map(|canonical| (canonical.to_string(), fold_german(canonical)))
            .collect();
        // Stable sort, longest folded morpheme first — the TS order.
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.1.len()));
        entries
    })
}

fn non_german_tail(tail: &str) -> bool {
    NON_GERMAN_TAILS
        .iter()
        .any(|prefix| tail.starts_with(prefix))
}

/// Deterministic German compound splitter: tokens of at least ten characters
/// that start with a known morpheme are split; interfixes are dropped only
/// when doing so unlocks the next constituent.
pub fn split_german_compound(token: &str) -> Vec<String> {
    let normalized: String = token.nfkc().collect();
    let normalized = normalized.to_lowercase();
    let folded = fold_german(&normalized);
    if normalized.encode_utf16().count() < 10 || !normalized.chars().all(is_letter) {
        return Vec::new();
    }
    // TS indexes and slices UTF-16 code units. Operate on the same units so a
    // non-ASCII/astral token cannot take a different branch here.
    let folded_units: Vec<u16> = folded.encode_utf16().collect();
    let morphemes: Vec<(&str, Vec<u16>)> = folded_morphemes()
        .iter()
        .map(|(canonical, folded)| (canonical.as_str(), folded.encode_utf16().collect()))
        .collect();

    let mut parts: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |part: &str| {
        if part.encode_utf16().count() < 3 || seen.contains(part) {
            return;
        }
        seen.insert(part.to_string());
        parts.push(part.to_string());
    };

    let mut cursor = 0usize;
    let mut hit_count = 0usize;
    while folded_units.len().saturating_sub(cursor) >= 4 {
        let rest = &folded_units[cursor..];
        let hit = morphemes.iter().find(|(_, folded)| {
            rest.starts_with(folded) && rest.len() - folded.len() >= 4
        });
        let Some((canonical, folded_hit)) = hit else {
            break;
        };
        push(canonical);
        cursor += folded_hit.len();
        hit_count += 1;
        for interfix in GERMAN_INTERFIXES {
            let rest_after = &folded_units[cursor..];
            let interfix_units: Vec<u16> = interfix.encode_utf16().collect();
            if !rest_after.starts_with(&interfix_units) {
                continue;
            }
            let after = cursor + interfix_units.len();
            if folded_units.len().saturating_sub(after) < 3 {
                continue;
            }
            let without_hit = morphemes
                .iter()
                .any(|(_, folded)| rest_after.starts_with(folded));
            let after_text = &folded_units[after..];
            let after_hit = morphemes
                .iter()
                .any(|(_, folded)| after_text.starts_with(folded));
            // "kostenstelle" must not lose the `s` of "stelle".
            if without_hit && !after_hit {
                break;
            }
            cursor = after;
            break;
        }
    }

    let tail = &folded_units[cursor..];
    let tail_text = String::from_utf16_lossy(tail);
    let tail_is_morpheme = morphemes
        .iter()
        .any(|(_, folded)| folded.as_slice() == tail);
    if tail.len() >= 4
        && (tail_is_morpheme || (tail.len() >= 6 && !non_german_tail(&tail_text)))
    {
        push(&tail_text);
    }

    if hit_count >= 1 && parts.len() >= 2 {
        parts
    } else {
        Vec::new()
    }
}

// ---------------------------------------------------------------------------
// Feature hashing
// ---------------------------------------------------------------------------

fn fnv1a_units(units: &[u16], seed: u32) -> u32 {
    let mut hash = seed;
    for unit in units {
        hash ^= u32::from(*unit);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

fn key_units(salt: &str, feature: &str) -> Vec<u16> {
    let mut units: Vec<u16> = salt.encode_utf16().collect();
    units.push(u16::from(b':'));
    units.extend(feature.encode_utf16());
    units
}

fn add_feature_units(vector: &mut [f32], units: &[u16], weight: f64) {
    let h1 = fnv1a_units(units, FNV_OFFSET);
    let h2 = fnv1a_units(units, SIGN_SALT);
    let index = (h1 as usize) % vector.len();
    let sign = if h2 & 0x1_0000 == 0 { 1.0 } else { -1.0 };
    // JS reads the Float32Array slot (f32→f64), adds a f64 product and stores
    // the rounded f32 back. Mirror that exactly.
    let next = f64::from(vector[index]) + sign * weight;
    vector[index] = next as f32;
}

fn add_feature(vector: &mut [f32], feature: &str, weight: f64, salt: &str) {
    let units = key_units(salt, feature);
    add_feature_units(vector, &units, weight);
}

fn add_gram(vector: &mut [f32], padded_units: &[u16], start: usize, length: usize, weight: f64) {
    let mut units: Vec<u16> = "gram".encode_utf16().collect();
    units.push(u16::from(b':'));
    units.extend_from_slice(&padded_units[start..start + length]);
    add_feature_units(vector, &units, weight);
}

/// `l2Normalize` from `embedder.ts`: f64 sum of f32 squares, f64 reciprocal
/// root, each slot rounded back to f32. A zero vector is returned unchanged.
fn l2_normalize(vector: &mut [f32]) {
    let mut sum = 0.0f64;
    for value in vector.iter() {
        sum += f64::from(*value) * f64::from(*value);
    }
    if sum == 0.0 {
        return;
    }
    let inverse = 1.0 / sum.sqrt();
    for value in vector.iter_mut() {
        *value = (f64::from(*value) * inverse) as f32;
    }
}

/// Embed one text, exactly like `DeterministicMultilingualEmbedder.embedSync`.
pub fn embed(text: &str) -> Vec<f32> {
    let normalized: String = text.nfkc().collect();
    let normalized = normalized.to_lowercase();
    let raw_words = tokenize(&normalized);

    let content_indexes: Vec<usize> = raw_words
        .iter()
        .enumerate()
        .filter(|(_, word)| !is_retrieval_stopword(word))
        .map(|(index, _)| index)
        .collect();
    let filtered = !content_indexes.is_empty();
    let feature_words: Vec<&String> = if filtered {
        content_indexes
            .iter()
            .map(|index| &raw_words[*index])
            .collect()
    } else {
        raw_words.iter().collect()
    };

    let mut vector = vec![0f32; DIM as usize];

    for word in &feature_words {
        add_feature(&mut vector, &format!("w:{word}"), WORD_WEIGHT, "word");
        let padded: Vec<u16> = {
            let mut units: Vec<u16> = vec![u16::from(b'_')];
            units.extend(word.encode_utf16());
            units.push(u16::from(b'_'));
            units
        };
        let max = MAX_GRAM.min(padded.len());
        for n in MIN_GRAM..=max {
            for start in 0..=(padded.len() - n) {
                add_gram(
                    &mut vector,
                    &padded,
                    start,
                    n,
                    GRAM_WEIGHT / ((n - 2) as f64),
                );
            }
        }
    }

    // Compound constituents share a light word feature so the analytical
    // phrasing lands near the closed compound.
    let mut compound_seen: HashSet<String> =
        feature_words.iter().map(|word| (*word).clone()).collect();
    for word in &feature_words {
        for part in split_german_compound(word) {
            if !compound_seen.insert(part.clone()) {
                continue;
            }
            add_feature(&mut vector, &format!("w:{part}"), COMPOUND_WEIGHT, "word");
        }
    }

    if filtered {
        for pair in content_indexes.windows(2) {
            let (left, right) = (pair[0], pair[1]);
            if right != left + 1 {
                continue;
            }
            add_feature(
                &mut vector,
                &format!("b:{}_{}", raw_words[left], raw_words[right]),
                BIGRAM_WEIGHT,
                "bigram",
            );
        }
    }

    if let Some(first) = feature_words.first() {
        add_feature(
            &mut vector,
            &format!("len:{}", feature_words.len().min(64)),
            SHAPE_LENGTH_WEIGHT,
            "shape",
        );
        add_feature(
            &mut vector,
            &format!("first:{first}"),
            SHAPE_FIRST_WEIGHT,
            "shape",
        );
    }

    l2_normalize(&mut vector);
    vector
}

/// Build the `VectorInput` row for one evidence/belief owner.
pub fn vector_for_content(
    owner_type: OwnerType,
    owner_id: &str,
    scope_id: &str,
    content: &str,
) -> VectorInput {
    let floats = embed(content);
    let binary = vector::quantize_binary(&floats);
    let int8 = vector::quantize_int8(&floats);
    VectorInput {
        owner_type,
        owner_id: owner_id.to_string(),
        scope_id: scope_id.to_string(),
        embedder_id: EMBEDDER_ID.to_string(),
        dim: DIM,
        binary,
        int8: Some(int8),
        float: Some(floats),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::sha256_hex;

    fn digest(vector: &[f32]) -> String {
        let mut bytes = Vec::with_capacity(vector.len() * 4);
        for value in vector {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        sha256_hex(&bytes)
    }

    #[test]
    fn vectors_match_the_typescript_fixtures_bit_for_bit() {
        // Fixture digests were produced by `DeterministicMultilingualEmbedder`
        // (packages/core/src/embedder.ts) and are asserted, not regenerated.
        let fixtures = [
            (
                "",
                "5f70bf18a086007016e948b04aed3b82103a36bea41755b6cddfaf10ace3c6ef",
            ),
            (
                "hello",
                "389b83683c82b32cbffd9177fc06e065715e4319823d3f78b9aec1e30c28a808",
            ),
            (
                "The quarterly pricing approval was signed by the board.",
                "1cd213fe13a5fba31c4d6e8a1632cc133e3163cbcc19fd26c230a379b0eaf71c",
            ),
            (
                "Kündigungsfrist",
                "e1cfc74a7d1cfcc15c038381c84a63758a3c2333363b20567b481270487ce0da",
            ),
            (
                "Frist für die Kündigung",
                "657b0d2494cf4b850164fa8634d6d11763fd5393aa68edcf61a4e0cc4cac346d",
            ),
            (
                "Das Budget der Finanzabteilung ist genehmigt.",
                "39590302eef72861811160448e3175785081fb5890a6f47b59a37d234b4a6808",
            ),
        ];
        for (text, expected) in fixtures {
            assert_eq!(digest(&embed(text)), expected, "fixture text: {text:?}");
        }
    }

    #[test]
    fn vectors_are_unit_length_and_empty_is_zero() {
        let vector = embed("The quarterly pricing approval was signed by the board.");
        assert_eq!(vector.len(), DIM as usize);
        let norm: f32 = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-6, "norm={norm}");
        assert!(embed("").iter().all(|value| *value == 0.0));
    }

    #[test]
    fn unrelated_passages_score_below_near_paraphrases() {
        let target = embed("Kündigungsfrist");
        let paraphrase = embed("Frist für die Kündigung");
        let unrelated = embed("The weather in Berlin is cold and rainy today.");
        let near = crate::vector::cosine_f32(&target, &paraphrase);
        let far = crate::vector::cosine_f32(&target, &unrelated);
        assert!(near > 0.7, "paraphrase cosine {near}");
        assert!(far < 0.15, "unrelated cosine {far}");
    }

    #[test]
    fn tokenization_and_stopwords_match_the_shared_list() {
        assert_eq!(
            tokenize("The quarterly pricing-approval, 2027!"),
            vec!["The", "quarterly", "pricing", "approval", "2027"]
        );
        assert!(is_retrieval_stopword("the"));
        assert!(is_retrieval_stopword("für"));
        assert!(is_retrieval_stopword("x"));
        assert!(!is_retrieval_stopword("5"));
        assert!(!is_retrieval_stopword("zephyrquill"));
        // U+10400 is one char but two UTF-16 code units; JS `length === 1`
        // is false, so the astral letter is not a lone-letter stopword.
        assert!(!is_retrieval_stopword("\u{10400}"));
    }

    #[test]
    fn compound_splitter_matches_the_documented_boundaries() {
        assert_eq!(
            split_german_compound("Kündigungsfrist"),
            vec!["kündigung", "frist"]
        );
        assert_eq!(
            split_german_compound("Datenschutzrichtlinie"),
            vec!["datenschutz", "richtlinie"]
        );
        assert_eq!(
            split_german_compound("kostenstelle"),
            vec!["kosten", "stelle"]
        );
        assert!(split_german_compound("systematically").is_empty());
        assert!(split_german_compound("informativeness").is_empty());
        // An astral tail is two UTF-16 code units in TypeScript; the splitter
        // must not truncate it at a char boundary or panic.
        let astral = split_german_compound("kündigungsfrist\u{10400}");
        assert_eq!(astral.len(), 2, "{astral:?}");
        assert_eq!(astral[0], "kündigung");
        // U+10400 lower-cases to U+10428 (Deseret small letter) in both engines.
        assert!(astral[1].ends_with("\u{10428}"), "{astral:?}");
    }

    #[test]
    fn binary_quantization_is_thirty_two_bytes_for_256_dimensions() {
        let input = vector_for_content(
            OwnerType::Evidence,
            "ev_test",
            "sc_test",
            "The quarterly pricing approval was signed by the board.",
        );
        assert_eq!(input.embedder_id, EMBEDDER_ID);
        assert_eq!(input.dim, 256);
        assert_eq!(input.binary.len(), 8);
        assert_eq!(input.int8.as_ref().map(Vec::len), Some(256));
        assert_eq!(vector::words_to_bytes(&input.binary).len(), 32);
    }

    #[test]
    fn embedder_is_deterministic_across_calls() {
        let text = "The quarterly pricing approval was signed by the board.";
        assert_eq!(embed(text), embed(text));
    }
}
