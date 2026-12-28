import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

import { probeWorld, worldSeparated } from "../src/p89-world.ts";
import type { WorldObservation } from "../src/p89-world.ts";

let probe: WorldObservation | undefined;
beforeAll(async () => {
  probe = await probeWorld();
});

function observed(): WorldObservation {
  if (probe === undefined) throw new Error("probeWorld did not resolve");
  return probe;
}

describe("p89 world positive probe", () => {
  test("two distinct Bun subprocesses write then recall across exits", () => {
    const result = observed();
    expect(Number.isInteger(result.firstPid)).toBe(true);
    expect(Number.isInteger(result.secondPid)).toBe(true);
    expect(result.firstPid).toBeGreaterThan(0);
    expect(result.secondPid).toBeGreaterThan(0);
    expect(result.firstPid).not.toBe(result.secondPid);
    expect(result.firstPid).not.toBe(process.pid);
    expect(result.secondPid).not.toBe(process.pid);
    expect(result.firstPid).not.toBe(process.ppid);
    expect(result.secondPid).not.toBe(process.ppid);
    expect(result.firstPrincipal.trim().length).toBeGreaterThan(0);
    expect(result.secondPrincipal.trim().length).toBeGreaterThan(0);
    expect(result.firstPrincipal).not.toBe(result.secondPrincipal);
    expect(isAbsolute(result.firstCwd)).toBe(true);
    expect(isAbsolute(result.secondCwd)).toBe(true);
    expect(result.firstCwd).not.toBe(result.secondCwd);
    expect(result.firstCwd).not.toBe(process.cwd());
    expect(result.secondCwd).not.toBe(process.cwd());
    expect(result.sourceId.trim().length).toBeGreaterThan(0);
    expect(result.recalledIds).toContain(result.sourceId);
    expect(worldSeparated(result)).toBe(true);
    expect(
      worldSeparated({ ...result, recalledIds: [...result.recalledIds, "unrelated-extra-id"] }),
    ).toBe(true);
  });

  test("disposable working directories are removed after the probe", () => {
    const result = observed();
    expect(existsSync(result.firstCwd)).toBe(false);
    expect(existsSync(result.secondCwd)).toBe(false);
  });
});
