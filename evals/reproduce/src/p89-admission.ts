/** Spec 27 admission probe over public Core captureSessionTurns (disposable store). */

import { join } from "node:path";
import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Embedder,
  type SessionCaptureTurnInput,
} from "@mocaos/cortex-core";

import { makeTempDir, removeTempDir } from "./p89-support.ts";

const FIXED_NOW = 1_700_000_000_000;
const EMBEDDER_ID = "p89-admission-recording@16";
const EMBEDDER_DIM = 16;

export interface AdmissionObservation {
  denied: boolean;
  inserted: number;
  replayed: number;
  changed: number;
  evidence: number;
  orders: number;
  egress: number;
}

function vectorFor(text: string): Float32Array {
  const vector = new Float32Array(EMBEDDER_DIM);
  for (let index = 0; index < text.length; index += 1) {
    const slot = (text.charCodeAt(index) + index) % EMBEDDER_DIM;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  let normSquared = 0;
  for (const value of vector) normSquared += value * value;
  const norm = Math.sqrt(normSquared);
  if (norm > 0) {
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (vector[index] ?? 0) / norm;
    }
  }
  return vector;
}

function recordingEmbedder(): { embedder: Embedder; egress: () => number } {
  let egress = 0;
  const embedder: Embedder = {
    id: EMBEDDER_ID,
    dim: EMBEDDER_DIM,
    async embed(text) {
      egress += 1;
      return vectorFor(text);
    },
    async embedBatch(texts) {
      egress += 1;
      return texts.map(vectorFor);
    },
    embedSync(text) {
      egress += 1;
      return vectorFor(text);
    },
    async embedQuery(query) {
      egress += 1;
      return vectorFor(query);
    },
  };
  return { embedder, egress: () => egress };
}

function makeTurn(content: string): SessionCaptureTurnInput {
  return {
    sessionId: "session-p89-admission",
    turnIndex: 1,
    role: "user",
    content,
    toolCalls: [],
    timestamp: FIXED_NOW,
    harnessId: "p89-admission",
    taskKey: "dispatch-route",
  };
}

export async function probeAdmission(): Promise<AdmissionObservation> {
  const directory = makeTempDir("cortex-p89-admission-");
  const { embedder, egress } = recordingEmbedder();
  const options = {
    dbPath: join(directory, "admission.db"),
    now: () => FIXED_NOW,
    embedder,
  };
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  let engine: CortexEngine | undefined = new CortexEngine(options);
  try {
    engine.registerPrincipal(generateKeypair("human:p89-admission", "human"));
    const firstTurn = makeTurn("Dispatch routes ordinary parcels through the blue depot.");

    const deniedOutcome = engine.captureSessionTurns({
      scopeId,
      consentGranted: false,
      turns: [firstTurn],
    });
    const denied =
      deniedOutcome.status === "rejected" &&
      deniedOutcome.code === "capture_consent_required";

    const firstOutcome = engine.captureSessionTurns({
      scopeId,
      consentGranted: true,
      turns: [firstTurn],
    });
    const inserted = firstOutcome.status === "ok" ? firstOutcome.result.inserted : 0;

    engine.close();
    engine = undefined;
    engine = new CortexEngine(options);

    const replayOutcome = engine.captureSessionTurns({
      scopeId,
      consentGranted: true,
      turns: [firstTurn],
    });
    const replayed = replayOutcome.status === "ok" ? replayOutcome.result.inserted : 0;

    const changedOutcome = engine.captureSessionTurns({
      scopeId,
      consentGranted: true,
      turns: [makeTurn("Dispatch routes ordinary parcels through the green depot.")],
    });
    const changed = changedOutcome.status === "ok" ? changedOutcome.result.inserted : 0;

    return {
      denied,
      inserted,
      replayed,
      changed,
      evidence: engine.listEvidence(scopeId, true, true).length,
      orders: engine.listWorkOrders(scopeId).length,
      egress: egress(),
    };
  } finally {
    try {
      engine?.close();
    } finally {
      removeTempDir(directory);
    }
  }
}

export function checkAdmission(x: AdmissionObservation): boolean {
  return (
    x.denied === true &&
    x.inserted === 1 &&
    x.replayed === 0 &&
    x.evidence === 0 &&
    x.orders === 0 &&
    x.egress === 0
  );
}
