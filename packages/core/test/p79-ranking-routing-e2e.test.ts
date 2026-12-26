/**
 * Wave 79 end-to-end integration on a real CortexEngine + SQLite store.
 *
 * Proves:
 *  - an engine with NO reranker never reports `hasNeuralReranker: true` or a
 *    `gpu` reranker mode;
 *  - a tight recall deadline forwards a real numeric `budgetMs` to adaptive
 *    routing instead of `null`, and the recall returns cleanly;
 *  - multilingual retrieval over German, Japanese, Arabic and en-de
 *    code-switching documents is scored by the engine-backed scorecard;
 *  - exact code identifiers survive ranking and recalls leave SQLite untouched
 *    (`total_changes() === 0`, with a positive write control).
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  extractExactCodeIdentifiers,
  generateKeypair,
  scoreExactCodeIdentifierPreservation,
  sha256Hex,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  evaluateMultilingualEngineScorecard,
  type MultilingualEvalRow,
} from "../../../evals/external-bench/src/p79-multilingual-engine-eval.ts";

const NOW = 1_700_100_000_000;

function ndcgAt10(ranked: readonly string[], relevant: string): number {
  const rank = ranked.indexOf(relevant);
  if (rank < 0 || rank >= 10) return 0;
  return 1 / Math.log2(rank + 2);
}

function recallAt10(ranked: readonly string[], relevant: string): number {
  const rank = ranked.indexOf(relevant);
  return rank >= 0 && rank < 10 ? 1 : 0;
}

interface MultilingualScopeSpec {
  language: string;
  scopeId: string;
  docs: ReadonlyArray<{ docId: string; content: string }>;
  queries: ReadonlyArray<{ queryId: string; query: string; goldDocId: string }>;
}

const MULTILINGUAL_SPECS: readonly MultilingualScopeSpec[] = [
  {
    language: "de",
    scopeId: "scope:p79-de",
    docs: [
      {
        docId: "de-d1",
        content:
          "Eine Wärmepumpe entzieht der Außenluft Wärme und senkt mit Fußbodenheizung den Heizenergieverbrauch im Winter deutlich.",
      },
      {
        docId: "de-d2",
        content:
          "Eine Gasheizung heizt Räume schnell, verbraucht im Winter aber mehr fossile Energie.",
      },
      {
        docId: "de-d3",
        content:
          "Gebrauchte Glasflaschen werden nach Farben getrennt in den Glascontainer geworfen und gehören nicht in die gelbe Tonne.",
      },
      {
        docId: "de-d4",
        content:
          "Verpackungen aus Plastik und Aluminium gehören in die gelbe Tonne oder zum Wertstoffhof.",
      },
    ],
    queries: [
      {
        queryId: "de-q1",
        query: "Wie senkt eine Wärmepumpe den Heizenergieverbrauch im Winter?",
        goldDocId: "de-d1",
      },
      {
        queryId: "de-q2",
        query: "Wohin gehören gebrauchte Glasflaschen in Deutschland?",
        goldDocId: "de-d3",
      },
    ],
  },
  {
    language: "ja",
    scopeId: "scope:p79-ja",
    docs: [
      {
        docId: "ja-d1",
        content:
          "新幹線は日本の主要都市を結ぶ高速鉄道で、東京駅から博多駅まで運行しています。",
      },
      {
        docId: "ja-d2",
        content:
          "在来線の特急列車は地域の駅に停車しながら海岸沿いを走ります。",
      },
      {
        docId: "ja-d3",
        content:
          "富士山の標高は三千七百七十六メートルで、静岡県と山梨県にまたがっています。",
      },
      {
        docId: "ja-d4",
        content:
          "富士山は夏に登山客でにぎわい、山頂からご来光を眺めることができます。",
      },
    ],
    queries: [
      {
        queryId: "ja-q1",
        query: "新幹線はどこを走る高速鉄道ですか？",
        goldDocId: "ja-d1",
      },
      {
        queryId: "ja-q2",
        query: "富士山の標高は何メートルですか？",
        goldDocId: "ja-d3",
      },
    ],
  },
  {
    language: "ar",
    scopeId: "scope:p79-ar",
    docs: [
      {
        docId: "ar-d1",
        content:
          "تنتج الألواح الشمسية الكهرباء من ضوء الشمس عبر الخلايا الكهروضوئية، وهي طاقة متجددة نظيفة.",
      },
      {
        docId: "ar-d2",
        content:
          "سخانات المياه الشمسية تسخن الماء بأشعة الشمس دون أن تنتج الكهرباء.",
      },
      {
        docId: "ar-d3",
        content:
          "نهر النيل أطول أنهار العالم، يجري من بحيرة فيكتوريا شمالًا حتى يصب في البحر المتوسط.",
      },
      {
        docId: "ar-d4",
        content:
          "نهر الأمازون أكبر الأنهار من حيث حجم المياه ويجري في أمريكا الجنوبية.",
      },
    ],
    queries: [
      {
        queryId: "ar-q1",
        query: "ما هي الطاقة المتجددة التي تنتجها الألواح الشمسية؟",
        goldDocId: "ar-d1",
      },
      {
        queryId: "ar-q2",
        query: "ما أطول نهر في العالم وأين يجري؟",
        goldDocId: "ar-d3",
      },
    ],
  },
  {
    language: "en-de",
    scopeId: "scope:p79-en-de",
    docs: [
      {
        docId: "en-de-d1",
        content:
          "Der Zug fährt am Hauptbahnhof von Gleis 7 ab; the train station platform is announced on the board.",
      },
      {
        docId: "en-de-d2",
        content:
          "The station has luggage lockers and a bakery; buses stop outside for easy transfers.",
      },
      {
        docId: "en-de-d3",
        content:
          "Die retention policy verlangt backup snapshots weekly; restore tests run monthly.",
      },
      {
        docId: "en-de-d4",
        content:
          "Die retention policy verlangt backup archives yearly; restore checks run quarterly.",
      },
    ],
    queries: [
      {
        queryId: "en-de-q1",
        query: "Wo fährt der Zug ab, which train station platform is it?",
        goldDocId: "en-de-d1",
      },
      {
        queryId: "en-de-q2",
        query: "Welche retention policy gilt für backup snapshots?",
        goldDocId: "en-de-d3",
      },
    ],
  },
];

describe("p79 ranking and rerank routing engine E2E", () => {
  test("truthful no-reranker routing, real budget forwarding, multilingual scorecard, exact identifiers and zero read writes", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const human: PrincipalKeypair = generateKeypair("human:p79-e2e", "human");
    engine.registerPrincipal(human);

    try {
      const totalChanges = (): number => {
        const row = engine.db
          .prepare("SELECT total_changes() AS n")
          .get<{ n: number | bigint }>();
        return Number(row?.n ?? 0);
      };

      // Positive write control: recordEvidence moves total_changes().
      const controlScope = engine.createScope(
        { name: "p79 write control", kind: "team" },
        human,
      );
      const writesBeforeControl = totalChanges();
      await engine.recordEvidence(
        {
          scopeId: controlScope.id,
          content: "Write control row for the p79 recall zero-write check.",
          cryptoShred: false,
        },
        human,
      );
      expect(totalChanges() - writesBeforeControl).toBeGreaterThan(0);

      // Ingest the multilingual scopes and the code-identifier scope.
      const evidenceToDocId = new Map<string, string>();
      const docIdsByScopeId = new Map<string, string[]>();
      for (const spec of MULTILINGUAL_SPECS) {
        const scope = engine.createScope(
          { id: spec.scopeId, name: `p79 ${spec.language}`, kind: "team" },
          human,
        );
        const docIds: string[] = [];
        for (const doc of spec.docs) {
          const evidenceId = `ev-${doc.docId}`;
          await engine.recordEvidence(
            {
              scopeId: scope.id,
              content: doc.content,
              evidenceId,
              sourceUri: `doc://${doc.docId}`,
              cryptoShred: false,
            },
            human,
          );
          evidenceToDocId.set(evidenceId, doc.docId);
          docIds.push(doc.docId);
        }
        docIdsByScopeId.set(scope.id, docIds);
      }

      const codeScope = engine.createScope(
        { id: "scope:p79-code", name: "p79 code identifiers", kind: "team" },
        human,
      );
      const exactCodeDocId = "code-exact";
      const variantCodeDocId = "code-variant";
      const exactCodeContent =
        "Patch calls billing::LedgerV2.compute_cents and touches v2.4.1/api/orders.ts in the ledger service.";
      const variantCodeContent =
        "Patch calls billing::LedgerV2.computeCents and touches v2.4.1/api/orders.tsx in the ledger service.";
      for (const [docId, content] of [
        [exactCodeDocId, exactCodeContent],
        [variantCodeDocId, variantCodeContent],
        [
          "code-other",
          "Unrelated release notes describe dashboard styling and keyboard shortcuts.",
        ],
      ] as const) {
        const evidenceId = `ev-${docId}`;
        await engine.recordEvidence(
          {
            scopeId: codeScope.id,
            content,
            evidenceId,
            sourceUri: `doc://${docId}`,
            cryptoShred: false,
          },
          human,
        );
        evidenceToDocId.set(evidenceId, docId);
      }

      const writesBeforeRecalls = totalChanges();

      // 1. No reranker: never report `hasNeuralReranker: true` or `gpu`.
      const noReranker = await engine.recall({
        scopeId: MULTILINGUAL_SPECS[0]!.scopeId,
        query: "Wie senkt eine Wärmepumpe den Heizenergieverbrauch im Winter?",
        k: 5,
        explain: true,
      });
      const noRerankerRouting = noReranker.explanation?.adaptiveRouting;
      expect(noRerankerRouting).toBeDefined();
      expect(noRerankerRouting!.hasNeuralReranker).toBe(false);
      expect(noRerankerRouting!.rerankerMode).toBe("none");
      expect(String(noRerankerRouting!.rerankerMode)).not.toBe("gpu");

      // 2. Tight deadline forwards a real numeric budgetMs (never null).
      const tightDeadline = await engine.recall({
        scopeId: MULTILINGUAL_SPECS[0]!.scopeId,
        query: "Welche Heizung verbraucht im Winter fossile Energie?",
        k: 5,
        budget: "low",
        deadlineMs: 200,
        explain: true,
      });
      expect(tightDeadline.status).toBe("ok");
      const tightRouting = tightDeadline.explanation?.adaptiveRouting;
      expect(tightRouting).toBeDefined();
      expect(tightRouting!.budgetMs).not.toBeNull();
      expect(typeof tightRouting!.budgetMs).toBe("number");
      expect(Number.isFinite(tightRouting!.budgetMs)).toBe(true);
      expect(tightRouting!.budgetMs!).toBeGreaterThan(0);
      expect(tightRouting!.budgetMs!).toBeLessThanOrEqual(200);

      // 3. Real-engine multilingual retrieval through the engine scorecard.
      const rows: MultilingualEvalRow[] = [];
      for (const spec of MULTILINGUAL_SPECS) {
        const docIds = docIdsByScopeId.get(spec.scopeId) ?? [];
        for (const querySpec of spec.queries) {
          const response = await engine.recall({
            scopeId: spec.scopeId,
            query: querySpec.query,
            k: 10,
            maxTokens: 4000,
            evidenceOnly: true,
            explain: true,
          });
          const rankedDocIds = response.items
            .filter((item) => item.type === "evidence")
            .map((item) => evidenceToDocId.get(item.id))
            .filter((docId): docId is string => docId !== undefined);
          expect(rankedDocIds.length).toBeGreaterThan(0);

          const controlRanking = [...docIds].sort((left, right) => {
            const leftKey = sha256Hex(`${querySpec.queryId}:${left}`);
            const rightKey = sha256Hex(`${querySpec.queryId}:${right}`);
            return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : left < right ? -1 : 1;
          });

          const candidateNdcg = ndcgAt10(rankedDocIds, querySpec.goldDocId);
          const controlNdcg = ndcgAt10(controlRanking, querySpec.goldDocId);
          rows.push(
            {
              queryId: querySpec.queryId,
              language: spec.language,
              split: "unseen_eval",
              arm: "engine_candidate",
              engineBacked: true,
              ndcgAt10: candidateNdcg,
              recallAt10: recallAt10(rankedDocIds, querySpec.goldDocId),
            },
            {
              queryId: querySpec.queryId,
              language: spec.language,
              split: "unseen_eval",
              arm: "hash_control",
              engineBacked: true,
              ndcgAt10: controlNdcg,
              recallAt10: recallAt10(controlRanking, querySpec.goldDocId),
            },
          );
          expect(candidateNdcg).toBeGreaterThan(0);
        }
      }
      const scorecard = evaluateMultilingualEngineScorecard(rows);
      expect(scorecard.valid).toBe(true);
      expect(scorecard.tokenizerOnlyRejected).toBe(false);
      expect(scorecard.contaminatedSplitDetected).toBe(false);
      expect(scorecard.issues).toEqual([]);
      expect(Object.keys(scorecard.languages)).toEqual(["ar", "de", "en-de", "ja"]);
      for (const language of ["ar", "de", "en-de", "ja"]) {
        expect(scorecard.languages[language]!.queryCount).toBe(2);
      }
      expect(scorecard.overallCandidateNdcgAt10).toBeGreaterThan(
        scorecard.overallHashControlNdcgAt10,
      );

      // 4. Exact code identifier preservation through scoring and recall.
      const codeQuery =
        "Fix billing::LedgerV2.compute_cents in v2.4.1/api/orders.ts";
      expect(extractExactCodeIdentifiers(codeQuery)).toEqual([
        "billing::LedgerV2.compute_cents",
        "v2.4.1/api/orders.ts",
      ]);
      const score = scoreExactCodeIdentifierPreservation(
        codeQuery,
        exactCodeContent,
      );
      expect(score.exactMatchRatio).toBe(1);
      expect(score.versionedPathsMatched).toContain("v2.4.1/api/orders.ts");

      const codeRecall = await engine.recall({
        scopeId: codeScope.id,
        query: codeQuery,
        k: 3,
        maxTokens: 2000,
        evidenceOnly: true,
        explain: true,
      });
      const codeRankedDocIds = codeRecall.items
        .filter((item) => item.type === "evidence")
        .map((item) => evidenceToDocId.get(item.id))
        .filter((docId): docId is string => docId !== undefined);
      expect(codeRankedDocIds[0]).toBe(exactCodeDocId);
      const topCodeItem = codeRecall.items.find(
        (item) => evidenceToDocId.get(item.id) === exactCodeDocId,
      );
      expect(topCodeItem).toBeDefined();
      expect(topCodeItem!.content).toContain("billing::LedgerV2.compute_cents");
      expect(topCodeItem!.content).toContain("v2.4.1/api/orders.ts");

      // 5. Zero SQLite writes across every recall above.
      expect(totalChanges() - writesBeforeRecalls).toBe(0);

      // 6. A real reranker consults bounded routing with the remaining budget.
      const rerankerEngine = new CortexEngine({
        dbPath: ":memory:",
        now: () => NOW,
        reranker: new CpuCrossFeatureReranker(),
      });
      try {
        const rerankerHuman = generateKeypair("human:p79-e2e-rerank", "human");
        rerankerEngine.registerPrincipal(rerankerHuman);
        const rerankerScope = rerankerEngine.createScope(
          { id: "scope:p79-rerank", name: "p79 rerank", kind: "team" },
          rerankerHuman,
        );
        for (const content of [
          "The retention policy keeps weekly backup snapshots for one year.",
          "The retention policy keeps monthly backup archives for seven years.",
          "Dashboard shortcuts change with the keyboard layout.",
        ]) {
          await rerankerEngine.recordEvidence(
            { scopeId: rerankerScope.id, content, cryptoShred: false },
            rerankerHuman,
          );
        }
        const routed = await rerankerEngine.recall({
          scopeId: rerankerScope.id,
          query: "Which retention policy keeps weekly backup snapshots?",
          k: 3,
          rerank: true,
          budget: "low",
          deadlineMs: 400,
          explain: true,
        });
        expect(routed.status).toBe("ok");
        const routedDiag = routed.explanation?.adaptiveRouting;
        expect(routedDiag).toBeDefined();
        expect(routedDiag!.rerankerMode).toBe("cpu");
        expect(routedDiag!.hasNeuralReranker).toBe(false);
        expect(routedDiag!.boundedRerankRoute).toBeDefined();
        expect(typeof routedDiag!.boundedRerankRoute!.effectiveBudgetMs).toBe("number");
        expect(Number.isFinite(routedDiag!.boundedRerankRoute!.effectiveBudgetMs)).toBe(true);
      } finally {
        rerankerEngine.close();
      }
    } finally {
      engine.close();
    }
  });
});
