/**
 * Wave 107 p107-28 — missing host plugin asset must never be reported as
 * loaded or usable (negative counterexamples with matched recovery controls).
 *
 * Host assets are the shipped adapter plugin assets the installer binds into a
 * host profile. When an asset is absent from the disposable package root (the
 * installer source package or the installed Hermes plugin package), the
 * installer and doctor must:
 *   - never report `loaded` / `usable` (or a passing check) for that plugin,
 *   - mark the capability explicitly `unavailable`,
 *   - name the full path of the missing asset in the diagnostic/status record.
 *
 * Matched controls on the same fixtures prove the checks are discriminating:
 * an intact disposable package root installs and doctor-passes, and reinstalling
 * from intact shipped assets repairs a removed installed asset.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  installHarness,
  smokeCheckHermesPlugin,
  type HarnessInstallReport,
} from "../src/installer.ts";
import {
  inspectHermesHarness,
  runCortexDoctor,
  type DoctorReport,
} from "../src/p64-doctor.ts";
import { buildProjectSetupPlan } from "../src/p96-setup-plan.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const HERMES_ASSET = "__init__.py";
const SIBLING_ASSET = "client.py";
const MANIFEST_ASSET = "plugin.yaml";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function baseEnv(home: string, hermesHome: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    HERMES_HOME: hermesHome,
  };
}

function assertNeverReportedLoadedOrUsable(value: unknown, label: string): string {
  const text = JSON.stringify(value);
  expect(text, `${label} must not report loaded:true`).not.toMatch(/"loaded"\s*:\s*true/iu);
  expect(text, `${label} must not report usable:true`).not.toMatch(/"usable"\s*:\s*true/iu);
  expect(text, `${label} must not report status loaded/usable`).not.toMatch(
    /"status"\s*:\s*"(?:loaded|usable)"/iu,
  );
  return text;
}

function assertExplicitlyUnavailable(text: string, missingAssetPath: string, label: string): void {
  expect(text, `${label} must explicitly mark the capability unavailable`).toMatch(
    /unavailable/iu,
  );
  expect(text, `${label} must name the missing asset path ${missingAssetPath}`).toContain(
    missingAssetPath,
  );
}

interface DisposablePackageRoot {
  root: string;
  missingSourceAsset: string;
  installer: typeof import("../src/installer.ts");
}

async function disposablePackageRoot(
  prefix: string,
  removeAdapterAsset?: string,
): Promise<DisposablePackageRoot> {
  const root = tempDir(prefix);
  cpSync(join(REPO_ROOT, "packages/cli/src"), join(root, "packages/cli/src"), {
    recursive: true,
  });
  cpSync(join(REPO_ROOT, "packages/adapters/hermes"), join(root, "packages/adapters/hermes"), {
    recursive: true,
  });
  chmodSync(join(root, "packages/adapters/hermes"), 0o755);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  const missingSourceAsset = join(
    root,
    "packages/adapters/hermes",
    removeAdapterAsset ?? SIBLING_ASSET,
  );
  if (removeAdapterAsset !== undefined) {
    rmSync(missingSourceAsset, { force: true });
    expect(existsSync(missingSourceAsset)).toBe(false);
  }
  const installer = (await import(
    pathToFileURL(join(root, "packages/cli/src/installer.ts")).href
  )) as typeof import("../src/installer.ts");
  return { root, missingSourceAsset, installer };
}

function cleanHermesFixture(): {
  home: string;
  project: string;
  hermesHome: string;
  pluginDir: string;
  report: HarnessInstallReport;
} {
  const home = tempDir("p107-28-home-");
  const project = tempDir("p107-28-project-");
  const hermesHome = join(home, ".hermes");
  const pluginDir = join(hermesHome, "plugins", "cortex");
  mkdirSync(pluginDir, { recursive: true });
  const [report] = installHarness("hermes", { homeDir: home, projectDir: project });
  if (!report) throw new Error("hermes install produced no report");
  return { home, project, hermesHome, pluginDir, report };
}

function seedStore(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const engine = new CortexEngine({ dbPath });
  try {
    const signer = generateKeypair("human:p107-28-seed", "human");
    engine.registerPrincipal(signer);
    if (!engine.getScope("scope:private")) {
      engine.createScope({ id: "scope:private", name: "Private", kind: "private" }, signer);
    }
  } finally {
    engine.close();
  }
}

describe("p107-28 host assets negative — missing adapter asset is explicitly unavailable", () => {
  test("counterexample 1 — installer in a disposable package root missing client.py never claims loaded/usable and names the missing asset", async () => {
    const { root, missingSourceAsset, installer } = await disposablePackageRoot(
      "p107-28-pkg-installer-",
      SIBLING_ASSET,
    );
    const home = tempDir("p107-28-inst-home-");
    const project = tempDir("p107-28-inst-project-");
    const hermesHome = join(home, ".hermes");
    mkdirSync(hermesHome, { recursive: true });

    const [report] = installer.installHarness("hermes", {
      homeDir: home,
      projectDir: project,
    });
    expect(report).toBeDefined();
    expect(report?.smoke?.ok).toBe(false);
    expect(report?.smoke?.compiled).toBe(false);
    expect(report?.smoke?.imported).toBe(false);
    // The copied status marker must not claim a healthy plugin either.
    const statusPath = join(hermesHome, "plugins", "cortex", "status.json");
    const status = JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
    expect((status.install_smoke as { ok?: boolean } | undefined)?.ok).toBe(false);

    const combined = `${assertNeverReportedLoadedOrUsable(report, "installer report")}\n${
      assertNeverReportedLoadedOrUsable(status, "status.json")
    }`;
    assertExplicitlyUnavailable(combined, missingSourceAsset, "installer status");
    // The missing path is under the disposable package root, not the ambient repo.
    expect(missingSourceAsset.startsWith(root)).toBe(true);
  });

  test("counterexample 2 — doctor with removed installed client.py/plugin.yaml never reports loaded/usable and names the full missing path", async () => {
    const { home, project, hermesHome, pluginDir } = cleanHermesFixture();
    const removed = join(pluginDir, MANIFEST_ASSET);
    rmSync(removed, { force: true });
    expect(existsSync(removed)).toBe(false);

    const smoke = smokeCheckHermesPlugin(pluginDir);
    expect(smoke.ok).toBe(false);
    expect(smoke.compiled).toBe(false);
    expect(smoke.imported).toBe(false);
    const smokeText = `${smoke.detail}\n${smoke.error ?? ""}\n${JSON.stringify(smoke)}`;
    assertExplicitlyUnavailable(smokeText, removed, "smokeCheckHermesPlugin");

    const env = baseEnv(home, hermesHome);
    const harness = inspectHermesHarness(home, env);
    const harnessText = assertNeverReportedLoadedOrUsable(harness, "doctor harness report");
    assertExplicitlyUnavailable(harnessText, removed, "doctor harness report");

    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd: project,
      platform: "linux",
      harness: "hermes",
      env,
    });
    const check = report.checks.find((entry) => entry.id === "harness-hermes");
    expect(check).toBeDefined();
    expect(check?.ok).toBe(false);
    expect(check?.status).toBe("fail");
    const doctorText = assertNeverReportedLoadedOrUsable(
      { harnesses: report.harnesses?.hermes, check },
      "doctor report harness check",
    );
    assertExplicitlyUnavailable(doctorText, removed, "doctor harness check");
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
  });

  test("counterexample 3 — doctor with missing plugin entrypoint __init__.py explicitly marks unavailable with the asset path", async () => {
    const { home, project, hermesHome, pluginDir } = cleanHermesFixture();
    const entrypoint = join(pluginDir, HERMES_ASSET);
    rmSync(entrypoint, { force: true });
    expect(existsSync(entrypoint)).toBe(false);

    const env = baseEnv(home, hermesHome);
    const harness = inspectHermesHarness(home, env);
    expect(harness.imports).toBe(false);
    expect(harness.compiles).toBe(false);
    const harnessText = assertNeverReportedLoadedOrUsable(harness, "doctor entrypoint report");
    assertExplicitlyUnavailable(harnessText, entrypoint, "doctor entrypoint report");

    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd: project,
      platform: "linux",
      harness: "hermes",
      env,
    });
    expect(report.capabilities?.hermes.usable).toBe(false);
    expect(report.capabilities?.hermes.status).toBe("unavailable");
    const hermesUsableEntry = report.capabilities?.usable.find(
      (entry) => entry.id === "hermes",
    );
    expect(hermesUsableEntry?.usable).toBe(false);
    expect(hermesUsableEntry?.status).toBe("unavailable");
    // A broken Hermes plugin must not poison the independent local store.
    expect(report.capabilities?.local_store.usable).toBe(true);
    expect(report.capabilities?.local_store.status).toBe("usable");
    const doctorText = assertNeverReportedLoadedOrUsable(
      {
        harnesses: report.harnesses?.hermes,
        hermes: report.capabilities?.hermes,
        hermesUsableEntry,
        harnessCheck: report.checks.find((entry) => entry.id === "harness-hermes"),
      },
      "doctor report with missing entrypoint",
    );
    assertExplicitlyUnavailable(doctorText, entrypoint, "doctor report");
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
  });

  test("matched recovery control A — intact disposable package root installs, doctor passes, and p96 plan reports no loaded claim", async () => {
    const { installer } = await disposablePackageRoot("p107-28-pkg-clean-");
    const home = tempDir("p107-28-ctrl-home-");
    const project = tempDir("p107-28-ctrl-project-");
    const hermesHome = join(home, ".hermes");
    mkdirSync(hermesHome, { recursive: true });

    const [report] = installer.installHarness("hermes", {
      homeDir: home,
      projectDir: project,
    });
    expect(report?.smoke?.ok).toBe(true);
    expect(report?.smoke?.compiled).toBe(true);
    expect(report?.smoke?.imported).toBe(true);

    const pluginDir = join(hermesHome, "plugins", "cortex");
    const env = baseEnv(home, hermesHome);
    const harness = inspectHermesHarness(home, env);
    expect(harness.installed).toBe(true);
    expect(harness.compiles).toBe(true);
    expect(harness.imports).toBe(true);

    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    const doctor = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd: project,
      platform: "linux",
      harness: "hermes",
      env,
    });
    const check = doctor.checks.find((entry) => entry.id === "harness-hermes");
    expect(check?.ok).toBe(true);
    expect(check?.status).toBe("pass");

    // The pure setup planner only configures host entries; it must not pre-claim
    // that a package-name plugin reference is loaded/usable before resolution.
    const plan = buildProjectSetupPlan({
      rootDir: tempDir("p107-28-plan-root-"),
      hosts: ["opencode", "pi"],
      enableLifecycleHooks: true,
    });
    const planText = assertNeverReportedLoadedOrUsable(plan, "p96 setup plan");
    expect(planText).toContain("@mocaos/cortex-opencode");
    expect(planText).toContain("@mocaos/cortex-pi");
    expect(existsSync(join(pluginDir, HERMES_ASSET))).toBe(true);
  });

  test("matched recovery control B — reinstalling from intact shipped assets repairs the missing installed asset", async () => {
    const { home, project, hermesHome, pluginDir } = cleanHermesFixture();
    const removed = join(pluginDir, SIBLING_ASSET);
    rmSync(removed, { force: true });
    expect(existsSync(removed)).toBe(false);

    // Broken state is visible to doctor first.
    const env = baseEnv(home, hermesHome);
    expect(inspectHermesHarness(home, env).imports).toBe(false);

    // Reinstall copies the shipped adapter asset back and doctor recovers.
    const [repaired] = installHarness("hermes", { homeDir: home, projectDir: project });
    expect(repaired?.smoke?.ok).toBe(true);
    expect(repaired?.smoke?.compiled).toBe(true);
    expect(repaired?.smoke?.imported).toBe(true);
    expect(existsSync(removed)).toBe(true);
    const harness = inspectHermesHarness(home, env);
    expect(harness.installed).toBe(true);
    expect(harness.compiles).toBe(true);
    expect(harness.imports).toBe(true);
  });
});
