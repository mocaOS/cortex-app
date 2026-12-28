import { describe, expect, test } from "bun:test";
import { verifyDistributionEvidence } from "../src/p98-distribution-audit.ts";

// Wave 98 Distribution positive control: 8 MCP tools, 0 CLI imports, 0 new env
// vars, license audit ok; only real installed hosts qualify; mock never counts.
type Input = Parameters<typeof verifyDistributionEvidence>[0];
const realHosts: Input["hosts"] = [
  { host: "pi", mode: "real_installed_subprocess", passed: true },
  { host: "hermes", mode: "real_installed_subprocess", passed: true },
  { host: "opencode", mode: "unmeasured", passed: false },
];
function cleanInput(overrides: Partial<Input> = {}): Input {
  return {
    mcpToolCount: 8, mcpCliImports: 0, newEnvVars: 0, licenseAuditOk: true,
    hosts: realHosts, ...overrides,
  };
}
describe("P98 distribution evidence audit — positive controls", () => {
  test("clean offline setup qualifies real hosts and separates unmeasured", () => {
    const result = verifyDistributionEvidence(cleanInput());
    expect(result.ok).toBe(true);
    expect(result.qualifiedHosts).toEqual(["pi", "hermes"]);
    expect(result.unmeasuredHosts).toEqual(["opencode"]);
    expect(result.errors).toEqual([]);
  });
  test("mock host passed=true is rejected and never counted as coverage", () => {
    const result = verifyDistributionEvidence(cleanInput({
      hosts: [...realHosts, { host: "claude-code", mode: "mock", passed: true }],
    }));
    expect(result.ok).toBe(false);
    expect(result.qualifiedHosts).toEqual(["pi", "hermes"]);
    expect(result.unmeasuredHosts).toEqual(["opencode"]);
    expect(result.errors.length).toBeGreaterThan(0);
  });
  test("failed real host is rejected and not qualified", () => {
    const result = verifyDistributionEvidence(cleanInput({
      hosts: [
        { host: "pi", mode: "real_installed_subprocess", passed: true },
        { host: "hermes", mode: "real_installed_subprocess", passed: false },
      ],
    }));
    expect(result.ok).toBe(false);
    expect(result.qualifiedHosts).toEqual(["pi"]);
    expect(result.unmeasuredHosts).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  });
  test("offline distribution limits reject every deviation", () => {
    for (const deviation of [
      { mcpToolCount: 7 }, { mcpToolCount: 9 }, { mcpCliImports: 1 },
      { newEnvVars: 1 }, { licenseAuditOk: false },
    ] as Partial<Input>[]) {
      const result = verifyDistributionEvidence(cleanInput(deviation));
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
  test("result is deterministic and returns fresh arrays", () => {
    const first = verifyDistributionEvidence(cleanInput());
    const second = verifyDistributionEvidence(cleanInput());
    expect(first).toEqual(second);
    expect(first.qualifiedHosts).not.toBe(second.qualifiedHosts);
    expect(first.unmeasuredHosts).not.toBe(second.unmeasuredHosts);
    expect(first.errors).not.toBe(second.errors);
  });
});
