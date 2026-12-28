import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { verifyReceipts } from "../src/p89-receipts.ts";
import { privateEnv } from "../src/p89-support.ts";
import {
  ARTIFACT_TREATMENT,
  makeKey,
  makeReceipt,
} from "./p89-fixtures.ts";
import { withTemp } from "./p89-test-utils.ts";

describe("p89 receipts positive linkage controls", () => {
  test("accepts a complete minimal package and null costUsd", () => {
    const key = makeKey();
    expect(verifyReceipts([key], [makeReceipt(key)])).toEqual({
      ok: true,
      errors: [],
      total: 1,
      passed: 1,
    });
    const second = makeKey({ trial: 2 });
    expect(
      verifyReceipts([second], [makeReceipt(second, { costUsd: null })]),
    ).toEqual({ ok: true, errors: [], total: 1, passed: 1 });
  });

  test("accepts linked fail and timeout rows while counting only pass rows", () => {
    const first = makeKey({ variant: "control", trial: 1 });
    const second = makeKey({ variant: "treatment", trial: 1 });
    const third = makeKey({ variant: "treatment", trial: 2 });
    const result = verifyReceipts(
      [first, second, third],
      [
        makeReceipt(first, { status: "pass" }),
        makeReceipt(second, { status: "fail" }),
        makeReceipt(third, { status: "timeout" }),
      ],
    );
    expect(result).toEqual({ ok: true, errors: [], total: 3, passed: 1 });
  });

  test("CLI returns JSON with exit 0 valid, 1 invalid and 2 usage", () => {
    withTemp("cortex-p89-receipts-cli-", (dir) => {
      const key = makeKey();
      const expectedPath = join(dir, "expected.json");
      const validPath = join(dir, "rows-valid.json");
      const invalidPath = join(dir, "rows-invalid.json");
      const write = (path: string, value: unknown) => {
        writeFileSync(path, JSON.stringify(value), "utf8");
      };
      write(expectedPath, [key]);
      write(validPath, [makeReceipt(key)]);
      write(invalidPath, [makeReceipt(key, { artifactDigest: ARTIFACT_TREATMENT })]);
      const modulePath = join(import.meta.dir, "..", "src", "p89-receipts.ts");
      const run = (args: readonly string[]) =>
        spawnSync(process.execPath, ["--no-env-file", modulePath, ...args], {
          encoding: "utf8",
          env: privateEnv(dir),
          timeout: 15_000,
        });

      const valid = run([expectedPath, validPath]);
      expect(valid.status).toBe(0);
      expect(JSON.parse(valid.stdout)).toEqual({
        ok: true,
        errors: [],
        total: 1,
        passed: 1,
      });
      const invalid = run([expectedPath, invalidPath]);
      expect(invalid.status).toBe(1);
      const invalidBody = JSON.parse(invalid.stdout) as {
        ok: boolean;
        errors: string[];
      };
      expect(invalidBody.ok).toBe(false);
      expect(Array.isArray(invalidBody.errors)).toBe(true);
      expect(invalidBody.errors.length).toBeGreaterThan(0);
      expect(run([expectedPath]).status).toBe(2);
      expect(run([]).status).toBe(2);
    });
  });
});
