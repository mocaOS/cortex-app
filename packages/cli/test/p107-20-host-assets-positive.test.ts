import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HERMES_PROVIDER_FILES,
  installHarness,
  smokeCheckHermesPlugin,
  SUPPORTED_HARNESSES,
} from "../src/installer.ts";
import { buildProjectSetupPlan, P96_MANAGED_MARKER } from "../src/p96-setup-plan.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..");

const SETUP_HOSTS = ["claude-code", "opencode", "pi", "hermes"] as const;
const SKILL_HOSTS = ["claude-code", "opencode", "pi", "hermes", "openclaw"] as const;
type SkillHost = (typeof SKILL_HOSTS)[number];
function skillSource(host: SkillHost): string {
  return join(REPO_ROOT, "apps", "skills-portal", "public", host, "SKILL.md");
}

const ADAPTER_PACKAGES = [
  {
    name: "@mocaos/cortex-opencode",
    dir: "packages/adapters/opencode",
    expectedDefaultExport: true,
  },
  {
    name: "@mocaos/cortex-pi",
    dir: "packages/adapters/pi",
    expectedDefaultExport: true,
  },
  {
    name: "@mocaos/cortex-openclaw",
    dir: "packages/adapters/openclaw",
    expectedDefaultExport: false,
  },
  {
    name: "@mocaos/cortex-claude-code",
    dir: "packages/adapters/claude-code",
    expectedDefaultExport: false,
  },
] as const;

interface ProfileFixture {
  root: string;
  home: string;
  project: string;
  hermesHome: string;
  nodeModules: string;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
});

function readJsonFile<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function withinDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function makeWritable(path: string): void {
  const info = statSync(path);
  chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) makeWritable(join(path, entry));
  }
}

function makeProfile(): ProfileFixture {
  const root = mkdtempSync(join(tmpdir(), "p107-20-host-assets-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  const hermesHome = join(root, "hermes-profile");
  const nodeModules = join(root, "node_modules");
  for (const dir of [home, project, hermesHome, nodeModules]) mkdirSync(dir, { recursive: true });
  writeText(
    join(root, "package.json"),
    `${JSON.stringify({ name: "p107-20-disposable-profile", private: true, type: "module" }, null, 2)}\n`,
  );
  for (const adapter of ADAPTER_PACKAGES) {
    const sourceDir = join(REPO_ROOT, adapter.dir);
    expect(existsSync(join(sourceDir, "package.json"))).toBe(true);
    const destDir = join(nodeModules, ...adapter.name.split("/"));
    mkdirSync(dirname(destDir), { recursive: true });
    cpSync(sourceDir, destDir, {
      recursive: true,
      filter: (sourcePath) => {
        const rel = relative(sourceDir, sourcePath);
        return (
          rel === "" ||
          rel === "package.json" ||
          rel === "src" ||
          rel.startsWith(`src${sep}`)
        );
      },
    });
    makeWritable(destDir);
  }
  // Local offline skill fixtures for the two generated skill entries.
  writeText(
    join(project, ".opencode", "skills", "cortex", "SKILL.md"),
    readFileSync(skillSource("opencode"), "utf8"),
  );
  writeText(
    join(home, ".openclaw", "skills", "cortex", "SKILL.md"),
    readFileSync(skillSource("openclaw"), "utf8"),
  );
  return { root, home, project, hermesHome, nodeModules };
}

const transpilers = new Map<string, Bun.Transpiler>();
function transpileCheck(path: string): string {
  const source = readFileSync(path, "utf8");
  expect(source.trim().length).toBeGreaterThan(20);
  const loader = path.endsWith(".tsx") ? ("tsx" as const) : ("ts" as const);
  let transpiler = transpilers.get(loader);
  if (!transpiler) {
    transpiler = new Bun.Transpiler({ loader });
    transpilers.set(loader, transpiler);
  }
  expect(() => transpiler.transformSync(source)).not.toThrow();
  return source;
}

function validateTsTree(entry: string, packageDir: string, seen = new Set<string>()): void {
  const absolute = resolve(entry);
  expect(withinDir(packageDir, absolute)).toBe(true);
  expect(existsSync(absolute)).toBe(true);
  expect(statSync(absolute).isFile()).toBe(true);
  if (seen.has(absolute)) return;
  seen.add(absolute);
  const source = transpileCheck(absolute);
  const pattern = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/gu;
  for (const match of source.matchAll(pattern)) {
    const spec = match[1];
    if (!spec) continue;
    const base = resolve(dirname(absolute), spec);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")];
    const target = candidates.find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    expect(target).toBeDefined();
    if (target) {
      expect(withinDir(packageDir, target)).toBe(true);
      validateTsTree(target, packageDir, seen);
    }
  }
}

function packageNameOf(specifier: string): string {
  if (specifier.startsWith("@")) {
    const [scope, rest] = specifier.split("/");
    if (!scope || !rest) throw new Error(`invalid scoped specifier: ${specifier}`);
    const at = rest.indexOf("@");
    return `${scope}/${at === -1 ? rest : rest.slice(0, at)}`;
  }
  const at = specifier.indexOf("@");
  return at === -1 ? specifier : specifier.slice(0, at);
}

interface ResolvedLocalPackage {
  packageName: string;
  packageDir: string;
  entryPath: string;
  manifest: { name?: unknown; version?: unknown; exports?: unknown; pi?: unknown };
}

function resolveInstalledPackageEntry(
  profile: ProfileFixture,
  specifier: string,
): ResolvedLocalPackage {
  expect(specifier).not.toMatch(/^(?:https?|git\+|file):/u);
  const packageName = packageNameOf(specifier);
  expect(packageName).toMatch(/^@mocaos\/cortex-[a-z0-9-]+$/u);
  const requireFromProfile = createRequire(join(profile.root, "package.json"));
  const entryPath = requireFromProfile.resolve(specifier);
  const packageDir = join(profile.nodeModules, ...packageName.split("/"));
  expect(existsSync(join(packageDir, "package.json"))).toBe(true);
  const realPackageDir = realpathSync(packageDir);
  const realEntryPath = realpathSync(entryPath);
  expect(withinDir(realPackageDir, realEntryPath)).toBe(true);
  const manifest = readJsonFile<ResolvedLocalPackage["manifest"]>(
    join(packageDir, "package.json"),
  );
  expect(manifest.name).toBe(packageName);
  expect(typeof manifest.version).toBe("string");
  expect(String(manifest.version)).toMatch(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u);
  const exportsField = manifest.exports as Record<string, unknown> | undefined;
  expect(exportsField?.["."]).toBe(`./${relative(packageDir, entryPath).split(sep).join("/")}`);
  validateTsTree(entryPath, packageDir);
  return { packageName, packageDir, entryPath, manifest };
}

function assertSkillFile(path: string): void {
  expect(existsSync(path)).toBe(true);
  expect(statSync(path).isFile()).toBe(true);
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/u);
  expect(lines[0]).toBe("---");
  const close = lines.indexOf("---", 1);
  expect(close).toBeGreaterThan(2);
  const frontmatter = lines.slice(1, close).join("\n");
  expect(frontmatter).toMatch(/^name:\s*\S+/mu);
  expect(frontmatter).toMatch(/^description:\s*\S+/mu);
  expect(lines.slice(close + 1).join("\n").trim().length).toBeGreaterThan(80);
}

function assertYamlFile(path: string, requiredEntry?: string): string {
  expect(existsSync(path)).toBe(true);
  const text = readFileSync(path, "utf8");
  expect(text.trim().length).toBeGreaterThan(40);
  expect(text).toMatch(/^name:\s*\S+/mu);
  expect(text).toMatch(/^version:\s*\S+/mu);
  if (requiredEntry !== undefined) {
    const entryMatch = text.match(/^entry:\s*([^\s#]+)\s*$/mu);
    expect(entryMatch).not.toBeNull();
    if (entryMatch?.[1]) expect(entryMatch[1]).toBe(requiredEntry);
  }
  return text;
}

function assertPythonSyntax(paths: string[], profile: ProfileFixture): void {
  expect(paths.length).toBeGreaterThan(0);
  const script = [
    "import ast, json, pathlib, sys",
    "files = json.loads(sys.argv[1])",
    "for raw in files:",
    "    path = pathlib.Path(raw)",
    "    if not path.is_file():",
    "        raise SystemExit(f'missing:{path}')",
    "    source = path.read_text(encoding='utf-8')",
    "    if not source.strip():",
    "        raise SystemExit(f'empty:{path}')",
    "    ast.parse(source, filename=str(path))",
    "print(json.dumps({'ok': True, 'checked': [str(pathlib.Path(p)) for p in files]}))",
  ].join("\n");
  const result = spawnSync("python3", ["-B", "-c", script, JSON.stringify(paths)], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: profile.home,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      PYTHONDONTWRITEBYTECODE: "1",
      NO_COLOR: "1",
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  const lines = (result.stdout ?? "")
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1] ?? "";
  const parsed = JSON.parse(last) as { ok?: boolean; checked?: string[] };
  expect(parsed.ok).toBe(true);
  expect(parsed.checked).toEqual(paths);
}

describe("p107-20 host assets positive control", () => {
  test("setup-generated adapter, plugin, and skill entries resolve locally offline with valid syntax and contents", () => {
    const profile = makeProfile();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      throw new Error(`offline violation: fetch(${String(args[0])})`);
    }) as unknown as typeof fetch;
    try {
      const plan = buildProjectSetupPlan({
        rootDir: profile.project,
        hosts: SETUP_HOSTS,
        enableLifecycleHooks: true,
        enableRepoSeed: true,
      });
      expect(plan.schema).toBe("cortex/p96-setup-plan@1");
      expect(plan.hooksEnabled).toBe(true);
      expect(plan.repoSeedEnabled).toBe(true);
      const expectedPlanPaths = [
        join(".claude", "settings.json"),
        join(".cortex", "repo-seed.json"),
        join(".hermes", "cortex.json"),
        ".mcp.json",
        join(".pi", "mcp.json"),
        join(".pi", "settings.json"),
        "opencode.json",
      ].sort();
      expect(
        plan.previewDiffs.map((diff) => relative(profile.project, diff.path)),
      ).toEqual(expectedPlanPaths);
      const planByPath = new Map<string, Record<string, unknown>>();
      for (const diff of plan.previewDiffs) {
        expect(diff.managedMarker).toBe(P96_MANAGED_MARKER);
        expect(diff.path.startsWith(profile.project + sep)).toBe(true);
        const parsed = JSON.parse(diff.content) as Record<string, unknown>;
        expect(parsed.cortexManaged).toBe(P96_MANAGED_MARKER);
        planByPath.set(relative(profile.project, diff.path), parsed);
        writeText(diff.path, diff.content);
      }
      const planOpencode = planByPath.get("opencode.json");
      expect(planOpencode?.plugins).toEqual(["@mocaos/cortex-opencode"]);
      const planPi = planByPath.get(join(".pi", "settings.json"));
      expect(planPi?.extensions).toEqual(["@mocaos/cortex-pi"]);

      const reports = [...SUPPORTED_HARNESSES].map((harness) => {
        const [report] = installHarness(harness, {
          homeDir: profile.home,
          projectDir: profile.project,
          hermesHome: profile.hermesHome,
        });
        if (!report) throw new Error(`missing install report for ${harness}`);
        return report;
      });
      expect(reports.map((report) => report.harness)).toEqual([...SUPPORTED_HARNESSES]);
      for (const report of reports) {
        expect(report.installed).toBe(true);
        expect(report.files.length).toBeGreaterThan(0);
        expect(report.files.every((file) => existsSync(file.path))).toBe(true);
      }
      const hermesReport = reports.find((report) => report.harness === "hermes");
      expect(hermesReport?.smoke?.ok).toBe(true);

      for (const diff of plan.previewDiffs) {
        const afterInstall = readJsonFile(diff.path);
        expect(afterInstall.cortexManaged).toBe(P96_MANAGED_MARKER);
      }

      const generatedJsonPaths = [
        join(profile.project, ".mcp.json"),
        join(profile.project, ".claude", "settings.json"),
        join(profile.project, "opencode.json"),
        join(profile.project, ".pi", "settings.json"),
        join(profile.project, ".pi", "mcp.json"),
        join(profile.project, ".hermes", "cortex.json"),
        join(profile.project, ".cortex", "repo-seed.json"),
        join(profile.home, ".claude", "settings.json"),
        join(profile.home, ".openclaw", "openclaw.json"),
        join(profile.hermesHome, "cortex.json"),
        join(profile.hermesHome, "plugins", "cortex", "status.json"),
      ];
      for (const path of generatedJsonPaths) {
        expect(existsSync(path)).toBe(true);
        expect(statSync(path).size).toBeGreaterThan(2);
        expect(() => readJsonFile(path)).not.toThrow();
      }

      const opencode = readJsonFile<{
        plugins?: unknown;
        skills?: unknown;
        mcp?: {
          servers?: Record<string, { url?: string; headers?: Record<string, string> }>;
        };
      }>(join(profile.project, "opencode.json"));
      const opencodePlugins = Array.isArray(opencode.plugins)
        ? opencode.plugins.filter((entry): entry is string => typeof entry === "string")
        : [];
      expect(opencodePlugins).toContain("@mocaos/cortex-opencode");
      expect(opencodePlugins.filter((entry) => entry === "@mocaos/cortex-opencode")).toHaveLength(1);
      const opencodeSkills = Array.isArray(opencode.skills)
        ? opencode.skills.filter((entry): entry is string => typeof entry === "string")
        : [];
      expect(opencodeSkills).toContain(".opencode/skills");
      expect(opencode.mcp?.servers?.cortex?.url).toBe("http://127.0.0.1:8787/mcp");
      expect(opencode.mcp?.servers?.cortex?.headers?.["X-API-Key"]).toBe("{env:CORTEX_API_KEY}");

      const piSettings = readJsonFile<{ extensions?: unknown }>(
        join(profile.project, ".pi", "settings.json"),
      );
      const piExtensions = Array.isArray(piSettings.extensions)
        ? piSettings.extensions.filter((entry): entry is string => typeof entry === "string")
        : [];
      expect(piExtensions).toContain("@mocaos/cortex-pi");
      expect(piExtensions.filter((entry) => entry === "@mocaos/cortex-pi")).toHaveLength(1);

      const openclaw = readJsonFile<{
        skills?: {
          entries?: Record<string, { enabled?: unknown; env?: Record<string, unknown> }>;
        };
      }>(join(profile.home, ".openclaw", "openclaw.json"));
      const clawSkillEntry = openclaw.skills?.entries?.cortex;
      expect(clawSkillEntry?.enabled).toBe(true);
      expect(clawSkillEntry?.env?.CORTEX_URL).toBe("http://127.0.0.1:8787");
      expect(clawSkillEntry?.env?.CORTEX_API_KEY).toBe("${CORTEX_API_KEY}");
      expect(clawSkillEntry?.env?.CORTEX_SCOPE).toBe("private");
      expect(Object.keys(clawSkillEntry?.env ?? {}).sort()).toEqual([
        "CORTEX_API_KEY",
        "CORTEX_SCOPE",
        "CORTEX_URL",
      ]);

      for (const skillEntry of opencodeSkills) {
        expect(skillEntry.startsWith(".")).toBe(true);
        const skillDir = resolve(profile.project, skillEntry);
        expect(withinDir(profile.project, skillDir)).toBe(true);
        expect(existsSync(skillDir)).toBe(true);
        expect(statSync(skillDir).isDirectory()).toBe(true);
        const skillFile = join(skillDir, "cortex", "SKILL.md");
        expect(withinDir(profile.project, resolve(skillFile))).toBe(true);
        assertSkillFile(skillFile);
      }
      assertSkillFile(join(profile.home, ".openclaw", "skills", "cortex", "SKILL.md"));
      for (const host of SKILL_HOSTS) assertSkillFile(skillSource(host));

      const resolvedPackages = new Map<string, ResolvedLocalPackage>();
      for (const adapter of ADAPTER_PACKAGES) {
        const resolved = resolveInstalledPackageEntry(profile, adapter.name);
        resolvedPackages.set(adapter.name, resolved);
        if (adapter.expectedDefaultExport) {
          expect(readFileSync(resolved.entryPath, "utf8")).toMatch(
            /export\s+(?:default\b|\{[^}]*\bdefault\b)/u,
          );
        }
      }
      expect(resolvedPackages.get("@mocaos/cortex-opencode")?.entryPath.endsWith(join("src", "index.ts"))).toBe(true);
      const piResolved = resolvedPackages.get("@mocaos/cortex-pi");
      expect(piResolved).toBeDefined();
      if (piResolved) {
        const piManifest = piResolved.manifest as { pi?: { extensions?: unknown } };
        const piPackageExtensions = Array.isArray(piManifest.pi?.extensions)
          ? piManifest.pi.extensions.filter((entry): entry is string => typeof entry === "string")
          : [];
        expect(piPackageExtensions.length).toBeGreaterThan(0);
        for (const extension of piPackageExtensions) {
          const resolvedExtension = resolve(piResolved.packageDir, extension);
          expect(withinDir(piResolved.packageDir, resolvedExtension)).toBe(true);
          expect(existsSync(resolvedExtension)).toBe(true);
          validateTsTree(resolvedExtension, piResolved.packageDir);
        }
        expect(
          piPackageExtensions.map((extension) => resolve(piResolved.packageDir, extension)),
        ).toContain(piResolved.entryPath);
        expect(readFileSync(piResolved.entryPath, "utf8")).toMatch(/export\s+default\b/u);
      }

      const openclawResolved = resolvedPackages.get("@mocaos/cortex-openclaw");
      expect(openclawResolved).toBeDefined();
      if (openclawResolved) {
        const openclawConfigSource = readFileSync(
          join(openclawResolved.packageDir, "src", "config.ts"),
          "utf8",
        );
        const defaultSkillSourceMatch = openclawConfigSource.match(
          /CORTEX_OPENCLAW_DEFAULT_SKILL_SOURCE\s*=\s*"([^"]+)"/u,
        );
        expect(defaultSkillSourceMatch).not.toBeNull();
        if (defaultSkillSourceMatch?.[1]) {
          const localSkillDir = resolve(REPO_ROOT, defaultSkillSourceMatch[1]);
          expect(existsSync(localSkillDir)).toBe(true);
          assertSkillFile(join(localSkillDir, "SKILL.md"));
        }
      }

      const hermesPluginDir = join(profile.hermesHome, "plugins", "cortex");
      for (const filename of HERMES_PROVIDER_FILES) {
        const installed = join(hermesPluginDir, filename);
        expect(existsSync(installed)).toBe(true);
        expect(statSync(installed).size).toBeGreaterThan(0);
        expect(withinDir(hermesPluginDir, resolve(installed))).toBe(true);
        expect(readFileSync(installed, "utf8")).toBe(
          readFileSync(join(REPO_ROOT, "packages", "adapters", "hermes", filename), "utf8"),
        );
      }
      const hermesStatus = readJsonFile<{
        provider?: unknown;
        entry?: unknown;
        files?: unknown;
        install_smoke?: { ok?: unknown };
      }>(join(hermesPluginDir, "status.json"));
      expect(hermesStatus.provider).toBe("cortex");
      expect(hermesStatus.entry).toBe("__init__.py");
      expect(Array.isArray(hermesStatus.files)).toBe(true);
      expect([...(hermesStatus.files as string[])].sort()).toEqual(
        [...HERMES_PROVIDER_FILES].sort(),
      );
      expect(hermesStatus.install_smoke?.ok).toBe(true);
      const pluginYaml = assertYamlFile(join(hermesPluginDir, "plugin.yaml"), "__init__.py");
      expect(pluginYaml).toMatch(/^name:\s*cortex\s*$/mu);
      assertYamlFile(join(hermesPluginDir, "plugin-catalog-entry.yaml"));
      expect(readFileSync(join(hermesPluginDir, "README.md"), "utf8").trim().length).toBeGreaterThan(40);
      expect(readFileSync(join(hermesPluginDir, "__init__.py"), "utf8")).toMatch(
        /^__version__\s*=\s*"[^"]+"/mu,
      );
      const hermesPyFiles = HERMES_PROVIDER_FILES.filter((filename) =>
        filename.endsWith(".py"),
      ).map((filename) => join(hermesPluginDir, filename));
      assertPythonSyntax(hermesPyFiles, profile);
      const smoke = smokeCheckHermesPlugin(hermesPluginDir);
      expect(smoke.ok).toBe(true);
      expect(smoke.compiled).toBe(true);
      expect(smoke.imported).toBe(true);
      expect(smoke.detail).toBe("provider_import_ok");
      expect(smoke.files).toEqual(
        hermesPyFiles.map((path) => relative(hermesPluginDir, path)).sort(),
      );

      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
