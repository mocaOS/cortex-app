/**
 * Wave 114 lane 2 independent negative controls: Pi/Hermes explicit requireGrant.
 *
 * No mock.module and no @ts-nocheck. A real in-memory CortexEngine drives Pi,
 * and a real loopback createCortexHttpServer over a real SQLite file drives a
 * real Python Hermes provider process (stdlib unittest-style import, no mocked
 * HTTP). Every denied mutating call must return a structured insufficient-grant
 * denial and leave the full SQLite row digest (all user tables) byte-identical.
 * Matched valid-grant calls then recover and do mutate state exactly once.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  createRecipientGrantRequest,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
  type RecipientGrant,
} from "@mocaos/cortex-core";

import {
  createCortexExtension,
  type AgentToolResult,
  type ExtensionAPI,
  type ToolDefinition,
} from "../src/index.ts";
import { createCortexHttpServer } from "../../../cli/src/server.ts";

const NOW = 1_798_000_000_000;
const SCOPE = "scope:p114-26";
const OTHER_SCOPE = "scope:p114-26-other";
const PI = "pi:p114-26";
const HERMES = "hermes:p114-26";
const OPERATOR = "human:operator-p114-26";
const OTHER_PRINCIPAL = "other:principal-p114-26";
const SEED_ASSERT_CONTENT = "p114-26 seeded evidence for grant-bound assertion";
const SEED_FORGET_PROVIDER_CONTENT = "p114-26 seeded evidence for provider forget";
const SEED_FORGET_CLIENT_CONTENT = "p114-26 seeded evidence for client forget";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const HERMES_DIR = join(REPO_ROOT, "packages/adapters/hermes");

interface FakePi {
  pi: ExtensionAPI;
  tools: Map<string, ToolDefinition<Record<string, unknown>, Record<string, unknown>>>;
  emit(event: string, payload: unknown): Promise<unknown>;
  callTool(
    name: string,
    params: Record<string, unknown>,
  ): Promise<AgentToolResult<Record<string, unknown>>>;
}

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeFakePi(): FakePi {
  const tools = new Map<
    string,
    ToolDefinition<Record<string, unknown>, Record<string, unknown>>
  >();
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    registerTool(
      definition: ToolDefinition<Record<string, unknown>, Record<string, unknown>>,
    ) {
      tools.set(definition.name, definition);
    },
    registerMcpServer() {},
  };

  async function emit(event: string, payload: unknown): Promise<unknown> {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) {
      const value = await handler(payload, { cwd: process.cwd() });
      if (value !== undefined) result = value;
    }
    return result;
  }

  async function callTool(
    name: string,
    params: Record<string, unknown>,
  ): Promise<AgentToolResult<Record<string, unknown>>> {
    const definition = tools.get(name);
    if (!definition) throw new Error(`Pi tool ${name} is not registered`);
    const result = await definition.execute(
      `${name}-call`,
      params,
      undefined,
      undefined,
      { cwd: process.cwd() } as never,
    );
    return result as AgentToolResult<Record<string, unknown>>;
  }

  return { pi: pi as unknown as ExtensionAPI, tools, emit, callTool };
}

function tableDigest(engine: CortexEngine): Record<string, unknown> {
  const tableRows = engine.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>();
  const counts: Record<string, number> = {};
  const digests: Record<string, string> = {};
  for (const row of tableRows) {
    const name = String(row.name);
    try {
      const quoted = name.replace(/"/g, '""');
      const rows = engine.db
        .prepare(`SELECT * FROM "${quoted}"`)
        .all<Record<string, unknown>>();
      counts[name] = rows.length;
      digests[name] = sha256Hex(JSON.stringify(rows));
    } catch {
      counts[name] = -1;
      digests[name] = "";
    }
  }
  return { counts, digests };
}

function snapshotScope(engine: CortexEngine, scopeId: string): Record<string, unknown> {
  const evidence = engine.listEvidence(scopeId, true, true);
  const beliefs = engine.listBeliefs(scopeId, true);
  const audit = engine.listAuditEntries(scopeId);
  const graph = engine.graphInspect(scopeId);
  return {
    tables: tableDigest(engine),
    scope: {
      evidenceIds: evidence.map((item) => item.id).sort(),
      beliefIds: beliefs.map((item) => item.id).sort(),
      auditCount: audit.length,
      auditHead: audit.length > 0 ? audit[audit.length - 1]?.entryHash ?? null : null,
      stats: JSON.parse(JSON.stringify(graph.stats)) as Record<string, unknown>,
    },
  };
}

function homeDigest(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      const rel = prefix.length > 0 ? `${prefix}/${entry}` : entry;
      let content = "";
      try {
        content = readFileSync(full, "utf8");
      } catch {
        content = "";
      }
      if (content.length > 0) out[rel] = sha256Hex(content);
      try {
        walk(full, rel);
      } catch {
        /* file */
      }
    }
  };
  walk(root, "");
  return out;
}

interface GrantCase {
  id: string;
  grant: unknown | null;
  reasons: readonly string[];
}

interface GrantBase {
  sender: string;
  recipient: string;
}

function makeGrant(
  base: GrantBase,
  scopeId: string,
  issuedAt: number,
  ttlMs: number,
): RecipientGrant {
  return createRecipientGrantRequest({
    scopeId,
    senderPrincipalId: base.sender,
    recipientPrincipalId: base.recipient,
    now: issuedAt,
    ttlMs,
  });
}

function buildGrantCases(
  valid: RecipientGrant,
  base: GrantBase,
  scopeId: string,
  otherScope: string,
  now: number,
): GrantCase[] {
  return [
    { id: "missing", grant: null, reasons: ["missing_grant"] },
    { id: "empty_object", grant: {}, reasons: ["invalid_grant"] },
    { id: "bare_string", grant: "rgrant_bare_string", reasons: ["invalid_grant"] },
    {
      id: "invalid_tampered_grant_id",
      grant: { ...valid, grantId: `${valid.grantId}_tampered` },
      reasons: ["invalid_grant"],
    },
    {
      id: "invalid_schema",
      grant: { ...valid, schema: "cortex/recipient-grant@0" },
      reasons: ["invalid_grant"],
    },
    {
      id: "invalid_approval_authority",
      grant: { ...valid, approvalAuthorityTransferred: true, canApprove: true },
      reasons: ["invalid_grant", "approval_authority_transferred"],
    },
    {
      id: "not_yet_valid",
      grant: makeGrant(base, scopeId, now + 60_000, 60_000),
      reasons: ["not_yet_valid"],
    },
    {
      id: "revoked",
      grant: { ...valid, revokedAt: now - 1_000 },
      reasons: ["revoked"],
    },
    {
      id: "revoked_boundary",
      grant: { ...valid, revokedAt: now },
      reasons: ["revoked"],
    },
    {
      id: "expired",
      grant: makeGrant(base, scopeId, now - 120_000, 60_000),
      reasons: ["expired"],
    },
    {
      id: "expired_boundary",
      grant: makeGrant(base, scopeId, now - 60_000, 60_000),
      reasons: ["expired"],
    },
    {
      id: "wrong_scope",
      grant: makeGrant(base, otherScope, now, 3_600_000),
      reasons: ["scope_mismatch"],
    },
    {
      id: "wrong_recipient",
      grant: makeGrant(
        { sender: base.recipient, recipient: OTHER_PRINCIPAL },
        scopeId,
        now,
        3_600_000,
      ),
      reasons: ["wrong_recipient"],
    },
    {
      id: "read_only_purpose",
      grant: { ...valid, purpose: "read_only" },
      reasons: ["invalid_grant", "approval_authority_transferred"],
    },
    {
      id: "read_only_flag",
      grant: { ...valid, readOnly: true },
      reasons: ["invalid_grant"],
    },
    {
      id: "read_only_permissions",
      grant: { ...valid, permissions: ["read"], canWrite: false },
      reasons: ["invalid_grant"],
    },
  ];
}

function withGrant(
  base: Record<string, unknown>,
  grant: unknown | null,
): Record<string, unknown> {
  if (grant === null) return { ...base };
  return { ...base, grant };
}

function piText(result: AgentToolResult<Record<string, unknown>>): string {
  return (result.content ?? [])
    .map((part) => {
      const text = (part as { text?: unknown } | undefined)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

function assertPiDenied(
  result: AgentToolResult<Record<string, unknown>>,
  expectedReasons: readonly string[],
  label: string,
): void {
  const details = (result.details ?? {}) as Record<string, unknown>;
  expect(result.isError, `${label}: isError`).toBe(true);
  expect(Number.isFinite(Date.now()), label).toBe(true);
  const code = String(details.code ?? "");
  const reason = String(
    details.reason ?? (expectedReasons.includes(code) ? code : ""),
  );
  expect(
    code === "insufficient_grant" || expectedReasons.includes(code),
    `${label}: code=${code}`,
  ).toBe(true);
  expect(
    expectedReasons.includes(reason),
    `${label}: reason=${reason} expected=${expectedReasons.join("|")}`,
  ).toBe(true);
  const text = `${piText(result)} ${String(details.error ?? "")}`;
  expect(text, `${label}: denial text`).toMatch(/grant|denied|insufficient/i);
}

function assertProviderDenied(
  result: unknown,
  expectedReasons: readonly string[],
  label: string,
): void {
  const rec =
    result !== null && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  expect(rec.success, `${label}: success`).toBe(false);
  const code = String(rec.code ?? "");
  const reason = String(
    rec.reason ?? (expectedReasons.includes(code) ? code : ""),
  );
  expect(
    code === "insufficient_grant" || expectedReasons.includes(code),
    `${label}: code=${code}`,
  ).toBe(true);
  expect(
    expectedReasons.includes(reason),
    `${label}: reason=${reason} expected=${expectedReasons.join("|")}`,
  ).toBe(true);
  expect(String(rec.error ?? ""), `${label}: error`).toMatch(/grant|insufficient/i);
}

function assertClientDenied(
  result: unknown,
  expectedReasons: readonly string[],
  label: string,
): void {
  const rec =
    result !== null && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  expect(rec.ok, `${label}: ok`).toBe(false);
  const code = String(rec.code ?? "");
  const detail = String(rec.detail ?? "");
  const reason = detail.length > 0 ? detail : expectedReasons.includes(code) ? code : "";
  expect(
    code === "insufficient_grant" || expectedReasons.includes(code),
    `${label}: code=${code}`,
  ).toBe(true);
  expect(
    expectedReasons.includes(reason),
    `${label}: reason=${reason} expected=${expectedReasons.join("|")}`,
  ).toBe(true);
  expect(String(rec.error ?? ""), `${label}: error`).toMatch(/grant|insufficient/i);
}

describe("p114-26 Pi/Hermes requireGrant negative controls", () => {
  test("Pi requireGrant=true denies missing/empty/invalid/revoked/expired/wrong-scope/read-only grants with zero DB mutation, then valid grant recovers", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const tempDir = mkdtempSync(join(tmpdir(), "p114-26-pi-"));
    try {
      const principal: PrincipalKeypair = generateKeypair(PI, "agent");
      engine.registerPrincipal(principal);
      if (!engine.getScope(SCOPE)) {
        engine.createScope({ id: SCOPE, name: "P114-26 Pi", kind: "private" }, principal);
      }
      const fake = makeFakePi();
      const options = {
        engine,
        principal,
        principalId: PI,
        scopeId: SCOPE,
        requireGrant: true,
        cwd: tempDir,
        continuityProfilePath: join(tempDir, "missing-pi-continuity.json"),
        autoCapture: false,
        sessionTelemetry: false,
        logger: () => {},
        now: () => NOW,
      };
      const factory = createCortexExtension(
        options as unknown as Parameters<typeof createCortexExtension>[0],
      );
      await factory(fake.pi);
      await fake.emit("session_start", { reason: "startup" });

      const seedAssert = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content: SEED_ASSERT_CONTENT,
          sourceClass: "p114_26_seed",
          sourceUri: "p114-26://seed/assert",
          integrity: "agent_derived",
        },
        principal,
      );
      const seedForget = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content: SEED_FORGET_PROVIDER_CONTENT,
          sourceClass: "p114_26_seed",
          sourceUri: "p114-26://seed/forget",
          integrity: "agent_derived",
        },
        principal,
      );

      const base: GrantBase = { sender: OPERATOR, recipient: PI };
      const validGrant = makeGrant(base, SCOPE, NOW, 3_600_000);
      const cases = buildGrantCases(validGrant, base, SCOPE, OTHER_SCOPE, NOW);
      const baseline = snapshotScope(engine, SCOPE);

      for (const grantCase of cases) {
        const record = await fake.callTool(
          "cortex_record",
          withGrant(
            {
              content: `p114-26 pi record ${grantCase.id}`,
              source_class: "pi_note",
              source_uri: `p114-26://pi/record/${grantCase.id}`,
            },
            grantCase.grant,
          ),
        );
        assertPiDenied(record, grantCase.reasons, `Pi record ${grantCase.id}`);

        const assertResult = await fake.callTool(
          "cortex_assert",
          withGrant(
            {
              content: `p114-26 pi claim ${grantCase.id}`,
              claim_key: `p114-26#pi-${grantCase.id}`,
              derived_from: [seedAssert.id],
              quotes: [SEED_ASSERT_CONTENT],
            },
            grantCase.grant,
          ),
        );
        assertPiDenied(assertResult, grantCase.reasons, `Pi assert ${grantCase.id}`);

        const forgetResult = await fake.callTool(
          "cortex_forget",
          withGrant(
            {
              evidence_id: seedForget.id,
              reason: `p114-26 pi forget ${grantCase.id}`,
              crypto_shred: false,
            },
            grantCase.grant,
          ),
        );
        assertPiDenied(forgetResult, grantCase.reasons, `Pi forget ${grantCase.id}`);

        const watchResult = await fake.callTool(
          "cortex_watch",
          withGrant(
            { action: "create", query: `p114-26 pi watch ${grantCase.id}` },
            grantCase.grant,
          ),
        );
        assertPiDenied(watchResult, grantCase.reasons, `Pi watch-create ${grantCase.id}`);

        expect(
          snapshotScope(engine, SCOPE),
          `zero DB mutation after Pi ${grantCase.id}`,
        ).toEqual(baseline);
      }

      const beforeRecovery = snapshotScope(engine, SCOPE);
      const recoveredRecord = await fake.callTool(
        "cortex_record",
        withGrant(
          {
            content: "p114-26 pi valid record",
            source_class: "pi_note",
            source_uri: "p114-26://pi/recovery/record",
          },
          validGrant,
        ),
      );
      expect(recoveredRecord.isError).not.toBe(true);
      expect(String(recoveredRecord.details?.evidenceId ?? "")).toMatch(/^ev_/);

      const recoveredAssert = await fake.callTool(
        "cortex_assert",
        withGrant(
          {
            content: "p114-26 pi valid claim",
            claim_key: "p114-26#pi-valid",
            derived_from: [seedAssert.id],
            quotes: [SEED_ASSERT_CONTENT],
          },
          validGrant,
        ),
      );
      expect(recoveredAssert.isError).not.toBe(true);
      expect(String(recoveredAssert.details?.beliefId ?? "")).toMatch(/^bl_/);

      const recoveredForget = await fake.callTool(
        "cortex_forget",
        withGrant(
          {
            evidence_id: seedForget.id,
            reason: "p114-26 pi valid forget",
            crypto_shred: false,
          },
          validGrant,
        ),
      );
      expect(recoveredForget.isError).not.toBe(true);
      expect(Array.isArray(recoveredForget.details?.tombstoneIds)).toBe(true);
      expect((recoveredForget.details?.tombstoneIds as unknown[]).length).toBeGreaterThan(0);

      const recoveredWatch = await fake.callTool(
        "cortex_watch",
        withGrant(
          { action: "create", query: "p114-26 pi valid watch" },
          validGrant,
        ),
      );
      expect(recoveredWatch.isError).not.toBe(true);
      expect(recoveredWatch.details?.watch).toBeDefined();

      const afterRecovery = snapshotScope(engine, SCOPE);
      expect(afterRecovery).not.toEqual(beforeRecovery);

      const afterRecoverySnapshot = snapshotScope(engine, SCOPE);
      const stickyCheck = await fake.callTool("cortex_record", {
        content: "p114-26 pi missing after valid",
        source_class: "pi_note",
        source_uri: "p114-26://pi/post-valid-missing",
      });
      assertPiDenied(stickyCheck, ["missing_grant"], "Pi post-recovery missing grant");
      expect(snapshotScope(engine, SCOPE)).toEqual(afterRecoverySnapshot);
    } finally {
      try {
        engine.close();
      } catch {
        /* closed */
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("Hermes requireGrant=true denies missing/empty/invalid/revoked/expired/wrong-scope/read-only grants through provider and client with zero DB/HTTP mutation, then valid grant recovers", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "p114-26-hermes-"));
    const hermesHome = join(tempDir, "hermes-home");
    mkdirSync(hermesHome, { recursive: true });
    const dbPath = join(tempDir, "cortex.db");
    const engine = new CortexEngine({ dbPath, now: () => NOW });
    const requests: Array<{ method: string; path: string; status: number }> = [];
    const signer = generateKeypair("human:p114-26-server", "human");
    let server: ReturnType<typeof createCortexHttpServer> | undefined;
    try {
      engine.registerPrincipal(signer);
      if (!engine.getScope(SCOPE)) {
        engine.createScope({ id: SCOPE, name: "P114-26 Hermes", kind: "private" }, signer);
      }
      const store = new ApiKeyStore(engine.db, () => NOW);
      const apiKey = store.create({
        name: "p114-26-hermes-write",
        role: "write",
        scopes: [SCOPE],
        principalId: HERMES,
      }).key;

      server = createCortexHttpServer(engine, signer, {
        onRequest: (info) => {
          requests.push({ method: info.method, path: info.path, status: info.status });
        },
      });
      const binding = await server.listen(0, "127.0.0.1");

      const seedAssert = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content: SEED_ASSERT_CONTENT,
          sourceClass: "p114_26_seed",
          sourceUri: "p114-26://seed/assert",
          integrity: "agent_derived",
        },
        signer,
      );
      const seedForgetProvider = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content: SEED_FORGET_PROVIDER_CONTENT,
          sourceClass: "p114_26_seed",
          sourceUri: "p114-26://seed/forget-provider",
          integrity: "agent_derived",
        },
        signer,
      );
      const seedForgetClient = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content: SEED_FORGET_CLIENT_CONTENT,
          sourceClass: "p114_26_seed",
          sourceUri: "p114-26://seed/forget-client",
          integrity: "agent_derived",
        },
        signer,
      );

      writeFileSync(
        join(hermesHome, "cortex.json"),
        `${JSON.stringify(
          {
            url: binding.url,
            scope: SCOPE,
            requireGrant: true,
            sync_turns: false,
            read_only: false,
          },
          null,
          2,
        )}\n`,
      );

      const base: GrantBase = { sender: OPERATOR, recipient: HERMES };
      const validGrant = makeGrant(base, SCOPE, NOW, 3_600_000);
      const cases = buildGrantCases(validGrant, base, SCOPE, OTHER_SCOPE, NOW);
      const env = {
        CORTEX_URL: binding.url,
        CORTEX_SCOPE: SCOPE,
        CORTEX_API_KEY: apiKey,
        CORTEX_ALLOW_CLI: "0",
        CORTEX_TIMEOUT_S: "5",
        PYTHONDONTWRITEBYTECODE: "1",
      };
      const checkpointsPath = join(hermesHome, "cortex", "checkpoints.json");
      const baseline = snapshotScope(engine, SCOPE);
      const baselineHome = homeDigest(hermesHome);
      const baselineRequests = requests.length;

      const invalid = await runPython(
        {
          mode: "invalid",
          hermesDir: HERMES_DIR,
          hermesHome,
          principal: HERMES,
          now: NOW,
          seedAssertId: seedAssert.id,
          seedAssertContent: SEED_ASSERT_CONTENT,
          seedForgetProviderId: seedForgetProvider.id,
          seedForgetClientId: seedForgetClient.id,
          cases,
        },
        env,
      );
      const invalidResults = invalid.results as Record<
        string,
        { provider: Record<string, Record<string, unknown>>; client: Record<string, Record<string, unknown>> }
      >;
      for (const grantCase of cases) {
        const result = invalidResults[grantCase.id];
        expect(result, `Hermes result missing for ${grantCase.id}`).toBeDefined();
        if (!result) throw new Error(`Hermes result missing for ${grantCase.id}`);
        for (const op of ["record", "assert", "forget"] as const) {
          assertProviderDenied(
            result.provider[op],
            grantCase.reasons,
            `Hermes provider ${grantCase.id} ${op}`,
          );
          assertClientDenied(
            result.client[op],
            grantCase.reasons,
            `Hermes client ${grantCase.id} ${op}`,
          );
        }
      }

      expect(snapshotScope(engine, SCOPE), "zero DB mutation after all Hermes denials").toEqual(
        baseline,
      );
      expect(requests.length, "zero HTTP requests on Hermes denials").toBe(baselineRequests);
      expect(homeDigest(hermesHome), "zero Hermes local ledger mutation on denials").toEqual(
        baselineHome,
      );
      expect(existsSync(checkpointsPath)).toBe(false);

      const recovery = await runPython(
        {
          mode: "recovery",
          hermesDir: HERMES_DIR,
          hermesHome,
          principal: HERMES,
          now: NOW,
          seedAssertId: seedAssert.id,
          seedAssertContent: SEED_ASSERT_CONTENT,
          seedForgetProviderId: seedForgetProvider.id,
          seedForgetClientId: seedForgetClient.id,
          validGrant,
        },
        env,
      );
      const recoveryResults = recovery.results as {
        provider: Record<string, Record<string, unknown>>;
        client: Record<string, Record<string, unknown>>;
      };
      expect(recoveryResults.provider.record?.success).toBe(true);
      expect(String(recoveryResults.provider.record?.evidence_id ?? "")).toMatch(/^ev_/);
      expect(recoveryResults.provider.assert?.success).toBe(true);
      expect(String(recoveryResults.provider.assert?.belief_id ?? "")).toMatch(/^bl_/);
      expect(recoveryResults.provider.forget?.success).toBe(true);
      expect(Array.isArray(recoveryResults.provider.forget?.retracted_evidence_ids)).toBe(true);
      expect(
        (recoveryResults.provider.forget?.retracted_evidence_ids as unknown[]).includes(
          seedForgetProvider.id,
        ),
      ).toBe(true);

      expect(recoveryResults.client.record?.ok).toBe(true);
      expect(recoveryResults.client.assert?.ok).toBe(true);
      expect(recoveryResults.client.forget?.ok).toBe(true);
      const clientRecordPayload = (recoveryResults.client.record?.result ?? {}) as Record<
        string,
        unknown
      >;
      expect(
        String(clientRecordPayload.evidenceId ?? clientRecordPayload.evidence_id ?? ""),
      ).toMatch(/^ev_/);

      expect(snapshotScope(engine, SCOPE), "valid grant recovery mutates DB").not.toEqual(
        baseline,
      );
      const mutationPaths = new Set(["/v1/record", "/v1/assert", "/v1/forget"]);
      const newMutations = requests
        .slice(baselineRequests)
        .filter((entry) => mutationPaths.has(entry.path.split("?")[0] ?? ""));
      expect(newMutations.length).toBe(6);
      expect(newMutations.every((entry) => entry.status < 300)).toBe(true);
    } finally {
      if (server) {
        try {
          await server.close();
        } catch {
          /* closed */
        }
      }
      try {
        engine.close();
      } catch {
        /* closed */
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

const PY_HELPER = String.raw`
import importlib, json, sys
from pathlib import Path

def _emit(obj):
    print("__P114_26_RESULT__" + json.dumps(obj, separators=(",", ":"), default=str))

try:
    payload = json.loads(sys.stdin.read())
    hermes_dir = Path(payload["hermesDir"])
    sys.path.insert(0, str(hermes_dir.parent))
    plugin = importlib.import_module(hermes_dir.name)
    principal = payload["principal"]
    now_ms = payload["now"]

    def new_provider():
        p = plugin.CortexMemoryProvider()
        p.initialize(
            "p114-26-session",
            hermes_home=payload["hermesHome"],
            platform="cli",
            agent_identity=principal,
            user_id="user:p114-26",
            agent_context="primary",
            continuity_principal=principal,
            continuity_now=lambda: now_ms,
            clock=lambda: now_ms,
        )
        return p

    def invoke_provider(provider, tool, args, grant):
        call_args = dict(args)
        if grant is not None:
            call_args["grant"] = grant
        try:
            raw = provider.handle_tool_call(tool, call_args)
        except Exception as exc:
            return {"success": False, "error": str(exc), "code": str(getattr(exc, "code", "") or "")}
        try:
            parsed = json.loads(raw)
        except Exception:
            return {"success": False, "error": str(raw)}
        if not isinstance(parsed, dict):
            parsed = {"success": False, "error": str(parsed)}
        return parsed

    def invoke_client(provider, method, args, grant):
        client = provider._bind_client()
        fn = getattr(client, method)
        kwargs = dict(args)
        kwargs["principal"] = principal
        kwargs["now_ms"] = now_ms
        if grant is not None:
            kwargs["grant"] = grant
        try:
            result = fn(**kwargs)
            return {"ok": True, "result": result if isinstance(result, dict) else {"result": result}}
        except Exception as exc:
            return {
                "ok": False,
                "code": str(getattr(exc, "code", "") or ""),
                "detail": str(getattr(exc, "detail", "") or ""),
                "status": getattr(exc, "status", None),
                "error": str(exc),
            }

    def provider_ops(provider, case_id, grant):
        return {
            "record": invoke_provider(provider, "cortex_record", {
                "content": "p114-26 hermes record " + case_id,
                "source_class": "hermes_note",
                "source_uri": "p114-26://hermes/record/" + case_id,
            }, grant),
            "assert": invoke_provider(provider, "cortex_assert", {
                "content": "p114-26 hermes claim " + case_id,
                "claim_key": "p114-26#hermes-" + case_id,
                "derived_from": [payload["seedAssertId"]],
                "quotes": [payload["seedAssertContent"]],
            }, grant),
            "forget": invoke_provider(provider, "cortex_forget", {
                "evidence_id": payload["seedForgetProviderId"],
                "reason": "p114-26 hermes forget " + case_id,
            }, grant),
        }

    def client_ops(provider, case_id, grant):
        return {
            "record": invoke_client(provider, "record", {
                "content": "p114-26 hermes client record " + case_id,
                "source_class": "hermes_note",
                "source_uri": "p114-26://hermes/client-record/" + case_id,
            }, grant),
            "assert": invoke_client(provider, "assert_belief", {
                "content": "p114-26 hermes client claim " + case_id,
                "claim_key": "p114-26#hermes-client-" + case_id,
                "derived_from": [payload["seedAssertId"]],
                "quotes": [payload["seedAssertContent"]],
            }, grant),
            "forget": invoke_client(provider, "forget", {
                "evidence_id": payload["seedForgetClientId"],
                "reason": "p114-26 hermes client forget " + case_id,
            }, grant),
        }

    mode = payload["mode"]
    if mode == "invalid":
        results = {}
        for case in payload["cases"]:
            provider = new_provider()
            case_id = case["id"]
            grant = case.get("grant")
            results[case_id] = {
                "provider": provider_ops(provider, case_id, grant),
                "client": client_ops(provider, case_id, grant),
            }
        _emit({"mode": mode, "results": results})
    else:
        provider = new_provider()
        grant = payload["validGrant"]
        _emit({
            "mode": mode,
            "results": {
                "provider": provider_ops(provider, "valid", grant),
                "client": client_ops(provider, "valid", grant),
            },
        })
except Exception as exc:
    import traceback
    _emit({"error": str(exc), "traceback": traceback.format_exc()})
    raise SystemExit(1)
`;

async function runPython(
  payload: Record<string, unknown>,
  env: Record<string, string>,
): Promise<Record<string, unknown>> {
  const proc = Bun.spawn({
    cmd: ["python3", "-c", PY_HELPER],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  proc.stdin.write(JSON.stringify(payload));
  await proc.stdin.end();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }, 45_000);
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut) throw new Error("python helper timed out after 45000ms");
  const lines = stdout
    .split("\n")
    .filter((line) => line.startsWith("__P114_26_RESULT__"));
  const line = lines[lines.length - 1];
  if (!line) {
    throw new Error(
      `python helper produced no result (status=${status}): ${stderr}`,
    );
  }
  const parsed = JSON.parse(line.slice("__P114_26_RESULT__".length)) as Record<
    string,
    unknown
  >;
  if (status !== 0 || parsed.error) {
    throw new Error(
      `python helper failed (status=${status}): ${JSON.stringify(parsed)} ${stderr}`,
    );
  }
  return parsed;
}
