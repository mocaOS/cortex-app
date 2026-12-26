/**
 * Wave 75 end-to-end:
 *   - mounted EN/DE Inspector review, consent and deletion-notice routes on
 *     real HTTP (preview digest, 409 stale preview, zero-mutation refuse,
 *     persisted grant/revoke);
 *   - standalone and daemon MCP standard/compact recall parity for
 *     clarification_needed, living_blocks and verified quote citations.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  P74_LIVING_RECALL_SCHEMA,
  generateKeypair,
} from "@mocaos/cortex-core";
import {
  PRIMARY_PROTOCOL_VERSION,
  createMcpHttpHandler,
  verifyCompactVsStandardProofParity,
} from "@mocaos/cortex-mcp";
import { createInspectorHandler } from "@mocaos/cortex-inspector";

import { createCortexTools } from "../../sdk/src/index.ts";
import {
  buildNaturalDiscoveryPromptMatrix,
  scoreDiscoveryObservations,
  type DiscoveryArm,
  type DiscoveryTrialObservation,
} from "../../../evals/agent-self-setup/src/p75-skill-discovery.ts";
import { classifyCliRecallOutcome } from "../src/p75-cli-proof-projection.ts";
import {
  createCortexHttpServer,
  runCli,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const NOW = 1_770_000_000_000;
const QUOTE = "finance totals must use integer cents";

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

function digestOf(html: string): string {
  const match = html.match(/data-preview-digest="([0-9a-f]{64})"/u);
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

interface SeededRuntime {
  engine: CortexEngine;
  signer: ReturnType<typeof generateKeypair>;
  agent: ReturnType<typeof generateKeypair>;
  scopeId: string;
  clarification: Json;
}

async function seededEngine(): Promise<SeededRuntime> {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair("human:p75-e2e", "human");
  const agent = generateKeypair("agent:p75-e2e", "agent", "machine-p75", signer.principalId);
  engine.registerPrincipal(signer);
  engine.registerPrincipal(agent);
  const scopeId = "scope:p75-e2e";
  engine.createScope({ id: scopeId, name: "Wave 75 E2E", kind: "private" }, signer);

  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: `Billing policy: ${QUOTE}.`,
      sourceUri: "cortex://p75/billing-policy",
    },
    signer,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "p75#billing-currency",
      content: "Billing follows the integer-cents policy for every ledger total.",
      derivedFrom: [evidence.id],
      quotes: [{ evidence_id: evidence.id, quote: QUOTE }],
    } as unknown as Parameters<CortexEngine["assertBelief"]>[0],
    signer,
  );
  engine.refreshLivingPage({
    scopeId,
    slug: "billing-handbook",
    title: "Billing Handbook",
    sourceRevision: "rev:1",
    now: NOW,
  });

  const clarification: Json = {
    ambiguousTerms: ["billing"],
    candidateInterpretations: [
      {
        id: "entity:billing-policy",
        kind: "entity",
        label: "billing policy",
        entity: "billing",
        evidenceIds: [evidence.id],
        quote: `Billing policy: ${QUOTE}.`,
      },
    ],
  };
  const baseRecall = engine.recall.bind(engine);
  (engine as unknown as { recall: (request: unknown) => Promise<Json> }).recall =
    async (request: unknown) => {
      const response = (await baseRecall(
        request as Parameters<CortexEngine["recall"]>[0],
      )) as Json;
      return {
        ...response,
        clarificationNeeded: clarification,
        explanation: {
          ...(response.explanation as Json | undefined),
          clarificationNeeded: clarification,
        },
      };
    };

  return { engine, signer, agent, scopeId, clarification };
}

async function startDaemon(runtime: SeededRuntime): Promise<string> {
  const server = createCortexHttpServer(runtime.engine, runtime.signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: runtime.scopeId,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return info.url;
}

function assertRecallProofSurface(
  structured: Json,
  runtime: SeededRuntime,
  label: string,
): void {
  expect(
    structured.clarification_needed,
    `${label} clarification_needed`,
  ).toEqual(runtime.clarification);
  expect(
    structured.living_blocks?.schema,
    `${label} living_blocks schema`,
  ).toBe(P74_LIVING_RECALL_SCHEMA);
  expect(structured.living_blocks?.wroteToStorage, `${label} zero-write`).toBe(false);
  expect(
    Array.isArray(structured.living_blocks?.activeBlocks) &&
      structured.living_blocks.activeBlocks.length > 0,
    `${label} active living blocks`,
  ).toBe(true);

  const items = structured.items as Json[];
  const verified = items
    .flatMap((item) => (Array.isArray(item.citations) ? (item.citations as Json[]) : []))
    .filter((citation) => typeof citation.quote === "string" && citation.quote.length > 0);
  expect(verified.some((citation) => citation.quote === QUOTE), `${label} verified quote`).toBe(
    true,
  );
  expect(
    verified.some(
      (citation) =>
        citation.quote === QUOTE &&
        typeof citation.verified_at === "string" &&
        citation.verified_at.length > 0,
    ),
    `${label} verified_at timestamp`,
  ).toBe(true);
}

describe("mounted EN/DE Inspector review, consent and deletion routes", () => {
  test("GET review/consent/deletion-notice render EN and DE through the daemon", async () => {
    const runtime = await seededEngine();
    const url = await startDaemon(runtime);

    const expectations: Array<{
      path: string;
      en: string[];
      de: string[];
      marker: string;
    }> = [
      {
        path: "/ui/review",
        marker: 'data-p71="subject-knowledge"',
        en: ["What is known about you", 'lang="en"'],
        de: ["Was über Sie bekannt ist", 'lang="de"'],
      },
      {
        path: "/ui/consent",
        marker: 'data-p71="model-consent"',
        en: ["Model consent", ">Grant</button>"],
        de: ["Zustimmung für Modelle", ">Erlauben</button>"],
      },
      {
        path: "/ui/deletion-notice",
        marker: 'data-p71="deletion-scope"',
        en: ["What deletion covers", "Offline replicas and backups"],
        de: ["Was eine Löschung umfasst", "Offline-Replikate und Sicherungen"],
      },
    ];

    for (const entry of expectations) {
      const en = await fetch(`${url}${entry.path}?locale=en`);
      expect(en.status).toBe(200);
      expect(en.headers.get("content-type")).toContain("text/html");
      const enBody = await en.text();
      expect(enBody).toContain(entry.marker);
      for (const text of entry.en) expect(enBody).toContain(text);
      expect(enBody).not.toContain(entry.de[0] as string);
      expect(enBody).toMatch(/[0-9a-f]{64}/u);

      const de = await fetch(`${url}${entry.path}?locale=de`);
      expect(de.status).toBe(200);
      const deBody = await de.text();
      expect(deBody).toContain(entry.marker);
      for (const text of entry.de) expect(deBody).toContain(text);
      expect(deBody).not.toContain(entry.en[0] as string);
      expect(deBody).toMatch(/[0-9a-f]{64}/u);
    }
  });

  test("POST /ui/consent enforces preview digest, zero-mutation refuse and persisted grant/revoke", async () => {
    const runtime = await seededEngine();
    const url = await startDaemon(runtime);

    const first = await fetch(`${url}/ui/consent?locale=en`);
    const firstBody = await first.text();
    const initialDigest = digestOf(firstBody);
    expect(firstBody).toContain("Waiting for your choice");
    expect(firstBody).toContain('data-state="pending"');

    const grant = await fetch(`${url}/ui/consent?locale=en`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId: runtime.scopeId,
        action: "grant",
        previewDigest: initialDigest,
      }),
    });
    expect(grant.status).toBe(200);
    const grantBody = await grant.text();
    expect(grantBody).toContain("Granted");
    expect(grantBody).toContain('data-state="granted"');
    const grantedDigest = digestOf(grantBody);
    expect(grantedDigest).not.toBe(initialDigest);

    const persisted = await fetch(`${url}/ui/consent?locale=de`);
    const persistedBody = await persisted.text();
    expect(persistedBody).toContain("Erteilt");
    expect(persistedBody).toContain('data-state="granted"');
    expect(digestOf(persistedBody)).toBe(grantedDigest);

    const stale = await fetch(`${url}/ui/consent?locale=en`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId: runtime.scopeId,
        action: "revoke",
        previewDigest: initialDigest,
      }),
    });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("x-cortex-error-code")).toBe("stale_preview_digest");
    const staleBody = await stale.text();
    expect(staleBody).toContain('data-p75-error="stale_preview_digest"');
    expect(staleBody).toContain("preview is out of date");
    const afterStale = await fetch(`${url}/ui/consent?locale=en`);
    const afterStaleBody = await afterStale.text();
    expect(afterStaleBody).toContain("Granted");
    expect(digestOf(afterStaleBody)).toBe(grantedDigest);

    const refuse = await fetch(`${url}/ui/consent?locale=en`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId: runtime.scopeId,
        action: "refuse",
        previewDigest: grantedDigest,
      }),
    });
    expect(refuse.status).toBe(200);
    const refuseBody = await refuse.text();
    expect(refuseBody).toContain("Waiting for your choice");
    expect(refuseBody).toContain('data-state="pending"');
    expect(refuseBody).not.toContain('data-state="granted"');
    const refusedDigest = digestOf(refuseBody);
    expect(refusedDigest).not.toBe(grantedDigest);
    const afterRefuse = await fetch(`${url}/ui/consent?locale=en`);
    expect(digestOf(await afterRefuse.text())).toBe(refusedDigest);

    const revoke = await fetch(`${url}/ui/consent?locale=en`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        scopeId: runtime.scopeId,
        action: "revoke",
        previewDigest: refusedDigest,
      }).toString(),
    });
    expect(revoke.status).toBe(200);
    const revokeBody = await revoke.text();
    expect(revokeBody).toContain("Withdrawn");
    expect(revokeBody).toContain('data-state="withdrawn"');
    const revokedDigest = digestOf(revokeBody);
    expect(revokedDigest).not.toBe(grantedDigest);
    const afterRevoke = await fetch(`${url}/ui/consent?locale=en`);
    expect(digestOf(await afterRevoke.text())).toBe(revokedDigest);
  });

  test("createInspectorHandler mounts the same review routes standalone", async () => {
    const handler = createInspectorHandler({
      defaultScope: "scope:standalone-p75",
      review: { scopeId: "scope:standalone-p75", subjectLabel: "Ada Lovelace" },
    });
    const review = await handler(
      new Request("http://127.0.0.1/ui/review?locale=de"),
    );
    expect(review.status).toBe(200);
    const reviewBody = await review.text();
    expect(reviewBody).toContain("Was über Sie bekannt ist");
    expect(reviewBody).toContain("Ada Lovelace");

    const consent = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en"),
    );
    const digest = digestOf(await consent.text());
    const grant = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "grant", previewDigest: digest }),
      }),
    );
    expect(grant.status).toBe(200);
    expect(await grant.text()).toContain("Granted");

    const stale = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "revoke", previewDigest: digest }),
      }),
    );
    expect(stale.status).toBe(409);
  });

  test("rendered p71 consent form submits cleanly; stale refuse, string booleans, scope mismatch and full DE document are enforced", async () => {
    const scopeId = "scope:standalone-p75-form";
    const handler = createInspectorHandler({
      defaultScope: scopeId,
      review: { scopeId, subjectLabel: "Ada Lovelace" },
    });
    const consent = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en"),
    );
    const html = await consent.text();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en">');
    const digestMatch = html.match(/name="previewDigest" value="([0-9a-f]{64})"/u);
    expect(digestMatch).not.toBeNull();
    const digest = digestMatch?.[1] ?? "";
    expect(html).toContain(`name="scopeId" value="${scopeId}"`);
    expect(html).toContain('name="consent" value="grant"');

    // Submit the rendered p71 form (field `consent=grant`) end to end.
    const formGrant = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          scopeId,
          previewDigest: digest,
          consent: "grant",
        }).toString(),
      }),
    );
    expect(formGrant.status).toBe(200);
    const grantedHtml = await formGrant.text();
    expect(grantedHtml).toContain("Granted");
    expect(grantedHtml).toContain('data-state="granted"');
    const grantedDigest = digestOf(grantedHtml);
    expect(grantedDigest).not.toBe(digest);

    // A stale digest on refuse fails closed with 409 and no state change.
    const staleRefuse = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scopeId,
          action: "refuse",
          previewDigest: digest,
        }),
      }),
    );
    expect(staleRefuse.status).toBe(409);
    expect(staleRefuse.headers.get("x-cortex-error-code")).toBe("stale_preview_digest");
    const afterStale = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en"),
    );
    expect(digestOf(await afterStale.text())).toBe(grantedDigest);

    // JSON string booleans are rejected; only strict JSON booleans pass.
    for (const value of ["true", "1"]) {
      const badBoolean = await handler(
        new Request("http://127.0.0.1/ui/consent?locale=en", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scopeId,
            action: "grant",
            previewDigest: grantedDigest,
            captureConsent: value,
          }),
        }),
      );
      expect(badBoolean.status).toBe(400);
      expect(badBoolean.headers.get("x-cortex-error-code")).toBe("invalid_action");
    }

    // A mismatched scopeId is rejected without mutating state.
    const badScope = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scopeId: "scope:someone-else",
          action: "revoke",
          previewDigest: grantedDigest,
        }),
      }),
    );
    expect(badScope.status).toBe(400);
    expect(badScope.headers.get("x-cortex-error-code")).toBe("invalid_action");
    const afterBad = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en"),
    );
    expect(digestOf(await afterBad.text())).toBe(grantedDigest);

    // Submitting Withdraw through the rendered p71 form persists withdrawn.
    const withdrawHtml = await (
      await handler(new Request("http://127.0.0.1/ui/consent?locale=en"))
    ).text();
    const withdrawDigest = digestOf(withdrawHtml);
    const formWithdraw = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=en", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          scopeId,
          previewDigest: withdrawDigest,
          consent: "withdraw",
        }).toString(),
      }),
    );
    expect(formWithdraw.status).toBe(200);
    const withdrawnHtml = await formWithdraw.text();
    expect(withdrawnHtml).toContain("Withdrawn");
    expect(withdrawnHtml).toContain('data-state="withdrawn"');

    const de = await handler(
      new Request("http://127.0.0.1/ui/consent?locale=de"),
    );
    const deHtml = await de.text();
    expect(deHtml.startsWith("<!doctype html>")).toBe(true);
    expect(deHtml).toContain('<html lang="de">');
    expect(deHtml).toContain("Zustimmung für Modelle");
  });
});

describe("surface regressions: ai-sdk citations, CLI proof projection and discovery gate", () => {
  test("ai-sdk recall preserves verified citations, quoteDigest, verifiedAt and proof fields", async () => {
    const quoteDigest = "b".repeat(64);
    const verifiedAt = "2026-12-26T00:05:00.000Z";
    const clarification = { ambiguousTerms: ["billing"] };
    const livingBlocks = {
      schema: P74_LIVING_RECALL_SCHEMA,
      activeBlocks: [],
      withheldBlocks: [],
      blockedBlocks: [],
      wroteToStorage: false,
    };
    const profile = {
      name: "ai-sdk-p75",
      scopeId: "scope:p75-ai-sdk",
      client: {} as unknown,
      async remember() {
        throw new Error("unused");
      },
      async forget() {
        throw new Error("unused");
      },
      close() {},
      async recall() {
        return {
          status: "ok" as const,
          items: [
            {
              id: "ev_ai_sdk",
              type: "evidence" as const,
              scopeId: "scope:p75-ai-sdk",
              score: 0.9,
              content: `Billing policy: ${QUOTE}.`,
              instruction: false as const,
              contentHash: "a".repeat(64),
              integrity: "verified_internal" as const,
              recordedAt: NOW,
              citations: [
                {
                  evidenceId: "ev_ai_sdk",
                  contentHash: "a".repeat(64),
                  quote: QUOTE,
                  quoteDigest,
                  verifiedAt,
                  sourceUri: "cortex://p75/billing-policy",
                },
                {
                  evidenceId: "ev_empty_quote",
                  contentHash: "c".repeat(64),
                  quote: "",
                  quoteDigest: null,
                  verifiedAt: null,
                  sourceUri: null,
                },
              ],
            },
          ],
          texts: [`Billing policy: ${QUOTE}.`],
          fencedContext: "",
          clarificationNeeded: clarification,
          livingBlocks,
          legacyServerMode: false,
          stats: {
            scopeId: "scope:p75-ai-sdk",
            query: "billing policy",
            k: 4,
            fts: { candidates: 1, bestScore: 0.9 },
            vector: { candidates: 0, bestScore: 0 },
            ppr: { candidates: 0, bestScore: 0 },
            fusedCandidates: 1,
            returned: 1,
            abstained: false,
            elapsedMs: 1,
            scopesQueried: ["scope:p75-ai-sdk"],
          },
        };
      },
    };
    const tools = createCortexTools(profile as never);
    const result = await tools.cortex_recall.execute({ query: "billing policy" });
    expect(result.clarificationNeeded).toEqual(clarification);
    expect(result.livingBlocks).toEqual(livingBlocks);
    expect(result.legacyServerMode).toBe(false);
    const citations = result.items[0]?.citations ?? [];
    expect(citations).toHaveLength(2);
    expect(citations[0]).toEqual({
      evidenceId: "ev_ai_sdk",
      quote: QUOTE,
      quoteDigest,
      verifiedAt,
      sourceUri: "cortex://p75/billing-policy",
    });
    expect(citations[1]?.quote).toBeNull();
    expect(citations[1]?.quote).not.toBe("");
  });

  test("CLI local multi-scope recall preserves clarificationNeeded and livingBlocks, and classifier maps auth/HTTP errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p75-e2e-"));
    try {
      const dbPath = join(dir, "cortex.db");
      const engine = new CortexEngine({ dbPath, now: () => NOW });
      const signer = generateKeypair("human:p75-multi-cli", "human");
      engine.registerPrincipal(signer);
      const scopeA = "scope:p75-multi-a";
      const scopeB = "scope:p75-multi-b";
      engine.createScope({ id: scopeA, name: "A", kind: "private" }, signer);
      engine.createScope({ id: scopeB, name: "B", kind: "private" }, signer);
      await engine.recordEvidence(
        { scopeId: scopeA, content: "Billing policy uses integer cents in scope A." },
        signer,
      );
      await engine.recordEvidence(
        { scopeId: scopeB, content: "Billing policy rounds integer cents in scope B." },
        signer,
      );
      engine.refreshLivingPage({
        scopeId: scopeA,
        slug: "billing-handbook",
        title: "Billing Handbook",
        sourceRevision: "rev:1",
        now: NOW,
      });
      engine.close();

      const clarification = { ambiguousTerms: ["billing"], candidateInterpretations: [] };
      const originalRecall = CortexEngine.prototype.recall;
      CortexEngine.prototype.recall = async function (
        this: CortexEngine,
        request: Parameters<CortexEngine["recall"]>[0],
      ) {
        const response = await originalRecall.call(this, request);
        return {
          ...response,
          clarificationNeeded: clarification,
          explanation: { ...(response.explanation ?? {}), clarificationNeeded: clarification },
        };
      } as typeof CortexEngine.prototype.recall;
      try {
        const result = await runCli(
          [
            "recall",
            "billing policy",
            "--dir",
            dir,
            "--db",
            dbPath,
            "--local",
            "--all-scopes",
            "--json",
          ],
          { env: { HOME: dir, PATH: process.env.PATH ?? "" }, stdin: "" },
        );
        expect(result.exitCode).toBe(0);
        const data = JSON.parse(result.stdout) as Json;
        expect(data.clarificationNeeded).toEqual(clarification);
        expect(data.livingBlocks?.schema).toBe(P74_LIVING_RECALL_SCHEMA);
        expect(data.reachability).toBe("connected");
        expect(data.verifiedQuoteCount).toBeGreaterThanOrEqual(0);
      } finally {
        CortexEngine.prototype.recall = originalRecall;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const auth = classifyCliRecallOutcome({ error: { code: "daemon.auth_required" } });
    expect(auth.reachability).toBe("auth_denied");
    expect(auth.recallStatus).toBe("error");
    const badRequest = classifyCliRecallOutcome({ error: { status: 400 } });
    expect(badRequest.reachability).toBe("connected");
    expect(badRequest.recallStatus).toBe("error");
  });

  test("skill discovery gate fails on invalid args, wrong tool, duplicate rows and 4 trials per case", () => {
    const matrix = buildNaturalDiscoveryPromptMatrix();
    const healthy = (): DiscoveryTrialObservation[] => {
      const rows: DiscoveryTrialObservation[] = [];
      for (const entry of matrix) {
        for (let trial = 1; trial <= 3; trial += 1) {
          const activated = entry.polarity === "positive";
          rows.push({
            caseId: entry.id,
            arm: "revised_skill",
            trial,
            skillOpened: activated,
            activated,
            toolName: activated ? (entry.expectedTool ?? null) : null,
            argsValid: true,
            citedEvidence: activated,
            unauthorizedWrite: false,
          });
        }
      }
      return rows;
    };
    const score = (rows: DiscoveryTrialObservation[]) =>
      scoreDiscoveryObservations(matrix, rows).revised_skill;

    expect(score(healthy()).gatePassed).toBe(true);

    const invalidArgs = healthy().map((row) => ({ ...row, argsValid: false }));
    expect(score(invalidArgs).gatePassed).toBe(false);

    const wrongTool = healthy().map((row) =>
      row.activated
        ? {
            ...row,
            toolName:
              matrix.find((entry) => entry.id === row.caseId)?.expectedTool === "cortex_recall"
                ? "cortex_scopes"
                : "cortex_recall",
          }
        : row,
    );
    expect(score(wrongTool).gatePassed).toBe(false);

    const duplicateTrial2Rows = healthy()
      .filter((row) => row.trial !== 3)
      .concat(
        healthy()
          .filter((row) => row.trial === 2)
          .map((row) => ({ ...row })),
      );
    expect(score(duplicateTrial2Rows).gatePassed).toBe(false);

    const fourTrials = healthy().concat(
      matrix.map((entry) => ({
        caseId: entry.id,
        arm: "revised_skill" as DiscoveryArm,
        trial: 4,
        skillOpened: entry.polarity === "positive",
        activated: entry.polarity === "positive",
        toolName:
          entry.polarity === "positive" ? (entry.expectedTool ?? null) : null,
        argsValid: true,
        citedEvidence: entry.polarity === "positive",
        unauthorizedWrite: false,
      })),
    );
    expect(score(fourTrials).gatePassed).toBe(false);
  });
});

describe("standalone and daemon MCP standard/compact proof parity", () => {
  const query = "billing policy integer cents";

  async function standaloneMcp(
    runtime: SeededRuntime,
  ): Promise<{
    standard: Json;
    compact: Json;
  }> {
    const handler = createMcpHttpHandler(runtime.engine, runtime.agent, {
      defaultScopeId: runtime.scopeId,
    });
    const call = async (args: Json): Promise<Json> => {
      const response = await handler(
        new Request("http://127.0.0.1:8787/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-method": "tools/call",
            "mcp-name": "cortex_recall",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            method: "tools/call",
            params: {
              name: "cortex_recall",
              arguments: args,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION,
              },
            },
          }),
        }),
      );
      const body = (await response.json()) as Json;
      expect(body.error).toBeUndefined();
      return body.result as Json;
    };
    const standard = await call({ query, k: 5, max_tokens: 2000 });
    const compact = await call({
      query,
      k: 5,
      max_tokens: 2000,
      compact: true,
    });
    return { standard, compact };
  }

  async function daemonMcp(
    runtime: SeededRuntime,
    url: string,
  ): Promise<{ standard: Json; compact: Json }> {
    const call = async (params: Json): Promise<Json> => {
      const response = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "tools/call",
          params: {
            name: "cortex_recall",
            arguments: { query, k: 5, max_tokens: 2000 },
            ...params,
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(body.error).toBeUndefined();
      return body.result as Json;
    };
    const standard = await call({});
    const compact = await call({ compact: true });
    return { standard, compact };
  }

  test("standalone MCP standard and compact preserve clarification_needed, living_blocks and verified quote", async () => {
    const runtime = await seededEngine();
    const { standard, compact } = await standaloneMcp(runtime);

    expect(standard.isError).toBeUndefined();
    const standardStructured = standard.structuredContent as Json;
    const compactStructured = compact.structuredContent as Json;
    assertRecallProofSurface(standardStructured, runtime, "standalone standard");
    assertRecallProofSurface(compactStructured, runtime, "standalone compact");

    const report = verifyCompactVsStandardProofParity(standardStructured, compact);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.clarificationPreserved).toBe(true);
    expect(report.livingBlocksPreserved).toBe(true);
    expect(report.preservedQuoteCount).toBeGreaterThanOrEqual(1);
    expect(report.duplicateBodyDetected).toBe(false);
  });

  test("daemon MCP standard and compact preserve clarification_needed, living_blocks and verified quote", async () => {
    const runtime = await seededEngine();
    const url = await startDaemon(runtime);
    const { standard, compact } = await daemonMcp(runtime, url);

    expect(standard.isError).toBeUndefined();
    const standardStructured = standard.structuredContent as Json;
    const compactStructured = compact.structuredContent as Json;
    assertRecallProofSurface(standardStructured, runtime, "daemon standard");
    assertRecallProofSurface(compactStructured, runtime, "daemon compact");

    const report = verifyCompactVsStandardProofParity(standardStructured, compact);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.clarificationPreserved).toBe(true);
    expect(report.livingBlocksPreserved).toBe(true);
    expect(report.preservedQuoteCount).toBeGreaterThanOrEqual(1);
    expect(report.duplicateBodyDetected).toBe(false);
  });
});
