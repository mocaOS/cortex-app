/**
 * Wave 57 — generic impact fail-closed parity across engine, REST and CLI.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  currentImpactRevisionForEngine,
  generateKeypair,
  type ResolutionAuthorityPolicy,
} from "../../core/src/index.ts";
import { createCortexHttpServer, openCliContext, runCli } from "../src/index.ts";
import { resolveScopeId } from "../src/server.ts";

const CLOCK = Date.UTC(2026, 0, 10, 12, 0, 0);
const SCOPE = "scope:p57-impact-parity";
const SETTING = "exporter-duration-unit";

const engines: CortexEngine[] = [];
const dirs: string[] = [];

afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-p57-impact-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function seedHttpEngine() {
  const engine = new CortexEngine({ now: () => CLOCK, repairPaused: true });
  engines.push(engine);
  const author = generateKeypair("agent:impact-author", "agent");
  const reviewer = generateKeypair("human:impact-reviewer", "human");
  engine.registerPrincipal(author);
  engine.registerPrincipal(reviewer);
  const policy: ResolutionAuthorityPolicy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "impact-policy@1",
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [
      {
        setting: SETTING,
        defaultSourceScopes: [SCOPE],
        registerSourceScopes: [SCOPE],
        decisionScopes: [SCOPE],
        decisionMakerPrincipalIds: [reviewer.principalId],
      },
    ],
  };
  engine.createScope(
    { id: SCOPE, name: "Impact parity", kind: "team", resolutionPolicies: [policy] },
    reviewer,
  );
  await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: "Legacy exporter may emit seconds until Friday.",
      sourceUri: "repo://p57/impact-legacy",
      sourceClass: "doc",
      evidenceId: "ev:p57-impact-target",
      cryptoShred: false,
    },
    author,
  );
  return { engine, author, reviewer };
}

describe("p57 generic impact fail-closed parity", () => {
  test("engine preview/confirm require explicit coordinates and expectedRevision", async () => {
    const { engine } = await seedHttpEngine();
    let previewError: unknown;
    try {
      engine.previewImpact({
        scopeId: SCOPE,
        mutationKind: "correction",
        value: "4",
        unit: "hours",
      });
    } catch (caught) {
      previewError = caught;
    }
    expect(previewError).toBeInstanceOf(CortexError);
    expect((previewError as CortexError).code).toBe("missing_target");
    expect((previewError as CortexError).message).not.toContain("grant:target");

    const revision = currentImpactRevisionForEngine(engine, SCOPE);
    const preview = engine.previewImpact({
      scopeId: SCOPE,
      mutationKind: "archiving",
      targetId: "ev:p57-impact-target",
      subject: "exporter:legacy",
      setting: SETTING,
      expectedRevision: revision,
      actorId: "human:impact-reviewer",
    });
    expect(preview.targetId).toBe("ev:p57-impact-target");
    expect(preview.subject).toBe("exporter:legacy");
    expect(preview.setting).toBe(SETTING);

    const missingCoords = engine.confirmImpact({
      previewId: preview.previewId,
      actorId: "human:impact-reviewer",
    });
    expect(missingCoords.ok).toBe(false);
    if (!missingCoords.ok) expect(missingCoords.code).toBe("missing_target");

    const confirmed = engine.confirmImpact({
      previewId: preview.previewId,
      scopeId: SCOPE,
      mutationKind: "archiving",
      targetId: "ev:p57-impact-target",
      subject: "exporter:legacy",
      setting: SETTING,
      expectedRevision: revision,
      actorId: "human:impact-reviewer",
    });
    expect(confirmed.ok).toBe(true);
    expect(engine.getEvidence("ev:p57-impact-target")?.status as string).toBe("archived");
  });

  test("REST preview and confirm fail closed with 400 and succeed with explicit coordinates", async () => {
    const { engine, author, reviewer } = await seedHttpEngine();
    const server = createCortexHttpServer(engine, author, { curatorSigner: reviewer });
    try {
      const omitted = await server.handle(
        new Request(`http://localhost/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mutationKind: "archiving",
            targetId: "ev:p57-impact-target",
            actorId: reviewer.principalId,
          }),
        }),
      );
      expect(omitted.status).toBe(400);
      const omittedBody = (await omitted.json()) as Record<string, any>;
      expect(omittedBody.success).toBe(false);
      expect(omittedBody.code).toBe("missing_subject");
      expect(omittedBody.issues.map((entry: { code: string }) => entry.code)).toEqual(
        expect.arrayContaining(["missing_subject", "missing_setting", "missing_expected_revision"]),
      );

      const revision = currentImpactRevisionForEngine(engine, SCOPE);
      const noRevision = await server.handle(
        new Request(`http://localhost/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mutationKind: "archiving",
            targetId: "ev:p57-impact-target",
            subject: "exporter:legacy",
            setting: SETTING,
            actorId: reviewer.principalId,
          }),
        }),
      );
      expect(noRevision.status).toBe(400);
      expect(((await noRevision.json()) as Record<string, any>).code).toBe(
        "missing_expected_revision",
      );

      const previewRes = await server.handle(
        new Request(`http://localhost/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mutationKind: "archiving",
            targetId: "ev:p57-impact-target",
            subject: "exporter:legacy",
            setting: SETTING,
            expectedRevision: revision,
            actorId: reviewer.principalId,
          }),
        }),
      );
      expect(previewRes.status).toBe(200);
      const previewBody = (await previewRes.json()) as Record<string, any>;
      expect(previewBody.preview.targetId).toBe("ev:p57-impact-target");
      expect(previewBody.preview.subject).toBe("exporter:legacy");
      expect(previewBody.preview.setting).toBe(SETTING);

      const confirmOmitted = await server.handle(
        new Request(`http://localhost/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            previewId: previewBody.preview.previewId,
            actorId: reviewer.principalId,
          }),
        }),
      );
      expect(confirmOmitted.status).toBe(400);
      expect(((await confirmOmitted.json()) as Record<string, any>).code).toBe("missing_target");

      const confirmRes = await server.handle(
        new Request(`http://localhost/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            previewId: previewBody.preview.previewId,
            scopeId: SCOPE,
            mutationKind: "archiving",
            targetId: "ev:p57-impact-target",
            subject: "exporter:legacy",
            setting: SETTING,
            expectedRevision: previewBody.preview.revision,
            actorId: reviewer.principalId,
          }),
        }),
      );
      expect(confirmRes.status).toBe(200);
      const confirmBody = (await confirmRes.json()) as Record<string, any>;
      expect(confirmBody.ok).toBe(true);
      expect(confirmBody.wrote).toBe(true);
      expect(engine.getEvidence("ev:p57-impact-target")?.status as string).toBe("archived");
    } finally {
      await server.close();
    }
  });

  test("resolveScopeId and CLI surface scope.ambiguous_private when both private scopes exist", async () => {
    const home = tempDir("cortex-p57-ambig-home-");
    const dataDir = tempDir("cortex-p57-ambig-data-");
    const dbPath = join(dataDir, "cortex.db");
    const seed = new CortexEngine({ dbPath });
    try {
      seed.createScope({ id: "private", name: "Legacy private", kind: "private" });
    } finally {
      seed.close();
    }
    const probe = new CortexEngine({ dbPath });
    engines.push(probe);
    let thrown: unknown;
    try {
      resolveScopeId(probe, "private");
    } catch (caught) {
      thrown = caught;
    }
    expect(thrown).toBeInstanceOf(CortexError);
    expect((thrown as CortexError).code).toBe("scope.ambiguous_private");
    expect(((thrown as CortexError).details as Record<string, unknown>).candidates).toEqual([
      "private",
      "scope:private",
    ]);

    const run = await runCli(["scopes", "list", "--dir", dataDir, "--scope", "private", "--json"], {
      env: { HOME: home, CORTEX_DATA_DIR: dataDir },
    });
    expect(run.exitCode).toBe(1);
    expect((run.result as Record<string, any>).code).toBe("scope.ambiguous_private");
  });

  test("CLI impact confirm resolves authorized principals from scope policy without stdin fields", async () => {
    const home = tempDir("cortex-p57-impact-home-");
    const dataDir = tempDir("cortex-p57-impact-cli-");
    const env = { HOME: home, CORTEX_DATA_DIR: dataDir };
    const ctx = openCliContext({ dataDir, env });
    let scopeId: string;
    let actorId: string;
    let identityId: string;
    let revision: string;
    try {
      scopeId = ctx.scopeId;
      actorId = ctx.identity.principalId;
      identityId = ctx.identity.principalId;
      const policy: ResolutionAuthorityPolicy = {
        schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
        revision: "cli-impact-policy@1",
        effectiveFrom: 0,
        issuedAt: 0,
        settings: [
          {
            setting: SETTING,
            defaultSourceScopes: [scopeId],
            registerSourceScopes: [scopeId],
            decisionScopes: [scopeId],
            decisionMakerPrincipalIds: [identityId],
          },
        ],
      };
      ctx.engine.updateScope(scopeId, { resolutionPolicies: [policy] }, ctx.identity);
      await ctx.engine.recordEvidence(
        {
          scopeId,
          content: "CLI impact parity evidence.",
          sourceUri: "repo://p57/cli-impact",
          sourceClass: "doc",
          evidenceId: "ev:p57-cli-impact",
          cryptoShred: false,
        },
        ctx.identity,
      );
      revision = currentImpactRevisionForEngine(ctx.engine, scopeId);
    } finally {
      ctx.close();
    }
    const previewRun = await runCli(
      [
        "impact",
        "preview",
        "--dir",
        dataDir,
        "--scope",
        scopeId,
        "--kind",
        "archiving",
        "--target",
        "ev:p57-cli-impact",
        "--subject",
        "exporter:legacy",
        "--setting",
        SETTING,
        "--expected-revision",
        revision,
        "--actor",
        actorId,
        "--json",
      ],
      { env },
    );
    expect(previewRun.exitCode).toBe(0);
    const previewData = previewRun.result as Record<string, any>;
    const preview = previewData.preview as Record<string, any>;
    expect(preview.targetId).toBe("ev:p57-cli-impact");
    expect(preview.subject).toBe("exporter:legacy");
    expect(preview.setting).toBe(SETTING);

    const confirmRun = await runCli(
      [
        "impact",
        "confirm",
        "--dir",
        dataDir,
        "--scope",
        scopeId,
        "--kind",
        "archiving",
        "--target",
        "ev:p57-cli-impact",
        "--subject",
        "exporter:legacy",
        "--setting",
        SETTING,
        "--expected-revision",
        preview.revision,
        "--preview-id",
        preview.previewId,
        "--actor",
        actorId,
        "--json",
      ],
      { env },
    );
    expect({ exitCode: confirmRun.exitCode, stdout: confirmRun.stdout, stderr: confirmRun.stderr }).toMatchObject({
      exitCode: 0,
    });
    expect((confirmRun.result as Record<string, any>).ok).toBe(true);
    expect((confirmRun.result as Record<string, any>).wrote).toBe(true);
  });
});
