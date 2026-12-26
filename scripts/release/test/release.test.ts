/**
 * Hermetic release-gate tests.
 *
 * The unit cases pin the manifest rewriting rules; the final case runs the whole
 * pipeline for real — stage, bundled declarations, `npm pack`, offline install
 * into an empty directory, CLI/MCP/import smoke on Bun *and* Node 22 — and
 * asserts the shipped tarballs are self-contained.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  PACKAGES,
  TMP_ROOT,
  VERSION,
  auditManifest,
  enforceNodeShebang,
  externalImports,
  isolatedSmokeEnv,
  rewriteDeclarationExtensions,
  rewriteWorkspaceVersions,
  runPipeline,
} from "../lib.ts";

const scratch = join(TMP_ROOT, `cortex-release-test-${process.pid}`);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function stagedManifest() {
  return {
    name: "@mocaos/cortex-example",
    version: VERSION,
    type: "module",
    description: "example",
    license: "Apache-2.0",
    repository: { type: "git", url: "https://github.com/mocaOS/cortex-app.git" },
    engines: { node: ">=22" },
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" },
    },
    types: "./dist/index.d.ts",
    files: ["dist", "README.md", "LICENSE"],
    dependencies: { "@mocaos/cortex-core": VERSION },
  };
}

describe("workspace dependency rewriting", () => {
  test("workspace ranges become the exact release version", () => {
    expect(
      rewriteWorkspaceVersions({
        "@mocaos/cortex-core": "workspace:*",
        "@mocaos/cortex-sync": "workspace:^",
        zod: "^3.24.2",
      }),
    ).toEqual({
      "@mocaos/cortex-core": VERSION,
      "@mocaos/cortex-sync": VERSION,
      zod: "^3.24.2",
    });
  });

  test("undefined dependencies rewrite to an empty object", () => {
    expect(rewriteWorkspaceVersions(undefined)).toEqual({});
  });
});

describe("manifest audit", () => {
  test("a staged manifest with dist exports passes", () => {
    const audit = auditManifest(stagedManifest(), { dir: "packages/example", requireStagedShape: true });
    expect(audit.issues).toEqual([]);
    expect(audit.ok).toBe(true);
  });

  test("source-style manifests report every publish gap", () => {
    const audit = auditManifest({
      name: "@mocaos/cortex-broken",
      version: VERSION,
      type: "module",
      license: "MIT",
      exports: { ".": "./src/index.ts" },
      files: ["src"],
      bin: { broken: "./src/bin.ts" },
      dependencies: { "@mocaos/cortex-core": "workspace:*" },
    });
    expect(audit.ok).toBe(false);
    expect(audit.issues.join("\n")).toContain('missing "repository"');
    expect(audit.issues.join("\n")).toContain('"files" must include "dist"');
    expect(audit.issues.join("\n")).toContain('"exports"."." must be a built .js entry');
    expect(audit.issues.join("\n")).toContain('bin "broken" must target a built .js file');
    expect(audit.issues.join("\n")).toContain("still uses a workspace: range");
    expect(audit.issues.join("\n")).toContain("license must be Apache-2.0");
  });

  test("workspace-only packages are not held to publish fields", () => {
    const audit = auditManifest(
      { name: "@mocaos/demo", version: VERSION, license: "Apache-2.0", private: true },
      { dir: "demos/demo", published: false },
    );
    expect(audit.issues).toEqual([]);
  });
});

describe("bundle and bin hygiene", () => {
  test("node builtins are not mistaken for runtime dependencies", () => {
    const source = [
      'import { createServer } from "http";',
      'import { readFileSync } from "node:fs";',
      'import { z } from "zod";',
      'import { CortexEngine } from "@mocaos/cortex-core";',
      'import { local } from "./local.js";',
      'const mod = requireFromHere("bun:sqlite");',
    ].join("\n");
    expect(externalImports(source)).toEqual(["@mocaos/cortex-core", "zod"]);
  });

  test("bun shebangs are rewritten to node and the bin becomes executable", () => {
    mkdirSync(scratch, { recursive: true });
    const bin = join(scratch, "cortex.js");
    writeFileSync(bin, '#!/usr/bin/env bun\nconsole.log("hi");\n');
    const result = enforceNodeShebang(bin);
    expect(result.rewritten).toBe(true);
    expect(readFileSync(bin, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
    expect(readFileSync(bin, "utf8")).toContain('console.log("hi");');
    expect(statSync(bin).mode & 0o111).not.toBe(0);
  });

  test("shebangless entries get a node shebang prepended", () => {
    mkdirSync(scratch, { recursive: true });
    const bin = join(scratch, "plain.js");
    writeFileSync(bin, "export const ok = true;\n");
    enforceNodeShebang(bin);
    expect(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  test("declaration imports are rewritten from .ts to .js", () => {
    const dir = join(scratch, "decl");
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "index.d.ts"), 'export * from "./types.ts";\n');
    writeFileSync(join(dir, "nested", "x.d.ts"), 'import { y } from "../y.ts";\ntype Z = import("./z.ts").Z;\n');
    expect(rewriteDeclarationExtensions(dir)).toBe(2);
    expect(readFileSync(join(dir, "index.d.ts"), "utf8")).toContain('"./types.js"');
    const nested = readFileSync(join(dir, "nested", "x.d.ts"), "utf8");
    expect(nested).toContain('"../y.js"');
    expect(nested).toContain('"./z.js"');
  });

  test("isolatedSmokeEnv strips every ambient CORTEX_* var and pins HOME to the consumer dir", () => {
    const clean = isolatedSmokeEnv("/tmp/opencode/consumer-isolated", {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/operator",
      CORTEX_URL: "http://127.0.0.1:8787",
      CORTEX_SCOPE: "scope:prod",
      CORTEX_API_KEY: "cortex_rw_secret",
      CORTEX_DB: "/var/lib/cortex/prod.db",
      CORTEX_LLM_BASE_URL: "https://proxy.example.test/v1",
      LANG: "C.UTF-8",
    });
    expect(clean.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(clean.LANG).toBe("C.UTF-8");
    expect(clean.HOME).toBe("/tmp/opencode/consumer-isolated");
    expect(clean.USERPROFILE).toBe("/tmp/opencode/consumer-isolated");
    for (const key of Object.keys(clean)) {
      expect(key.startsWith("CORTEX_")).toBe(false);
    }
  });
});

describe("monorepo version parity", () => {
  test("every publishable manifest, runtime constant, Hermes file, Python SDK, Rust crate and OpenAPI spec matches release VERSION", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const readText = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");
    const readJsonVersion = (rel: string): string =>
      (JSON.parse(readText(rel)) as { version: string }).version;
    const matchGroup = (rel: string, pattern: RegExp): string => {
      const m = readText(rel).match(pattern);
      expect(m, `${rel} did not match ${pattern}`).not.toBeNull();
      return m![1]!;
    };

    // Root + publishable npm packages
    expect(readJsonVersion("package.json")).toBe(VERSION);
    for (const spec of PACKAGES) {
      expect(readJsonVersion(join(spec.dir, "package.json"))).toBe(VERSION);
    }

    // TypeScript runtime version constants
    expect(
      matchGroup("packages/core/src/version.ts", /CORTEX_CORE_VERSION\s*=\s*"([^"]+)"/),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/cli/src/version.ts", /CORTEX_VERSION\s*=\s*"([^"]+)"/),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/sdk/src/types.ts", /SDK_VERSION\s*=\s*"([^"]+)"/),
    ).toBe(VERSION);

    // Python SDK
    expect(
      matchGroup("packages/sdk-python/pyproject.toml", /^version\s*=\s*"([^"]+)"/m),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/sdk-python/cortex_memory/client.py", /^SDK_VERSION\s*=\s*"([^"]+)"/m),
    ).toBe(VERSION);

    // Hermes adapter (all 5 versioned files — prevents doctor/status drift!)
    expect(
      matchGroup("packages/adapters/hermes/__init__.py", /^__version__\s*=\s*"([^"]+)"/m),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/adapters/hermes/client.py", /^CLIENT_VERSION\s*=\s*"([^"]+)"/m),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/adapters/hermes/cli.py", /^CLI_VERSION\s*=\s*"([^"]+)"/m),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/adapters/hermes/plugin.yaml", /^version:\s*"?([^\s"]+)"?/m),
    ).toBe(VERSION);
    expect(
      matchGroup("packages/adapters/hermes/plugin-catalog-entry.yaml", /^version:\s*"?([^\s"]+)"?/m),
    ).toBe(VERSION);

    // Native Rust daemon + OpenAPI spec
    expect(
      matchGroup("native/cortexd/Cargo.toml", /^version\s*=\s*"([^"]+)"/m),
    ).toBe(VERSION);
    expect(
      matchGroup("apps/docs/apis/openapi.yaml", /^\s*version:\s*([^\s]+)/m),
    ).toBe(VERSION);
  });
});

describe("real tarball release gate", () => {
  test(
    "packs five tarballs, installs them in an empty dir and runs on Bun + Node 22",
    async () => {
      const report = await runPipeline({ runId: `test-${process.pid}` });

      expect(report.ok).toBe(true);
      expect(report.tarballs).toHaveLength(PACKAGES.length);
      for (const tarball of report.tarballs) {
        expect(tarball.bytes).toBeGreaterThan(1024);
        expect(tarball.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(existsSync(tarball.path)).toBe(true);
      }

      // Runtime dependency sets are exactly the published siblings.
      const byName = new Map(report.packages.map((pkg) => [pkg.name, pkg]));
      for (const spec of PACKAGES) {
        const staged = byName.get(spec.name);
        expect(staged).toBeDefined();
        expect(staged?.audit.ok).toBe(true);
        for (const [name, range] of Object.entries(staged?.dependencies ?? {})) {
          expect(range).toBe(VERSION);
          expect(PACKAGES.map((pkg) => pkg.name)).toContain(name);
        }
      }

      // The tarballs really install; nothing resolves back into the monorepo.
      const installedRoot = join(report.consumer.consumerDir, "node_modules", "@mocaos");
      for (const spec of PACKAGES) {
        const installed = join(installedRoot, spec.name.replace("@mocaos/", ""));
        expect(existsSync(join(installed, "package.json"))).toBe(true);
        const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
        expect(manifest.version).toBe(VERSION);
        expect(manifest.exports["."].import).toBe("./dist/index.js");
        expect(manifest.files).toContain("dist");
        for (const range of Object.values(manifest.dependencies ?? {})) {
          expect(String(range)).not.toContain("workspace:");
        }
        expect(existsSync(join(installed, "dist", "index.js"))).toBe(true);
        expect(existsSync(join(installed, "dist", "index.d.ts"))).toBe(true);
      }

      const cliManifest = JSON.parse(
        readFileSync(join(installedRoot, "cortex", "package.json"), "utf8"),
      );
      expect(cliManifest.bin).toEqual({ cortex: "./dist/cortex.js" });
      const cliBin = join(installedRoot, "cortex", "dist", "cortex.js");
      expect(readFileSync(cliBin, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
      expect(statSync(cliBin).mode & 0o111).not.toBe(0);

      const mcpBin = join(installedRoot, "cortex-mcp", "dist", "cortex-mcp.js");
      expect(readFileSync(mcpBin, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");

      const piManifest = JSON.parse(
        readFileSync(join(installedRoot, "cortex-pi", "package.json"), "utf8"),
      );
      expect(piManifest.pi.extensions).toEqual(["./dist/index.js"]);

      // Both reactors execute the full CLI, MCP and import surface.
      expect(report.consumer.reactors.map((reactor) => reactor.reactor)).toEqual(["node", "bun"]);
      for (const reactor of report.consumer.reactors) {
        expect(reactor.failures).toEqual([]);
        expect(reactor.ok).toBe(true);
        expect(reactor.cli.init && reactor.cli.record && reactor.cli.recall && reactor.cli.verify).toBe(true);
        expect(reactor.cli.evidenceId?.startsWith("ev_")).toBe(true);
        expect(reactor.mcp.protocolVersion).toBe("2026-07-28");
        expect(reactor.mcp.tools).toBe(8);
        expect(reactor.imports.client).toBe(true);
        expect(reactor.imports.pi).toBe(true);
        expect(reactor.imports.tools).toBe(6);
      }

      // No staged declaration leaks an unpublished package specifier.
      for (const spec of PACKAGES) {
        const dist = join(report.packRoot, "packages", spec.short, "dist");
        const stack = [dist];
        while (stack.length > 0) {
          const dir = stack.pop() as string;
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) stack.push(path);
            else if (path.endsWith(".d.ts")) {
              const source = readFileSync(path, "utf8");
              for (const bundled of ["@mocaos/cortex-feeders", "@mocaos/cortex-connectors", "@mocaos/cortex-parsers", "@mocaos/cortex-sync", "@mocaos/cortex-worker", "@mocaos/cortex-inspector"]) {
                if (path.includes("vendor")) continue;
                expect(source).not.toContain(`"${bundled}"`);
              }
            }
          }
        }
      }
    },
    600_000,
  );
});
