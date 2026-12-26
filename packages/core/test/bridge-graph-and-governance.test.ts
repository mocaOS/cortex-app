/**
 * Pure bridge-graph primitives and engine meet-in-the-middle chain discovery
 * plus the governance helpers added around alias resolution, contested
 * evidence, synthesis diversity and packed sufficiency cues.
 */

import { describe, expect, test } from "bun:test";

import {
  buildBridgeGraphIndex,
  extractBridgeQueryAnchors,
  extractPassageBridgeKeys,
  guessPassageTitle,
  normalizeBridgeKey,
  selectBridgeBeamOrder,
  type BridgeExpansionRecord,
} from "../src/bridge-graph.ts";
import { selectSynthesisDiverseWindow } from "../src/comparative-fairness.ts";
import {
  findTextualContestedSiblingEvidence,
  promotePriorityEvidence,
} from "../src/contested-surface.ts";
import {
  acronymAliasMatches,
  deriveEntityAcronymPairs,
  extractDeterministicAliasPairs,
  stripPossessiveSuffix,
} from "../src/p60-alias-resolution.ts";
import { evaluatePackedSufficiency } from "../src/sufficiency.ts";
import { CortexEngine, generateKeypair } from "../src/index.ts";

interface BridgeExpansionProbe {
  expandBridgeNeighborhood(input: {
    scopeId: string;
    queryTokens: readonly string[];
    normalizedQuery: string;
    query?: string;
    seedIds: readonly string[];
    evidenceVisible: Map<string, unknown>;
    maxHops?: number;
  }): Map<string, BridgeExpansionRecord>;
}

async function bridgeExpansion(
  docs: ReadonlyArray<readonly [string, string]>,
  query: string,
): Promise<Map<string, BridgeExpansionRecord>> {
  const engine = new CortexEngine({ now: () => 1_800_000_000_000 });
  try {
    const human = generateKeypair("human:bridge-graph-test", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope(
      { id: "scope:bridge-graph-test", name: "bridge graph test", kind: "team" },
      human,
    ).id;
    for (const [id, content] of docs) {
      await engine.recordEvidence(
        {
          scopeId,
          evidenceId: id,
          content,
          sourceUri: `doc://${id}`,
          cryptoShred: false,
        },
        human,
      );
    }
    const visible = new Map<string, unknown>();
    for (const record of engine.listEvidence(scopeId)) {
      visible.set(record.id, engine.getEvidenceRow(record.id) as unknown);
    }
    const host = engine as unknown as BridgeExpansionProbe;
    return host.expandBridgeNeighborhood({
      scopeId,
      queryTokens: query
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu)
        ?.filter((token) => token.length >= 2) ?? [],
      normalizedQuery: query.toLowerCase(),
      query,
      seedIds: [],
      evidenceVisible: visible,
      maxHops: 4,
    });
  } finally {
    engine.close();
  }
}

function summarizeExpansion(
  map: Map<string, BridgeExpansionRecord>,
): Array<Record<string, unknown>> {
  return [...map.values()]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((record) => ({
      id: record.id,
      hopDepth: record.hopDepth,
      pathIds: record.pathIds,
      meetPathIds: record.meetPathIds ?? null,
      bridgeKey: record.bridgeKey,
      bridgeDf: record.bridgeDf,
      cluster: record.anchorCluster,
      directAnchor: record.directAnchor,
    }));
}

describe("bridge-graph — pure key, title, anchor and index primitives", () => {
  test("normalizeBridgeKey folds case, accents, possessives and punctuation", () => {
    expect(normalizeBridgeKey("  Acme’s Café-Row  ")).toBe("acme cafe row");
    expect(normalizeBridgeKey("ACME'S LAB")).toBe("acme lab");
    expect(normalizeBridgeKey("Ça va?")).toBe("ca va");
    expect(normalizeBridgeKey("")).toBe("");
    expect(normalizeBridgeKey(null)).toBe("");
    // Negative control: non-letter punctuation-only input collapses to empty.
    expect(normalizeBridgeKey("---")).toBe("");
  });

  test("guessPassageTitle handles multiline, one-line, initials and lowercase prose", () => {
    expect(guessPassageTitle("Title Line\nBody text here.")).toEqual({
      title: "Title Line",
      rest: "Body text here.",
    });
    expect(guessPassageTitle("Alpha Chronicle. Rest of body.")).toEqual({
      title: "Alpha Chronicle",
      rest: "Rest of body.",
    });
    const initials = guessPassageTitle("A. B. Calder wrote a note. Body follows.");
    expect(initials.title).toContain("A. B. Calder");
    expect(initials.title).not.toBe("A");
    expect(initials.rest).toBe("Body follows.");
    expect(guessPassageTitle("lowercase prose only.")).toEqual({
      title: "",
      rest: "lowercase prose only.",
    });
    expect(guessPassageTitle("")).toEqual({ title: "", rest: "" });
  });

  test("extractPassageBridgeKeys weights titles, emits signatures and is bounded", () => {
    const extracted = extractPassageBridgeKeys(
      "Kestrel Relay\nKestrel Relay handles Zephyria records.",
    );
    expect(extracted.titleKey).toBe("kestrel relay");
    expect(extracted.titleAliases.has("kestrel relay")).toBe(true);
    expect(extracted.titleAliases.has("relay")).toBe(true);
    expect(extracted.keys.get("kestrel relay")).toBe(2);
    expect(extracted.keys.get("zephyria")).toBe(1);
    expect(extracted.keys.get("kestrel relay")!).toBeGreaterThan(
      extracted.keys.get("zephyria")!,
    );
    expect([...extracted.keys.keys()].some((key) => key.startsWith("~kestrel relay"))).toBe(
      true,
    );
    expect(extracted.tokens.has("zephyria")).toBe(true);
    expect(extracted.keys.size).toBeLessThanOrEqual(140);

    // Word-order variant shares the token-set signature.
    const reversed = extractPassageBridgeKeys("Relay Kestrel\nRelay Kestrel notes.");
    expect([...reversed.keys.keys()].some((key) => key.startsWith("~kestrel relay"))).toBe(
      true,
    );

    // Negative control: empty content carries no keys or title.
    const empty = extractPassageBridgeKeys("");
    expect(empty.keys.size).toBe(0);
    expect(empty.titleKey).toBe("");
    expect(empty.tokens.size).toBe(0);
  });

  test("extractBridgeQueryAnchors strips frame words and ignores lowercase queries", () => {
    const anchors = extractBridgeQueryAnchors(
      "Where did Zephyria versus Quillmark meet?",
    );
    expect(anchors.map((anchor) => anchor.key)).toEqual(["zephyria", "quillmark"]);
    expect(anchors[0]?.weight).toBe(1);
    expect(anchors[0]?.tokens).toEqual(["zephyria"]);

    const phrase = extractBridgeQueryAnchors("During Zephyria Relay versus Quillmark");
    expect(phrase.some((anchor) => anchor.key === "zephyria relay")).toBe(true);
    expect(phrase.find((anchor) => anchor.key === "zephyria relay")?.weight).toBeGreaterThan(
      1,
    );
    expect(phrase.some((anchor) => anchor.key === "quillmark")).toBe(true);

    expect(extractBridgeQueryAnchors("ordinary lowercase query")).toEqual([]);
    expect(extractBridgeQueryAnchors("Where did the meeting happen?")).toEqual([]);
  });

  test("buildBridgeGraphIndex is deterministic independent of ingest order", () => {
    const entries = [
      { id: "b", content: "Cobalt Archive\nCobalt notes." },
      { id: "a", content: "Amber Cobalt\nAmber notes." },
    ];
    const forward = buildBridgeGraphIndex(entries);
    const reverse = buildBridgeGraphIndex([...entries].reverse());

    expect([...forward.docs.keys()]).toEqual(["a", "b"]);
    expect([...reverse.docs.keys()]).toEqual(["a", "b"]);
    expect([...forward.keyDocs.entries()]).toEqual([...reverse.keyDocs.entries()]);
    expect([...forward.stemDocs.entries()]).toEqual([...reverse.stemDocs.entries()]);
    expect(forward.keyDocs.get("cobalt")).toEqual(["a", "b"]);

    // Stored auto-entity rows merge by max weight and title metadata.
    const merged = buildBridgeGraphIndex(entries, [
      { normalized_name: "Kestrel", owner_id: "a", weight: 1.3, is_title: 1 },
      { normalized_name: "Amber", owner_id: "a", weight: 0.5, is_title: 0 },
      { normalized_name: "Ghost", owner_id: "missing", weight: 1, is_title: 1 },
    ]);
    expect(merged.docs.get("a")?.keys.get("kestrel")).toBe(1.8);
    expect(merged.docs.get("a")?.keys.get("amber")).toBe(1);
    expect(merged.docs.get("a")?.titleAliases.has("kestrel")).toBe(true);
    expect(merged.docs.has("missing")).toBe(false);
  });

  test("selectBridgeBeamOrder is deterministic, stable on ties and validates bounds", () => {
    const docs = [
      { id: "b", text: "Solar panel installation", baseScore: 0.5 },
      { id: "a", text: "Solar panel installation", baseScore: 0.5 },
      { id: "c", text: "Solar panel installation", baseScore: 0.5 },
    ];
    const graph = buildBridgeGraphIndex(
      docs.map((doc) => ({ id: doc.id, content: doc.text })),
    );
    const query = "solar panel installation";
    const first = selectBridgeBeamOrder({
      query,
      documents: docs,
      graph,
      maxExpansionPathScore: 1,
      topK: 3,
    });
    const repeat = selectBridgeBeamOrder({
      query,
      documents: docs,
      graph,
      maxExpansionPathScore: 1,
      topK: 3,
    });
    expect(first).toEqual(repeat);
    // Equal scores break the head slot deterministically by id.
    expect(first[0]).toBe("a");
    expect(new Set(first)).toEqual(new Set(["a", "b", "c"]));
    expect(first).toHaveLength(3);

    expect(
      selectBridgeBeamOrder({
        query,
        documents: [],
        graph,
        maxExpansionPathScore: 1,
      }),
    ).toEqual([]);

    // topK is clamped to [1, 5]; non-finite base scores do not crash.
    const wide = selectBridgeBeamOrder({
      query,
      documents: [
        ...docs,
        { id: "d", text: "Panel installation solar", baseScore: Number.NaN },
      ],
      graph: buildBridgeGraphIndex([
        ...docs.map((doc) => ({ id: doc.id, content: doc.text })),
        { id: "d", content: "Panel installation solar" },
      ]),
      maxExpansionPathScore: Number.NaN,
      topK: 99,
    });
    expect(wide).toHaveLength(4);
    expect(new Set(wide)).toEqual(new Set(["a", "b", "c", "d"]));
  });
});

describe("bridge-graph — bidirectional meet-in-the-middle chains", () => {
  test("discovers a 3-hop chain by meeting origins from both query anchors", async () => {
    const expansion = await bridgeExpansion(
      [
        ["dA", "Zephyria Kestrel\nZephyria kestrel archive."],
        ["dX", "Kestrel Relay\nKestrel relay station."],
        ["dMeet", "Relay Lantern\nRelay lantern junction."],
        ["dY", "Lantern Quillmark\nLantern quillmark archive."],
      ],
      "Zephyria versus Quillmark",
    );
    const meet = expansion.get("dMeet");
    expect(meet).toBeDefined();
    expect(meet?.meetPathIds).toBeDefined();
    expect(meet?.meetPathIds?.length).toBe(4);
    expect(new Set(meet?.meetPathIds)).toEqual(new Set(["dA", "dX", "dMeet", "dY"]));
    expect(meet?.meetScore).toBeGreaterThan(0);
    expect(meet?.paths?.some((path) => path.meet)).toBe(true);
    expect(expansion.get("dA")?.directAnchor).toBe(true);
    expect(expansion.get("dY")?.directAnchor).toBe(true);
    expect(expansion.get("dX")?.hopDepth).toBe(1);
  });

  test("discovers a 4-hop chain and records the verified five-passage meet path", async () => {
    const expansion = await bridgeExpansion(
      [
        ["dA", "Zephyria Kestrel\nZephyria kestrel archive."],
        ["dX", "Kestrel Amber\nKestrel amber station."],
        ["dMeet", "Amber Lantern\nAmber lantern junction."],
        ["dY", "Lantern Cobalt\nLantern cobalt depot."],
        ["dB", "Cobalt Quillmark\nCobalt quillmark archive."],
      ],
      "Zephyria versus Quillmark",
    );
    const meet = expansion.get("dMeet");
    expect(meet?.hopDepth).toBe(2);
    expect(meet?.meetPathIds?.length).toBe(5);
    expect(new Set(meet?.meetPathIds)).toEqual(
      new Set(["dA", "dX", "dMeet", "dY", "dB"]),
    );
    for (const id of ["dA", "dX", "dY", "dB"]) {
      expect(expansion.get(id)?.meetPathIds?.length, id).toBe(5);
    }
    // Every recorded meet path satisfies the 1..5 passage bound.
    for (const record of expansion.values()) {
      if (record.meetPathIds !== undefined) {
        expect(record.meetPathIds.length).toBeGreaterThanOrEqual(2);
        expect(record.meetPathIds.length).toBeLessThanOrEqual(5);
      }
    }
  });

  test("negative control: a broken middle link yields no meet path", async () => {
    const expansion = await bridgeExpansion(
      [
        ["dA", "Zephyria Kestrel\nZephyria kestrel archive."],
        ["dX", "Kestrel Amber\nKestrel amber station."],
        ["dMeet", "Amber Archive\nAmber records only."],
        ["dY", "Lantern Cobalt\nLantern cobalt depot."],
        ["dB", "Cobalt Quillmark\nCobalt quillmark archive."],
      ],
      "Zephyria versus Quillmark",
    );
    expect([...expansion.values()].some((record) => record.meetPathIds !== undefined)).toBe(
      false,
    );
    // Both anchors still seed and expand on their own sides.
    expect(expansion.get("dA")?.directAnchor).toBe(true);
    expect(expansion.get("dB")?.directAnchor).toBe(true);
    expect(expansion.get("dX")?.hopDepth).toBe(1);
    expect(expansion.get("dY")?.hopDepth).toBe(1);
  });

  test("hub damping ignores a bridge key whose document frequency exceeds the cap", async () => {
    const hubDocs: Array<readonly [string, string]> = [
      ["dA", "Zephyria\nZephyria Cobalt notes."],
    ];
    for (let index = 0; index < 9; index += 1) {
      hubDocs.push([
        `n${index}`,
        `Cobalt Depot ${index}\nCobalt depot ${index}.`,
      ]);
    }
    // 10 docs => hubCap = max(8, ceil(0.13 * 10)) = 8; cobalt df = 10 > 8.
    const hubExpansion = await bridgeExpansion(hubDocs, "Zephyria");
    expect(hubExpansion.size).toBe(1);
    expect(hubExpansion.get("dA")?.directAnchor).toBe(true);

    const fewDocs: Array<readonly [string, string]> = [
      ["dA", "Zephyria\nZephyria Cobalt notes."],
    ];
    for (let index = 0; index < 5; index += 1) {
      fewDocs.push([
        `n${index}`,
        `Cobalt Depot ${index}\nCobalt depot ${index}.`,
      ]);
    }
    // 6 docs => cobalt df = 6 <= 8: the same bridge expands to every neighbour.
    const fewExpansion = await bridgeExpansion(fewDocs, "Zephyria");
    expect(fewExpansion.size).toBe(6);
    for (let index = 0; index < 5; index += 1) {
      const record = fewExpansion.get(`n${index}`);
      expect(record?.hopDepth).toBe(1);
      expect(record?.bridgeKey).toBe("cobalt");
    }
  });

  test("deterministic results are independent of evidence insertion order", async () => {
    const docs: Array<readonly [string, string]> = [
      ["dA", "Zephyria Kestrel\nZephyria kestrel archive."],
      ["dX", "Kestrel Relay\nKestrel relay station."],
      ["dMeet", "Relay Lantern\nRelay lantern junction."],
      ["dY", "Lantern Quillmark\nLantern quillmark archive."],
    ];
    const query = "Zephyria versus Quillmark";
    const forward = await bridgeExpansion(docs, query);
    const reverse = await bridgeExpansion([...docs].reverse(), query);
    expect(summarizeExpansion(reverse)).toEqual(summarizeExpansion(forward));
  });
});

describe("governance — deterministic alias and acronym helpers", () => {
  test("stripPossessiveSuffix handles English possessives and apostrophes", () => {
    expect(stripPossessiveSuffix("ACME's")).toBe("ACME");
    expect(stripPossessiveSuffix("ACME’s")).toBe("ACME");
    expect(stripPossessiveSuffix("O'Neil’")).toBe("O'Neil");
    expect(stripPossessiveSuffix("  Labs  ")).toBe("Labs");
    expect(stripPossessiveSuffix("")).toBe("");
    // Negative control: internal apostrophe is preserved.
    expect(stripPossessiveSuffix("O'Neil")).toBe("O'Neil");
  });

  test("acronymAliasMatches accepts initials, connector skips, numeric suffixes and rejects non-matches", () => {
    expect(acronymAliasMatches("ARI", "Acme Research Institute")).toBe(true);
    expect(acronymAliasMatches("ARI's", "Acme Research Institute")).toBe(true);
    expect(acronymAliasMatches("UN", "University of North")).toBe(true);
    expect(acronymAliasMatches("NL7", "Northwind Lab")).toBe(true);
    expect(acronymAliasMatches("ISO-3", "International Standards Office 3")).toBe(true);

    expect(acronymAliasMatches("ACME", "Acme Research Institute")).toBe(false);
    expect(acronymAliasMatches("XY", "Alpha")).toBe(false);
    expect(acronymAliasMatches("AX", "Acme Research")).toBe(false);
    expect(acronymAliasMatches("123", "International Standards Office")).toBe(false);
    expect(acronymAliasMatches("", "Acme Research Institute")).toBe(false);
    expect(acronymAliasMatches("ABCDEFGHIJK", "Acme Research Institute")).toBe(false);
  });

  test("extractDeterministicAliasPairs finds parenthetical and aka forms, rejects weak pairs", () => {
    const parenthetical = extractDeterministicAliasPairs(
      "The Northwind Lab (NL) opened. Alderwood Institute of Science (AIS) grew.",
    );
    expect(parenthetical).toEqual([
      { alias: "AIS", canonical: "Alderwood Institute of Science" },
      { alias: "NL", canonical: "Northwind Lab" },
    ]);

    const reverseAka = extractDeterministicAliasPairs(
      "Northwind Lab, also known as NL.",
    );
    expect(reverseAka).toEqual([{ alias: "NL", canonical: "Northwind Lab" }]);
    const forwardAka = extractDeterministicAliasPairs("NL, also known as Northwind Lab.");
    expect(forwardAka).toHaveLength(1);
    expect(forwardAka[0]?.alias).toBe("NL");
    expect(forwardAka[0]?.canonical.startsWith("Northwind Lab")).toBe(true);

    const deduped = extractDeterministicAliasPairs(
      "Northwind Lab (NL) and Northwind Lab (NL) again.",
    );
    expect(deduped).toEqual([{ alias: "NL", canonical: "Northwind Lab" }]);

    expect(extractDeterministicAliasPairs("")).toEqual([]);
    expect(
      extractDeterministicAliasPairs("Northwind Lab (Lab) opened. Project X (ZZ) ran."),
    ).toEqual([]);
  });

  test("deriveEntityAcronymPairs resolves unique forms and fails closed on ambiguity", () => {
    const pairs = deriveEntityAcronymPairs([
      "NL7",
      "Northwind Lab",
      "AR",
      "Acme Research",
      "Alder Research",
      "ARI",
      "Acme Research Institute",
    ]);
    expect(pairs).toEqual([
      { alias: "ARI", canonical: "Acme Research Institute" },
      { alias: "Acme Research Institute", canonical: "ARI" },
      { alias: "NL7", canonical: "Northwind Lab 7" },
      { alias: "Northwind Lab 7", canonical: "NL7" },
    ]);

    // Ambiguous short form AR matches both Acme Research and Alder Research.
    expect(pairs.some((pair) => pair.alias === "AR")).toBe(false);
    expect(
      deriveEntityAcronymPairs(["lowercase", "Another Term", "AT2", "121"]),
    ).toEqual([
      { alias: "AT2", canonical: "Another Term 2" },
      { alias: "Another Term 2", canonical: "AT2" },
    ]);
    expect(deriveEntityAcronymPairs([])).toEqual([]);
  });
});

describe("governance — textual contested siblings and priority promotion", () => {
  test("findTextualContestedSiblingEvidence finds opposing marked/supporting siblings", () => {
    const docs = [
      {
        id: "e1",
        text: "The Harborlight Bridge inspection is disputed; maintenance costs are contested.",
      },
      {
        id: "e2",
        text: "The Harborlight Bridge inspection budget is 40,000 euros.",
      },
      { id: "e3", text: "Unrelated shipping schedule for the dock." },
    ];
    const queryTokens = ["harborlight", "bridge", "inspection"];
    const result = findTextualContestedSiblingEvidence(
      docs,
      ["e1"],
      queryTokens,
      "Is the Harborlight Bridge inspection disputed?",
    );
    expect([...result.entries()]).toEqual([["e1", ["e2"]]]);

    // Anchor not in docs, no dispute cue, or no marked document -> no siblings.
    expect(
      findTextualContestedSiblingEvidence(
        docs,
        ["missing"],
        queryTokens,
        "Is the Harborlight Bridge inspection disputed?",
      ).size,
    ).toBe(0);
    expect(
      findTextualContestedSiblingEvidence(
        docs,
        ["e1"],
        queryTokens,
        "What is the Harborlight Bridge inspection?",
      ).size,
    ).toBe(0);
    expect(
      findTextualContestedSiblingEvidence(
        [
          { id: "e1", text: "The Harborlight Bridge inspection budget is 40,000 euros." },
          { id: "e2", text: "The Harborlight Bridge inspection date is Monday." },
        ],
        ["e1"],
        queryTokens,
        "Is the Harborlight Bridge inspection disputed?",
      ).size,
    ).toBe(0);
    expect(
      findTextualContestedSiblingEvidence([], ["e1"], queryTokens, "disputed").size,
    ).toBe(0);

    // maxClusterSize bounds the number of returned siblings.
    const many = [
      { id: "a1", text: "The Harborlight Bridge inspection is disputed and contested." },
      { id: "s1", text: "Harborlight Bridge inspection report one is contested." },
      { id: "s2", text: "Harborlight Bridge inspection report two is contested." },
      { id: "s3", text: "Harborlight Bridge inspection report three is contested." },
    ];
    const bounded = findTextualContestedSiblingEvidence(
      many,
      ["a1"],
      queryTokens,
      "Is the Harborlight Bridge inspection disputed?",
      { maxClusterSize: 2 },
    );
    expect(bounded.get("a1")).toHaveLength(2);
  });

  test("promotePriorityEvidence promotes missing ids without duplicates, loss or rank-0 displacement", () => {
    const original = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
    const snapshot = original.map((entry) => entry.id);

    const promoted = promotePriorityEvidence(original, ["f"], { topWindow: 3 });
    expect(promoted.map((entry) => entry.id)).toEqual(["a", "b", "f", "d", "e", "c"]);
    expect(new Set(promoted.map((entry) => entry.id))).toEqual(new Set(snapshot));
    expect(original.map((entry) => entry.id)).toEqual(snapshot);

    // Already in the window: no change.
    expect(
      promotePriorityEvidence(original, ["b"], { topWindow: 3 }).map((entry) => entry.id),
    ).toEqual(snapshot);
    // Missing id: no change. maxPromoted 0: no change.
    expect(
      promotePriorityEvidence(original, ["missing"], { topWindow: 3 }).map((entry) => entry.id),
    ).toEqual(snapshot);
    expect(
      promotePriorityEvidence(original, ["f"], { topWindow: 3, maxPromoted: 0 }).map(
        (entry) => entry.id,
      ),
    ).toEqual(snapshot);

    // Rank 0 preserved by default, replaceable when explicitly disabled.
    const replaceZero = promotePriorityEvidence(original, ["f"], {
      topWindow: 2,
      preserveRankZero: false,
      protectIds: ["b"],
    });
    expect(replaceZero[0]?.id).toBe("f");

    // protectIds protects slots from displacement even for other priorities.
    const protectedSlot = promotePriorityEvidence(original, ["f"], {
      topWindow: 3,
      protectIds: ["b", "c"],
    });
    expect(protectedSlot.map((entry) => entry.id)).toEqual(snapshot);

    // Two missing priorities promote in order into the weakest slots.
    const two = promotePriorityEvidence(original, ["f", "e"], {
      topWindow: 3,
      maxPromoted: 2,
    });
    expect(two.slice(0, 3).map((entry) => entry.id)).toEqual(["a", "e", "f"]);
    expect(two).toHaveLength(6);
    expect(new Set(two.map((entry) => entry.id)).size).toBe(6);
  });
});

describe("governance — synthesis diversity window", () => {
  test("pins the retrieval head, penalizes near-duplicates and returns a permutation", () => {
    const candidates = [
      {
        id: "p1",
        text: "Solar panel installation costs and roof mounting details.",
        baseRank: 0,
      },
      {
        id: "p2",
        text: "Solar panel installation costs and roof mounting details.",
        baseRank: 1,
      },
      {
        id: "p3",
        text: "Solar panel installation includes inverter wiring and battery backup.",
        baseRank: 2,
      },
      {
        id: "p4",
        text: "Marine shipping schedules for container ports.",
        baseRank: 3,
      },
      {
        id: "p5",
        text: "Solar roof mounting hardware for panels.",
        baseRank: 4,
      },
    ];
    const ids = candidates.map((candidate) => candidate.id);
    const result = selectSynthesisDiverseWindow({
      candidates,
      query: "solar panel installation inverter battery",
      slots: 3,
      pinId: "p1",
    });
    expect(result.selectedIds[0]).toBe("p1");
    expect(result.selectedIds).toContain("p3");
    expect(result.selectedIds).not.toContain("p2");
    expect(result.selectedIds).toHaveLength(3);
    expect(result.order).toHaveLength(5);
    expect(result.order.slice(0, 3)).toEqual(result.selectedIds);
    expect(new Set(result.order)).toEqual(new Set(ids));
    expect(candidates.map((candidate) => candidate.id)).toEqual(ids);

    const repeat = selectSynthesisDiverseWindow({
      candidates,
      query: "solar panel installation inverter battery",
      slots: 3,
      pinId: "p1",
    });
    expect(repeat).toEqual(result);
  });

  test("negative controls: empty pool, non-positive slots, absent pin and rank/id ties", () => {
    const candidates = [
      { id: "z", text: "Orchid budget memo", baseRank: 1 },
      { id: "a", text: "Orchid budget memo", baseRank: 1 },
      { id: "m", text: "Orchid budget memo", baseRank: 0 },
    ];
    expect(
      selectSynthesisDiverseWindow({ candidates: [], query: "orchid budget", slots: 3 }),
    ).toEqual({ order: [], selectedIds: [] });
    expect(
      selectSynthesisDiverseWindow({ candidates, query: "orchid budget", slots: 0 }),
    ).toEqual({
      order: ["z", "a", "m"],
      selectedIds: [],
    });
    const absentPin = selectSynthesisDiverseWindow({
      candidates,
      query: "orchid budget",
      slots: 2,
      pinId: "missing",
    });
    // Absent pin falls back to the pool head.
    expect(absentPin.selectedIds[0]).toBe("z");
    expect(new Set(absentPin.order)).toEqual(new Set(["z", "a", "m"]));

    // Equal scores tie-break deterministically by baseRank then id.
    const tied = selectSynthesisDiverseWindow({
      candidates: [
        { id: "b", text: "Orchid quota", baseRank: 1 },
        { id: "a", text: "Orchid quota", baseRank: 1 },
      ],
      query: "orchid quota",
      slots: 2,
      pinId: "a",
    });
    expect(tied.selectedIds).toEqual(["a", "b"]);
  });
});

describe("governance — packed sufficiency phrase and answer-shape cues", () => {
  function item(id: string, content: string, score = 0.05) {
    return { id, content, score };
  }

  test("exact two-word topic phrase passes while non-adjacent siblings stay ambiguous_query", () => {
    const exact = evaluatePackedSufficiency({
      query: "solar panels",
      lexicalOnly: true,
      items: [
        item("e1", "Northgate depot installed solar panels on the roof.", 0.06),
        item("e2", "Westmere school added solar panels to the gym.", 0.058),
        item("e3", "Pinecrest lodge uses solar panels for hot water.", 0.055),
      ],
    });
    expect(exact.sufficient).toBe(true);
    expect(exact.reason).toBeUndefined();

    const ambiguous = evaluatePackedSufficiency({
      query: "inspection schedule",
      lexicalOnly: true,
      items: [
        item("e1", "Northgate inspection team published a maintenance schedule.", 0.06),
        item("e2", "Westmere inspection team published a quarterly schedule.", 0.058),
        item("e3", "Pinecrest inspection team published an annual schedule.", 0.055),
      ],
    });
    expect(ambiguous.sufficient).toBe(false);
    expect(ambiguous.reason).toBe("ambiguous_query");
  });

  test("first-person how-long / how-often / how-old / month cues accept grounded and refuse ungrounded answers", () => {
    const cases: Array<{
      query: string;
      positive: string;
      negative: string;
    }> = [
      {
        query: "How long did I live in my apartment?",
        positive: "I lived in my apartment for three years.",
        negative: "I lived in my apartment with a cat.",
      },
      {
        query: "How often do I water the plants?",
        positive: "I water the plants every morning.",
        negative: "I keep the plants by the window.",
      },
      {
        query: "How old is my dog?",
        positive: "My dog is four years old.",
        negative: "My dog likes to run in the park.",
      },
      {
        query: "How many trips did I take in March?",
        positive: "In March I took two trips to the coast.",
        negative: "I took two trips to the coast last summer.",
      },
    ];
    for (const entry of cases) {
      const positive = evaluatePackedSufficiency({
        query: entry.query,
        lexicalOnly: true,
        items: [item("e1", entry.positive)],
      });
      expect(positive.sufficient, entry.query).toBe(true);
      expect(positive.reason, entry.query).toBeUndefined();

      const negative = evaluatePackedSufficiency({
        query: entry.query,
        lexicalOnly: true,
        items: [item("e1", entry.negative)],
      });
      expect(negative.sufficient, entry.query).toBe(false);
      expect(negative.reason, entry.query).toBe("insufficient_premise_support");
    }
  });
});
