// Independent negative controls for verifyDistributionEvidence in
// ../src/p98-distribution-audit.ts: clean offline setup qualifies real hosts;
// mock hosts never claim installed coverage; each contract limit rejects.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyDistributionEvidence } from "../src/p98-distribution-audit.ts";

const base = { mcpToolCount: 8, mcpCliImports: 0, newEnvVars: 0, licenseAuditOk: true } as const;
const realHost = (host: string) => ({ host, mode: "real_installed_subprocess", passed: true } as const);
const mockHost = (host: string) => ({ host, mode: "mock", passed: true } as const);
const unmeasuredHost = (host: string) => ({ host, mode: "unmeasured", passed: false } as const);

describe("p98 distribution evidence negative controls", () => {
  test("accepts a clean offline setup with a real installed host", () => {
    const scratch = mkdtempSync(join(tmpdir(), "p98-31-"));
    const result = verifyDistributionEvidence({
      ...base,
      hosts: [realHost("hermes"), unmeasuredHost("pi")],
    });
    expect(result).toMatchObject({
      ok: true,
      qualifiedHosts: ["hermes"],
      unmeasuredHosts: ["pi"],
      errors: [],
    });
    expect(readdirSync(scratch)).toEqual([]);
    rmSync(scratch, { recursive: true, force: true });
  });

  test("rejects a mock host claiming installed coverage", () => {
    const result = verifyDistributionEvidence({ ...base, hosts: [mockHost("hermes")] });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect([...result.qualifiedHosts, ...result.unmeasuredHosts]).not.toContain("hermes");
  });

  test("excludes mock hosts even beside a qualified real host", () => {
    const result = verifyDistributionEvidence({
      ...base,
      hosts: [realHost("pi"), mockHost("hermes")],
    });
    expect(result).toMatchObject({ qualifiedHosts: ["pi"], unmeasuredHosts: [] });
  });

  test.each([
    ["mcp tool count", { mcpToolCount: 7 }],
    ["MCP CLI imports", { mcpCliImports: 1 }],
    ["new environment variables", { newEnvVars: 1 }],
    ["license audit failure", { licenseAuditOk: false }],
  ] as const)("rejects %s", (_label, override) => {
    const result = verifyDistributionEvidence({
      ...base,
      ...override,
      hosts: [realHost("pi")],
    });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});
