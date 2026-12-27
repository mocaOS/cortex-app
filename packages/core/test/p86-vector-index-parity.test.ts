import { describe, expect, test } from "bun:test";
import { quantizeBinary } from "../src/embedder.ts";
import { InMemoryVectorIndex } from "../src/vector-index.ts";

const SCOPE = "scope:p";
const EMBEDDER = "test:p@64";
const DIM = 64;
const QUERY = new Float32Array(DIM);
QUERY[0] = 1;

function basis(i: number): Float32Array {
  const vec = new Float32Array(DIM);
  vec[i] = 1;
  return vec;
}

function numbered(prefix: string, count: number, vector: Float32Array): Array<[string, Float32Array]> {
  return Array.from({ length: count }, (_, i) => [`${prefix}${i}`, vector]);
}

// Single harness: indexed [id, vector] pairs inserted forward or reversed; the
// recorded exactVectors IDs prove which candidates stage 2 actually scored.
function run(
  items: Array<[string, Float32Array]>,
  opts: { shortlistK: number; exactThreshold?: number; isEligible?: (id: string) => boolean; reverse?: boolean },
) {
  const index = new InMemoryVectorIndex();
  for (const [id, vector] of opts.reverse ? [...items].reverse() : items) {
    index.upsert({ ownerId: id, ownerType: "evidence", scopeId: SCOPE, embedderId: EMBEDDER, dim: DIM, binary: quantizeBinary(vector) });
  }
  const byId = new Map(items);
  const recorded: string[] = [];
  const result = index.search({
    scopeId: SCOPE, embedderId: EMBEDDER, vector: QUERY, topK: 10,
    shortlistK: opts.shortlistK, exactThreshold: opts.exactThreshold, isEligible: opts.isEligible,
    exactVectors: (candidates) => new Map(candidates.map((c) => {
      recorded.push(c.itemId);
      return [`${c.itemType}:${c.itemId}`, byId.get(c.itemId)!] as const;
    })),
  });
  return { recorded, hits: result.hits.map((hit) => hit.itemId) };
}

describe("InMemoryVectorIndex threshold/filter parity", () => {
  test("threshold, default and pre-shortlist filtering stay bounded and eligible-only", () => {
    const mixed = [...numbered("blocked-", 90, QUERY), ...numbered("ok-", 10, basis(5))];
    const cases: Array<[string, Array<[string, Float32Array]>, Parameters<typeof run>[1], number, string[]]> = [
      ["below", numbered("ev-", 3, QUERY), { shortlistK: 2, exactThreshold: 4 }, 3, ["ev-0", "ev-1", "ev-2"]],
      ["at", numbered("ev-", 4, QUERY), { shortlistK: 2, exactThreshold: 4 }, 4, ["ev-0", "ev-1", "ev-2", "ev-3"]],
      ["above", numbered("ev-", 5, QUERY), { shortlistK: 2, exactThreshold: 4 }, 2, ["ev-0", "ev-1"]],
      ["fractional shortlistK", numbered("ev-", 5, QUERY), { shortlistK: 2.5, exactThreshold: 4 }, 2, ["ev-0", "ev-1"]],
      ["default 0", numbered("ev-", 6, QUERY), { shortlistK: 2 }, 2, ["ev-0", "ev-1"]],
      ["filter before shortlist", mixed, { shortlistK: 2, isEligible: (id) => id.startsWith("ok-") }, 2, ["ok-0", "ok-1"]],
      ["filter before threshold", mixed, { shortlistK: 2, exactThreshold: 5, isEligible: (id) => id.startsWith("ok-") && Number(id.slice(3)) < 5 }, 5, ["ok-0", "ok-1", "ok-2", "ok-3", "ok-4"]],
      ["filtered above threshold", mixed, { shortlistK: 2, exactThreshold: 5, isEligible: (id) => id.startsWith("ok-") }, 2, ["ok-0", "ok-1"]],
    ];
    for (const [name, items, opts, recorded, hits] of cases) {
      const outcome = run(items, opts);
      expect(outcome.recorded, name).toHaveLength(recorded);
      expect(outcome.hits, name).toEqual(hits);
    }
  });
});

function build(entries: Array<[string, string, Float32Array]>): InMemoryVectorIndex {
  const index = new InMemoryVectorIndex();
  for (const [scopeId, ownerId, vector] of entries) {
    index.upsert({ ownerId, ownerType: "evidence", scopeId, embedderId: EMBEDDER, dim: DIM, binary: quantizeBinary(vector) });
  }
  return index;
}

describe("InMemoryVectorIndex replaceScope", () => {
  test("swaps one scope atomically, preserves others, updates owners and handles empty/same-instance", () => {
    const index = build([["scope:a", "stale-a", QUERY], ["scope:b", "keep-b", basis(1)]]);
    const staged = build([["scope:a", "fresh-a", basis(5)], ["scope:c", "other-c", basis(2)]]);
    index.replaceScope("scope:a", staged);
    expect(index.has("stale-a")).toBe(false);
    expect(index.remove("stale-a")).toBe(false);
    expect(index.has("fresh-a")).toBe(true);
    expect(index.has("keep-b")).toBe(true);
    expect(index.size("scope:a")).toBe(1);
    expect(index.size("scope:b")).toBe(1);
    expect(index.size("scope:c")).toBe(0);
    expect(staged.size("scope:a")).toBe(0);
    expect(staged.size("scope:c")).toBe(1);
    expect(index.search({ scopeId: "scope:a", embedderId: EMBEDDER, vector: basis(5) }).hits.map((h) => h.itemId)).toEqual(["fresh-a"]);
    expect(index.search({ scopeId: "scope:c", embedderId: EMBEDDER, vector: basis(2) }).hits).toHaveLength(0);

    index.replaceScope("scope:a", index);
    expect(index.has("fresh-a")).toBe(true);

    index.replaceScope("scope:a", new InMemoryVectorIndex());
    expect(index.has("fresh-a")).toBe(false);
    expect(index.size("scope:a")).toBe(0);
    expect(index.has("keep-b")).toBe(true);
    expect(index.size("scope:b")).toBe(1);

    // Upsert semantics: a staged owner id moves ownership off another scope.
    const cross = build([["scope:b", "shared", QUERY]]);
    cross.replaceScope("scope:a", build([["scope:a", "shared", basis(5)]]));
    expect(cross.size("scope:a")).toBe(1);
    expect(cross.size("scope:b")).toBe(0);
    expect(cross.has("shared")).toBe(true);
  });
});

describe("InMemoryVectorIndex insertion-order tie stability", () => {
  test("Hamming ties keep smallest ids at the cap; exact scoring picks the best cosine", () => {
    const items = Array.from({ length: 12 }, (_, i) => {
      const vec = new Float32Array(DIM);
      vec[0] = 1;
      vec[1] = 0.01 * (Math.abs(i - 2) + 1); // identical bits, tie-002 best cosine
      return [`tie-${String(i).padStart(3, "0")}`, vec] as [string, Float32Array];
    });
    for (const reverse of [false, true]) {
      const outcome = run(items, { shortlistK: 3, reverse });
      expect(outcome.recorded).toEqual(["tie-000", "tie-001", "tie-002"]);
      expect(outcome.hits).toEqual(["tie-002", "tie-001", "tie-000"]);
    }
  });
});
