/**
 * q51-codes — W51 §3 core regression suite for punctuation-sensitive codes,
 * exact version collisions, near names and historical versions.
 *
 * The suite pins four contract points on the real recall path:
 *  - an exact punctuation-bearing code rank its own passage first, even when
 *    separator and numeric-prefix variants (`POL-04-2-1`, `POL-04.2.10`) share
 *    its tokens;
 *  - a code/version/name absent from a corpus of near names abstains honestly
 *    with no answer-bearing items instead of returning the nearest sibling;
 *  - version tokens (`2.1.5` vs `2.1.50`, `version 1` vs `version 2`) collide
 *    only on exact equality, and an explicit historical version resolves to
 *    that version while `asOfValid` still selects the point-in-time passage;
 *  - the pure abstention-gate seam recognises multi-dot codes and numeric
 *    version identifiers, with positive exact-match controls beside each
 *    discriminating near-miss control.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { CortexEngine, evaluateAbstentionGate, generateKeypair } from "../src/index.ts";

const NOW = Date.UTC(2026, 0, 15);
const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup() {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const human = generateKeypair("human:q51-codes", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: "scope:q51-codes", name: "q51 codes", kind: "team" },
    human,
  ).id;
  const record = async (
    key: string,
    content: string,
    options: { validAt?: number; recordedAt?: number } = {},
  ): Promise<string> => {
    const sourceUri = `doc://q51-codes/${key}`;
    await engine.recordEvidence(
      { scopeId, content, sourceUri, ...options },
      human,
    );
    return sourceUri;
  };
  return { engine, scopeId, record };
}

function gateVerdict(query: string, content: string) {
  return evaluateAbstentionGate({
    query,
    candidates: [
      {
        id: "candidate-1",
        content,
        score: 0.6,
        denseScore: 0.6,
        rerankScore: 0.4,
        ftsHit: true,
      },
    ],
    calibratedEmbedder: true,
    minCosine: 0.5,
    neuralReranked: true,
    ftsTotalCandidates: 1,
  });
}

describe("q51-codes — punctuation-sensitive codes and version collisions", () => {
  test("exact punctuation-sensitive code ranks its own passage first", async () => {
    const { engine, scopeId, record } = setup();
    const exact = await record(
      "POL-04.2.1",
      "Policy POL-04.2.1: workshop reservation is two hours for project alpha.",
    );
    const prefix = await record(
      "POL-04.2.10",
      "Policy POL-04.2.10: workshop reservation is four hours for project beta.",
    );
    const sibling = await record(
      "POL-04.2.2",
      "Policy POL-04.2.2: workshop reservation is six hours for project gamma.",
    );
    const dashed = await record(
      "POL-04-2-1",
      "Policy POL-04-2-1: workshop reservation is ten hours for project epsilon.",
    );
    const spaced = await record(
      "POL 04 2 1",
      "Policy POL 04 2 1: workshop reservation is eight hours for project delta.",
    );

    const cases: Array<[string, string]> = [
      ["What is the workshop reservation for POL-04.2.1?", exact],
      ["What is the workshop reservation for POL-04.2.10?", prefix],
      ["What is the workshop reservation for POL-04.2.2?", sibling],
      ["What is the workshop reservation for POL-04-2-1?", dashed],
      ["What is the workshop reservation for POL 04 2 1?", spaced],
    ];

    for (const [query, expected] of cases) {
      const response = await engine.recall({ scopeId, query, k: 5 });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.sourceUri).toBe(expected);
    }
  });

  test("absent exact code with only near punctuation and numeric variants abstains", async () => {
    const { engine, scopeId, record } = setup();
    await record(
      "near-prefix",
      "Policy POL-04.2.10: workshop reservation is four hours for project beta.",
    );
    await record(
      "near-sibling",
      "Policy POL-04.2.2: workshop reservation is six hours for project gamma.",
    );
    await record(
      "near-dash",
      "Policy POL-04-2-1: workshop reservation is ten hours for project epsilon.",
    );
    await record(
      "near-space",
      "Policy POL 04 2 1: workshop reservation is eight hours for project delta.",
    );

    for (const query of [
      "What is the workshop reservation for POL-04.2.1?",
      "What is the workshop reservation for POL-04.2.3?",
      "What is the workshop reservation for POL-04-2-10?",
    ]) {
      const response = await engine.recall({ scopeId, query, k: 5 });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
    }
  });

  test("near entity names prefer the exact suffix and abstain on a missing suffix", async () => {
    const { engine, scopeId, record } = setup();
    const exactNine = await record(
      "Meridian-9",
      "The Meridian-9 gateway retains audit logs for 30 days.",
    );
    const exactNinety = await record(
      "Meridian-90",
      "The Meridian-90 gateway retains audit logs for 60 days.",
    );
    const exactSeven = await record(
      "Meridian-7",
      "The Meridian-7 gateway retains audit logs for 90 days.",
    );

    for (const [query, expected] of [
      ["How long does the Meridian-9 gateway retain audit logs?", exactNine],
      ["How long does the Meridian-90 gateway retain audit logs?", exactNinety],
      ["How long does the Meridian-7 gateway retain audit logs?", exactSeven],
    ] as Array<[string, string]>) {
      const response = await engine.recall({ scopeId, query, k: 5 });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.sourceUri).toBe(expected);
    }

    const missing = await engine.recall({
      scopeId,
      query: "How long does the Meridian-99 gateway retain audit logs?",
      k: 5,
    });
    expect(missing.status).toBe("nothing_known");
    expect(missing.items).toEqual([]);
  });

  test("dotted version collisions keep 2.1.5 and 2.1.50 distinct", async () => {
    const { engine, scopeId, record } = setup();
    const exact = await record(
      "release-2.1.5",
      "Release notes 2.1.5: the workshop reservation default is two hours for project alpha.",
    );
    const collision = await record(
      "release-2.1.50",
      "Release notes 2.1.50: the workshop reservation default is four hours for project beta.",
    );

    for (const [query, expected] of [
      ["What changed in release 2.1.5?", exact],
      ["What changed in release 2.1.50?", collision],
    ] as Array<[string, string]>) {
      const response = await engine.recall({ scopeId, query, k: 5 });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.sourceUri).toBe(expected);
    }

    const missing = await engine.recall({
      scopeId,
      query: "What changed in release 2.1.53?",
      k: 5,
    });
    expect(missing.status).toBe("nothing_known");
    expect(missing.items).toEqual([]);
  });

  test("historical versions resolve by explicit version and point-in-time clock", async () => {
    const { engine, scopeId, record } = setup();
    const v1 = await record(
      "policy-v1",
      "Policy POL-04.2.1 version 1: workshop reservation is two hours for project alpha.",
      { validAt: Date.UTC(2025, 0, 1), recordedAt: Date.UTC(2025, 0, 1) },
    );
    const v2 = await record(
      "policy-v2",
      "Policy POL-04.2.1 version 2: workshop reservation is four hours for project beta.",
      { validAt: Date.UTC(2026, 0, 1), recordedAt: Date.UTC(2026, 0, 1) },
    );

    const versionOne = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 version 1 say?",
      k: 5,
    });
    const versionTwo = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 version 2 say?",
      k: 5,
    });
    const live = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 say?",
      k: 5,
    });
    const historical = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 say?",
      k: 5,
      asOfValid: Date.UTC(2025, 5, 1),
    });
    const missingVersion = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 version 3 say?",
      k: 5,
    });

    // Positive controls: the current, explicitly-labelled v2 and the
    // point-in-time 2025 clock all resolve as before.
    expect(versionTwo.status).toBe("ok");
    expect(versionTwo.items[0]?.sourceUri).toBe(v2);
    expect(live.status).toBe("ok");
    expect(live.items[0]?.sourceUri).toBe(v2);
    expect(historical.status).toBe("ok");
    expect(historical.items.map((item) => item.sourceUri)).toEqual([v1]);

    // Discriminating cases: the older explicit version and a missing version.
    expect(versionOne.status).toBe("ok");
    expect(versionOne.items[0]?.sourceUri).toBe(v1);
    expect(missingVersion.status).toBe("nothing_known");
    expect(missingVersion.items).toEqual([]);
  });

  test("abstention gate recognises dotted codes and numeric version collisions", () => {
    // Positive exact-match controls: punctuation-bearing identifiers still
    // ground when the candidate carries the exact same surface.
    const exactCases: Array<[string, string]> = [
      [
        "What is the workshop reservation limit for POL-04.2.1?",
        "Policy POL-04.2.1: workshop reservation is two hours.",
      ],
      [
        "What changed in release v2.1.5?",
        "Release v2.1.5 notes: the workshop reservation default is two hours.",
      ],
      [
        "What changed in release 2.1.5?",
        "Release notes 2.1.5: the workshop reservation default is two hours.",
      ],
    ];
    for (const [query, content] of exactCases) {
      const verdict = gateVerdict(query, content);
      expect(verdict.abstain).toBe(false);
    }

    // Negative near-miss controls: punctuation and trailing-version siblings
    // must not be accepted as the queried code/version.
    const nearCases: Array<[string, string]> = [
      [
        "What is the workshop reservation limit for POL-04.2.1?",
        "Policy POL-04.2.10: workshop reservation is four hours.",
      ],
      [
        "What is the workshop reservation limit for POL-04.2.1?",
        "Policy POL-04-2-1: workshop reservation is ten hours.",
      ],
      [
        "What changed in release v2.1.5?",
        "Release v2.1.50 notes: the workshop reservation default is four hours.",
      ],
      [
        "What changed in release 2.1.5?",
        "Release notes 2.1.50: the workshop reservation default is four hours.",
      ],
    ];
    for (const [query, content] of nearCases) {
      const verdict = gateVerdict(query, content);
      expect(verdict.abstain).toBe(true);
      expect(verdict.reason).toBeDefined();
    }
  });
});
