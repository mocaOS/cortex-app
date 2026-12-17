import { describe, expect, test } from "bun:test";

import {
  ABLATION_LEVERS,
  WAVE28_LEVERS,
  WAVE28_LEVER_FLAG_MAP,
  WAVE43_LEVERS,
  WAVE43_LEVER_FLAG_MAP,
  parseAblateArg,
  type Wave28LeverId,
  type Wave43LeverId,
} from "../src/ablation.ts";

/* ------------------------------------------------ Wave 43 lever metadata */

describe("WAVE43_LEVERS", () => {
  test("orders W43A..W43E with a total one-flag code map", () => {
    const expectedIds: Wave43LeverId[] = ["W43A", "W43B", "W43C", "W43D", "W43E"];
    expect(WAVE43_LEVERS.map((lever) => lever.id)).toEqual(expectedIds);
    expect(WAVE43_LEVERS.every((lever) => lever.name.trim().length > 0)).toBe(true);
    expect(Object.keys(WAVE43_LEVER_FLAG_MAP).sort()).toEqual([...expectedIds].sort());

    for (const lever of WAVE43_LEVERS) {
      const flags = WAVE43_LEVER_FLAG_MAP[lever.id];
      expect(flags).toEqual([lever.flag]);
      expect(typeof lever.flag).toBe("string");
    }

    const mapped = WAVE43_LEVERS.flatMap((lever) => [...WAVE43_LEVER_FLAG_MAP[lever.id]]);
    expect(new Set(mapped).size).toBe(mapped.length);
    expect([...mapped].sort()).toEqual([
      "abstentionGate",
      "coverageSelector",
      "ftsStrictSkip",
      "graphFastPass",
      "multiHopChains",
    ]);
    // None of the new levers leaks into the frozen Wave 27/28 grids.
    for (const flag of mapped) {
      expect(ABLATION_LEVERS).not.toContain(flag);
      expect(WAVE28_LEVERS.map((lever) => lever.flag)).not.toContain(flag);
    }
  });
});

/* -------------------------------------------------------- frozen matrix */

describe("frozen Wave 27 / Wave 28 ablation grids", () => {
  test("keeps ABLATION_LEVERS byte-identical", () => {
    expect(ABLATION_LEVERS).toEqual([
      "propositionLift",
      "tripleIndex",
      "synonymEdges",
      "recognitionFilter",
      "contextualRetrieval",
      "queryPrefix",
      "convexFusion",
      "communityIndex",
      "contestedSurface",
      "fairPacking",
      "cpuMultiWindow",
    ]);
    expect(JSON.stringify(ABLATION_LEVERS)).toBe(
      '["propositionLift","tripleIndex","synonymEdges","recognitionFilter","contextualRetrieval","queryPrefix","convexFusion","communityIndex","contestedSurface","fairPacking","cpuMultiWindow"]',
    );
  });

  test("keeps WAVE28_LEVERS and its code map byte-identical", () => {
    const expectedIds: Wave28LeverId[] = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"];
    expect(WAVE28_LEVERS.map((lever) => lever.id)).toEqual(expectedIds);
    expect(JSON.stringify(WAVE28_LEVERS)).toBe(
      '[{"id":"L1","flag":"subjectMentions","name":"ontology subject mentions","phase":1},' +
        '{"id":"L2","flag":"residualGating","name":"residual mention gating","phase":1},' +
        '{"id":"L3","flag":"hopChains","name":"passage hop chains","phase":1},' +
        '{"id":"L4","flag":"writeInvariant","name":"write-path invariant","phase":1},' +
        '{"id":"L5","flag":"confidenceRouter","name":"confidence router","phase":2},' +
        '{"id":"L6","flag":"semanticGain","name":"semantic gain graph","phase":2},' +
        '{"id":"L7","flag":"corefSchema","name":"coreference-first schema","phase":2},' +
        '{"id":"L8","flag":"conformalSizing","name":"conformal evidence sizing","phase":2}]',
    );
    expect(WAVE28_LEVER_FLAG_MAP).toEqual({
      L1: "subjectMentions",
      L2: "residualGating",
      L3: "hopChains",
      L4: "writeInvariant",
      L5: "confidenceRouter",
      L6: "semanticGain",
      L7: "corefSchema",
      L8: "conformalSizing",
    });
  });
});

/* ------------------------------------------------------ parseAblateArg */

describe("parseAblateArg Wave 42/43 levers", () => {
  const newFlags = [
    ["abstentionGate", { abstentionGate: false }],
    ["multiHopChains", { multiHopChains: false }],
    ["coverageSelector", { coverageSelector: false }],
    ["graphFastPass", { graphFastPass: false }],
    ["ftsStrictSkip", { ftsStrictSkip: false }],
  ] as const;

  test("accepts every new lever in camelCase and kebab-case", () => {
    for (const [flag] of newFlags) {
      expect(parseAblateArg(flag)).toEqual({ [flag]: false });
      const kebab = flag.replace(/([A-Z])/g, "-$1").toLowerCase();
      expect(parseAblateArg(kebab)).toEqual({ [flag]: false });
      // Mixed case and underscores fold to the same flag.
      expect(parseAblateArg(flag.toUpperCase())).toEqual({ [flag]: false });
      expect(parseAblateArg(kebab.replace(/-/g, "_"))).toEqual({ [flag]: false });
    }
  });

  test("accepts W43A..W43E shorthands case-insensitively", () => {
    for (const lever of WAVE43_LEVERS) {
      expect(parseAblateArg(lever.id)).toEqual({ [lever.flag]: false });
      expect(parseAblateArg(lever.id.toLowerCase())).toEqual({ [lever.flag]: false });
    }
    // A code and its kebab alias name the same flag exactly once.
    expect(parseAblateArg("W43B,multi-hop-chains")).toEqual({ multiHopChains: false });
    expect(Object.keys(parseAblateArg("W43B,multi-hop-chains"))).toEqual(["multiHopChains"]);
  });

  test("combines cleanly with Wave 28 and other waves without duplicate keys", () => {
    expect(parseAblateArg("L1,multiHopChains")).toEqual({
      subjectMentions: false,
      multiHopChains: false,
    });
    expect(parseAblateArg("multiHopChains,L1")).toEqual({
      multiHopChains: false,
      subjectMentions: false,
    });
    expect(parseAblateArg("L1, abstention-gate, fts-strict-skip")).toEqual({
      subjectMentions: false,
      abstentionGate: false,
      ftsStrictSkip: false,
    });
    expect(parseAblateArg("36D1,W43C,L2,graph-fast-pass")).toEqual({
      residualHop: false,
      coverageSelector: false,
      residualGating: false,
      graphFastPass: false,
    });
  });

  test("rejects unknown tokens loudly", () => {
    expect(() => parseAblateArg("W43F")).toThrow(/unknown lever "W43F"/);
    expect(() => parseAblateArg("L1,bogusWave43Lever")).toThrow(
      /unknown lever "bogusWave43Lever"/,
    );
    expect(() => parseAblateArg("multi-hop-chain")).toThrow(/unknown lever/);
    expect(() => parseAblateArg("multiHopChains,abstentionGateX")).toThrow(
      /unknown lever "abstentionGateX"/,
    );
    // The error names the accepted shorthands and flags, so a typo is fixable.
    expect(() => parseAblateArg("W43F")).toThrow(/W43A-W43E/);
    expect(() => parseAblateArg("W43F")).toThrow(/multiHopChains/);
  });
});
