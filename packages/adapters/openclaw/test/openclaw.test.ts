import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  CORTEX_MCP_TOOL_NAMES,
  CORTEX_OPENCLAW_DEFAULT_BASE_URL,
  buildOpenClawConfig,
  buildOpenClawCronSchedule,
  buildOpenClawInstallCommands,
  buildOpenClawMcpConfig,
  buildOpenClawMcpEntry,
  buildOpenClawSkillEnv,
  mergeOpenClawConfig,
  serializeOpenClawConfig,
  serializeOpenClawMcpConfig,
  shellQuote,
  validateCron,
  type OpenClawConfig,
  type OpenClawHttpMcpEntry,
  type OpenClawMcpServerEntry,
  type OpenClawStdioMcpEntry,
} from "../src/index.ts";

function asHttp(entry: OpenClawMcpServerEntry): OpenClawHttpMcpEntry {
  if (!("url" in entry)) throw new Error("expected an HTTP entry");
  return entry;
}

function asStdio(entry: OpenClawMcpServerEntry): OpenClawStdioMcpEntry {
  if (!("command" in entry)) throw new Error("expected a stdio entry");
  return entry;
}

function parseJsonArg(command: string): unknown {
  const match = /'((?:[^']|'\\'')*)'$/.exec(command);
  if (match === null) throw new Error(`no single-quoted trailing argument in: ${command}`);
  return JSON.parse(match[1]!.replaceAll(`'\\''`, "'"));
}

describe("manifest", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;

  test("is a born-native ESM adapter package", () => {
    expect(manifest.name).toBe("@mocaos/cortex-openclaw");
    expect(manifest.version).toBe("2.0.0-alpha.1");
    expect(manifest.type).toBe("module");
    expect(manifest.license).toBe("Apache-2.0");
    expect(manifest.exports).toEqual({ ".": "./src/index.ts" });
  });
});

describe("buildOpenClawMcpEntry — remote Streamable HTTP", () => {
  test("emits the verified streamable-http schema with a placeholder key", () => {
    const entry = asHttp(buildOpenClawMcpEntry({ baseUrl: "https://cortex.example.com/" }));

    expect(entry.transport).toBe("streamable-http");
    expect(entry.url).toBe("https://cortex.example.com/mcp");
    expect(entry.headers).toEqual({ "X-API-Key": "${CORTEX_API_KEY}" });
    expect(entry.requestTimeoutMs).toBe(60_000);
    expect(entry.connectionTimeoutMs).toBe(15_000);
    expect(entry.enabled).toBeUndefined();
    expect(entry.toolFilter).toBeUndefined();
    expect("command" in entry).toBe(false);
    expect("args" in entry).toBe(false);
  });

  test("does not double the /mcp suffix and keeps an explicit key", () => {
    const entry = asHttp(
      buildOpenClawMcpEntry({
        baseUrl: "http://127.0.0.1:8787/mcp",
        apiKey: "cortex_rw_test",
        requestTimeoutMs: 90_000,
        connectionTimeoutMs: 5_000,
        enabled: false,
        supportsParallelToolCalls: true,
      }),
    );

    expect(entry.url).toBe("http://127.0.0.1:8787/mcp");
    expect(entry.headers).toEqual({ "X-API-Key": "cortex_rw_test" });
    expect(entry.requestTimeoutMs).toBe(90_000);
    expect(entry.connectionTimeoutMs).toBe(5_000);
    expect(entry.enabled).toBe(false);
    expect(entry.supportsParallelToolCalls).toBe(true);
  });

  test("defaults to the loopback hub", () => {
    const entry = asHttp(buildOpenClawMcpEntry());
    expect(entry.url).toBe(`${CORTEX_OPENCLAW_DEFAULT_BASE_URL}/mcp`);
  });

  test("rejects bad base URLs, names and timeouts", () => {
    expect(() => buildOpenClawMcpEntry({ baseUrl: "ftp://example.com" })).toThrow(/http or https/);
    expect(() => buildOpenClawMcpEntry({ baseUrl: "not a url" })).toThrow(/not a valid URL/);
    expect(() => buildOpenClawMcpEntry({ serverName: "cor tex" })).toThrow(/A-Za-z0-9_-/);
    expect(() => buildOpenClawMcpEntry({ requestTimeoutMs: 0 })).toThrow(/positive integer/);
    expect(() => buildOpenClawMcpEntry({ connectionTimeoutMs: 1.5 })).toThrow(/positive integer/);
    expect(() => buildOpenClawMcpEntry({ transport: "both" })).toThrow(/buildOpenClawMcpConfig/);
  });
});

describe("buildOpenClawMcpEntry — local stdio", () => {
  test("emits the npx stdio shape and omits transport (OpenClaw default)", () => {
    const entry = asStdio(
      buildOpenClawMcpEntry({
        transport: "stdio",
        baseUrl: "http://127.0.0.1:8787",
        scopeId: "team_pricing",
        readScopes: ["private", "org"],
        stateDir: "/home/agent/.openclaw/state/cortex",
        memoryDir: "/home/agent/.openclaw/workspace/memory",
      }),
    );

    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", "@mocaos/cortex-mcp"]);
    expect(entry.env).toEqual({
      CORTEX_URL: "http://127.0.0.1:8787",
      CORTEX_API_KEY: "${CORTEX_API_KEY}",
      CORTEX_SCOPE: "team_pricing",
      CORTEX_SCOPE_READ: "private,org",
      CORTEX_STATE_DIR: "/home/agent/.openclaw/state/cortex",
      CORTEX_MEMORY_DIR: "/home/agent/.openclaw/workspace/memory",
    });
    expect(entry.transport).toBeUndefined();
    expect("url" in entry).toBe(false);
    expect("headers" in entry).toBe(false);
  });

  test("defaults CORTEX_SCOPE to private so writes never land in a shared scope", () => {
    const entry = asStdio(buildOpenClawMcpEntry({ transport: "stdio" }));
    expect(entry.env?.CORTEX_SCOPE).toBe("private");
    expect(entry.env?.CORTEX_URL).toBe(CORTEX_OPENCLAW_DEFAULT_BASE_URL);
  });

  test("rejects relative, tilde and duplicate scope inputs", () => {
    expect(() => buildOpenClawMcpEntry({ transport: "stdio", stateDir: "state/cortex" })).toThrow(
      /absolute path/,
    );
    expect(() => buildOpenClawMcpEntry({ transport: "stdio", memoryDir: "~/memory" })).toThrow(
      /does not expand/,
    );
    expect(() =>
      buildOpenClawMcpEntry({ transport: "stdio", readScopes: ["private", "private"] }),
    ).toThrow(/duplicate read scope/);
    expect(() => buildOpenClawMcpEntry({ transport: "stdio", scopeId: "a,b" })).toThrow(
      /scopeId/,
    );
  });
});

describe("buildOpenClawMcpConfig", () => {
  test("emits both servers by default and keeps the canonical doctor target", () => {
    const patch = buildOpenClawMcpConfig();
    expect(Object.keys(patch.mcp.servers).sort()).toEqual(["cortex", "cortex-local"]);

    const remote = asHttp(patch.mcp.servers.cortex as OpenClawMcpServerEntry);
    const local = asStdio(patch.mcp.servers["cortex-local"] as OpenClawMcpServerEntry);
    expect(remote.transport).toBe("streamable-http");
    expect(local.command).toBe("npx");
  });

  test("honours a single transport and a custom server name", () => {
    const httpOnly = buildOpenClawMcpConfig({ transport: "http", serverName: "cortex-hub" });
    expect(Object.keys(httpOnly.mcp.servers)).toEqual(["cortex-hub"]);

    const stdioOnly = buildOpenClawMcpConfig({ transport: "stdio", serverName: "cortex-hub" });
    expect(Object.keys(stdioOnly.mcp.servers)).toEqual(["cortex-hub"]);
    expect("command" in (stdioOnly.mcp.servers["cortex-hub"] as object)).toBe(true);
  });

  test("serializes deterministically", () => {
    const first = serializeOpenClawMcpConfig({ transport: "both" });
    const second = serializeOpenClawMcpConfig({ transport: "both" });
    expect(first).toBe(second);
    expect(JSON.parse(first).mcp.servers.cortex.transport).toBe("streamable-http");
  });
});

describe("toolFilter", () => {
  test("readOnly hides cortex_forget from read-only agents", () => {
    const entry = asHttp(buildOpenClawMcpEntry({ readOnly: true }));
    expect(entry.toolFilter).toEqual({ exclude: ["cortex_forget"] });
  });

  test("accepts an explicit include/exclude against real tool names", () => {
    const entry = asHttp(
      buildOpenClawMcpEntry({
        toolFilter: {
          include: ["cortex_recall", "cortex_record"],
          exclude: ["cortex_work"],
        },
      }),
    );
    expect(entry.toolFilter).toEqual({
      include: ["cortex_recall", "cortex_record"],
      exclude: ["cortex_work"],
    });
  });

  test("never includes and excludes the same tool", () => {
    expect(() =>
      buildOpenClawMcpEntry({
        toolFilter: { include: ["cortex_forget"], exclude: ["cortex_forget"] },
      }),
    ).toThrow(/both includes and excludes/);
    expect(() => buildOpenClawMcpEntry({ readOnly: true, toolFilter: { include: ["cortex_forget"] } })).toThrow(
      /readOnly hides cortex_forget/,
    );
  });

  test("rejects unknown tools and duplicates", () => {
    expect(() => buildOpenClawMcpEntry({ toolFilter: { exclude: ["cortex_delet"] } })).toThrow(
      /unknown tool/,
    );
    expect(() =>
      buildOpenClawMcpEntry({ toolFilter: { include: ["cortex_recall", "cortex_recall"] } }),
    ).toThrow(/repeats/);
    expect(CORTEX_MCP_TOOL_NAMES).toContain("cortex_recall");
  });
});

describe("buildOpenClawSkillEnv", () => {
  test("builds the skills.entries.cortex.env patch from the verified skill contract", () => {
    const patch = buildOpenClawSkillEnv({
      baseUrl: "https://cortex.example.com",
      apiKey: "cortex_ro_test",
      scopeId: "team_pricing",
      readScopes: ["private", "org"],
      stateDir: "/home/agent/.openclaw/state/cortex",
      memoryDir: "/home/agent/.openclaw/workspace/memory",
    });

    expect(patch).toEqual({
      skills: {
        entries: {
          cortex: {
            enabled: true,
            env: {
              CORTEX_URL: "https://cortex.example.com",
              CORTEX_API_KEY: "cortex_ro_test",
              CORTEX_SCOPE: "team_pricing",
              CORTEX_SCOPE_READ: "private,org",
              CORTEX_STATE_DIR: "/home/agent/.openclaw/state/cortex",
              CORTEX_MEMORY_DIR: "/home/agent/.openclaw/workspace/memory",
            },
          },
        },
      },
    });
  });

  test("omits optional directories and supports a custom entry key", () => {
    const patch = buildOpenClawSkillEnv({ skillName: "cortex-team", enabled: false });
    const entry = patch.skills.entries["cortex-team"]!;
    expect(entry.enabled).toBe(false);
    expect(entry.env.CORTEX_STATE_DIR).toBeUndefined();
    expect(entry.env.CORTEX_MEMORY_DIR).toBeUndefined();
    expect(entry.env.CORTEX_API_KEY).toBe("${CORTEX_API_KEY}");
  });

  test("rejects unsafe entry names, relative dirs and empty extra env values", () => {
    expect(() => buildOpenClawSkillEnv({ skillName: "cor tex" })).toThrow(/A-Za-z0-9_-/);
    expect(() => buildOpenClawSkillEnv({ stateDir: "./state" })).toThrow(/absolute path/);
    expect(() => buildOpenClawSkillEnv({ extraEnv: { CORTEX_X: "" } })).toThrow(/non-empty/);
  });
});

describe("mergeOpenClawConfig", () => {
  const existing = {
    models: { providers: { anthropic: { api: "anthropic-messages" } } },
    agents: { defaults: { model: "claude" } },
    skills: {
      entries: {
        github: { enabled: true, env: { GITHUB_TOKEN: "ghp_x" } },
        cortex: { enabled: true, env: { CORTEX_URL: "http://old:8787" } },
      },
    },
    mcp: {
      servers: {
        files: { command: "npx", args: ["-y", "server-filesystem"] },
        cortex: { url: "http://old/mcp", transport: "streamable-http" },
      },
    },
    channels: { telegram: { enabled: true } },
  };

  test("preserves unrelated user config and deep-merges the Cortex patch", () => {
    const patch = buildOpenClawMcpConfig({ transport: "both", baseUrl: "http://127.0.0.1:8787" });
    const merged = mergeOpenClawConfig(existing, patch);

    expect(merged.models).toEqual(existing.models);
    expect(merged.agents).toEqual(existing.agents);
    expect(merged.channels).toEqual(existing.channels);
    expect((merged.skills as OpenClawConfig).entries).toEqual(existing.skills.entries);
    const servers = (merged.mcp as OpenClawConfig).servers as Record<string, unknown>;
    expect(servers.files).toEqual(existing.mcp.servers.files);
    expect(servers.cortex).toMatchObject({ url: "http://127.0.0.1:8787/mcp" });
    expect(servers["cortex-local"]).toMatchObject({ command: "npx" });
  });

  test("merges the skill env over an existing entry without dropping other entries", () => {
    const merged = mergeOpenClawConfig(existing, buildOpenClawSkillEnv({ scopeId: "team_a" }));
    const entries = (merged.skills as OpenClawConfig).entries as Record<string, unknown>;
    expect(entries.github).toEqual(existing.skills.entries.github);
    expect(entries.cortex).toMatchObject({
      enabled: true,
      env: { CORTEX_URL: "http://127.0.0.1:8787", CORTEX_SCOPE: "team_a" },
    });
  });

  test("accepts JSON text, null and empty input", () => {
    const fromText = mergeOpenClawConfig(JSON.stringify(existing), buildOpenClawMcpConfig());
    expect(fromText.models).toEqual(existing.models);
    expect(mergeOpenClawConfig(null, buildOpenClawMcpConfig()).mcp).toBeDefined();
    expect(mergeOpenClawConfig("", buildOpenClawMcpConfig()).mcp).toBeDefined();
  });

  test("replaces arrays instead of concatenating them", () => {
    const merged = mergeOpenClawConfig(
      { plugins: { allow: ["browser", "github"] } },
      { plugins: { allow: ["cortex"] } },
    );
    expect((merged.plugins as OpenClawConfig).allow).toEqual(["cortex"]);
  });

  test("does not mutate its inputs", () => {
    const beforeExisting = JSON.stringify(existing);
    const patch = buildOpenClawMcpConfig();
    const beforePatch = JSON.stringify(patch);
    mergeOpenClawConfig(existing, patch);
    expect(JSON.stringify(existing)).toBe(beforeExisting);
    expect(JSON.stringify(patch)).toBe(beforePatch);
  });

  test("is idempotent — two runs produce byte-identical config", () => {
    const patch = buildOpenClawConfig({ transport: "both", scopeId: "team_a" });
    const once = mergeOpenClawConfig(existing, patch);
    const twice = mergeOpenClawConfig(once, patch);
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
    expect(serializeOpenClawConfig(existing, patch)).toBe(
      serializeOpenClawConfig(once, patch),
    );
  });

  test("rejects malformed existing config and prototype pollution", () => {
    expect(() => mergeOpenClawConfig("{not json", {})).toThrow(/not valid JSON/);
    expect(() => mergeOpenClawConfig("[]", {})).toThrow(/must be a JSON object/);
    expect(() => mergeOpenClawConfig(existing, [] as unknown as OpenClawConfig)).toThrow(
      /plain object/,
    );

    const polluted = JSON.parse('{"mcp":{"servers":{"__proto__":{"polluted":true}}}}') as OpenClawConfig;
    expect(() => mergeOpenClawConfig(existing, polluted)).toThrow(/unsafe key "__proto__"/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const headerPollution = JSON.parse('{"mcp":{"servers":{"x":{"headers":{"constructor":"y"}}}}}') as OpenClawConfig;
    expect(() => mergeOpenClawConfig({}, headerPollution)).toThrow(/unsafe key "constructor"/);
  });
});

describe("buildOpenClawCronSchedule", () => {
  test("emits the memory-hygiene and builder-worker jobs as isolated, silent automations", () => {
    const schedule = buildOpenClawCronSchedule();

    expect(schedule.jobs.map((job) => job.name)).toEqual([
      "cortex-memory-hygiene",
      "cortex-builder-worker",
    ]);
    for (const job of schedule.jobs) {
      expect(job.session).toBe("isolated");
      expect(job.delivery).toBe("none");
      expect(job.timeoutSeconds).toBe(300);
      expect(job.schedule.cron.split(/\s+/)).toHaveLength(5);
      expect(() => validateCron(job.schedule.cron)).not.toThrow();
    }

    const [hygiene, builder] = schedule.jobs;
    expect(hygiene?.schedule.cron).toBe("*/30 * * * *");
    expect(builder?.schedule.cron).toBe("0 * * * *");
    expect(hygiene?.prompt).toContain("cortex_watch");
    expect(hygiene?.prompt).toContain("cortex_record");
    expect(hygiene?.prompt).toContain("agent_derived");
    expect(hygiene?.prompt).toContain("CORTEX_STATE_DIR");
    expect(hygiene?.prompt).toContain("NO_REPLY");
    expect(hygiene?.prompt).toContain("Never record that the heartbeat woke up");
    expect(builder?.prompt).toContain("cortex_work");
    expect(builder?.prompt).toContain("cite");
    expect(builder?.prompt).toContain("NO_REPLY");
  });

  test("honours cadence, timezone, scope and agent overrides", () => {
    const schedule = buildOpenClawCronSchedule({
      hygieneCron: "*/15 * * * *",
      builderCron: "0 3 * * 1-5",
      timezone: "Europe/Berlin",
      agent: "ops",
      scopeId: "team_pricing",
      readScopes: ["private"],
      timeoutSeconds: 600,
    });

    expect(schedule.timezone).toBe("Europe/Berlin");
    expect(schedule.jobs[0]?.schedule).toEqual({ cron: "*/15 * * * *", tz: "Europe/Berlin" });
    expect(schedule.jobs[1]?.schedule.cron).toBe("0 3 * * 1-5");
    expect(schedule.jobs[0]?.agent).toBe("ops");
    expect(schedule.jobs[0]?.timeoutSeconds).toBe(600);
    expect(schedule.jobs[0]?.prompt).toContain("team_pricing");
    expect(schedule.jobs[0]?.prompt).toContain("private");
  });

  test("rejects invalid cron expressions, timezones and timeouts", () => {
    expect(() => buildOpenClawCronSchedule({ hygieneCron: "* * * *" })).toThrow(/5-field cron/);
    expect(() => buildOpenClawCronSchedule({ hygieneCron: "60 * * * *" })).toThrow(/outside 0-59/);
    expect(() => buildOpenClawCronSchedule({ builderCron: "* 24 * * *" })).toThrow(/outside 0-23/);
    expect(() => buildOpenClawCronSchedule({ builderCron: "*/0 * * * *" })).toThrow(/invalid step/);
    expect(() => buildOpenClawCronSchedule({ builderCron: "0 0 0 * *" })).toThrow(/outside 1-31/);
    expect(() => buildOpenClawCronSchedule({ timezone: "Mars/Olympus" })).toThrow(/IANA zone/);
    expect(() => buildOpenClawCronSchedule({ timeoutSeconds: 0 })).toThrow(/positive integer/);
  });

  test("validateCron accepts the supported subset and normalizes whitespace", () => {
    expect(validateCron("  0  9 * * 1-5 ")).toBe("0 9 * * 1-5");
    expect(validateCron("0,30 */2 1-15 */3 0-7")).toBe("0,30 */2 1-15 */3 0-7");
  });
});

describe("buildOpenClawInstallCommands", () => {
  test("returns exact skill and doctor commands", () => {
    const commands = buildOpenClawInstallCommands();
    expect(commands.installSkill).toContain("openclaw skills install");
    expect(commands.installSkill).toContain("--as cortex");
    expect(commands.installSkill).toContain("./apps/skills-portal/public/openclaw");
    expect(commands.installSkillGlobal).toBe(`${commands.installSkill} --global`);
    expect(commands.doctor).toBe("openclaw mcp doctor cortex --probe");
    expect(commands.updateSkills).toBe("openclaw skills update --all");
  });

  test("mcp add uses one --arg per argument, never a joined string", () => {
    const commands = buildOpenClawInstallCommands();
    expect(commands.addStdio).toContain("openclaw mcp add cortex");
    expect(commands.addStdio).toContain("--command npx");
    expect(commands.addStdio).toContain("--arg -y");
    expect(commands.addStdio).toContain("--arg @mocaos/cortex-mcp");
    expect(commands.addStdio).not.toContain("--arg '-y @mocaos/cortex-mcp'");
    expect(commands.addStdio).toContain("--env CORTEX_URL=http://127.0.0.1:8787");
    expect(commands.addStdio).toContain("'CORTEX_API_KEY=${CORTEX_API_KEY}'");
  });

  test("mcp set carries the same JSON as the generated HTTP entry", () => {
    const commands = buildOpenClawInstallCommands({ baseUrl: "https://cortex.example.com" });
    const expected = buildOpenClawMcpEntry({ transport: "http", baseUrl: "https://cortex.example.com" });
    expect(commands.setHttp).toStartWith("openclaw mcp set cortex '");
    expect(parseJsonArg(commands.setHttp)).toEqual(expected);
    expect(parseJsonArg(commands.setHttp)).toMatchObject({
      transport: "streamable-http",
      url: "https://cortex.example.com/mcp",
      headers: { "X-API-Key": "${CORTEX_API_KEY}" },
    });
  });

  test("readOnly adds a tools command that hides cortex_forget", () => {
    const commands = buildOpenClawInstallCommands({ readOnly: true });
    expect(commands.configureTools).toBe(
      "openclaw mcp tools cortex --exclude cortex_forget",
    );
    expect(commands.sequence).toContain("openclaw mcp tools cortex --exclude cortex_forget");
  });

  test("emits both automations with OpenClaw's real create flags", () => {
    const commands = buildOpenClawInstallCommands({ agent: "ops", timezone: "Europe/Berlin" });
    expect(commands.automations).toHaveLength(2);

    const [hygiene, builder] = commands.automations;
    expect(hygiene).toStartWith("openclaw automations create '*/30 * * * *' ");
    expect(hygiene).toContain("--name cortex-memory-hygiene");
    expect(hygiene).toContain("--session isolated");
    expect(hygiene).toContain("--no-deliver");
    expect(hygiene).toContain("--timeout-seconds 300");
    expect(hygiene).toContain("--tz Europe/Berlin");
    expect(hygiene).toContain("--agent ops");
    expect(builder).toContain("--name cortex-builder-worker");
  });

  test("orders the install sequence so the probe runs before automations", () => {
    const commands = buildOpenClawInstallCommands();
    expect(commands.sequence[0]).toBe(commands.installSkill);
    expect(commands.sequence).toContain(commands.setHttp);
    expect(commands.sequence.indexOf(commands.doctor)).toBeGreaterThan(
      commands.sequence.indexOf(commands.setHttp),
    );
    expect(commands.sequence.indexOf(commands.automations[0]!)).toBeGreaterThan(
      commands.sequence.indexOf(commands.doctor),
    );
  });

  test("stdio transport uses mcp add instead of mcp set in the sequence", () => {
    const commands = buildOpenClawInstallCommands({ transport: "stdio" });
    expect(commands.sequence).toContain(commands.addStdio);
    expect(commands.sequence).not.toContain(commands.setHttp);
  });

  test("is deterministic and shell-quotes risky values", () => {
    const options = { skillSource: "/tmp/my skills/cortex", baseUrl: "https://cortex.example.com" };
    expect(buildOpenClawInstallCommands(options)).toEqual(buildOpenClawInstallCommands(options));

    expect(commands_quote("/tmp/my skills/cortex")).toBe("'/tmp/my skills/cortex'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("plain-value_1")).toBe("plain-value_1");
    expect(shellQuote("${CORTEX_API_KEY}")).toBe("'${CORTEX_API_KEY}'");
    expect(buildOpenClawInstallCommands(options).installSkill).toContain("'/tmp/my skills/cortex'");
  });

  test("rejects empty or multi-line skill sources", () => {
    expect(() => buildOpenClawInstallCommands({ skillSource: "  " })).toThrow(/must not be empty/);
    expect(() => buildOpenClawInstallCommands({ skillSource: "a\nb" })).toThrow(/single line/);
  });
});

function commands_quote(value: string): string {
  return shellQuote(value);
}
