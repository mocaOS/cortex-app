/**
 * Wave 64 — `cortex doctor --disposable --json` and cross-platform service
 * backend test suite.
 *
 * All doctor tests use disposable temp homes/stores and an explicit minimal
 * environment so ambient `CORTEX_*` variables can never leak into assertions.
 * The disposable probe runs a real `CortexEngine` roundtrip on a temporary
 * SQLite store: record -> recall -> supersede/replace (freshness) -> forget
 * (zero-leak + tombstone) -> cleanup.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  DOCTOR_PROBE_PREFIX,
  DOCTOR_REPORT_SCHEMA,
  buildLaunchdPlistDryRun,
  buildServiceDryRunTemplate,
  buildSystemdUnitDryRun,
  buildWindowsTaskXmlDryRun,
  renderLaunchdPlistTemplate,
  renderServiceDryRunTemplate,
  renderServiceDryRunTemplateForPlatform,
  renderSystemdUserUnitTemplate,
  renderWindowsTaskTemplate,
  resolveRuntimeVersions,
  resolveServiceBackend,
  runCortexDoctor,
  storeFingerprint,
  type DoctorReport,
} from "../src/p64-doctor.ts";
import { installHarness } from "../src/installer.ts";
import { runCli } from "../src/index.ts";

const dirs: string[] = [];

function tempDir(prefix = "cortex-p64-doctor-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

function writeFileWithDirs(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeJson(path: string, value: unknown): void {
  writeFileWithDirs(path, `${JSON.stringify(value, null, 2)}\n`);
}

function seedStore(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const engine = new CortexEngine({ dbPath });
  try {
    const signer = generateKeypair("human:p64-doctor-seed", "human");
    engine.registerPrincipal(signer);
    if (!engine.getScope("scope:private")) {
      engine.createScope(
        { id: "scope:private", name: "Private", kind: "private" },
        signer,
      );
    }
  } finally {
    engine.close();
  }
}

function templateBase() {
  return {
    runtimePath: "/opt/cortex/runtime/bin/bun",
    cliEntrypoint: "/opt/cortex/packages/cli/src/bin.ts",
    dataDir: "/var/lib/cortex & data",
    host: "127.0.0.1",
    port: 8787,
    serviceName: "cortex",
  };
}

// ---------------------------------------------------------------------------
// service backend resolution + dry-run templates
// ---------------------------------------------------------------------------

describe("resolveServiceBackend", () => {
  test("maps linux/darwin/win32 to their native per-user supervisors", () => {
    expect(resolveServiceBackend("linux")).toBe("systemd-user");
    expect(resolveServiceBackend("darwin")).toBe("launchd-user");
    expect(resolveServiceBackend("win32")).toBe("windows-task-scheduler");
    // Unix fallback stays systemd, while win32 can never be systemd.
    expect(resolveServiceBackend("freebsd")).toBe("systemd-user");
    expect(resolveServiceBackend("win32")).not.toBe("systemd-user");
    expect(resolveServiceBackend("win32")).not.toBe("launchd-user");
  });

  test("dry-run unit/plist/task XML templates are deterministic, clean and backend-specific", () => {
    const base = templateBase();

    const systemd = renderSystemdUserUnitTemplate(base);
    expect(systemd).toContain("[Unit]");
    expect(systemd).toContain("[Service]");
    expect(systemd).toContain("ExecStart=");
    expect(systemd).toContain('"/opt/cortex/runtime/bin/bun"');
    expect(systemd).toContain("serve --dir");
    expect(systemd).toContain("--host 127.0.0.1 --port 8787");
    expect(systemd).toContain("EnvironmentFile=-%h/.config/cortex/cortex.env");
    expect(systemd).not.toContain("launchctl");
    expect(systemd).not.toContain("<Task");
    expect(renderSystemdUserUnitTemplate(base)).toBe(systemd);

    const plist = renderLaunchdPlistTemplate({
      ...base,
      envVars: { CORTEX_API_KEY: "super-secret-token" },
    });
    expect(plist).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(plist).toContain("<plist version=\"1.0\">");
    expect(plist).toContain("<key>Label</key>");
    expect(plist).toContain("<string>eco.cortex.cortex</string>");
    expect(plist).toContain("<key>ProgramArguments</key>");
    expect(plist).toContain("serve");
    expect(plist).toContain("&amp; data");
    expect(plist).toContain("[REDACTED]");
    expect(plist).not.toContain("super-secret-token");
    expect(plist).not.toContain("systemctl");
    expect(
      renderLaunchdPlistTemplate({
        ...base,
        envVars: { CORTEX_API_KEY: "super-secret-token" },
      }),
    ).toBe(plist);

    const task = renderWindowsTaskTemplate(base);
    expect(task).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(task).toContain(
      '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    );
    expect(task).toContain("<LogonTrigger>");
    expect(task).toContain("<Principal id=\"Author\">");
    expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(task).toContain("<RestartOnFailure>");
    expect(task).toContain("<Exec>");
    expect(task).toContain("<Command>/opt/cortex/runtime/bin/bun</Command>");
    expect(task).toContain("<Arguments>");
    expect(task).toContain("serve --dir &quot;/var/lib/cortex &amp; data&quot; --host 127.0.0.1 --port 8787");
    expect(task).toContain("<WorkingDirectory>/var/lib/cortex &amp; data</WorkingDirectory>");
    expect(task).not.toContain("systemctl");
    expect(task).not.toContain("launchctl");
    expect(task).not.toContain("cmd /c");
    expect(renderWindowsTaskTemplate(base)).toBe(task);

    expect(renderServiceDryRunTemplate("systemd-user", base)).toBe(systemd);
    expect(renderServiceDryRunTemplate("launchd-user", base)).toBe(
      renderLaunchdPlistTemplate(base),
    );
    expect(renderServiceDryRunTemplate("windows-task-scheduler", base)).toBe(task);
    expect(renderServiceDryRunTemplateForPlatform("linux", base)).toBe(systemd);
    expect(renderServiceDryRunTemplateForPlatform("darwin", base)).toBe(
      renderLaunchdPlistTemplate(base),
    );
    expect(renderServiceDryRunTemplateForPlatform("win32", base)).toBe(task);

    expect(buildSystemdUnitDryRun).toBe(renderSystemdUserUnitTemplate);
    expect(buildLaunchdPlistDryRun).toBe(renderLaunchdPlistTemplate);
    expect(buildWindowsTaskXmlDryRun).toBe(renderWindowsTaskTemplate);
    expect(buildServiceDryRunTemplate).toBe(renderServiceDryRunTemplate);
  });

  test("all three template builders reject control-character injection", () => {
    const base = templateBase();
    expect(() => renderSystemdUserUnitTemplate({ ...base, dataDir: "/tmp/cortex\nroot" })).toThrow();
    expect(() => renderLaunchdPlistTemplate({ ...base, host: "127.0.0.1\t" })).toThrow();
    expect(() => renderWindowsTaskTemplate({ ...base, runtimePath: "/opt/bun\u0001" })).toThrow();
    expect(() =>
      renderWindowsTaskTemplate({ ...base, envVars: { CORTEX_API_KEY: "line1\nline2" } }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// doctor: clean local disposable + offline roundtrip
// ---------------------------------------------------------------------------

describe("runCortexDoctor local disposable + offline", () => {
  test("passes a real temp-SQLite record/recall/correct/forget roundtrip with zero egress and clean cleanup", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dataDir = join(home, ".cortex");
    const dbPath = join(dataDir, "cortex.db");
    seedStore(dbPath);
    const beforeFingerprint = storeFingerprint(dbPath, "linux");

    let fetchCalls = 0;
    const spyFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ status: "ok" });
    }) as unknown as typeof fetch;

    const preexistingProbeDirs = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith(DOCTOR_PROBE_PREFIX)),
    );

    const report = await runCortexDoctor({
      disposable: true,
      offline: true,
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
      fetchImpl: spyFetch,
    });

    expect(report.schema).toBe(DOCTOR_REPORT_SCHEMA);
    expect(report.contentFree).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.platform).toBe("linux");
    expect(report.serviceBackend).toBe("systemd-user");
    expect(report.service).toMatchObject({
      platform: "linux",
      backend: "systemd-user",
      supported: true,
      templateKind: "systemd-unit",
    });

    expect(report.target.mode).toBe("local");
    expect(report.target.dbPath).toBe(dbPath);
    expect(report.target.scopeId).toBe("scope:private");
    expect(report.target.storeFingerprint).toBe(beforeFingerprint);

    expect(report.configConsistency.ok).toBe(true);
    expect(report.configConsistency.expectedFingerprint).toBe(beforeFingerprint);
    expect(report.configConsistency.sources.length).toBeGreaterThanOrEqual(4);
    expect(
      report.configConsistency.sources
        .filter((source) => source.kind === "resolver")
        .every((source) => source.consistent),
    ).toBe(true);

    expect(report.modelStack.ok).toBe(true);
    expect(report.modelStack.zeroSilentFallback).toBe(true);
    expect(report.modelStack.silentFallback).toBe(false);
    expect(report.modelStack.fallbacks).toEqual([]);
    expect(report.modelStack.embedder).toMatchObject({
      role: "embedder",
      active: true,
      configured: false,
      mode: "hash",
      source: "default",
      silentFallback: false,
    });
    expect(report.modelStack.reranker).toMatchObject({
      role: "reranker",
      active: true,
      configured: false,
      mode: "cpu",
      model: "cpu",
      source: "default",
      silentFallback: false,
    });

    expect(report.disposable?.attempted).toBe(true);
    expect(report.disposable?.ok).toBe(true);
    expect(report.disposable?.scopeIsolated).toBe(true);
    expect(report.disposable?.tempStoreCleaned).toBe(true);
    expect(report.disposable?.steps.record).toMatchObject({ ok: true, status: "recorded" });
    expect(report.disposable?.steps.recall).toMatchObject({ ok: true, status: "found" });
    expect(report.disposable?.steps.correct).toMatchObject({ ok: true, status: "corrected" });
    expect(report.disposable?.steps.freshness).toMatchObject({ ok: true, status: "fresh" });
    expect(report.disposable?.steps.forget).toMatchObject({ ok: true, status: "tombstoned" });
    expect(report.disposable?.steps.zeroLeak).toMatchObject({ ok: true, status: "zero_leak" });
    expect(report.disposable?.steps.cleanup).toMatchObject({ ok: true, status: "cleaned" });

    expect(report.offline?.requested).toBe(true);
    expect(report.offline?.ok).toBe(true);
    expect(report.offline?.externalEgressAttempts).toBe(0);
    expect(report.offline?.attemptedHosts).toEqual([]);
    expect(report.offline?.externalConfiguredEgressHosts).toEqual([]);
    expect(report.offline?.daemonLoopbackOnly).toBe(true);
    expect(fetchCalls).toBe(0);

    // Required checks all pass; optional skipped checks report skipped cleanly.
    for (const check of report.checks) {
      if (check.required) {
        expect(check.ok).toBe(true);
        expect(check.status).toBe("pass");
      }
    }

    // Content-free: no probe marker / disposable content appears in the report.
    const json = JSON.stringify(report);
    expect(json).not.toContain("cortex doctor probe ");
    expect(json).not.toContain("Initial disposable verification record");
    expect(json).not.toContain("Corrected disposable verification record");

    // Target store untouched (probe ran on its own temp SQLite store) and probe
    // directory removed cleanly.
    expect(existsSync(dbPath)).toBe(true);
    expect(storeFingerprint(dbPath, "linux")).toBe(beforeFingerprint);
    const leftoverProbeDirs = readdirSync(tmpdir()).filter(
      (name) => name.startsWith(DOCTOR_PROBE_PREFIX) && !preexistingProbeDirs.has(name),
    );
    expect(leftoverProbeDirs).toEqual([]);
  });

  test("non-disposable mode reports skipped optional checks and does not create a store", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.disposable).toBeUndefined();
    expect(report.offline).toBeUndefined();
    expect(report.checks.find((check) => check.id === "disposable-roundtrip")).toMatchObject({
      required: false,
      ok: true,
      status: "skipped",
    });
    expect(report.checks.find((check) => check.id === "offline-zero-egress")).toMatchObject({
      required: false,
      ok: true,
      status: "skipped",
    });
    expect(existsSync(dbPath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// doctor: config consistency across CLI/MCP/adapter configs
// ---------------------------------------------------------------------------

describe("runCortexDoctor config consistency", () => {
  test("accepts matching CLI env, MCP and adapter pins with identical fingerprints", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);

    writeFileWithDirs(
      join(home, ".config", "cortex", "cortex.env"),
      `CORTEX_DB="${dbPath}"\nCORTEX_SCOPE=scope:private\n`,
    );
    writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        cortex: {
          type: "http",
          url: "http://127.0.0.1:8787/mcp",
        },
        "cortex-local": {
          command: "npx",
          args: ["-y", "@mocaos/cortex-mcp", "--db", dbPath, "--scope", "scope:private"],
          env: {
            CORTEX_DB: dbPath,
            CORTEX_SCOPE: "scope:private",
            CORTEX_API_KEY: "${CORTEX_API_KEY}",
          },
        },
      },
    });
    writeJson(join(cwd, ".pi", "mcp.json"), {
      mcpServers: {
        "cortex-local": {
          command: "npx",
          args: ["-y", "@mocaos/cortex-mcp", "--db", dbPath],
          env: { CORTEX_DB: dbPath, CORTEX_SCOPE: "scope:private" },
        },
      },
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          "cortex-local": {
            type: "local",
            command: ["npx", "-y", "@mocaos/cortex-mcp", "--db", dbPath],
            environment: { CORTEX_DB: dbPath, CORTEX_SCOPE: "scope:private" },
          },
        },
      },
    });
    writeJson(join(home, ".openclaw", "openclaw.json"), {
      mcp: {
        servers: {
          "cortex-local": {
            command: "npx",
            args: ["-y", "@mocaos/cortex-mcp", "--db", dbPath],
            env: { CORTEX_DB: dbPath },
          },
        },
      },
    });
    writeJson(join(home, ".cortex", "pi-continuity.json"), {
      enabled: true,
      daemonUrl: "http://127.0.0.1:8787",
      scopeId: "scope:private",
    });
    writeJson(join(home, ".hermes", "cortex.json"), {
      url: "http://127.0.0.1:8787",
      scope: "scope:private",
    });

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });

    expect(report.ok).toBe(true);
    expect(report.configConsistency.ok).toBe(true);
    expect(report.configConsistency.mismatches).toEqual([]);
    const names = report.configConsistency.sources.map((source) => source.name);
    expect(names).toContain("cli:cortex.env");
    expect(names).toContain("mcp:claude-code:.mcp.json");
    expect(names).toContain("mcp:opencode:user");
    expect(names).toContain("mcp:openclaw");
    expect(names).toContain("mcp:pi");
    expect(names).toContain("adapter:pi-continuity");
    expect(names).toContain("adapter:hermes");

    const expected = storeFingerprint(dbPath, "linux");
    for (const source of report.configConsistency.sources) {
      for (const hint of source.hints) {
        if (hint.kind === "local" && hint.consistent && hint.reason === undefined) {
          expect(hint.fingerprint).toBe(expected);
        }
      }
    }
  });

  test("reports mismatched MCP/adapter store pins as exit 1 with recovery and no secret leaks", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    const otherDb = join(home, ".cortex", "other.db");
    seedStore(dbPath);
    seedStore(otherDb);

    writeJson(join(cwd, ".mcp.json"), {
      mcpServers: {
        "cortex-local": {
          command: "npx",
          args: ["-y", "@mocaos/cortex-mcp", "--db", otherDb, "--scope", "scope:private"],
          env: {
            CORTEX_DB: otherDb,
            CORTEX_SCOPE: "scope:private",
            CORTEX_API_KEY: "super-secret-literal-key",
          },
        },
      },
    });

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv({ CORTEX_DB: otherDb }),
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.configConsistency.ok).toBe(false);
    expect(report.configConsistency.mismatches.length).toBeGreaterThanOrEqual(2);
    expect(
      report.configConsistency.mismatches.some(
        (mismatch) =>
          mismatch.source === "mcp:claude-code:.mcp.json" && mismatch.actual === otherDb,
      ),
    ).toBe(true);
    expect(
      report.configConsistency.mismatches.some((mismatch) => mismatch.source === "cli:env"),
    ).toBe(true);
    expect(report.recovery.join("\n")).toContain("cortex install all");
    expect(report.checks.find((check) => check.id === "config-consistency")).toMatchObject({
      required: true,
      ok: false,
      status: "fail",
    });

    const json = JSON.stringify(report);
    expect(json).not.toContain("super-secret-literal-key");
    expect(json).not.toContain("CORTEX_API_KEY");
  });
});

// ---------------------------------------------------------------------------
// doctor: effective model stack and zero silent fallback
// ---------------------------------------------------------------------------

describe("runCortexDoctor model stack", () => {
  test("reports explicit ONNX roles without silent fallback and handles reranker off", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);

    const onnx = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv({
        CORTEX_EMBEDDING_ONNX_PRESET: "granite-97m",
        CORTEX_RERANK_MODEL: "onnx:hs-rerank-1",
      }),
    });
    expect(onnx.ok).toBe(true);
    expect(onnx.modelStack.ok).toBe(true);
    expect(onnx.modelStack.zeroSilentFallback).toBe(true);
    expect(onnx.modelStack.fallbacks).toEqual([]);
    expect(onnx.modelStack.embedder).toMatchObject({
      mode: "onnx",
      configured: true,
      source: "env",
      silentFallback: false,
    });
    expect(onnx.modelStack.embedder.model).toContain("onnx:");
    expect(onnx.modelStack.reranker).toMatchObject({
      mode: "onnx",
      configured: true,
      source: "env",
      silentFallback: false,
    });

    const off = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv({ CORTEX_RERANK: "off" }),
    });
    expect(off.ok).toBe(true);
    expect(off.modelStack.reranker).toMatchObject({
      active: false,
      configured: false,
      mode: "off",
      model: null,
      silentFallback: false,
    });
  });

  test("fails configured-but-unbuildable roles with actionable recovery", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);

    const badEmbedder = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv({ CORTEX_EMBEDDING_BASE_URL: "http://localhost:4000/v1" }),
    });
    expect(badEmbedder.ok).toBe(false);
    expect(badEmbedder.exitCode).toBe(1);
    expect(badEmbedder.modelStack.ok).toBe(false);
    expect(badEmbedder.modelStack.error).toContain("CORTEX_EMBEDDING_MODEL");
    expect(badEmbedder.modelStack.recovery.length).toBeGreaterThan(0);
    expect(badEmbedder.checks.find((check) => check.id === "model-stack")).toMatchObject({
      required: true,
      ok: false,
      status: "fail",
    });

    const badReranker = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv({ CORTEX_RERANK: "on" }),
    });
    expect(badReranker.ok).toBe(false);
    expect(badReranker.modelStack.ok).toBe(false);
    expect(badReranker.modelStack.error).toContain("CORTEX_RERANK=on");
    expect(badReranker.modelStack.recovery.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// doctor: offline zero egress
// ---------------------------------------------------------------------------

describe("runCortexDoctor offline mode", () => {
  test("fails remote model endpoints with zero attempted network calls and clear recovery", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    let fetchCalls = 0;
    const spyFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ status: "ok" });
    }) as unknown as typeof fetch;

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      offline: true,
      env: baseEnv({
        CORTEX_LLM_BASE_URL: "https://llm.example.test/v1",
        CORTEX_EMBEDDING_BASE_URL: "https://embed.example.test/v1",
        CORTEX_EMBEDDING_MODEL: "text-embedding-example",
      }),
      fetchImpl: spyFetch,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.offline?.requested).toBe(true);
    expect(report.offline?.ok).toBe(false);
    expect(report.offline?.externalEgressAttempts).toBe(0);
    expect(report.offline?.attemptedHosts).toEqual([]);
    expect(report.offline?.externalConfiguredEgressHosts).toContain("https://llm.example.test");
    expect(report.offline?.externalConfiguredEgressHosts).toContain("https://embed.example.test");
    expect(report.modelStack).toMatchObject({ ok: true });
    expect(report.modelStack.embedder).toMatchObject({
      mode: "remote",
      configured: true,
      silentFallback: false,
    });
    expect(fetchCalls).toBe(0);
    expect(report.recovery.some((line) => line.includes("CORTEX_LLM_BASE_URL"))).toBe(true);
    expect(report.checks.find((check) => check.id === "offline-zero-egress")).toMatchObject({
      required: true,
      ok: false,
      status: "fail",
    });
  });

  test("rejects an external daemon URL offline without probing it", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    let fetchCalls = 0;
    const spyFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ status: "ok" });
    }) as unknown as typeof fetch;

    const report = await runCortexDoctor({
      daemonUrl: "https://daemon.example.test:8787",
      homeDir: home,
      cwd,
      platform: "linux",
      offline: true,
      env: baseEnv(),
      fetchImpl: spyFetch,
    });

    expect(report.target.mode).toBe("daemon");
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.offline?.ok).toBe(false);
    expect(report.offline?.daemonLoopbackOnly).toBe(false);
    expect(report.offline?.externalEgressAttempts).toBe(0);
    expect(report.offline?.externalConfiguredEgressHosts).toContain(
      "https://daemon.example.test:8787",
    );
    expect(fetchCalls).toBe(0);
    expect(report.recovery.join("\n")).toContain("--local");
  });
});

// ---------------------------------------------------------------------------
// doctor: target resolution failures and platform service report
// ---------------------------------------------------------------------------

describe("runCortexDoctor target and platform checks", () => {
  test("target conflict fails with exit 1 and plain-language recovery commands", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");

    const report = await runCortexDoctor({
      dbPath,
      daemonUrl: "http://127.0.0.1:8787",
      homeDir: home,
      cwd,
      platform: "darwin",
      env: baseEnv(),
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.serviceBackend).toBe("launchd-user");
    expect(report.target.errors.some((error) => error.code === "target_conflict")).toBe(true);
    expect(report.checks.find((check) => check.id === "target-resolution")).toMatchObject({
      required: true,
      ok: false,
      status: "fail",
    });
    const recovery = report.recovery.join("\n");
    expect(recovery).toContain("--db");
    expect(recovery).toContain("--url");
  });

  test("win32 platform maps the doctor service report to Task Scheduler, never systemd", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "win32",
      env: baseEnv(),
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.serviceBackend).toBe("windows-task-scheduler");
    expect(report.service).toMatchObject({
      platform: "win32",
      backend: "windows-task-scheduler",
      supported: true,
      templateKind: "windows-task-xml",
    });
    expect(report.service.backend).not.toBe("systemd");
    expect(report.checks.find((check) => check.id === "service-backend")).toMatchObject({
      required: true,
      ok: true,
      status: "pass",
    });
  });

  test("report conforms to the stable JSON surface shape", async () => {
    const home = tempDir("cortex-p64-home-");
    const cwd = tempDir("cortex-p64-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);

    const report: DoctorReport = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });
    const parsed = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
    expect(parsed.schema).toBe("cortex/doctor-report@1");
    expect(parsed.contentFree).toBe(true);
    expect(typeof parsed.ok).toBe("boolean");
    expect(parsed.exitCode).toBe(parsed.ok ? 0 : 1);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(Array.isArray(parsed.recovery)).toBe(true);
    expect(parsed.target).toHaveProperty("storeFingerprint");
    expect(parsed.configConsistency).toHaveProperty("ok");
    expect(parsed.modelStack).toHaveProperty("zeroSilentFallback");
    expect(parsed.service).toHaveProperty("backend");
    expect(parsed.versions).toHaveProperty("cli");
    expect(parsed.versions).toHaveProperty("core");
  });

  test("reports resolved core version and detects nested vs top-level npm prefix drift", () => {
    const prefix = tempDir("cortex-p64-prefix-");
    const nestedCore = join(
      prefix,
      "node_modules",
      "@mocaos",
      "cortex",
      "node_modules",
      "@mocaos",
      "cortex-core",
      "package.json",
    );
    const topCore = join(prefix, "node_modules", "@mocaos", "cortex-core", "package.json");
    writeJson(nestedCore, { name: "@mocaos/cortex-core", version: "2.3.1" });
    writeJson(topCore, { name: "@mocaos/cortex-core", version: "2.1.4" });

    const drifted = resolveRuntimeVersions(nestedCore);
    expect(drifted.core).toBe("2.3.1");
    expect(drifted.prefixCoreVersion).toBe("2.1.4");
    expect(drifted.versionDrift).toBe(true);

    // Aligning top-level core clears the drift flag.
    writeJson(topCore, { name: "@mocaos/cortex-core", version: drifted.cli });
    writeJson(nestedCore, { name: "@mocaos/cortex-core", version: drifted.cli });
    const aligned = resolveRuntimeVersions(nestedCore);
    expect(aligned.prefixCoreVersion).toBeNull();
    expect(aligned.versionDrift).toBe(false);
  });

  test("cortex doctor --harness hermes verifies compile+import and catches broken __init__.py with file:line", async () => {
    const home = tempDir("cortex-p64-hermes-home-");
    const cwd = tempDir("cortex-p64-hermes-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);

    // Before install: --harness hermes fails cleanly with recovery steps.
    const missing = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      harness: "hermes",
      env: baseEnv(),
    });
    expect(missing.ok).toBe(false);
    expect(missing.exitCode).toBe(1);
    expect(missing.harnesses?.hermes).toMatchObject({
      installed: false,
      compiles: false,
      imports: false,
    });

    // Install Hermes plugin + sidecar prompt_note, then verify doctor passes and stays content-free.
    installHarness("hermes", { homeDir: home, projectDir: cwd });
    const secretPromptNote = 'SENSITIVE_ROUTING_MARKER "Library" -> mcp__library__search';
    writeJson(join(home, ".hermes", "cortex.json"), {
      url: "http://127.0.0.1:8787",
      prompt_note: secretPromptNote,
      recall_tool_note: "Local institutional memory only.",
    });
    const healthyCli = await runCli(
      ["doctor", "--db", dbPath, "--home", home, "--harness", "hermes", "--json"],
      { env: baseEnv({ HOME: home }) },
    );
    expect(healthyCli.exitCode).toBe(0);
    const healthy = JSON.parse(healthyCli.stdout.trim()) as DoctorReport & { command: string };
    expect(healthy.ok).toBe(true);
    expect(healthy.harnesses?.hermes).toMatchObject({
      installed: true,
      compiles: true,
      imports: true,
      sidecar: {
        exists: true,
        validJson: true,
        hasPromptNote: true,
        hasRecallToolNote: true,
      },
    });
    // Content-free contract: prompt_note text must never appear in doctor output.
    expect(healthyCli.stdout).not.toContain("SENSITIVE_ROUTING_MARKER");

    // Break __init__.py syntax and confirm both plain `cortex doctor` (auto-detected)
    // and `--harness hermes` fail with exact file:line diagnostics.
    const initPath = join(home, ".hermes", "plugins", "cortex", "__init__.py");
    writeFileWithDirs(initPath, 'SYSTEM_PROMPT_BLOCK = "bad "quote" here"\n');
    const broken = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });
    expect(broken.ok).toBe(false);
    expect(broken.exitCode).toBe(1);
    expect(broken.harnesses?.hermes).toMatchObject({
      installed: true,
      compiles: false,
      imports: false,
    });
    expect(broken.harnesses?.hermes?.error).toContain("SyntaxError");
    expect(broken.harnesses?.hermes?.error).toContain("__init__.py:1");
    expect(broken.checks.find((check) => check.id === "harness-hermes")).toMatchObject({
      required: true,
      ok: false,
      status: "fail",
    });
  });
});
