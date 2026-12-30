import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  PINNED_AGENT_TOKENIZER_ID,
  evaluateShadowNotice,
  generateKeypair,
  measurePinnedTokens,
  type ShadowNoticeCandidate,
} from "../src/index.ts";

const NOW = 1_830_000_000_000;
const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) {
    try {
      engine.close();
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const totalChanges = (engine: CortexEngine): number =>
  Number(
    (engine.db.prepare("SELECT total_changes() AS n").get() as {
      n: number | bigint;
    }).n,
  );

function candidate(
  overrides: Partial<ShadowNoticeCandidate> = {},
): ShadowNoticeCandidate {
  return {
    scopeId: "scope:l4",
    taskKey: "task:l4",
    claimKey: "claim:l4",
    revision: "rev-2",
    summary: "Refrigerated parcels now route to Green. Source manifest updated.",
    sourceIds: ["src:manifest"],
    selfAuthored: false,
    materialDelta: true,
    ...overrides,
  };
}

const quietState = () => ({
  seenKeys: new Set<string>(),
  dismissedKeys: new Set<string>(),
  noticesForTaskRevision: 0,
});

describe("Wave 108 lane 4 opt-in shadow notices and 160-token budget", () => {
  test("default shadow-only inject:false, bounded by pinned byte tokens, quiet on unchanged/dismissed/self/duplicate", () => {
    const decision = evaluateShadowNotice(candidate(), quietState());
    expect(decision.mode).toBe("shadow");
    expect(decision.emit).toBe(true);
    expect(decision.inject).toBe(false);
    expect(decision.reason).toBe("material_notice");
    expect(decision.tokenizer).toBe(PINNED_AGENT_TOKENIZER_ID);
    expect(decision.tokensUsed).toBe(
      measurePinnedTokens(candidate().summary),
    );
    expect(decision.tokensUsed).toBeGreaterThan(0);
    expect(decision.tokensUsed).toBeLessThanOrEqual(160);
    expect(decision.text.length).toBeGreaterThan(0);

    // Host budget smaller than summary suppresses discretionary notice.
    const hostBudget = evaluateShadowNotice(
      candidate({ summary: "x".repeat(700) }),
      { ...quietState(), hostBudgetTokens: 120 },
    );
    expect(hostBudget.emit).toBe(false);
    expect(hostBudget.reason).toBe("token_budget_exceeded");
    expect(hostBudget.tokensUsed).toBe(0);
    expect(hostBudget.text).toBe("");

    // Absolute 160-token ceiling clamps requested budget.
    const over = evaluateShadowNotice(candidate({ summary: "x".repeat(700) }), {
      ...quietState(),
      maxTokens: 1000,
    });
    expect(over.emit).toBe(false);
    expect(over.reason).toBe("token_budget_exceeded");
    expect(over.tokensUsed).toBe(0);

    // Active opt-in can inject only when both mode active and inject:true.
    const active = evaluateShadowNotice(candidate(), {
      ...quietState(),
      mode: "active",
      inject: true,
    });
    expect(active.mode).toBe("active");
    expect(active.inject).toBe(true);
    const activeNoInject = evaluateShadowNotice(candidate(), {
      ...quietState(),
      mode: "active",
    });
    expect(activeNoInject.inject).toBe(false);
    const shadowInject = evaluateShadowNotice(candidate(), {
      ...quietState(),
      mode: "shadow",
      inject: true,
    });
    expect(shadowInject.inject).toBe(false);

    // Unchanged / self-generated / dismissed / seen stay quiet with 0 tokens.
    expect(
      evaluateShadowNotice(candidate({ materialDelta: false }), quietState()),
    ).toMatchObject({ emit: false, reason: "non_material", tokensUsed: 0 });
    expect(
      evaluateShadowNotice(candidate({ selfAuthored: true }), quietState()),
    ).toMatchObject({ emit: false, reason: "self_authored", tokensUsed: 0 });
    const key = decision.dedupKey;
    expect(
      evaluateShadowNotice(candidate(), {
        ...quietState(),
        dismissedKeys: new Set([key]),
      }),
    ).toMatchObject({ emit: false, reason: "dismissed", tokensUsed: 0 });
    expect(
      evaluateShadowNotice(candidate(), {
        ...quietState(),
        seenKeys: new Set([key]),
      }),
    ).toMatchObject({ emit: false, reason: "seen", tokensUsed: 0 });
    expect(
      evaluateShadowNotice(candidate(), {
        ...quietState(),
        noticesForTaskRevision: 1,
      }),
    ).toMatchObject({
      emit: false,
      reason: "task_revision_limit",
      tokensUsed: 0,
    });
    // New revision recovers.
    expect(
      evaluateShadowNotice(candidate({ revision: "rev-3" }), {
        ...quietState(),
        seenKeys: new Set([key]),
      }).emit,
    ).toBe(true);
  });

  test("required safety block cannot be dismissed and stays bounded", () => {
    const required = candidate({ safetyBlock: true });
    const key = evaluateShadowNotice(required, quietState()).dedupKey;
    const muted = {
      seenKeys: new Set([key]),
      dismissedKeys: new Set([key]),
      noticesForTaskRevision: 1,
    };
    const decision = evaluateShadowNotice(required, muted);
    expect(decision.emit).toBe(true);
    expect(decision.reason).toBe("safety_block");
    expect(decision.inject).toBe(false);
    expect(decision.tokensUsed).toBeGreaterThan(0);
    expect(decision.tokensUsed).toBeLessThanOrEqual(160);
    expect(measurePinnedTokens(decision.text)).toBeLessThanOrEqual(160);

    const huge = evaluateShadowNotice(
      candidate({ safetyBlock: true, summary: "y".repeat(700) }),
      muted,
    );
    expect(huge.emit).toBe(true);
    expect(huge.reason).toBe("safety_block");
    expect(huge.tokensUsed).toBe(160);
    expect(measurePinnedTokens(huge.text)).toBeLessThanOrEqual(160);

    const zeroBudget = evaluateShadowNotice(required, {
      ...muted,
      maxTokens: 0,
    });
    expect(zeroBudget.emit).toBe(true);
    expect(zeroBudget.reason).toBe("safety_block");
    expect(zeroBudget.tokensUsed).toBe(0);
    expect(zeroBudget.text).toBe("");
  });

  test("engine facade resolves live revision, deduplicates in memory, dismisses and bypasses dismissal for safety", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w108-l4-"));
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
    cleanups.push({ engine, dir });
    const owner = generateKeypair("human:l4", "human");
    engine.registerPrincipal(owner);
    const scope = engine.createScope({ id: "scope:l4", name: "l4", kind: "private" }, owner);
    engine.grantContinuity(scope.id, owner.principalId);
    const evidence = await engine.recordEvidence(
      { scopeId: scope.id, content: "Route manifest updated.", sourceClass: "note" },
      owner,
    );
    const belief = await engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "route.claim",
        content: "Refrigerated parcels route to Green.",
        derivedFrom: [evidence.id],
        quotes: ["Route manifest updated."],
      },
      owner,
    );
    const liveRev = engine.snapshotLivePreActionRevision(scope.id, belief.id, {
      principalId: owner.principalId,
    }) as string;

    const writesBefore = totalChanges(engine);
    const unchanged = engine.evaluateTaskShadowNotice({
      scopeId: scope.id,
      taskId: "task:l4",
      claimKey: "route.claim",
      decisionId: belief.id,
      seenRevision: liveRev,
      summary: "Refrigerated parcels route to Green.",
      sourceIds: [evidence.id],
      principalId: owner.principalId,
    });
    expect(unchanged.emit).toBe(false);
    expect(unchanged.inject).toBe(false);
    expect(unchanged.tokensUsed).toBe(0);
    expect(unchanged.reason).toBe("unchanged");

    const emitted = engine.evaluateTaskShadowNotice({
      scopeId: scope.id,
      taskId: "task:l4",
      claimKey: "route.claim",
      decisionId: belief.id,
      seenRevision: "seen-old-revision",
      summary: "Refrigerated parcels now route to Green.",
      sourceIds: [evidence.id],
      principalId: owner.principalId,
    });
    expect(emitted.emit).toBe(true);
    expect(emitted.mode).toBe("shadow");
    expect(emitted.inject).toBe(false);
    expect(emitted.reason).toBe("material_notice");
    expect(emitted.tokensUsed).toBeGreaterThan(0);
    expect(emitted.tokensUsed).toBeLessThanOrEqual(160);

    const duplicate = engine.evaluateTaskShadowNotice({
      scopeId: scope.id,
      taskId: "task:l4",
      claimKey: "route.claim",
      decisionId: belief.id,
      seenRevision: "seen-old-revision",
      summary: "Refrigerated parcels now route to Green.",
      sourceIds: [evidence.id],
      principalId: owner.principalId,
    });
    expect(duplicate.emit).toBe(false);
    expect(duplicate.tokensUsed).toBe(0);

    expect(
      engine.dismissTaskShadowNotice({
        scopeId: scope.id,
        taskId: "task:l4",
        claimKey: "route.claim",
        decisionId: belief.id,
      }),
    ).toBe(true);
    const dismissed = engine.evaluateTaskShadowNotice({
      scopeId: scope.id,
      taskId: "task:l4",
      claimKey: "route.claim",
      decisionId: belief.id,
      seenRevision: "seen-old-revision",
      summary: "Refrigerated parcels now route to Green.",
      sourceIds: [evidence.id],
      principalId: owner.principalId,
    });
    expect(dismissed.emit).toBe(false);
    expect(dismissed.reason).toBe("dismissed");

    const safety = engine.evaluateTaskShadowNotice({
      scopeId: scope.id,
      taskId: "task:l4",
      claimKey: "route.claim",
      decisionId: belief.id,
      seenRevision: "seen-old-revision",
      summary: "Pre-action revalidation required for contested route claim.",
      sourceIds: [evidence.id],
      safetyBlock: true,
      principalId: owner.principalId,
    });
    expect(safety.emit).toBe(true);
    expect(safety.reason).toBe("safety_block");
    expect(safety.inject).toBe(false);
    expect(safety.tokensUsed).toBeLessThanOrEqual(160);

    const selfAuthored = engine.evaluateTaskShadowNotice({
      scopeId: scope.id,
      taskId: "task:l4b",
      claimKey: "route.claim",
      decisionId: belief.id,
      seenRevision: "seen-old-revision",
      summary: "Self echo should stay quiet.",
      sourceIds: [evidence.id],
      selfAuthored: true,
      principalId: owner.principalId,
    });
    expect(selfAuthored.emit).toBe(false);
    expect(selfAuthored.reason).toBe("self_authored");
    expect(totalChanges(engine)).toBe(writesBefore);
  });
});
