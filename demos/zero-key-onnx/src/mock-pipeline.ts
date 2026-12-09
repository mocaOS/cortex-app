/**
 * Deterministic, hermetic stand-in for a real ONNX feature-extraction
 * pipeline.
 *
 * It is ONLY used by `--offline-mock` and by `bun test`, so CI never downloads
 * a model. Each bilingual concept owns one orthogonal axis, which reproduces
 * the property under test — a German document and its English query land on
 * the same vector while unrelated topics stay far apart — without pretending
 * to measure real neural quality. The live run uses the real
 * `@huggingface/transformers` pipeline instead.
 */

import type { OnnxFeaturePipeline, OnnxPipelineFactory } from "@mocaos/cortex-core";

interface Concept {
  name: string;
  keywords: string[];
}

/** Order is the axis assignment; keep `< dim` for both presets. */
const CONCEPTS: Concept[] = [
  { name: "notice-period", keywords: ["kündigungsfrist", "firmenkunden", "notice", "corporate"] },
  {
    name: "power-outage-plan",
    keywords: ["stromausfall", "rechenzentrum", "notfallplan", "contingency", "outage"],
  },
  {
    name: "billing-window",
    keywords: ["wartungsfenster", "abrechnungsverbund", "maintenance", "billing", "quarterly"],
  },
  {
    name: "office-key",
    keywords: ["pförtnerin", "beschäftigte", "schlüssel", "concierge", "hires", "office"],
  },
  {
    name: "refund-approval",
    keywords: ["rückzahlungen", "genehmigt", "refunds", "finance", "approval"],
  },
  {
    name: "lift-inspection",
    keywords: ["fahrstuhl", "nebengebäude", "dienstag", "lift", "annex"],
  },
  {
    name: "backup-generator",
    keywords: ["ersatzstromerzeuger", "mittwoch", "generator", "backup"],
  },
  {
    name: "visitor-badge",
    keywords: ["besucher", "namensschild", "empfang", "guests", "badge", "front desk"],
  },
  {
    name: "record-retention",
    keywords: ["kundendaten", "vertragsende", "gelöscht", "records", "erased", "contract"],
  },
  {
    name: "northern-depot",
    keywords: ["lieferung", "lager", "donnerstag", "shipment", "depot", "thursday"],
  },
  {
    name: "confidential-vault",
    keywords: ["tresor", "geheimcode", "vault", "unlock", "combination", "safe"],
  },
];

export const MOCK_CONCEPT_COUNT = CONCEPTS.length;

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Exposed for tests: which mock concept a text maps to (or -1 for off-corpus). */
export function mockConceptOf(text: string): number {
  const haystack = text.toLowerCase();
  return CONCEPTS.findIndex((concept) =>
    concept.keywords.some((keyword) => haystack.includes(keyword)),
  );
}

function vectorFor(text: string, dim: number): Float32Array {
  const vector = new Float32Array(dim);
  const matched = CONCEPTS.map((_, index) => index).filter((index) =>
    CONCEPTS[index]!.keywords.some((keyword) => text.toLowerCase().includes(keyword)),
  );
  if (matched.length > 0) {
    for (const index of matched) vector[index] = 1;
  } else {
    // Off-corpus control: keep it orthogonal to every concept axis.
    const span = Math.max(1, dim - CONCEPTS.length);
    const axis = CONCEPTS.length + (fnv1a(text) % span);
    vector[axis] = 1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  const inv = norm === 0 ? 0 : 1 / Math.sqrt(norm);
  for (let i = 0; i < vector.length; i += 1) vector[i] = (vector[i] ?? 0) * inv;
  return vector;
}

export const mockPipeline: OnnxFeaturePipeline = async (texts) => {
  const rows = Array.isArray(texts) ? texts : [texts];
  const dim = 256;
  const data = new Float32Array(rows.length * dim);
  rows.forEach((text, row) => {
    data.set(vectorFor(text, dim), row * dim);
  });
  return { data, dims: [rows.length, dim] };
};

export function buildMockPipelineFactory(dim = 256): OnnxPipelineFactory {
  return async (_task, _model, _options) => {
    void dim;
    return async (texts) => {
      const rows = Array.isArray(texts) ? texts : [texts];
      const data = new Float32Array(rows.length * dim);
      rows.forEach((text, row) => {
        data.set(vectorFor(text, dim), row * dim);
      });
      return { data, dims: [rows.length, dim] };
    };
  };
}
