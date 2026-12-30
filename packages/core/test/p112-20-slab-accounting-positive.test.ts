import { describe, expect, test } from 'bun:test';
import { VectorSlabAccountant } from '../src/vector-slab-accountant.ts';
import { float32ToBytes } from '../src/embedder.ts';
import {
  ScopedVectorIndex,
  scopedVectorSlabLayout,
} from '../src/p61-shortlist-batch.ts';

const DIM = 16_384;
const WORDS = Math.ceil(DIM / 32);
const INITIAL_EXPECTED = 16;
const ROWS = 17;
const SCOPE = 'scope:p112-20';
const PER_ROW_BYTES = DIM * 4 + WORDS * 4 + 8 + 1;

function rawRows() {
  const vector = new Float32Array(DIM);
  vector[0] = 1;
  const floatBytes = float32ToBytes(vector);
  return Array.from({ length: ROWS }, (_, i) => ({
    id: 'row-' + String(i).padStart(2, '0'),
    scopeId: SCOPE,
    itemType: 'evidence' as const,
    floatBytes,
  }));
}

describe('p112-20 positive: slab grow and trim accounting', () => {
  test('fromRawBlobs tracks transient grow/trim copies, settles to final slab size, and leaks zero bytes', () => {
    const accountant = new VectorSlabAccountant();
    const layout = scopedVectorSlabLayout(DIM, INITIAL_EXPECTED);
    expect(layout.totalBytes).toBe(INITIAL_EXPECTED * PER_ROW_BYTES);

    const initialTokens = accountant.reserveMany([
      {
        category: 'floatSnapshots',
        bytes: layout.vectorSlab,
        scopeId: SCOPE,
        label: 'p112-20-initial-float',
      },
      {
        category: 'auxiliaryTypedArrays',
        bytes: layout.binarySlab + layout.normSqs + layout.itemTypes,
        scopeId: SCOPE,
        label: 'p112-20-initial-aux',
      },
    ]);
    expect(initialTokens).toBeDefined();
    expect(accountant.reservedBytes).toBe(INITIAL_EXPECTED * PER_ROW_BYTES);

    const index = ScopedVectorIndex.fromRawBlobs(rawRows(), DIM, INITIAL_EXPECTED, {
      accountant,
      scopeId: SCOPE,
      tokens: initialTokens!,
    });

    expect(index.size).toBe(ROWS);
    const slabs = index.matchingFlatSlabs([SCOPE], DIM);
    expect(slabs).toHaveLength(1);
    const slab = slabs[0]!;
    expect(slab.count).toBe(ROWS);

    const finalBytes = ROWS * PER_ROW_BYTES;
    const retainedSlabBytes =
      slab.itemTypes.buffer.byteLength +
      slab.normSqs.buffer.byteLength +
      slab.vectorSlab.buffer.byteLength +
      slab.binarySlab.buffer.byteLength;
    expect(retainedSlabBytes).toBe(finalBytes);
    expect(slab.vectorSlab.byteLength).toBe(ROWS * DIM * 4);
    expect(slab.vectorSlab.buffer.byteLength).toBe(ROWS * DIM * 4);
    expect(slab.binarySlab.byteLength).toBe(ROWS * WORDS * 4);
    expect(slab.binarySlab.buffer.byteLength).toBe(ROWS * WORDS * 4);
    expect(slab.itemTypes.byteLength).toBe(ROWS);
    expect(slab.itemTypes.buffer.byteLength).toBe(ROWS);

    const grownBytes = 80 * PER_ROW_BYTES;
    const stats = accountant.snapshot();
    expect(stats.reservedBytes).toBe(finalBytes);
    expect(stats.activeReservations).toBeGreaterThan(0);
    expect(stats.peakReservedBytes).toBe(grownBytes + finalBytes);
    expect(stats.peakReservedBytes).toBeGreaterThan(stats.reservedBytes);
    expect(stats.refusals).toBe(0);
    expect(stats.evictions).toBe(0);

    index.releaseSlabTokens();
    const after = accountant.snapshot();
    expect(after.reservedBytes).toBe(0);
    expect(after.activeReservations).toBe(0);
    expect(after.allocations).toBeGreaterThan(2);
    expect(after.releases).toBe(after.allocations);
  });
});
