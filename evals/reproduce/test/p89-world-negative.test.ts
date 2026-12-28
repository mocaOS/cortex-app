import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { worldSeparated } from "../src/p89-world.ts";
import type { WorldObservation } from "../src/p89-world.ts";

const SOURCE_ID = "evidence:p89-handoff";
const ROOT = join(tmpdir(), "p89-world-fixture");

function makeWorld(overrides: Partial<WorldObservation> = {}): WorldObservation {
  return {
    firstPid: 41001,
    secondPid: 41002,
    firstPrincipal: "principal:agent-a",
    secondPrincipal: "principal:agent-b",
    firstCwd: join(ROOT, "first"),
    secondCwd: join(ROOT, "second"),
    sourceId: SOURCE_ID,
    recalledIds: [SOURCE_ID],
    ...overrides,
  };
}

describe("p89 world separation negative controls", () => {
  test("accepts distinct processes with the recalled source and unrelated extra ids", () => {
    expect(worldSeparated(makeWorld())).toBe(true);
    expect(worldSeparated(makeWorld({ recalledIds: ["evidence:other", SOURCE_ID] }))).toBe(true);
  });

  test("rejects collapsed identities, invalid pids and malformed roles", () => {
    const rejected: Array<[string, WorldObservation]> = [
      ["same pid mimic", makeWorld({ secondPid: 41001 })],
      ["same principal", makeWorld({ secondPrincipal: "principal:agent-a" })],
      ["same cwd", makeWorld({ secondCwd: join(ROOT, "first") })],
      ["missing recall", makeWorld({ recalledIds: [] })],
      ["unrelated recall", makeWorld({ recalledIds: ["evidence:unrelated"] })],
      ["blank source", makeWorld({ sourceId: "", recalledIds: [""] })],
      ["whitespace source", makeWorld({ sourceId: "   " })],
      [
        "fully collapsed mimic",
        makeWorld({
          secondPid: 41001,
          secondPrincipal: "principal:same",
          firstPrincipal: "principal:same",
          secondCwd: join(ROOT, "same"),
          firstCwd: join(ROOT, "same"),
        }),
      ],
    ];
    for (const [name, world] of rejected) {
      expect(worldSeparated(world), name).toBe(false);
    }
  });

  test("rejects invalid pids, blank fields and non-absolute or shared cwds", () => {
    for (const badPid of [0, -7, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(worldSeparated(makeWorld({ firstPid: badPid }))).toBe(false);
      expect(worldSeparated(makeWorld({ secondPid: badPid }))).toBe(false);
    }
    for (const blank of ["", "   "]) {
      expect(worldSeparated(makeWorld({ firstPrincipal: blank }))).toBe(false);
      expect(worldSeparated(makeWorld({ secondPrincipal: blank }))).toBe(false);
    }
    for (const badCwd of ["", "relative/first", ".", ".."]) {
      expect(worldSeparated(makeWorld({ firstCwd: badCwd }))).toBe(false);
      expect(worldSeparated(makeWorld({ secondCwd: badCwd }))).toBe(false);
    }
  });
});
