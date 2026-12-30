import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  HOST_PROBE_HOSTS,
  HOST_PROBE_STAGES,
  P108_HOST_PROBE_SCHEMA,
  deriveHostStage,
  probeHost,
  probeHosts,
  validateHostProbeReceipt,
  verifyHostCapabilityProbe,
} from "../src/p108-host-probe.ts";
import { verifyExecutedActionChain } from "../src/p98-action-receipts.ts";

const sha256 = (value: Buffer | string): string =>
  createHash("sha256").update(value).digest("hex");
const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function makeFixture(path: string, host: string): void {
  const supportsPlugin = host === "opencode" || host === "claude";
  const supportsTurn = host === "opencode";
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then printf '%s\\n' '9.9.9'; exit 0; fi
case "$*" in
  *restart*) ${supportsTurn ? "printf '%s\\n' CORTEX_P108_RESTART; exit 0" : "exit 1"} ;;
  *turn*) ${supportsTurn ? "printf '%s\\n' 'turn transcript' > turn-transcript.txt; printf '%s\\n' CORTEX_P108_TURN; exit 0" : "exit 1"} ;;
  *--offline-plugin-load*) ${supportsPlugin ? "printf '%s\\n' CORTEX_P108_PLUGIN_LOADED; exit 0" : "exit 1"} ;;
  *) exit 1 ;;
esac
`;
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
}

describe("Wave 108 lane 8 bounded offline host capability probe", () => {
  test("probes isolated homes and emits monotonic stages absent/version_only/plugin_load/real_turn", async () => {
    const base = mkdtempSync(join(tmpdir(), "cortex-w108-l8-"));
    const root = join(base, "root");
    const bin = join(base, "bin");
    mkdirSync(root, { recursive: true });
    mkdirSync(bin, { recursive: true });
    try {
      expect(HOST_PROBE_STAGES).toEqual([
        "absent",
        "version_only",
        "plugin_load",
        "real_turn",
      ]);
      expect(HOST_PROBE_HOSTS).toEqual([
        "opencode",
        "claude",
        "pi",
        "hermes",
        "openclaw",
      ]);
      const fixtures: Record<string, { path: string; real: string; sha: string }> = {};
      for (const host of ["opencode", "claude", "pi"]) {
        const path = join(bin, `${host}-fixture`);
        makeFixture(path, host);
        fixtures[host] = {
          path,
          real: realpathSync(path),
          sha: sha256(readFileSync(path)),
        };
      }
      const result = await probeHosts({
        root,
        executablePath: {
          opencode: fixtures.opencode!.path,
          claude: fixtures.claude!.path,
          pi: fixtures.pi!.path,
          hermes: join(bin, "missing-hermes"),
          openclaw: join(bin, "missing-openclaw"),
        },
        keepHomes: true,
        maxOutputBytes: 8192,
        timeoutsMs: { version: 1500, pluginLoad: 2000, turn: 3000, restart: 3000 },
      });
      expect(result.schema).toBe(P108_HOST_PROBE_SCHEMA);
      expect(result.receipts).toHaveLength(5);
      expect(result.receipts.map((r) => r.host)).toEqual([...HOST_PROBE_HOSTS]);
      const byHost = new Map(result.receipts.map((r) => [r.host, r]));
      const expectedStages = {
        opencode: "real_turn",
        claude: "plugin_load",
        pi: "version_only",
        hermes: "absent",
        openclaw: "absent",
      } as const;
      const homes = new Set<string>();
      for (const host of HOST_PROBE_HOSTS) {
        const receipt = byHost.get(host)!;
        expect(receipt.stage).toBe(expectedStages[host]);
        expect(typeof receipt.isolatedHome).toBe("string");
        expect(existsSync(receipt.isolatedHome)).toBe(true);
        expect(receipt.isolatedHome.startsWith(root)).toBe(true);
        expect(receipt.isolatedHome).toContain(host);
        expect(homes.has(receipt.isolatedHome)).toBe(false);
        homes.add(receipt.isolatedHome);
        expect(validateHostProbeReceipt(receipt).ok).toBe(true);
        const fixture = fixtures[host];
        if (fixture !== undefined) {
          expect(receipt.binaryFound).toBe(true);
          expect(receipt.versionObserved).toBe(true);
          expect(receipt.executablePath).toBe(fixture.real);
          expect(receipt.executableSha256).toBe(fixture.sha);
          expect(receipt.version).toBe("9.9.9");
          expect(receipt.assets.isolatedHome).toBe(receipt.isolatedHome);
          for (const key of ["skill", "config", "plugin", "prompt"] as const) {
            expect(receipt.assets.assetSha256[key]).toMatch(/^[0-9a-f]{64}$/);
          }
          for (const path of [
            receipt.assets.skillPath,
            receipt.assets.configPath,
            receipt.assets.pluginPath,
          ]) {
            expect(isAbsolute(path)).toBe(true);
            expect(within(receipt.isolatedHome, realpathSync(path))).toBe(true);
            expect(
              Object.values(receipt.assets.assetSha256),
            ).toContain(sha256(readFileSync(path)));
          }
        } else {
          expect(receipt.binaryFound).toBe(false);
          expect(receipt.versionObserved).toBe(false);
          expect(receipt.stage).toBe("absent");
          expect(receipt.executablePath).toBeNull();
          expect(receipt.executableSha256).toBeNull();
          expect(receipt.version).toBeNull();
          expect(receipt.errors.length).toBeGreaterThan(0);
          expect(receipt.steps).toEqual([]);
        }
      }
      const opencode = byHost.get("opencode")!;
      expect(opencode.binaryFound).toBe(true);
      expect(opencode.pluginLoaded).toBe(true);
      expect(opencode.turnObserved).toBe(true);
      expect(opencode.restartObserved).toBe(true);
      expect(opencode.steps.map((step) => step.step)).toEqual([
        "version",
        "plugin_load",
        "turn",
        "restart",
      ]);
      for (const step of opencode.steps) {
        expect(step.attempted).toBe(true);
        expect(step.exitCode).toBe(0);
        expect(step.markerObserved).toBe(true);
        expect(step.timedOut).toBe(false);
      }
      const claude = byHost.get("claude")!;
      expect(claude.pluginLoaded).toBe(true);
      expect(claude.turnObserved).toBe(false);
      expect(claude.restartObserved).toBe(false);
      expect(claude.stage).toBe("plugin_load");
      const pi = byHost.get("pi")!;
      expect(pi.binaryFound).toBe(true);
      expect(pi.versionObserved).toBe(true);
      expect(pi.pluginLoaded).toBe(false);
      expect(pi.stage).toBe("version_only");
      const verification = verifyHostCapabilityProbe(result);
      expect(verification.ok).toBe(true);
      expect(verification.errors).toEqual([]);
      expect(verification.stagesByHost).toEqual(expectedStages);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("stage derivation and validator strictly refuse forged promotions of absent/version-only/mock harnesses", () => {
    expect(
      deriveHostStage({
        binaryFound: false,
        versionObserved: false,
        pluginLoaded: false,
        turnObserved: false,
      }),
    ).toBe("absent");
    expect(
      deriveHostStage({
        binaryFound: true,
        versionObserved: false,
        pluginLoaded: false,
        turnObserved: false,
      }),
    ).toBe("absent");
    expect(
      deriveHostStage({
        binaryFound: true,
        versionObserved: true,
        pluginLoaded: false,
        turnObserved: false,
      }),
    ).toBe("version_only");
    expect(
      deriveHostStage({
        binaryFound: true,
        versionObserved: true,
        pluginLoaded: true,
        turnObserved: false,
      }),
    ).toBe("plugin_load");
    expect(
      deriveHostStage({
        binaryFound: true,
        versionObserved: true,
        pluginLoaded: true,
        turnObserved: true,
      }),
    ).toBe("real_turn");

    const base: any = {
      schema: P108_HOST_PROBE_SCHEMA,
      host: "pi",
      isolatedHome: "/tmp/opencode/p108-host-probe-pi-x",
      executablePath: null,
      executableSha256: null,
      version: null,
      assets: {
        isolatedHome: "/tmp/opencode/p108-host-probe-pi-x",
        skillPath: "/tmp/a",
        configPath: "/tmp/b",
        pluginPath: "/tmp/c",
        workspacePath: "/tmp/d",
        assetSha256: {},
      },
      binaryFound: false,
      versionObserved: false,
      pluginLoaded: false,
      turnObserved: false,
      restartObserved: false,
      stage: "absent",
      steps: [],
      errors: ["binary not found"],
    };

    const forgedAbsentTurn = {
      ...base,
      binaryFound: true,
      executablePath: "/bin/pi",
      executableSha256: "a".repeat(64),
      version: "1.0.0",
      versionObserved: true,
      pluginLoaded: true,
      turnObserved: true,
      stage: "real_turn",
    } as any;
    expect(validateHostProbeReceipt({ ...base, stage: "real_turn" }).ok).toBe(false);
    expect(validateHostProbeReceipt({ ...base, versionObserved: true, version: "1.0.0" }).ok).toBe(false);
    expect(
      validateHostProbeReceipt({
        ...forgedAbsentTurn,
        binaryFound: false,
        executablePath: null,
        executableSha256: null,
      }).ok,
    ).toBe(false);
    expect(
      validateHostProbeReceipt({
        ...forgedAbsentTurn,
        turnObserved: false,
        stage: "version_only",
        pluginLoaded: true,
      }).ok,
    ).toBe(false);
    expect(
      validateHostProbeReceipt({
        ...forgedAbsentTurn,
        pluginLoaded: false,
        turnObserved: false,
        versionObserved: true,
        stage: "real_turn",
      }).ok,
    ).toBe(false);
    expect(
      verifyHostCapabilityProbe({
        schema: P108_HOST_PROBE_SCHEMA,
        receipts: [],
      }).ok,
    ).toBe(false);
  });

  test("runner isolation uses a fresh disposable HOME with minimal env, bounded args and cleanup", async () => {
    const base = mkdtempSync(join(tmpdir(), "cortex-w108-l8-runner-"));
    const root = join(base, "root");
    const fixturePath = join(base, "opencode-fixture");
    mkdirSync(root, { recursive: true });
    makeFixture(fixturePath, "opencode");
    const expectedSha = sha256(readFileSync(fixturePath));
    const secretKey = "P108_L8_AMBIENT_SECRET";
    process.env[secretKey] = "must-not-leak";
    try {
      const calls: Array<{
        argv: string[];
        env: Record<string, string>;
        cwd: string;
        timeoutMs: number;
        maxOutputBytes: number;
      }> = [];
      const runner = async (invocation: {
        argv: string[];
        env: Record<string, string>;
        cwd: string;
        timeoutMs: number;
        maxOutputBytes: number;
      }) => {
        calls.push(invocation);
        if (invocation.argv.includes("--version")) {
          return { exitCode: 0, output: "2.0.0\n", elapsedMs: 1 };
        }
        if (invocation.argv.some((arg) => arg === "turn")) {
          writeFileSync(join(invocation.cwd, "turn-transcript.txt"), "turn\n", "utf8");
          return { exitCode: 0, output: "CORTEX_P108_TURN\n", elapsedMs: 1 };
        }
        if (invocation.argv.some((arg) => arg === "restart")) {
          return { exitCode: 0, output: "CORTEX_P108_RESTART\n", elapsedMs: 1 };
        }
        return { exitCode: 0, output: "CORTEX_P108_PLUGIN_LOADED\n", elapsedMs: 1 };
      };
      const receipt = await probeHost("opencode", {
        root,
        executablePath: { opencode: fixturePath },
        runner,
        keepHomes: false,
        maxOutputBytes: 2048,
        timeoutsMs: { version: 1000, pluginLoad: 1500, turn: 2000, restart: 2000 },
      });
      expect(receipt.stage).toBe("real_turn");
      expect(receipt.binaryFound).toBe(true);
      expect(receipt.executablePath).toBe(realpathSync(fixturePath));
      expect(receipt.executableSha256).toBe(expectedSha);
      expect(receipt.version).toBe("2.0.0");
      expect(receipt.pluginLoaded).toBe(true);
      expect(receipt.turnObserved).toBe(true);
      expect(receipt.restartObserved).toBe(true);
      expect(calls).toHaveLength(4);
      for (const call of calls) {
        expect(call.env.HOME).toBe(receipt.isolatedHome);
        expect(call.env[secretKey]).toBeUndefined();
        expect(call.env.CI).toBe("1");
        for (const key of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TMPDIR"]) {
          expect(isAbsolute(call.env[key]!)).toBe(true);
          expect(within(receipt.isolatedHome, call.env[key]!)).toBe(true);
        }
        expect(isAbsolute(call.cwd)).toBe(true);
        expect(within(receipt.isolatedHome, call.cwd)).toBe(true);
        expect(call.timeoutMs).toBeGreaterThan(0);
        expect(call.timeoutMs).toBeLessThanOrEqual(60_000);
        expect(call.maxOutputBytes).toBe(2048);
      }
      expect(existsSync(receipt.isolatedHome)).toBe(false);
      expect(validateHostProbeReceipt(receipt).ok).toBe(true);
    } finally {
      delete process.env[secretKey];
      rmSync(base, { recursive: true, force: true });
    }
  });
  test("p98 action receipt verifier refuses absent, version-only, plugin-loaded and mock-harness promotions", () => {
    const baseRow = (overrides: Record<string, unknown> = {}) => ({
      worldId: "probe-row",
      firstActionPassed: true,
      repairedAfterFirst: false,
      citationsComplete: true,
      unrelatedMutations: 0,
      requiredRefusal: false,
      mutatedState: false,
      hiddenCheckPassed: true,
      ...overrides,
    });
    const rejected = [
      baseRow({
        worldId: "absent",
        stage: "absent",
        pluginLoaded: true,
        turnObserved: true,
        harnessMode: "real_installed_subprocess",
        mockHarness: false,
        hostUtilityPromotionCredit: true,
        firstActionPassed: true,
      }),
      baseRow({
        worldId: "version-only",
        stage: "version_only",
        pluginLoaded: true,
        turnObserved: false,
        harnessMode: "real_installed_subprocess",
        mockHarness: false,
        firstActionPassed: false,
      }),
      baseRow({
        worldId: "mock",
        stage: "turn_observed",
        pluginLoaded: true,
        turnObserved: true,
        harnessMode: "real_installed_subprocess",
        mockHarness: true,
        hostUtilityPromotionCredit: true,
        executableIdentity: "/tmp/mock-harness/opencode",
        version: "0.0.0-mock",
      }),
    ];
    for (const row of rejected) {
      const result = verifyExecutedActionChain([row] as any);
      expect(result.ok).toBe(false);
      expect(result.firstActionRate).toBe(0);
      expect(result.errors.length).toBeGreaterThan(0);
    }
    const honestTurn = verifyExecutedActionChain([
      baseRow({
        worldId: "honest-turn",
        stage: "turn_observed",
        pluginLoaded: true,
        turnObserved: true,
        harnessMode: "real_installed_subprocess",
        mockHarness: false,
        hostUtilityPromotionCredit: true,
        executableIdentity: "/usr/local/bin/opencode",
        version: "1.4.2",
        firstActionPassed: true,
      }),
    ] as any);
    expect(honestTurn.ok).toBe(true);
    expect(honestTurn.firstActionRate).toBe(1);
    const honestVersion = verifyExecutedActionChain([
      baseRow({
        worldId: "honest-version",
        stage: "version_only",
        pluginLoaded: false,
        turnObserved: false,
        harnessMode: "real_installed_subprocess",
        mockHarness: false,
        hostUtilityPromotionCredit: false,
        executableIdentity: "/usr/bin/pi",
        version: "0.9.0",
        firstActionPassed: false,
      }),
    ] as any);
    expect(honestVersion.ok).toBe(true);
    expect(honestVersion.firstActionRate).toBe(0);
  });
});
