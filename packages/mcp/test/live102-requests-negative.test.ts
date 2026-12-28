/**
 * p102-28 negative consumer test — canonical MCP request and work parity.
 *
 * Three discriminating known-bad cases are paired with a canonical control:
 *   1. a ninth tool name (and drift in standard or compact tools/list) is
 *      rejected while a canonical tools/call succeeds;
 *   2. an MCP source file or runtime dependency that reaches the CLI package
 *      (or its own bin entry) is rejected by a source/dependency scanner whose
 *      known-bad synthetic imports are caught and whose actual tree is clean;
 *   3. stale-generation cortex_work fail, decoy/out-of-allowlist scope and
 *      non-creator or non-terminal retry fail closed with signed state
 *      unchanged, while the current-generation fail and creator retry succeed.
 *
 * Real Streamable HTTP JSON-RPC requests go through createMcpHttpHandler on a
 * deterministic in-memory engine; signed audit effects are verified.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { TOOL_NAMES, createMcpHttpHandler } from "../src/index.ts";

const PROTOCOL_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };

const CANONICAL_TOOL_NAMES = [
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
] as const;

const SCOPE_A = "scope:p102-negative-a";
const SCOPE_B = "scope:p102-negative-b";
const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);

type WireBody = Record<string, any>;

interface Caller {
  call: (method: string, params: Record<string, unknown>, id?: string) => Promise<WireBody>;
  rawTool: (name: string, args: Record<string, unknown>) => Promise<WireBody>;
  tool: (name: string, args: Record<string, unknown>) => Promise<WireBody>;
}

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function makeCaller(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  defaultScopeId: string,
  allowedScopes?: readonly string[],
): Caller {
  const handler = createMcpHttpHandler(engine, signer, {
    defaultScopeId,
    ...(allowedScopes ? { allowedScopes } : {}),
  });

  const call = async (
    method: string,
    params: Record<string, unknown>,
    id = "1",
  ): Promise<WireBody> => {
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-method": method,
          ...(method === "tools/call" ? { "mcp-name": String(params.name) } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: { ...params, _meta: PROTOCOL_META },
        }),
      }),
    );
    return (await response.json()) as WireBody;
  };

  const rawTool = (
    name: string,
    args: Record<string, unknown>,
  ): Promise<WireBody> => call("tools/call", { name, arguments: args });

  const tool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<WireBody> => {
    const body = await rawTool(name, args);
    return (body.result ?? body) as WireBody;
  };

  return { call, rawTool, tool };
}

function toolResult(body: WireBody): WireBody {
  if (body.error !== undefined) {
    throw new Error(`unexpected JSON-RPC error: ${JSON.stringify(body.error)}`);
  }
  const result = body.result as WireBody | undefined;
  if (!result || result.isError === true) {
    throw new Error(`expected a successful tool result, received ${JSON.stringify(body)}`);
  }
  return result;
}

interface ToolFailure {
  code: string;
  cortexCode?: string;
  retryable: boolean;
  message: string;
}

function failureOf(body: WireBody): ToolFailure {
  const result = body.result as WireBody | undefined;
  const structured = result?.structuredContent as WireBody | undefined;
  if (
    !result ||
    result.isError !== true ||
    !structured ||
    typeof structured.code !== "string" ||
    structured.code.length === 0 ||
    typeof structured.retryable !== "boolean"
  ) {
    throw new Error(`expected a typed isError tool result, received ${JSON.stringify(body)}`);
  }
  const details = structured.details as WireBody | undefined;
  return {
    code: structured.code,
    ...(details && typeof details.cortex_code === "string"
      ? { cortexCode: details.cortex_code }
      : {}),
    retryable: structured.retryable,
    message: typeof structured.message === "string" ? structured.message : "",
  };
}

// ---------------------------------------------------------------------------
// CLI dependency scanner (matched known-bad synthetic imports + actual tree)
// ---------------------------------------------------------------------------

const MCP_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SRC_ROOT = resolve(MCP_PACKAGE_ROOT, "src");
const CLI_PACKAGE_ROOT = resolve(MCP_PACKAGE_ROOT, "../cli");
const MCP_CLI_ENTRY = resolve(MCP_SRC_ROOT, "cli.ts");

function walkTypeScript(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTypeScript(full));
    else if (entry.isFile() && full.endsWith(".ts")) out.push(full);
  }
  return out;
}

function importSpecifiers(text: string): string[] {
  const out: string[] = [];
  const pattern =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"']+)["']/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const specifier = match[1];
    if (specifier) out.push(specifier);
  }
  return out;
}

function findCliDependencyViolations(
  files: ReadonlyArray<{ path: string; text: string }>,
): string[] {
  const violations: string[] = [];
  for (const file of files) {
    for (const specifier of importSpecifiers(file.text)) {
      let bad = false;
      if (
        specifier === "@mocaos/cortex-cli" ||
        specifier.startsWith("@mocaos/cortex-cli/") ||
        specifier === "cortex-cli" ||
        specifier.startsWith("packages/cli/")
      ) {
        bad = true;
      } else if (specifier.startsWith(".")) {
        const resolved = resolve(dirname(file.path), specifier);
        const normalized = resolved.replace(/\.(?:[cm]?js)$/u, ".ts");
        if (
          resolved === CLI_PACKAGE_ROOT ||
          resolved.startsWith(`${CLI_PACKAGE_ROOT}${sep}`) ||
          normalized === MCP_CLI_ENTRY
        ) {
          bad = true;
        }
      }
      if (bad) violations.push(`${file.path}: ${specifier}`);
    }
  }
  return violations;
}

function runtimeDependencyNames(): string[] {
  const pkg = JSON.parse(
    readFileSync(resolve(MCP_PACKAGE_ROOT, "package.json"), "utf8"),
  ) as { dependencies?: Record<string, unknown> };
  return pkg.dependencies ? Object.keys(pkg.dependencies) : [];
}

// ---------------------------------------------------------------------------
// Negative 1 and 2 — ninth tool and CLI dependency
// ---------------------------------------------------------------------------

describe("p102-28 negative — ninth tool and CLI dependency", () => {
  test("canonical eight names survive full and compact lists; a ninth call is tool_not_found", async () => {
    const engine = new CortexEngine();
    engines.push(engine);
    const human = generateKeypair("pr_p102_human", "human");
    const agent = generateKeypair("pr_p102_agent", "agent", "machine-p102", "pr_p102_human");
    engine.registerPrincipal(human);
    engine.registerPrincipal(agent);
    const caller = makeCaller(engine, agent, "scope:private");

    expect([...TOOL_NAMES]).toEqual([...CANONICAL_TOOL_NAMES]);

    const listParams: Array<Record<string, unknown>> = [{}, { compact: true }];
    for (const params of listParams) {
      const listed = toolResult(await caller.call("tools/list", params));
      const names = (listed.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(names).toHaveLength(8);
      expect(names).toEqual([...CANONICAL_TOOL_NAMES]);
      expect(new Set(names).size).toBe(8);
    }

    const ninth = await caller.call("tools/call", {
      name: "cortex_cli",
      arguments: { command: "recall" },
    });
    expect(ninth.result).toBeUndefined();
    expect(ninth.error?.code).toBe(-32601);
    expect(ninth.error?.data?.code).toBe("tool_not_found");

    // Matched control: a canonical tool call still succeeds through the same protocol.
    const control = toolResult(
      await caller.rawTool("cortex_work", { action: "list" }),
    );
    expect(Array.isArray(control.structuredContent.work_orders)).toBe(true);
  });

  test("actual MCP sources and runtime deps have no CLI dependency; known-bad imports are caught", () => {
    const files = walkTypeScript(MCP_SRC_ROOT).map((path) => ({
      path,
      text: readFileSync(path, "utf8"),
    }));
    expect(files.length).toBeGreaterThan(0);
    expect(findCliDependencyViolations(files)).toEqual([]);
    expect(runtimeDependencyNames()).not.toContain("@mocaos/cortex-cli");

    const knownBad = [
      {
        path: resolve(MCP_SRC_ROOT, "damaged-package-import.ts"),
        text: 'import { parseArgs } from "@mocaos/cortex-cli";',
      },
      {
        path: resolve(MCP_SRC_ROOT, "damaged-relative-import.ts"),
        text: 'const cli = await import("../../cli/src/commands.ts");',
      },
      {
        path: resolve(MCP_SRC_ROOT, "damaged-own-bin-import.ts"),
        text: 'import { usage } from "./cli.ts";',
      },
    ];
    expect(findCliDependencyViolations(knownBad)).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Negative 3 — stale work failure, scoped controls and retry linkage
// ---------------------------------------------------------------------------

function makeWorkFixture() {
  const clock = { now: T0 };
  const engine = new CortexEngine({ now: () => clock.now });
  engines.push(engine);

  const human = generateKeypair("pr_p102_work_human", "human");
  const creator = generateKeypair(
    "pr_p102_creator",
    "agent",
    "machine-p102-creator",
    "pr_p102_work_human",
  );
  const worker = generateKeypair(
    "pr_p102_worker",
    "agent",
    "machine-p102-worker",
    "pr_p102_work_human",
  );
  for (const principal of [human, creator, worker]) engine.registerPrincipal(principal);
  engine.createScope({ id: SCOPE_A, name: "p102 negative A", kind: "team" }, human);
  engine.createScope({ id: SCOPE_B, name: "p102 negative B", kind: "team" }, human);

  return {
    engine,
    clock,
    creator,
    worker,
    creatorMcp: makeCaller(engine, creator, SCOPE_A),
    workerMcp: makeCaller(engine, worker, SCOPE_A),
    restrictedWorkerMcp: makeCaller(engine, worker, SCOPE_B, [SCOPE_B]),
  };
}

function failAudits(engine: CortexEngine, scopeId: string, orderId: string) {
  return engine
    .listAuditEntries(scopeId)
    .filter(
      (entry) => entry.entryType === "work_order.fail" && entry.targetId === orderId,
    );
}

describe("p102-28 negative — stale work failure and matched recovery", () => {
  test("stale generation, decoy scope, restricted caller and non-creator retry fail closed; fresh fail and creator retry recover", async () => {
    const f = makeWorkFixture();

    const created = toolResult(
      await f.creatorMcp.rawTool("cortex_work", {
        action: "create",
        kind: "repair",
        title: "p102 stale-generation negative",
        scope_id: SCOPE_A,
        operation: { target: "belief:p102-negative", revision: 3 },
      }),
    );
    const orderId = created.structuredContent.work_orders[0].id as string;
    expect(orderId).toMatch(/^wo_/);
    expect(f.engine.getWorkOrder(orderId)).toMatchObject({
      status: "open",
      scopeId: SCOPE_A,
      kind: "repair",
      createdBy: f.creator.principalId,
    });

    const claim1 = toolResult(
      await f.workerMcp.rawTool("cortex_work", {
        action: "claim",
        id: orderId,
        scope_id: SCOPE_A,
        lease_seconds: 30,
      }),
    );
    expect(claim1.structuredContent.claimed.generation).toBe(1);
    expect(f.engine.getWorkOrder(orderId)).toMatchObject({
      status: "claimed",
      generation: 1,
      attempt: 1,
      leaseOwner: f.worker.principalId,
    });

    // Expire the first lease and reclaim: generation advances to 2.
    f.clock.now += 30_001;
    toolResult(
      await f.workerMcp.rawTool("cortex_work", {
        action: "claim",
        id: orderId,
        scope_id: SCOPE_A,
        lease_seconds: 30,
      }),
    );
    const claimed = f.engine.getWorkOrder(orderId);
    expect(claimed).toMatchObject({
      status: "claimed",
      generation: 2,
      attempt: 2,
      leaseOwner: f.worker.principalId,
    });
    const frozenClaimed = JSON.parse(JSON.stringify(claimed)) as typeof claimed;
    expect(failAudits(f.engine, SCOPE_A, orderId)).toHaveLength(0);

    // Known-bad 1: a late fail from the superseded generation 1 must stop.
    const staleFailure = failureOf(
      await f.workerMcp.rawTool("cortex_work", {
        action: "fail",
        id: orderId,
        scope_id: SCOPE_A,
        code: "transient",
        retryable: true,
        generation: 1,
      }),
    );
    expect(staleFailure.code.length).toBeGreaterThan(0);
    expect(
      staleFailure.cortexCode === "work_order.stale_lease" ||
        staleFailure.code === "lease_expired",
    ).toBe(true);
    expect(staleFailure.retryable).toBe(false);
    expect(f.engine.getWorkOrder(orderId)).toEqual(frozenClaimed);
    expect(failAudits(f.engine, SCOPE_A, orderId)).toHaveLength(0);

    // Known-bad 2: omitting generation on a reassigned lease is not legacy-compatible.
    const missingGeneration = failureOf(
      await f.workerMcp.rawTool("cortex_work", {
        action: "fail",
        id: orderId,
        scope_id: SCOPE_A,
        code: "transient",
        retryable: true,
      }),
    );
    expect(
      missingGeneration.cortexCode === "work_order.stale_lease" ||
        missingGeneration.code === "lease_expired",
    ).toBe(true);
    expect(f.engine.getWorkOrder(orderId)).toEqual(frozenClaimed);

    // Known-bad 3: a decoy concrete scope cannot mutate the order.
    const decoyScope = failureOf(
      await f.workerMcp.rawTool("cortex_work", {
        action: "fail",
        id: orderId,
        scope_id: SCOPE_B,
        code: "transient",
        retryable: true,
        generation: 2,
      }),
    );
    expect(decoyScope.code).toBe("scope_violation");
    expect(f.engine.getWorkOrder(orderId)).toEqual(frozenClaimed);

    // Known-bad 4: an allowlisted caller outside the order's scope cannot fail it
    // and receives no disclosure of the order's scope.
    const restrictedBody = await f.restrictedWorkerMcp.rawTool("cortex_work", {
      action: "fail",
      id: orderId,
      code: "transient",
      retryable: true,
      generation: 2,
    });
    const restricted = failureOf(restrictedBody);
    expect(restricted.code).toBe("scope_violation");
    expect(JSON.stringify(restrictedBody)).not.toContain(SCOPE_A);
    expect(f.engine.getWorkOrder(orderId)).toEqual(frozenClaimed);

    // Matched recovery control: the current generation exactly matches and fails
    // retryably into an open order with 4 s backoff and one signed fail audit.
    const freshFailBody = await f.workerMcp.rawTool("cortex_work", {
      action: "fail",
      id: orderId,
      scope_id: SCOPE_A,
      code: "transient",
      retryable: true,
      generation: 2,
    });
    const freshFail = toolResult(freshFailBody);
    expect(freshFail.structuredContent.work_orders[0].id).toBe(orderId);
    expect(freshFail.structuredContent.work_orders[0].status).toBe("open");
    expect(freshFail.structuredContent.work_orders[0].generation).toBe(2);
    const retryableOrder = f.engine.getWorkOrder(orderId);
    expect(retryableOrder).toMatchObject({
      status: "open",
      generation: 2,
      attempt: 2,
      failureCode: "transient",
    });
    expect(retryableOrder?.nextEligibleAt).toBe(f.clock.now + 4_000);
    const afterFirstFail = failAudits(f.engine, SCOPE_A, orderId);
    expect(afterFirstFail).toHaveLength(1);
    expect(afterFirstFail[0]?.signedBy).toBe(f.worker.principalId);
    expect(afterFirstFail[0]?.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(afterFirstFail[0]?.metadata).toMatchObject({
      code: "transient",
      retryable: true,
      terminal: false,
      generation: 2,
      attempt: 2,
    });

    // Retry while the order is merely retryable-open must not create a successor.
    const openRetry = failureOf(
      await f.creatorMcp.rawTool("cortex_work", {
        action: "retry",
        id: orderId,
        scope_id: SCOPE_A,
      }),
    );
    expect(
      openRetry.cortexCode === "work_order.not_failed" ||
        /not terminal failed/iu.test(openRetry.message),
    ).toBe(true);
    expect(f.engine.listWorkOrders(SCOPE_A)).toHaveLength(1);

    // Consume the third attempt at the scheduled boundary and exhaust it.
    f.clock.now = retryableOrder?.nextEligibleAt as number;
    const claim3 = toolResult(
      await f.workerMcp.rawTool("cortex_work", {
        action: "claim",
        id: orderId,
        scope_id: SCOPE_A,
        lease_seconds: 30,
      }),
    );
    expect(claim3.structuredContent.claimed.generation).toBe(3);
    expect(f.engine.getWorkOrder(orderId)).toMatchObject({
      status: "claimed",
      generation: 3,
      attempt: 3,
    });

    // Retry while a live generation-3 lease is claimed is still non-terminal.
    const liveRetry = failureOf(
      await f.creatorMcp.rawTool("cortex_work", {
        action: "retry",
        id: orderId,
        scope_id: SCOPE_A,
      }),
    );
    expect(
      liveRetry.cortexCode === "work_order.not_failed" ||
        /not terminal failed/iu.test(liveRetry.message),
    ).toBe(true);
    expect(f.engine.listWorkOrders(SCOPE_A)).toHaveLength(1);

    const terminalBody = await f.workerMcp.rawTool("cortex_work", {
      action: "fail",
      id: orderId,
      scope_id: SCOPE_A,
      code: "transient",
      retryable: true,
      generation: 3,
    });
    toolResult(terminalBody);
    const terminal = f.engine.getWorkOrder(orderId);
    expect(terminal).toMatchObject({
      status: "failed",
      generation: 3,
      attempt: 3,
      failureCode: "transient",
    });
    const afterTerminalFail = failAudits(f.engine, SCOPE_A, orderId);
    expect(afterTerminalFail).toHaveLength(2);
    expect(afterTerminalFail[1]?.metadata).toMatchObject({
      code: "transient",
      retryable: true,
      terminal: true,
      generation: 3,
      attempt: 3,
    });
    const frozenTerminal = JSON.parse(JSON.stringify(terminal)) as typeof terminal;

    // Known-bad 5: retry with a decoy scope is rejected before creating a successor.
    const decoyRetry = failureOf(
      await f.creatorMcp.rawTool("cortex_work", {
        action: "retry",
        id: orderId,
        scope_id: SCOPE_B,
      }),
    );
    expect(decoyRetry.code).toBe("scope_violation");
    expect(f.engine.listWorkOrders(SCOPE_A)).toHaveLength(1);
    expect(f.engine.listWorkOrders(SCOPE_B)).toHaveLength(0);

    // Known-bad 6: a non-creator cannot retry the terminal failure.
    const foreignRetry = failureOf(
      await f.workerMcp.rawTool("cortex_work", {
        action: "retry",
        id: orderId,
        scope_id: SCOPE_A,
      }),
    );
    expect(foreignRetry.code.length).toBeGreaterThan(0);
    expect(
      foreignRetry.cortexCode === "work_order.not_creator" ||
        /creator/iu.test(foreignRetry.message),
    ).toBe(true);
    expect(f.engine.listWorkOrders(SCOPE_A)).toHaveLength(1);
    expect(f.engine.getWorkOrder(orderId)).toEqual(frozenTerminal);

    // Matched recovery control: the original creator creates one linked open
    // successor without rewriting the terminal parent, and replay is idempotent.
    const retryResult = toolResult(
      await f.creatorMcp.rawTool("cortex_work", {
        action: "retry",
        id: orderId,
        scope_id: SCOPE_A,
      }),
    );
    const successorView = retryResult.structuredContent.work_orders[0] as Record<string, unknown>;
    const successorId = successorView.id as string;
    expect(successorId).toMatch(/^wo_retry_/);
    expect(successorId).not.toBe(orderId);
    expect(successorView.status).toBe("open");
    expect(successorView.generation).toBe(0);
    expect((successorView.operation as Record<string, unknown>).retryOf).toBe(orderId);
    const successor = f.engine.getWorkOrder(successorId);
    expect(successor).toMatchObject({
      scopeId: SCOPE_A,
      kind: "repair",
      status: "open",
      createdBy: f.creator.principalId,
      generation: 0,
      attempt: 0,
    });
    expect(successor?.operation.retryOf).toBe(orderId);
    expect(successor?.operation.target).toBe("belief:p102-negative");
    expect(f.engine.getWorkOrder(orderId)).toEqual(frozenTerminal);
    expect(f.engine.listWorkOrders(SCOPE_A)).toHaveLength(2);

    const replayResult = toolResult(
      await f.creatorMcp.rawTool("cortex_work", {
        action: "retry",
        id: orderId,
        scope_id: SCOPE_A,
      }),
    );
    expect(replayResult.structuredContent.work_orders[0].id).toBe(successorId);
    expect(f.engine.listWorkOrders(SCOPE_A)).toHaveLength(2);

    expect(f.engine.verifyAuditChain().ok).toBe(true);
  });
});
