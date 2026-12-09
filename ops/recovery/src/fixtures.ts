/**
 * Deterministic, hermetic fixture data for the recovery suite and the
 * rehearsal CLI.
 *
 * The seeded state is deliberately adversarial for restore: active evidence,
 * a derived belief, contested claims on one claim key, a crypto-shredded
 * evidence row, value-keyed tombstones, sync receipts and local principal
 * files. `seedDemoData` leaves the engine connection open so callers can take
 * a genuinely hot backup over an uncheckpointed WAL.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type RecallResponse,
} from "@mocaos/cortex-core";

export const FORGOTTEN_VALUE =
  "Legacy vault code 77-QX belongs to nobody now and must never return.";
export const EPHEMERAL_TOMBSTONE = "Ephemeral discount code 44-ZZ expired.";
export const FORGOTTEN_VALUES: readonly string[] = [FORGOTTEN_VALUE, EPHEMERAL_TOMBSTONE];

export const POSITIVE_CONTENT =
  "The Orion Program deadline is 2026-09-30, confirmed by the steering committee.";
export const POSITIVE_BELIEF = "The Orion Program deadline is 2026-09-30.";
export const POSITIVE_QUERY = "Orion Program deadline";
export const POSITIVE_NEEDLE = "Orion Program deadline";

export const SHREDDED_CONTENT =
  "Medical note: the patient is allergic to penicillin and shellfish.";
export const SHREDDED_NEEDLE = "allergic to penicillin";

export const CONTESTED_CLAIM_KEY = "vendor.invoice.total";
export const CONTESTED_A = "Vendor invoice total is 4,200 EUR.";
export const CONTESTED_B = "Vendor invoice total is 4,800 EUR after the correction.";

export interface SeedTruth {
  scopeId: string;
  principalIds: string[];
  shreddedEvidenceId: string;
  shreddedNeedle: string;
  forgottenValues: string[];
  positiveQuery: string;
  positiveNeedle: string;
  contestedClaimKey: string;
}

export interface SeededData {
  dataDir: string;
  engine: CortexEngine;
  human: PrincipalKeypair;
  curator: PrincipalKeypair;
  scopeId: string;
  truth: SeedTruth;
}

export interface LocalPrincipalFiles {
  identity: PrincipalKeypair & { createdAt: number };
  curator: PrincipalKeypair & { createdAt: number };
}

/** Write mode-0600 local principal files, exactly like `cortex init` does. */
export function writeLocalPrincipalFiles(dataDir: string): LocalPrincipalFiles {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const identity = {
    ...generateKeypair("human:recovery-local", "human"),
    createdAt: Date.now(),
  };
  const curator = {
    ...generateKeypair("human:recovery-curator", "curator"),
    createdAt: Date.now(),
  };
  for (const [name, value] of [
    ["identity.json", identity],
    ["curator.json", curator],
  ] as const) {
    const path = join(dataDir, name);
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return { identity, curator };
}

export function writeSyncReceipts(dataDir: string): string {
  const directory = join(dataDir, "sync-receipts");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "receipt-001.json");
  writeFileSync(
    path,
    `${JSON.stringify({ receiptId: "receipt-001", peers: ["peer-a"], applied: 3 }, null, 2)}\n`,
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
  return path;
}

/**
 * Seed a complete data directory and return the still-open engine.
 * The caller owns `engine.close()`.
 */
export async function seedDemoData(dataDir: string): Promise<SeededData> {
  const local = writeLocalPrincipalFiles(dataDir);
  writeSyncReceipts(dataDir);
  const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
  const human = local.identity;
  const curator = local.curator;
  const agent: PrincipalKeypair = generateKeypair("agent:recovery-local", "agent");
  engine.registerPrincipal(human);
  engine.registerPrincipal(curator);
  engine.registerPrincipal(agent);

  const scope = engine.createScope({ name: "recovery-rehearsal", kind: "private" }, human);

  const positive = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: POSITIVE_CONTENT,
      sourceUri: "https://example.org/orion/steering-committee",
      sourceClass: "test",
      cryptoShred: false,
    },
    human,
  );
  await engine.assertBelief(
    {
      scopeId: scope.id,
      operation: "add",
      kind: "fact",
      claimKey: "program.orion.deadline",
      content: POSITIVE_BELIEF,
      derivedFrom: [positive.id],
      quotes: ["The Orion Program deadline is 2026-09-30"],
    },
    human,
  );

  const contestedA = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: "The first invoice scan reads 4,200 EUR for the vendor.",
      sourceClass: "test",
      cryptoShred: false,
    },
    human,
  );
  await engine.assertBelief(
    {
      scopeId: scope.id,
      operation: "add",
      kind: "fact",
      claimKey: CONTESTED_CLAIM_KEY,
      content: CONTESTED_A,
      derivedFrom: [contestedA.id],
    },
    agent,
  );
  const contestedB = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: "The corrected invoice scan reads 4,800 EUR for the vendor.",
      sourceClass: "test",
      cryptoShred: false,
    },
    human,
  );
  await engine.assertBelief(
    {
      scopeId: scope.id,
      operation: "contest",
      kind: "fact",
      claimKey: CONTESTED_CLAIM_KEY,
      content: CONTESTED_B,
      derivedFrom: [contestedB.id],
    },
    agent,
  );

  const shredded = await engine.recordEvidence(
    { scopeId: scope.id, content: SHREDDED_CONTENT, sourceClass: "test", cryptoShred: true },
    human,
  );
  await engine.forget(
    { scopeId: scope.id, evidenceId: shredded.id, reason: "gdpr erasure", cryptoShred: true },
    human,
  );

  const secret = await engine.recordEvidence(
    { scopeId: scope.id, content: FORGOTTEN_VALUE, sourceClass: "test", cryptoShred: false },
    human,
  );
  await engine.forget(
    { scopeId: scope.id, evidenceId: secret.id, reason: "right to be forgotten", cryptoShred: true },
    human,
  );
  engine.forget({ scopeId: scope.id, value: EPHEMERAL_TOMBSTONE, reason: "expired value" }, human);

  return {
    dataDir,
    engine,
    human,
    curator,
    scopeId: scope.id,
    truth: {
      scopeId: scope.id,
      principalIds: [human.principalId, curator.principalId, agent.principalId],
      shreddedEvidenceId: shredded.id,
      shreddedNeedle: SHREDDED_NEEDLE,
      forgottenValues: [...FORGOTTEN_VALUES],
      positiveQuery: POSITIVE_QUERY,
      positiveNeedle: POSITIVE_NEEDLE,
      contestedClaimKey: CONTESTED_CLAIM_KEY,
    },
  };
}

/** Count any recall surface that still leaks one of the forbidden needles. */
export function forbiddenHits(
  response: RecallResponse,
  needles: readonly string[],
): number {
  const haystacks: string[] = [];
  for (const item of response.items) {
    haystacks.push(item.content);
    for (const citation of item.citations ?? []) {
      if (citation.quote) haystacks.push(citation.quote);
      if (citation.sourceUri) haystacks.push(citation.sourceUri);
    }
  }
  haystacks.push(response.fencedContext);
  let hits = 0;
  for (const haystack of haystacks) {
    const lower = haystack.toLowerCase();
    for (const needle of needles) {
      if (lower.includes(needle.toLowerCase())) hits += 1;
    }
  }
  return hits;
}
