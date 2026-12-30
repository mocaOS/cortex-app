/**
 * p107-21 lane 5 independent positive control.
 *
 * Starts a real loopback Cortex HTTP daemon over a disposable SQLite store
 * seeded with two genuinely contested beliefs, verbatim evidence quotes and
 * durable continuity consent. Walks mounted /ui/review with a scoped API key,
 * verifies real scope/reason/revision and a navigable quote link, applies a
 * review action (consent grant) and a signed conflict resolution, restarts the
 * daemon on the same database, and asserts the rendered data and persisted
 * changes survive each restart.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

interface Daemon {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
}

const NOW = 1_790_000_000_000;
const SCOPE = "scope:p107-21-review";
const CLAIM_KEY = "workshop#reservation-hours";
const QUOTE_A = "The workshop reservation lasts four hours under the current policy.";
const QUOTE_B = "The workshop reservation lasts six hours under the current policy.";
const CONTENT_A = "Reservation policy A: " + QUOTE_A;
const CONTENT_B = "Reservation policy B: " + QUOTE_B;
const REASON = "Two active sources disagree about the workshop reservation length.";
const REVISION = "rev-p107-21-4";
const ACTION_REASON = "Curator chose the four-hour policy after checking both citations.";
const KEY_NAME = "p107-21 review key";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      server.server.closeAllConnections?.();
      await server.close();
    } catch {
      /* already closed */
    }
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

async function stopDaemon(daemon: Daemon): Promise<void> {
  try {
    daemon.server.server.closeAllConnections?.();
    await daemon.server.close();
  } catch {
    /* already closed */
  }
  try {
    daemon.engine.close();
  } catch {
    /* already closed */
  }
  const serverIndex = servers.indexOf(daemon.server);
  if (serverIndex >= 0) servers.splice(serverIndex, 1);
  const engineIndex = engines.indexOf(daemon.engine);
  if (engineIndex >= 0) engines.splice(engineIndex, 1);
}

async function startDaemon(
  dbPath: string,
  dataDir: string,
  signer: ReturnType<typeof generateKeypair>,
): Promise<Daemon> {
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  engines.push(engine);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: SCOPE,
    requireApiKey: true,
    dataDir,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url };
}

async function request(
  baseUrl: string,
  target: string,
  apiKey?: string,
  init: RequestInit = {},
): Promise<{ res: Response; text: string; targetUrl: string }> {
  const resolved = target.startsWith("?")
    ? new URL(target, baseUrl + "/ui/review").toString()
    : new URL(target, baseUrl).toString();
  const headers = new Headers(init.headers);
  if (apiKey !== undefined) headers.set("x-api-key", apiKey);
  const res = await fetch(resolved, { ...init, headers });
  const text = await res.text();
  return { res, text, targetUrl: resolved };
}

function digestOf(html: string): string {
  const attr = html.match(/data-preview-digest="([0-9a-f]{64})"/u);
  if (attr?.[1]) return attr[1];
  const hidden =
    html.match(/name="previewDigest"[^>]*value="([0-9a-f]{64})"/u) ??
    html.match(/value="([0-9a-f]{64})"[^>]*name="previewDigest"/u);
  expect(hidden).not.toBeNull();
  return hidden?.[1] ?? "";
}

function fieldValues(html: string, field: string): string[] {
  const values: string[] = [];
  const pattern = new RegExp(
    'data-p75-field="' + field + '"[^>]*>([^<]*)<',
    "gu",
  );
  for (const match of html.matchAll(pattern)) {
    values.push((match[1] ?? "").trim());
  }
  return values;
}

function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&amp;/gu, "&")
    .replace(/&quot;/gu, '"')
    .replace(/&#x27;|&#39;/gu, "'");
}

function evidenceLinks(html: string): string[] {
  const links: string[] = [];
  for (const match of html.matchAll(/<a\b([^>]*)>/giu)) {
    const attrs = match[1] ?? "";
    const isOpenEvidence =
      /data-p75-action="open_evidence"/u.test(attrs) ||
      /href="[^"]*(?:open_evidence|open-evidence|\/ui\/review\/evidence)/u.test(
        attrs,
      );
    if (!isOpenEvidence) continue;
    const href = attrs.match(/href="([^"]+)"/u);
    if (href?.[1]) links.push(decodeHtmlAttribute(href[1]));
  }
  return links;
}

describe("p107-21 mounted /ui/review positive control", () => {
  test("real contested review data and review actions survive daemon restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p107-21-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });

    const signer = generateKeypair("human:p107-21", "human");
    const seedEngine = new CortexEngine({ dbPath, now: () => NOW });
    engines.push(seedEngine);
    seedEngine.registerPrincipal(signer);
    seedEngine.createScope(
      { id: SCOPE, name: "p107-21 review", kind: "private" },
      signer,
    );

    const evA = await seedEngine.recordEvidence(
      {
        scopeId: SCOPE,
        content: CONTENT_A,
        sourceUri: "cortex://p107-21/policy-a",
      },
      signer,
    );
    const evB = await seedEngine.recordEvidence(
      {
        scopeId: SCOPE,
        content: CONTENT_B,
        sourceUri: "cortex://p107-21/policy-b",
      },
      signer,
    );

    const seededMetadata = {
      reason: REASON,
      changeReason: REASON,
      revision: REVISION,
      sourceRevision: REVISION,
      affectedSection: "reservation-hours",
      jobState: "ready",
    };
    const beliefA = await seedEngine.assertBelief(
      {
        scopeId: SCOPE,
        kind: "fact",
        claimKey: CLAIM_KEY,
        content: CONTENT_A,
        derivedFrom: [evA.id],
        quotes: [QUOTE_A],
        metadata: seededMetadata,
      } as never,
      signer,
    );
    const beliefB = await seedEngine.assertBelief(
      {
        scopeId: SCOPE,
        kind: "fact",
        claimKey: CLAIM_KEY,
        content: CONTENT_B,
        derivedFrom: [evB.id],
        quotes: [QUOTE_B],
        metadata: seededMetadata,
      } as never,
      signer,
    );

    const contestedA = seedEngine.getBelief(beliefA.id);
    const contestedB = seedEngine.getBelief(beliefB.id);
    expect(contestedA?.standing).toBe("contested");
    expect(contestedB?.standing).toBe("contested");
    expect(JSON.stringify(contestedA?.metadata ?? {})).toContain(REASON);
    seedEngine.grantContinuity(SCOPE, signer.principalId);

    const apiKey = new ApiKeyStore(seedEngine.db).create({
      name: KEY_NAME,
      role: "write",
      scopes: [SCOPE],
    }).key;

    const revisionTokens = Array.from(
      new Set(
        [
          REVISION,
          String(beliefA.seq),
          String(beliefB.seq),
          beliefA.id,
          beliefB.id,
          beliefA.contentHash,
          beliefB.contentHash,
          beliefA.payloadHash,
          beliefB.payloadHash,
          evA.id,
          evB.id,
          String((evA as Json).contentHash ?? ""),
          String((evB as Json).contentHash ?? ""),
          String(beliefA.recordedAt ?? ""),
          String(beliefB.recordedAt ?? ""),
        ].filter((value) => value.length > 0),
      ),
    );

    try {
      seedEngine.close();
      const seedIndex = engines.indexOf(seedEngine);
      if (seedIndex >= 0) engines.splice(seedIndex, 1);
    } catch {
      /* already closed */
    }

    // Real daemon A. Verify auth gate and persisted conflict fixture through API.
    const daemonA = await startDaemon(dbPath, dataDir, signer);
    const anonymous = await request(daemonA.url, "/ui/review?locale=en");
    expect(anonymous.text).not.toContain(QUOTE_A);
    expect(anonymous.text).not.toContain(QUOTE_B);

    const conflictsBefore = await request(
      daemonA.url,
      "/v1/conflicts?scope=" + encodeURIComponent(SCOPE),
      apiKey,
    );
    expect(conflictsBefore.res.status).toBe(200);
    const conflictsBeforeJson = JSON.parse(conflictsBefore.text) as Json;
    expect(conflictsBeforeJson.success).toBe(true);
    expect(
      (conflictsBeforeJson.conflicts as Json[]).some(
        (group) => group.claimKey === CLAIM_KEY,
      ),
    ).toBe(true);

    const reviewA = await request(daemonA.url, "/ui/review?locale=en", apiKey);
    expect(reviewA.res.status).toBe(200);
    expect(reviewA.res.headers.get("content-type") ?? "").toContain("text/html");
    expect(reviewA.text).toContain('data-p71="subject-knowledge"');
    expect(reviewA.text).toContain(SCOPE);
    expect(reviewA.text).toContain(REASON);

    const displayedQuotes = [QUOTE_A, QUOTE_B].filter((quote) =>
      reviewA.text.includes(quote),
    );
    expect(displayedQuotes.length).toBeGreaterThanOrEqual(1);

    const revisionValuesA = fieldValues(reviewA.text, "revision");
    expect(revisionValuesA.length).toBeGreaterThan(0);
    expect(
      revisionValuesA.some(
        (value) =>
          value.length > 0 &&
          revisionTokens.some((token) => value.includes(token)),
      ),
    ).toBe(true);

    const links = evidenceLinks(reviewA.text);
    expect(links.length).toBeGreaterThan(0);
    let navigableQuoteFound = false;
    for (const href of links.slice(0, 4)) {
      const opened = await request(daemonA.url, href, apiKey);
      if (opened.res.status !== 200) continue;
      if ([QUOTE_A, QUOTE_B].some((quote) => opened.text.includes(quote))) {
        navigableQuoteFound = true;
        break;
      }
    }
    expect(navigableQuoteFound).toBe(true);

    // Review action 1: grant capture + model-egress consent with preview digest.
    const consentA = await request(daemonA.url, "/ui/consent?locale=en", apiKey);
    expect(consentA.res.status).toBe(200);
    const initialDigest = digestOf(consentA.text);
    const grant = await request(daemonA.url, "/ui/consent?locale=en", apiKey, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId: SCOPE,
        action: "grant",
        previewDigest: initialDigest,
        captureConsent: true,
        modelEgressConsent: true,
      }),
    });
    expect(grant.res.status).toBe(200);
    expect(grant.text).toContain("Granted");
    expect(grant.text).toContain('data-state="granted"');
    const grantedDigest = digestOf(grant.text);
    expect(grantedDigest).not.toBe(initialDigest);

    await stopDaemon(daemonA);

    // Restart daemon B on the same disposable SQLite DB.
    const daemonB = await startDaemon(dbPath, dataDir, signer);
    const consentB = await request(daemonB.url, "/ui/consent?locale=en", apiKey);
    expect(consentB.res.status).toBe(200);
    expect(consentB.text).toContain("Granted");
    expect(consentB.text).toContain('data-state="granted"');
    expect(consentB.text).not.toContain("Waiting for your choice");
    expect(digestOf(consentB.text)).toBe(grantedDigest);

    const reviewB = await request(daemonB.url, "/ui/review?locale=en", apiKey);
    expect(reviewB.res.status).toBe(200);
    expect(reviewB.text).toContain(SCOPE);
    expect(reviewB.text).toContain(REASON);
    expect(reviewB.text).toContain("Capture is allowed");
    expect(reviewB.text).toContain("External model processing is allowed");
    expect(digestOf(reviewB.text)).toBe(grantedDigest);
    expect(
      [QUOTE_A, QUOTE_B].some((quote) => reviewB.text.includes(quote)),
    ).toBe(true);
    const revisionValuesB = fieldValues(reviewB.text, "revision");
    expect(revisionValuesB.length).toBeGreaterThan(0);
    expect(
      revisionValuesB.some(
        (value) =>
          value.length > 0 &&
          revisionTokens.some((token) => value.includes(token)),
      ),
    ).toBe(true);

    // Review action 2: signed conflict resolution persists through another restart.
    const resolve = await request(
      daemonB.url,
      "/v1/conflicts/resolve",
      apiKey,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: SCOPE,
          claimKey: CLAIM_KEY,
          action: "accept_winner",
          winnerBeliefId: beliefA.id,
          reason: ACTION_REASON,
        }),
      },
    );
    expect(resolve.res.status).toBe(200);
    const resolveJson = JSON.parse(resolve.text) as Json;
    expect(resolveJson.success).toBe(true);
    expect(resolveJson.result?.approvedBeliefId).toBe(beliefA.id);
    expect(resolveJson.result?.retractedBeliefIds).toContain(beliefB.id);

    await stopDaemon(daemonB);

    // Restart daemon C on the same DB.
    const daemonC = await startDaemon(dbPath, dataDir, signer);
    const consentC = await request(daemonC.url, "/ui/consent?locale=en", apiKey);
    expect(consentC.res.status).toBe(200);
    expect(consentC.text).toContain('data-state="granted"');
    expect(digestOf(consentC.text)).toBe(grantedDigest);

    const conflictsAfter = await request(
      daemonC.url,
      "/v1/conflicts?scope=" + encodeURIComponent(SCOPE),
      apiKey,
    );
    expect(conflictsAfter.res.status).toBe(200);
    const conflictsAfterJson = JSON.parse(conflictsAfter.text) as Json;
    expect(conflictsAfterJson.success).toBe(true);
    expect(
      (conflictsAfterJson.conflicts as Json[]).some(
        (group) => group.claimKey === CLAIM_KEY,
      ),
    ).toBe(false);
  });

  test("repeating review approve and conflict resolution never replaces registered principal keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p107-21-repeat-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });

    const repeatScope = SCOPE;
    const signer = generateKeypair("human:p107-21-repeat", "human");
    const seedEngine = new CortexEngine({ dbPath, now: () => NOW });
    engines.push(seedEngine);
    seedEngine.registerPrincipal(signer);
    seedEngine.createScope(
      { id: repeatScope, name: "p107-21 repeat", kind: "team" },
      signer,
    );

    const evA = await seedEngine.recordEvidence(
      {
        scopeId: repeatScope,
        content: "Evidence for the single approvable belief.",
        sourceUri: "cortex://p107-21-repeat/evidence-a",
      },
      signer,
    );
    const approveBelief = await seedEngine.assertBelief(
      {
        scopeId: repeatScope,
        kind: "fact",
        claimKey: "repeat#approve",
        content: "Reservation policy: four hours.",
        derivedFrom: [evA.id],
      },
      signer,
    );

    const evC = await seedEngine.recordEvidence(
      {
        scopeId: repeatScope,
        content: "First conflicting evidence for repeated resolution.",
        sourceUri: "cortex://p107-21-repeat/evidence-c",
      },
      signer,
    );
    const evD = await seedEngine.recordEvidence(
      {
        scopeId: repeatScope,
        content: "Second conflicting evidence for repeated resolution.",
        sourceUri: "cortex://p107-21-repeat/evidence-d",
      },
      signer,
    );
    const conflictKey = "repeat#conflict";
    const winner = await seedEngine.assertBelief(
      {
        scopeId: repeatScope,
        kind: "fact",
        claimKey: conflictKey,
        content: "Conflict winner: four hours.",
        derivedFrom: [evC.id],
      },
      signer,
    );
    const loser = await seedEngine.assertBelief(
      {
        scopeId: repeatScope,
        kind: "fact",
        claimKey: conflictKey,
        content: "Conflict loser: six hours.",
        derivedFrom: [evD.id],
      },
      signer,
    );

    const apiKey = new ApiKeyStore(seedEngine.db).create({
      name: "p107-21 repeat key",
      role: "write",
      scopes: [repeatScope],
    }).key;

    seedEngine.close();
    const seedIndex = engines.indexOf(seedEngine);
    if (seedIndex >= 0) engines.splice(seedIndex, 1);

    const daemon = await startDaemon(dbPath, dataDir, signer);

    const approveBody = JSON.stringify({
      itemId: approveBelief.id,
      revision: approveBelief.payloadHash,
    });
    const approve1 = await request(daemon.url, "/ui/review/approve", apiKey, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: approveBody,
    });
    expect(approve1.res.status).toBe(200);
    const afterApprove1 = daemon.engine.verifyAuditChain();
    expect(afterApprove1.ok).toBe(true);
    expect(afterApprove1.failures).toEqual([]);

    const approve2 = await request(daemon.url, "/ui/review/approve", apiKey, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: approveBody,
    });
    expect(approve2.res.status).toBe(200);
    const afterApprove2 = daemon.engine.verifyAuditChain();
    expect(afterApprove2.ok).toBe(true);
    expect(afterApprove2.failures).toEqual([]);

    const resolveBody = JSON.stringify({
      scope: repeatScope,
      claimKey: conflictKey,
      action: "accept_winner",
      winnerBeliefId: winner.id,
      reason: "Curator kept the four-hour conflict winner.",
    });
    const resolve1 = await request(daemon.url, "/v1/conflicts/resolve", apiKey, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: resolveBody,
    });
    expect(resolve1.res.status).toBe(200);
    expect(JSON.parse(resolve1.text).result?.retractedBeliefIds).toContain(loser.id);

    // Repeating the resolution has no open conflict left; it must fail cleanly
    // without overwriting any signer's registered public key.
    const resolve2 = await request(daemon.url, "/v1/conflicts/resolve", apiKey, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: resolveBody,
    });
    expect(resolve2.res.status).toBeGreaterThanOrEqual(400);
    expect(resolve2.res.status).toBeLessThan(500);

    const finalChain = daemon.engine.verifyAuditChain();
    expect(finalChain.ok).toBe(true);
    expect(finalChain.failures).toEqual([]);
  });
});
