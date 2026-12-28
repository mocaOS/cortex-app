/**
 * Spec 28 p101-21 positive consumer — Browse: preview, apply and reopen the
 * exact maintained-question revision.
 *
 * The same independent fixture runs through the typed SDK question surface:
 * 1. the embedded local client over a durable SQLite file, reopened with a
 *    fresh client after close; and
 * 2. the HTTP client against a real `cortex serve` daemon, restarted on the
 *    same data directory before the final readback.
 *
 * Preview only reports the dirty section; apply advances the revision and
 * publishes exactly that section's current supporting text and ids; a fresh
 * read after reopen returns the exact same view and revision, and a preview
 * then reports no changed sections. Product code is not imported from the CLI
 * package; the daemon is an actual subprocess.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexHttpClient,
  createLocalCortex,
  type CortexClientInterface,
  type LocalCortexClient,
  type QuestionDefinition,
  type QuestionPreview,
  type QuestionView,
} from "../src/index.ts";

const NOW = Date.UTC(2026, 11, 28, 12);
const SCOPE = "scope:live101-browse-positive";
const SLUG = "release-freeze";
const WINDOW_CLAIM_KEY = "release-freeze#window";
const APPROVER_CLAIM_KEY = "release-freeze#approver";
const WINDOW_TEXT = "The Orchard release freeze starts at 18:00 UTC on 30 December 2026.";
const APPROVER_TEXT = "Priya Nair approved the Orchard release freeze.";

const DEFINITION: QuestionDefinition = {
  scopeId: SCOPE,
  slug: SLUG,
  title: "Release freeze",
  question: "When does the Orchard release freeze start and who approved it?",
  sections: [
    { sectionKey: "window", heading: "Freeze window", claimKeys: [WINDOW_CLAIM_KEY] },
    { sectionKey: "approver", heading: "Approver", claimKeys: [APPROVER_CLAIM_KEY] },
  ],
};

const CLI_BIN = fileURLToPath(new URL("../../cli/src/bin.ts", import.meta.url));

const dirs: string[] = [];
const locals: LocalCortexClient[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    try {
      await daemon.stop();
    } catch {
      /* cleanup must not hide the assertion */
    }
  }
  for (const local of locals.splice(0)) {
    try {
      local.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort after the process is gone */
    }
  }
});

interface QuestionClient {
  defineQuestion(def: QuestionDefinition): Promise<{ revision: string }>;
  readQuestion(scopeId: string, slug: string): Promise<QuestionView>;
  previewQuestion(scopeId: string, slug: string): Promise<QuestionPreview>;
  refreshQuestion(
    scopeId: string,
    slug: string,
    expectedRevision: string,
  ): Promise<QuestionView>;
}

function requireQuestionClient(client: CortexClientInterface): QuestionClient {
  const candidate = client as unknown as Record<string, unknown>;
  for (const name of [
    "defineQuestion",
    "readQuestion",
    "previewQuestion",
    "refreshQuestion",
  ] as const) {
    if (typeof candidate[name] !== "function") {
      throw new Error(
        `typed SDK question extension is missing ${name}() on the ${client.mode} client`,
      );
    }
  }
  return client as unknown as QuestionClient;
}

async function expectPromise<T>(pending: Promise<T>, label: string): Promise<T> {
  if (typeof (pending as { then?: unknown } | undefined)?.then !== "function") {
    throw new Error(`${label}: typed SDK method did not return a Promise`);
  }
  return await pending;
}

function expectExactKeys(value: unknown, keys: readonly string[], label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label}: expected an object`);
  }
  const actual = Object.keys(value as Record<string, unknown>).sort();
  const wanted = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(
      `${label}: keys [${actual.join(", ")}] do not match engine shape [${wanted.join(", ")}]`,
    );
  }
}

function expectViewShape(view: QuestionView, label: string): void {
  expectExactKeys(view, ["scopeId", "slug", "revision", "sections"], label);
  expect(view.scopeId).toBe(SCOPE);
  expect(view.slug).toBe(SLUG);
  expect(typeof view.revision).toBe("string");
  expect(view.revision.length).toBeGreaterThan(0);
  expect(Array.isArray(view.sections)).toBe(true);
  expect(view.sections.map((section) => section.sectionKey)).toEqual([
    "window",
    "approver",
  ]);
  for (const section of view.sections) {
    expectExactKeys(
      section,
      ["sectionKey", "status", "text", "supportIds"],
      `${label} ${section.sectionKey}`,
    );
    expect(["active", "withheld_pending_repair", "contested", "unknown"]).toContain(
      section.status,
    );
    expect(section.text === null || typeof section.text === "string").toBe(true);
    expect(Array.isArray(section.supportIds)).toBe(true);
    expect(section.supportIds.every((id) => typeof id === "string")).toBe(true);
  }
}

function expectPreviewShape(preview: QuestionPreview, label: string): void {
  expectExactKeys(preview, ["revision", "changed"], label);
  expect(typeof preview.revision).toBe("string");
  expect(preview.revision.length).toBeGreaterThan(0);
  expect(Array.isArray(preview.changed)).toBe(true);
  expect(preview.changed.every((key) => typeof key === "string")).toBe(true);
}

async function seedWindow(client: CortexClientInterface): Promise<string> {
  const evidence = await client.record({
    scopeId: SCOPE,
    content: WINDOW_TEXT,
    sourceClass: "policy",
    sourceUri: "https://live101.example/release-policy",
  });
  expect(evidence.content).toBe(WINDOW_TEXT);
  const belief = await client.assert({
    scopeId: SCOPE,
    kind: "fact",
    claimKey: WINDOW_CLAIM_KEY,
    content: WINDOW_TEXT,
    derivedFrom: [evidence.id],
    quotes: [WINDOW_TEXT],
  });
  expect(belief.claimKey).toBe(WINDOW_CLAIM_KEY);
  expect(belief.standing).toBe("accepted");
  expect(belief.content).toBe(WINDOW_TEXT);
  return belief.id;
}

async function seedApprover(client: CortexClientInterface): Promise<string> {
  const evidence = await client.record({
    scopeId: SCOPE,
    content: APPROVER_TEXT,
    sourceClass: "policy",
    sourceUri: "https://live101.example/approval-note",
  });
  expect(evidence.content).toBe(APPROVER_TEXT);
  const belief = await client.assert({
    scopeId: SCOPE,
    kind: "fact",
    claimKey: APPROVER_CLAIM_KEY,
    content: APPROVER_TEXT,
    derivedFrom: [evidence.id],
    quotes: [APPROVER_TEXT],
  });
  expect(belief.claimKey).toBe(APPROVER_CLAIM_KEY);
  expect(belief.standing).toBe("accepted");
  expect(belief.content).toBe(APPROVER_TEXT);
  return belief.id;
}

/**
 * Independent positive oracle shared by embedded and daemon transports.
 * Expected outcomes are derived from the fixture text, claim keys and the
 * engine's documented QuestionView/QuestionPreview/define shapes.
 */
async function runBrowsePositive(
  client: CortexClientInterface,
  reopen: () => Promise<CortexClientInterface>,
): Promise<void> {
  const questions = requireQuestionClient(client);

  const defined = await expectPromise(
    questions.defineQuestion(DEFINITION),
    "defineQuestion",
  );
  expectExactKeys(defined, ["revision"], "defineQuestion result");
  expect(typeof defined.revision).toBe("string");
  expect(defined.revision.length).toBeGreaterThan(0);

  const initialRead = await expectPromise(
    questions.readQuestion(SCOPE, SLUG),
    "initial readQuestion",
  );
  expectViewShape(initialRead, "initial read");
  expect(initialRead.revision).toBe(defined.revision);
  expect(initialRead.sections).toEqual([
    { sectionKey: "window", status: "unknown", text: null, supportIds: [] },
    { sectionKey: "approver", status: "unknown", text: null, supportIds: [] },
  ]);

  const initialPreview = await expectPromise(
    questions.previewQuestion(SCOPE, SLUG),
    "initial previewQuestion",
  );
  expectPreviewShape(initialPreview, "initial preview");
  expect(initialPreview).toEqual({ revision: defined.revision, changed: [] });

  const windowBeliefId = await seedWindow(client);
  const windowPreview = await expectPromise(
    questions.previewQuestion(SCOPE, SLUG),
    "window previewQuestion",
  );
  expectPreviewShape(windowPreview, "window preview");
  expect(windowPreview.changed).toEqual(["window"]);
  expect(windowPreview.revision).not.toBe(defined.revision);

  const afterWindow = await expectPromise(
    questions.refreshQuestion(SCOPE, SLUG, windowPreview.revision),
    "refreshQuestion window",
  );
  expectViewShape(afterWindow, "after window apply");
  expect(afterWindow.revision).not.toBe(windowPreview.revision);
  expect(afterWindow.revision).not.toBe(defined.revision);
  expect(afterWindow.sections).toEqual([
    {
      sectionKey: "window",
      status: "active",
      text: WINDOW_TEXT,
      supportIds: [windowBeliefId],
    },
    { sectionKey: "approver", status: "unknown", text: null, supportIds: [] },
  ]);

  const afterWindowRead = await expectPromise(
    questions.readQuestion(SCOPE, SLUG),
    "readQuestion after window apply",
  );
  expect(afterWindowRead).toEqual(afterWindow);
  const afterWindowPreview = await expectPromise(
    questions.previewQuestion(SCOPE, SLUG),
    "previewQuestion after window apply",
  );
  expectPreviewShape(afterWindowPreview, "preview after window apply");
  expect(afterWindowPreview).toEqual({ revision: afterWindow.revision, changed: [] });

  const approverBeliefId = await seedApprover(client);
  const approverPreview = await expectPromise(
    questions.previewQuestion(SCOPE, SLUG),
    "approver previewQuestion",
  );
  expectPreviewShape(approverPreview, "approver preview");
  expect(approverPreview.changed).toEqual(["approver"]);
  expect(approverPreview.revision).not.toBe(afterWindow.revision);

  const applied = await expectPromise(
    questions.refreshQuestion(SCOPE, SLUG, approverPreview.revision),
    "refreshQuestion approver",
  );
  expectViewShape(applied, "after approver apply");
  expect(applied.revision).not.toBe(approverPreview.revision);
  expect(applied.revision).not.toBe(afterWindow.revision);
  expect(applied.sections).toEqual([
    {
      sectionKey: "window",
      status: "active",
      text: WINDOW_TEXT,
      supportIds: [windowBeliefId],
    },
    {
      sectionKey: "approver",
      status: "active",
      text: APPROVER_TEXT,
      supportIds: [approverBeliefId],
    },
  ]);

  const finalRead = await expectPromise(
    questions.readQuestion(SCOPE, SLUG),
    "readQuestion after approver apply",
  );
  expect(finalRead).toEqual(applied);
  const finalPreview = await expectPromise(
    questions.previewQuestion(SCOPE, SLUG),
    "previewQuestion after approver apply",
  );
  expectPreviewShape(finalPreview, "final preview");
  expect(finalPreview).toEqual({ revision: applied.revision, changed: [] });

  // Reopen a fresh client/store (or restarted daemon) and require the exact
  // applied revision and section bytes, not merely an equal-looking version.
  const reopenedClient = await reopen();
  const reopened = requireQuestionClient(reopenedClient);
  const reopenedRead = await expectPromise(
    reopened.readQuestion(SCOPE, SLUG),
    "reopened readQuestion",
  );
  expectViewShape(reopenedRead, "reopened read");
  expect(reopenedRead).toEqual(applied);
  const repeatedRead = await expectPromise(
    reopened.readQuestion(SCOPE, SLUG),
    "repeated reopened readQuestion",
  );
  expect(repeatedRead).toEqual(applied);
  const reopenedPreview = await expectPromise(
    reopened.previewQuestion(SCOPE, SLUG),
    "reopened previewQuestion",
  );
  expectPreviewShape(reopenedPreview, "reopened preview");
  expect(reopenedPreview).toEqual({ revision: applied.revision, changed: [] });
  const readAfterPreview = await expectPromise(
    reopened.readQuestion(SCOPE, SLUG),
    "readQuestion after reopened preview",
  );
  expect(readAfterPreview).toEqual(applied);
}

// ---------------------------------------------------------------------------
// Actual daemon subprocess (spawned CLI, no CLI production imports)
// ---------------------------------------------------------------------------

interface RunningDaemon {
  url: string;
  stop(): Promise<void>;
}

function daemonEnv(home: string): NodeJS.ProcessEnv {
  mkdirSync(home, { recursive: true });
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
  };
}

function startDaemon(dataDir: string): Promise<RunningDaemon> {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      CLI_BIN,
      "serve",
      "--dir",
      dataDir,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--quiet",
      "--json",
    ],
    {
      cwd: process.cwd(),
      env: daemonEnv(join(dataDir, "home")),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolveStop) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        resolveStop();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        setTimeout(finish, 100);
      }, 5_000);
      child.once("exit", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  };

  return new Promise<RunningDaemon>((resolveDaemon, rejectDaemon) => {
    let settled = false;
    let buffer = "";
    let stderr = "";
    const startupTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      rejectDaemon(
        new Error(`daemon startup timed out; stderr=${stderr.trim().slice(0, 500)}`),
      );
    }, 20_000);

    const rejectOnce = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      rejectDaemon(error);
    };

    const considerLine = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const parsed = JSON.parse(trimmed) as { command?: unknown; url?: unknown };
        if (parsed.command === "serve" && typeof parsed.url === "string") {
          settled = true;
          clearTimeout(startupTimer);
          const handle: RunningDaemon = { url: parsed.url, stop };
          daemons.push(handle);
          resolveDaemon(handle);
        }
      } catch {
        /* non-JSON line */
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        considerLine(line);
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      rejectOnce(new Error(`daemon spawn failed: ${error.message}`));
    });
    child.once("exit", (code, signal) => {
      rejectOnce(
        new Error(
          `daemon exited before ready code=${code ?? "null"} signal=${signal ?? "null"} ` +
            `stderr=${stderr.trim().slice(0, 500)}`,
        ),
      );
    });
  });
}

describe("live101 question browse positive — preview, apply and reopen exact revision", () => {
  test("embedded local client preserves the applied revision across close and reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-browse-local-"));
    dirs.push(dir);
    const openLocal = (): LocalCortexClient => {
      const client = createLocalCortex({
        dbPath: join(dir, "cortex.db"),
        identityPath: join(dir, "identity.json"),
        principalId: "human:live101-browse-positive",
        principalKind: "human",
        now: () => NOW,
      });
      locals.push(client);
      return client;
    };

    const client = openLocal();
    const scope = await client.createScope({
      id: SCOPE,
      name: "live101 browse positive",
      kind: "private",
    });
    expect(scope.id).toBe(SCOPE);

    await runBrowsePositive(client, async () => {
      client.close();
      return openLocal();
    });
  });

  test("HTTP client preserves the applied revision across daemon restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-browse-daemon-"));
    dirs.push(dir);
    let daemon = await startDaemon(dir);
    const openHttp = (): CortexHttpClient =>
      new CortexHttpClient({
        baseUrl: daemon.url,
        maxRetries: 0,
        timeoutMs: 15_000,
      });

    const client = openHttp();
    const scope = await client.createScope({
      id: SCOPE,
      name: "live101 browse positive",
      kind: "private",
    });
    expect(scope.id).toBe(SCOPE);

    await runBrowsePositive(client, async () => {
      await daemon.stop();
      daemon = await startDaemon(dir);
      return openHttp();
    });
  }, 45_000);
});
