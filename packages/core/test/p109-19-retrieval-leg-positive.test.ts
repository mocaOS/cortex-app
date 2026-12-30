/**
 * Wave 109 lane 3 independent positive control for the extracted internal
 * retrieval candidate leg.
 *
 * Contract under test: packages/core/src/internal/retrieval-leg-seam.ts exports
 * scoreLexicalCharCandidateLeg(corpus, queryVector, limit, allowedIds?).
 * The leg consumes existing typed character n-gram buffers without copying or
 * mutating them and returns hits ordered by score DESC, id ASC.
 *
 * All expected ids and scores are derived independently from raw sparse
 * weights and supplied norms; no production scoring helper is imported.
 */
import { describe, expect, test } from 'bun:test';
import { scoreLexicalCharCandidateLeg } from '../src/internal/retrieval-leg-seam.ts';

type Posting = { docs: Int32Array; weights: Float64Array };
type OverlayDoc = { id: string; weights: Map<string, number>; norm: number };
type WeightedDoc = { id: string; weights: Map<string, number>; norm: number };
type CharCorpusFixture = {
  charDocs: string[];
  charPostings: Map<string, Posting>;
  charNorms: Float64Array;
  charOverlayDocs: OverlayDoc[];
};
type Candidate = { id: string; score: number };

const SCORE_TOLERANCE = 1e-9;
const QUERY = { weights: new Map<string, number>([['aa', 1]]), norm: 1 };

function corpusFromDocs(
  docs: ReadonlyArray<WeightedDoc>,
  overlays: ReadonlyArray<OverlayDoc>,
): CharCorpusFixture {
  const charDocs = docs.map((doc) => doc.id);
  const byGram = new Map<string, { docs: number[]; weights: number[] }>();
  docs.forEach((doc, index) => {
    for (const [gram, weight] of doc.weights) {
      let entry = byGram.get(gram);
      if (entry === undefined) {
        entry = { docs: [], weights: [] };
        byGram.set(gram, entry);
      }
      entry.docs.push(index);
      entry.weights.push(weight);
    }
  });
  const charPostings = new Map<string, Posting>();
  for (const [gram, entry] of byGram) {
    charPostings.set(gram, {
      docs: Int32Array.from(entry.docs),
      weights: Float64Array.from(entry.weights),
    });
  }
  return {
    charDocs,
    charPostings,
    charNorms: Float64Array.from(docs.map((doc) => doc.norm)),
    charOverlayDocs: overlays.map((overlay) => ({
      id: overlay.id,
      weights: new Map(overlay.weights),
      norm: overlay.norm,
    })),
  };
}

function doc(id: string, aa: number, orthogonal: number, norm = 1): WeightedDoc {
  const weights = new Map<string, number>();
  if (aa !== 0) weights.set('aa', aa);
  if (orthogonal !== 0) weights.set('bb', orthogonal);
  return { id, weights, norm };
}

function tieDoc(id: string): WeightedDoc {
  return doc(id, 0.6, 0.8, 1);
}

function expectedPair(id: string, score: number): Candidate {
  return { id, score };
}

function assertOrderedParity(actual: ReadonlyArray<Candidate>, expected: ReadonlyArray<Candidate>): void {
  expect(actual.map((hit) => hit.id)).toEqual(expected.map((hit) => hit.id));
  expect(actual).toHaveLength(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    const got = actual[index] as Candidate;
    const want = expected[index] as Candidate;
    expect(Number.isFinite(got.score)).toBe(true);
    expect(got.score).toBeGreaterThanOrEqual(0);
    expect(got.score).toBeLessThanOrEqual(1);
    expect(Math.abs(got.score - want.score)).toBeLessThanOrEqual(SCORE_TOLERANCE);
  }
}

function snapshotCorpus(corpus: CharCorpusFixture): unknown {
  return {
    docs: [...corpus.charDocs],
    norms: Array.from(corpus.charNorms),
    postings: [...corpus.charPostings.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([gram, posting]) => ({
        gram,
        docs: Array.from(posting.docs),
        weights: Array.from(posting.weights),
      })),
    overlays: (corpus.charOverlayDocs ?? []).map((overlay) => ({
      id: overlay.id,
      norm: overlay.norm,
      weights: [...overlay.weights.entries()],
    })),
  };
}

describe('p109-19 extracted retrieval leg positive control', () => {
  test('preserves exact ordered candidate ids and score parity <= 1e-9 over existing buffers', () => {
    const mainDocs: WeightedDoc[] = [
      tieDoc('doc-gamma'),
      doc('doc-epsilon', 0.3, Math.sqrt(1 - 0.3 * 0.3), 1),
      doc('doc-zeta', 0.9, Math.sqrt(1 - 0.9 * 0.9), 1),
      doc('doc-norm-zero', 0.9, 0.436, 0),
      tieDoc('doc-delta'),
      doc('doc-alpha', 1, 0, 1),
      doc('doc-zero', 0, 1, 1),
      tieDoc('doc-beta'),
    ];
    const mainOverlays: OverlayDoc[] = [
      doc('doc-overlay-excluded', 0.8, Math.sqrt(1 - 0.8 * 0.8), 1) as OverlayDoc,
      doc('doc-overlay', 0.45, Math.sqrt(1 - 0.45 * 0.45), 1) as OverlayDoc,
    ];
    const allowed = new Set([
      'doc-alpha',
      'doc-beta',
      'doc-delta',
      'doc-gamma',
      'doc-epsilon',
      'doc-zero',
      'doc-norm-zero',
      'doc-overlay',
    ]);
    const expected: Candidate[] = [
      expectedPair('doc-alpha', 1),
      expectedPair('doc-beta', 0.6),
      expectedPair('doc-delta', 0.6),
      expectedPair('doc-gamma', 0.6),
      expectedPair('doc-overlay', 0.45),
    ];

    for (const docs of [mainDocs, [...mainDocs].reverse()]) {
      for (const overlays of [mainOverlays, [...mainOverlays].reverse()]) {
        const corpus = corpusFromDocs(docs, overlays);
        const before = snapshotCorpus(corpus);
        const actual = scoreLexicalCharCandidateLeg(corpus, QUERY, 5, allowed);
        assertOrderedParity(actual, expected);
        expect(snapshotCorpus(corpus)).toEqual(before);
        expect(actual.map((hit) => hit.id)).not.toContain('doc-zeta');
        expect(actual.map((hit) => hit.id)).not.toContain('doc-overlay-excluded');
        expect(actual.map((hit) => hit.id)).not.toContain('doc-epsilon');
      }
    }
  });

  test('deterministic tie-breaking orders equal scores by id ASC across forward and reversed insertion', () => {
    const baseDocs: WeightedDoc[] = [tieDoc('tie-c'), tieDoc('tie-a')];
    const overlays: OverlayDoc[] = [
      doc('tie-b', 0.6, 0.8, 1) as OverlayDoc,
      doc('tie-0-excluded', 0.9, Math.sqrt(1 - 0.9 * 0.9), 1) as OverlayDoc,
    ];
    const allowed = new Set(['tie-a', 'tie-b', 'tie-c']);
    const expected: Candidate[] = [
      expectedPair('tie-a', 0.6),
      expectedPair('tie-b', 0.6),
      expectedPair('tie-c', 0.6),
    ];

    const first = scoreLexicalCharCandidateLeg(
      corpusFromDocs(baseDocs, overlays),
      QUERY,
      10,
      allowed,
    );
    const reversedCorpus = corpusFromDocs([...baseDocs].reverse(), [...overlays].reverse());
    const reversedBefore = snapshotCorpus(reversedCorpus);
    const second = scoreLexicalCharCandidateLeg(reversedCorpus, QUERY, 10, allowed);

    assertOrderedParity(first, expected);
    assertOrderedParity(second, expected);
    expect(second).toEqual(first);
    expect(snapshotCorpus(reversedCorpus)).toEqual(reversedBefore);
  });
});
