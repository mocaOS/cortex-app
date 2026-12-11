import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  CLAUDE_HOOK_EVENTS,
  CORTEX_CLAUDE_DEFAULT_BASE_URL,
  CORTEX_CLAUDE_DEFAULT_CHECKPOINT_SOURCE_CLASS,
  CORTEX_CLAUDE_DEFAULT_TIMEOUT_MS,
  buildClaudeHooksSettings,
  buildClaudeInstallCommands,
  buildClaudeMcpJson,
  mergeClaudeMcpJson,
  serializeClaudeHooksSettings,
  serializeClaudeMcpJson,
  serializeMergedClaudeMcpJson,
  type ClaudeHookCommand,
  type ClaudeHookEvent,
  type ClaudeHookMatcherGroup,
  type ClaudeHooksSettings,
  type ClaudeHttpMcpEntry,
  type ClaudeMcpServerEntry,
  type ClaudeStdioMcpEntry,
} from "../src/index.ts";

/** `${VAR}` or `${VAR:-default}` — the only expansion Claude Code honours. */
const ENV_REFERENCE_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-?[^}]*)?\}$/;

function asHttp(entry: ClaudeMcpServerEntry): ClaudeHttpMcpEntry {
  if (!("url" in entry)) throw new Error("expected an HTTP entry");
  return entry;
}

function asStdio(entry: ClaudeMcpServerEntry): ClaudeStdioMcpEntry {
  if (!("command" in entry)) throw new Error("expected a stdio entry");
  return entry;
}

function hookGroups(
  settings: ClaudeHooksSettings,
  event: ClaudeHookEvent,
): ClaudeHookMatcherGroup[] {
  const groups = settings.hooks[event];
  if (groups === undefined) throw new Error(`missing ${event} hook`);
  return groups;
}

function hookCommand(
  settings: ClaudeHooksSettings,
  event: ClaudeHookEvent,
  index = 0,
): ClaudeHookCommand {
  const group = hookGroups(settings, event)[0];
  if (group === undefined) throw new Error(`missing ${event} group`);
  const hook = group.hooks[index];
  if (hook === undefined) throw new Error(`missing ${event} command`);
  return hook;
}

function everyHook(
  settings: ClaudeHooksSettings,
): Array<{ event: ClaudeHookEvent; command: ClaudeHookCommand }> {
  const found: Array<{ event: ClaudeHookEvent; command: ClaudeHookCommand }> = [];
  for (const event of CLAUDE_HOOK_EVENTS) {
    for (const group of settings.hooks[event] ?? []) {
      for (const command of group.hooks) found.push({ event, command });
    }
  }
  return found;
}

describe("manifest", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;

  test("is a born-native ESM adapter package", () => {
    expect(manifest.name).toBe("@mocaos/cortex-claude-code");
    expect(manifest.version).toBe("2.0.0-alpha.1");
    expect(manifest.type).toBe("module");
    expect(manifest.license).toBe("Apache-2.0");
    expect(manifest.exports).toEqual({ ".": "./src/index.ts" });
  });
});

describe("buildClaudeMcpJson — project .mcp.json", () => {
  test("emits a typed remote entry and the local stdio fallback", () => {
    const config = buildClaudeMcpJson();
    expect(Object.keys(config.mcpServers)).toEqual(["cortex", "cortex-local"]);

    const remote = asHttp(config.mcpServers.cortex!);
    expect(remote.type).toBe("http");
    expect(remote.url).toBe(`${CORTEX_CLAUDE_DEFAULT_BASE_URL}/mcp`);
    expect(remote.headers).toEqual({ "X-API-Key": "${CORTEX_API_KEY}" });
    expect(remote.timeout).toBe(CORTEX_CLAUDE_DEFAULT_TIMEOUT_MS);
    expect(remote.timeout).toBeGreaterThan(0);

    const local = asStdio(config.mcpServers["cortex-local"]!);
    expect(local.command).toBe("npx");
    expect(local.args).toEqual(["-y", "@mocaos/cortex-mcp"]);
    expect(local.env).toEqual({
      CORTEX_URL: "${CORTEX_URL:-http://127.0.0.1:8787}",
      CORTEX_API_KEY: "${CORTEX_API_KEY}",
      CORTEX_SCOPE: "private",
    });
  });

  test("keeps an explicit key literal and does not double the /mcp suffix", () => {
    const config = buildClaudeMcpJson({
      baseUrl: "https://cortex.example.com/",
      apiKey: "cortex_rw_test",
      scopeId: "team_pricing",
      timeoutMs: 90_000,
    });
    const remote = asHttp(config.mcpServers.cortex!);
    expect(remote.type).toBe("http");
    expect(remote.url).toBe("https://cortex.example.com/mcp");
    expect(remote.headers).toEqual({ "X-API-Key": "cortex_rw_test" });
    expect(remote.timeout).toBe(90_000);

    const local = asStdio(config.mcpServers["cortex-local"]!);
    expect(local.env?.CORTEX_URL).toBe("https://cortex.example.com");
    expect(local.env?.CORTEX_API_KEY).toBe("cortex_rw_test");
    expect(local.env?.CORTEX_SCOPE).toBe("team_pricing");
  });

  test("honours http-only and stdio-only transports", () => {
    const httpOnly = buildClaudeMcpJson({ transport: "http" });
    expect(Object.keys(httpOnly.mcpServers)).toEqual(["cortex"]);

    const stdioOnly = buildClaudeMcpJson({ transport: "stdio" });
    expect(Object.keys(stdioOnly.mcpServers)).toEqual(["cortex"]);
    expect(asStdio(stdioOnly.mcpServers.cortex!).command).toBe("npx");

    const renamed = buildClaudeMcpJson({ serverName: "ctx" });
    expect(Object.keys(renamed.mcpServers)).toEqual(["ctx", "ctx-local"]);
  });

  test("uses ${VAR} / ${VAR:-default} expansion and never a bare $VAR", () => {
    const serialized = serializeClaudeMcpJson();
    expect(serialized).not.toMatch(/\$(?!\{)/u);

    const config = JSON.parse(serialized) as {
      mcpServers: Record<string, ClaudeMcpServerEntry>;
    };
    const remote = asHttp(config.mcpServers.cortex!);
    const remoteHeader = remote.headers?.["X-API-Key"];
    expect(remoteHeader).toBeDefined();
    expect(ENV_REFERENCE_PATTERN.test(remoteHeader!)).toBe(true);

    const local = asStdio(config.mcpServers["cortex-local"]!);
    for (const value of Object.values(local.env ?? {})) {
      if (!value.includes("$")) continue;
      expect(ENV_REFERENCE_PATTERN.test(value)).toBe(true);
    }
    expect(ENV_REFERENCE_PATTERN.test(local.env?.CORTEX_URL ?? "")).toBe(true);
  });

  test("rejects bad URLs, names, keys and timeouts", () => {
    expect(() => buildClaudeMcpJson({ baseUrl: "ftp://example.com" })).toThrow(/http or https/);
    expect(() => buildClaudeMcpJson({ baseUrl: "not a url" })).toThrow(/not a valid URL/);
    expect(() => buildClaudeMcpJson({ serverName: "cor tex" })).toThrow(/A-Za-z0-9_-/);
    expect(() => buildClaudeMcpJson({ apiKey: "" })).toThrow(/must not be empty/);
    expect(() => buildClaudeMcpJson({ apiKey: "two words" })).toThrow(/whitespace/);
    expect(() => buildClaudeMcpJson({ apiKey: "$CORTEX_API_KEY" })).toThrow(/literal dollar/);
    expect(() => buildClaudeMcpJson({ timeoutMs: 0 })).toThrow(/positive integer/);
    expect(() => buildClaudeMcpJson({ timeoutMs: 1.5 })).toThrow(/positive integer/);
    expect(() =>
      buildClaudeMcpJson({ transport: "sse" as unknown as "http" }),
    ).toThrow(/unknown transport/);
    expect(() => buildClaudeMcpJson({ args: [] })).toThrow(/args/);
  });

  test("serializes to valid JSON and round-trips", () => {
    const parsed = JSON.parse(serializeClaudeMcpJson({ apiKey: "cortex_ro_x" }));
    expect(parsed).toEqual(buildClaudeMcpJson({ apiKey: "cortex_ro_x" }));
  });
});

describe("mergeClaudeMcpJson — safe project merge", () => {
  const existing = {
    $comment: "keep me",
    mcpServers: {
      github: { type: "http", url: "https://api.github.com/mcp" },
      legacy: { url: "https://legacy.example.com/mcp" },
      files: { command: "uvx", args: ["mcp-server-filesystem"] },
      cortex: { type: "http", url: "https://old.example.com/mcp" },
    },
  };

  test("preserves unrelated servers and top-level keys, replaces Cortex", () => {
    const merged = mergeClaudeMcpJson(existing, buildClaudeMcpJson());

    expect(merged.$comment).toBe("keep me");
    expect(merged.mcpServers.github).toEqual({
      type: "http",
      url: "https://api.github.com/mcp",
    });
    expect(merged.mcpServers.files).toEqual({
      command: "uvx",
      args: ["mcp-server-filesystem"],
    });
    expect(asHttp(merged.mcpServers.cortex!).url).toBe(
      `${CORTEX_CLAUDE_DEFAULT_BASE_URL}/mcp`,
    );
    expect(merged.mcpServers["cortex-local"]).toBeDefined();
  });

  test("repairs a url entry that lost its mandatory type", () => {
    const merged = mergeClaudeMcpJson(existing, { mcpServers: {} });
    expect(asHttp(merged.mcpServers.legacy!).type).toBe("http");

    const unrepair = mergeClaudeMcpJson(existing, { mcpServers: {} }, {
      repairRemoteTypes: false,
    });
    expect((unrepair.mcpServers.legacy as unknown as Record<string, unknown>).type).toBeUndefined();
  });

  test("accepts JSON text and never mutates its inputs", () => {
    const existingText = JSON.stringify(existing);
    const patch = buildClaudeMcpJson({ apiKey: "cortex_rw_test" });
    const merged = mergeClaudeMcpJson(existingText, patch);

    expect(JSON.stringify(existing)).toBe(existingText);
    expect(JSON.stringify(patch)).toBe(JSON.stringify(buildClaudeMcpJson({ apiKey: "cortex_rw_test" })));
    expect(merged).not.toBe(patch);
    expect(merged.mcpServers["cortex-local"]).not.toBe(patch.mcpServers["cortex-local"]);
  });

  test("serializes the merged document for .mcp.json", () => {
    const serialized = serializeMergedClaudeMcpJson(null, buildClaudeMcpJson());
    const parsed = JSON.parse(serialized) as { mcpServers: Record<string, ClaudeMcpServerEntry> };
    expect(asHttp(parsed.mcpServers.cortex!).type).toBe("http");
  });

  test("rejects prototype pollution, invalid JSON and malformed entries", () => {
    const polluted = JSON.parse(
      '{"mcpServers":{"cortex":{"type":"http","url":"https://x/mcp"},"__proto__":{"polluted":true}}}',
    ) as Record<string, unknown>;
    expect(() => mergeClaudeMcpJson(polluted, buildClaudeMcpJson())).toThrow(/unsafe key/);
    expect(() => mergeClaudeMcpJson("{not json", buildClaudeMcpJson())).toThrow(/not valid JSON/);
    expect(() => mergeClaudeMcpJson(null, [] as unknown as Record<string, unknown>)).toThrow(
      /patch must be a plain object/,
    );
    expect(() =>
      mergeClaudeMcpJson(null, { mcpServers: "nope" as unknown as Record<string, never> }),
    ).toThrow(/mcpServers must be an object/);
    expect(() =>
      mergeClaudeMcpJson(null, {
        mcpServers: { both: { url: "https://x/mcp", command: "npx" } as unknown as ClaudeMcpServerEntry },
      }),
    ).toThrow(/both url and command/);
    expect(() =>
      mergeClaudeMcpJson(null, {
        mcpServers: { empty: {} as unknown as ClaudeMcpServerEntry },
      }),
    ).toThrow(/needs a url .* or command/);
    expect(() =>
      mergeClaudeMcpJson(null, {
        mcpServers: { typed: { url: "https://x/mcp", type: "stdio" } as unknown as ClaudeMcpServerEntry },
      }),
    ).toThrow(/type "stdio"/);
  });
});

describe("buildClaudeHooksSettings — .claude/settings.json", () => {
  test("emits a cache-stable SessionStart brief", () => {
    const settings = buildClaudeHooksSettings();
    const group = hookGroups(settings, "SessionStart")[0]!;
    expect(group.matcher).toBe("startup|resume|clear|compact");

    const hook = hookCommand(settings, "SessionStart");
    expect(hook.type).toBe("command");
    expect(hook.timeout).toBe(20);
    expect(hook.command).toContain("cortex recall --json");
    expect(hook.command).toContain("--query 'project standing brief'");
    expect(hook.command).toContain("--k 5");
    expect(hook.command).toContain("--max-tokens 1200");
    expect(hook.command).toContain("fencedContext");
    expect(hook.command).not.toContain("date");
    expect(hook.command).not.toContain("Date");

    // Deterministic: two builds produce byte-identical settings.
    expect(serializeClaudeHooksSettings()).toBe(serializeClaudeHooksSettings());
  });

  test("emits a fast fenced UserPromptSubmit recall from the hook stdin", () => {
    const settings = buildClaudeHooksSettings();
    const group = hookGroups(settings, "UserPromptSubmit")[0]!;
    expect(group.matcher).toBeUndefined();

    const hook = hookCommand(settings, "UserPromptSubmit");
    expect(hook.timeout).toBe(10);
    expect(hook.timeout).toBeLessThanOrEqual(10);
    expect(hook.command).toContain("sh -c");
    expect(hook.command).toContain("jq -r \".prompt // empty\"");
    expect(hook.command).toContain("cortex recall --json");
    expect(hook.command).toContain("fencedContext");
    expect(hook.command).toContain("exit 0");
  });

  test("emits a durable signed PreCompact checkpoint that fails closed", () => {
    const settings = buildClaudeHooksSettings();
    const group = hookGroups(settings, "PreCompact")[0]!;
    expect(group.matcher).toBe("manual|auto");

    const hook = hookCommand(settings, "PreCompact");
    expect(hook.timeout).toBe(120);
    expect(hook.command).toContain("cortex record");
    expect(hook.command).toContain(
      `--source-class ${CORTEX_CLAUDE_DEFAULT_CHECKPOINT_SOURCE_CLASS}`,
    );
    expect(hook.command).toContain("--idempotency-key");
    expect(hook.command).toContain("sha256sum");
    expect(hook.command).toContain("--json");
    expect(hook.command).toContain("exit 2");
    expect(hook.command).toContain("transcript_path");
    expect(hook.command).toContain("claude-code:session:$sid");
  });

  test("matches Claude Code's hooks schema exactly", () => {
    const settings = buildClaudeHooksSettings();
    expect(Object.keys(settings.hooks).sort()).toEqual(
      [...CLAUDE_HOOK_EVENTS].sort(),
    );

    for (const { command } of everyHook(settings)) {
      expect(command.type).toBe("command");
      expect(typeof command.command).toBe("string");
      expect(command.command.length).toBeGreaterThan(0);
      expect(Number.isInteger(command.timeout)).toBe(true);
      expect(command.timeout).toBeGreaterThan(0);
      expect(Object.keys(command).sort()).toEqual(["command", "timeout", "type"]);
    }

    const parsed = JSON.parse(serializeClaudeHooksSettings()) as ClaudeHooksSettings;
    expect(parsed).toEqual(settings);
  });

  test("every generated hook command is valid POSIX shell", () => {
    const settings = buildClaudeHooksSettings();
    for (const { event, command } of everyHook(settings)) {
      const result = Bun.spawnSync(["sh", "-n", "-c", command.command]);
      expect(`${event}: exit ${result.exitCode} ${result.stderr.toString()}`).toBe(
        `${event}: exit 0 `,
      );
    }
  });

  test("supports a subset, a scope and overrides without leaking secrets", () => {
    const settings = buildClaudeHooksSettings({
      include: ["PreCompact"],
      scopeId: "team:pricing",
      checkpointSourceClass: "team_pricing_checkpoint",
      preCompactTimeoutSeconds: 90,
    });
    expect(Object.keys(settings.hooks)).toEqual(["PreCompact"]);

    const hook = hookCommand(settings, "PreCompact");
    expect(hook.timeout).toBe(90);
    expect(hook.command).toContain("--scope team:pricing");
    expect(hook.command).toContain("--source-class team_pricing_checkpoint");
    expect(hook.command).not.toContain("cortex_rw_");
  });

  test("rejects bad hook options", () => {
    expect(() =>
      buildClaudeHooksSettings({ include: ["Stop" as unknown as ClaudeHookEvent] }),
    ).toThrow(/unknown hook event/);
    expect(() => buildClaudeHooksSettings({ briefQuery: "  " })).toThrow(/must not be empty/);
    expect(() => buildClaudeHooksSettings({ briefK: 0 })).toThrow(/briefK/);
    expect(() => buildClaudeHooksSettings({ promptK: 101 })).toThrow(/promptK/);
    expect(() => buildClaudeHooksSettings({ promptMaxTokens: 0 })).toThrow(/promptMaxTokens/);
    expect(() => buildClaudeHooksSettings({ promptTimeoutSeconds: 0 })).toThrow(/promptTimeoutSeconds/);
    expect(() => buildClaudeHooksSettings({ scopeId: "team pricing" })).toThrow(/scopeId/);
    expect(() => buildClaudeHooksSettings({ checkpointSourceClass: "bad class" })).toThrow(
      /checkpointSourceClass/,
    );
    expect(() => buildClaudeHooksSettings({ sessionStartMatcher: "[" })).toThrow(/regular expression/);
    expect(() => buildClaudeHooksSettings({ command: "" })).toThrow(/command/);
  });

  test("omitting all hooks yields an empty hooks object", () => {
    const settings = buildClaudeHooksSettings({ include: [] });
    expect(settings.hooks).toEqual({});
    expect(JSON.parse(serializeClaudeHooksSettings({ include: [] }))).toEqual({ hooks: {} });
  });
});

describe("buildClaudeInstallCommands — exact CLI strings", () => {
  test("emits the documented claude mcp add and skills lines", () => {
    const commands = buildClaudeInstallCommands();

    expect(commands.addHttp).toBe(
      "claude mcp add --transport http cortex http://127.0.0.1:8787/mcp " +
        "--header 'X-API-Key: ${CORTEX_API_KEY}'",
    );
    expect(commands.addStdio).toBe(
      "claude mcp add cortex-local " +
        "--env CORTEX_URL=http://127.0.0.1:8787 " +
        "--env CORTEX_SCOPE=private " +
        "--env 'CORTEX_API_KEY=${CORTEX_API_KEY}' " +
        "-- npx -y @mocaos/cortex-mcp",
    );
    expect(commands.list).toBe("claude mcp list");
    expect(commands.skillsAdd).toBe(
      "npx skills add https://cortexskills.org/cortex -a claude-code && " +
        "npx skills add https://cortexskills.org/mcp -a claude-code",
    );
    expect(commands.commands).toEqual([
      commands.addHttp,
      commands.addStdio,
      commands.list,
      commands.skillsAdd,
    ]);
  });

  test("adds a project scope, a literal key and a custom endpoint", () => {
    const commands = buildClaudeInstallCommands({
      scope: "project",
      apiKey: "cortex_rw_test",
      baseUrl: "https://cortex.example.com",
      scopeId: "team_pricing",
      skills: ["cortex"],
      global: true,
    });
    expect(commands.addHttp).toContain("claude mcp add --scope project --transport http");
    expect(commands.addHttp).toContain("https://cortex.example.com/mcp");
    expect(commands.addHttp).toContain("'X-API-Key: cortex_rw_test'");
    expect(commands.addStdio).toContain("--scope project");
    expect(commands.addStdio).toContain("CORTEX_SCOPE=team_pricing");
    expect(commands.addStdio).toContain("CORTEX_API_KEY=cortex_rw_test");
    expect(commands.skillsAdd).toContain("https://cortexskills.org/cortex");
    expect(commands.skillsAdd).not.toContain("https://cortexskills.org/mcp");
    expect(commands.skillsAdd.endsWith(" -g")).toBe(true);
  });

  test("rejects bad install options", () => {
    expect(() =>
      buildClaudeInstallCommands({ scope: "global" as unknown as "local" }),
    ).toThrow(/scope must be local, project or user/);
    expect(() => buildClaudeInstallCommands({ skillsRepo: "" })).toThrow(/skillsRepo/);
    expect(() => buildClaudeInstallCommands({ skills: [] })).toThrow(/non-empty array/);
    expect(() => buildClaudeInstallCommands({ skills: ["cortex", "cortex"] })).toThrow(
      /repeats/,
    );
    expect(() => buildClaudeInstallCommands({ skills: ["bad skill"] })).toThrow(
      /A-Za-z0-9_-/,
    );
    expect(() => buildClaudeInstallCommands({ args: [] })).toThrow(/args/);
    expect(() => buildClaudeInstallCommands({ baseUrl: "ftp://x" })).toThrow(/http or https/);
  });
});
