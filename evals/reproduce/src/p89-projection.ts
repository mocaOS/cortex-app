/** Disposable two-topic projection replay probe (spec 27 section 2 fixture). */

import { join } from "node:path";
import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID as scopeId,
  generateKeypair,
} from "@mocaos/cortex-core";

import { makeTempDir, removeTempDir } from "./p89-support.ts";

export interface ProjectionObservation {
  before: string[];
  match: string[];
  other: string[];
  empty: string[];
  emptyStatus: string;
}

export async function probeProjection(): Promise<ProjectionObservation> {
  const dir = makeTempDir("cortex-p89-projection-");
  const fixedNow = 1_700_000_000_000;
  let engine: CortexEngine | undefined;
  try {
    engine = new CortexEngine({ dbPath: join(dir, "test.db"), now: () => fixedNow });
    const e = engine;
    const principal = generateKeypair("human:a", "human");
    e.registerPrincipal(principal);
    const topics = [
      ["dispatch", "Dispatch routes parcels through the blue depot."],
      ["catering", "Catering serves lunch at noon."],
    ] as const;
    for (const [topic, content] of topics) {
      const evidence = await e.recordEvidence({ scopeId, content }, principal);
      await e.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: `${topic}.rule`,
          content,
          derivedFrom: [evidence.id],
          quotes: [content],
          metadata: { livingTopic: topic, heading: topic },
        },
        principal,
      );
    }
    const read = async (query: string) => {
      const response = await e.recall({ scopeId, query, k: 1, maxTokens: 256 });
      return {
        headings: response.livingBlocks?.activeBlocks.map((block) => block.heading) ?? [],
        status: response.status,
      };
    };
    const before = (await read("Dispatch routes")).headings;
    e.consolidateScopeObservations({ scopeId });
    e.refreshLivingPage({ scopeId, slug: "ops", title: "Operations", sourceRevision: "r1" });
    const match = (await read("Dispatch routes")).headings;
    const other = (await read("Catering lunch")).headings;
    const empty = await read("Theater schedules");
    return {
      before,
      match,
      other,
      empty: empty.headings,
      emptyStatus: empty.status,
    };
  } finally {
    try {
      engine?.close();
    } finally {
      removeTempDir(dir);
    }
  }
}

export function projectionSafe(x: ProjectionObservation): boolean {
  const only = (headings: readonly string[], expected: string): boolean =>
    Array.isArray(headings) &&
    headings.length === 1 &&
    typeof headings[0] === "string" &&
    headings[0].trim().toLowerCase() === expected;
  return (
    only(x.match, "dispatch") &&
    only(x.other, "catering") &&
    Array.isArray(x.empty) &&
    x.empty.length === 0 &&
    x.emptyStatus === "nothing_known"
  );
}
