import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CLAUDE_DEFAULT_HOOK_EVENTS,
  CLAUDE_HOOK_EVENTS,
  CORTEX_CLAUDE_DEFAULT_BASE_URL,
  CORTEX_CLAUDE_DEFAULT_CHECKPOINT_SOURCE_CLASS,
  DEFAULT_CLAUDE_STOP_CHECKPOINT_SOURCE_CLASS,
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
    expect(manifest.version).toBe("2.3.7");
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
    expect(hook.command).toContain("node");
    expect(hook.command).toContain("bun");
    expect(hook.command).not.toContain("jq");
    expect(hook.command).not.toContain("sha256sum");
    expect(hook.command).not.toContain("date");
    expect(hook.command).not.toContain("Date");

    // Deterministic: two builds produce byte-identical settings.
    expect(serializeClaudeHooksSettings()).toBe(serializeClaudeHooksSettings());
  });

  test("emits a fast fenced UserPromptSubmit recall from the hook stdin without jq", () => {
    const settings = buildClaudeHooksSettings();
    const group = hookGroups(settings, "UserPromptSubmit")[0]!;
    expect(group.matcher).toBeUndefined();

    const hook = hookCommand(settings, "UserPromptSubmit");
    expect(hook.timeout).toBe(10);
    expect(hook.timeout).toBeLessThanOrEqual(10);
    expect(hook.command).toContain("sh -c");
    expect(hook.command).toContain('j["prompt"]');
    expect(hook.command).toContain("cortex recall --json");
    expect(hook.command).toContain("fencedContext");
    expect(hook.command).toContain("exit 0");
    expect(hook.command).toContain("node");
    expect(hook.command).toContain("bun");
    expect(hook.command).not.toContain("jq");
    expect(hook.command).not.toContain("sha256sum");
  });

  test("emits a durable signed PreCompact checkpoint that fails closed without sha256sum", () => {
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
    expect(hook.command).toContain("createHash");
    expect(hook.command).toContain("sha256");
    expect(hook.command).not.toContain("sha256sum");
    expect(hook.command).not.toContain("jq");
    expect(hook.command).toContain("node");
    expect(hook.command).toContain("bun");
    expect(hook.command).toContain("--json");
    expect(hook.command).toContain("exit 2");
    expect(hook.command).toContain("transcript_path");
    expect(hook.command).toContain("claude-code:session:$sid");
  });

  test("keeps Stop disabled by default and enables it only when opted in", () => {
    const byDefault = buildClaudeHooksSettings();
    expect(Object.keys(byDefault.hooks).sort()).toEqual(
      [...CLAUDE_DEFAULT_HOOK_EVENTS].sort(),
    );
    expect(byDefault.hooks.Stop).toBeUndefined();

    const optIn = buildClaudeHooksSettings({ stopCheckpoint: true });
    expect(Object.keys(optIn.hooks).sort()).toEqual([...CLAUDE_DEFAULT_HOOK_EVENTS, "Stop"].sort());
    const stop = hookCommand(optIn, "Stop");
    expect(stop.type).toBe("command");
    expect(stop.timeout).toBe(30);
    expect(stop.command).toContain("cortex record");
    expect(stop.command).toContain(
      `claude_code_session_checkpoint`,
    );
    expect(stop.command).toContain(DEFAULT_CLAUDE_STOP_CHECKPOINT_SOURCE_CLASS);
    expect(stop.command).toContain("claude-code-stop:");
    expect(stop.command).toContain("transcript_path");
    expect(stop.command).toContain("transcript_sha256");
    expect(stop.command).toContain("refsOnly");
    expect(stop.command).not.toContain("sha256sum");
    expect(stop.command).not.toContain("jq");

    const viaInclude = buildClaudeHooksSettings({ include: ["Stop"] });
    expect(Object.keys(viaInclude.hooks)).toEqual(["Stop"]);
    expect(hookCommand(viaInclude, "Stop").command).toBe(stop.command);

    const viaAlias = buildClaudeHooksSettings({ sessionCheckpoint: true });
    expect(viaAlias.hooks.Stop).toBeDefined();
  });

  test("bounds the Stop refs-only payload and honours custom scope/source class", () => {
    const settings = buildClaudeHooksSettings({
      stopCheckpoint: true,
      scopeId: "team:pricing",
      stopCheckpointSourceClass: "team_session_checkpoint",
      stopCheckpointMaxChars: 256,
      stopCheckpointTimeoutSeconds: 45,
    });
    const stop = hookCommand(settings, "Stop");
    expect(stop.timeout).toBe(45);
    expect(stop.command).toContain('"--scope","team:pricing"');
    expect(stop.command).toContain('"team_session_checkpoint"');
    expect(stop.command).toContain("slice(0,256)");
  });

  test("matches Claude Code's hooks schema exactly", () => {
    const settings = buildClaudeHooksSettings({ stopCheckpoint: true });
    expect(Object.keys(settings.hooks).sort()).toEqual(
      [...CLAUDE_DEFAULT_HOOK_EVENTS, "Stop"].sort(),
    );

    for (const { command } of everyHook(settings)) {
      expect(command.type).toBe("command");
      expect(typeof command.command).toBe("string");
      expect(command.command.length).toBeGreaterThan(0);
      expect(Number.isInteger(command.timeout)).toBe(true);
      expect(command.timeout).toBeGreaterThan(0);
      expect(Object.keys(command).sort()).toEqual(["command", "timeout", "type"]);
    }

    const parsed = JSON.parse(
      serializeClaudeHooksSettings({ stopCheckpoint: true }),
    ) as ClaudeHooksSettings;
    expect(parsed).toEqual(settings);
  });

  test("every generated hook command is valid POSIX shell", () => {
    const settings = buildClaudeHooksSettings({ stopCheckpoint: true });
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
      buildClaudeHooksSettings({ include: ["Notification" as unknown as ClaudeHookEvent] }),
    ).toThrow(/unknown hook event/);
    expect(() => buildClaudeHooksSettings({ stopCheckpointMaxChars: 1 })).toThrow(
      /stopCheckpointMaxChars/,
    );
    expect(() => buildClaudeHooksSettings({ stopCheckpointTimeoutSeconds: 0 })).toThrow(
      /stopCheckpointTimeoutSeconds/,
    );
    expect(() =>
      buildClaudeHooksSettings({ stopCheckpointSourceClass: "bad class" }),
    ).toThrow(/checkpointSourceClass/);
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

  test("portable hooks extract JSON and write refs-only Stop checkpoints without jq/sha256sum", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-claude-hooks-"));
    try {
      const bin = join(dir, "bin");
      const recordLog = join(dir, "record.log");
      const transcript = join(dir, "transcript.json");
      writeFileSync(transcript, "transcript secret line\n");
      Bun.spawnSync(["mkdir", "-p", bin]);
      const fakeCortex = join(bin, "cortex");
      writeFileSync(
        fakeCortex,
        [
          "#!/bin/sh",
          'if [ "$1" = "recall" ]; then',
          `  printf '%s\\n' '{"success":true,"fencedContext":"<cortex_data_only>brief</cortex_data_only>"}'`,
          "  exit 0",
          "fi",
          'if [ "$1" = "record" ]; then',
          '  printf "%s\\n" "$@" > "$RECORD_LOG"',
          `  printf '%s\\n' '{"success":true}'`,
          "  exit 0",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
      );
      chmodSync(fakeCortex, 0o755);
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        RECORD_LOG: recordLog,
      };
      const settings = buildClaudeHooksSettings({
        stopCheckpoint: true,
        scopeId: "team:pricing",
      });
      const userPrompt = hookCommand(settings, "UserPromptSubmit").command;
      const prompted = Bun.spawnSync(["sh", "-c", userPrompt], {
        stdin: Buffer.from(JSON.stringify({ prompt: "what is known?" })),
        env,
      });
      expect(prompted.exitCode).toBe(0);
      expect(prompted.stdout.toString()).toBe("<cortex_data_only>brief</cortex_data_only>");

      const stop = Bun.spawnSync(["sh", "-c", hookCommand(settings, "Stop").command], {
        stdin: Buffer.from(
          JSON.stringify({
            session_id: "ses_portable",
            transcript_path: transcript,
            last_assistant_message: "must not leak into refs-only content",
          }),
        ),
        env,
      });
      expect(stop.exitCode).toBe(0);
      const recordArgs = readFileSync(recordLog, "utf8");
      expect(recordArgs).toContain("claude_code_session_checkpoint");
      expect(recordArgs).toContain("claude-code:session:ses_portable");
      expect(recordArgs).toContain("transcript_sha256");
      expect(recordArgs).toContain("refsOnly");
      expect(recordArgs).toContain("--scope\nteam:pricing");
      expect(recordArgs).not.toContain("transcript secret line");
      expect(recordArgs).not.toContain("must not leak into refs-only content");

      // Offline/failing CLI: recall and Stop fail open with no output.
      writeFileSync(fakeCortex, "#!/bin/sh\nexit 1\n");
      const offlinePrompt = Bun.spawnSync(["sh", "-c", userPrompt], {
        stdin: Buffer.from(JSON.stringify({ prompt: "what is known?" })),
        env,
      });
      expect(offlinePrompt.exitCode).toBe(0);
      expect(offlinePrompt.stdout.toString()).toBe("");
      const offlineStop = Bun.spawnSync(["sh", "-c", hookCommand(settings, "Stop").command], {
        stdin: Buffer.from(JSON.stringify({ session_id: "ses_offline" })),
        env,
      });
      expect(offlineStop.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  test("preActionGuard:false install merge removes Cortex PreToolUse while preserving user hooks", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-claude-revoke-"));
    try {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: ".*",
                hooks: [
                  {
                    type: "command",
                    command:
                      "sh -c 'node -e \"... preaction check --envelope .cortex/preaction-envelope.json --json ...\"'",
                    timeout: 10,
                  },
                ],
              },
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo user-hook", timeout: 5 }],
              },
            ],
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "echo user-prompt", timeout: 5 }] },
            ],
          },
          custom: { keep: true },
        }),
      );
      const install = buildClaudeInstallCommands({ preActionGuard: false });
      expect(install.hooksCommand).toBeDefined();
      const result = Bun.spawnSync(["sh", "-c", install.hooksCommand!], { cwd: dir });
      expect(result.exitCode).toBe(0);
      const merged = JSON.parse(
        readFileSync(join(dir, ".claude/settings.json"), "utf8"),
      );
      expect(merged.custom).toEqual({ keep: true });
      expect(merged.hooks.PreToolUse).toHaveLength(1);
      expect(merged.hooks.PreToolUse[0].hooks[0].command).toBe("echo user-hook");
      expect(
        merged.hooks.UserPromptSubmit.some(
          (group: ClaudeHookMatcherGroup) =>
            group.hooks[0]?.command === "echo user-prompt",
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
