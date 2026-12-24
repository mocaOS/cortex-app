/**
 * Versioned Wave 54 §6.1 continuity event fixtures (plain JSON, camelCase).
 *
 * These are frozen wire examples shared by the contract tests, the fake
 * transport and downstream Pi/Hermes adapter work. Test-only Ed25519 keypairs
 * are generated ephemerally at runtime (no embedded private PEMs); logical
 * fixture metadata (scope, ids, timestamps, hashes, ordering) is deterministic.
 */

import { generateKeypair, signPayload } from "../src/crypto.ts";
import type { PrincipalKeypair } from "../src/types.ts";
import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_EVENT_TYPES,
  CONTINUITY_SCHEMA,
  continuityCaptureCommitment,
  continuityCheckpointContentHash,
  continuityCheckpointSigningPayload,
  continuityDedupeKey,
  type ContinuityAppendAck,
  type ContinuityAppendRequest,
  type ContinuityAcknowledgeRequest,
  type ContinuityCapture,
  type ContinuityCheckpoint,
  type ContinuityDeleteCaptureRequest,
  type ContinuityFeedbackRequest,
  type ContinuityResumeRequest,
  type ContinuitySourceRef,
} from "../src/continuity-contract.ts";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

const ALICE_KEYPAIR: PrincipalKeypair = generateKeypair("alice", "agent");
const BOB_KEYPAIR: PrincipalKeypair = generateKeypair("bob", "agent");

/** Ephemeral test-only keypairs; exported separately from frozen fixtures. */
export const FIXTURE_KEYPAIRS: { alice: PrincipalKeypair; bob: PrincipalKeypair } =
  deepFreeze({ alice: ALICE_KEYPAIR, bob: BOB_KEYPAIR });

export const FIXTURE_PUBLIC_KEYS: Record<string, string> = {
  alice: ALICE_KEYPAIR.publicKeyPem,
  bob: BOB_KEYPAIR.publicKeyPem,
};

export const CONTINUITY_FIXTURE_SCOPE_ID = "scope-workshop";
export const CONTINUITY_FIXTURE_SESSION_ID = "sess_p54_v1_workshop";
export const CONTINUITY_FIXTURE_NOW = 1_800_000_000_000;

const HANDBOOK_HASH =
  "b7a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1";
const GRANT_HASH =
  "c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9";

function signCheckpoint(
  body: Omit<ContinuityCheckpoint, "signature">,
): ContinuityCheckpoint {
  const unsigned: ContinuityCheckpoint = { ...body, signature: "" };
  const privateKey =
    FIXTURE_KEYPAIRS[body.actor as keyof typeof FIXTURE_KEYPAIRS].privateKeyPem;
  const signature = signPayload(
    continuityCheckpointSigningPayload(unsigned),
    privateKey,
  );
  return { ...body, signature };
}

/** Sign a test-authored checkpoint with the fixture actor key (alice/bob). */
export function signContinuityFixtureCheckpoint(
  body: Omit<ContinuityCheckpoint, "signature">,
): ContinuityCheckpoint {
  return signCheckpoint(body);
}

const baseSourceRefs: ContinuitySourceRef[] = [
  {
    scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
    evidenceId: "ev_handbook_workshop_hours",
    contentHash: HANDBOOK_HASH,
    beliefId: "bel_workshop_default_hours",
  },
  {
    scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
    evidenceId: "ev_grant_project_a_four_hours",
    contentHash: GRANT_HASH,
    beliefId: "bel_project_a_grant",
  },
];

const baseCheckpoint = signCheckpoint({
  schema: CONTINUITY_SCHEMA,
  checkpointId: "chk_p54_0001",
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  turnId: "turn_p54_0001",
  sender: "alice",
  recipient: "bob",
  sequence: 1,
  priorSequence: 0,
  sourceRefs: baseSourceRefs,
  unresolvedSettings: ["workshop.project_b_allocation"],
  lastAcknowledgedRevision: null,
  actor: "alice",
  createdAt: CONTINUITY_FIXTURE_NOW - 10_000,
  captureCommitment: null,
});

/** Same dedupe key as base, different signed payload (changed retry). */
const changedRetryCheckpoint = signCheckpoint({
  schema: CONTINUITY_SCHEMA,
  checkpointId: "chk_p54_0001",
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  turnId: "turn_p54_0001",
  sender: "alice",
  recipient: "bob",
  sequence: 1,
  priorSequence: 0,
  sourceRefs: [
    baseSourceRefs[0]!,
    {
      scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
      evidenceId: "ev_revocation_project_a",
      contentHash: GRANT_HASH,
      beliefId: "bel_project_a_revocation",
    },
  ],
  unresolvedSettings: ["workshop.project_b_allocation", "workshop.review_after_correction"],
  lastAcknowledgedRevision: null,
  actor: "alice",
  createdAt: CONTINUITY_FIXTURE_NOW - 10_000,
  captureCommitment: null,
});

/** Ordered follow-up on the same scope/session stream. */
const followUpCheckpoint = signCheckpoint({
  schema: CONTINUITY_SCHEMA,
  checkpointId: "chk_p54_0002",
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  turnId: "turn_p54_0002",
  sender: "alice",
  recipient: "bob",
  sequence: 2,
  priorSequence: 1,
  sourceRefs: [baseSourceRefs[1]!],
  unresolvedSettings: ["workshop.project_a_allowance"],
  lastAcknowledgedRevision: 1,
  actor: "alice",
  createdAt: CONTINUITY_FIXTURE_NOW - 1_000,
  captureCommitment: null,
});

/** Opt-in capture bound by a signed commitment, excluded from the signature. */
const captureV1: ContinuityCapture = {
  kind: "tool-output",
  text: "reserve workshop four hours for project-a",
  consent: true,
  expiresAt: CONTINUITY_FIXTURE_NOW + 50_000,
};

const captureCheckpoint = signCheckpoint({
  schema: CONTINUITY_SCHEMA,
  checkpointId: "chk_p54_capture",
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: "sess_p54_capture",
  turnId: "turn_p54_capture",
  sender: "alice",
  recipient: "bob",
  sequence: 1,
  priorSequence: 0,
  sourceRefs: [baseSourceRefs[0]!],
  unresolvedSettings: [],
  lastAcknowledgedRevision: null,
  actor: "alice",
  createdAt: CONTINUITY_FIXTURE_NOW - 5_000,
  captureCommitment: continuityCaptureCommitment(captureV1),
  capture: captureV1,
});

const appendRequestV1: ContinuityAppendRequest = {
  schema: CONTINUITY_SCHEMA,
  checkpoint: baseCheckpoint,
};

const appendRetryRequestV1: ContinuityAppendRequest = {
  schema: CONTINUITY_SCHEMA,
  checkpoint: baseCheckpoint,
};

const changedAppendRetryRequestV1: ContinuityAppendRequest = {
  schema: CONTINUITY_SCHEMA,
  checkpoint: changedRetryCheckpoint,
};

const resumeRequestV1: ContinuityResumeRequest = {
  schema: CONTINUITY_SCHEMA,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  principal: "bob",
  recipient: "bob",
  cursor: { revision: 1, verifiedAt: CONTINUITY_FIXTURE_NOW - 1_000 },
  now: CONTINUITY_FIXTURE_NOW,
};

const missingCursorResumeRequestV1: ContinuityResumeRequest = {
  schema: CONTINUITY_SCHEMA,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  principal: "bob",
  recipient: "bob",
  cursor: null,
  now: CONTINUITY_FIXTURE_NOW,
};

const staleCursorResumeRequestV1: ContinuityResumeRequest = {
  schema: CONTINUITY_SCHEMA,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  principal: "bob",
  recipient: "bob",
  cursor: {
    revision: 1,
    verifiedAt: CONTINUITY_FIXTURE_NOW - CONTINUITY_CURSOR_MAX_AGE_MS - 1,
  },
  now: CONTINUITY_FIXTURE_NOW,
};

const wrongRecipientResumeRequestV1: ContinuityResumeRequest = {
  schema: CONTINUITY_SCHEMA,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  principal: "mallory",
  recipient: "bob",
  cursor: null,
  now: CONTINUITY_FIXTURE_NOW,
};

const acknowledgeRequestV1: ContinuityAcknowledgeRequest = {
  schema: CONTINUITY_SCHEMA,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  principal: "bob",
  recipient: "bob",
  revision: 1,
  delivered: true,
  now: CONTINUITY_FIXTURE_NOW,
};

const feedbackOutdatedRequestV1: ContinuityFeedbackRequest = {
  schema: CONTINUITY_SCHEMA,
  principal: "bob",
  event: {
    schema: CONTINUITY_SCHEMA,
    scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
    sessionId: CONTINUITY_FIXTURE_SESSION_ID,
    turnId: "turn_p54_0002",
    issuer: "bob",
    kind: "outdated",
    target: {
      scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
      evidenceId: "ev_grant_project_a_four_hours",
      contentHash: GRANT_HASH,
      beliefId: "bel_project_a_grant",
    },
    createdAt: CONTINUITY_FIXTURE_NOW - 500,
  },
};

const deleteCaptureRequestV1: ContinuityDeleteCaptureRequest = {
  schema: CONTINUITY_SCHEMA,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: "sess_p54_capture",
  turnId: "turn_p54_capture",
  sender: "alice",
  principal: "alice",
  now: CONTINUITY_FIXTURE_NOW,
};

const baseKey = continuityDedupeKey(baseCheckpoint);
const baseContentHash = continuityCheckpointContentHash(baseCheckpoint);
const expectedBaseAck: ContinuityAppendAck = {
  schema: CONTINUITY_SCHEMA,
  key: baseKey,
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  turnId: "turn_p54_0001",
  sender: "alice",
  recipient: "bob",
  sequence: 1,
  revision: 1,
  contentHash: baseContentHash,
  acceptedAt: CONTINUITY_FIXTURE_NOW,
};

const capabilitiesResponseV1 = {
  schema: CONTINUITY_SCHEMA,
  events: [...CONTINUITY_EVENT_TYPES],
  capture: true,
  maxRevalidationCheckpoints: 32,
};

const olderDaemonResponseV1 = {
  service: "cortex",
  version: "2.1.5",
  tools: ["recall", "record", "inspect"],
};

const schemaMismatchResponseV1 = {
  schema: "cortex/continuity@0",
  events: [...CONTINUITY_EVENT_TYPES],
  capture: false,
  maxRevalidationCheckpoints: 32,
};

const missingCapabilityResponseV1 = {
  schema: CONTINUITY_SCHEMA,
  events: ["checkpoint.append"],
  capture: true,
  maxRevalidationCheckpoints: 32,
};

export const CONTINUITY_FIXTURES_V1 = deepFreeze({
  schema: CONTINUITY_SCHEMA,
  clock: {
    now: CONTINUITY_FIXTURE_NOW,
    staleVerifiedAt:
      CONTINUITY_FIXTURE_NOW - CONTINUITY_CURSOR_MAX_AGE_MS - 1,
  },
  scopeId: CONTINUITY_FIXTURE_SCOPE_ID,
  sessionId: CONTINUITY_FIXTURE_SESSION_ID,
  publicKeys: FIXTURE_PUBLIC_KEYS,
  checkpoints: {
    base: baseCheckpoint,
    changedRetry: changedRetryCheckpoint,
    followUp: followUpCheckpoint,
    capture: captureCheckpoint,
  },
  requests: {
    append: appendRequestV1,
    appendRetry: appendRetryRequestV1,
    changedAppendRetry: changedAppendRetryRequestV1,
    resume: resumeRequestV1,
    missingCursorResume: missingCursorResumeRequestV1,
    staleCursorResume: staleCursorResumeRequestV1,
    wrongRecipientResume: wrongRecipientResumeRequestV1,
    acknowledge: acknowledgeRequestV1,
    feedbackOutdated: feedbackOutdatedRequestV1,
    deleteCapture: deleteCaptureRequestV1,
  },
  responses: {
    capabilities: capabilitiesResponseV1,
    olderDaemon: olderDaemonResponseV1,
    schemaMismatch: schemaMismatchResponseV1,
    missingCapability: missingCapabilityResponseV1,
  },
  expected: {
    baseKey,
    baseContentHash,
    changedRetryKey: continuityDedupeKey(changedRetryCheckpoint),
    changedRetryContentHash:
      continuityCheckpointContentHash(changedRetryCheckpoint),
    captureCommitment: continuityCaptureCommitment(captureV1),
    captureContentHash: continuityCheckpointContentHash(captureCheckpoint),
    baseAck: expectedBaseAck,
  },
});

export type ContinuityFixturesV1 = typeof CONTINUITY_FIXTURES_V1;
