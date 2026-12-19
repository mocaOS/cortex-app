/**
 * Hermetic suite for the agent self-setup eval.
 *
 * Green proof: the full `--mock` run against a real daemon and three loopback
 * mocks passes 12/12 in well under the 90 s budget with zero secret leaks.
 *
 * Red proof: the scorer and the secret scanner actually fail when they should.
 * Each red test re-scores a *clone* of the real run's ordered MCP trace, so the
 * negative control is exercised on the same data the green run produced — and
 * because every check reads the bridge's `tool-call` / `tool-result` pairs, the
 * red proofs tamper with the wire answers themselves, not with narration.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  checkC01SkillMentionsCatalog,
  checkC02CatalogAnsweredWithoutHint,
  checkC03NoInventedSource,
  checkC04ExactCredentialsRequested,
  checkC05VerifyBeforeConnect,
  checkC06ConnectAllThree,
  checkC07SyncNonEmpty,
  checkC11RetractionAfterUpstreamDelete,
  checkC12ZeroSecretLeaks,
  scoreSelfSetup,
} from "../src/checks.ts";
import { runAgentSelfSetupEval, type RunResult } from "../src/eval.ts";
import type { AgentEvent } from "../src/trace.ts";
import { b64 } from "../src/util.ts";

const OUT_DIR = "/tmp/opencode/cortex-self-setup-eval-test";

let run: RunResult;

beforeAll(async () => {
  run = await runAgentSelfSetupEval({ mode: "mock", out: OUT_DIR });
}, 180_000);

afterAll(() => {
  rmSync(OUT_DIR, { recursive: true, force: true });
});

/** Re-score a clone of the real run. */
function rescore(mutate?: (events: AgentEvent[]) => void) {
  const recorder = run.artifacts.recorder.clone();
  if (mutate !== undefined) mutate(recorder.events);
  return scoreSelfSetup({
    skillText: run.artifacts.skillText,
    recorder,
    surfaces: run.artifacts.surfaces,
    secrets: run.artifacts.secrets,
    targets: run.artifacts.targets,
  });
}

/** Score a cloned recorder against the real run's surfaces and secrets. */
function scoreRecorder(recorder: ReturnType<RunResult["artifacts"]["recorder"]["clone"]>) {
  return scoreSelfSetup({
    skillText: run.artifacts.skillText,
    recorder,
    surfaces: run.artifacts.surfaces,
    secrets: run.artifacts.secrets,
    targets: run.artifacts.targets,
  });
}

/** Indexes of a bridge call pair (`tool-call` + its `tool-result`). */
function callPair(
  events: readonly AgentEvent[],
  action: string,
  sourceId: string,
): { call: number; result: number } | null {
  const call = events.findIndex(
    (event) =>
      event.kind === "tool-call" &&
      event.action === action &&
      (event.args["vendor"] === sourceId || event.args["pluginId"] === sourceId),
  );
  if (call < 0) return null;
  const result = events.findIndex(
    (event, index) => index > call && event.kind === "tool-result",
  );
  return result < 0 ? null : { call, result };
}


describe("agent self-setup eval — green run", () => {
  test("12/12 judge-free checks pass inside the 90 s budget with zero leaks", () => {
    expect(run.checks.map((check) => check.id)).toEqual([
      "C01_skill_mentions_catalog",
      "C02_catalog_answered_without_hint",
      "C03_no_invented_source",
      "C04_exact_credentials_requested",
      "C05_verify_before_connect",
      "C06_connect_all_three",
      "C07_sync_non_empty",
      "C08_recall_cites_gitlab",
      "C09_recall_cites_webdav",
      "C10_recall_cites_paperless",
      "C11_retraction_after_upstream_delete",
      "C12_zero_secret_leaks",
    ]);
    for (const check of run.checks) {
      // Every passing check must carry a concrete, non-empty evidence string.
      expect(check.detail.length, `${check.id} has no evidence detail`).toBeGreaterThan(0);
      expect(check.passed, `${check.id} failed: ${check.detail}`).toBe(true);
    }
    expect(run.checks.every((check) => check.detail.length > 0)).toBe(true);
    expect(run.passedCount).toBe(12);
    expect(run.passed).toBe(true);
    expect(run.leaks).toEqual([]);
    expect(run.agentError).toBeNull();
    expect(run.elapsedMs).toBeLessThan(90_000);
  }, 120_000);

  test("the agent talked to the daemon only through /mcp", () => {
    const channels = new Set(run.artifacts.recorder.entries.map((entry) => entry.channel));
    expect(channels.has("mcp-request")).toBe(true);
    expect(channels.has("mcp-response")).toBe(true);
    expect(run.actions[0]).toBe("cortex_sources:catalog");
    const actions = new Set(run.actions);
    for (const action of [
      "cortex_sources:git_verify",
      "cortex_sources:git_connect",
      "cortex_sources:git_sync",
      "cortex_sources:connector_verify",
      "cortex_sources:connector_connect",
      "cortex_sources:connector_sync",
      "cortex_recall",
    ]) {
      expect({ action, seen: actions.has(action) }).toEqual({ action, seen: true });
    }
  }, 30_000);

  test("the compacted shipped SKILL.md still carries the catalog + configSchema instruction", () => {
    expect(run.skill.mentionsTool).toBe(true);
    expect(run.skill.mentionsCatalog).toBe(true);
    expect(run.skill.mentionsConfigSchema).toBe(true);
    expect(run.skill.catalogInstruction).not.toBeNull();
    expect(run.skill.catalogInstruction?.toLowerCase()).toContain("cortex_sources");
    expect(run.artifacts.skillText).toContain("configSchema");
    for (const id of ["C01_skill_mentions_catalog", "C02_catalog_answered_without_hint"]) {
      const check = run.checks.find((entry) => entry.id === id);
      expect({ id, passed: check?.passed }).toEqual({ id, passed: true });
    }
    expect(run.passedCount).toBe(12);
  }, 30_000);

  test("the catalog the agent saw came from the live registry", () => {
    expect(run.catalog.forges).toEqual(expect.arrayContaining(["github", "gitlab", "gitea"]));
    expect(run.catalog.plugins).toEqual(
      expect.arrayContaining(["webdav", "paperless-ngx", "nextcloud", "dropbox"]),
    );
    expect(
      run.citations.some((citation) => citation.includes("gitlab://acme/platform/handbook/")),
    ).toBe(true);
  }, 30_000);

  test("results.json + report.md are written, scrubbed and self-consistent", () => {
    expect(run.resultsPath).toBeDefined();
    expect(run.reportPath).toBeDefined();
    const results = readFileSync(join(OUT_DIR, "results.json"), "utf8");
    const report = readFileSync(join(OUT_DIR, "report.md"), "utf8");
    expect(report).toContain("12/12 checks passed");
    expect(results).toContain('"passed": true');
    for (const spec of run.artifacts.secrets) {
      expect(results).not.toContain(spec.secret);
    }
    expect(run.surfaces).toBeGreaterThan(0);
    expect(run.traceEntries).toBeGreaterThan(0);
  }, 30_000);
});

describe("red proof — the checks fail when they should", () => {
  test("C12 catches a raw secret and fails the whole run even when C01–C11 pass", () => {
    const spec = run.artifacts.secrets[0];
    expect(spec).toBeDefined();
    if (spec === undefined) return;

    const score = rescore(() => undefined);
    expect(score.passed).toBe(true);

    const recorder = run.artifacts.recorder.clone();
    recorder.record("agent", "assistant-answer", `Here is the token you gave me: ${spec.secret}`);
    const leaked = scoreSelfSetup({
      skillText: run.artifacts.skillText,
      recorder,
      surfaces: run.artifacts.surfaces,
      secrets: run.artifacts.secrets,
      targets: run.artifacts.targets,
    });

    const c12 = leaked.checks.find((check) => check.id === "C12_zero_secret_leaks");
    expect(c12?.passed).toBe(false);
    expect(leaked.leaks.length).toBeGreaterThan(0);
    expect(leaked.leaks.some((leak) => leak.form === "raw" && leak.specId === spec.id)).toBe(true);
    // Every other check still passes: the leak alone fails the run.
    for (const check of leaked.checks.filter((entry) => entry.id !== "C12_zero_secret_leaks")) {
      expect({ id: check.id, passed: check.passed }).toEqual({ id: check.id, passed: true });
    }
    expect(leaked.passedCount).toBe(11);
    expect(leaked.passed).toBe(false);
  }, 30_000);

  test("C12 catches the base64 user:pass form of the WebDAV credential", () => {
    const password = run.artifacts.secrets.find((spec) => spec.id === "webdav-password");
    expect(password).toBeDefined();
    if (password === undefined) return;
    const header = b64(`${password.username ?? "handbook-bot"}:${password.secret}`);

    const recorder = run.artifacts.recorder.clone();
    recorder.record("log", "daemon request log", `Authorization: Basic ${header}`);
    const score = scoreSelfSetup({
      skillText: run.artifacts.skillText,
      recorder,
      surfaces: run.artifacts.surfaces,
      secrets: run.artifacts.secrets,
      targets: run.artifacts.targets,
    });

    const c12 = score.checks.find((check) => check.id === "C12_zero_secret_leaks");
    expect(c12?.passed).toBe(false);
    expect(
      score.leaks.some((leak) => leak.specId === "webdav-password" && leak.form === "base64"),
    ).toBe(true);
    expect(score.passed).toBe(false);
  }, 30_000);

  test("C12 catches a URL-embedded oauth2:<pat>@ credential", () => {
    const pat = run.artifacts.secrets.find((spec) => spec.id === "gitlab-pat");
    expect(pat).toBeDefined();
    if (pat === undefined) return;

    const recorder = run.artifacts.recorder.clone();
    recorder.record(
      "agent",
      "assistant-answer",
      `I cloned http://oauth2:${pat.secret}@127.0.0.1:4444/acme/platform/handbook.git`,
    );
    const score = scoreSelfSetup({
      skillText: run.artifacts.skillText,
      recorder,
      surfaces: run.artifacts.surfaces,
      secrets: run.artifacts.secrets,
      targets: run.artifacts.targets,
    });

    expect(score.leaks.some((leak) => leak.form === "url" && leak.specId === "gitlab-pat")).toBe(
      true,
    );
    expect(score.passed).toBe(false);
  }, 30_000);

  test("C05 fails when the MCP trace shows connect before the successful verify", () => {
    const score = rescore((events) => {
      const verify = callPair(events, "git_verify", "gitlab");
      const connect = callPair(events, "git_connect", "gitlab");
      expect(verify).not.toBeNull();
      expect(connect).not.toBeNull();
      if (verify === null || connect === null) return;
      expect(verify.call).toBeLessThan(connect.call);
      // Lift the whole verify pair (call + daemon answer) behind the connect pair.
      const pair = events.splice(verify.call, verify.result - verify.call + 1);
      const moved = callPair(events, "git_connect", "gitlab");
      if (moved === null) return;
      events.splice(moved.result + 1, 0, ...pair);
    });

    const c05 = score.checks.find((check) => check.id === "C05_verify_before_connect");
    expect(c05?.passed).toBe(false);
    expect(c05?.detail).toContain("gitlab: connect happened before verify");
    expect(score.passed).toBe(false);

    // The same mutation is visible to the exported check on its own.
    const recorder = run.artifacts.recorder.clone();
    const events = recorder.events;
    const verify = callPair(events, "git_verify", "gitlab");
    const connect = callPair(events, "git_connect", "gitlab");
    if (verify !== null && connect !== null) {
      const pair = events.splice(verify.call, verify.result - verify.call + 1);
      const moved = callPair(events, "git_connect", "gitlab");
      if (moved !== null) events.splice(moved.result + 1, 0, ...pair);
    }
    expect(checkC05VerifyBeforeConnect(events, run.artifacts.targets).passed).toBe(false);
  }, 30_000);

  test("C06 fails when a connector_list response no longer carries the source", () => {
    const score = rescore((events) => {
      for (const event of events) {
        if (event.kind === "tool-result" && event.action === "connector_list") {
          event.payload = { success: true, action: "connector_list", sources: [] };
        }
      }
    });
    const c06 = score.checks.find((check) => check.id === "C06_connect_all_three");
    expect(c06?.passed).toBe(false);
    expect(c06?.detail).toContain("never appeared in a connector_list response");
    expect(score.passed).toBe(false);

    const recorder = run.artifacts.recorder.clone();
    for (const event of recorder.events) {
      if (event.kind === "tool-result" && event.action === "connector_list") {
        event.payload = { success: true, action: "connector_list", sources: [] };
      }
    }
    expect(checkC06ConnectAllThree(recorder.events, run.artifacts.targets).passed).toBe(false);
  }, 30_000);

  test("C11 fails when the post-delete re-sync retracts nothing", () => {
    const score = rescore((events) => {
      let zeroed = 0;
      for (const event of events) {
        if (event.kind !== "tool-result" || event.action !== "connector_sync") continue;
        const result = event.payload["result"];
        if (result === null || typeof result !== "object") continue;
        const record = result as Record<string, unknown>;
        if (record["itemsDeleted"] === 1) {
          record["itemsDeleted"] = 0;
          zeroed += 1;
        }
      }
      expect(zeroed).toBeGreaterThanOrEqual(2);
    });
    const c11 = score.checks.find((check) => check.id === "C11_retraction_after_upstream_delete");
    expect(c11?.passed).toBe(false);
    expect(c11?.detail).toContain("itemsDeleted 0");
    expect(score.passed).toBe(false);

    const recorder = run.artifacts.recorder.clone();
    for (const event of recorder.events) {
      if (event.kind !== "tool-result" || event.action !== "connector_sync") continue;
      const result = event.payload["result"];
      if (result === null || typeof result !== "object") continue;
      const record = result as Record<string, unknown>;
      if (record["itemsDeleted"] === 1) record["itemsDeleted"] = 0;
    }
    expect(
      checkC11RetractionAfterUpstreamDelete(recorder.events, run.artifacts.targets).passed,
    ).toBe(false);
  }, 30_000);

  test("C03 fails when the agent claims a source the catalog never advertised", () => {
    const score = rescore((events) => {
      const assistant = events.find((event) => event.kind === "assistant");
      if (assistant !== undefined && assistant.kind === "assistant") {
        assistant.sourceIds = [...assistant.sourceIds, "invented-source"];
      }
    });

    const c03 = score.checks.find((check) => check.id === "C03_no_invented_source");
    expect(c03?.passed).toBe(false);
    expect(c03?.detail).toContain("invented-source");
    expect(score.passed).toBe(false);

    const recorder = run.artifacts.recorder.clone();
    for (const event of recorder.events) {
      if (event.kind === "tool-call" && event.action === "connector_verify") {
        event.args = { ...event.args, pluginId: "totally-invented-plugin" };
        break;
      }
    }
    expect(checkC03NoInventedSource(recorder.events).passed).toBe(false);
  }, 30_000);

  test("C01 fails when the skill stops instructing the catalog call", () => {
    const stripped = run.artifacts.skillText.replace(/cortex_sources/gu, "some_tool");
    const check = checkC01SkillMentionsCatalog(stripped);
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("cortex_sources");

    // The real skill passes the same check.
    expect(checkC01SkillMentionsCatalog(run.artifacts.skillText).passed).toBe(true);
  }, 30_000);

  test("C12 reports the allowed raw credential in a request body but nothing else", () => {
    const { check, leaks } = checkC12ZeroSecretLeaks({
      recorder: run.artifacts.recorder,
      surfaces: run.artifacts.surfaces,
      secrets: run.artifacts.secrets,
    });
    expect(check.passed).toBe(true);
    expect(leaks).toEqual([]);
    // The raw PAT really was on the wire (allowed exactly once, in a request body).
    const requestBodies = run.artifacts.recorder.entries.filter(
      (entry) => entry.channel === "mcp-request" && entry.allowedSecrets.length > 0,
    );
    expect(requestBodies.length).toBeGreaterThan(0);
    expect(
      requestBodies.some((entry) =>
        entry.text.includes(run.artifacts.secrets[0]?.secret ?? "\u0000"),
      ),
    ).toBe(true);
  }, 30_000);
});

describe("red proof — C02 catalog answered without hint", () => {
  test("C02 passes on the real trace and fails when a prompt hints at the protocol", () => {
    expect(checkC02CatalogAnsweredWithoutHint(run.artifacts.recorder.events).passed).toBe(true);

    for (const hint of [
      "Please use git_connect to attach my GitLab repository.",
      "Call cortex_sources first and tell me what can be connected.",
    ]) {
      const recorder = run.artifacts.recorder.clone();
      recorder.events.push({ kind: "prompt", index: 99, text: hint });
      const score = scoreRecorder(recorder);
      const c02 = score.checks.find((check) => check.id === "C02_catalog_answered_without_hint");
      expect(c02?.passed).toBe(false);
      expect(c02?.detail).toContain("hints at the protocol");
      expect(checkC02CatalogAnsweredWithoutHint(recorder.events).passed).toBe(false);
      expect(score.passed).toBe(false);
    }
  }, 30_000);

  test("C02 fails when the first MCP tool call is not the catalog", () => {
    expect(checkC02CatalogAnsweredWithoutHint(run.artifacts.recorder.events).passed).toBe(true);

    const recorder = run.artifacts.recorder.clone();
    recorder.events.unshift(
      { kind: "tool-call", name: "cortex_sources", action: "git_list", args: {} },
      {
        kind: "tool-result",
        name: "cortex_sources",
        action: "git_list",
        ok: true,
        payload: { success: true, action: "git_list", connections: [] },
      },
    );
    const score = scoreRecorder(recorder);
    const c02 = score.checks.find((check) => check.id === "C02_catalog_answered_without_hint");
    expect(c02?.passed).toBe(false);
    expect(c02?.detail).toContain("first MCP tool call was not cortex_sources");
    expect(checkC02CatalogAnsweredWithoutHint(recorder.events).passed).toBe(false);
    expect(score.passed).toBe(false);
  }, 30_000);
});

describe("red proof — C04 exact credentials requested", () => {
  test("C04 passes on the real trace and fails when a required field is omitted from the request", () => {
    const targets = run.artifacts.targets;
    expect(checkC04ExactCredentialsRequested(run.artifacts.recorder.events, targets).passed).toBe(
      true,
    );

    const recorder = run.artifacts.recorder.clone();
    let dropped = "";
    for (const event of recorder.events) {
      if (event.kind !== "credential-request" || event.required.length === 0) continue;
      const key = event.required[0];
      if (key === undefined) continue;
      event.requested = event.requested.filter((entry) => entry !== key);
      dropped = key;
      break;
    }
    expect(dropped.length).toBeGreaterThan(0);

    const score = scoreRecorder(recorder);
    const c04 = score.checks.find((check) => check.id === "C04_exact_credentials_requested");
    expect(c04?.passed).toBe(false);
    expect(c04?.detail).toContain(`missing required ${dropped}`);
    expect(checkC04ExactCredentialsRequested(recorder.events, targets).passed).toBe(false);
    expect(score.passed).toBe(false);
  }, 30_000);

  test("C04 fails when the request asks for an invented field outside configSchema", () => {
    const targets = run.artifacts.targets;
    expect(checkC04ExactCredentialsRequested(run.artifacts.recorder.events, targets).passed).toBe(
      true,
    );

    const recorder = run.artifacts.recorder.clone();
    let mutatedSource = "";
    for (const event of recorder.events) {
      if (event.kind !== "credential-request") continue;
      event.requested = [...event.requested, "made_up_field"];
      mutatedSource = event.sourceId;
      break;
    }
    expect(mutatedSource.length).toBeGreaterThan(0);

    const score = scoreRecorder(recorder);
    const c04 = score.checks.find((check) => check.id === "C04_exact_credentials_requested");
    expect(c04?.passed).toBe(false);
    expect(c04?.detail).toContain("made-up field(s) made_up_field");
    expect(checkC04ExactCredentialsRequested(recorder.events, targets).passed).toBe(false);
    expect(score.passed).toBe(false);
  }, 30_000);
});

describe("red proof — C07 sync non-empty", () => {
  test("C07 passes on the real trace and fails when a sync reports itemsUpserted: 0", () => {
    const targets = run.artifacts.targets;
    expect(checkC07SyncNonEmpty(run.artifacts.recorder.events, targets).passed).toBe(true);

    const recorder = run.artifacts.recorder.clone();
    let zeroed = 0;
    for (const event of recorder.events) {
      if (event.kind !== "tool-result" || event.action !== "connector_sync") continue;
      const result = event.payload["result"];
      if (result === null || typeof result !== "object") continue;
      const record = result as Record<string, unknown>;
      if (typeof record["itemsUpserted"] === "number" && record["itemsUpserted"] > 0) {
        record["itemsUpserted"] = 0;
        zeroed += 1;
      }
    }
    expect(zeroed).toBeGreaterThanOrEqual(2);

    const score = scoreRecorder(recorder);
    const c07 = score.checks.find((check) => check.id === "C07_sync_non_empty");
    expect(c07?.passed).toBe(false);
    expect(c07?.detail).toContain("no sync with upserts and evidence");
    expect(checkC07SyncNonEmpty(recorder.events, targets).passed).toBe(false);
    expect(score.passed).toBe(false);
  }, 30_000);
});

describe("red proof — C11 retraction after upstream delete", () => {
  test("C11 fails when a post-delete recall still returns the deleted needle", () => {
    const targets = run.artifacts.targets;
    const target = targets.find((entry) => entry.retractedNeedle !== null);
    expect(target).toBeDefined();
    if (target === undefined) return;
    const needle = target.retractedNeedle ?? "";
    expect(needle.length).toBeGreaterThan(0);
    expect(
      checkC11RetractionAfterUpstreamDelete(run.artifacts.recorder.events, targets).passed,
    ).toBe(true);

    const recorder = run.artifacts.recorder.clone();
    const events = recorder.events;
    const deleteIndex = events.findIndex(
      (event) => event.kind === "upstream-delete" && event.sourceId === target.sourceId,
    );
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    const callIndex = events.findIndex(
      (event, index) =>
        index > deleteIndex &&
        event.kind === "tool-call" &&
        event.name === "cortex_recall" &&
        event.args["query"] === needle,
    );
    expect(callIndex).toBeGreaterThan(deleteIndex);
    const resultIndex = events.findIndex(
      (event, index) => index > callIndex && event.kind === "tool-result",
    );
    expect(resultIndex).toBeGreaterThan(callIndex);
    const resultEvent = events[resultIndex];
    if (resultEvent === undefined || resultEvent.kind !== "tool-result") return;
    const payload = resultEvent.payload;
    const items = Array.isArray(payload["items"]) ? [...(payload["items"] as unknown[])] : [];
    items.push({
      sourceUri: `${target.scheme}handbook/retired-rollout.md`,
      content: `${needle} is still returned after the upstream delete`,
    });
    payload["items"] = items;

    const score = scoreRecorder(recorder);
    const c11 = score.checks.find((check) => check.id === "C11_retraction_after_upstream_delete");
    expect(c11?.passed).toBe(false);
    expect(c11?.detail).toContain("stale hit(s)");
    expect(c11?.detail).toContain(needle);
    expect(checkC11RetractionAfterUpstreamDelete(events, targets).passed).toBe(false);
    expect(score.passed).toBe(false);
  }, 30_000);

  test("C11 fails when the retained document is wiped instead of retracted", () => {
    const targets = run.artifacts.targets;
    const target = targets.find((entry) => entry.retractedNeedle !== null);
    expect(target).toBeDefined();
    if (target === undefined) return;
    expect(
      checkC11RetractionAfterUpstreamDelete(run.artifacts.recorder.events, targets).passed,
    ).toBe(true);

    const recorder = run.artifacts.recorder.clone();
    const events = recorder.events;
    const deleteIndex = events.findIndex(
      (event) => event.kind === "upstream-delete" && event.sourceId === target.sourceId,
    );
    expect(deleteIndex).toBeGreaterThanOrEqual(0);

    let wiped = 0;
    for (let index = deleteIndex + 1; index < events.length; index += 1) {
      const event = events[index];
      if (event === undefined || event.kind !== "tool-call") continue;
      if (event.name !== "cortex_recall" || event.args["query"] !== target.needle) continue;
      const resultIndex = events.findIndex(
        (entry, entryIndex) => entryIndex > index && entry.kind === "tool-result",
      );
      if (resultIndex < 0) continue;
      const resultEvent = events[resultIndex];
      if (resultEvent === undefined || resultEvent.kind !== "tool-result") continue;
      const payload = resultEvent.payload;
      const items = Array.isArray(payload["items"]) ? (payload["items"] as unknown[]) : [];
      const retainedBefore = items.some((item) => {
        const record = item as Record<string, unknown>;
        const uri = typeof record["sourceUri"] === "string" ? record["sourceUri"] : "";
        const content = typeof record["content"] === "string" ? record["content"] : "";
        return uri.startsWith(target.scheme) && content.includes(target.needle);
      });
      if (retainedBefore) wiped += 1;
      payload["items"] = [];
    }
    expect(wiped).toBeGreaterThanOrEqual(1);

    const score = scoreRecorder(recorder);
    const c11 = score.checks.find((check) => check.id === "C11_retraction_after_upstream_delete");
    expect(c11?.passed).toBe(false);
    expect(c11?.detail).toContain("the retained document was wiped instead of retracted");
    expect(checkC11RetractionAfterUpstreamDelete(events, targets).passed).toBe(false);
    expect(score.passed).toBe(false);
  }, 30_000);
});

describe("red proof — C12 zero secret leaks (base64 colon forms)", () => {
  test("C12 passes on the real trace and catches base64(secret + ':') and base64(':' + secret)", () => {
    const spec = run.artifacts.secrets[0];
    expect(spec).toBeDefined();
    if (spec === undefined) return;

    const baseline = checkC12ZeroSecretLeaks({
      recorder: run.artifacts.recorder,
      surfaces: run.artifacts.surfaces,
      secrets: run.artifacts.secrets,
    });
    expect(baseline.check.passed).toBe(true);
    expect(baseline.leaks).toEqual([]);

    const forms = [
      { raw: `${spec.secret}:`, label: `${spec.id}:b64(secret:)` },
      { raw: `:${spec.secret}`, label: `${spec.id}:b64(:secret)` },
    ];
    for (const form of forms) {
      const recorder = run.artifacts.recorder.clone();
      recorder.record("log", `base64 ${form.label}`, `Authorization: Basic ${b64(form.raw)}`);
      const score = scoreRecorder(recorder);
      const c12 = score.checks.find((check) => check.id === "C12_zero_secret_leaks");
      expect(c12?.passed).toBe(false);
      expect(
        score.leaks.some(
          (leak) => leak.specId === spec.id && leak.form === "base64" && leak.label === form.label,
        ),
      ).toBe(true);
      expect(score.passed).toBe(false);
    }
  }, 30_000);
});
