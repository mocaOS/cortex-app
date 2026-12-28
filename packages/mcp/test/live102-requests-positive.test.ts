/**
 * Live 102 — positive MCP request consumer test.
 *
 * The canonical stdio and HTTP MCP transports must accept the same snake_case
 * recall restrictions, translate them once into the core recall request (rows
 * plus applied receipt and clock interpretation), and expose equivalent
 * generation-aware `cortex_work` fail/retry effects with a valid signed audit
 * chain. The test exercises the real product protocol boundaries and checks
 * independently seeded row selection rather than only transport equality.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { createMcpHttpHandler, runStdioServer } from "../src/index.ts";

const PROTOCOL_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
const SCOPE_ID = "scope:live102-mcp";
const QUERY = "amberquarry dispatch checklist";

const T = Date.UTC(2026, 11, 28, 2, 0, 0);
const T1 = T - 120_000;
const T2 = T - 60_000;
const T3 = T + 60_000;
const DAY = 86_400_000;

const HUMAN = generateKeypair("pr_live102_human", "human");
const AGENT = generateKeypair("pr_live102_agent", "agent", "machine-live102", "pr_live102_human");

const TARGET_EVIDENCE = "ev_live102_ops_target";
const SALES_EVIDENCE = "ev_live102_sales_other";
const LATE_EVIDENCE = "ev_live102_ops_late";
const OLD_EVIDENCE = "ev_live102_ops_old";

type JsonObject = Record<string, unknown>;

interface JsonRpcBody {
  error?: { code?: unknown; message?: unknown; data?: JsonObject };
  result?: {
    isError?: unknown;
    structuredContent?: unknown;
    [key: string]: unknown;
  };
}

interface RecallFixture {
  engine: CortexEngine;
  http: (name: string, args: JsonObject) => Promise<JsonRpcBody>;
  stdio: (name: string, args: JsonObject) => Promise<JsonRpcBody>;
}

interface WorkFixture {
  engine: CortexEngine;
  call: (name: string, args: JsonObject) => Promise<JsonRpcBody>;
}

const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function makeHttpCaller(
  engine: CortexEngine,
  signer: PrincipalKeypair,
): (name: string, args: JsonObject) => Promise<JsonRpcBody> {
  const handler = createMcpHttpHandler(engine, signer, {
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
  });
  return async (name, args) => {
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "http-live102",
          method: "tools/call",
          params: { name, arguments: args, _meta: PROTOCOL_META },
        }),
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as JsonRpcBody;
  };
}

function makeStdioCaller(
  engine: CortexEngine,
  signer: PrincipalKeypair,
): (name: string, args: JsonObject) => Promise<JsonRpcBody> {
  return async (name, args) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const running = runStdioServer(engine, signer, {
      input,
      output,
      defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "stdio-live102",
        method: "tools/call",
        params: { name, arguments: args, _meta: PROTOCOL_META },
      })}\n`,
    );
    input.end();
    await running;

    const lines = chunks
      .join("")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0] as string) as JsonRpcBody;
  };
}

async function createSeededEngine(clock: () => number): Promise<CortexEngine> {
  const engine = new CortexEngine({ now: clock });
  engines.push(engine);
  engine.registerPrincipal(HUMAN);
  engine.registerPrincipal(AGENT);
  engine.createScope({ id: SCOPE_ID, name: "Live 102 MCP", kind: "team" }, HUMAN);

  await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      evidenceId: TARGET_EVIDENCE,
      content: `${QUERY} for Atlas maintenance approved by operations`,
      sourceClass: "human_document",
      validAt: T,
      recordedAt: T1,
      metadata: {
        labels: { team: "ops", route: "primary" },
        pageSlug: "ops-handbook",
      },
    },
    HUMAN,
  );
  await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      evidenceId: SALES_EVIDENCE,
      content: `${QUERY} for Atlas maintenance approved by sales`,
      sourceClass: "human_document",
      validAt: T,
      recordedAt: T1,
      metadata: {
        labels: { team: "sales", route: "secondary" },
        pageSlug: "sales-handbook",
      },
    },
    HUMAN,
  );
  await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      evidenceId: LATE_EVIDENCE,
      content: `${QUERY} for Atlas maintenance late revision`,
      sourceClass: "human_document",
      validAt: T,
      recordedAt: T3,
      metadata: {
        labels: { team: "ops", route: "secondary" },
        pageSlug: "ops-handbook",
      },
    },
    HUMAN,
  );
  await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      evidenceId: OLD_EVIDENCE,
      content: `${QUERY} for Atlas maintenance old revision`,
      sourceClass: "human_document",
      validAt: T - 10 * DAY,
      recordedAt: T1,
      metadata: {
        labels: { team: "ops", route: "secondary" },
        pageSlug: "ops-handbook",
      },
    },
    HUMAN,
  );
  return engine;
}

async function makeRecallFixture(): Promise<RecallFixture> {
  const engine = await createSeededEngine(() => T);
  return {
    engine,
    http: makeHttpCaller(engine, AGENT),
    stdio: makeStdioCaller(engine, AGENT),
  };
}

async function makeWorkFixture(
  clock: () => number,
  transport: "http" | "stdio",
): Promise<WorkFixture> {
  const engine = await createSeededEngine(clock);
  const http = makeHttpCaller(engine, AGENT);
  const stdio = makeStdioCaller(engine, AGENT);
  return { engine, call: transport === "http" ? http : stdio };
}

function okTool(body: JsonRpcBody): JsonObject {
  expect(body.error).toBeUndefined();
  const result = body.result;
  expect(result).toBeDefined();
  expect(result?.isError).toBeUndefined();
  const structured = result?.structuredContent;
  expect(structured !== null && typeof structured === "object" && !Array.isArray(structured)).toBe(
    true,
  );
  return structured as JsonObject;
}

function comparableRecall(structured: JsonObject): JsonObject {
  const copy = JSON.parse(JSON.stringify(structured)) as JsonObject;
  const stats = copy["stats"];
  if (stats !== null && typeof stats === "object" && !Array.isArray(stats)) {
    const record = stats as JsonObject;
    delete record["latency_ms"];
    delete record["rerank_ms"];
  }
  return copy;
}

function itemIds(structured: JsonObject): string[] {
  const items = structured["items"];
  expect(Array.isArray(items)).toBe(true);
  return (items as unknown[]).map((item) => String((item as JsonObject)["id"]));
}

function restrictionReceipt(
  structured: JsonObject,
): { schema?: unknown; fields?: unknown } | undefined {
  const value = structured["recall_restrictions"] ?? structured["recallRestrictions"];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as { schema?: unknown; fields?: unknown })
    : undefined;
}

function expectReceiptFields(structured: JsonObject, expected: readonly string[]): void {
  const receipt = restrictionReceipt(structured);
  expect(receipt).toBeDefined();
  expect(receipt?.schema).toBe("cortex/recall-restrictions@1");
  const fields = receipt?.fields;
  expect(Array.isArray(fields)).toBe(true);
  const list = fields as unknown[];
  expect(list.every((field) => typeof field === "string")).toBe(true);
  expect([...list].sort()).toEqual([...expected].sort());
}

function timeInterpretation(structured: JsonObject): JsonObject | undefined {
  const value = structured["time_interpretation"] ?? structured["timeInterpretation"];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function camelOrSnake(record: JsonObject, camel: string, snake: string): unknown {
  return record[camel] ?? record[snake];
}

function expectClockInterpretation(
  structured: JsonObject,
  expected: {
    referenceTime: number;
    timeZone: string;
    anchorSource: string;
    eventInterval?: { start: number; end: number };
  },
): void {
  const interpretation = timeInterpretation(structured);
  expect(interpretation).toBeDefined();
  if (!interpretation) return;
  expect(camelOrSnake(interpretation, "referenceTime", "reference_time")).toBe(
    expected.referenceTime,
  );
  expect(camelOrSnake(interpretation, "timeZone", "time_zone")).toBe(expected.timeZone);
  expect(camelOrSnake(interpretation, "anchorSource", "anchor_source")).toBe(
    expected.anchorSource,
  );
  if (expected.eventInterval !== undefined) {
    expect(camelOrSnake(interpretation, "eventInterval", "event_interval")).toEqual(
      expected.eventInterval,
    );
  }
}

function workOrders(structured: JsonObject): JsonObject[] {
  const orders = structured["work_orders"];
  expect(Array.isArray(orders)).toBe(true);
  const list = (orders as unknown[]).filter(
    (order) => order !== null && typeof order === "object" && !Array.isArray(order),
  );
  return list as JsonObject[];
}

function firstWorkOrder(structured: JsonObject): JsonObject {
  const orders = workOrders(structured);
  expect(orders.length).toBeGreaterThan(0);
  return orders[0] as JsonObject;
}

function successorView(structured: JsonObject, parentId: string): JsonObject {
  const selector = (order: JsonObject): boolean => String(order["id"]) !== parentId;
  const successor = workOrders(structured).find(selector);
  expect(successor).toBeDefined();
  return successor as JsonObject;
}

function claimedLease(structured: JsonObject): JsonObject {
  const claimed = structured["claimed"];
  expect(claimed !== null && typeof claimed === "object" && !Array.isArray(claimed)).toBe(true);
  return claimed as JsonObject;
}

function attemptCount(view: JsonObject): number | undefined {
  const raw = view["attempts"] ?? view["attempt"];
  return typeof raw === "number" ? raw : undefined;
}

function auditMetadata(entry: ReturnType<CortexEngine["listAuditEntries"]>[number]): JsonObject {
  const raw = (entry as { metadata?: unknown }).metadata;
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as JsonObject) : {};
}

describe("live102 MCP request positive", () => {
  test("canonical stdio and HTTP accept all seven restrictions with the same independently selected rows", async () => {
    const fixture = await makeRecallFixture();
    const args: JsonObject = {
      query: QUERY,
      scope_id: SCOPE_ID,
      k: 10,
      max_tokens: 2000,
      as_of_recorded: new Date(T2).toISOString(),
      reference_time: T,
      time_zone: "America/New_York",
      event_interval: { start: T - 60_000, end: T + 60_000 },
      labels: { all: { team: "ops" } },
      page_slug: "ops-handbook",
      source_context_tokens: 64,
    };
    const expectedFields = [
      "asOfRecorded",
      "pageSlug",
      "referenceTime",
      "timeZone",
      "eventInterval",
      "labels",
      "sourceContextTokens",
    ];

    const httpStructured = okTool(await fixture.http("cortex_recall", args));
    const stdioStructured = okTool(await fixture.stdio("cortex_recall", args));

    // Independent oracle: only the target satisfies all four selection predicates.
    expect(httpStructured["status"]).toBe("ok");
    expect(stdioStructured["status"]).toBe("ok");
    expect(itemIds(httpStructured)).toEqual([TARGET_EVIDENCE]);
    expect(itemIds(stdioStructured)).toEqual([TARGET_EVIDENCE]);
    expect(comparableRecall(stdioStructured)).toEqual(comparableRecall(httpStructured));
    expectReceiptFields(httpStructured, expectedFields);
    expectReceiptFields(stdioStructured, expectedFields);
    expectClockInterpretation(httpStructured, {
      referenceTime: T,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      eventInterval: { start: T - 60_000, end: T + 60_000 },
    });
    expectClockInterpretation(stdioStructured, {
      referenceTime: T,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      eventInterval: { start: T - 60_000, end: T + 60_000 },
    });
  });

  test("each restriction is accepted singly and reference_time accepts a timestamp string", async () => {
    const fixture = await makeRecallFixture();
    const singleCases: Array<{ field: string; args: JsonObject }> = [
      { field: "asOfRecorded", args: { as_of_recorded: new Date(T2).toISOString() } },
      { field: "referenceTime", args: { reference_time: T } },
      { field: "timeZone", args: { time_zone: "America/New_York" } },
      { field: "eventInterval", args: { event_interval: { start: T - 60_000, end: T + 60_000 } } },
      { field: "labels", args: { labels: { all: { team: "ops" } } } },
      { field: "pageSlug", args: { page_slug: "ops-handbook" } },
      { field: "sourceContextTokens", args: { source_context_tokens: 64 } },
    ];

    for (const entry of singleCases) {
      const args: JsonObject = {
        query: QUERY,
        scope_id: SCOPE_ID,
        k: 6,
        max_tokens: 2000,
        ...entry.args,
      };
      const httpStructured = okTool(await fixture.http("cortex_recall", args));
      const stdioStructured = okTool(await fixture.stdio("cortex_recall", args));

      expect(comparableRecall(stdioStructured)).toEqual(comparableRecall(httpStructured));
      expectReceiptFields(httpStructured, [entry.field]);
      expectReceiptFields(stdioStructured, [entry.field]);

      const ids = itemIds(httpStructured);
      expect(ids).toContain(TARGET_EVIDENCE);
      if (entry.field === "asOfRecorded") {
        expect(ids).toContain(SALES_EVIDENCE);
        expect(ids).not.toContain(LATE_EVIDENCE);
      } else if (entry.field === "labels") {
        expect(ids).not.toContain(SALES_EVIDENCE);
        expect(ids).toContain(OLD_EVIDENCE);
        expect(ids).toContain(LATE_EVIDENCE);
      } else if (entry.field === "eventInterval") {
        expect(ids).toContain(SALES_EVIDENCE);
        expect(ids).not.toContain(OLD_EVIDENCE);
      } else if (entry.field === "referenceTime") {
        expectClockInterpretation(httpStructured, {
          referenceTime: T,
          timeZone: "UTC",
          anchorSource: "referenceTime",
        });
      } else if (entry.field === "timeZone") {
        const interpretation = timeInterpretation(httpStructured);
        expect(interpretation).toBeDefined();
        expect(
          interpretation ? camelOrSnake(interpretation, "timeZone", "time_zone") : undefined,
        ).toBe("America/New_York");
      }
    }

    const stringTimeArgs: JsonObject = {
      query: QUERY,
      scope_id: SCOPE_ID,
      k: 6,
      max_tokens: 2000,
      reference_time: new Date(T).toISOString(),
    };
    const httpString = okTool(await fixture.http("cortex_recall", stringTimeArgs));
    const stdioString = okTool(await fixture.stdio("cortex_recall", stringTimeArgs));
    expect(comparableRecall(stdioString)).toEqual(comparableRecall(httpString));
    expect(itemIds(httpString)).toContain(TARGET_EVIDENCE);
    expectReceiptFields(httpString, ["referenceTime"]);
    expectReceiptFields(stdioString, ["referenceTime"]);
    expectClockInterpretation(httpString, {
      referenceTime: T,
      timeZone: "UTC",
      anchorSource: "referenceTime",
    });
  });

  test("filtered emptiness under restrictions is honest and acknowledged on both transports", async () => {
    const fixture = await makeRecallFixture();
    const args: JsonObject = {
      query: QUERY,
      scope_id: SCOPE_ID,
      k: 6,
      max_tokens: 2000,
      as_of_recorded: new Date(T2).toISOString(),
      reference_time: T,
      time_zone: "UTC",
      event_interval: { start: T - 60_000, end: T + 60_000 },
      labels: { all: { team: "ghost" } },
      page_slug: "ghost-page",
      source_context_tokens: 48,
    };
    const expectedFields = [
      "asOfRecorded",
      "pageSlug",
      "referenceTime",
      "timeZone",
      "eventInterval",
      "labels",
      "sourceContextTokens",
    ];
    const httpStructured = okTool(await fixture.http("cortex_recall", args));
    const stdioStructured = okTool(await fixture.stdio("cortex_recall", args));

    expect(httpStructured["status"]).toBe("nothing_known");
    expect(stdioStructured["status"]).toBe("nothing_known");
    expect(itemIds(httpStructured)).toEqual([]);
    expect(itemIds(stdioStructured)).toEqual([]);
    expect(comparableRecall(stdioStructured)).toEqual(comparableRecall(httpStructured));
    expectReceiptFields(httpStructured, expectedFields);
    expectReceiptFields(stdioStructured, expectedFields);
    expectClockInterpretation(httpStructured, {
      referenceTime: T,
      timeZone: "UTC",
      anchorSource: "referenceTime",
      eventInterval: { start: T - 60_000, end: T + 60_000 },
    });
  });

  test("reference_time and time_zone drive the same relative calendar interpretation over both transports", async () => {
    const fixture = await makeRecallFixture();
    const args: JsonObject = {
      query: `${QUERY} today`,
      scope_id: SCOPE_ID,
      k: 6,
      max_tokens: 2000,
      reference_time: T,
      time_zone: "America/New_York",
    };
    const httpStructured = okTool(await fixture.http("cortex_recall", args));
    const stdioStructured = okTool(await fixture.stdio("cortex_recall", args));
    expect(comparableRecall(stdioStructured)).toEqual(comparableRecall(httpStructured));
    expectReceiptFields(httpStructured, ["referenceTime", "timeZone"]);
    expectReceiptFields(stdioStructured, ["referenceTime", "timeZone"]);

    const expectedWindow = {
      start: Date.UTC(2026, 11, 27, 5, 0, 0),
      end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
    };
    for (const structured of [httpStructured, stdioStructured]) {
      const interpretation = timeInterpretation(structured);
      expect(interpretation).toBeDefined();
      if (!interpretation) continue;
      expect(camelOrSnake(interpretation, "referenceTime", "reference_time")).toBe(T);
      expect(camelOrSnake(interpretation, "timeZone", "time_zone")).toBe("America/New_York");
      expect(camelOrSnake(interpretation, "relativeWindow", "relative_window")).toEqual(
        expectedWindow,
      );
    }
  });

  test("cortex_work fail and retry honor generation, backoff and signed audit effects on both transports", async () => {
    let clock = T;
    const now = () => clock;
    const httpFixture = await makeWorkFixture(now, "http");
    const stdioFixture = await makeWorkFixture(now, "stdio");

    const createArgs: JsonObject = {
      action: "create",
      kind: "compile",
      title: "Live 102 MCP parity",
      operation: { added: [{ claim_key: "live102:mcp-parity" }] },
      scope_id: SCOPE_ID,
    };
    const httpCreated = okTool(await httpFixture.call("cortex_work", createArgs));
    const stdioCreated = okTool(await stdioFixture.call("cortex_work", createArgs));
    expect(stdioCreated).toEqual(httpCreated);
    const workOrderId = String(firstWorkOrder(httpCreated)["id"]);
    const stdioOrderId = String(firstWorkOrder(stdioCreated)["id"]);
    expect(workOrderId).toMatch(/^wo_/);
    expect(stdioOrderId).toBe(workOrderId);
    expect(firstWorkOrder(httpCreated)["status"]).toBe("open");
    expect(firstWorkOrder(httpCreated)["generation"]).toBe(0);

    const claimArgs: JsonObject = {
      action: "claim",
      id: workOrderId,
      lease_seconds: 300,
      scope_id: SCOPE_ID,
    };
    const httpClaim1 = okTool(await httpFixture.call("cortex_work", claimArgs));
    const stdioClaim1 = okTool(await stdioFixture.call("cortex_work", claimArgs));
    expect(stdioClaim1).toEqual(httpClaim1);
    expect(claimedLease(httpClaim1)["generation"]).toBe(1);
    expect(firstWorkOrder(httpClaim1)["status"]).toBe("claimed");
    expect(attemptCount(firstWorkOrder(httpClaim1))).toBe(1);

    const fail1Args: JsonObject = {
      action: "fail",
      id: workOrderId,
      code: "transient_io",
      retryable: true,
      generation: 1,
      scope_id: SCOPE_ID,
    };
    const httpFail1 = okTool(await httpFixture.call("cortex_work", fail1Args));
    const stdioFail1 = okTool(await stdioFixture.call("cortex_work", fail1Args));
    expect(stdioFail1).toEqual(httpFail1);
    expect(firstWorkOrder(httpFail1)["status"]).toBe("open");
    expect(firstWorkOrder(httpFail1)["generation"]).toBe(1);
    expect(attemptCount(firstWorkOrder(httpFail1))).toBe(1);
    expect(JSON.stringify(firstWorkOrder(httpFail1))).toContain("transient_io");
    for (const fixture of [httpFixture, stdioFixture]) {
      const order = fixture.engine.getWorkOrder(workOrderId);
      expect(order?.status).toBe("open");
      expect(order?.generation).toBe(1);
      expect(order?.attempt).toBe(1);
      expect(order?.failureCode).toBe("transient_io");
      expect(order?.nextEligibleAt).toBe(T + 1_000);
    }

    clock = T + 1_000;
    const httpClaim2 = okTool(await httpFixture.call("cortex_work", claimArgs));
    const stdioClaim2 = okTool(await stdioFixture.call("cortex_work", claimArgs));
    expect(stdioClaim2).toEqual(httpClaim2);
    expect(claimedLease(httpClaim2)["generation"]).toBe(2);
    expect(attemptCount(firstWorkOrder(httpClaim2))).toBe(2);

    const fail2Args: JsonObject = {
      action: "fail",
      id: workOrderId,
      code: "transient_io_2",
      retryable: true,
      generation: 2,
      scope_id: SCOPE_ID,
    };
    const httpFail2 = okTool(await httpFixture.call("cortex_work", fail2Args));
    const stdioFail2 = okTool(await stdioFixture.call("cortex_work", fail2Args));
    expect(stdioFail2).toEqual(httpFail2);
    expect(firstWorkOrder(httpFail2)["status"]).toBe("open");
    expect(attemptCount(firstWorkOrder(httpFail2))).toBe(2);
    for (const fixture of [httpFixture, stdioFixture]) {
      const order = fixture.engine.getWorkOrder(workOrderId);
      expect(order?.status).toBe("open");
      expect(order?.generation).toBe(2);
      expect(order?.attempt).toBe(2);
      expect(order?.failureCode).toBe("transient_io_2");
      expect(order?.nextEligibleAt).toBe(T + 5_000);
    }

    clock = T + 5_000;
    const httpClaim3 = okTool(await httpFixture.call("cortex_work", claimArgs));
    const stdioClaim3 = okTool(await stdioFixture.call("cortex_work", claimArgs));
    expect(stdioClaim3).toEqual(httpClaim3);
    expect(claimedLease(httpClaim3)["generation"]).toBe(3);
    expect(attemptCount(firstWorkOrder(httpClaim3))).toBe(3);

    const fail3Args: JsonObject = {
      action: "fail",
      id: workOrderId,
      code: "terminal_parse",
      retryable: false,
      generation: 3,
      scope_id: SCOPE_ID,
    };
    const httpFail3 = okTool(await httpFixture.call("cortex_work", fail3Args));
    const stdioFail3 = okTool(await stdioFixture.call("cortex_work", fail3Args));
    expect(stdioFail3).toEqual(httpFail3);
    expect(["failed", "expired"]).toContain(String(firstWorkOrder(httpFail3)["status"]));
    expect(attemptCount(firstWorkOrder(httpFail3))).toBe(3);
    expect(JSON.stringify(firstWorkOrder(httpFail3))).toContain("terminal_parse");
    for (const fixture of [httpFixture, stdioFixture]) {
      const order = fixture.engine.getWorkOrder(workOrderId);
      expect(order?.status).toBe("failed");
      expect(order?.generation).toBe(3);
      expect(order?.attempt).toBe(3);
      expect(order?.nextEligibleAt ?? 0).toBe(0);
      expect(order?.failureCode).toBe("terminal_parse");
    }

    const retryArgs: JsonObject = {
      action: "retry",
      id: workOrderId,
      scope_id: SCOPE_ID,
    };
    const httpRetried = okTool(await httpFixture.call("cortex_work", retryArgs));
    const stdioRetried = okTool(await stdioFixture.call("cortex_work", retryArgs));
    expect(stdioRetried).toEqual(httpRetried);
    const retriedOrder = successorView(httpRetried, workOrderId);
    const successorId = String(retriedOrder["id"]);
    expect(successorId).not.toBe(workOrderId);
    expect(successorId).toMatch(/^wo_retry_/);
    expect(String(successorView(stdioRetried, workOrderId)["id"])).toBe(successorId);
    expect(retriedOrder["status"]).toBe("open");
    expect(retriedOrder["generation"]).toBe(0);
    expect(attemptCount(retriedOrder) ?? 0).toBe(0);

    const retriedAgain = okTool(await httpFixture.call("cortex_work", retryArgs));
    expect(String(successorView(retriedAgain, workOrderId)["id"])).toBe(successorId);

    for (const fixture of [httpFixture, stdioFixture]) {
      const parent = fixture.engine.getWorkOrder(workOrderId);
      expect(parent?.status).toBe("failed");
      const successor = fixture.engine.getWorkOrder(successorId);
      expect(successor).toBeDefined();
      expect(successor?.scopeId).toBe(SCOPE_ID);
      expect(successor?.kind).toBe("compile");
      expect(successor?.createdBy).toBe(AGENT.principalId);
      expect(successor?.operation["retryOf"]).toBe(workOrderId);
      expect(successor?.status).toBe("open");
      expect(successor?.generation).toBe(0);
      expect(successor?.attempt).toBe(0);
      expect(fixture.engine.listWorkOrders(SCOPE_ID)).toHaveLength(2);

      const report = fixture.engine.verifyAuditChain();
      expect(report.ok).toBe(true);
      expect(report.failures).toEqual([]);

      const entries = fixture.engine.listAuditEntries(SCOPE_ID);
      const failEntries = entries.filter(
        (entry) => entry.entryType === "work_order.fail" && entry.targetId === workOrderId,
      );
      expect(failEntries).toHaveLength(3);
      const [firstFail, secondFail, terminalFail] = failEntries;
      expect(auditMetadata(firstFail as (typeof failEntries)[number])).toMatchObject({
        code: "transient_io",
        retryable: true,
        terminal: false,
        generation: 1,
        attempt: 1,
      });
      expect(auditMetadata(secondFail as (typeof failEntries)[number])).toMatchObject({
        code: "transient_io_2",
        retryable: true,
        terminal: false,
        generation: 2,
        attempt: 2,
      });
      expect(auditMetadata(terminalFail as (typeof failEntries)[number])).toMatchObject({
        code: "terminal_parse",
        retryable: false,
        terminal: true,
        generation: 3,
        attempt: 3,
      });

      const workEntries = entries.filter(
        (entry) => entry.targetId === workOrderId || entry.targetId === successorId,
      );
      expect(workEntries.length).toBeGreaterThanOrEqual(8);
      for (const entry of workEntries) {
        expect(entry.signedBy).toBe(AGENT.principalId);
        const signature = (entry as { signature?: unknown }).signature;
        expect(typeof signature).toBe("string");
        expect((signature as string).length).toBeGreaterThan(0);
      }
      const successorCreate = entries.find(
        (entry) => entry.entryType === "work_order.create" && entry.targetId === successorId,
      );
      expect(successorCreate).toBeDefined();
    }
  });
});
