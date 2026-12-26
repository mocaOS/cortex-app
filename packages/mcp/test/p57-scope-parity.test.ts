/**
 * Wave 57 — standalone MCP scope/store parity and env precedence.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import { parseArgs, resolveDefaultMcpDbPath } from "../src/cli.ts";
import {
  createMcpEngineFromEnv,
  McpScopeAmbiguityError,
} from "../src/startup-models.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-p57-mcp-scope-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("p57 standalone MCP legacy store and env parity", () => {
  test("opens a legacy literal-private store non-destructively without inserting scope:private", () => {
    const dir = tempDir();
    const dbPath = join(dir, "cortex.db");
    const signer = generateKeypair("human:p57-legacy", "human");
    const seed = new CortexEngine({ dbPath, ensureDefaultScope: false });
    try {
      seed.registerPrincipal(signer);
      seed.createScope({ id: "private", name: "Legacy private", kind: "private" }, signer);
    } finally {
      seed.close();
    }

    const startup = createMcpEngineFromEnv({ dbPath, scopeId: "private", env: {} });
    try {
      expect(startup.scopeId).toBe("private");
      expect(startup.scope.ambiguous).toBe(false);
      expect(startup.scope.candidates).toEqual(["private"]);
      expect(startup.getScope("private")).toBeDefined();
      expect(startup.getScope(DEFAULT_PRIVATE_SCOPE_ID)).toBeUndefined();
    } finally {
      startup.close();
    }

    const reopened = new CortexEngine({ dbPath, ensureDefaultScope: false });
    try {
      expect(reopened.listScopes().map((scope) => scope.id).sort()).toEqual(["private"]);
    } finally {
      reopened.close();
    }
  });

  test("throws McpScopeAmbiguityError without mutating a store that already has both scopes", () => {
    const dir = tempDir();
    const dbPath = join(dir, "cortex.db");
    const seed = new CortexEngine({ dbPath });
    try {
      seed.createScope({ id: "private", name: "Legacy private", kind: "private" });
    } finally {
      seed.close();
    }

    let error: unknown;
    try {
      createMcpEngineFromEnv({ dbPath, scopeId: "private", env: {} });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(McpScopeAmbiguityError);
    expect((error as McpScopeAmbiguityError).code).toBe("scope_ambiguous");
    expect((error as McpScopeAmbiguityError).candidates).toEqual([
      "private",
      DEFAULT_PRIVATE_SCOPE_ID,
    ]);

    const reopened = new CortexEngine({ dbPath, ensureDefaultScope: false });
    try {
      expect(reopened.listScopes().map((scope) => scope.id).sort()).toEqual([
        "private",
        DEFAULT_PRIVATE_SCOPE_ID,
      ]);
    } finally {
      reopened.close();
    }
  });

  test("uses CORTEX_DATA_DIR only for default database path", () => {
    const home = tempDir();
    const dataDir = join(home, "data");
    const legacyDir = join(home, "legacy");
    expect(existsSync(dataDir)).toBe(false);
    const legacyDirKey = ["CORTEX", "DIR"].join("_");

    const withDataDir = parseArgs([], {
      HOME: home,
      CORTEX_DATA_DIR: dataDir,
      [legacyDirKey]: legacyDir,
    });
    expect(withDataDir.dbPath).toBe(join(dataDir, "cortex.db"));

    const legacyOnly = parseArgs([], {
      HOME: home,
      [legacyDirKey]: legacyDir,
    });
    expect(legacyOnly.dbPath).toBe(join(home, ".cortex", "cortex.db"));

    expect(resolveDefaultMcpDbPath({ HOME: home, CORTEX_DATA_DIR: dataDir })).toBe(
      join(dataDir, "cortex.db"),
    );
  });
});
