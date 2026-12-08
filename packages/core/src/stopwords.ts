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
