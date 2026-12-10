/**
 * Wave 4 — compositional clause decomposition, iterative entity→title
 * chaining, best-sentence window IDF scoring and German compound splitting.
 *
 * Everything is black-box over the public engine API plus the pure
 * decomposition helpers; the corpora are tiny, deterministic and ingested as
 * raw passages only (no gold hints), matching how the benchmark pillars set up.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  decomposeQuery,
  extractAnchorEntities,
  generateKeypair,
  HttpQueryDecomposer,
  type PrincipalKeypair,
} from "../src/index.ts";
import { splitGermanCompound } from "../src/stopwords.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };

function setup() {
  const engine = new CortexEngine();
  const human = generateKeypair("human:wave4-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave4", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

async function add(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  content: string,
  extra: Record<string, unknown> = {},
) {
  return engine.recordEvidence(
    {
      scopeId,
      content,
      sourceClass: "test",
      assertedBy: signer.principalId,
      cryptoShred: false,
      ...extra,
    },
    signer,
  );
}

describe("syntactic query decomposition", () => {
  test("comparison keeps both arms distinct and pairs each with the shared attribute", () => {
    const decomposition = decomposeQuery(
      "Which film has the director who was born earlier, Alpha or Beta?",
    );
    expect(decomposition.kind).toBe("comparison");
    expect(decomposition.subQueries.length).toBe(2);
    expect(decomposition.subQueries[0]).toContain("alpha");
    expect(decomposition.subQueries[1]).toContain("beta");
    expect(decomposition.subQueries[0]).toContain("director");
    expect(decomposition.subQueries[1]).toContain("director");
    expect(decomposition.subQueries[0]).not.toContain("beta");
    expect(decomposition.subQueries[1]).not.toContain("alpha");
    expect(decomposition.anchorEntities).toEqual(["Alpha", "Beta"]);
  });

  test("nested chain emits the innermost anchor clause before outer relations", () => {
    const decomposition = decomposeQuery(
      "What is the spouse of the director of the film scored by Elena Vasquez?",
    );
    expect(decomposition.kind).toBe("nested_multihop");
    expect(decomposition.subQueries[0]).toContain("vasquez");
    expect(decomposition.subQueries).toContain("director");
    expect(decomposition.subQueries).toContain("spouse");
    expect(decomposition.anchorEntities).toEqual(["Elena Vasquez"]);
  });

  test("a plain single-hop question never decomposes", () => {
    expect(decomposeQuery("Which film was directed by Robert Zemeckis?").kind).toBe("simple");
    expect(decomposeQuery("Who built the Atlas gateway?").kind).toBe("simple");
    expect(extractAnchorEntities("Who built the Atlas gateway?")).toEqual(["Atlas"]);
  });

  test("HttpQueryDecomposer parses an OpenAI-compatible JSON completion", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"sub_queries":["film alpha","film beta"]}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: fakeFetch,
    });
    const result = await decomposer.decompose("Which film, Alpha or Beta?");
    expect(result).toEqual(["film alpha", "film beta"]);
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:9/v1/chat/completions");
  });
});

describe("HttpQueryDecomposer wire budget", () => {
  test("every JSON completion sends the thinking-off template flag and a 768-token ceiling", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"sub_queries":[],"synonyms":[]}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: fakeFetch,
    });

    await decomposer.expand("Which film, Alpha or Beta?");
    await decomposer.followUp("Which film was directed by Director Alder?", [
      "Alpha\nAlpha is a 1975 film directed by Director Alder.",
    ]);

    expect(bodies.length).toBe(2);
    for (const body of bodies) {
      expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
      expect(body.max_tokens).toBe(768);
      expect(body.response_format).toEqual({ type: "json_object" });
    }
  });

  test("think blocks stay stripped when a model emits them anyway", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<think>weighing options for many seconds</think>' +
                  '{"sub_queries":["film alpha"],"synonyms":[]}',
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: fakeFetch,
    });

    await expect(decomposer.decompose("Which film, Alpha or Beta?")).resolves.toEqual([
      "film alpha",
    ]);
  });
});

describe("reasoning-first JSON schema", () => {
  function stubCompletion(content: string) {
    const prompts: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      prompts.push(body.messages[0]?.content ?? "");
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return { prompts, fetchImpl };
  }

  test("a leading reasoning field still parses sub_queries and synonyms", async () => {
    const wire = stubCompletion(
      '{"reasoning":"Resolve the film, then compare the two directors.",' +
        '"sub_queries":["film alpha","film beta"],"synonyms":["film","movie"]}',
    );
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: wire.fetchImpl,
    });

    const expansion = await decomposer.expand("Which film, Alpha or Beta, came first?");
    expect(expansion.subQueries).toEqual(["film alpha", "film beta"]);
    expect(expansion.synonyms).toEqual(["film", "movie"]);
    expect(wire.prompts[0]).toContain('"reasoning"');
    expect(wire.prompts[0]).toContain('"sub_queries"');
  });

  test("a leading reasoning field still parses follow_up_queries", async () => {
    const wire = stubCompletion(
      '{"reasoning":"The evidence names Director Alder; the bridge lookup is his birth year.",' +
        '"follow_up_queries":["Director Alder born"]}',
    );
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: wire.fetchImpl,
    });

    const followUp = await decomposer.followUp("Which film was directed by Director Alder?", [
      "Alpha\nAlpha is a 1975 film directed by Director Alder.",
    ]);
    expect(followUp).toEqual(["Director Alder born"]);
    expect(wire.prompts[0]).toContain('"reasoning"');
    expect(wire.prompts[0]).toContain('"follow_up_queries"');
  });
});

describe("IRCoT follow-up contract", () => {
  function stubWire(content: string) {
    const calls: Array<{ system: string; user: string }> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      calls.push({
        system: body.messages[0]?.content ?? "",
        user: body.messages[1]?.content ?? "",
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  function decomposerFor(wire: ReturnType<typeof stubWire>) {
    return new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: wire.fetchImpl,
    });
  }

  const NESTED_QUESTION =
    "In what county is the birthplace of the director of the film Meridian located?";
  const NESTED_EVIDENCE = [
    "Meridian\nMeridian is a film directed by Elena Vasquez and produced by Northwind Pictures.",
  ];

  test("the prompt demands typed-edge reading, an entity-anchored bridge and no repeats", async () => {
    const wire = stubWire('{"reasoning":"The county is still missing.","follow_up_queries":[]}');
    await decomposerFor(wire).followUp(NESTED_QUESTION, NESTED_EVIDENCE);

    const { system, user } = wire.calls[0]!;
    expect(system).toContain("IRCoT");
    expect(system).toContain("[Entity A] --(PREDICATE)--> [Entity B]");
    expect(system).toContain("intermediate bridge entity");
    // Wave 34: the reasoning trace hint covers up to four hops.
    expect(system).toContain("Entity1 -> Entity2 -> Entity3 -> Entity4 -> Answer");
    expect(system).toContain("1-3 concise, entity-anchored");
    expect(system).toContain('"who directed the film?"');
    expect(system).toContain('"what is the date?"');
    expect(system).toContain("NEVER repeat");
    expect(system).toContain("every supporting fact");
    expect(system).toContain('{"reasoning": "...", "follow_up_queries": ["..."]}');
    expect(user).toContain("Question:");
    expect(user).toContain("Hop-1 evidence:");
    expect(user).toContain("Elena Vasquez");
  });

  test("typed graph edges keep their own block instead of being crowded out by snippets", async () => {
    const wire = stubWire('{"reasoning":"Nothing new.","follow_up_queries":[]}');
    await decomposerFor(wire).followUp("Who founded the Museum of Crypto Art?", [
      "MOCA\nMOCA is a museum of digital art.",
      "Art notes\nA note about a museum collection.",
      "Crypto notes\nA note about a token collection.",
      "[Museum of Crypto Art] --(FOUNDED_BY)--> [Colborn Bell]",
    ]);

    const user = wire.calls[0]!.user;
    expect(user).toContain("Typed graph edges:");
    expect(user).toContain("[Museum of Crypto Art] --(FOUNDED_BY)--> [Colborn Bell]");
    // Wave 34: the typed edge block has its own 1,200-char budget, so it no
    // longer consumes a prose slot. All three prose snippets survive (the
    // window is five snippets), whereas the old HOP1_SNIPPET_LIMIT = 3 minus the
    // edge block dropped the third one.
    expect(user).toContain("Crypto notes");
  });

  test("think blocks and markdown fences are stripped before JSON parsing", async () => {
    const wire = stubWire(
      "<think>consulting the evidence for many seconds</think>\n```json\n" +
        '{"reasoning":"Elena leads to the county.","follow_up_queries":["Elena Vasquez birthplace county"]}\n```',
    );
    const result = await decomposerFor(wire).followUp(NESTED_QUESTION, NESTED_EVIDENCE);
    expect(result).toEqual(["Elena Vasquez birthplace county"]);
  });

  test("only 1-3 entity-anchored queries survive; vague and repeated hops are dropped", async () => {
    const wire = stubWire(
      JSON.stringify({
        reasoning: "Elena Vasquez is the bridge; the county is still missing.",
        follow_up_queries: [
          "who directed the film?",
          "what is the date?",
          "the birthplace of the director of the film Meridian",
          "1. Elena Vasquez birthplace county",
          "- Elena Vasquez birthplace county",
          "elena vasquez birthplace county",
          "Cook County",
          "Riverton county seat",
        ],
      }),
    );
    const result = await decomposerFor(wire).followUp(NESTED_QUESTION, NESTED_EVIDENCE);
    expect(result).toEqual([
      "Elena Vasquez birthplace county",
      "Cook County",
      "Riverton county seat",
    ]);
  });

  test("an empty follow_up_queries list terminates the chain", async () => {
    const wire = stubWire(
      '{"reasoning":"The snippet already names the county.","follow_up_queries":[]}',
    );
    const result = await decomposerFor(wire).followUp(NESTED_QUESTION, NESTED_EVIDENCE);
    expect(result).toEqual([]);
  });

  test("malformed JSON fails open to an empty list", async () => {
    const wire = stubWire('{"reasoning":"truncated", "follow_up_queries":["Cook County"');
    const result = await decomposerFor(wire).followUp(NESTED_QUESTION, NESTED_EVIDENCE);
    expect(result).toEqual([]);
  });

  test("the expand prompt asks for entity-anchored atomic sub-queries", async () => {
    const wire = stubWire('{"reasoning":"Simple.","sub_queries":[],"synonyms":[]}');
    await decomposerFor(wire).expand("Which film, Alpha or Beta, came first?");

    const { system, user } = wire.calls[0]!;
    expect(system).toContain('{"reasoning": "...", "sub_queries": ["..."], "synonyms": ["..."]}');
    expect(system).toContain("Every sub-query must name a concrete entity");
    expect(system).toContain("never a generic entity-free phrase");
    expect(system).toContain("innermost concrete clause first");
    expect(user).toBe("Which film, Alpha or Beta, came first?");
  });
});

describe("comparison retrieval", () => {
  test("both films and both directors land in top-5", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const filmAlpha = await add(
        engine,
        human,
        scopeId,
        "Alpha\nAlpha is a 1975 film directed by Director Alder, produced by Northwind Pictures.",
      );
      const filmBeta = await add(
        engine,
        human,
        scopeId,
        "Beta\nBeta is a 1991 film directed by Director Bell, produced by Southgate Films.",
      );
      const directorAlder = await add(
        engine,
        human,
        scopeId,
        "Director Alder\nDirector Alder was born in 1940 and directed Alpha.",
      );
      const directorBell = await add(
        engine,
        human,
        scopeId,
        "Director Bell\nDirector Bell was born in 1962 and directed Beta.",
      );
      const distractors = [
        "Northwind Pictures\nNorthwind Pictures produced several films in the 1970s.",
        "Southgate Films\nSouthgate Films produced several films in the 1990s.",
        "Film history\nA director born in another decade made films for a different studio.",
        "Cinema notes\nA director born earlier made a film for a studio in another country.",
      ];
      for (const text of distractors) await add(engine, human, scopeId, text);

      const response = await engine.recall({
        scopeId,
        query: "Which film has the director born earlier, Alpha or Beta?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const ids = response.items.map((item) => item.id);
      for (const record of [filmAlpha, filmBeta, directorAlder, directorBell]) {
        expect(ids).toContain(record.id);
      }
      expect(ids.indexOf(filmAlpha.id)).toBeLessThanOrEqual(4);
      expect(ids.indexOf(filmBeta.id)).toBeLessThanOrEqual(4);
    } finally {
      engine.close();
    }
  });
});

describe("nested multi-hop chaining", () => {
  test("innermost anchor -> director -> birthplace county all land in top-5", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const film = await add(
        engine,
        human,
        scopeId,
        "Meridian\nMeridian is a film directed by Elena Vasquez and produced by Northwind Pictures.",
      );
      const director = await add(
        engine,
        human,
        scopeId,
        "Elena Vasquez\nElena Vasquez is a director; her birthplace is Riverton, in Cook County.",
      );
      const county = await add(
        engine,
        human,
        scopeId,
        "Cook County\nCook County is a county in the state of Illinois with its county seat at Riverton.",
      );
      const distractors = [
        "Riverton\nRiverton is a town with a museum, a library and a railway station.",
        "County archive\nBirthplace county notes about a director born elsewhere, county file.",
        "Northwind Pictures\nNorthwind Pictures is a studio based in Burbank.",
      ];
      for (const text of distractors) await add(engine, human, scopeId, text);

      const response = await engine.recall({
        scopeId,
        query: "In what county is the birthplace of the director of the film Meridian located?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const ids = response.items.map((item) => item.id);
      for (const record of [film, director, county]) {
        expect(ids).toContain(record.id);
        expect(ids.indexOf(record.id)).toBeLessThanOrEqual(4);
      }
    } finally {
      engine.close();
    }
  });
});

const FILLER_SENTENCES = [
  "The cohort was assembled from routine clinical records across several sites.",
  "Samples were processed with standard laboratory protocols and quality controls.",
  "Statistical models were adjusted for age, sex, and other available covariates.",
  "The authors report no conflicts of interest relevant to this work.",
  "Results were consistent across sensitivity analyses and subgroup checks.",
  "Further work should replicate the findings in independent populations.",
  "The discussion reviews prior literature and methodological limitations.",
  "Supplementary tables list the full set of measured variables and counts.",
  "Follow-up intervals varied because of scheduling and resource constraints.",
  "The conclusion restates the main association without causal claims.",
];

function longAbstract(coreSentence: string): string {
  return [
    "Clinical abstract",
    ...FILLER_SENTENCES,
    coreSentence,
    ...FILLER_SENTENCES,
    ...FILLER_SENTENCES,
  ].join(" ");
}

describe("best-sentence window IDF scoring", () => {
  test("one dense sentence lifts a long abstract above verbose distractors", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const gold = await add(
        engine,
        human,
        scopeId,
        longAbstract(
          "Hepcidin downregulates ferroportin in the enterocyte, sharply reducing iron export into plasma.",
        ),
      );
      const distractors: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        distractors.push(
          await add(
            engine,
            human,
            scopeId,
            longAbstract(
              `Iron levels were measured again in the iron panel study ${i}, and iron export was noted.`,
            ).replace(/hepcidin/giu, "a hormone"),
          ).then((record) => record.id),
        );
      }

      const response = await engine.recall({
        scopeId,
        query: "hepcidin ferroportin enterocyte iron export",
        k: 3,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain(gold.id);
      expect(ids.indexOf(gold.id)).toBeLessThanOrEqual(2);
      expect(distractors.length).toBe(6);
    } finally {
      engine.close();
    }
  });
});

describe("German compound splitting", () => {
  test("Kündigungsfrist emits its constituents", () => {
    expect(splitGermanCompound("Kündigungsfrist")).toEqual(["kündigung", "frist"]);
    expect(splitGermanCompound("zahlungsfrist")).toEqual(["zahlung", "frist"]);
    expect(splitGermanCompound("Kündigung")).toEqual([]);
    expect(splitGermanCompound("systematic")).toEqual([]);
  });

  test("query compound matches the analytical wording", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const analytical = await add(
        engine,
        human,
        scopeId,
        "Vertragsfristen\nDie Frist für die Kündigung des Vertrags beträgt drei Monate zum Quartalsende.",
      );
      const closed = await add(
        engine,
        human,
        scopeId,
        "Kündigungsfrist\nDie Kündigungsfrist beträgt drei Monate zum Quartalsende.",
      );
      await add(
        engine,
        human,
        scopeId,
        "Datenschutz\nDer Datenschutzbericht beschreibt die Löschung von Kontodaten.",
      );

      const response = await engine.recall({
        scopeId,
        query: "Welche Kündigungsfrist gilt für den Vertrag?",
        k: 3,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain(analytical.id);
      expect(ids).toContain(closed.id);
    } finally {
      engine.close();
    }
  });
});

describe("honest abstention", () => {
  test("decomposition never manufactures candidates on an unrelated query", async () => {
    const { engine, human, scopeId } = setup();
    try {
      await add(engine, human, scopeId, "Alpha\nAlpha is a film directed by Director Alder.");
      await add(engine, human, scopeId, "Beta\nBeta is a film directed by Director Bell.");
      const response = await engine.recall({
        scopeId,
        query: "Which spacecraft photographed the volcanic plains of a distant moon?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items.length).toBe(0);
    } finally {
      engine.close();
    }
  });
});
