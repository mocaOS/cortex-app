/**
 * Wave 64 — real-host continuity E2E tests.
 *
 * Drives `runP64RealHostContinuity()` once: one real Cortex daemon process,
 * fresh bun/python subprocesses loading installed Pi/Hermes entry points,
 * Claude Code portable hooks, and the OpenCode V2 default plugin in isolated
 * temporary HOME/cwds with zero constructor-injected transports.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import {
  runP64RealHostContinuity,
  type P64RealHostResult,
} from "../src/p64-real-host-continuity.ts";

let result: P64RealHostResult | undefined;

beforeAll(async () => {
  result = await runP64RealHostContinuity({ log: () => {} });
}, 180_000);

afterAll(() => {
  result = undefined;
});

function report(): P64RealHostResult {
  if (!result) throw new Error("p64 real-host continuity harness did not run");
  return result;
}

describe("P64 real-host continuity E2E", () => {
  test("explicitly labels real installed subprocesses, never full host-GUI runs", () => {
    const r = report();
    expect(r.ok).toBe(true);
    expect(r.hostMode).toBe("real_installed_subprocess");
    expect(r.transportInjected).toBe(false);
    expect(r.hostLabels).toEqual({
      pi: "real_installed_subprocess",
      hermes: "real_installed_subprocess",
      "claude-code": "real_installed_subprocess",
      opencode: "real_installed_subprocess",
    });
    expect(r.daemon.hostMode).toBe("real_installed_subprocess");
    expect(r.daemon.repairPaused).toBe(true);
    expect(r.daemon.scopeId).toBe("scope:private");
    expect(r.daemon.url).toStartWith("http://127.0.0.1:");
    expect(r.daemon.pid).toBeGreaterThan(0);
  }, 20_000);

  test("runs fresh OS child processes in distinct working directories against one daemon", () => {
    const r = report();
    const pids = [
      r.daemon.pid,
      r.process1Pi.pid,
      r.process2Hermes.pid,
      r.process3CrashRetry.crash.pid,
      r.process3CrashRetry.retry.pid,
      r.process5OpenCodePlugin.pid,
    ];
    expect(pids.every((pid) => Number.isInteger(pid) && pid > 0)).toBe(true);
    expect(new Set(pids).size).toBe(pids.length);

    expect(r.process1Pi.cwd).not.toBe(r.process2Hermes.cwd);
    expect(r.process3CrashRetry.crash.cwd).not.toBe(
      r.process3CrashRetry.retry.cwd,
    );
    expect(r.process1Pi.cwd).not.toBe(r.process5OpenCodePlugin.cwd);
    expect(r.process2Hermes.cwd).not.toBe(r.process5OpenCodePlugin.cwd);
    expect(r.process1Pi.entryPoint).toEndWith("packages/adapters/pi/src/index.ts");
    expect(r.process2Hermes.loadedFrom).toStartWith(
      r.process2Hermes.pluginDir,
    );
    expect(r.process2Hermes.pluginDir.endsWith(".hermes/plugins/cortex")).toBe(
      true,
    );
    expect(r.process3CrashRetry.crash.loadedFrom).toStartWith(
      r.process3CrashRetry.crash.pluginDir,
    );
    expect(r.process3CrashRetry.crash.pluginDir.endsWith(".hermes-crash/plugins/cortex")).toBe(
      true,
    );
  }, 20_000);

  test("uses zero constructor-injected continuity transports", () => {
    const r = report();
    expect(r.process1Pi.transportInjected).toBe(false);
    expect(r.process1Pi.controllerTransportInjected).toBe(false);
    expect(r.process1Pi.profile.enabled).toBe(true);
    expect(r.process1Pi.profile.source).toBe("file");
    expect(r.process1Pi.profile.daemonUrl).toBe(r.daemon.url);
    expect(r.process1Pi.profile.principalId).toBe("pi:agent");
    expect(r.process1Pi.profile.taskKey).toBe(r.taskKey);

    expect(r.process2Hermes.transportInjected).toBe(false);
    expect(r.process2Hermes.constructorTransportInjected).toBe(false);
    expect(r.process2Hermes.initializeTransportKwargPassed).toBe(false);
    expect(r.process4ClaudeHooks.transportInjected).toBe(false);
    expect(r.process5OpenCodePlugin.transportInjected).toBe(false);
    expect(r.process3CrashRetry.crash.transportInjected).toBe(false);
    expect(r.process3CrashRetry.retry.transportInjected).toBe(false);
    expect(r.process2Hermes.managerEnabled).toBe(true);
    expect(r.process2Hermes.transportKind).toBe("HttpContinuityTransport");

    expect(r.process3CrashRetry.crash.constructorTransportInjected).toBe(false);
    expect(r.process3CrashRetry.retry.constructorTransportInjected).toBe(false);
  }, 20_000);

  test("flagship correction: Pi compacts + handoff exception ref, maintainer revokes while paused", () => {
    const r = report();
    expect(r.preRevocationResolution.state).toBe("supported");
    expect(r.preRevocationResolution.reason).toBe("authorized_grant");
    expect(r.preRevocationResolution.value).toBe("s");
    expect(r.preRevocationResolution.basisEvidenceIds).toContain(
      r.seed.exceptionEvidenceId,
    );

    expect(r.revocation.whileRepairPaused).toBe(true);
    expect(r.revocation.evidenceId.length).toBeGreaterThan(0);
    expect(r.revocation.contentHash).toHaveLength(64);
    expect(r.revocation.beliefId.length).toBeGreaterThan(0);
    expect(r.revocation.approvedBy).toBe("curator:duration-maintainer");
    expect(r.revocation.standing).toBe("accepted");

    expect(r.postRevocationResolution.state).toBe("supported");
    expect(r.postRevocationResolution.reason).toBe("applicable_default");
    expect(r.postRevocationResolution.value).toBe("ms");
    expect(r.postRevocationResolution.basisEvidenceIds).toContain(
      r.seed.defaultEvidenceId,
    );
    expect(r.postRevocationResolution.basisEvidenceIds).not.toContain(
      r.seed.exceptionEvidenceId,
    );
    expect(r.postRevocationResolution.rawJson).not.toContain('"value":"s"');

    // Process 1 — Pi installed extension + handoff.
    const pi = r.process1Pi;
    expect(pi.profile.enabled).toBe(true);
    expect(pi.localCheckpoints).toHaveLength(1);
    expect(pi.localCheckpoints[0]!.sourceClass).toBe("pi_compaction_checkpoint");
    expect(pi.events.some((e) => e.type === "capabilities")).toBe(true);
    expect(pi.events.some((e) => e.type === "resume")).toBe(true);
    const appendEvent = pi.events.find((e) => e.type === "append");
    expect(appendEvent).toBeDefined();
    expect((appendEvent as any).outcome?.status).toBe("ok");

    expect(pi.handoff.status).toBe("ok");
    expect(pi.handoff.kind).toBe("task_handoff");
    expect(pi.handoff.appended).toBe(true);
    const handoffResult = pi.handoff.result as Record<string, any>;
    expect(handoffResult.ack.revision).toBe(2);
    expect(handoffResult.ack.sender).toBe("pi:agent");
    expect(handoffResult.ack.recipient).toBe("hermes:agent");
    const handoffRefs = handoffResult.checkpoint.sourceRefs as Array<
      Record<string, any>
    >;
    expect(handoffRefs).toHaveLength(1);
    expect(handoffRefs[0]!.evidenceId).toBe(r.seed.exceptionEvidenceId);
    expect(handoffRefs[0]!.contentHash).toBe(r.seed.exceptionContentHash);
    expect(handoffRefs[0]!.beliefId).toBe(r.seed.exceptionBeliefId);
    expect(r.afterPi.checkpointRevisions).toEqual([1, 2]);
    expect(r.afterPi.cursorRevisions).toEqual([]);
    expect(r.afterPi.checkpointSourceEvidenceIds).toContain(
      r.seed.exceptionEvidenceId,
    );
  }, 30_000);

  test("fresh Hermes provider receives exactly one sourced warning, enforces ms, and acks", () => {
    const r = report();
    const hermes = r.process2Hermes;
    expect(hermes.resume.status).toBe("ok");
    expect(hermes.resume.checkpointIds).toHaveLength(2);
    expect(hermes.resume.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(hermes.warningCount).toBe(1);
    expect(hermes.warningLines).toHaveLength(1);
    const line = hermes.warningLines[0]!;
    expect(line).toContain("[continuity warning revision=2 action=prefetch instruction: false");
    expect(line).toContain(`sources=${r.seed.exceptionEvidenceId}#`);
    expect(hermes.lastWarning?.show).toBe(true);
    expect(hermes.lastWarning?.reason).toBe("withdrawn_or_changed");
    expect(hermes.lastWarning?.withholdGuidance).toBe(true);
    const warning = (hermes.lastWarning?.warning ?? {}) as Record<string, any>;
    expect(warning.instruction).toBe(false);
    expect(warning.sourceRefs[0].evidenceId).toBe(r.seed.exceptionEvidenceId);
    expect(warning.sourceRefs[0].beliefId).toBe(r.seed.exceptionBeliefId);
    expect(hermes.blockText).toContain("<cortex_data_only");
    expect(hermes.blockText).toContain("withheld");
    expect(hermes.blockText).toContain(r.seed.exceptionEvidenceId);

    expect(hermes.ack).not.toBeNull();
    expect(hermes.ack?.status).toBe("ok");
    expect((hermes.ack?.result as Record<string, any>).revision).toBe(2);
    expect((hermes.ack?.result as Record<string, any>).cursor.revision).toBe(2);
    expect(hermes.diagnostics?.warnings_shown).toBe(1);
    expect(hermes.diagnostics?.acknowledged_revision).toBe(2);
    expect(hermes.diagnostics?.transport).toBe("http");
    expect(hermes.cursorStore.seenWarningsCount).toBeGreaterThanOrEqual(1);
    expect(hermes.cursorStore.cursorRevisions).toEqual([2]);

    expect(hermes.resolution).not.toBeNull();
    expect(hermes.resolution?.state).toBe("supported");
    expect(hermes.resolution?.reason).toBe("applicable_default");
    expect(hermes.resolution?.value).toBe("ms");
    expect(hermes.resolution?.basisEvidenceIds).toContain(
      r.seed.defaultEvidenceId,
    );
    expect(hermes.resolution?.basisEvidenceIds).not.toContain(
      r.seed.exceptionEvidenceId,
    );
    expect(hermes.resolution?.rawJson).not.toContain('"value":"s"');
    expect(hermes.itemIds).toContain(r.seed.defaultEvidenceId);
    expect(hermes.itemIds).toContain(r.revocation.evidenceId);

    expect(r.afterHermes.checkpointRevisions).toEqual([1, 2]);
    expect(r.afterHermes.cursorRevisions).toEqual([2]);
    expect(r.afterHermes.acknowledgedRevision).toBe(2);
  }, 30_000);

  test("crash-before-ack retry redelivers idempotently without duplicate warnings", () => {
    const r = report();
    const retry = r.process3CrashRetry;
    expect(retry.hostMode).toBe("real_installed_subprocess");
    expect(retry.crash.warningCount).toBe(1);
    expect(retry.crash.ack).toBeNull();
    expect(retry.crash.diagnostics?.last_ack_status).toBe("");
    expect(retry.crash.cursorStore.seenWarningsCount).toBe(1);
    expect(retry.crashCursorResetAfterRender).toBe(true);

    expect(retry.retry.warningCount).toBe(0);
    expect(retry.retry.resume.status).toBe("ok");
    expect(retry.retry.resume.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(retry.replayedCheckpointIds).toEqual(
      retry.crash.resume.checkpointIds,
    );
    expect(retry.retry.prefetchText).toContain("<cortex_data_only");
    expect(retry.retry.prefetchText).toContain("duplicate");
    expect(retry.retry.prefetchText).toContain("withheld");
    expect(retry.retry.lastWarning?.show).toBe(false);
    expect(retry.retry.lastWarning?.reason).toBe("duplicate");
    expect(retry.retry.lastWarning?.withholdGuidance).toBe(true);
    expect(retry.retry.diagnostics?.warnings_shown).toBe(1);
    expect(Number(retry.retry.diagnostics?.warnings_suppressed ?? 0)).toBeGreaterThanOrEqual(1);
    expect(retry.retry.ack?.status).toBe("ok");
    expect((retry.retry.ack?.result as Record<string, any>).cursor.revision).toBe(2);
    expect(retry.combinedWarningsShown).toBe(1);
    expect(retry.idempotentRedelivery).toBe(true);
    expect(r.afterRetry.checkpointRevisions).toEqual([1, 2]);
    expect(r.afterRetry.cursorRevisions).toEqual([2]);
  }, 30_000);

  test("Claude Code portable UserPromptSubmit and Stop hooks hit the same daemon", () => {
    const r = report();
    const claude = r.process4ClaudeHooks;
    expect(claude.hostMode).toBe("real_installed_subprocess");
    expect(claude.settingsPath.endsWith(".claude/settings.json")).toBe(true);
    expect(claude.portableCommands).toBe(true);
    expect(claude.matchesConfigBuilder).toBe(true);
    expect(claude.promptCommand).not.toContain("jq");
    expect(claude.stopCommand).not.toContain("sha256sum");

    expect(claude.userPromptSubmit.exitCode).toBe(0);
    expect(claude.userPromptSubmit.containsFence).toBe(true);
    expect(claude.userPromptSubmit.stdout).toContain("<cortex_data_only");
    expect(claude.userPromptSubmit.stdout.toLowerCase()).toContain("duration");

    expect(claude.stop.exitCode).toBe(0);
    expect(claude.stop.evidenceId).not.toBeNull();
    expect(claude.stop.sourceClass).toBe("claude_code_session_checkpoint");
    expect(claude.stop.evidenceMetadata).toMatchObject({
      hook: "Stop",
      refsOnly: true,
    });
    expect(claude.stop.leaksTranscriptBody).toBe(false);
    expect(claude.stop.evidenceContent).not.toContain("CLAUDE_STOP_TRANSCRIPT_SECRET");
    const stopRef = JSON.parse(claude.stop.evidenceContent) as Record<
      string,
      unknown
    >;
    expect(stopRef.hook).toBe("Stop");
    expect(stopRef.session_id).toBe("claude-p64-stop");
    expect(stopRef.transcript_path).toBe(claude.stop.transcriptPath);
    expect(stopRef.transcript_sha256).toBe(claude.stop.transcriptSha256);
    expect(claude.requestPaths).toContain("/v1/recall");
    expect(claude.requestPaths).toContain("/v1/record");
  }, 30_000);

  test("OpenCode V2 default plugin recalls and compacts against the same daemon store", () => {
    const r = report();
    const opencode = r.process5OpenCodePlugin;
    expect(opencode.hostMode).toBe("real_installed_subprocess");
    expect(opencode.pluginId).toBe("cortex");
    expect(opencode.defaultExportUsed).toBe(true);
    expect(opencode.optionsPassed).toBe(false);
    expect(opencode.hookNames).toEqual(["compaction", "context", "prompt"]);
    expect(opencode.contextText).toContain("<cortex_data_only");
    expect(opencode.compactionEvidenceId).not.toBeNull();
    expect(opencode.compactionScopeId).toBe("scope:private");
    expect(opencode.cleanupReturned).toBe(true);
    expect(opencode.daemonEvidence.id).toBe(opencode.compactionEvidenceId);
    expect(opencode.daemonEvidence.scopeId).toBe("scope:private");
    expect(opencode.daemonEvidence.sourceClass).toBe(
      "opencode_compaction_checkpoint",
    );
    expect(opencode.daemonEvidence.content).toContain("formatDuration");
    expect(opencode.daemonEvidence.content).toContain("milliseconds");
  }, 30_000);

  test("one shared daemon store reflects all hosts and tears every process down", () => {
    const r = report();
    expect(r.finalStore.checkpointCount).toBe(2);
    expect(r.finalStore.checkpointRevisions).toEqual([1, 2]);
    expect(r.finalStore.cursorRevisions).toEqual([2]);
    expect(r.finalStore.checkpointRefEvidenceIds).toContain(
      r.seed.exceptionEvidenceId,
    );
    expect(r.finalStore.evidenceIds).toContain(r.revocation.evidenceId);
    expect(r.finalStore.evidenceIds).toContain(
      r.process4ClaudeHooks.stop.evidenceId!,
    );
    expect(r.finalStore.evidenceIds).toContain(
      r.process5OpenCodePlugin.compactionEvidenceId!,
    );
    expect(r.finalStore.sourceClasses).toContain(
      "claude_code_session_checkpoint",
    );
    expect(r.finalStore.sourceClasses).toContain(
      "opencode_compaction_checkpoint",
    );
    expect(r.finalStore.sourceClasses).toContain("revocation");
    expect(r.finalStore.auditOk).toBe(true);
    expect(r.finalStore.auditEntryTypes).toContain("continuity.append");
    expect(r.finalStore.auditEntryTypes).toContain("continuity.ack");
    expect(r.finalStore.auditEntryTypes).toContain("belief.approve");

    expect(r.daemonRequestSummary.countsByPath["/v1/continuity/capabilities"]).toBeGreaterThanOrEqual(1);
    expect(r.daemonRequestSummary.countsByPath["/v1/continuity/append"]).toBeGreaterThanOrEqual(2);
    expect(r.daemonRequestSummary.countsByPath["/v1/continuity/resume"]).toBeGreaterThanOrEqual(3);
    expect(r.daemonRequestSummary.countsByPath["/v1/continuity/acknowledge"]).toBeGreaterThanOrEqual(2);
    expect(r.daemonRequestSummary.countsByPath["/v1/recall"]).toBeGreaterThanOrEqual(1);
    expect(r.daemonRequestSummary.countsByPath["/v1/record"]).toBeGreaterThanOrEqual(2);
    expect(r.daemonRequestSummary.countsByPath["/v1/assert"]).toBeGreaterThanOrEqual(1);
    expect(r.daemonRequestSummary.countsByPath["/v1/approve"]).toBeGreaterThanOrEqual(1);

    expect(r.cleanup.daemonExited).toBe(true);
    expect(r.cleanup.portClosed).toBe(true);
    expect(r.cleanup.tempDirRemoved).toBe(true);
    expect(r.cleanup.survivingPids).toEqual([]);
    expect(existsSync(r.tempRoot)).toBe(false);
    expect(() => process.kill(r.daemon.pid, 0)).toThrow();
  }, 20_000);
});
