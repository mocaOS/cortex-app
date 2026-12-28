import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import { leaseSafe, probeLease } from "../src/p89-lease.ts";
import type { LeaseProbeResult } from "../src/p89-lease.ts";
import { privateEnv } from "../src/p89-support.ts";
import { removeTemp, tempDir } from "./p89-test-utils.ts";

const LIVE: LeaseProbeResult = {
  initial: "claimed",
  second: "work_order.already_claimed",
  late: "done",
  status: "done",
};
const RECOVERED: LeaseProbeResult = {
  initial: "claimed",
  second: "claimed",
  late: "work_order.not_lease_owner",
  status: "claimed",
};

describe("p89 lease negative controls", () => {
  test("leaseSafe enforces live exclusivity and expired recovery/fencing", () => {
    const cases: Array<[string, LeaseProbeResult, number, boolean]> = [
      ["live safe", LIVE, 999, true],
      ["live second claim", { ...LIVE, second: "claimed" }, 999, false],
      [
        "live owner rejected",
        { ...LIVE, second: "work_order.stale_lease", late: "work_order.x", status: "claimed" },
        999,
        false,
      ],
      ["live missing claim", { ...LIVE, initial: "work_order.not_found" }, 999, false],
      ["live wrong final", { ...LIVE, status: "claimed" }, 999, false],
      ["expired safe", RECOVERED, 1_000, true],
      ["expired safe at 1001", RECOVERED, 1_001, true],
      ["expired frozen stuck", { initial: "claimed", second: "work_order.already_claimed", late: "done", status: "done" }, 1_001, false],
      ["expired no reclaim", { ...RECOVERED, second: "work_order.already_claimed" }, 1_001, false],
      ["expired late done", { ...RECOVERED, late: "done", status: "done" }, 1_001, false],
      ["expired late status", { ...RECOVERED, late: "claimed" }, 1_001, false],
      ["expired final done", { ...RECOVERED, status: "done" }, 1_001, false],
      ["invalid elapsed", LIVE, -1, false],
    ];
    for (const [name, result, elapsed, expected] of cases) {
      expect(leaseSafe(result, elapsed), name).toBe(expected);
    }
  });

  test("probeLease cleans its temporary SQLite store after returning", () => {
    const sandbox = tempDir("p89-lease-tmp-");
    const home = tempDir("p89-lease-home-");
    try {
      const modulePath = fileURLToPath(new URL("../src/p89-lease.ts", import.meta.url));
      const script = [
        "(async () => {",
        `  const mod = await import(${JSON.stringify(modulePath)});`,
        "  const out = await mod.probeLease(999);",
        '  if (!out || out.initial !== "claimed" || out.late !== "done") process.exit(2);',
        "  process.stdout.write(JSON.stringify(out));",
        "})().catch((err) => { console.error(err); process.exit(1); });",
      ].join("\n");
      const child = spawnSync(
        process.execPath,
        ["--no-env-file", "-e", script],
        {
          cwd: process.cwd(),
          env: privateEnv(home, { TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox }),
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(child.status).toBe(0);
      expect(readdirSync(sandbox)).toEqual([]);
    } finally {
      removeTemp(sandbox, home);
    }
  });
});
