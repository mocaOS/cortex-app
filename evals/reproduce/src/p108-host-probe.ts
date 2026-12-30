/**
 * Wave 108 lane 8 — bounded offline host capability probe.
 *
 * Probes opencode, claude, pi, hermes and openclaw in isolated disposable HOME
 * directories: pins executable path + SHA-256 + version, creates offline assets,
 * runs bounded steps (version -> plugin_load -> turn -> restart), records
 * distinct boolean receipts, and derives a strictly monotonic stage
 * (absent < version_only < plugin_load < real_turn). Missing binaries,
 * version-only probes and mock harnesses are never promoted to real_turn.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const P108_HOST_PROBE_SCHEMA = "cortex/p108-host-probe@1" as const;
export const HOST_PROBE_HOSTS = [
  "opencode",
  "claude",
  "pi",
  "hermes",
  "openclaw",
] as const;
export type HostProbeHost = (typeof HOST_PROBE_HOSTS)[number];
export const HOST_PROBE_STAGES = [
  "absent",
  "version_only",
  "plugin_load",
  "real_turn",
] as const;
export type HostProbeStage = (typeof HOST_PROBE_STAGES)[number];

export interface HostProbeAssets {
  isolatedHome: string;
  skillPath: string;
  configPath: string;
  pluginPath: string;
  workspacePath: string;
  assetSha256: Record<string, string>;
}

export interface HostProbeStepResult {
  step: "version" | "plugin_load" | "turn" | "restart";
  attempted: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  outputTruncated: boolean;
  elapsedMs: number;
  markerObserved: boolean;
  error: string | null;
}

export interface HostProbeReceipt {
  schema: typeof P108_HOST_PROBE_SCHEMA;
  host: HostProbeHost;
  isolatedHome: string;
  executablePath: string | null;
  executableSha256: string | null;
  version: string | null;
  assets: HostProbeAssets;
  binaryFound: boolean;
  versionObserved: boolean;
  pluginLoaded: boolean;
  turnObserved: boolean;
  restartObserved: boolean;
  stage: HostProbeStage;
  steps: HostProbeStepResult[];
  errors: string[];
}

export interface HostProbeRunnerResult {
  exitCode: number | null;
  signal?: string | null;
  timedOut?: boolean;
  outputTruncated?: boolean;
  output?: string;
  stdout?: string;
  stderr?: string;
  elapsedMs?: number;
}

export type HostProbeRunner = (
  invocation: {
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
  },
) => HostProbeRunnerResult | Promise<HostProbeRunnerResult>;

export interface HostProbeOptions {
  root?: string;
  hosts?: readonly HostProbeHost[];
  executablePath?: Partial<Record<HostProbeHost, string>>;
  timeoutsMs?: Partial<Record<"version" | "pluginLoad" | "turn" | "restart", number>>;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  runner?: HostProbeRunner;
  keepHomes?: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_TIMEOUTS = {
  version: 5_000,
  pluginLoad: 10_000,
  turn: 30_000,
  restart: 30_000,
} as const;

const HOST_SPECS: Record<
  HostProbeHost,
  {
    pluginLoadArgs: (assets: HostProbeAssets) => string[];
    turnArgs: (assets: HostProbeAssets, promptPath: string) => string[];
    restartArgs: (assets: HostProbeAssets) => string[];
  }
> = {
  opencode: {
    pluginLoadArgs: (assets) => [
      "plugin",
      "list",
      "--offline-plugin-load",
      assets.pluginPath,
      "--config",
      assets.configPath,
    ],
    turnArgs: (assets, promptPath) => [
      "turn",
      "--prompt",
      promptPath,
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
    restartArgs: (assets) => [
      "restart",
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
  },
  claude: {
    pluginLoadArgs: (assets) => [
      "plugin",
      "list",
      "--offline-plugin-load",
      assets.pluginPath,
      "--config",
      assets.configPath,
    ],
    turnArgs: (assets, promptPath) => [
      "turn",
      "--prompt",
      promptPath,
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
    restartArgs: (assets) => [
      "restart",
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
  },
  pi: {
    pluginLoadArgs: (assets) => [
      "plugin",
      "list",
      "--offline-plugin-load",
      assets.pluginPath,
      "--config",
      assets.configPath,
    ],
    turnArgs: (assets, promptPath) => [
      "turn",
      "--prompt",
      promptPath,
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
    restartArgs: (assets) => [
      "restart",
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
  },
  hermes: {
    pluginLoadArgs: (assets) => [
      "plugin",
      "list",
      "--offline-plugin-load",
      assets.pluginPath,
      "--config",
      assets.configPath,
    ],
    turnArgs: (assets, promptPath) => [
      "turn",
      "--prompt",
      promptPath,
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
    restartArgs: (assets) => [
      "restart",
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
  },
  openclaw: {
    pluginLoadArgs: (assets) => [
      "plugin",
      "list",
      "--offline-plugin-load",
      assets.pluginPath,
      "--config",
      assets.configPath,
    ],
    turnArgs: (assets, promptPath) => [
      "turn",
      "--prompt",
      promptPath,
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
    restartArgs: (assets) => [
      "restart",
      "--workspace",
      assets.workspacePath,
      "--config",
      assets.configPath,
    ],
  },
};

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function deriveHostStage(flags: {
  binaryFound: boolean;
  versionObserved: boolean;
  pluginLoaded: boolean;
  turnObserved: boolean;
  restartObserved?: boolean;
}): HostProbeStage {
  if (!flags.binaryFound) return "absent";
  if (!flags.versionObserved) return "absent";
  if (!flags.pluginLoaded) return "version_only";
  if (!flags.turnObserved) return "plugin_load";
  return "real_turn";
}

export function resolveHostExecutable(
  host: HostProbeHost,
  options: HostProbeOptions = {},
): { executablePath: string | null; executableSha256: string | null; error: string | null } {
  const override = options.executablePath?.[host];
  let candidate: string | undefined;
  if (override !== undefined) {
    candidate = override;
  } else {
    const pathEnv = process.env.PATH ?? "";
    for (const dir of pathEnv.split(":")) {
      if (!dir) continue;
      const full = join(dir, host);
      try {
        const st = statSync(full);
        if (st.isFile()) {
          accessSync(full, fsConstants.X_OK);
          candidate = full;
          break;
        }
      } catch {
        // continue scanning PATH
      }
    }
  }
  if (candidate === undefined) {
    return {
      executablePath: null,
      executableSha256: null,
      error: `binary not found: ${host}`,
    };
  }
  try {
    const st = statSync(candidate);
    if (!st.isFile()) {
      return {
        executablePath: null,
        executableSha256: null,
        error: `not a regular executable file: ${candidate}`,
      };
    }
    accessSync(candidate, fsConstants.X_OK);
    const real = realpathSync(candidate);
    const sha = sha256Hex(readFileSync(real));
    return { executablePath: real, executableSha256: sha, error: null };
  } catch (error) {
    return {
      executablePath: null,
      executableSha256: null,
      error: `unreadable or non-executable binary ${candidate}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

function createOfflineAssets(host: HostProbeHost, root: string): {
  isolatedHome: string;
  assets: HostProbeAssets;
  promptPath: string;
} {
  mkdirSync(root, { recursive: true });
  const isolatedHome = mkdtempSync(join(root, `p108-host-probe-${host}-`));
  for (const dir of ["assets", "config", "cache", "data", "tmp", "workspace"]) {
    mkdirSync(join(isolatedHome, dir), { recursive: true });
  }
  const skillPath = join(isolatedHome, "assets", "SKILL.md");
  const configPath = join(isolatedHome, "assets", `${host}-config.json`);
  const pluginPath = join(isolatedHome, "assets", `${host}-plugin.json`);
  const promptPath = join(isolatedHome, "assets", "probe-prompt.txt");
  const workspacePath = join(isolatedHome, "workspace");
  const skillContent = `---\nname: cortex\ndescription: Offline Cortex probe skill\n---\n# Cortex\nOne offline skill asset for ${host}.\n`;
  const configContent = JSON.stringify(
    {
      schema: "cortex/p108-host-probe-config@1",
      host,
      offline: true,
      mcp: { servers: { cortex: { transport: "stdio", command: "cortex-mcp" } } },
    },
    null,
    2,
  );
  const pluginContent = JSON.stringify(
    {
      schema: "cortex/p108-host-probe-plugin@1",
      host,
      plugin: "@mocaos/cortex-opencode",
      offline: true,
    },
    null,
    2,
  );
  const promptContent =
    "Offline host capability probe turn. Reply with CORTEX_P108_TURN.\n";
  writeFileSync(skillPath, skillContent, "utf8");
  writeFileSync(configPath, configContent, "utf8");
  writeFileSync(pluginPath, pluginContent, "utf8");
  writeFileSync(promptPath, promptContent, "utf8");
  const assetSha256: Record<string, string> = {
    skill: sha256Hex(readFileSync(skillPath)),
    config: sha256Hex(readFileSync(configPath)),
    plugin: sha256Hex(readFileSync(pluginPath)),
    prompt: sha256Hex(readFileSync(promptPath)),
  };
  return {
    isolatedHome,
    assets: {
      isolatedHome,
      skillPath,
      configPath,
      pluginPath,
      workspacePath,
      assetSha256,
    },
    promptPath,
  };
}

function makeChildEnv(
  isolatedHome: string,
  executablePath: string | null,
  extra: Record<string, string> | undefined,
): Record<string, string> {
  const pathParts: string[] = [];
  if (executablePath !== null) pathParts.push(dirname(executablePath));
  pathParts.push("/usr/local/bin", "/usr/bin", "/bin");
  return {
    HOME: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, "config"),
    XDG_CACHE_HOME: join(isolatedHome, "cache"),
    XDG_DATA_HOME: join(isolatedHome, "data"),
    TMPDIR: join(isolatedHome, "tmp"),
    PATH: pathParts.join(":"),
    CI: "1",
    NO_COLOR: "1",
    ...(extra ?? {}),
  };
}

async function defaultRunner(invocation: {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
}): Promise<HostProbeRunnerResult> {
  const started = Date.now();
  const [command, ...args] = invocation.argv;
  if (!command) {
    return { exitCode: null, output: "", elapsedMs: 0, timedOut: false, outputTruncated: false };
  }
  const result = spawnSync(command, args, {
    cwd: invocation.cwd,
    env: invocation.env,
    encoding: "utf8",
    timeout: invocation.timeoutMs,
    maxBuffer: Math.max(1, invocation.maxOutputBytes),
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const elapsedMs = Math.max(0, Date.now() - started);
  const err = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = err?.code === "ETIMEDOUT" || result.signal === "SIGKILL";
  const outputTruncated = err?.code === "ENOBUFS";
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(
    0,
    invocation.maxOutputBytes,
  );
  return {
    exitCode: typeof result.status === "number" ? result.status : null,
    signal: result.signal ?? null,
    timedOut,
    outputTruncated,
    output,
    elapsedMs,
  };
}

export async function probeHost(
  host: HostProbeHost,
  options: HostProbeOptions = {},
): Promise<HostProbeReceipt> {
  const root = options.root ?? "/tmp/opencode";
  const maxOutputBytes = Math.max(
    1,
    Math.min(
      DEFAULT_MAX_OUTPUT_BYTES,
      Math.floor(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES),
    ),
  );
  const timeouts = {
    version: Math.max(1, Math.min(60_000, Math.floor(options.timeoutsMs?.version ?? DEFAULT_TIMEOUTS.version))),
    pluginLoad: Math.max(1, Math.min(60_000, Math.floor(options.timeoutsMs?.pluginLoad ?? DEFAULT_TIMEOUTS.pluginLoad))),
    turn: Math.max(1, Math.min(60_000, Math.floor(options.timeoutsMs?.turn ?? DEFAULT_TIMEOUTS.turn))),
    restart: Math.max(1, Math.min(60_000, Math.floor(options.timeoutsMs?.restart ?? DEFAULT_TIMEOUTS.restart))),
  };

  const { isolatedHome, assets, promptPath } = createOfflineAssets(host, root);
  const errors: string[] = [];
  const steps: HostProbeStepResult[] = [];

  const resolved = resolveHostExecutable(host, options);
  if (resolved.error !== null) errors.push(resolved.error);
  const binaryFound =
    resolved.executablePath !== null && resolved.executableSha256 !== null;
  let versionObserved = false;
  let pluginLoaded = false;
  let turnObserved = false;
  let restartObserved = false;
  let version: string | null = null;

  const env = makeChildEnv(isolatedHome, resolved.executablePath, options.env);
  const runner = options.runner ?? defaultRunner;

  const runStep = async (
    step: "version" | "plugin_load" | "turn" | "restart",
    stepArgs: string[],
    timeoutMs: number,
    marker?: string,
  ): Promise<{ result: HostProbeRunnerResult; markerObserved: boolean }> => {
    const started = Date.now();
    const argv = [resolved.executablePath as string, ...stepArgs];
    if (step === "version") argv.splice(1, 0, "--version");
    try {
      const result = await runner({
        argv,
        env,
        cwd: assets.workspacePath,
        timeoutMs,
        maxOutputBytes,
      });
      const output = `${result.output ?? ""}${result.stdout ?? ""}${result.stderr ?? ""}`;
      const markerObserved =
        marker !== undefined
          ? output.includes(marker)
          : step === "version" &&
            result.exitCode === 0 &&
            result.timedOut !== true &&
            output.trim().length > 0;
      steps.push({
        step,
        attempted: true,
        exitCode: result.exitCode ?? null,
        signal: result.signal ?? null,
        timedOut: result.timedOut === true,
        outputTruncated: result.outputTruncated === true,
        elapsedMs:
          typeof result.elapsedMs === "number" && Number.isFinite(result.elapsedMs)
            ? Math.max(0, result.elapsedMs)
            : Math.max(0, Date.now() - started),
        markerObserved,
        error: null,
      });
      return { result, markerObserved };
    } catch (error) {
      steps.push({
        step,
        attempted: true,
        exitCode: null,
        signal: null,
        timedOut: false,
        outputTruncated: false,
        elapsedMs: Math.max(0, Date.now() - started),
        markerObserved: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        result: { exitCode: null, output: "", elapsedMs: 0 },
        markerObserved: false,
      };
    }
  };

  try {
    if (binaryFound) {
      // Step 1: version
      const versionArgs: string[] = [];
      // argv constructed as [exe, --version] by runStep.
      const versionRun = await runStep(
        "version",
        versionArgs,
        timeouts.version,
      );
      const output = `${versionRun.result.output ?? versionRun.result.stdout ?? ""}${
        versionRun.result.stderr ?? ""
      }`;
      const okExit =
        versionRun.result.exitCode === 0 && versionRun.result.timedOut !== true;
      const line =
        output
          .split(/\r?\n/u)
          .map((entry) => entry.trim())
          .find((entry) => entry.length > 0) ?? "";
      if (okExit && line.length > 0) {
        version = line;
        versionObserved = true;
      } else {
        errors.push(`version probe failed for ${host}`);
      }

      if (versionObserved) {
        const spec = HOST_SPECS[host];
        // Step 2: plugin load
        const pluginRun = await runStep(
          "plugin_load",
          spec.pluginLoadArgs(assets),
          timeouts.pluginLoad,
          "CORTEX_P108_PLUGIN_LOADED",
        );
        pluginLoaded =
          pluginRun.result.exitCode === 0 &&
          pluginRun.result.timedOut !== true &&
          pluginRun.markerObserved;

        if (pluginLoaded) {
          // Step 3: real turn (+ bounded transcript written inside workspace)
          const turnRun = await runStep(
            "turn",
            spec.turnArgs(assets, promptPath),
            timeouts.turn,
            "CORTEX_P108_TURN",
          );
          const transcriptPath = join(assets.workspacePath, "turn-transcript.txt");
          const altTranscriptPath = join(assets.workspacePath, "transcript.txt");
          const transcriptExists = [transcriptPath, altTranscriptPath].some((p) => {
            try {
              return existsSync(p) && statSync(p).isFile() && statSync(p).size <= maxOutputBytes;
            } catch {
              return false;
            }
          });
          turnObserved =
            turnRun.result.exitCode === 0 &&
            turnRun.result.timedOut !== true &&
            turnRun.markerObserved &&
            transcriptExists;

          if (turnObserved) {
            // Step 4: restart in the same disposable home
            const restartRun = await runStep(
              "restart",
              spec.restartArgs(assets),
              timeouts.restart,
              "CORTEX_P108_RESTART",
            );
            restartObserved =
              restartRun.result.exitCode === 0 &&
              restartRun.result.timedOut !== true &&
              restartRun.markerObserved;
          }
        }
      }
    }
  } finally {
    if (options.keepHomes !== true) {
      try {
        rmSync(isolatedHome, { recursive: true, force: true });
      } catch {
        // cleanup best effort
      }
    }
  }

  const stage = deriveHostStage({
    binaryFound,
    versionObserved,
    pluginLoaded,
    turnObserved,
    restartObserved,
  });

  return {
    schema: P108_HOST_PROBE_SCHEMA,
    host,
    isolatedHome,
    executablePath: binaryFound ? resolved.executablePath : null,
    executableSha256: binaryFound ? resolved.executableSha256 : null,
    version: versionObserved ? version : null,
    assets,
    binaryFound,
    versionObserved,
    pluginLoaded,
    turnObserved,
    restartObserved,
    stage,
    steps,
    errors,
  };
}

export interface HostProbeReceiptValidation {
  ok: boolean;
  valid: boolean;
  errors: string[];
}

export function validateHostProbeReceipt(
  receipt: HostProbeReceipt,
): HostProbeReceiptValidation {
  const errors: string[] = [];
  if (!receipt || typeof receipt !== "object") {
    return { ok: false, valid: false, errors: ["receipt missing"] };
  }
  if (receipt.schema !== P108_HOST_PROBE_SCHEMA) {
    errors.push("invalid schema");
  }
  if (!(HOST_PROBE_HOSTS as readonly string[]).includes(String(receipt.host))) {
    errors.push(`unknown host ${String(receipt.host)}`);
  }
  if (!receipt.binaryFound) {
    if (receipt.versionObserved) errors.push("missing binary cannot observe version");
    if (receipt.pluginLoaded) errors.push("missing binary cannot load plugin");
    if (receipt.turnObserved) errors.push("missing binary cannot observe turn");
    if (receipt.restartObserved) errors.push("missing binary cannot observe restart");
  }
  if (receipt.versionObserved && !receipt.binaryFound) {
    errors.push("version observed without binary");
  }
  if (receipt.pluginLoaded && !receipt.versionObserved) {
    errors.push("plugin load requires version observation");
  }
  if (receipt.turnObserved && !receipt.pluginLoaded) {
    errors.push("turn observation requires plugin load");
  }
  if (receipt.restartObserved && !receipt.turnObserved) {
    errors.push("restart observation requires turn observation");
  }
  if (receipt.binaryFound) {
    if (typeof receipt.executablePath !== "string" || receipt.executablePath.length === 0) {
      errors.push("binary found requires executablePath");
    }
    if (
      typeof receipt.executableSha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(receipt.executableSha256)
    ) {
      errors.push("binary found requires executableSha256");
    }
  } else if (receipt.executablePath !== null || receipt.executableSha256 !== null) {
    errors.push("absent binary must have null executablePath and executableSha256");
  }
  if (receipt.versionObserved) {
    if (typeof receipt.version !== "string" || receipt.version.length === 0) {
      errors.push("version observed requires version string");
    }
  } else if (receipt.version !== null) {
    errors.push("version must be null when versionObserved is false");
  }
  const derived = deriveHostStage({
    binaryFound: receipt.binaryFound,
    versionObserved: receipt.versionObserved,
    pluginLoaded: receipt.pluginLoaded,
    turnObserved: receipt.turnObserved,
    restartObserved: receipt.restartObserved,
  });
  if (receipt.stage !== derived) {
    errors.push(
      `stage ${receipt.stage} inconsistent with observed booleans (expected ${derived})`,
    );
  }
  if (
    receipt.stage === "real_turn" &&
    !(
      receipt.binaryFound &&
      receipt.versionObserved &&
      receipt.pluginLoaded &&
      receipt.turnObserved
    )
  ) {
    errors.push(
      "stage real_turn requires binaryFound && versionObserved && pluginLoaded && turnObserved",
    );
  }
  if (receipt.stage === "version_only" && receipt.pluginLoaded) {
    errors.push("version-only probe cannot report pluginLoaded");
  }
  if (receipt.stage === "plugin_load" && receipt.turnObserved) {
    errors.push("plugin load cannot report turnObserved");
  }
  if (receipt.stage === "absent" && receipt.versionObserved) {
    errors.push("absent stage cannot report versionObserved");
  }
  return { ok: errors.length === 0, valid: errors.length === 0, errors };
}

export function verifyHostCapabilityProbe(result: {
  schema?: string;
  receipts?: readonly HostProbeReceipt[];
}): {
  ok: boolean;
  receipts: readonly HostProbeReceipt[];
  errors: string[];
  stagesByHost: Record<string, HostProbeStage>;
} {
  const errors: string[] = [];
  const receipts = result?.receipts ?? [];
  if (result?.schema !== P108_HOST_PROBE_SCHEMA) {
    errors.push("invalid result schema");
  }
  if (receipts.length !== HOST_PROBE_HOSTS.length) {
    errors.push(
      `expected ${HOST_PROBE_HOSTS.length} host receipts, got ${receipts.length}`,
    );
  }
  const seen = new Set<string>();
  const stagesByHost: Record<string, HostProbeStage> = {};
  receipts.forEach((receipt, index) => {
    if (seen.has(receipt.host)) errors.push(`duplicate host receipt: ${receipt.host}`);
    seen.add(receipt.host);
    if (receipt.host !== HOST_PROBE_HOSTS[index]) {
      errors.push(
        `host receipt order mismatch at ${index}: expected ${HOST_PROBE_HOSTS[index]}, got ${receipt.host}`,
      );
    }
    const validation = validateHostProbeReceipt(receipt);
    if (!validation.ok) {
      for (const error of validation.errors) {
        errors.push(`${receipt.host}: ${error}`);
      }
    }
    stagesByHost[receipt.host] = receipt.stage;
  });
  for (const host of HOST_PROBE_HOSTS) {
    if (!seen.has(host)) errors.push(`missing host receipt: ${host}`);
  }
  return {
    ok: errors.length === 0,
    receipts,
    errors,
    stagesByHost,
  };
}

export async function probeHosts(options: HostProbeOptions = {}): Promise<{
  schema: typeof P108_HOST_PROBE_SCHEMA;
  receipts: HostProbeReceipt[];
  errors: string[];
}> {
  const receipts: HostProbeReceipt[] = [];
  for (const host of HOST_PROBE_HOSTS) {
    receipts.push(await probeHost(host, options));
  }
  const validation = verifyHostCapabilityProbe({
    schema: P108_HOST_PROBE_SCHEMA,
    receipts,
  });
  return {
    schema: P108_HOST_PROBE_SCHEMA,
    receipts,
    errors: validation.errors,
  };
}

/** Wave 108 alias with optional host subset (used by the offline probe CLI/tests). */
export async function probeOfflineHosts(options: HostProbeOptions = {}): Promise<{
  schema: typeof P108_HOST_PROBE_SCHEMA;
  receipts: HostProbeReceipt[];
  hosts: HostProbeReceipt[];
  errors: string[];
}> {
  const requested = options.hosts ?? HOST_PROBE_HOSTS;
  const ordered = HOST_PROBE_HOSTS.filter((host) => requested.includes(host));
  const extra = requested.filter((host) => !HOST_PROBE_HOSTS.includes(host));
  const receipts: HostProbeReceipt[] = [];
  for (const host of [...ordered, ...extra]) {
    receipts.push(await probeHost(host, options));
  }
  const errors: string[] = [];
  for (const receipt of receipts) {
    const validation = validateHostProbeReceipt(receipt);
    errors.push(...validation.errors.map((error) => `${receipt.host}: ${error}`));
  }
  return {
    schema: P108_HOST_PROBE_SCHEMA,
    receipts,
    hosts: receipts,
    errors,
  };
}

export const runOfflineHostProbe = probeOfflineHosts;
