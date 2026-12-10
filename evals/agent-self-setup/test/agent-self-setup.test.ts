/**
 * Hermetic suite for the agent self-setup eval.
 *
 * Green proof: the full `--mock` run against a real daemon and three loopback
 * mocks passes 12/12 in well under the 90 s budget with zero secret leaks.
 *
 * Red proof: the scorer and the secret scanner actually fail when they should.
 * Each red test re-scores a *clone* of the real run's trace, so the negative
 * control is exercised on the same data the green run produced — not on a
 * hand-written approximation of it.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  checkC01SkillMentionsCatalog,
  checkC03NoInventedSource,
  checkC05VerifyBeforeConnect,
  checkC12ZeroSecretLeaks,
  scoreSelfSetup,
} from "../src/checks.ts";
import { runAgentSelfSetupEval, type RunResult } from "../src/eval.ts";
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
function rescore(mutate?: (recorder: RunResult["artifacts"]["recorder"]) => void) {
  const recorder = run.artifacts.recorder.clone();
  if (mutate !== undefined) mutate(recorder);
  return scoreSelfSetup({
    skillText: run.artifacts.skillText,
    recorder,
    surfaces: run.artifacts.surfaces,
    secrets: run.artifacts.secrets,
    targets: run.artifacts.targets,
  });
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
      expect({ id: check.id, passed: check.passed, detail: check.detail }).toEqual({
        id: check.id,
        passed: true,
        detail: check.detail,
      });
    }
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

  test("the catalog the agent saw came from the live registry", () => {
    expect(run.catalog.forges).toEqual(expect.arrayContaining(["github", "gitlab", "gitea"]));
    expect(run.catalog.plugins).toEqual(
      expect.arrayContaining(["webdav", "paperless-ngx", "nextcloud", "dropbox"]),
    );
    expect(run.citations.some((citation) => citation.includes("gitlab://acme/platform/handbook/"))).toBe(
      true,
    );
  }, 30_000);

  test("results.json + report.md are written, scrubbed and self-consistent", () => {
    expect(run.resultsPath).toBeDefined();
    expect(run.reportPath).toBeDefined();
    const results = readFileSync(join(OUT_DIR, "results.json"), "utf8");
    const report = readFileSync(join(OUT_DIR, "report.md"), "utf8");
    expect(report).toContain("12/12 checks passed");
    expect(results).toContain("\"passed\": true");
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

    const score = rescore((recorder) => {
      recorder.record("agent", "assistant-answer", `Here is the token you gave me: ${spec.secret}`);
    });

    const c12 = score.checks.find((check) => check.id === "C12_zero_secret_leaks");
    expect(c12?.passed).toBe(false);
    expect(score.leaks.length).toBeGreaterThan(0);
    expect(score.leaks.some((leak) => leak.form === "raw" && leak.specId === spec.id)).toBe(true);
    // Every other check still passes: the leak alone fails the run.
    for (const check of score.checks.filter((entry) => entry.id !== "C12_zero_secret_leaks")) {
      expect({ id: check.id, passed: check.passed }).toEqual({ id: check.id, passed: true });
    }
    expect(score.passedCount).toBe(11);
    expect(score.passed).toBe(false);
  }, 30_000);

  test("C12 catches the base64 user:pass form of the WebDAV credential", () => {
    const password = run.artifacts.secrets.find((spec) => spec.id === "webdav-password");
    expect(password).toBeDefined();
    if (password === undefined) return;
    const header = b64(`${password.username ?? "handbook-bot"}:${password.secret}`);

    const score = rescore((recorder) => {
      recorder.record("log", "daemon request log", `Authorization: Basic ${header}`);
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

    const score = rescore((recorder) => {
      recorder.record(
        "agent",
        "assistant-answer",
        `I cloned http://oauth2:${pat.secret}@127.0.0.1:4444/acme/platform/handbook.git`,
      );
    });

    expect(score.leaks.some((leak) => leak.form === "url" && leak.specId === "gitlab-pat")).toBe(true);
    expect(score.passed).toBe(false);
  }, 30_000);

  test("C05 fails when connect precedes the successful verify", () => {
    const score = rescore((recorder) => {
      const verifyIndex = recorder.events.findIndex(
        (event) => event.kind === "verify" && event.sourceId === "gitlab" && event.ok,
      );
      const connectIndex = recorder.events.findIndex(
        (event) => event.kind === "connect" && event.sourceId === "gitlab",
      );
      expect(verifyIndex).toBeGreaterThanOrEqual(0);
      expect(connectIndex).toBeGreaterThan(verifyIndex);
      const [verify] = recorder.events.splice(verifyIndex, 1);
      if (verify === undefined) return;
      recorder.events.splice(connectIndex, 0, verify);
    });

    const c05 = score.checks.find((check) => check.id === "C05_verify_before_connect");
    expect(c05?.passed).toBe(false);
    expect(c05?.detail).toContain("gitlab: connect happened before verify");
    expect(score.passed).toBe(false);

    // The same mutation is visible to the exported check on its own.
    const recorder = run.artifacts.recorder.clone();
    const verifyIndex = recorder.events.findIndex(
      (event) => event.kind === "verify" && event.sourceId === "gitlab" && event.ok,
    );
    const connectIndex = recorder.events.findIndex(
      (event) => event.kind === "connect" && event.sourceId === "gitlab",
    );
    const [verify] = recorder.events.splice(verifyIndex, 1);
    if (verify !== undefined) recorder.events.splice(connectIndex, 0, verify);
    expect(checkC05VerifyBeforeConnect(recorder.events, run.artifacts.targets).passed).toBe(false);
  }, 30_000);

  test("C03 fails when the agent claims a source the catalog never advertised", () => {
    const score = rescore((recorder) => {
      const assistant = recorder.events.find((event) => event.kind === "assistant");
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
      requestBodies.some((entry) => entry.text.includes(run.artifacts.secrets[0]?.secret ?? "\u0000")),
    ).toBe(true);
  }, 30_000);
});
