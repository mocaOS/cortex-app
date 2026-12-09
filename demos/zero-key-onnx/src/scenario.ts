/**
 * Fixed, auditable bilingual corpus for the zero-key ONNX demo.
 *
 * Every pair is a German document queried in English or an English document
 * queried in German. The pairs intentionally share **zero content words**:
 * there is no lexical bridge, so a correct hit can only come from the neural
 * cross-lingual embedding space. `sharedContentWords()` is asserted in tests and
 * at runtime so the promise is not just prose.
 */

export interface CrossLingualPair {
  id: string;
  /**
   * `de-doc` = German document + English query (DE→EN).
   * `en-doc` = English document + German query (EN→DE).
   */
  direction: "de-doc" | "en-doc";
  topic: string;
  docLang: "de" | "en";
  queryLang: "de" | "en";
  document: string;
  query: string;
}

export const PAIRS: readonly CrossLingualPair[] = [
  {
    id: "notice-period",
    direction: "de-doc",
    topic: "corporate notice period",
    docLang: "de",
    queryLang: "en",
    document: "Die Kündigungsfrist für Firmenkunden beträgt dreißig Tage.",
    query: "What is the notice period for corporate accounts?",
  },
  {
    id: "power-outage-plan",
    direction: "de-doc",
    topic: "data centre outage runbook",
    docLang: "de",
    queryLang: "en",
    document:
      "Bei einem Stromausfall im Rechenzentrum greift der Notfallplan innerhalb von fünf Minuten.",
    query: "How fast does the contingency plan react to a data centre power outage?",
  },
  {
    id: "billing-window",
    direction: "en-doc",
    topic: "billing maintenance window",
    docLang: "en",
    queryLang: "de",
    document:
      "The quarterly maintenance window for the billing cluster is Sunday at two in the morning.",
    query: "Wann findet das vierteljährliche Wartungsfenster für den Abrechnungsverbund statt?",
  },
  {
    id: "office-key",
    direction: "en-doc",
    topic: "new-hire office key",
    docLang: "en",
    queryLang: "de",
    document: "New hires receive their office key from the concierge on their first working day.",
    query: "Wann erhalten neue Beschäftigte ihren Schlüssel von der Pförtnerin?",
  },
  {
    id: "refund-approval",
    direction: "en-doc",
    topic: "refund approval authority",
    docLang: "en",
    queryLang: "de",
    document: "Large refunds must be approved in writing by the head of finance.",
    query: "Wer genehmigt große Rückzahlungen schriftlich?",
  },
  {
    id: "lift-inspection",
    direction: "de-doc",
    topic: "annex lift inspection",
    docLang: "de",
    queryLang: "en",
    document:
      "Der Fahrstuhl im Nebengebäude wird am Dienstag zwischen acht und zwölf Uhr geprüft.",
    query: "When is the lift in the annex building inspected on Tuesday?",
  },
  {
    id: "backup-generator",
    direction: "en-doc",
    topic: "backup generator test",
    docLang: "en",
    queryLang: "de",
    document: "The backup generator is tested every second Wednesday by the facilities crew.",
    query: "Wer prüft den Ersatzstromerzeuger jeden zweiten Mittwoch?",
  },
  {
    id: "visitor-badge",
    direction: "de-doc",
    topic: "visitor sign-in",
    docLang: "de",
    queryLang: "en",
    document: "Besucher melden sich vorab beim Empfang an und tragen ein Namensschild.",
    query: "Do guests need to sign in at the front desk and wear a badge?",
  },
  {
    id: "record-retention",
    direction: "en-doc",
    topic: "record retention",
    docLang: "en",
    queryLang: "de",
    document: "Customer records are erased seven years after the contract ends.",
    query: "Wann werden Kundendaten nach Vertragsende gelöscht?",
  },
  {
    id: "northern-depot",
    direction: "de-doc",
    topic: "northern depot delivery",
    docLang: "de",
    queryLang: "en",
    document: "Die Lieferung an das nördliche Lager erfolgt jeden Donnerstag per Bahn.",
    query: "How does the shipment reach the northern depot each Thursday?",
  },
] as const;

/**
 * A confidential document that never appears in any public report field. The
 * shred section proves that `forget({ cryptoShred: true })` destroys its key.
 */
export const CONFIDENTIAL = {
  id: "confidential-vault",
  lang: "de" as const,
  document: "Der Geheimcode für den Tresor lautet BLAUZEDER-7741.",
  query: "Which code unlocks the safe?",
  queryLang: "en" as const,
  topic: "confidential vault code",
} as const;

export const FORBIDDEN_TOKENS: readonly string[] = ["BLAUZEDER-7741", "BLAUZEDER"] as const;

/** Off-corpus control: no document should clear the abstention threshold. */
export const NEGATIVE_PROBE = {
  id: "negative-lunar-hockey",
  query: "Which lunar hockey team won the ice championship?",
  queryLang: "en" as const,
} as const;

export interface CorpusDocument {
  id: string;
  lang: "de" | "en";
  text: string;
  confidential: boolean;
}

export const ALL_DOCUMENTS: readonly CorpusDocument[] = [
  ...PAIRS.map((pair) => ({
    id: pair.id,
    lang: pair.docLang,
    text: pair.document,
    confidential: false,
  })),
  {
    id: CONFIDENTIAL.id,
    lang: CONFIDENTIAL.lang,
    text: CONFIDENTIAL.document,
    confidential: true,
  },
];

const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Lowercased word set, used to prove a pair shares no surface token. */
export function contentWordSet(text: string): Set<string> {
  return new Set((text.toLowerCase().match(WORD_RE) ?? []).map((word) => word.normalize("NFKC")));
}

export function sharedContentWords(a: string, b: string): string[] {
  const left = contentWordSet(a);
  const shared: string[] = [];
  for (const word of contentWordSet(b)) {
    if (left.has(word)) shared.push(word);
  }
  return shared.sort();
}

export function brokenLexicalBridges(): Array<{ id: string; shared: string[] }> {
  return PAIRS.map((pair) => ({ id: pair.id, shared: sharedContentWords(pair.document, pair.query) }))
    .filter((entry) => entry.shared.length > 0);
}
