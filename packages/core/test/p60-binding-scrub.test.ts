/**
 * Wave 60 §7 — projected `explicit_decision_binding` rows are scrubbed
 * atomically when their target belief is retracted, superseded or deleted,
 * so the raw projection snapshot and digests are byte-identical across
 * `rebuildFromEvidence()`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { projectCodeGraphToRows } from "../../parsers/src/p60-symbol-projection.ts";
import { extractCodeGraph as extractGraph } from "../../parsers/src/code-graph.ts";
import { canonicalize, generateKeypair, sha256Hex } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  listProjectedEdges,
  projectedEdgeSetDigest,
  projectedProjectionDigest,
  snapshotProjectedProjection,
  type ProjectedProjectionSnapshot,
} from "../src/p60-edge-projection.ts";

const NOW = 1_770_000_000_000;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

async function setup() {
  const engine = new CortexEngine({ now: () => NOW });
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:p60-bind-scrub", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: "scope:p60-bind-scrub", name: "p60 bind scrub", kind: "team" },
    human,
  );
  return { engine, human, scopeId: scope.id };
}

function projectedCodeGraphFor(
  scopeId: string,
  source: string,
  filePath: string,
  evidenceId: string,
  revision: string,
): Record<string, unknown> {
  const extraction = extractGraph(source, filePath);
  const projection = projectCodeGraphToRows(extractGraph(source, filePath), {
    scopeId,
    evidenceId,
    filePath,
    gitRevision: revision,
    contentHash: sha256Hex(source),
    source,
    knownFiles: [filePath],
  });
  return {
    filePath,
    language: "typescript",
    symbols: projection.entities
      .filter((entity) => entity.entityKind === "symbol")
      .map((entity) => ({
        id: entity.entityKey,
        name: entity.qualifiedName,
        kind: entity.symbolKind ?? "symbol",
        ...(entity.exported !== undefined ? { exported: entity.exported } : {}),
        filePath: entity.filePath,
        startLine: entity.startLine,
        endLine: entity.endLine,
        ...(entity.signature !== undefined ? { signature: entity.signature } : {}),
      })),
    imports: extraction.imports.map((entry) => ({
      specifier: entry.specifier,
      symbols: [...entry.symbols],
      line: entry.line,
      isRelative: entry.isRelative,
    })),
    edges: projection.edges.map((edge) => ({
      fromSymbol: edge.fromKey,
      toSymbol: edge.toKey,
      predicate: edge.predicate,
      filePath: edge.filePath,
      gitRevision: edge.gitRevision,
      startLine: edge.startLine,
      endLine: edge.endLine,
      quote: edge.quote,
      resolution: edge.resolutionStatus === "resolved" ? "resolved" : "unresolved_candidate",
      resolutionReason: edge.resolutionReason,
    })),
    warnings: [...extraction.warnings],
  };
}

function rawBindingRows(
  snapshot: ProjectedProjectionSnapshot,
  beliefId: string,
): Array<Record<string, unknown>> {
  return snapshot.edges.filter(
    (edge) =>
      edge.edge_class === "explicit_decision_binding" && edge.target_belief_id === beliefId,
  );
}

async function recordCode(
  engine: CortexEngine,
  human: ReturnType<typeof generateKeypair>,
  scopeId: string,
  evidenceId: string,
  source: string,
  filePath: string,
  revision: string,
) {
  return engine.recordEvidence(
    {
      scopeId,
      evidenceId,
      content: source,
      sourceUri: `git://p60-bind-scrub/${filePath}`,
      sourceClass: "git_commit",
      cryptoShred: false,
      recordedAt: NOW,
      metadata: {
        feeder: "git",
        gitPath: filePath,
        gitCommit: revision,
        projectedCodeGraph: projectedCodeGraphFor(
          scopeId,
          source,
          filePath,
          `pending:${filePath}`,
          revision,
        ),
      },
    },
    human,
  );
}

describe("p60 explicit binding atomic belief scrub", () => {
  test("forget(v1) scrubs the binding and raw snapshot/digests are byte-identical across rebuild", async () => {
    const { engine, human, scopeId } = await setup();
    const filePath = "src/exporter.ts";
    const sourceV1 =
      "export function legacyExporter(): number {\n  return 1;\n}\n";
    const sourceV2 =
      "export function legacyExporter(): number {\n  return 2;\n}\n";
    const symbolNodeId = "code:symbol:src/exporter.ts#legacyExporter";

    const v1 = await recordCode(engine, human, scopeId, "ev:v1", sourceV1, filePath, "rev-1");
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "duration.legacy_exporter",
        content: "The legacy exporter may emit seconds during the compatibility window.",
        derivedFrom: [v1.id],
        quotes: ["export function legacyExporter"],
      },
      human,
    );
    const grounding = await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev:grounding",
        content: "legacyExporter is governed by the approved compatibility exception.",
        sourceUri: "upload://p60-bind-scrub/grounding",
        sourceClass: "operator_note",
        cryptoShred: false,
        recordedAt: NOW + 1,
        metadata: {
          groundedCitations: [{ symbolNodeId, beliefId: belief.id }],
        },
      },
      human,
    );

    const initial = snapshotProjectedProjection(engine.db, scopeId);
    expect(rawBindingRows(initial, belief.id)).toHaveLength(1);
    expect(
      listProjectedEdges(engine.db, {
        scopeId,
        edgeClass: "explicit_decision_binding",
      }),
    ).toHaveLength(1);

    engine.forget({ evidenceId: v1.id, reason: "p60 probe edit" }, human);

    // Raw projection table has zero stale binding rows immediately after commit.
    const afterForget = snapshotProjectedProjection(engine.db, scopeId);
    expect(rawBindingRows(afterForget, belief.id)).toEqual([]);
    expect(
      afterForget.edges.filter(
        (edge) =>
          edge.edge_class === "explicit_decision_binding" &&
          edge.evidence_id === grounding.id,
      ),
    ).toEqual([]);
    expect(afterForget.edges.some((edge) => edge.edge_class === "explicit_decision_binding")).toBe(
      false,
    );

    await recordCode(engine, human, scopeId, "ev:v2", sourceV2, filePath, "rev-2");
    expect(
      rawBindingRows(snapshotProjectedProjection(engine.db, scopeId), belief.id),
    ).toEqual([]);

    const before = snapshotProjectedProjection(engine.db, scopeId);
    const beforeEdgesDigest = projectedEdgeSetDigest(engine.db, scopeId);
    const beforeDigest = projectedProjectionDigest(engine.db, scopeId);
    expect(before.edges.some((edge) => edge.edge_class === "typed_code")).toBe(true);

    await engine.rebuildFromEvidence(scopeId, human);

    const after = snapshotProjectedProjection(engine.db, scopeId);
    expect(canonicalize(after)).toBe(canonicalize(before));
    expect(projectedEdgeSetDigest(engine.db, scopeId)).toBe(beforeEdgesDigest);
    expect(projectedProjectionDigest(engine.db, scopeId)).toBe(beforeDigest);
    expect(after.edges).toHaveLength(before.edges.length);
    expect(rawBindingRows(after, belief.id)).toEqual([]);
  });

  test("direct belief forget and belief supersession also scrub their bindings", async () => {
    const filePath = "src/policy.ts";
    const source = `export function policySymbol(): number {\n  return 4;\n}\n`;
    const symbolNodeId = "code:symbol:src/policy.ts#policySymbol";

    // Direct forget(beliefId).
    {
      const { engine, human, scopeId } = await setup();
      const code = await recordCode(engine, human, scopeId, "ev:code", source, filePath, "rev-1");
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "duration.policy",
          content: "Policy symbol returns four.",
          derivedFrom: [code.id],
          quotes: ["return 4;"],
        },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId,
          evidenceId: "ev:ground",
          content: "policySymbol is governed by the policy belief.",
          sourceUri: "upload://p60-bind-scrub/policy-ground",
          sourceClass: "operator_note",
          cryptoShred: false,
          recordedAt: NOW + 1,
          metadata: {
            groundedCitations: [{ symbolNodeId, beliefId: belief.id }],
          },
        },
        human,
      );
      expect(
        rawBindingRows(snapshotProjectedProjection(engine.db, scopeId), belief.id),
      ).toHaveLength(1);

      engine.forget({ beliefId: belief.id, reason: "direct belief forget" }, human);
      expect(
        rawBindingRows(snapshotProjectedProjection(engine.db, scopeId), belief.id),
      ).toEqual([]);
    }

    // Belief supersession via assertBelief({ operation: "supersede" }).
    {
      const { engine, human, scopeId } = await setup();
      const code = await recordCode(engine, human, scopeId, "ev:code", source, filePath, "rev-1");
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "duration.policy",
          content: "Policy symbol returns four.",
          derivedFrom: [code.id],
          quotes: ["return 4;"],
        },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId,
          evidenceId: "ev:ground",
          content: "policySymbol is governed by the policy belief.",
          sourceUri: "upload://p60-bind-scrub/policy-ground",
          sourceClass: "operator_note",
          cryptoShred: false,
          recordedAt: NOW + 1,
          metadata: {
            groundedCitations: [{ symbolNodeId, beliefId: belief.id }],
          },
        },
        human,
      );
      expect(
        rawBindingRows(snapshotProjectedProjection(engine.db, scopeId), belief.id),
      ).toHaveLength(1);

      await engine.assertBelief(
        {
          scopeId,
          operation: "supersede",
          kind: "fact",
          claimKey: "duration.policy",
          content: "Policy symbol returns five.",
          derivedFrom: [code.id],
          validAt: NOW + 10,
          quotes: ["return 4;"],
        },
        human,
      );
      expect(
        rawBindingRows(snapshotProjectedProjection(engine.db, scopeId), belief.id),
      ).toEqual([]);
    }
  });
});
