/**
 * Wave 28 — deterministic write-path invariant (W28-1D).
 *
 * Contract tests for the L4 claim from MGMem (arXiv:2611.33174) and LongMemOS
 * (arXiv:2612.04831): the deterministic layer must be a pure function of
 * evidence. Generative or network calls on that path are forbidden, replaying
 * identical extraction must be a no-op, supersedes chains must stay acyclic and
 * scope-local, and the whole layer must hash byte-identically under any input
 * permutation.
 *
 * Every absence assertion is paired with a positive control: the throwing
 * guards are exercised for real (fetch included), and the idempotent replay is
 * proven against a chain that already holds the link.
 */

import { describe, expect, test } from "bun:test";

import { canonicalize, sha256Hex } from "../src/crypto.ts";
import { CortexError } from "../src/types.ts";
import {
  assertZeroGenerativeCalls,
  assertZeroGenerativeCallsAsync,
  buildSupersedesChain,
  computeDeterministicLayerHash,
  createThrowingModelGuards,
  replayKeyForClaim,
  validateSupersedesChain,
  type DeterministicLayerSnapshot,
  type SupersedesLink,
} from "../src/write-invariant.ts";

const FORBIDDEN = "write_invariant.generative_call_forbidden";
const HEX_SHA256 = /^[0-9a-f]{64}$/;

function captureSync(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function capture(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function makeLink(overrides: Partial<SupersedesLink> = {}): SupersedesLink {
  const claimId = overrides.claimId ?? "claim-a";
  return {
    claimId,
    scopeId: "scope-1",
    claimKey: "company.ceo",
    contentHash: `hash:${claimId}`,
    recordedAt: 100,
    supersedesClaimId: null,
    ...overrides,
  };
}

function expectInvalid(links: readonly SupersedesLink[], prefix: string): void {
  const result = validateSupersedesChain(links);
  expect(result.valid).toBe(false);
  expect(result.errors.some((error) => error.startsWith(prefix))).toBe(true);
}

// ---------------------------------------------------------------------------
// 1. Throwing model guards
// ---------------------------------------------------------------------------

describe("createThrowingModelGuards", () => {
  test("every guard throws write_invariant.generative_call_forbidden and counts the call", async () => {
    const guards = createThrowingModelGuards("wave28-unit");
    expect(guards.calls).toBe(0);

    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["fetch", () => guards.fetch("https://example.invalid/")],
      ["embed", () => guards.embed("hello world")],
      ["embedBatch", () => guards.embedBatch(["hello", "world"])],
      ["complete", () => guards.complete("summarize the evidence")],
    ];

    for (const [kind, attempt] of attempts) {
      const error = await capture(attempt);
      expect(error).toBeInstanceOf(CortexError);
      expect((error as CortexError).code).toBe(FORBIDDEN);
      expect((error as CortexError).details?.label).toBe("wave28-unit");
      expect((error as CortexError).details?.kind).toBe(kind);
    }

    // Positive control: every attempt actually ran, none was skipped.
    expect(guards.calls).toBe(4);
  });

  test("default label is deterministic_layer and guards stay throwing", async () => {
    const guards = createThrowingModelGuards();
    const error = await capture(() => guards.embed("again"));
    expect((error as CortexError).details?.label).toBe("deterministic_layer");
    expect(guards.calls).toBe(1);

    const second = await capture(() => guards.complete("again"));
    expect(second).toBeInstanceOf(CortexError);
    expect(guards.calls).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 2. Zero-generation assertions around a whole function
// ---------------------------------------------------------------------------

describe("assertZeroGenerativeCalls", () => {
  test("pure functions pass through and fetch is restored", () => {
    const original = globalThis.fetch;
    expect(assertZeroGenerativeCalls("pure-layer", () => 21 * 2)).toBe(42);
    expect(globalThis.fetch).toBe(original);
    expect(typeof globalThis.fetch).toBe("function");
  });

  test("positive control: a fetch inside the layer throws the forbidden code", () => {
    const original = globalThis.fetch;

    const error = captureSync(() =>
      assertZeroGenerativeCalls("networked-layer", () => fetch("https://example.invalid/")),
    );
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe(FORBIDDEN);
    expect((error as CortexError).details?.label).toBe("networked-layer");

    // The guard is restored even on the throwing path.
    expect(globalThis.fetch).toBe(original);
  });

  test("restores fetch after a non-CortexError thrown by the wrapped function", () => {
    const original = globalThis.fetch;
    const error = captureSync(() =>
      assertZeroGenerativeCalls("throws", () => {
        throw new Error("boom");
      }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(globalThis.fetch).toBe(original);
  });

  test("async variant passes pure awaits and blocks fetch", async () => {
    const original = globalThis.fetch;

    await expect(
      assertZeroGenerativeCallsAsync("pure-async-layer", async () => {
        await Promise.resolve();
        return "ok";
      }),
    ).resolves.toBe("ok");
    expect(globalThis.fetch).toBe(original);

    const error = await capture(() =>
      assertZeroGenerativeCallsAsync("async-network-layer", async () => {
        const response = await fetch("https://example.invalid/");
        return response.status;
      }),
    );
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe(FORBIDDEN);
    expect((error as CortexError).details?.label).toBe("async-network-layer");
    expect(globalThis.fetch).toBe(original);
  });
});

// ---------------------------------------------------------------------------
// 3. Replay keys
// ---------------------------------------------------------------------------

describe("replayKeyForClaim", () => {
  test("is a stable 64-hex SHA-256 of the canonical triple", () => {
    const key = replayKeyForClaim("scope-1", "company.ceo", "hash-a");
    expect(key).toMatch(HEX_SHA256);
    expect(key).toBe(replayKeyForClaim("scope-1", "company.ceo", "hash-a"));
    expect(key).toBe(
      sha256Hex("scope-1\u0000company.ceo\u0000hash-a"),
    );
  });

  test("trims and case-folds the claim key and content hash but not the scope", () => {
    const base = replayKeyForClaim("scope-1", "company.ceo", "hash-a");
    expect(replayKeyForClaim("scope-1", "  Company.CEO \n", " HASH-A ")).toBe(base);
    expect(replayKeyForClaim("scope-2", "company.ceo", "hash-a")).not.toBe(base);
    expect(replayKeyForClaim("scope-1", "company.cfo", "hash-a")).not.toBe(base);
    expect(replayKeyForClaim("scope-1", "company.ceo", "hash-b")).not.toBe(base);
  });
});

// ---------------------------------------------------------------------------
// 4. Supersedes chain construction + validation
// ---------------------------------------------------------------------------

describe("buildSupersedesChain", () => {
  const first = makeLink({
    claimId: "claim-a",
    claimKey: "company.ceo",
    contentHash: "hash-a",
    recordedAt: 100,
  });

  test("fresh insert -> supersede -> replay is noop_idempotent", () => {
    const fresh = buildSupersedesChain([], {
      claimId: "claim-a",
      scopeId: "scope-1",
      claimKey: "company.ceo",
      contentHash: "hash-a",
      recordedAt: 100,
    });
    expect(fresh.action).toBe("insert_fresh");
    expect(fresh.link).toEqual({ ...first, supersedesClaimId: null });
    expect(fresh.replayKey).toBe(replayKeyForClaim("scope-1", "company.ceo", "hash-a"));

    const incoming = {
      claimId: "claim-b",
      scopeId: "scope-1",
      // Deliberate whitespace/case noise: normalization must not matter.
      claimKey: "  Company.CEO ",
      contentHash: " HASH-B ",
      recordedAt: 200,
    };
    const supersede = buildSupersedesChain([fresh.link], incoming);
    expect(supersede.action).toBe("supersede");
    expect(supersede.link.supersedesClaimId).toBe("claim-a");
    // The incoming link is preserved verbatim; only the parent is derived.
    expect(supersede.link.claimKey).toBe("  Company.CEO ");
    expect(supersede.replayKey).toBe(replayKeyForClaim("scope-1", "company.ceo", "hash-b"));

    const standing = [fresh.link, supersede.link];
    const replay = buildSupersedesChain(standing, incoming);
    expect(replay.action).toBe("noop_idempotent");
    // The *existing* link object is returned unchanged, never a rebuilt copy.
    expect(replay.link).toBe(supersede.link);
    expect(replay.replayKey).toBe(supersede.replayKey);

    const replayAgain = buildSupersedesChain(standing, incoming);
    expect(replayAgain).toEqual(replay);
    expect(JSON.stringify(replay)).toBe(JSON.stringify(replayAgain));

    // Replaying the original assertion is idempotent too.
    const replayFirst = buildSupersedesChain(standing, {
      claimId: "claim-a",
      scopeId: "scope-1",
      claimKey: "company.ceo",
      contentHash: "hash-a",
      recordedAt: 100,
    });
    expect(replayFirst.action).toBe("noop_idempotent");
    expect(replayFirst.link).toBe(fresh.link);
  });

  test("picks the latest standing link by recordedAt, then claimId ascending", () => {
    const older = makeLink({ claimId: "claim-old", contentHash: "hash-old", recordedAt: 100 });
    const newer = makeLink({
      claimId: "claim-new",
      contentHash: "hash-new",
      recordedAt: 150,
      supersedesClaimId: "claim-old",
    });
    const incoming = {
      claimId: "claim-next",
      scopeId: "scope-1",
      claimKey: "company.ceo",
      contentHash: "hash-next",
      recordedAt: 200,
    };
    expect(buildSupersedesChain([older, newer], incoming).link.supersedesClaimId).toBe("claim-new");

    const tieA = makeLink({ claimId: "claim-y", contentHash: "hash-y", recordedAt: 120 });
    const tieB = makeLink({ claimId: "claim-x", contentHash: "hash-x", recordedAt: 120 });
    expect(buildSupersedesChain([tieA, tieB], incoming).link.supersedesClaimId).toBe("claim-x");
  });

  test("never supersedes a claim with itself and never crosses scopes", () => {
    const reassert = buildSupersedesChain([first], {
      claimId: "claim-a",
      scopeId: "scope-1",
      claimKey: "company.ceo",
      contentHash: "hash-a2",
      recordedAt: 200,
    });
    expect(reassert.action).toBe("insert_fresh");
    expect(reassert.link.supersedesClaimId).toBeNull();

    const foreign = makeLink({ claimId: "claim-foreign", scopeId: "scope-2", contentHash: "hash-f" });
    const crossScopeIncoming = {
      claimId: "claim-b",
      scopeId: "scope-1",
      claimKey: "company.ceo",
      contentHash: "hash-b",
      recordedAt: 200,
    };
    const result = buildSupersedesChain([foreign], crossScopeIncoming);
    expect(result.action).toBe("insert_fresh");
    expect(result.link.supersedesClaimId).toBeNull();
  });
});

describe("validateSupersedesChain", () => {
  const a = makeLink({ claimId: "claim-a", contentHash: "hash-a", recordedAt: 100 });
  const b = makeLink({
    claimId: "claim-b",
    contentHash: "hash-b",
    recordedAt: 200,
    supersedesClaimId: "claim-a",
  });
  const c = makeLink({
    claimId: "claim-c",
    contentHash: "hash-c",
    recordedAt: 300,
    supersedesClaimId: "claim-b",
  });

  test("accepts a linear chain, reports the head and distinct replay keys", () => {
    const result = validateSupersedesChain([a, b, c]);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.headClaimIds).toEqual(["claim-c"]);
    expect(result.replayKeys).toHaveLength(3);
    expect(new Set(result.replayKeys).size).toBe(3);
    for (const key of result.replayKeys) expect(key).toMatch(HEX_SHA256);
    expect(result.replayKeys).toEqual([...result.replayKeys].sort());
  });

  test("reports every independent head, sorted ascending", () => {
    const d = makeLink({
      claimId: "claim-d",
      claimKey: "company.revenue",
      contentHash: "hash-d",
      recordedAt: 100,
    });
    const e = makeLink({
      claimId: "claim-e",
      claimKey: "company.revenue",
      contentHash: "hash-e",
      recordedAt: 200,
      supersedesClaimId: "claim-d",
    });
    const result = validateSupersedesChain([a, b, d, e]);
    expect(result.valid).toBe(true);
    expect(result.headClaimIds).toEqual(["claim-b", "claim-e"]);
  });

  test("a single claim is its own head", () => {
    const result = validateSupersedesChain([a]);
    expect(result.valid).toBe(true);
    expect(result.headClaimIds).toEqual(["claim-a"]);
  });

  test("rejects self-supersession", () => {
    expectInvalid(
      [makeLink({ claimId: "claim-a", contentHash: "hash-a", supersedesClaimId: "claim-a" })],
      "self_supersession:claim-a",
    );
  });

  test("rejects cycles", () => {
    const cycleA = makeLink({
      claimId: "claim-a",
      contentHash: "hash-a",
      recordedAt: 100,
      supersedesClaimId: "claim-b",
    });
    const cycleB = makeLink({
      claimId: "claim-b",
      contentHash: "hash-b",
      recordedAt: 100,
      supersedesClaimId: "claim-a",
    });
    const result = validateSupersedesChain([cycleA, cycleB]);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.startsWith("cycle:"))).toBe(true);
    expect(result.headClaimIds).toEqual([]);
  });

  test("rejects cross-scope supersession", () => {
    expectInvalid(
      [
        a,
        makeLink({
          claimId: "claim-b",
          scopeId: "scope-2",
          contentHash: "hash-b",
          recordedAt: 200,
          supersedesClaimId: "claim-a",
        }),
      ],
      "cross_scope_supersession:claim-b->claim-a",
    );
  });

  test("rejects a supersedes pointer across claim keys", () => {
    expectInvalid(
      [
        a,
        makeLink({
          claimId: "claim-b",
          claimKey: "company.revenue",
          contentHash: "hash-b",
          recordedAt: 200,
          supersedesClaimId: "claim-a",
        }),
      ],
      "claim_key_mismatch:claim-b->claim-a",
    );
  });

  test("rejects a dangling supersedes target", () => {
    expectInvalid(
      [makeLink({ claimId: "claim-b", contentHash: "hash-b", supersedesClaimId: "claim-missing" })],
      "missing_supersedes_target:claim-b->claim-missing",
    );
  });

  test("rejects a target that is not earlier", () => {
    const newerTarget = makeLink({ claimId: "claim-a", contentHash: "hash-a", recordedAt: 300 });
    expectInvalid(
      [
        newerTarget,
        makeLink({
          claimId: "claim-b",
          contentHash: "hash-b",
          recordedAt: 200,
          supersedesClaimId: "claim-a",
        }),
      ],
      "supersedes_target_not_earlier:claim-b->claim-a",
    );
  });

  test("rejects duplicate replay keys", () => {
    expectInvalid(
      [
        makeLink({ claimId: "claim-a", contentHash: "hash-shared" }),
        makeLink({ claimId: "claim-x", contentHash: "hash-shared" }),
      ],
      "duplicate_replay_key:",
    );
  });

  test("rejects duplicate claim ids", () => {
    expectInvalid(
      [
        makeLink({ claimId: "claim-a", contentHash: "hash-a" }),
        makeLink({ claimId: "claim-a", contentHash: "hash-a2", recordedAt: 200 }),
      ],
      "duplicate_claim_id:claim-a",
    );
  });

  test("a built chain validates clean and replays byte-identically", () => {
    const first = makeLink({ claimId: "claim-a", contentHash: "hash-a", recordedAt: 100 });
    const incoming = {
      claimId: "claim-b",
      scopeId: "scope-1",
      claimKey: "company.ceo",
      contentHash: "hash-b",
      recordedAt: 200,
    };
    const built = buildSupersedesChain([first], incoming);
    const chain = [first, built.link];

    const result = validateSupersedesChain(chain);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.headClaimIds).toEqual(["claim-b"]);

    // Replaying the identical extraction adds nothing and hashes the same.
    const replay = buildSupersedesChain(chain, incoming);
    expect(replay.action).toBe("noop_idempotent");
    const replayChain = chain.includes(replay.link) ? chain : [...chain, replay.link];
    expect(replayChain).toEqual(chain);
    expect(JSON.stringify(replayChain)).toBe(JSON.stringify(chain));
  });
});

// ---------------------------------------------------------------------------
// 5. Deterministic layer hash
// ---------------------------------------------------------------------------

function baseSnapshot(): DeterministicLayerSnapshot {
  return {
    scopeId: "scope-hash",
    mentions: [
      {
        evidenceId: "ev-2",
        sentenceIndex: 0,
        startOffset: 2,
        endOffset: 8,
        entityId: "ent-acme",
        mentionClass: "ORG",
      },
      {
        evidenceId: "ev-1",
        sentenceIndex: 1,
        startOffset: 14,
        endOffset: 19,
        entityId: "ent-paris",
        mentionClass: "LOC",
      },
      {
        evidenceId: "ev-1",
        sentenceIndex: 0,
        startOffset: 0,
        endOffset: 8,
        entityId: "ent-acme",
        mentionClass: "ORG",
      },
    ],
    edges: [
      { src: "ent-paris", dst: "ent-acme", kind: "relation", predicate: "MENTIONED_WITH" },
      { src: "ent-acme", dst: "ent-paris", kind: "relation", predicate: "HEADQUARTERED_IN" },
      { src: "ent-acme", dst: "ent-paris", kind: "co_occurs" },
    ],
    supersedes: [
      { claimId: "claim-b", supersedesClaimId: "claim-a" },
      { claimId: "claim-a", supersedesClaimId: "claim-0" },
    ],
  };
}

describe("computeDeterministicLayerHash", () => {
  test("is a stable SHA-256 regardless of array permutation", () => {
    const snapshot = baseSnapshot();
    const hash = computeDeterministicLayerHash(snapshot);
    expect(hash).toMatch(HEX_SHA256);
    expect(computeDeterministicLayerHash(snapshot)).toBe(hash);

    const reversed: DeterministicLayerSnapshot = {
      scopeId: snapshot.scopeId,
      mentions: [...snapshot.mentions].reverse(),
      edges: [...snapshot.edges].reverse(),
      supersedes: [...snapshot.supersedes].reverse(),
    };
    expect(computeDeterministicLayerHash(reversed)).toBe(hash);

    const rotated: DeterministicLayerSnapshot = {
      ...snapshot,
      mentions: [snapshot.mentions[1]!, snapshot.mentions[2]!, snapshot.mentions[0]!],
      edges: [snapshot.edges[2]!, snapshot.edges[0]!, snapshot.edges[1]!],
    };
    expect(computeDeterministicLayerHash(rotated)).toBe(hash);

    // A JSON round-trip (rebuildFromEvidence-style reconstruction) keeps the hash.
    const rebuilt = JSON.parse(JSON.stringify(snapshot)) as DeterministicLayerSnapshot;
    expect(computeDeterministicLayerHash(rebuilt)).toBe(hash);
  });

  test("matches an explicitly canonicalized, sorted form", () => {
    const snapshot: DeterministicLayerSnapshot = {
      scopeId: "s",
      mentions: [
        {
          evidenceId: "ev-2",
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 1,
          entityId: "e",
          mentionClass: "M",
        },
        {
          evidenceId: "ev-1",
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 1,
          entityId: "e",
          mentionClass: "M",
        },
      ],
      edges: [
        { src: "b", dst: "a", kind: "k" },
        { src: "a", dst: "b", kind: "k", predicate: "P" },
      ],
      supersedes: [
        { claimId: "c2", supersedesClaimId: "c1" },
        { claimId: "c1", supersedesClaimId: "c0" },
      ],
    };

    const expected = sha256Hex(
      canonicalize({
        scopeId: "s",
        mentions: [
          {
            evidenceId: "ev-1",
            sentenceIndex: 0,
            startOffset: 0,
            endOffset: 1,
            entityId: "e",
            mentionClass: "M",
          },
          {
            evidenceId: "ev-2",
            sentenceIndex: 0,
            startOffset: 0,
            endOffset: 1,
            entityId: "e",
            mentionClass: "M",
          },
        ],
        edges: [
          { src: "a", dst: "b", kind: "k", predicate: "P" },
          { src: "b", dst: "a", kind: "k" },
        ],
        supersedes: [
          { claimId: "c1", supersedesClaimId: "c0" },
          { claimId: "c2", supersedesClaimId: "c1" },
        ],
      }),
    );
    expect(computeDeterministicLayerHash(snapshot)).toBe(expected);
  });

  test("changes when a single mention field changes", () => {
    const base = baseSnapshot();
    const hash = computeDeterministicLayerHash(base);

    const endOffsetChanged: DeterministicLayerSnapshot = {
      ...base,
      mentions: base.mentions.map((mention, index) =>
        index === 0 ? { ...mention, endOffset: mention.endOffset + 1 } : mention,
      ),
    };
    expect(computeDeterministicLayerHash(endOffsetChanged)).not.toBe(hash);

    const classChanged: DeterministicLayerSnapshot = {
      ...base,
      mentions: base.mentions.map((mention, index) =>
        index === 1 ? { ...mention, mentionClass: "CITY" } : mention,
      ),
    };
    expect(computeDeterministicLayerHash(classChanged)).not.toBe(hash);

    const entityChanged: DeterministicLayerSnapshot = {
      ...base,
      mentions: base.mentions.map((mention, index) =>
        index === 2 ? { ...mention, entityId: "ent-other" } : mention,
      ),
    };
    expect(computeDeterministicLayerHash(entityChanged)).not.toBe(hash);

    const droppedMention: DeterministicLayerSnapshot = {
      ...base,
      mentions: base.mentions.slice(1),
    };
    expect(computeDeterministicLayerHash(droppedMention)).not.toBe(hash);
  });

  test("changes when a single edge changes", () => {
    const base = baseSnapshot();
    const hash = computeDeterministicLayerHash(base);

    const predicateChanged: DeterministicLayerSnapshot = {
      ...base,
      edges: base.edges.map((edge, index) =>
        index === 1 ? { ...edge, predicate: "OPERATES_IN" } : edge,
      ),
    };
    expect(computeDeterministicLayerHash(predicateChanged)).not.toBe(hash);

    const predicateRemoved: DeterministicLayerSnapshot = {
      ...base,
      edges: base.edges.map((edge, index) =>
        index === 1 ? { src: edge.src, dst: edge.dst, kind: edge.kind } : edge,
      ),
    };
    expect(computeDeterministicLayerHash(predicateRemoved)).not.toBe(hash);

    const kindChanged: DeterministicLayerSnapshot = {
      ...base,
      edges: base.edges.map((edge, index) =>
        index === 2 ? { ...edge, kind: "relation" } : edge,
      ),
    };
    expect(computeDeterministicLayerHash(kindChanged)).not.toBe(hash);
  });

  test("changes when a single supersedes link changes", () => {
    const base = baseSnapshot();
    const hash = computeDeterministicLayerHash(base);

    const parentChanged: DeterministicLayerSnapshot = {
      ...base,
      supersedes: base.supersedes.map((link, index) =>
        index === 0 ? { ...link, supersedesClaimId: "claim-z" } : link,
      ),
    };
    expect(computeDeterministicLayerHash(parentChanged)).not.toBe(hash);

    const claimChanged: DeterministicLayerSnapshot = {
      ...base,
      supersedes: base.supersedes.map((link, index) =>
        index === 1 ? { ...link, claimId: "claim-q" } : link,
      ),
    };
    expect(computeDeterministicLayerHash(claimChanged)).not.toBe(hash);

    const droppedLink: DeterministicLayerSnapshot = { ...base, supersedes: base.supersedes.slice(1) };
    expect(computeDeterministicLayerHash(droppedLink)).not.toBe(hash);
  });

  test("changes when the scope changes and differs from an empty layer", () => {
    const base = baseSnapshot();
    const hash = computeDeterministicLayerHash(base);

    expect(computeDeterministicLayerHash({ ...base, scopeId: "scope-other" })).not.toBe(hash);
    expect(
      computeDeterministicLayerHash({
        scopeId: base.scopeId,
        mentions: [],
        edges: [],
        supersedes: [],
      }),
    ).not.toBe(hash);
  });
});
