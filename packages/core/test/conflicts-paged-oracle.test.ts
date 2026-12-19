/**
 * v2.1.3 — paged conflict listing: differential oracle against
 * `listScopeConflicts` + the server's filter/pagination semantics, cache
 * invalidation, cold-reader hooks and a 50k-belief latency proof.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  hydrateConflictGroupsFromClaimKeys,
  listScopeConflicts,
  listScopeConflictsPaged,
  planScopeConflictKeys,
  readScopeConflictKeysEpochKey,
  resolveScopeConflict,
  storeScopeConflictKeys,
  withPinnedScopeConflictKeys,
  type ListScopeConflictsOptions,
  type PagedScopeConflictsResult,
} from "../src/conflicts-timeline.ts";
import { invalidateScopeProjectionCaches } from "../src/scope-epochs.ts";
import { openDatabase } from "../src/sqlite.ts";
import { CortexError, type PrincipalKeypair } from "../src/types.ts";

const T1 = Date.UTC(2026, 0, 5, 9, 0, 0);
const T2 = Date.UTC(2026, 1, 2, 9, 0, 0);
const T3 = Date.UTC(2026, 2, 3, 9, 0, 0);

const ENGINES: CortexEngine[] = [];
const DIRS: string[] = [];

afterEach(() => {
  for (const engine of ENGINES.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  engine: CortexEngine;
  alice: PrincipalKeypair;
  bob: PrincipalKeypair;
  dan: PrincipalKeypair;
  scopeId: string;
  setClock: (at: number) => void;
}

function setup(scopeName: string): Fixture {
  let clock = T1;
  const engine = new CortexEngine({ now: () => clock });
  ENGINES.push(engine);
  const alice = generateKeypair("human:paged-ct-alice", "human");
  const bob = generateKeypair("agent:paged-ct-bob", "agent", "machine-bob", alice.principalId);
  const dan = generateKeypair("agent:paged-ct-dan", "agent", "machine-dan", alice.principalId);
  for (const principal of [alice, bob, dan]) engine.registerPrincipal(principal);
  const scope = engine.createScope({ name: scopeName, kind: "private" }, alice);
  return {
    engine,
    alice,
    bob,
    dan,
    scopeId: scope.id,
    setClock: (at: number) => {
      clock = at;
    },
  };
}

function fileEngine() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-conflicts-paged-"));
  DIRS.push(dir);
  const dbPath = join(dir, "cortex.db");
  const engine = new CortexEngine({ dbPath });
  ENGINES.push(engine);
  const alice = generateKeypair("human:paged-file-alice", "human");
  const bob = generateKeypair("agent:paged-file-bob", "agent", "machine-bob", alice.principalId);
  const dan = generateKeypair("agent:paged-file-dan", "agent", "machine-dan", alice.principalId);
  engine.registerPrincipal(alice);
  engine.registerPrincipal(bob);
  engine.registerPrincipal(dan);
  const scope = engine.createScope({ name: "file scope", kind: "private" }, alice);
  return { engine, dbPath, alice, bob, dan, scopeId: scope.id };
}

function oracle(
  engine: CortexEngine,
  scopeId: string,
  options: ListScopeConflictsOptions = {},
): PagedScopeConflictsResult {
  let groups = listScopeConflicts(engine, scopeId);
  const claimKey = options.claimKey?.trim();
  if (claimKey) groups = groups.filter((group) => group.claimKey === claimKey);
  const needle = options.query?.trim().toLowerCase();
  if (needle) {
    groups = groups.filter(
      (group) =>
        group.claimKey.toLowerCase().includes(needle) ||
        group.candidates.some((candidate) =>
          candidate.content.toLowerCase().includes(needle),
        ),
    );
  }
  const totalGroups = groups.length;
  const offset =
    options.offset !== undefined && Number.isFinite(options.offset)
      ? Math.max(0, Math.trunc(options.offset))
      : 0;
  const limit =
    options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(0, Math.trunc(options.limit))
      : totalGroups;
  const page = groups.slice(offset, offset + limit);
  return {
    scopeId,
    totalGroups,
    offset,
    limit,
    hasMore: offset + page.length < totalGroups,
    conflicts: page,
  };
}

async function seedConflicts(fixture: Fixture) {
  const { engine, scopeId, bob, dan } = fixture;
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Acme reported headcount in Zurich and 100% capacity.",
      sourceUri: "https://hr.example.com/evidence",
    },
    bob,
  );

  // 1. Single contested belief.
  const single = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "alpha#contested",
      content: "Alpha alone is contested.",
      derivedFrom: [evidence.id],
      quotes: ["Acme reported headcount"],
    },
    bob,
  );
  engine.writeGateway.updateBelief(single.id, { standing: "contested" });

  // 2. Multi-belief differing content (standing accepted: conflict via content).
  const diffA = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "beta#multi",
      content: "Beta is minted in Zurich.",
      derivedFrom: [evidence.id],
    },
    bob,
  );
  fixture.setClock(T2);
  const diffB = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "beta#multi",
      content: "Beta is minted in Geneva.",
      derivedFrom: [evidence.id],
    },
    dan,
  );
  fixture.setClock(T3);
  engine.writeGateway.updateBelief(diffA.id, { standing: "accepted" });
  engine.writeGateway.updateBelief(diffB.id, { standing: "accepted" });

  // 3. Same-content corroborators: NOT a conflict.
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "gamma#corroborated",
      content: "Gamma is headquartered in Zurich.",
      derivedFrom: [evidence.id],
    },
    bob,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "gamma#corroborated",
      content: "Gamma is headquartered in Zurich.",
      derivedFrom: [evidence.id],
    },
    dan,
  );

  // 4. Retracted member: the remaining side is not a conflict.
  const retractA = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "epsilon#retracted",
      content: "Epsilon value is one.",
      derivedFrom: [evidence.id],
    },
    bob,
  );
  const retractB = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "epsilon#retracted",
      content: "Epsilon value is two.",
      derivedFrom: [evidence.id],
    },
    dan,
  );
  engine.forget(
    { scopeId, beliefId: retractA.id, reason: "retracted in oracle seed" },
    fixture.alice,
  );
  // The surviving single belief is no longer contested.
  engine.writeGateway.updateBelief(retractB.id, { standing: "accepted" });

  // 5. Superseded member: excluded from live conflict grouping.
  const superA = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "zeta#superseded",
      content: "Zeta value is one.",
      derivedFrom: [evidence.id],
    },
    bob,
  );
  const superB = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "zeta#superseded",
      content: "Zeta value is two.",
      derivedFrom: [evidence.id],
    },
    dan,
  );
  engine.writeGateway.updateBelief(superA.id, { standing: "superseded" });
  engine.writeGateway.updateBelief(superB.id, { standing: "accepted" });

  // 6. Unicode claim/content + LIKE metacharacters.
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "café#price",
      content: "Der Preis für die Übernachtung beträgt 100% mehr.",
      derivedFrom: [evidence.id],
    },
    bob,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "café#price",
      content: "Der Preis für die Übernachtung beträgt 120% mehr.",
      derivedFrom: [evidence.id],
    },
    dan,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "münchen#hotel",
      content: "München hotel is fully booked.",
      derivedFrom: [evidence.id],
    },
    bob,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "münchen#hotel",
      content: "München hotel has one room.",
      derivedFrom: [evidence.id],
    },
    dan,
  );
}

describe("listScopeConflictsPaged — differential oracle parity", () => {
  test("matches listScopeConflicts exactly across filters and page walks", async () => {
    const fixture = setup("paged conflicts oracle");
    await seedConflicts(fixture);
    const { engine, scopeId } = fixture;

    const full = listScopeConflicts(engine, scopeId);
    const claimKeys = full.map((group) => group.claimKey);
    expect(claimKeys).toContain("alpha#contested");
    expect(claimKeys).toContain("beta#multi");
    expect(claimKeys).toContain("café#price");
    expect(claimKeys).toContain("münchen#hotel");
    expect(claimKeys).not.toContain("gamma#corroborated");
    expect(claimKeys).not.toContain("epsilon#retracted");
    expect(claimKeys).not.toContain("zeta#superseded");
    expect(claimKeys).toEqual([...claimKeys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    const unfiltered = listScopeConflictsPaged(engine, scopeId);
    expect(unfiltered).toEqual(oracle(engine, scopeId));
    expect(unfiltered.conflicts).toEqual(full);
    expect(unfiltered.totalGroups).toBe(full.length);
    expect(unfiltered.hasMore).toBe(false);

    const optionSets: ListScopeConflictsOptions[] = [
      { limit: 0 },
      { limit: 1 },
      { limit: 2, offset: 0 },
      { limit: 2, offset: 1 },
      { limit: 2, offset: 2 },
      { limit: 2, offset: 100 },
      { offset: 1 },
      { offset: 100 },
      { offset: -5, limit: -1 },
      { offset: 1.9, limit: 2.9 },
      { claimKey: "beta#multi" },
      { claimKey: "  beta#multi  " },
      { claimKey: "gamma#corroborated" },
      { claimKey: "   " },
      { claimKey: "beta#multi", query: "geneva" },
      { claimKey: "beta#multi", query: "zurich" },
      { query: "alpha" },
      { query: "ZURICH" },
      { query: "100%" },
      { query: "%" },
      { query: "über" },
      { query: "ÜBER" },
      { query: "münchen" },
      { query: "MÜNCHEN" },
      { query: "café" },
      { query: "  " },
    ];
    for (const options of optionSets) {
      expect(listScopeConflictsPaged(engine, scopeId, options)).toEqual(
        oracle(engine, scopeId, options),
      );
    }

    // Limit=0 keeps honest totalGroups/hasMore and empty conflicts.
    const zero = listScopeConflictsPaged(engine, scopeId, { limit: 0, offset: 1 });
    expect(zero.conflicts).toEqual([]);
    expect(zero.totalGroups).toBe(full.length);
    expect(zero.hasMore).toBe(true);
    const zeroEnd = listScopeConflictsPaged(engine, scopeId, {
      limit: 0,
      offset: full.length,
    });
    expect(zeroEnd.hasMore).toBe(false);

    // Walk every page size; union is byte-identical, zero duplicates.
    for (const pageSize of [1, 2, 3]) {
      const seen: string[] = [];
      let offset = 0;
      for (;;) {
        const page = listScopeConflictsPaged(engine, scopeId, {
          limit: pageSize,
          offset,
        });
        expect(page.totalGroups).toBe(full.length);
        expect(page.offset).toBe(offset);
        expect(page.limit).toBe(pageSize);
        expect(page.conflicts.length).toBeLessThanOrEqual(pageSize);
        for (const group of page.conflicts) {
          expect(seen).not.toContain(group.claimKey);
          seen.push(group.claimKey);
        }
        const expectedMore = offset + page.conflicts.length < full.length;
        expect(page.hasMore).toBe(expectedMore);
        if (!page.hasMore) break;
        offset += page.conflicts.length;
      }
      expect(seen).toEqual(full.map((group) => group.claimKey));
      const rebuilt = listScopeConflictsPaged(engine, scopeId, {
        limit: full.length,
        offset: 0,
      });
      expect(rebuilt.conflicts).toEqual(full);
    }

    // Empty scope and missing scope.
    const emptyScope = engine.createScope({ name: "empty conflicts", kind: "private" }, fixture.alice);
    expect(listScopeConflictsPaged(engine, emptyScope.id)).toEqual({
      scopeId: emptyScope.id,
      totalGroups: 0,
      offset: 0,
      limit: 0,
      hasMore: false,
      conflicts: [],
    });
    expect(() => listScopeConflictsPaged(engine, "sc_missing")).toThrow(CortexError);
    expect(() => hydrateConflictGroupsFromClaimKeys(engine, "sc_missing", [])).toThrow(CortexError);
  });
});

describe("conflict-keys cache hooks and invalidation", () => {
  test("plan/store/epoch hooks match the oracle and stay warm on identical epoch", async () => {
    const fixture = setup("conflict hooks");
    await seedConflicts(fixture);
    const { engine, scopeId } = fixture;
    const expectedKeys = listScopeConflicts(engine, scopeId)
      .map((group) => group.claimKey)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const epochKey = readScopeConflictKeysEpochKey(engine.db, scopeId);
    expect(typeof epochKey).toBe("string");
    if (epochKey === null) throw new Error("expected non-null epoch key");
    const cold = planScopeConflictKeys(engine.db, scopeId);
    expect(cold.state).toBe("cold");
    if (cold.state !== "cold") throw new Error("expected cold plan");
    expect(cold.key).toBe(epochKey);
    expect(cold.query.id).toBe("conflict_keys");
    expect(cold.query.params).toEqual([scopeId]);
    const rows = engine.db
      .prepare(cold.query.sql)
      .all<{ claim_key: string }>(...(cold.query.params as never[]));
    const stored = storeScopeConflictKeys(engine.db, scopeId, cold.key, rows);
    expect(stored).toEqual(expectedKeys);

    const warm = planScopeConflictKeys(engine.db, scopeId);
    expect(warm.state).toBe("warm");
    if (warm.state !== "warm") throw new Error("expected warm plan");
    expect(warm.claimKeys).toEqual(expectedKeys);

    // Pinned keys and direct hydration reproduce listScopeConflicts.
    const full = listScopeConflicts(engine, scopeId);
    expect(
      withPinnedScopeConflictKeys(engine.db, scopeId, expectedKeys, () =>
        listScopeConflictsPaged(engine, scopeId),
      ),
    ).toEqual(oracle(engine, scopeId));
    expect(hydrateConflictGroupsFromClaimKeys(engine, scopeId, expectedKeys)).toEqual(
      oracle(engine, scopeId),
    );
    const subset = expectedKeys.slice(0, 2);
    expect(
      hydrateConflictGroupsFromClaimKeys(engine, scopeId, subset, { limit: 1 }),
    ).toEqual(
      (() => {
        const all = listScopeConflicts(engine, scopeId).filter((g) =>
          subset.includes(g.claimKey),
        );
        const page = all.slice(0, 1);
        return {
          scopeId,
          totalGroups: all.length,
          offset: 0,
          limit: 1,
          hasMore: all.length > 1,
          conflicts: page,
        };
      })(),
    );
    expect(full.length).toBeGreaterThan(2);
  });

  test("invalidates on new assertion, resolution, forget, scope isolation and explicit invalidation", async () => {
    const fixture = setup("cache invalidation");
    await seedConflicts(fixture);
    const { engine, scopeId, bob, dan, alice } = fixture;
    const baseTotal = listScopeConflicts(engine, scopeId).length;
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Invalidation test evidence.", sourceUri: "https://ex.invalid/inv" },
      bob,
    );

    // Warm cache.
    expect(listScopeConflictsPaged(engine, scopeId).totalGroups).toBe(baseTotal);
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");

    // New assertion invalidates (trigger bumps beliefs epoch).
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "fresh#claim",
        content: "Fresh one.",
        derivedFrom: [evidence.id],
      },
      bob,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "fresh#claim",
        content: "Fresh two.",
        derivedFrom: [evidence.id],
      },
      dan,
    );
    const afterNew = listScopeConflictsPaged(engine, scopeId);
    expect(afterNew).toEqual(oracle(engine, scopeId));
    expect(afterNew.totalGroups).toBe(baseTotal + 1);
    expect(afterNew.conflicts.some((g) => g.claimKey === "fresh#claim")).toBe(true);

    // Resolution removes the conflict from the cache on next read.
    await resolveScopeConflict(engine, alice, {
      scopeId,
      claimKey: "fresh#claim",
      action: "retract_both",
      reason: "test resolution invalidates cache",
    });
    const afterResolve = listScopeConflictsPaged(engine, scopeId);
    expect(afterResolve).toEqual(oracle(engine, scopeId));
    expect(afterResolve.conflicts.some((g) => g.claimKey === "fresh#claim")).toBe(false);

    // forget() retraction invalidates too.
    const beta = listScopeConflicts(engine, scopeId).find((g) => g.claimKey === "beta#multi");
    expect(beta).toBeDefined();
    const loser = beta!.candidates[0]!.beliefId;
    engine.forget(
      { scopeId, beliefId: loser, reason: "forget invalidation test" },
      alice,
    );
    // Retracting one contested side may leave a contested single side; compare
    // with the oracle rather than assuming zero.
    expect(listScopeConflictsPaged(engine, scopeId)).toEqual(oracle(engine, scopeId));

    // Scope A/B isolation: B writes never move A's epoch/cache.
    const other = engine.createScope({ name: "other conflicts scope", kind: "private" }, alice);
    const otherEvidence = await engine.recordEvidence(
      { scopeId: other.id, content: "Other scope evidence.", sourceUri: "https://ex.invalid/other" },
      bob,
    );
    listScopeConflictsPaged(engine, scopeId); // warm A
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");
    await engine.assertBelief(
      {
        scopeId: other.id,
        kind: "fact",
        claimKey: "other#claim",
        content: "Other one.",
        derivedFrom: [otherEvidence.id],
      },
      bob,
    );
    await engine.assertBelief(
      {
        scopeId: other.id,
        kind: "fact",
        claimKey: "other#claim",
        content: "Other two.",
        derivedFrom: [otherEvidence.id],
      },
      dan,
    );
    expect(listScopeConflictsPaged(engine, other.id)).toEqual(oracle(engine, other.id));
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");
    expect(listScopeConflictsPaged(engine, scopeId)).toEqual(oracle(engine, scopeId));

    // Explicit invalidation clears the registered cache entry.
    invalidateScopeProjectionCaches(engine.db, other.id);
    expect(planScopeConflictKeys(engine.db, other.id).state).not.toBe("warm");
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");
    invalidateScopeProjectionCaches(engine.db, scopeId);
    expect(planScopeConflictKeys(engine.db, scopeId).state).not.toBe("warm");
    expect(listScopeConflictsPaged(engine, scopeId)).toEqual(oracle(engine, scopeId));
  });

  test("external SQLite connection commit invalidates through data_version", async () => {
    const { engine, dbPath, scopeId, bob, dan } = fileEngine();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "External connection evidence.", sourceUri: "https://ex.invalid/ext" },
      bob,
    );
    const a = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "ext#claim",
        content: "External one.",
        derivedFrom: [evidence.id],
      },
      bob,
    );
    const b = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "ext#claim",
        content: "External two.",
        derivedFrom: [evidence.id],
      },
      dan,
    );
    // Make this a distinct-content (not contested-flag) conflict so retracting
    // one side removes the conflict entirely.
    engine.writeGateway.updateBelief(a.id, { standing: "accepted" });
    engine.writeGateway.updateBelief(b.id, { standing: "accepted" });

    expect(listScopeConflictsPaged(engine, scopeId).totalGroups).toBe(1);
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");

    const external = openDatabase(dbPath);
    try {
      external
        .prepare("UPDATE beliefs SET standing = 'retracted' WHERE id = ?")
        .run(a.id);
    } finally {
      external.close();
    }

    const after = listScopeConflictsPaged(engine, scopeId);
    expect(after.totalGroups).toBe(0);
    expect(after.conflicts).toEqual([]);
    expect(after).toEqual(oracle(engine, scopeId));
  });

  test("legacy database without epoch triggers answers uncached and honestly", async () => {
    const fixture = setup("legacy no triggers");
    const { engine, scopeId, bob, dan } = fixture;
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Legacy evidence.", sourceUri: "https://ex.invalid/legacy" },
      bob,
    );
    const a = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "legacy#claim",
        content: "Legacy one.",
        derivedFrom: [evidence.id],
      },
      bob,
    );
    const b = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "legacy#claim",
        content: "Legacy two.",
        derivedFrom: [evidence.id],
      },
      dan,
    );
    engine.writeGateway.updateBelief(a.id, { standing: "accepted" });
    engine.writeGateway.updateBelief(b.id, { standing: "accepted" });

    // Warm the cache first, then remove the belief epoch triggers.
    expect(listScopeConflictsPaged(engine, scopeId).totalGroups).toBe(1);
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");
    for (const suffix of ["ins", "upd", "del", "upd_old"]) {
      engine.db.exec(`DROP TRIGGER IF EXISTS trg_scope_epoch_beliefs_${suffix}`);
    }
    expect(readScopeConflictKeysEpochKey(engine.db, scopeId)).toBeNull();
    expect(planScopeConflictKeys(engine.db, scopeId)).toEqual({ state: "legacy" });

    // Mutate without any epoch trigger: legacy path must see the new state.
    engine.writeGateway.updateBelief(a.id, { standing: "retracted" });
    const after = listScopeConflictsPaged(engine, scopeId);
    expect(after.totalGroups).toBe(0);
    expect(after).toEqual(oracle(engine, scopeId));
  });
});

describe("listScopeConflictsPaged — scale", () => {
  test("50k beliefs / 2k conflicts: warm limit=50 p95 < 25ms and hydrates only 50 groups", async () => {
    const fixture = setup("conflicts scale 50k");
    const { engine, scopeId, alice } = fixture;
    const CONFLICTS = 2_000;
    const PLAIN = 46_000;
    const author = alice.principalId;
    const now = T1;
    const insert = engine.db.prepare(
      `INSERT INTO beliefs
         (id, scope_id, kind, claim_key, content, content_hash, normalized_content,
          normalized_claim, integrity, standing, author_principal_id, owner_principal_id,
          recorded_at, payload_hash, signature, seq)
       VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', ?, ?, ?, ?, ?, ?, ?)`,
    );
    let seq = 0;
    engine.db.transaction(() => {
      for (let i = 0; i < CONFLICTS; i += 1) {
        const key = `conflict#${String(i).padStart(4, "0")}`;
        for (const side of ["alpha", "beta"] as const) {
          seq += 1;
          const id = `bl_conflict_${i}_${side}`;
          const content = `Conflict ${i} value ${side}.`;
          insert.run(
            id,
            scopeId,
            key,
            content,
            `hash:${id}`,
            content.toLowerCase(),
            key,
            "accepted",
            author,
            author,
            now,
            `payload:${id}`,
            "sig",
            seq,
          );
        }
      }
      for (let j = 0; j < PLAIN; j += 1) {
        seq += 1;
        const id = `bl_plain_${j}`;
        const key = `plain#${String(j).padStart(5, "0")}`;
        const content = `Plain belief ${j}.`;
        insert.run(
          id,
          scopeId,
          key,
          content,
          `hash:${id}`,
          content.toLowerCase(),
          key,
          "accepted",
          author,
          author,
          now,
          `payload:${id}`,
          "sig",
          seq,
        );
      }
    });
    expect(seq).toBe(CONFLICTS * 2 + PLAIN);

    // Warm the epoch cache with the first read.
    const first = listScopeConflictsPaged(engine, scopeId, { limit: 50, offset: 0 });
    expect(first.totalGroups).toBe(CONFLICTS);
    expect(first.conflicts).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(planScopeConflictKeys(engine.db, scopeId).state).toBe("warm");

    // Instrument: hydrates only the 50 page groups' 100 belief rows and never
    // calls engine.listBeliefs() (which would load all 50,000 rows).
    const gw = engine.writeGateway as unknown as {
      all: (sql: string, params?: unknown[]) => unknown[];
    };
    const originalAll = gw.all.bind(engine.writeGateway) as (
      sql: string,
      params?: unknown[],
    ) => unknown[];
    let beliefRows = 0;
    gw.all = (sql: string, params: unknown[] = []) => {
      const rows = originalAll(sql, params);
      if (/FROM beliefs/i.test(sql) && /claim_key IN/i.test(sql)) beliefRows += rows.length;
      return rows;
    };
    const engineAny = engine as unknown as {
      listBeliefs: (scopeId: string, includeRetracted?: boolean) => unknown[];
    };
    const originalListBeliefs = engineAny.listBeliefs.bind(engine);
    let listBeliefsCalls = 0;
    engineAny.listBeliefs = (...args: [string, boolean?]) => {
      listBeliefsCalls += 1;
      return originalListBeliefs(...args);
    };
    let page: PagedScopeConflictsResult;
    try {
      page = listScopeConflictsPaged(engine, scopeId, { limit: 50, offset: 0 });
    } finally {
      gw.all = originalAll;
      engineAny.listBeliefs = originalListBeliefs;
    }
    expect(page!.conflicts).toHaveLength(50);
    expect(beliefRows).toBe(100);
    expect(listBeliefsCalls).toBe(0);

    const samples: number[] = [];
    for (let iteration = 0; iteration < 30; iteration += 1) {
      const started = performance.now();
      const result = listScopeConflictsPaged(engine, scopeId, { limit: 50, offset: 0 });
      samples.push(performance.now() - started);
      expect(result.conflicts).toHaveLength(50);
      expect(result.totalGroups).toBe(CONFLICTS);
    }
    samples.sort((x, y) => x - y);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
    expect(p95).toBeLessThan(25);
  });
});
