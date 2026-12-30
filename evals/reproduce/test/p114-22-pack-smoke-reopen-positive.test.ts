/**
 * Wave 114 p114-22 (Lane 6, positive) — Cross-surface daemon interop release
 * smoke contract.
 *
 * Proves that `scripts/release/pack-and-smoke.ts` exposes and invokes a real
 * live stop -> reopen -> verified-quote & provenance + post-forget 0-stale
 * smoke step, and drives that exported/helper step against a real daemon over
 * a disposable SQLite data directory using an isolated installed-CLI bundle.
 * No module is mocked and no daemon on the host is touched.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Rec = Record<string, unknown>;
type UnknownFn = (...args: unknown[]) => unknown;
interface ImportName {
  imported: string;
  local: string;
}
interface LocalImport {
  specifier: string;
  names: ImportName[];
}
interface WalkEntry {
  path: string;
  value: unknown;
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACK_PATH = join(REPO_ROOT, "scripts", "release", "pack-and-smoke.ts");
const LIB_PATH = join(REPO_ROOT, "scripts", "release", "lib.ts");
const TMP_BASE = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
const BASELINE_LIB_FUNCTIONS = new Set(["runPipeline", "renderMarkdown", "smokeServiceLaunch"]);
const EXPECTED_QUOTE = "Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.";
const EXPECTED_POLICY = `Policy fact: ${EXPECTED_QUOTE}`;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stringifySafe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function collectWalk(root: unknown): WalkEntry[] {
  const entries: WalkEntry[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, path: string): void => {
    entries.push({ path, value });
    if (typeof value !== "object" || value === null) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    for (const [key, nested] of Object.entries(value as Rec)) {
      visit(nested, path.length > 0 ? `${path}.${key}` : key);
    }
  };
  visit(root, "");
  return entries;
}

function parseNamedImports(source: string): LocalImport[] {
  const imports: LocalImport[] = [];
  const importRe = /import\s+(?:type\s+)?\{([\s\S]*?)\}\s+from\s+["']([^"']+)["']/gu;
  for (const match of source.matchAll(importRe)) {
    const rawNames = match[1] ?? "";
    const specifier = match[2] ?? "";
    const names: ImportName[] = [];
    for (const part of rawNames.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/u, "");
      if (cleaned.length === 0) continue;
      const parsed = cleaned.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/u);
      if (!parsed) continue;
      const imported = parsed[1] ?? "";
      const local = parsed[2] ?? imported;
      if (imported.length > 0) names.push({ imported, local });
    }
    imports.push({ specifier, names });
  }
  return imports;
}

function resolveLocalModule(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.js`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function moduleClosure(rootPath: string): Map<string, string> {
  const files = new Map<string, string>();
  const queue: string[] = [rootPath];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || files.has(current) || !existsSync(current)) continue;
    const source = readFileSync(current, "utf8");
    files.set(current, source);
    for (const imp of parseNamedImports(source)) {
      const target = resolveLocalModule(current, imp.specifier);
      if (target !== undefined && !files.has(target)) queue.push(target);
    }
  }
  return files;
}

function isIdentifierCalled(source: string, name: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_$])${escapeRegExp(name)}\\s*\\(`, "u").test(source);
}

function semanticSignals(): Array<[string, RegExp]> {
  return [
    ["reopen/restart", /reopen|restart/iu],
    ["quote", /quote/iu],
    ["verified quote", /verif/iu],
    ["provenance", /provenance/iu],
    ["forget", /forget/iu],
    ["stale", /stale/iu],
    ["stop/shutdown", /stop|shutdown|sigterm|\bkill|terminated/iu],
    ["zero stale", /(?:0|zero)[^\n]{0,100}stale|stale[^\n]{0,100}(?:0|zero)/iu],
  ];
}

function reportSucceeded(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value["ok"] === false || value["passed"] === false || value["success"] === false) return false;
  const checks = value["checks"];
  if (Array.isArray(checks)) {
    if (checks.length === 0) return false;
    for (const check of checks) {
      if (!isRecord(check)) continue;
      if (check["ok"] === false || check["passed"] === false || check["success"] === false) return false;
    }
    return true;
  }
  return value["ok"] === true || value["passed"] === true || value["success"] === true;
}

function hasZeroStaleEvidence(result: unknown): boolean {
  const entries = collectWalk(result);
  for (const entry of entries) {
    const lowerPath = entry.path.toLowerCase();
    const value = entry.value;
    if (lowerPath.includes("stale")) {
      if (typeof value === "number" && value === 0) return true;
      if (typeof value === "bigint" && value === 0n) return true;
      if (Array.isArray(value) && value.length === 0) return true;
      if (typeof value === "boolean" && value === false) return true;
      if (typeof value === "string" && /(?:^|[^0-9])(?:0|zero|none|empty)(?:[^0-9]|$)/iu.test(value)) return true;
      if (isRecord(value)) {
        const nested = Object.values(value);
        if (
          nested.length > 0 &&
          nested.every(
            (item) =>
              item === 0 ||
              item === false ||
              item === null ||
              (Array.isArray(item) && item.length === 0) ||
              (typeof item === "string" && /(?:^|[^0-9])(?:0|zero|none|empty)(?:[^0-9]|$)/iu.test(item)),
          )
        ) {
          return true;
        }
      }
    }
    if (typeof value === "string") {
      if (/(?:^|[^a-z0-9])(?:0|zero|no)[ _-]*stale(?:s|hits?|count)?(?:[^a-z0-9]|$)/iu.test(value)) return true;
      if (/stale[a-z_-]*(?:count|hits?)?\s*[:=]\s*(?:0|zero|none)\b/iu.test(value)) return true;
      if (/(?:0|zero)[_-]*stale\b|stale[_-]*(?:0|zero)\b/iu.test(value)) return true;
    }
  }
  return false;
}

function hasVerifiedQuoteEvidence(result: unknown): boolean {
  const text = stringifySafe(result);
  if (!/quote/iu.test(text)) return false;
  if (/verif/iu.test(text)) return true;
  const entries = collectWalk(result);
  if (
    entries.some(
      (entry) =>
        /quote/iu.test(entry.path) &&
        /verif|ok|pass/iu.test(entry.path) &&
        entry.value === true,
    )
  ) {
    return true;
  }
  const digests = entries
    .map((entry) => entry.value)
    .filter((value): value is string => typeof value === "string" && /^[0-9a-f]{64}$/iu.test(value));
  return digests.length >= 2 && new Set(digests).size === 1;
}

function hasProvenanceEvidence(result: unknown): boolean {
  const text = stringifySafe(result);
  if (!/provenance/iu.test(text)) return false;
  const entries = collectWalk(result);
  return entries.some((entry) => {
    const pathHasProvenance = /provenance/iu.test(entry.path);
    const stringHasProvenance = typeof entry.value === "string" && /provenance/iu.test(entry.value);
    if (!pathHasProvenance && !stringHasProvenance) return false;
    const value = entry.value;
    if (value === false || value === null || value === undefined) return false;
    if (typeof value === "string") {
      if (/(?:missing|failed|absent|unverified|none|false|null)/iu.test(value)) {
        return /provenance[^]{0,60}(?:verified|present|ok|valid|complete|true)/iu.test(value);
      }
      return value.trim().length > 0;
    }
    if (Array.isArray(value)) return value.length > 0;
    if (isRecord(value)) {
      return (
        value["ok"] !== false &&
        value["passed"] !== false &&
        value["verified"] !== false &&
        Object.keys(value).length > 0
      );
    }
    return value === true || typeof value === "number";
  });
}

function isCompleteSmokeReport(result: unknown): boolean {
  if (!reportSucceeded(result)) return false;
  const text = stringifySafe(result);
  if (!/reopen|restart/iu.test(text)) return false;
  if (!/forget/iu.test(text)) return false;
  if (!hasVerifiedQuoteEvidence(result)) return false;
  if (!hasProvenanceEvidence(result)) return false;
  if (!hasZeroStaleEvidence(result)) return false;
  return true;
}

function firstSimpleParamName(source: string): string | undefined {
  const trimmed = source.trim();
  const fnMatch = trimmed.match(/^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)/u);
  if (fnMatch?.[1] !== undefined) return fnMatch[1];
  const arrowMatch = trimmed.match(/^(?:async\s+)?\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>/u);
  return arrowMatch?.[1];
}

async function invokeSmokeHelper(fn: UnknownFn, options: Rec, consumerDir: string, launchArgv: string[], launchReport: unknown): Promise<unknown> {
  const source = Function.prototype.toString.call(fn);
  const firstParam = firstSimpleParamName(source);
  if (firstParam !== undefined && /^(?:consumerDir|dir|root|cwd|workDir|dataDir)$/iu.test(firstParam)) {
    return await fn(consumerDir, options, launchReport);
  }
  if (firstParam !== undefined && /^(?:argv|args|serviceArgv|command)$/iu.test(firstParam)) {
    return await fn(launchArgv, options, launchReport);
  }
  return await fn(options, launchReport, consumerDir);
}

function reservePort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => {
        if (error) rejectPromise(error);
        else resolvePromise(port);
      });
    });
  });
}

let scratchDir = "";
let consumerDir = "";
let cliPath = "";

async function loadReleaseModule(filePath: string): Promise<Rec> {
  const imported: unknown = await import(pathToFileURL(filePath).href);
  return isRecord(imported) ? imported : {};
}

async function discoverRuntimeHelpers(): Promise<Array<{ name: string; fn: UnknownFn; score: number }>> {
  const packSource = readFileSync(PACK_PATH, "utf8");
  const helpers: Array<{ name: string; fn: UnknownFn; score: number }> = [];
  for (const imp of parseNamedImports(packSource)) {
    const modulePath = resolveLocalModule(PACK_PATH, imp.specifier);
    if (modulePath === undefined) continue;
    const mod = await loadReleaseModule(modulePath);
    for (const name of imp.names) {
      if (BASELINE_LIB_FUNCTIONS.has(name.imported)) continue;
      if (!isIdentifierCalled(packSource, name.local)) continue;
      const candidate = mod[name.imported];
      if (typeof candidate !== "function") continue;
      const lower = name.imported.toLowerCase();
      let score = 0;
      if (lower.includes("reopen") || lower.includes("restart")) score += 8;
      if (lower.includes("quote")) score += 6;
      if (lower.includes("provenance")) score += 5;
      if (lower.includes("forget")) score += 4;
      if (lower.includes("interop")) score += 4;
      if (lower.includes("smoke")) score += 2;
      if (lower.includes("daemon")) score += 1;
      helpers.push({ name: name.imported, fn: candidate as UnknownFn, score });
    }
  }
  return helpers.sort((left, right) => right.score - left.score);
}

beforeAll(async () => {
  scratchDir = mkdtempSync(join(TMP_BASE, `p114-22-reopen-smoke-${process.pid}-`));
  consumerDir = join(scratchDir, "consumer");
  const cliDir = join(consumerDir, "node_modules", "@mocaos", "cortex", "dist");
  mkdirSync(cliDir, { recursive: true });
  cliPath = join(cliDir, "cortex.js");
  const build = spawnSync(
    "bun",
    [
      "build",
      join(REPO_ROOT, "packages", "cli", "src", "bin.ts"),
      "--target",
      "node",
      "--format",
      "esm",
      "--outfile",
      cliPath,
      "--define",
      "import.meta.main=true",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 180_000 },
  );
  if (build.status !== 0) {
    throw new Error(`failed to build disposable CLI bundle: ${build.stderr || build.stdout}`);
  }
  const built = readFileSync(cliPath, "utf8").split("\n");
  if (built.length === 0) throw new Error("disposable CLI bundle is empty");
  if ((built[0] ?? "").startsWith("#!")) built[0] = "#!/usr/bin/env node";
  else built.unshift("#!/usr/bin/env node");
  writeFileSync(cliPath, built.join("\n"));
  chmodSync(cliPath, 0o755);
  writeFileSync(
    join(consumerDir, "node_modules", "@mocaos", "cortex", "package.json"),
    `${JSON.stringify(
      {
        name: "@mocaos/cortex",
        version: (await loadReleaseModule(LIB_PATH))["VERSION"] ?? "2.3.6",
        type: "module",
        bin: { cortex: "./dist/cortex.js" },
      },
      null,
      2,
    )}\n`,
  );
}, 240_000);

afterAll(() => {
  if (scratchDir.length > 0) {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

describe("p114-22 pack-and-smoke live stop/reopen quote + post-forget stale step", () => {
  test("pack-and-smoke.ts imports and invokes an exported release smoke helper carrying stop/reopen/quote/provenance/forget/0-stale logic", async () => {
    const packSource = readFileSync(PACK_PATH, "utf8");
    expect(packSource.length).toBeGreaterThan(0);
    const closure = moduleClosure(PACK_PATH);
    const combined = [...closure.values()].join("\n");
    expect(closure.has(PACK_PATH)).toBe(true);
    expect(closure.has(LIB_PATH)).toBe(true);
    for (const [label, pattern] of semanticSignals()) {
      expect(pattern.test(combined), `release smoke source is missing ${label}`).toBe(true);
    }

    const calls: Array<{ name: string; modulePath: string; source: string }> = [];
    for (const imp of parseNamedImports(packSource)) {
      const modulePath = resolveLocalModule(PACK_PATH, imp.specifier);
      if (modulePath === undefined) continue;
      const mod = await loadReleaseModule(modulePath);
      const moduleSource = [...moduleClosure(modulePath).values()].join("\n");
      for (const name of imp.names) {
        if (!isIdentifierCalled(packSource, name.local)) continue;
        if (typeof mod[name.imported] !== "function") continue;
        calls.push({ name: name.imported, modulePath, source: moduleSource });
      }
    }
    expect(calls.length, "pack-and-smoke.ts must call an exported local helper").toBeGreaterThan(0);
    const flowSignal = /reopen|restart|provenance|forget|stale/iu;
    expect(
      calls.some((entry) => flowSignal.test(entry.source)),
      "pack-and-smoke.ts must invoke a helper whose implementation carries the reopen/forget smoke flow",
    ).toBe(true);
    expect(typeof (await loadReleaseModule(LIB_PATH))["smokeServiceLaunch"]).toBe("function");
  });

  test(
    "real daemon on a disposable data dir serves stop -> reopen verified quote & provenance and post-forget 0 stale hits",
    async () => {
      const lib = await loadReleaseModule(LIB_PATH);
      expect(typeof lib["smokeServiceLaunch"]).toBe("function");
      expect(existsSync(cliPath)).toBe(true);
      expect(statSync(cliPath).mode & 0o111).not.toBe(0);

      const runId = `p114-22-${process.pid}-${Date.now()}`;
      const logs: string[] = [];
      const launchFn = lib["smokeServiceLaunch"] as UnknownFn;
      const launchReport = await launchFn({
        runId,
        consumerDir,
        onLog: (line: string) => logs.push(line),
      });
      expect(launchReport).toBeDefined();
      expect(reportSucceeded(launchReport), `baseline service launch failed: ${stringifySafe(launchReport).slice(0, 1200)}`).toBe(true);

      if (isCompleteSmokeReport(launchReport)) {
        expect(hasVerifiedQuoteEvidence(launchReport)).toBe(true);
        expect(hasProvenanceEvidence(launchReport)).toBe(true);
        expect(hasZeroStaleEvidence(launchReport)).toBe(true);
        return;
      }

      const launchRecord = isRecord(launchReport) ? launchReport : {};
      const launchChecks = Array.isArray(launchRecord["checks"])
        ? (launchRecord["checks"] as unknown[]).filter(isRecord)
        : [];
      const firstCheck = launchChecks[0];
      const fallbackArgv = isRecord(firstCheck) && Array.isArray(firstCheck["argv"])
        ? (firstCheck["argv"] as unknown[]).filter((token): token is string => typeof token === "string")
        : [];

      const helpers = await discoverRuntimeHelpers();
      expect(
        helpers.length,
        "pack-and-smoke.ts must invoke a newly exported live reopen-quote smoke helper (or extend smokeServiceLaunch)",
      ).toBeGreaterThan(0);

      const helperDir = join(scratchDir, `helper-${runId}`);
      const helperDataDir = join(helperDir, "data");
      mkdirSync(helperDataDir, { recursive: true });
      const port = await reservePort();
      const serviceArgv = [
        process.execPath,
        cliPath,
        "serve",
        "--dir",
        helperDataDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ];
      const isolatedEnvFn = lib["isolatedSmokeEnv"];
      const isolatedEnv =
        typeof isolatedEnvFn === "function"
          ? (isolatedEnvFn as (dir: string) => Record<string, string | undefined>)(consumerDir)
          : { ...process.env, HOME: consumerDir, USERPROFILE: consumerDir };
      const options: Rec = {
        runId,
        consumerDir,
        dataDir: helperDataDir,
        root: consumerDir,
        cwd: consumerDir,
        workDir: helperDir,
        tmpDir: helperDir,
        tmpRoot: TMP_BASE,
        serviceDir: join(consumerDir, `service-smoke-${runId}`),
        unitDir: join(helperDir, "units"),
        host: "127.0.0.1",
        port,
        runtime: process.execPath,
        runtimePath: process.execPath,
        binary: process.execPath,
        command: process.execPath,
        cli: cliPath,
        cliPath,
        cliEntrypoint: cliPath,
        entrypoint: cliPath,
        serviceArgv,
        argv: serviceArgv,
        launchArgv: fallbackArgv.length > 0 ? fallbackArgv : serviceArgv,
        reactor: "bun",
        reactors: ["bun"],
        env: isolatedEnv,
        onLog: (line: string) => logs.push(line),
        log: (line: string) => logs.push(line),
        timeoutMs: 120_000,
        serviceLaunch: launchReport,
        serviceLaunchReport: launchReport,
        launchReport,
        launch: launchReport,
        smokeReport: launchReport,
        service: launchReport,
        consumer: { consumerDir },
        report: { runId, ok: true, consumer: { consumerDir }, consumerDir },
        claimKey: "release-smoke:reopen-quote",
        content: EXPECTED_POLICY,
        policy: EXPECTED_POLICY,
        policyQuote: EXPECTED_POLICY,
        quote: EXPECTED_QUOTE,
        quoteText: EXPECTED_QUOTE,
        expectedQuote: EXPECTED_QUOTE,
      };

      const failures: string[] = [];
      let verified: unknown;
      for (const helper of helpers) {
        try {
          const result = await invokeSmokeHelper(helper.fn, options, consumerDir, fallbackArgv.length > 0 ? fallbackArgv : serviceArgv, launchReport);
          if (isCompleteSmokeReport(result)) {
            verified = result;
            break;
          }
          failures.push(
            `${helper.name} returned an incomplete smoke report: ${stringifySafe(result).slice(0, 1200)}`,
          );
        } catch (error) {
          failures.push(`${helper.name} threw: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      expect(
        verified,
        `no invoked helper produced stop/reopen verified-quote + provenance + post-forget 0-stale evidence:\n${failures.join("\n")}`,
      ).toBeDefined();
      expect(reportSucceeded(verified)).toBe(true);
      expect(/reopen|restart/iu.test(stringifySafe(verified))).toBe(true);
      expect(/forget/iu.test(stringifySafe(verified))).toBe(true);
      expect(hasVerifiedQuoteEvidence(verified)).toBe(true);
      expect(hasProvenanceEvidence(verified)).toBe(true);
      expect(hasZeroStaleEvidence(verified)).toBe(true);
    },
    300_000,
  );
});
