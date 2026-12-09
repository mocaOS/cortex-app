/**
 * Shared bilingual retrieval vocabulary.
 *
 * One authoritative home for three decisions that must agree across the
 * lexical (FTS5) and dense (embedder) legs:
 *
 * 1. {@link RETRIEVAL_STOPWORDS} — English + German function words that carry
 *    no retrieval signal. A query made only of these ("what is it?") must
 *    still fall back cleanly, so callers keep the unfiltered token list when
 *    filtering leaves nothing behind.
 * 2. {@link isRetrievalStopword} — the single membership test used by query
 *    tokenization and by embedder feature building.
 * 3. {@link retrievalStem} — a deliberately conservative English inflection
 *    stripper used only for candidate coverage re-scoring. FTS5's built-in
 *    `porter` tokenizer already stems both index and query; this stripper only
 *    keeps the JavaScript-side coverage ratio aligned with the same families
 *    (`inhibits` / `inhibition`, `replicated` / `replication`).
 */

/**
 * Function words (articles, pronouns, auxiliaries, prepositions, conjunctions,
 * question words, discourse adverbs) in English and German. Kept deliberately
 * conservative: anything that can be a distinctive content word in a domain
 * corpus (`may`, `will`, `can`, `still`) stays out of the dense-feature filter
 * only through this shared list, so the list is the review point.
 */
export const RETRIEVAL_STOPWORDS: ReadonlySet<string> = new Set([
  // English articles / determiners / quantifiers
  "a", "an", "the", "this", "that", "these", "those", "each", "every", "either",
  "neither", "both", "all", "any", "some", "no", "none", "such", "own", "same",
  "other", "another", "much", "many", "more", "most", "few", "fewer", "several",
  // English pronouns
  "i", "me", "my", "mine", "myself", "you", "your", "yours", "yourself", "he",
  "him", "his", "himself", "she", "her", "hers", "herself", "it", "its",
  "itself", "we", "us", "our", "ours", "ourselves", "they", "them", "their",
  "theirs", "themselves", "one", "ones", "who", "whom", "whose", "which",
  "what", "whatever", "whoever", "someone", "somebody", "something", "anyone",
  "anybody", "anything", "everyone", "everybody", "everything", "nobody",
  "nothing", "none",
  // English auxiliaries / modals / copulas
  "be", "am", "is", "are", "was", "were", "been", "being", "do", "does", "did",
  "done", "doing", "have", "has", "had", "having", "will", "would", "shall",
  "should", "can", "could", "may", "might", "must", "ought", "need", "needs",
  "let", "lets", "get", "gets", "got", "gotten",
  // English prepositions / particles / conjunctions
  "of", "in", "on", "at", "to", "for", "from", "by", "with", "without",
  "within", "into", "onto", "upon", "over", "under", "above", "below",
  "between", "among", "through", "throughout", "during", "before", "after",
  "since", "until", "till", "about", "against", "around", "across", "along",
  "behind", "beside", "besides", "beyond", "near", "off", "out", "up", "down",
  "per", "via", "versus", "vs", "and", "or", "but", "nor", "so", "yet", "if",
  "then", "than", "because", "while", "whereas", "although", "though",
  "unless", "whether", "as", "also", "too", "very", "just", "only", "even",
  "still", "again", "ever", "never", "not", "here", "there", "when", "where",
  "why", "how", "however", "therefore", "thus", "hence", "moreover",
  "furthermore", "meanwhile", "otherwise", "instead", "already", "almost",
  "quite", "rather", "perhaps", "maybe", "indeed", "according", "regarding",
  "concerning", "respectively", "etc", "eg", "ie",
  // German articles / determiners / pronouns
  "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem",
  "einer", "eines", "eines", "kein", "keine", "keinen", "keinem", "keiner",
  "dieser", "diese", "dieses", "diesen", "diesem", "jener", "jene", "jenes",
  "welcher", "welche", "welches", "welchen", "welchem", "mancher", "manche",
  "manches", "jeder", "jede", "jedes", "alle", "alles", "beide", "einige",
  "etliche", "mehrere", "ich", "du", "er", "sie", "es", "wir", "ihr", "mich",
  "dich", "sich", "uns", "euch", "mir", "dir", "ihm", "ihnen", "mein", "meine",
  "meinen", "meinem", "dein", "deine", "deinen", "sein", "seine", "seinen",
  "seinem", "ihre", "ihren", "ihrem", "unser", "unsere", "unseren", "euer",
  "eure", "euren",
  // German auxiliaries / modals / copulas
  "bin", "bist", "ist", "sind", "seid", "war", "waren", "gewesen", "werde",
  "werden", "wird", "wurde", "wurden", "worden", "habe", "hast", "hat",
  "haben", "hatte", "hatten", "gehabt", "kann", "kannst", "können", "konnte",
  "konnten", "muss", "musst", "müssen", "musste", "soll", "sollst", "sollen",
  "sollte", "will", "willst", "wollen", "wollte", "darf", "darfst", "dürfen",
  "durfte", "mag", "mögen", "möchte", "lässt", "lassen", "würde", "würden",
  // German prepositions / conjunctions / adverbs
  "und", "oder", "aber", "sondern", "denn", "weil", "obwohl", "während",
  "falls", "sofern", "dass", "daß", "ob", "als", "wie", "wenn", "dann",
  "doch", "auch", "nicht", "keineswegs", "nur", "noch", "schon", "bereits",
  "sehr", "so", "zu", "zum", "zur", "im", "in", "am", "an", "auf", "aus",
  "bei", "beim", "mit", "nach", "von", "vom", "vor", "für", "fur", "über",
  "uber", "unter", "neben", "zwischen", "gegen", "ohne", "um", "durch",
  "seit", "bis", "hier", "dort", "da", "damit", "dabei", "dafür", "dazu",
  "daher", "deshalb", "deswegen", "jedoch", "zudem", "außerdem", "allerdings",
  "etwa", "circa", "ca", "bzw", "usw", "zwar", "eben", "halt", "mal",
]);

/** Single-character alphabetic tokens ("a", "i", "x") carry no signal — digits do. */
const SINGLE_ALPHA = /^\p{L}$/u;

/** True when `token` is a bilingual function word or a lone alphabetic letter. */
export function isRetrievalStopword(token: string): boolean {
  if (token.length === 0) return true;
  if (RETRIEVAL_STOPWORDS.has(token)) return true;
  return token.length === 1 && SINGLE_ALPHA.test(token);
}

/**
 * German compound morphemes used for deterministic compound splitting.
 *
 * German noun compounds glue their constituents together ("Kündigungsfrist" =
 * "Kündigung" + "Frist"), and neither FTS5's `porter` tokenizer nor the hashed
 * n-gram embedder knows that. A document that phrases the same thing
 * analytically ("Frist für die Kündigung") therefore never matches the closed
 * compound. Splitting on a fixed morpheme list is cheap, deterministic and
 * bilingual-safe: the list only contains domain nouns that are almost never
 * prefixes of unrelated German words.
 */
export const GERMAN_COMPOUND_MORPHEMES: ReadonlyArray<string> = [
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

/** Fold umlauts / ß so ASCII-written compounds still split. */
function foldGerman(text: string): string {
  return text
    .replace(/ä/gu, "a")
    .replace(/ö/gu, "o")
    .replace(/ü/gu, "u")
    .replace(/ß/gu, "ss");
}

const FOLDED_MORPHEMES: ReadonlyArray<{ canonical: string; folded: string }> = GERMAN_COMPOUND_MORPHEMES.map(
  (canonical) => ({ canonical, folded: foldGerman(canonical) }),
).sort((a, b) => b.folded.length - a.folded.length);

const FOLDED_MORPHEME_SET: ReadonlySet<string> = new Set(FOLDED_MORPHEMES.map((entry) => entry.folded));

/** German interfixes that may glue two morphemes ("Kündigungsfrist"). */
const GERMAN_INTERFIXES: ReadonlyArray<string> = ["es", "en", "s", "e", "n"];

/**
 * Latin/English inflection tails ("systematically", "informativeness") mark an
 * English word whose first morpheme merely looks German; they never continue a
 * German compound, so the remainder is not emitted as a constituent.
 */
const NON_GERMAN_TAIL = /^(?:ic|al|ou|iv|at|is|iz|ing|ed|ly|ness|ment|able|ible)/u;

/**
 * Deterministic German compound splitter.
 *
 * Only tokens of at least ten characters that start with a known morpheme are
 * considered; returns the constituent tokens (canonical spelling, interfixes
 * dropped) or `[]` when the word does not split. Never throws, never allocates
 * per call beyond the result array.
 */
export function splitGermanCompound(token: string): string[] {
  const normalized = String(token ?? "").normalize("NFKC").toLowerCase();
  if (normalized.length < 10) return [];
  if (!/^\p{L}+$/u.test(normalized)) return [];
  const folded = foldGerman(normalized);
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (part: string): void => {
    if (part.length < 3 || seen.has(part)) return;
    seen.add(part);
    parts.push(part);
  };
  let cursor = 0;
  let morphemes = 0;
  while (folded.length - cursor >= 4) {
    const rest = folded.slice(cursor);
    const hit = FOLDED_MORPHEMES.find(
      (entry) => rest.startsWith(entry.folded) && rest.length - entry.folded.length >= 4,
    );
    if (!hit) break;
    push(hit.canonical);
    cursor += hit.folded.length;
    morphemes += 1;
    for (const interfix of GERMAN_INTERFIXES) {
      if (!folded.startsWith(interfix, cursor)) continue;
      const after = cursor + interfix.length;
      if (folded.length - after < 3) continue;
      const restWithout = folded.slice(cursor);
      const withoutHit = FOLDED_MORPHEMES.some((entry) => restWithout.startsWith(entry.folded));
      const afterHit = FOLDED_MORPHEMES.some((entry) =>
        folded.slice(after).startsWith(entry.folded),
      );
      // "kostenstelle" must not lose the s of "stelle"; only consume an
      // interfix when it actually unlocks the next constituent.
      if (withoutHit && !afterHit) break;
      cursor = after;
      break;
    }
  }
  const tail = folded.slice(cursor);
  if (
    tail.length >= 4 &&
    (FOLDED_MORPHEME_SET.has(tail) || (tail.length >= 6 && !NON_GERMAN_TAIL.test(tail)))
  ) {
    push(tail);
  }
  return morphemes >= 1 && parts.length >= 2 ? parts : [];
}

/**
 * Suffixes stripped for candidate-coverage scoring. Longest first so
 * `"inhibition"` loses `"ion"` rather than a stray `"n"`.
 */
const INFLECTION_SUFFIXES: ReadonlyArray<string> = [
  "ational", "ations", "ation", "ities", "ings", "ing", "ies", "ied", "ions",
  "ion", "ers", "er", "ed", "es", "s", "ly", "ment", "ness", "ity", "al",
  "ive", "ous", "ance", "ence", "ate", "ise", "ize",
];

/**
 * Conservative English inflection stripper: lowercase, strip one known suffix,
 * never shrink below three characters. Mirrors (approximately) what SQLite's
 * `porter` tokenizer does on both sides of an FTS5 index, so a JS-side coverage
 * ratio does not under-count morphologically matched documents.
 */
export function retrievalStem(token: string): string {
  const lower = token.toLowerCase();
  if (lower.length <= 3) return lower;
  for (const suffix of INFLECTION_SUFFIXES) {
    if (!lower.endsWith(suffix)) continue;
    const stem = lower.slice(0, lower.length - suffix.length);
    if (stem.length < 3) continue;
    if (suffix === "ies" || suffix === "ied") return `${stem}y`;
    if (suffix === "s" && !stem.endsWith("s")) return stem;
    if (suffix === "s") continue;
    return stem;
  }
  return lower;
}
