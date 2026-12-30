import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  type HandoffActionEnvelope,
} from "@mocaos/cortex-core";

import * as opencode from "../src/index.ts";
import * as claude from "../../claude-code/src/index.ts";
import * as openclaw from "../../openclaw/src/index.ts";

const NOW = 1_820_000_000_000;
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

const COUNTED = new Set([
  "getBelief",
  "getEvidence",
  "getPrincipal",
  "getScope",
  "listBeliefs",
  "listEvidence",
]);

function countingEngine(engine: CortexEngine) {
  let reads = 0;
  const proxy = new Proxy(engine, {
    get(target: any, property: string | symbol, receiver: any) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value === "function") {
        if (typeof property === "string" && COUNTED.has(property)) {
          return (...args: unknown[]) => {
            reads += 1;
            return Reflect.apply(value, proxy, args);
          };
        }
        return (...args: unknown[]) => Reflect.apply(value, target, args);
      }
      return value;
    },
  }) as unknown as CortexEngine;
  return { proxy, reads: () => reads, reset: () => { reads = 0; } };
}

async function seedGuardFixture(host: string) {
  const dir = mkdtempSync(join(tmpdir(), `cortex-w108-l1-${host}-`));
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  cleanups.push({ engine, dir });
  const owner = generateKeypair("human:l1-owner", "human");
  const recipient = generateKeypair("agent:l1-worker", "agent");
  engine.registerPrincipal(owner);
  engine.registerPrincipal(recipient);
  const scopeId = `scope:l1-${host}`;
  engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, owner);
  engine.grantContinuity(scopeId, recipient.principalId);
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Atlas maintenance runs Monday in a four-hour window.",
      sourceClass: "note",
    },
    owner,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "atlas.maintenance",
      content: "Atlas maintenance uses a four-hour Monday window.",
      derivedFrom: [evidence.id],
      quotes: ["Atlas maintenance runs Monday in a four-hour window."],
    },
    owner,
  );
  const envelope: HandoffActionEnvelope = {
    handoffId: `handoff:l1:${host}`,
    taskKey: `task:l1:${host}`,
    scopeId,
    recipientPrincipalId: recipient.principalId,
    dependencies: [
      {
        decisionId: belief.id,
        scopeId,
        evidenceIds: [evidence.id],
        beliefIds: [belief.id],
        seenRevision: `belief:${belief.id}:${belief.seq}:${belief.contentHash}`,
      },
    ],
  };
  return { engine, owner, recipient, scopeId, belief, evidence, envelope };
}

describe("Wave 108 lane 1 opt-in coding adapter pre-action hooks", () => {
  test("tools-only defaults emit zero pre-action hooks; opt-in adds exactly one and revocation removes it", () => {
    // Claude Code
    const defaultClaude = claude.buildClaudeHooksSettings();
    expect(defaultClaude.hooks.PreToolUse).toBeUndefined();
    const stopOnly = claude.buildClaudeHooksSettings({ stopCheckpoint: true });
    expect(stopOnly.hooks.PreToolUse).toBeUndefined();
    const optInClaude = claude.buildClaudeHooksSettings({ preActionGuard: true });
    expect(optInClaude.hooks.PreToolUse).toHaveLength(1);
    expect(optInClaude.hooks.PreToolUse?.[0]?.hooks).toHaveLength(1);
    expect(optInClaude.hooks.PreToolUse?.[0]?.hooks[0]?.type).toBe("command");
    expect(optInClaude.hooks.PreToolUse?.[0]?.hooks[0]?.command).toContain(
      "preaction check --envelope",
    );
    const revokedClaude = claude.buildClaudeHooksSettings({ preActionGuard: false });
    expect(revokedClaude.hooks.PreToolUse).toBeUndefined();
    expect(claude.buildClaudeInstallCommands().hooksCommand).toBeUndefined();
    expect(
      claude.buildClaudeInstallCommands({ preActionGuard: true }).hooksCommand,
    ).toBeDefined();
    expect(
      Object.keys(
        JSON.parse(claude.serializeClaudeHooksSettings({ include: [] })).hooks,
      ),
    ).toEqual([]);

    // OpenCode
    const defaultOpenCode = opencode.buildOpenCodeConfig();
    expect(defaultOpenCode.plugins).toBeUndefined();
    expect(JSON.stringify(defaultOpenCode)).not.toContain(
      opencode.OPENCODE_LIFECYCLE_PLUGIN,
    );
    const lifecycle = opencode.buildOpenCodeConfig({ enableLifecyclePlugin: true });
    expect(lifecycle.plugins).toEqual([opencode.OPENCODE_LIFECYCLE_PLUGIN]);
    const optInOpenCode = opencode.buildOpenCodeConfig({ preActionGuard: true });
    expect(JSON.stringify(optInOpenCode)).toContain('"preActionGuard":true');
    expect(opencode.probeOpenCodeLifecycleConfig(optInOpenCode).pluginLoaded).toBe(
      true,
    );
    expect(JSON.stringify(opencode.buildOpenCodeInstallCommands())).not.toContain(
      opencode.OPENCODE_LIFECYCLE_PLUGIN,
    );
    expect(
      opencode
        .buildOpenCodeInstallCommands({ preActionGuard: true })
        .commands.filter((cmd) => cmd.includes(opencode.OPENCODE_LIFECYCLE_PLUGIN)),
    ).toHaveLength(1);

    const mergedRevocation = opencode.mergeOpenCodeConfig(
      opencode.buildOpenCodeConfig({
        enableLifecyclePlugin: true,
        plugins: ["@mocaos/user-plugin"],
      }),
      opencode.buildOpenCodeConfig({ enableLifecyclePlugin: false }),
    );
    expect(mergedRevocation.plugins).toContain("@mocaos/user-plugin");
    expect(mergedRevocation.plugins ?? []).not.toContain(
      opencode.OPENCODE_LIFECYCLE_PLUGIN,
    );

    // OpenClaw explicitly refuses the unsupported boundary.
    const defaultClaw = openclaw.buildOpenClawConfig();
    expect(JSON.stringify(defaultClaw)).not.toMatch(/pre.?action|hooks|enforc/i);
    const optInClaw = openclaw.buildOpenClawConfig({ preActionGuard: true } as any);
    expect(JSON.stringify(optInClaw)).toContain('"preActionGuard":true');
    expect((optInClaw as any).preActionGuardBoundary).toBe("unsupported");
    expect((optInClaw as any).preActionGuardApplied).toBe(false);
    const clawInstall = openclaw.buildOpenClawInstallCommands({
      preActionGuard: true,
    } as any);
    expect(clawInstall.preActionGuard).toMatchObject({
      requested: true,
      supported: false,
      boundary: "unsupported",
      applied: false,
      hooksEmitted: 0,
    });
    expect(clawInstall.preActionGuard?.reason.length).toBeGreaterThan(0);
  });

  test("OpenCode V2 setup registers tool.execute.before only when opted in", async () => {
    const collect = async (options: Record<string, unknown>) => {
      const events: string[] = [];
      const plugin = opencode.createOpenCodeV2Plugin({
        logger: () => {},
        ...options,
      });
      await plugin.setup({
        session: {
          hook: async (event: string) => {
            events.push(event);
          },
        },
      } as any);
      return events;
    };
    expect(await collect({})).toEqual(["prompt", "context", "compaction"]);
    expect(await collect({ preActionGuard: true })).toContain(
      opencode.OPENCODE_PRE_ACTION_HOOK,
    );
  });

  test("OpenCode V2 pre-action captures and revalidates with the bound recipient principal on a shared scope", async () => {
    const setupFixture = async (tag: string) => {
      const dir = mkdtempSync(join(tmpdir(), `cortex-w108-l1-shared-${tag}-`));
      const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
      cleanups.push({ engine, dir });
      const owner = generateKeypair(`human:l1-shared-${tag}`, "human");
      const recipient = generateKeypair(`agent:l1-shared-${tag}`, "agent");
      engine.registerPrincipal(owner);
      engine.registerPrincipal(recipient);
      const scopeId = `scope:l1-shared-${tag}`;
      engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, owner);
      engine.grantContinuity(scopeId, recipient.principalId);
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: "Atlas maintenance runs Monday in a four-hour window.",
          sourceClass: "note",
        },
        owner,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "atlas.maintenance",
          content: "Atlas maintenance uses a four-hour Monday window.",
          derivedFrom: [evidence.id],
          quotes: ["Atlas maintenance runs Monday in a four-hour window."],
        },
        owner,
      );
      const callbacks = new Map<
        string,
        (event: Record<string, unknown>) => unknown
      >();
      const v2 = opencode.createOpenCodeV2Plugin({
        engine,
        principal: recipient,
        scopeId,
        preActionGuard: true,
        logger: () => {},
      });
      await v2.setup({
        session: {
          hook: async (
            name: string,
            callback: (event: Record<string, unknown>) => unknown,
          ) => {
            callbacks.set(name, callback);
          },
        },
      } as any);
      const sessionID = `session-shared-${tag}`;
      await callbacks.get("prompt")!({ sessionID, prompt: "Atlas maintenance" });
      const contextEvent: Record<string, unknown> = { sessionID };
      await callbacks.get("context")!(contextEvent);
      expect(contextEvent.system).toBeDefined();
      const preActionHook = callbacks.get(opencode.OPENCODE_PRE_ACTION_HOOK)!;
      expect(preActionHook).toBeDefined();
      return { engine, owner, recipient, scopeId, evidence, belief, sessionID, preActionHook };
    };

    // Unchanged shared-scope belief: fingerprint captured as the recipient
    // must match revalidation as the same recipient -> proceed (no throw).
    const contest = await setupFixture("contest");
    await contest.preActionHook({
      sessionID: contest.sessionID,
      tool: "edit",
      callID: "call-unchanged",
    });
    // Same-text contested standing flip on the referenced belief blocks.
    await contest.engine.assertBelief(
      {
        scopeId: contest.scopeId,
        kind: "fact",
        claimKey: "atlas.maintenance",
        content: "Atlas maintenance uses a six-hour Monday window.",
        derivedFrom: [contest.evidence.id],
        operation: "contest",
      },
      contest.owner,
    );
    expect(contest.engine.getBelief(contest.belief.id)?.standing).toBe("contested");
    await expect(
      contest.preActionHook({
        sessionID: contest.sessionID,
        tool: "edit",
        callID: "call-contested",
      }),
    ).rejects.toThrow(/cortex pre-action refresh_affected/);

    // Grant revocation after capture also blocks the previously valid action.
    const revoke = await setupFixture("revoke");
    await revoke.preActionHook({
      sessionID: revoke.sessionID,
      tool: "edit",
      callID: "call-unchanged",
    });
    revoke.engine.revokeContinuity(revoke.scopeId, revoke.recipient.principalId);
    await expect(
      revoke.preActionHook({
        sessionID: revoke.sessionID,
        tool: "edit",
        callID: "call-revoked",
      }),
    ).rejects.toThrow(/cortex pre-action (refresh_affected|withhold)/);
  });

  test("all three adapters expose one-check pre-action guard with zero writes and duplicate suppression", async () => {
    for (const [host, pkg] of [
      ["opencode", opencode],
      ["claude-code", claude],
      ["openclaw", openclaw],
    ] as const) {
      const fixture = await seedGuardFixture(host);
      const counted = countingEngine(fixture.engine);
      const guard = (pkg as any).createPreActionGuard({
        engine: counted.proxy,
        callerPrincipalId: fixture.recipient.principalId,
        preActionGuard: true,
        host,
      });
      expect(await guard.recordLookup(fixture.envelope)).toEqual({ bound: true });
      const writesBefore = totalChanges(fixture.engine);
      counted.reset();
      const proceed = await guard.beforeAction({
        actionId: `action:${host}:proceed`,
        envelope: fixture.envelope,
        action: { tool: "edit", args: { path: "atlas.md" } },
      });
      expect(proceed.action).toBe("proceed");
      expect(proceed.canActImmediately).toBe(true);
      expect(proceed.hostAction).toBe("continue");
      expect(proceed.checksRun).toBe(1);
      expect(proceed.wroteToStorage).toBe(false);
      expect(proceed.revalidation.wroteToStorage).toBe(false);
      expect(counted.reads()).toBeGreaterThan(0);
      expect(totalChanges(fixture.engine)).toBe(writesBefore);

      // Same-text contest flips standing to contested; original envelope stale.
      await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "fact",
          claimKey: "atlas.maintenance",
          content: "Atlas maintenance uses a six-hour Monday window.",
          derivedFrom: [fixture.evidence.id],
          operation: "contest",
        },
        fixture.owner,
      );
      expect(fixture.engine.getBelief(fixture.belief.id)?.standing).toBe("contested");
      const writesContest = totalChanges(fixture.engine);
      counted.reset();
      const blocked = await guard.beforeAction({
        actionId: `action:${host}:contested`,
        envelope: fixture.envelope,
        action: { tool: "edit", args: { path: "atlas.md" } },
      });
      expect(blocked.action).not.toBe("proceed");
      expect(blocked.canActImmediately).toBe(false);
      expect(blocked.hostAction).toBe("stop");
      expect(blocked.reason?.length ?? 0).toBeGreaterThan(0);
      expect(blocked.checksRun).toBe(1);
      expect(counted.reads()).toBeGreaterThan(0);
      expect(totalChanges(fixture.engine)).toBe(writesContest);

      // Duplicate host event for the same actionId reuses decision with zero reads.
      const readsAfterFirst = counted.reads();
      const duplicate = await guard.beforeAction({
        actionId: `action:${host}:contested`,
        envelope: fixture.envelope,
        action: { tool: "edit", args: { path: "atlas.md" } },
      });
      expect(counted.reads()).toBe(readsAfterFirst);
      expect(duplicate.checksRun).toBe(1);
      expect(duplicate.action).toBe(blocked.action);
      expect(duplicate.hostAction).toBe(blocked.hostAction);
      expect(totalChanges(fixture.engine)).toBe(writesContest);
    }
  });
});
