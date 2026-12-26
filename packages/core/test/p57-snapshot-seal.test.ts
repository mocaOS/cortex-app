/**
 * Wave 57 — cryptographic snapshot sealing at the engine coverage seam.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  authorRegisterInput,
  decisionContent,
  generateKeypair,
  type ResolutionAuthorityPolicy,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const T1 = Date.UTC(2026, 0, 2, 0, 0, 0);
const T2 = Date.UTC(2026, 0, 3, 0, 0, 0);
const SCOPE = "scope:snapshot-seal";
const SETTING = "workshop-reservation";
const SUBJECT = "project:alpha";

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
});

async function seedEngine() {
  const engine = new CortexEngine({ now: () => T0 });
  engines.push(engine);
  const signer = generateKeypair("human:snapshot-signer", "human");
  const author = generateKeypair("agent:snapshot-author", "agent");
  engine.registerPrincipal(signer);
  engine.registerPrincipal(author);
  const policy: ResolutionAuthorityPolicy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "snapshot-policy@1",
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [
      {
        setting: SETTING,
        defaultSourceScopes: [SCOPE],
        registerSourceScopes: [SCOPE],
        decisionScopes: [SCOPE],
        decisionMakerPrincipalIds: [signer.principalId],
      },
    ],
  };
  engine.createScope(
    { id: SCOPE, name: SCOPE, kind: "private", resolutionPolicies: [policy] },
    signer,
  );
  await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: "Workshop reservations last 2 hours unless an approved grant says otherwise.",
      sourceUri: "cortex://snapshot/default",
      sourceClass: "handbook",
      evidenceId: "ev-snapshot-default",
      validAt: T0,
      recordedAt: T0,
      cryptoShred: false,
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    author,
  );
  const statement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "default:snapshot",
    role: "default" as const,
    subject: "*",
    setting: SETTING,
    value: "2",
    unit: "hours",
    validAt: T0,
  };
  const belief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "procedure",
      claimKey: `*#${SETTING}`,
      content: decisionContent(statement),
      derivedFrom: ["ev-snapshot-default"],
      quotes: ["Workshop reservations last 2 hours unless an approved grant says otherwise."],
      validAt: T0,
      beliefId: "belief-snapshot-default",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    author,
  );
  engine.approveBelief(belief.id, belief.payloadHash, signer);
  return { engine, signer };
}

describe("p57 snapshot sealing on the real engine", () => {
  test("declarative signed:true without Ed25519 proof fails closed", async () => {
    const { engine, signer } = await seedEngine();
    engine.configureResolutionRegister(
      SCOPE,
      {
        sourceId: "snap",
        scopeId: SCOPE,
        settings: [SETTING],
        subjects: [SUBJECT],
        method: "snapshot",
        revision: "snap@1",
        coveredFrom: T0,
        coveredTo: T2,
        signed: true,
        authorized: true,
        configured: true,
      },
      signer,
    );
    const response = await engine.recall({
      scopeId: SCOPE,
      query: "workshop reservation",
      asOfValid: T1,
      asOfRecorded: T1,
      resolution: { subject: SUBJECT, setting: SETTING },
    });
    expect(response.resolution?.state).not.toBe("supported");
    expect(response.resolution?.reason).toBe("incomplete_coverage");
    expect(response.resolution?.coverage).toBeUndefined();
  });

  test("authorRegisterInput defaults snapshot signed to false and signs cleanly with a keypair", async () => {
    const unsigned = authorRegisterInput({
      scopeId: SCOPE,
      sourceId: "snap",
      settings: [SETTING],
      subjects: [SUBJECT],
      method: "snapshot",
      revision: "snap@1",
      coveredFrom: T0,
      coveredTo: T2,
    });
    expect(unsigned.signed).toBe(false);
    expect(unsigned.signature).toBeUndefined();

    const { engine, signer } = await seedEngine();
    const signed = authorRegisterInput(
      {
        scopeId: SCOPE,
        sourceId: "snap",
        settings: [SETTING],
        subjects: [SUBJECT],
        method: "snapshot",
        revision: "snap@1",
        coveredFrom: T0,
        coveredTo: T2,
      },
      signer,
    );
    expect(signed.signed).toBe(true);
    expect(signed.signature).toBeTruthy();
    expect(signed.payloadHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(signed.signerPrincipalId).toBe(signer.principalId);
    expect(signed.exhaustive).toBe(true);
    expect(signed.coveredFrom).toBe(T0);
    expect(signed.coveredTo).toBe(T2);

    engine.configureResolutionRegister(SCOPE, signed, signer);
    const response = await engine.recall({
      scopeId: SCOPE,
      query: "workshop reservation",
      asOfValid: T1,
      asOfRecorded: T1,
      resolution: { subject: SUBJECT, setting: SETTING },
    });
    expect(response.resolution?.state).toBe("supported");
    expect(response.resolution?.reason).toBe("applicable_default");
    expect(response.resolution?.coverage).toMatchObject({
      method: "snapshot",
      revision: "snap@1",
    });
  });
});
