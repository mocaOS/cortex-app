/**
 * Wave 57 — quote-based decision authoring over REST, TS SDK and local client.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "../../core/src/index.ts";
import { createCortexHttpServer } from "../src/server.ts";
import { CortexHttpClient, createLocalCortex } from "../../sdk/src/index.ts";

const SETTING = "exporter-duration-unit";
const SUBJECT = "exporter:legacy";
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const T1 = Date.UTC(2026, 6, 1, 0, 0, 0);
const T2 = Date.UTC(2026, 0, 2, 0, 0, 0);
const GRANT_DOC =
  "Engineering lead compatibility exception: exporter:legacy may emit seconds (s) from 1 January 2026 until 1 July 2026.";
const GRANT_QUOTE =
  "exporter:legacy may emit seconds (s) from 1 January 2026 until 1 July 2026";
const REVOKE_DOC =
  "Engineering lead revocation: the compatibility exception for exporter:legacy is revoked from 2 January 2026.";
const REVOKE_QUOTE =
  "the compatibility exception for exporter:legacy is revoked from 2 January 2026";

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

async function seedEngine(scopeId: string) {
  const engine = new CortexEngine({ now: () => T0 });
  engines.push(engine);
  const author = generateKeypair("agent:p57-http-author", "agent");
  const curator = generateKeypair("human:p57-http-curator", "human");
  engine.registerPrincipal(author);
  engine.registerPrincipal(curator);
  engine.createScope({ id: scopeId, name: "Authoring", kind: "team" }, curator);
  for (const [evidenceId, content] of [
    ["ev:p57-grant", GRANT_DOC],
    ["ev:p57-revoke", REVOKE_DOC],
  ] as const) {
    await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri: `repo://p57/${evidenceId}`,
        sourceClass: "decision",
        evidenceId,
        cryptoShred: false,
      },
      curator,
    );
  }
  return { engine, author, curator };
}

describe("p57 REST and SDK quote-based decision authoring", () => {
  test("HTTP route verifies live quotes, enforces distinct approval and supports revoke", async () => {
    const scopeId = "scope:p57-http-author";
    const { engine, author, curator } = await seedEngine(scopeId);
    const server = createCortexHttpServer(engine, author, { curatorSigner: curator });
    try {
      const badQuote = await server.handle(
        new Request("http://localhost/v1/decisions/author", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scopeId,
            role: "grant",
            subject: SUBJECT,
            setting: SETTING,
            value: "s",
            evidenceId: "ev:p57-grant",
            quote: "not present in the live parent evidence",
            validFrom: T0,
            validUntil: T1,
            approve: true,
          }),
        }),
      );
      expect(badQuote.status).toBeGreaterThanOrEqual(400);
      expect(((await badQuote.json()) as Record<string, any>).code).toBe(
        "decision.quote_mismatch",
      );

      const grantRes = await server.handle(
        new Request("http://localhost/v1/decisions/author", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scopeId,
            role: "grant",
            subject: SUBJECT,
            setting: SETTING,
            value: "s",
            evidenceId: "ev:p57-grant",
            quote: GRANT_QUOTE,
            validFrom: T0,
            validUntil: T1,
            approve: true,
          }),
        }),
      );
      expect(grantRes.status).toBe(200);
      const grant = (await grantRes.json()) as Record<string, any>;
      expect(grant.approved).toBe(true);
      expect(grant.approvalPending).toBe(false);
      expect(grant.statement.role).toBe("grant");
      expect(grant.statement.subject).toBe(SUBJECT);
      expect(grant.statement.setting).toBe(SETTING);
      expect(grant.payloadHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(grant.approval.approvedBy).toBe(curator.principalId);

      const revokeRes = await server.handle(
        new Request("http://localhost/v1/decisions/revoke", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scopeId,
            targetReference: grant.reference,
            evidenceId: "ev:p57-revoke",
            quote: REVOKE_QUOTE,
            validFrom: T2,
            approve: true,
          }),
        }),
      );
      expect(revokeRes.status).toBe(200);
      const revoked = (await revokeRes.json()) as Record<string, any>;
      expect(revoked.approved).toBe(true);
      expect(revoked.statement.role).toBe("revoke");
      expect(revoked.statement.target).toBe(grant.reference);
      expect(revoked.targetReference).toBe(grant.reference);
      expect(revoked.targetGrantId).toBe(grant.beliefId);

      // Self-approval is rejected with the typed approval error.
      const selfServer = createCortexHttpServer(engine, curator);
      try {
        const selfRes = await selfServer.handle(
          new Request("http://localhost/v1/decisions/author", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              scopeId,
              role: "grant",
              subject: SUBJECT,
              setting: SETTING,
              value: "s",
              evidenceId: "ev:p57-grant",
              quote: GRANT_QUOTE,
              validFrom: T2,
              approve: true,
              approverId: curator.principalId,
            }),
          }),
        );
        expect(selfRes.status).toBeGreaterThanOrEqual(400);
        expect(((await selfRes.json()) as Record<string, any>).code).toBe("approval.self");
      } finally {
        await selfServer.close();
      }
    } finally {
      await server.close();
    }
  });

  test("TypeScript HTTP and local SDK clients author and revoke without canonical JSON", async () => {
    const scopeId = "scope:p57-sdk-author";
    const { engine, author, curator } = await seedEngine(scopeId);
    const server = createCortexHttpServer(engine, author, { curatorSigner: curator });
    try {
      const http = new CortexHttpClient({
        baseUrl: "http://localhost",
        fetch: (url, init) => server.handle(new Request(url, init)),
        maxRetries: 0,
      });
      const grant = await http.authorDecision({
        scopeId,
        role: "grant",
        subject: SUBJECT,
        setting: SETTING,
        value: "s",
        evidenceId: "ev:p57-grant",
        quote: GRANT_QUOTE,
        validFrom: T0,
        validUntil: T1,
        approve: true,
      });
      expect(grant.approved).toBe(true);
      expect(grant.beliefId).toContain("bl_");
      expect(grant.statement).toMatchObject({ role: "grant", value: "s" });

      const revoked = await http.revokeDecision({
        scopeId,
        targetReference: grant.reference,
        evidenceId: "ev:p57-revoke",
        quote: REVOKE_QUOTE,
        validFrom: T2,
        approve: true,
      });
      expect(revoked.approved).toBe(true);
      expect(revoked.targetGrantId).toBe(grant.beliefId);
    } finally {
      await server.close();
    }

    const local = createLocalCortex({
      identityPath: false,
      dbPath: ":memory:",
      principalId: "agent:p57-local-author",
    });
    try {
      const localCurator: PrincipalKeypair = generateKeypair(
        "human:p57-local-curator",
        "human",
      );
      local.engine.registerPrincipal(localCurator);
      const localScope = "scope:p57-local-author";
      await local.createScope({ id: localScope, name: "Local authoring", kind: "team" });
      const localGrantEv = await local.record({
        scopeId: localScope,
        content: GRANT_DOC,
        sourceUri: "repo://p57/ev-local-grant",
        sourceClass: "decision",
      });
      const localRevokeEv = await local.record({
        scopeId: localScope,
        content: REVOKE_DOC,
        sourceUri: "repo://p57/ev-local-revoke",
        sourceClass: "decision",
      });
      const localGrant = await local.authorDecision(
        {
          scopeId: localScope,
          role: "grant",
          subject: SUBJECT,
          setting: SETTING,
          value: "s",
          evidenceId: localGrantEv.id,
          quote: GRANT_QUOTE,
          validFrom: T0,
          validUntil: T1,
          approve: true,
        },
        undefined,
        localCurator,
      );
      expect(localGrant.approved).toBe(true);
      expect(localGrant.beliefId).toContain("bl_");
      const localRevoked = await local.revokeDecision(
        {
          scopeId: localScope,
          targetReference: localGrant.reference,
          evidenceId: localRevokeEv.id,
          quote: REVOKE_QUOTE,
          validFrom: T2,
          approve: true,
        },
        undefined,
        localCurator,
      );
      expect(localRevoked.approved).toBe(true);
      expect(localRevoked.targetGrantId).toBe(localGrant.beliefId);
    } finally {
      local.close();
    }
  });
});
