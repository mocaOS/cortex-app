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

/**
 * Function words for the other major retrieval languages. They are matched
 * against the tokenizer's folded token form, so accented and unaccented
 * spellings share one entry. Keeping them in the shared membership test lets
 * FTS query construction, the CPU reranker and the multilingual lexical
 * scorer agree on which surface tokens carry content.
 */
export const MULTILINGUAL_RETRIEVAL_STOPWORDS: ReadonlySet<string> = new Set([
  // Spanish
  "el", "los", "las", "un", "una", "unos", "unas", "de", "del", "en", "con",
  "por", "para", "que", "como", "donde", "cuando", "cual", "cuales", "quien",
  "es", "son", "fue", "fueron", "ser", "esta", "estan", "este", "estos",
  "estas", "ese", "esa", "esos", "esas", "su", "sus", "lo", "le", "les",
  "se", "al", "si", "no", "pero", "mas", "muy", "tambien", "porque", "entre",
  "sobre", "hasta", "desde", "sin", "ya", "hay", "tiene", "tienen",
  // French
  "le", "les", "la", "des", "du", "un", "une", "et", "en", "dans", "sur",
  "pour", "par", "avec", "sans", "que", "qui", "quoi", "dont", "ou", "est",
  "sont", "etait", "etaient", "etre", "ce", "cet", "cette", "ces", "son",
  "ses", "sa", "leur", "leurs", "au", "aux", "de", "du", "se", "ne", "pas",
  "plus", "mais", "comme", "quand", "comment", "pourquoi", "quelle", "quelles",
  "quel", "quels", "il", "elle", "ils", "elles", "nous", "vous", "on",
  // Portuguese
  "o", "os", "as", "um", "uma", "uns", "umas", "de", "do", "da", "dos",
  "das", "em", "no", "na", "nos", "nas", "por", "pelo", "pela", "para",
  "com", "sem", "que", "quem", "qual", "quais", "como", "onde", "quando",
  "e", "ou", "mas", "se", "nao", "mais", "muito", "sao", "foi", "ser",
  "esta", "estao", "este", "estes", "estas", "esse", "essa", "seu", "sua",
  "seus", "suas", "ao", "aos", "entre", "sobre", "ate", "desde", "porque",
  // Italian / Dutch
  "il", "lo", "gli", "di", "che", "non", "per", "con", "su", "tra", "fra",
  "del", "della", "dei", "delle", "degli", "al", "alla", "agli", "alle",
  "e", "o", "ma", "come", "dove", "quando", "quale", "quali", "sono",
  "het", "een", "van", "en", "in", "op", "te", "met", "voor", "naar", "dat",
  "die", "deze", "dit", "zijn", "wordt", "worden", "niet", "als", "om",
  // Arabic (normalized forms: hamza/alef and teh-marbuta folded by tokenizer)
  "في", "من", "علي", "الى", "الي", "ما", "هي", "هو", "هم", "التي", "الذي",
  "الذين", "عن", "مع", "او", "ثم", "لا", "هذا", "هذه", "ذلك", "تلك", "كان",
  "كانت", "يكون", "تكون", "حيث", "كما", "قد", "لقد", "بعد", "قبل", "بين",
  "حتى", "لكن", "ان", "انه", "انها", "كل", "بعض", "غير", "عند", "لدي",
  "كيف", "لماذا", "ماذا", "اين", "متى", "هل", "نعم", "ايضا", "فقط", "به",
  "بها", "فيه", "فيها", "عليه", "عليها", "منه", "منها", "عبر", "دون",
  // Greek
  "και", "το", "τα", "τη", "την", "τος", "του", "της", "των", "τον", "οι",
  "σε", "με", "για", "απο", "που", "να", "θα", "ειναι", "στο", "στη",
  "στην", "στον", "δεν", "μια", "ενα", "αλλα", "η", "ο", "ως", "οταν",
  "πώς", "πως", "τι", "ποιο", "ποια", "ποιοι", "ποιον",
  // Devanagari / Hindi (marks are part of the token, so entries mirror tokens)
  "के", "की", "का", "में", "से", "को", "और", "पर", "यह", "वह", "ये", "वे",
  "है", "हैं", "था", "थी", "थे", "एक", "कि", "ने", "तो", "भी", "जो", "क्या",
  "कहाँ", "कैसे", "कब", "क्यों", "लिए", "द्वारा", "साथ", "तक", "अपने",
  "अपनी", "अपना", "हो", "होता", "होती", "होते", "कर", "करने", "किया",
  "गया", "गई", "गए", "इस", "उस", "इन", "उन", "कोई", "कुछ", "सभी", "बहुत",
  // Russian
  "и", "в", "во", "не", "что", "он", "на", "я", "с", "со", "как", "а",
  "то", "все", "она", "так", "его", "но", "да", "ты", "к", "у", "же",
  "вы", "за", "бы", "по", "только", "ее", "мне", "было", "вот", "от",
  "меня", "еще", "нет", "о", "из", "ему", "теперь", "когда", "даже", "ну",
  "вдруг", "ли", "если", "уже", "или", "ни", "быть", "был", "него", "до",
  "вас", "опять", "уж", "вам", "ведь", "там", "потом", "себя", "ничего",
  "ей", "может", "они", "тут", "где", "есть", "надо", "ней", "для", "мы",
  "тебя", "их", "чем", "была", "сам", "чтоб", "без", "чего", "раз", "тоже",
  "себе", "под", "будет", "тогда", "кто", "этот", "того", "потому", "этого",
  "какой", "совсем", "ним", "здесь", "этом", "один", "почти", "мой", "тем",
  "чтобы", "нее", "сейчас", "были", "куда", "зачем", "всех", "никогда",
  "можно", "при", "после", "над", "больше", "тот", "через", "эти", "нас",
  "про", "всего", "них", "какая", "много", "эту", "моя", "впрочем", "свою",
  "этой", "перед", "иногда", "лучше", "чуть", "том", "нельзя", "такой",
  "им", "более", "всегда", "конечно", "всю", "между",
]);

/** Single-character alphabetic tokens ("a", "i", "x") carry no signal — digits do. */
const SINGLE_ALPHA = /^\p{L}$/u;

/**
 * Sub-word forms of one alphanumeric token: splits at letter/digit
 * boundaries and keeps the adjacent joins (`bcl2` -> `bcl`, `2`;
 * `foxo3a` -> `foxo`, `3`, `a`, `foxo3`, `3a`).
 *
 * FTS5's unicode61 tokenizer breaks a hyphenated identifier (`BCL-2` ->
 * `bcl`, `2`; `FOXO3` stays `foxo3`), so a joined query identifier only
 * matches when its morphological pieces are searched too. Pure, deterministic
 * and order-preserving; the original token is returned first.
 */
export function alphanumericSubTokens(token: string): string[] {
  const lower = String(token ?? "").toLowerCase();
  if (lower.length === 0) return [];
  const out: string[] = [lower];
  const seen = new Set<string>([lower]);
  const push = (piece: string): void => {
    if (piece.length === 0 || seen.has(piece)) return;
    seen.add(piece);
    out.push(piece);
  };
  let hasLetter = false;
  let hasDigit = false;
  for (const code of lower) {
    if (code >= "a" && code <= "z") hasLetter = true;
    else if (code >= "0" && code <= "9") hasDigit = true;
    else if (code.codePointAt(0)! > 127) hasLetter = true;
  }
  if (!hasLetter || !hasDigit) return out;
  const parts = lower.match(/\p{L}+|\p{N}+/gu) ?? [];
  for (const part of parts) push(part);
  for (let index = 0; index + 1 < parts.length; index += 1) {
    push(`${parts[index] ?? ""}${parts[index + 1] ?? ""}`);
  }
  return out;
}

/** True when `token` is a bilingual function word or a lone alphabetic letter. */
export function isRetrievalStopword(token: string): boolean {
  if (token.length === 0) return true;
  if (RETRIEVAL_STOPWORDS.has(token)) return true;
  // The multilingual vocabulary applies to non-ASCII / non-Latin script
  // tokens so short Latin function words shared with English/German content
  // ("en", "de", "come", "son", "plus", ...) never change historical English
  // lexical tokenization.
  if (MULTILINGUAL_RETRIEVAL_STOPWORDS.has(token) && /[^\x00-\x7F]/u.test(token)) {
    return true;
  }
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
const RETRIEVAL_STEM_CACHE = new Map<string, string>();
const RETRIEVAL_STEM_CACHE_LIMIT = 65536;

export function retrievalStem(token: string): string {
  const cached = RETRIEVAL_STEM_CACHE.get(token);
  if (cached !== undefined) return cached;
  const lower = token.toLowerCase();
  let result = lower;
  if (lower.length > 3) {
    for (const suffix of INFLECTION_SUFFIXES) {
      if (!lower.endsWith(suffix)) continue;
      const stem = lower.slice(0, lower.length - suffix.length);
      if (stem.length < 3) continue;
      if (suffix === "ies" || suffix === "ied") {
        result = `${stem}y`;
        break;
      }
      if (suffix === "s" && !stem.endsWith("s")) {
        result = stem;
        break;
      }
      if (suffix === "s") continue;
      result = stem;
      break;
    }
  }
  if (RETRIEVAL_STEM_CACHE.size >= RETRIEVAL_STEM_CACHE_LIMIT) {
    const oldest = RETRIEVAL_STEM_CACHE.keys().next().value;
    if (oldest !== undefined) RETRIEVAL_STEM_CACHE.delete(oldest);
  }
  RETRIEVAL_STEM_CACHE.set(token, result);
  return result;
}


/* -------------------------------------------------------------------------- */
/* Algorithmic German compound splitter (general stem endings + Fugen)        */
/* -------------------------------------------------------------------------- */

/**
 * General German derivational and inflectional stem endings, folded to ASCII
 * (umlauts -> base vowel, eszett -> ss), longest first.
 */
const GENERAL_STEM_ENDINGS: ReadonlyArray<string> = [
  "isierung", "ierung", "schaft", "heit", "keit", "itaet", "itat",
  "tion", "sion", "ung", "ion", "enz", "anz", "ismus",
  "isch", "lich", "bar", "sam", "los", "voll", "reich", "arm",
  "ist", "nis", "sal", "tum", "ling", "chen", "lein", "eur",
  "iv", "al", "ell", "ig", "ur", "or", "er", "el", "en", "em",
  "es", "ik", "e", "n", "s",
];

/** Strong derivational endings that reliably close a German stem. */
const GENERAL_STRONG_ENDINGS: ReadonlyArray<string> = [
  "isierung", "ierung", "schaft", "heit", "keit", "itaet", "itat",
  "tion", "sion", "ung", "ion", "enz", "anz", "ismus",
  "isch", "lich", "bar", "sam", "los", "voll", "reich", "arm",
  "ist", "nis", "sal", "tum", "ling", "chen", "lein", "ik",
];

/** German Fugen (linking) morphemes stripped at constituent boundaries. */
const GENERAL_FUGEN: ReadonlyArray<string> = ["es", "en", "n", "s"];

/** Trailing inflection suffixes stripped from the final constituent. */
const GENERAL_TAIL_INFLECTIONS: ReadonlyArray<string> = ["en", "er", "es", "em", "e"];

/** Fold a German surface word while remembering each folded char's origin. */
function foldGermanWithMap(normalized: string): { folded: string; origins: number[] } {
  let folded = "";
  const origins: number[] = [];
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]!;
    let mapped: string;
    if (character === "ä") mapped = "a";
    else if (character === "ö") mapped = "o";
    else if (character === "ü") mapped = "u";
    else if (character === "ß") mapped = "ss";
    else mapped = character;
    for (let offset = 0; offset < mapped.length; offset += 1) {
      folded += mapped[offset]!;
      origins.push(index);
    }
  }
  origins.push(normalized.length);
  return { folded, origins };
}

const FOLDED_KNOWN_MORPHEMES: ReadonlyArray<{ canonical: string; folded: string }> =
  (() => {
    const seen = new Set<string>();
    const entries: Array<{ canonical: string; folded: string }> = [];
    for (const canonical of GERMAN_COMPOUND_MORPHEMES) {
      const folded = foldGerman(canonical);
      if (folded.length < 3 || seen.has(folded)) continue;
      seen.add(folded);
      entries.push({ canonical, folded });
    }
    return entries.sort((a, b) => b.folded.length - a.folded.length);
  })();
const FOLDED_KNOWN_MORPHEME_SET: ReadonlySet<string> = new Set(
  FOLDED_KNOWN_MORPHEMES.map((entry) => entry.folded),
);

const GENERAL_COMPOUND_SPLIT_CACHE_LIMIT = 20_000;
const generalCompoundSplitCache = new Map<string, string[]>();

/**
 * Deterministic algorithmic German compound splitter.
 *
 * Splits a token of at least eight letters into constituents using only
 * general surface morphology: the pre-existing {@link GERMAN_COMPOUND_MORPHEMES}
 * stem set, general German stem endings, Fugen (`-s-`, `-n-`, `-es-`, `-en-`)
 * and trailing inflection stripping. No topic list or fixture vocabulary is
 * consulted; unknown tokens simply return `[]`. Never throws and is bounded by
 * a small insertion-cleared memo.
 */
export function splitGermanCompoundGeneral(token: string): string[] {
  const normalized = String(token ?? "").normalize("NFKC").toLowerCase();
  if (normalized.length < 8 || !/^\p{L}+$/u.test(normalized)) return [];
  const cached = generalCompoundSplitCache.get(normalized);
  if (cached !== undefined) return cached;

  const { folded, origins } = foldGermanWithMap(normalized);
  const minPart = /[äöüß]/u.test(normalized) ? 3 : 4;
  const sliceOriginal = (from: number, to: number): string =>
    normalized.slice(origins[from] ?? 0, origins[to] ?? normalized.length);
  const endsWithAny = (value: string, endings: ReadonlyArray<string>): boolean => {
    for (const ending of endings) {
      if (value.length >= ending.length && value.endsWith(ending)) return true;
    }
    return false;
  };
  const memo = new Map<number, string[] | null>();

  const finalPart = (cursor: number): string | null => {
    if (folded.length - cursor < minPart) return null;
    let end = folded.length;
    const value = folded.slice(cursor);
    for (const tail of GENERAL_TAIL_INFLECTIONS) {
      if (!value.endsWith(tail)) continue;
      if (tail === "e" && value.endsWith("ie")) continue;
      const baseLength = value.length - tail.length;
      if (baseLength >= minPart) {
        end = cursor + baseLength;
        break;
      }
    }
    return sliceOriginal(cursor, end);
  };

  const boundaryPriority = (left: string, right: string): number | null => {
    const leftKnown = FOLDED_KNOWN_MORPHEME_SET.has(left);
    const leftStrong = endsWithAny(left, GENERAL_STRONG_ENDINGS);
    let weakEnding: string | undefined;
    for (const ending of GENERAL_STEM_ENDINGS) {
      if (left.length > ending.length && left.endsWith(ending)) {
        weakEnding = ending;
        break;
      }
    }
    const weakBase = weakEnding !== undefined
      ? left.slice(0, left.length - weakEnding.length)
      : left;
    const leftWeak =
      weakEnding !== undefined &&
      left.length >= 6 &&
      (weakEnding.length > 1 ||
        FOLDED_KNOWN_MORPHEME_SET.has(weakBase) ||
        endsWithAny(weakBase, GENERAL_STRONG_ENDINGS));
    const rightStartsConsonant = /^[bcdfghjklmnpqrstvwxyz]/u.test(right);
    const rightStrong = endsWithAny(right, GENERAL_STRONG_ENDINGS);
    const rightWeak = endsWithAny(right, GENERAL_STEM_ENDINGS);
    if (leftKnown) return 0;
    if (leftStrong) return 1;
    if (leftWeak) return 2;
    if (
      rightStrong &&
      rightStartsConsonant &&
      right.length >= 5 &&
      left.length >= 5 &&
      /[bcdfghjklmnpqrstvwxyz]$/u.test(left)
    ) {
      return 3;
    }
    if (
      rightWeak &&
      rightStartsConsonant &&
      ((/[bcdfghjklmnpqrstvwxyz]$/u.test(left) &&
        left.length >= 4 &&
        right.length >= 4) ||
        (left.length >= 5 && right.length >= 5))
    ) {
      return 4;
    }
    return null;
  };

  const stripTrailingFugen = (left: string): string => {
    for (const fugen of GENERAL_FUGEN) {
      if (!left.endsWith(fugen)) continue;
      const base = left.slice(0, left.length - fugen.length);
      if (base.length < minPart) continue;
      if (
        FOLDED_KNOWN_MORPHEME_SET.has(base) ||
        endsWithAny(base, GENERAL_STEM_ENDINGS)
      ) {
        return base;
      }
    }
    return left;
  };

  const rightVariants = (end: number): number[] => {
    const variants: number[] = [end];
    const right = folded.slice(end);
    for (const fugen of GENERAL_FUGEN) {
      if (!right.startsWith(fugen)) continue;
      const next = end + fugen.length;
      if (folded.length - next < minPart) continue;
      const remainder = folded.slice(next);
      if (
        FOLDED_KNOWN_MORPHEME_SET.has(remainder) ||
        endsWithAny(remainder, GENERAL_STRONG_ENDINGS) ||
        remainder.length <= 4
      ) {
        variants.push(next);
        break;
      }
    }
    return variants;
  };

  const segment = (cursor: number): string[] | null => {
    if (cursor >= folded.length) return [];
    if (memo.has(cursor)) return memo.get(cursor) ?? null;
    const remaining = folded.length - cursor;
    if (remaining < minPart) {
      memo.set(cursor, null);
      return null;
    }

    let best: { leftEnd: number; rightStart: number; priority: number; known: number } | null = null;
    for (let end = cursor + minPart; end <= folded.length - minPart; end += 1) {
      const leftRaw = folded.slice(cursor, end);
      if (!leftRaw) continue;
      for (const rightStart of rightVariants(end)) {
        const right = folded.slice(rightStart);
        if (right.length < minPart) continue;
        const priority = boundaryPriority(leftRaw, right);
        if (priority === null) continue;
        const known = FOLDED_KNOWN_MORPHEME_SET.has(leftRaw) ? leftRaw.length : 0;
        let better = best === null || priority < best.priority;
        if (!better && best !== null && priority === best.priority) {
          if (priority === 0) {
            better =
              known > best.known ||
              (known === best.known &&
                (end < best.leftEnd ||
                  (end === best.leftEnd && rightStart > best.rightStart)));
          } else if (priority === 3) {
            better =
              end > best.leftEnd ||
              (end === best.leftEnd && rightStart > best.rightStart);
          } else {
            better =
              end < best.leftEnd ||
              (end === best.leftEnd && rightStart > best.rightStart);
          }
        }
        if (better) best = { leftEnd: end, rightStart, priority, known };
      }
    }

    let result: string[] | null = null;
    if (best !== null) {
      const leftFolded = stripTrailingFugen(folded.slice(cursor, best.leftEnd));
      const leftStartFolded = cursor;
      const leftOriginalStart = origins[leftStartFolded] ?? 0;
      const leftOriginalEnd = origins[leftStartFolded + leftFolded.length] ?? normalized.length;
      const leftPart = normalized.slice(leftOriginalStart, leftOriginalEnd);
      const suffixPart = finalPart(best.rightStart);
      if (suffixPart !== null && leftPart.length >= Math.min(3, minPart)) {
        result = [leftPart, suffixPart];
      }
    }
    if (result === null) {
      const single = finalPart(cursor);
      result = single !== null ? [single] : null;
    }
    memo.set(cursor, result);
    return result;
  };

  const segmented = segment(0);
  let parts = segmented !== null && segmented.length >= 2 ? segmented : [];
  if (parts.length >= 2) {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      if (part.length < minPart || seen.has(part)) continue;
      seen.add(part);
      deduped.push(part);
    }
    parts = deduped.length >= 2 ? deduped : [];
  }
  if (generalCompoundSplitCache.size >= GENERAL_COMPOUND_SPLIT_CACHE_LIMIT) {
    generalCompoundSplitCache.clear();
  }
  generalCompoundSplitCache.set(normalized, parts);
  return parts;
}
