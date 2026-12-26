import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  CORTEX_DATA_FENCE_CLOSE,
  CORTEX_DATA_FENCE_OPEN,
  OPENCODE_V2_PLUGIN_ID,
  buildOpenCodeConfig,
  buildOpenCodeInstallCommands,
  createOpenCodeCortexPlugin,
  createOpenCodeV2Plugin,
  default as defaultOpenCodePlugin,
  mergeOpenCodeConfig,
  resolveOpenCodeStorePaths,
  serializeOpenCodeConfig,
  type OpenCodeCortexPlugin,
  type OpenCodeCortexPluginOptions,
  type OpenCodeLocalServer,
  type OpenCodeRemoteServer,
} from "../src/index.ts";

const ENV_DOLLAR_PATTERN = /\$[A-Z_][A-Z0-9_]*/;

const openEngines: CortexEngine[] = [];

afterEach(() => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    try {
      engine?.close();
    } catch {
      // already closed by an owned-engine shutdown
    }
  }
});

interface PluginHarness {
  engine: CortexEngine;
  principal: PrincipalKeypair;
  plugin: OpenCodeCortexPlugin;
}

function makePluginHarness(overrides: Partial<OpenCodeCortexPluginOptions> = {}): PluginHarness {
  const engine = overrides.engine ?? new CortexEngine({ dbPath: ":memory:" });
  openEngines.push(engine);
  const principal = overrides.principal ?? generateKeypair("opencode:test-agent", "agent");
  const plugin = createOpenCodeCortexPlugin({
    engine,
    principal,
    logger: () => {},
    ...overrides,
  });
  return { engine, principal, plugin };
}

function remoteServer(
  config: ReturnType<typeof buildOpenCodeConfig>,
  name = "cortex",
): OpenCodeRemoteServer {
  const server = config.mcp.servers[name];
  if (!server || server.type !== "remote") throw new Error(`missing remote ${name} server`);
  return server;
}

function localServer(
  config: ReturnType<typeof buildOpenCodeConfig>,
  name = "cortex-local",
): OpenCodeLocalServer {
  const server = config.mcp.servers[name];
  if (!server || server.type !== "local") throw new Error(`missing local ${name} server`);
  return server;
}

describe("OpenCode V2 config generation", () => {
  test("emits mcp.servers for both transports with {env:VAR} and direct tools", () => {
    const config = buildOpenCodeConfig();

    expect(config.$schema).toBe("https://opencode.ai/config.json");
    expect(Object.keys(config.mcp.servers).sort()).toEqual(["cortex", "cortex-local"]);
    // V1 nesting must never appear.
    expect((config.mcp as Record<string, unknown>).cortex).toBeUndefined();

    const remote = remoteServer(config);
    expect(remote.url).toBe("http://127.0.0.1:8787/mcp");
    expect(remote.oauth).toBe(false);
    expect(remote.headers["X-API-Key"]).toBe("{env:CORTEX_API_KEY}");
    expect(remote.codemode).toBe(false);
    expect(remote.timeout).toBe(60000);

    const local = localServer(config);
    expect(local.command).toEqual(["npx", "-y", "@mocaos/cortex-mcp"]);
    expect(local.environment?.CORTEX_URL).toBe("{env:CORTEX_URL}");
    expect(local.environment?.CORTEX_SCOPE).toBe("{env:CORTEX_SCOPE}");
    expect(local.environment?.CORTEX_API_KEY).toBe("{env:CORTEX_API_KEY}");
    expect(local.codemode).toBe(false);

    expect(config.skills).toEqual([".opencode/skills"]);

    const serialized = serializeOpenCodeConfig();
    expect(serialized).toContain("{env:CORTEX_API_KEY}");
    expect(serialized).not.toContain("$CORTEX_API_KEY");
    expect(serialized).not.toContain("${CORTEX_API_KEY}");
    expect(JSON.stringify(config)).not.toMatch(ENV_DOLLAR_PATTERN);
  });

  test("emits and merges OpenCode V2 plugins entries", () => {
    const config = buildOpenCodeConfig({
      transport: "http",
      plugins: ["@mocaos/cortex-opencode", "@mocaos/cortex-opencode"],
    });
    expect(config.plugins).toEqual(["@mocaos/cortex-opencode"]);

    const merged = mergeOpenCodeConfig(
      { plugins: ["opencode-existing"] },
      buildOpenCodeConfig({
        transport: "http",
        plugins: ["@mocaos/cortex-opencode", "opencode-existing"],
      }),
    );
    expect(merged.plugins).toEqual(["opencode-existing", "@mocaos/cortex-opencode"]);
  });

  test("honors transport, server name, scope and codemode opt-in", () => {
    const httpOnly = buildOpenCodeConfig({
      transport: "http",
      baseUrl: "https://cortex.example.com/",
      serverName: "ctx",
      codemode: true,
      timeoutMs: 30_000,
      apiKey: "cortex_rw_literal",
    });
    expect(Object.keys(httpOnly.mcp.servers)).toEqual(["ctx"]);
    expect(remoteServer(httpOnly, "ctx")).toMatchObject({
      url: "https://cortex.example.com/mcp",
      codemode: true,
      timeout: 30_000,
      headers: { "X-API-Key": "cortex_rw_literal" },
    });

    const stdioOnly = buildOpenCodeConfig({
      transport: "stdio",
      scopeId: "scope:team_platform",
      serverName: "ctx",
      skills: [".opencode/skills", ".agents/skills", ".opencode/skills"],
      permissions: true,
    });
    expect(Object.keys(stdioOnly.mcp.servers)).toEqual(["ctx-local"]);
    const local = localServer(stdioOnly, "ctx-local");
    expect(local.environment?.CORTEX_SCOPE).toBe("scope:team_platform");
    expect(stdioOnly.skills).toEqual([".opencode/skills", ".agents/skills"]);
    expect(stdioOnly.permissions).toEqual([
      { action: "tool", resource: "ctx_*", effect: "allow" },
      { action: "tool", resource: "ctx_cortex_forget", effect: "ask" },
    ]);

    const noSkills = buildOpenCodeConfig({ skills: false, permissions: false });
    expect(noSkills.skills).toBeUndefined();
    expect(noSkills.permissions).toBeUndefined();
  });

  test("validates transport, URL, env names, server names, timeouts and keys", () => {
    expect(() =>
      buildOpenCodeConfig({ transport: "sse" as unknown as "http" }),
    ).toThrow(/transport/);
    expect(() => buildOpenCodeConfig({ baseUrl: "file:///tmp/cortex" })).toThrow(/http/);
    expect(() => buildOpenCodeConfig({ baseUrl: "not a url" })).toThrow(/valid URL/);
    expect(() => buildOpenCodeConfig({ serverName: "bad name" })).toThrow(/server name/);
    expect(() => buildOpenCodeConfig({ timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => buildOpenCodeConfig({ apiKeyEnv: "1BAD" })).toThrow(/apiKeyEnv/);
    expect(() => buildOpenCodeConfig({ apiKey: "$CORTEX_API_KEY" })).toThrow(/env:CORTEX_API_KEY/);
  });

  test("builds exact opencode mcp add and npx skills add commands", () => {
    const commands = buildOpenCodeInstallCommands();
    expect(commands.remoteAdd).toBe(
      "opencode mcp add cortex --url http://127.0.0.1:8787/mcp --header 'X-API-Key={env:CORTEX_API_KEY}'",
    );
    expect(commands.localAdd).toContain(
      "--env CORTEX_URL={env:CORTEX_URL} --env CORTEX_SCOPE={env:CORTEX_SCOPE} --env CORTEX_API_KEY={env:CORTEX_API_KEY}",
    );
    expect(commands.localAdd.endsWith("-- npx -y @mocaos/cortex-mcp")).toBe(true);
    expect(commands.skillsAdd).toBe(
      "npx skills add https://cortexskills.org/cortex -a opencode && " +
        "npx skills add https://cortexskills.org/mcp -a opencode",
    );
    expect(commands.list).toBe("opencode mcp list");
    expect(commands.commands).toHaveLength(4);
    expect(commands.commands.join("\n")).not.toMatch(ENV_DOLLAR_PATTERN);

    const global = buildOpenCodeInstallCommands({
      baseUrl: "https://cortex.example.com",
      scopeId: "scope:team",
      global: true,
      skills: ["cortex"],
    });
    expect(global.remoteAdd).toContain("--url https://cortex.example.com/mcp");
    expect(global.localAdd).toContain("--env CORTEX_SCOPE=scope:team");
    expect(global.skillsAdd).toBe(
      "npx skills add https://cortexskills.org/cortex -a opencode -g",
    );
  });
});

describe("OpenCode config merge", () => {
  test("preserves user providers, agents and unrelated MCP servers", () => {
    const existing = {
      $schema: "https://example.com/custom-schema.json",
      model: "anthropic/claude-sonnet-4",
      provider: {
        anthropic: { options: { apiKey: "{env:ANTHROPIC_API_KEY}" } },
      },
      agent: { build: { model: "anthropic/claude-sonnet-4", prompt: "be brief" } },
      mcp: {
        servers: {
          github: { type: "remote", url: "https://example.com/github/mcp" },
        },
      },
      skills: [".opencode/skills", "./team-skills"],
      permissions: [{ action: "tool", resource: "github_*", effect: "allow" }],
    };
    const patch = buildOpenCodeConfig();
    const merged = mergeOpenCodeConfig(existing, patch);

    expect(merged.$schema).toBe("https://example.com/custom-schema.json");
    expect(merged.model).toBe("anthropic/claude-sonnet-4");
    expect(merged.provider).toEqual(existing.provider);
    expect(merged.agent).toEqual(existing.agent);
    expect(merged.mcp.servers.github as unknown).toEqual(existing.mcp.servers.github);
    expect(merged.mcp.servers.cortex).toBeDefined();
    expect(merged.mcp.servers["cortex-local"]).toBeDefined();
    expect(merged.skills).toEqual([".opencode/skills", "./team-skills"]);
    expect(merged.permissions).toEqual([
      { action: "tool", resource: "github_*", effect: "allow" },
    ]);

    // Inputs are not mutated.
    expect(existing.mcp.servers.github).toBeDefined();
    expect((existing.mcp.servers as Record<string, unknown>).cortex).toBeUndefined();
    expect((patch.mcp.servers as Record<string, unknown>).github).toBeUndefined();
  });

  test("parses JSONC comments and trailing commas without clobbering strings", () => {
    const jsonc = `{
      // line comment
      "$schema": "https://opencode.ai/config.json",
      "provider": {
        "custom": { "options": { "baseURL": "https://example.com/v1" } }, /* block */
      },
      "mcp": {
        "servers": {
          "mine": { "type": "remote", "url": "https://example.com/mcp", },
        },
      },
    }`;
    const merged = mergeOpenCodeConfig(jsonc, buildOpenCodeConfig({ transport: "http" }));
    expect(merged.provider).toEqual({
      custom: { options: { baseURL: "https://example.com/v1" } },
    });
    expect(merged.mcp.servers.mine).toBeDefined();
    expect(merged.mcp.servers.cortex).toBeDefined();
    expect(merged.mcp.servers["cortex-local"]).toBeUndefined();
  });

  test("keeps a V1 mcp.<name> entry beside the V2 mcp.servers block", () => {
    const existing = {
      mcp: { legacy: { type: "local", command: ["legacy-mcp"] } },
    };
    const merged = mergeOpenCodeConfig(existing, buildOpenCodeConfig({ transport: "http" }));
    expect((merged.mcp as Record<string, unknown>).legacy).toEqual({
      type: "local",
      command: ["legacy-mcp"],
    });
    expect(merged.mcp.servers.cortex).toBeDefined();
  });

  test("rejects invalid JSON and non-object patches", () => {
    expect(() => mergeOpenCodeConfig("{ not json", buildOpenCodeConfig())).toThrow(
      /valid JSON\/JSONC/,
    );
    expect(() => mergeOpenCodeConfig("[]", buildOpenCodeConfig())).toThrow(/JSON object/);
    expect(() =>
      mergeOpenCodeConfig(null, [] as unknown as Record<string, unknown>),
    ).toThrow(/patch must be an object/);
  });
});

describe("OpenCode V2 host entrypoint", () => {
  test("default export is a host-compatible { id, setup } plugin definition", () => {
    expect(defaultOpenCodePlugin.id).toBe(OPENCODE_V2_PLUGIN_ID);
    expect(typeof defaultOpenCodePlugin.setup).toBe("function");
  });

  test("setup wires prompt recall and compaction checkpoint hooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-opencode-v2-"));
    try {
      const engine = new CortexEngine({ dbPath: ":memory:" });
      openEngines.push(engine);
      const principal = generateKeypair("opencode:test-agent", "agent");
      const callbacks = new Map<
        string,
        (event: Record<string, unknown>) => unknown | Promise<unknown>
      >();
      const ctx = {
        location: { directory: dir },
        options: {},
        session: {
          hook: (name: string, callback: (event: Record<string, unknown>) => unknown) => {
            callbacks.set(name, callback);
            return Promise.resolve({ dispose: () => {} });
          },
        },
      };

      const plugin = createOpenCodeV2Plugin({
        engine,
        principal,
        cwd: dir,
        logger: () => {},
      });
      const cleanup = await plugin.setup(ctx);
      expect(typeof cleanup).toBe("function");
      expect([...callbacks.keys()].sort()).toEqual(["compaction", "context", "prompt"]);

      await callbacks.get("prompt")?.({ sessionID: "ses_v2", prompt: { text: "When does Orion freeze?" } });
      engine.registerPrincipal(principal);
      engine.createScope(
        { id: DEFAULT_PRIVATE_SCOPE_ID, name: "Private", kind: "private" },
        principal,
      );
      await engine.recordEvidence(
        {
          scopeId: DEFAULT_PRIVATE_SCOPE_ID,
          content: "Orion deploy freeze starts on Friday",
          sourceClass: "test_note",
        },
        principal,
      );

      const contextEvent: Record<string, unknown> = {
        sessionID: "ses_v2",
        system: [],
        messages: [{ role: "user", content: "When does Orion freeze?" }],
      };
      await callbacks.get("context")?.(contextEvent);
      const system = contextEvent.system as Array<{ type: string; text?: string }>;
      expect(system.some((part) => part.type === "text" && part.text?.includes("Orion deploy freeze"))).toBe(
        true,
      );

      const compactionEvent: Record<string, unknown> = {
        sessionID: "ses_v2",
        messages: [
          { role: "user", content: [{ type: "text", text: "Deploy freeze starts Friday" }] },
          { role: "assistant", parts: [{ type: "text", text: "Recorded." }] },
        ],
      };
      await callbacks.get("compaction")?.(compactionEvent);
      const result = compactionEvent.result as { summary?: string; metadata?: Record<string, unknown> };
      expect(result.summary).toContain("Cortex durable checkpoint");
      expect(typeof result.metadata?.cortexEvidenceId).toBe("string");
      const checkpoints = engine
        .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
        .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint");
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]?.id).toBe(
        result.metadata?.cortexEvidenceId as string | undefined,
      );

      await cleanup?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compaction hook fails closed when the checkpoint cannot be written", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:" });
    const principal = generateKeypair("opencode:v2-closed", "agent");
    const callbacks = new Map<string, (event: Record<string, unknown>) => unknown>();
    const plugin = createOpenCodeV2Plugin({ engine, principal, logger: () => {} });
    await plugin.setup({
      options: {},
      session: {
        hook: (name, callback) => {
          callbacks.set(name, callback as (event: Record<string, unknown>) => unknown);
          return Promise.resolve({ dispose: () => {} });
        },
      },
    });
    engine.close();
    await expect(
      Promise.resolve(callbacks.get("compaction")?.({ sessionID: "ses_closed", messages: ["keep me"] })),
    ).rejects.toThrow(/failed closed/);
  });
});

describe("OpenCode default store paths", () => {
  const envClean = {} as Record<string, string | undefined>;

  test("defaults to the shared $HOME/.cortex/cortex.db store and home identity", () => {
    const cwd = "/tmp/opencode-project-a";
    const homeDir = "/tmp/opencode-home-a";
    const paths = resolveOpenCodeStorePaths({ cwd, homeDir, env: envClean });
    expect(paths.dbPath).toBe(join(homeDir, ".cortex", "cortex.db"));
    expect(paths.identityPath).toBe(
      join(homeDir, ".cortex", "principals", "opencode-ed25519.json"),
    );
    expect(paths.isolatedProject).toBe(false);
  });

  test("keeps the legacy cwd-only store only when isolated project mode is requested", () => {
    const cwd = "/tmp/opencode-project-b";
    const homeDir = "/tmp/opencode-home-b";
    const isolated = resolveOpenCodeStorePaths({ cwd, homeDir, env: envClean, isolatedProject: true });
    expect(isolated.dbPath).toBe(join(cwd, ".cortex", "scope.db"));
    expect(isolated.identityPath).toBe(
      join(cwd, ".cortex", "principals", "opencode-ed25519.json"),
    );
    expect(isolated.isolatedProject).toBe(true);
    const mode = resolveOpenCodeStorePaths({ cwd, homeDir, env: envClean, projectMode: "isolated" });
    expect(mode.dbPath).toBe(join(cwd, ".cortex", "scope.db"));
    expect(
      resolveOpenCodeStorePaths({ cwd, homeDir, env: envClean, isolated: true }).dbPath,
    ).toBe(join(cwd, ".cortex", "scope.db"));
  });

  test("honours explicit dbPath and existing CORTEX_DB / CORTEX_DATA_DIR overrides", () => {
    const cwd = "/tmp/opencode-project-c";
    const homeDir = "/tmp/opencode-home-c";
    expect(
      resolveOpenCodeStorePaths({ cwd, homeDir, env: envClean, dbPath: "custom/state.db" }).dbPath,
    ).toBe(join(cwd, "custom", "state.db"));
    expect(
      resolveOpenCodeStorePaths({
        cwd,
        homeDir,
        env: { CORTEX_DB: "/tmp/shared/cortex.db" },
      }).dbPath,
    ).toBe("/tmp/shared/cortex.db");
    expect(
      resolveOpenCodeStorePaths({
        cwd,
        homeDir,
        env: { CORTEX_DATA_DIR: "/tmp/data-dir" },
      }).dbPath,
    ).toBe(join("/tmp/data-dir", "cortex.db"));
  });
});

describe("OpenCode plugin lifecycle", () => {
  test("exposes prompt, compaction and shutdown hooks", () => {
    const harness = makePluginHarness();
    expect(typeof harness.plugin.prompt).toBe("function");
    expect(typeof harness.plugin.compaction).toBe("function");
    expect(typeof harness.plugin.shutdown).toBe("function");
  });

  test("prompt binds identity, creates the scope, and abstains without injection", async () => {
    const harness = makePluginHarness();
    const result = await harness.plugin.prompt({
      sessionID: "ses_1",
      prompt: "quantum chromodynamics",
    });

    expect(result).toBeUndefined();
    expect(harness.engine.getPrincipal("opencode:test-agent")).toBeDefined();
    expect(harness.engine.getScope(DEFAULT_PRIVATE_SCOPE_ID)).toBeDefined();
    expect(harness.engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
  });

  test("prompt injects fenced recall with citations and standing", async () => {
    const harness = makePluginHarness();
    await harness.plugin.prompt({ prompt: "bind cortex" });

    const evidence = await harness.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Orion deploy freeze starts on Friday",
        sourceClass: "test_note",
      },
      harness.principal,
    );
    const belief = await harness.engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "orion.deploy.freeze",
        content: "The Orion deploy freeze starts on Friday",
        derivedFrom: [evidence.id],
        quotes: ["Orion deploy freeze starts on Friday"],
      },
      harness.principal,
    );

    const injected = await harness.plugin.prompt({
      sessionID: "ses_1",
      prompt: "When does the Orion deploy freeze start?",
    });

    expect(injected).toBeDefined();
    expect(injected?.instruction).toBe(false);
    expect(injected?.status).toBe("ok");
    const block = injected?.context ?? "";
    expect(block.startsWith(CORTEX_DATA_FENCE_OPEN)).toBe(true);
    expect(block.endsWith(CORTEX_DATA_FENCE_CLOSE)).toBe(true);
    expect(block).toContain(`[evidence ev_`);
    expect(block).toContain(`[belief bl_`);
    expect(block).toContain(`citations=${evidence.id}#`);
    expect(block).toContain("trust=agent_derived");
    expect(block).toMatch(/standing=(proposed|corroborated|accepted)/);
    expect(injected?.items.some((item) => item.id === belief.id)).toBe(true);
  });

  test("prompt delivers each watch delta exactly once", async () => {
    const harness = makePluginHarness();
    await harness.plugin.prompt({ prompt: "bind cortex" });

    const watch = harness.engine.createWatch(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        query: "orion deploy freeze",
      },
      harness.principal,
    );
    await harness.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Orion deploy freeze moved to Thursday",
        sourceClass: "test_note",
      },
      harness.principal,
    );

    const first = await harness.plugin.prompt({ prompt: "orion deploy freeze update" });
    expect(first?.context).toContain("[watch ");
    expect(first?.context).toContain(watch.id);
    expect(first?.context).toContain("evidence.recorded");

    const second = await harness.plugin.prompt({ prompt: "orion deploy freeze update" });
    expect(second?.context ?? "").not.toContain(watch.id);
  });

  test("compaction writes a signed durable checkpoint and is idempotent", async () => {
    const harness = makePluginHarness();
    const input = {
      sessionID: "ses_42",
      reason: "threshold",
      tokensBefore: 512,
      firstKeptEntryId: "entry-1",
      messages: [
        { role: "user", content: [{ type: "text", text: "Deploy freeze starts Friday" }] },
        {
          role: "assistant",
          parts: [{ type: "text", text: "Recorded: deploy freeze starts Friday." }],
        },
      ],
    };

    const result = await harness.plugin.compaction(input);
    expect(result).toBeDefined();
    expect(result?.durable).toBe(true);
    expect(result?.cancel).toBe(false);
    const checkpoint = result?.checkpoint;
    expect(checkpoint?.evidenceId.startsWith("ev_opencode_checkpoint_")).toBe(true);
    expect(checkpoint?.entryCount).toBe(2);
    expect(checkpoint?.signature.length).toBeGreaterThan(0);
    expect(checkpoint?.transcriptDigest).toHaveLength(64);
    expect(result?.summary).toContain(checkpoint?.evidenceId ?? "missing");
    expect(result?.summary).toContain("Cortex durable checkpoint");

    const checkpoints = harness.engine
      .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
      .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.assertedBy).toBe("opencode:test-agent");
    expect(checkpoints[0]?.metadata?.reason).toBe("threshold");
    expect(checkpoints[0]?.metadata?.entryCount).toBe(2);
    expect(checkpoints[0]?.sourceUri).toBe("opencode:session:ses_42");

    const again = await harness.plugin.compaction(input);
    expect(again?.checkpoint?.evidenceId).toBe(checkpoint?.evidenceId);
    expect(
      harness.engine
        .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
        .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint"),
    ).toHaveLength(1);
  });

  test("compaction abstains when there is no transcript", async () => {
    const harness = makePluginHarness();
    const result = await harness.plugin.compaction({ messages: [], branchEntries: [] });
    expect(result).toBeUndefined();
    expect(harness.engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
  });

  test("compaction fails closed when the checkpoint cannot be written", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:" });
    const principal = generateKeypair("opencode:closed", "agent");
    const warnings: string[] = [];
    const plugin = createOpenCodeCortexPlugin({
      engine,
      principal,
      logger: (message) => warnings.push(message),
    });
    engine.close();

    const result = await plugin.compaction({ messages: ["keep this transcript"] });
    expect(result).toEqual({ durable: false, cancel: true });
    expect(warnings.some((warning) => warning.includes("checkpoint skipped"))).toBe(true);
  });

  test("identity mismatch warns and never writes unverified evidence", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:" });
    openEngines.push(engine);
    engine.registerPrincipal(generateKeypair("opencode:agent", "agent"));

    const warnings: string[] = [];
    const plugin = createOpenCodeCortexPlugin({
      engine,
      principal: generateKeypair("opencode:agent", "agent"),
      logger: (message) => warnings.push(message),
    });

    expect(await plugin.prompt({ prompt: "what is known?" })).toBeUndefined();
    expect(warnings.some((warning) => warning.includes("prompt recall skipped"))).toBe(true);
    expect(await plugin.compaction({ messages: ["hello"] })).toEqual({
      durable: false,
      cancel: true,
    });
    expect(engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
  });

  test("shutdown persists an owned engine and is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-opencode-"));
    const dbPath = join(dir, "scope.db");
    try {
      const principal = generateKeypair("opencode:owned", "agent");
      const plugin = createOpenCodeCortexPlugin({
        dbPath,
        principal,
        logger: () => {},
      });

      const checkpoint = await plugin.compaction({
        sessionID: "ses_owned",
        messages: ["Owned engine persists this checkpoint"],
      });
      expect(checkpoint?.durable).toBe(true);

      await plugin.shutdown({ reason: "quit" });
      await plugin.shutdown({ reason: "quit" });
      expect(await plugin.prompt({ prompt: "after shutdown" })).toBeUndefined();

      const reopened = new CortexEngine({ dbPath });
      try {
        const evidence = reopened
          .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
          .filter((entry) => entry.sourceClass === "opencode_compaction_checkpoint");
        expect(evidence).toHaveLength(1);
        expect(evidence[0]?.id).toBe(checkpoint?.checkpoint?.evidenceId);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
