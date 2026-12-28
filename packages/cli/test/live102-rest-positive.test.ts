/**
 * p102-18 positive consumer — REST recall restrictions, actual daemon
 * responses and OpenAPI schema/fixture conformance.
 *
 * Independent oracle: a disposable real SQLite engine behind the live HTTP
 * handle, the frozen p99-wire fixtures, and the repository OpenAPI document
 * parsed with Bun.YAML. No product helper seeds the expected rows, receipts
 * or documented schema fields.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  ApiKeyStore,
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;
type Schema = Record<string, any>;

interface OpenApiDoc {
  paths?: Record<string, Record<string, any>>;
  components?: { schemas?: Record<string, Schema> };
}

const RESTRICTION_FIELDS = [
  "asOfRecorded",
  "pageSlug",
  "referenceTime",
  "timeZone",
  "eventInterval",
  "labels",
  "sourceContextTokens",
] as const;

const RECEIPT_SCHEMA = "cortex/recall-restrictions@1";
const OPENAPI_URL = new URL("../../../apps/docs/apis/openapi.yaml", import.meta.url);
const FIXTURE_URL = new URL(
  "../../../evals/conformance/fixtures/p99-wire.json",
  import.meta.url,
);
const BASE_NOW = Date.UTC(2026, 11, 28, 12);

function parseYaml(text: string): unknown {
  const yaml = (Bun as unknown as { YAML?: { parse(source: string): unknown } }).YAML;
  if (!yaml || typeof yaml.parse !== "function") {
    throw new Error("Bun.YAML.parse is unavailable");
  }
  return yaml.parse(text);
}

const openapi = parseYaml(readFileSync(OPENAPI_URL, "utf8")) as OpenApiDoc;

interface WireCase {
  id: string;
  family: string;
  wire: string;
  expected: { ok: boolean; code?: string };
}

const wireCases = (
  JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as { cases: WireCase[] }
).cases;

function isObjectValue(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((entry, index) => sameJson(entry, right[index]))
    );
  }
  if (isObjectValue(left) && isObjectValue(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.prototype.hasOwnProperty.call(right, key) &&
          sameJson(left[key], right[key]),
      )
    );
  }
  return false;
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesType(name: string, value: unknown): boolean {
  switch (name) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return isObjectValue(value);
    default:
      return true;
  }
}

/** Resolve local JSON-pointer `$ref` links in the parsed OpenAPI document. */
function resolveNode(doc: OpenApiDoc, node: unknown): unknown {
  let current = node;
  let hops = 0;
  while (isObjectValue(current) && typeof current["$ref"] === "string") {
    if (hops++ > 64) throw new Error("OpenAPI $ref cycle");
    const ref = current["$ref"] as string;
    if (!ref.startsWith("#/")) throw new Error(`unsupported OpenAPI $ref ${ref}`);
    let target: unknown = doc;
    for (const raw of ref.slice(2).split("/")) {
      const key = raw.replace(/~1/gu, "/").replace(/~0/gu, "~");
      target = isObjectValue(target) ? target[key] : undefined;
    }
    if (target === null || typeof target !== "object") {
      throw new Error(`unresolved OpenAPI $ref ${ref}`);
    }
    current = target;
  }
  return current;
}

/** Validate a JSON value against the OpenAPI 3.1 subset used by these schemas. */
function validateSchema(
  doc: OpenApiDoc,
  rawSchema: unknown,
  value: unknown,
  path: string,
  errors: string[],
): void {
  if (rawSchema === true) return;
  if (rawSchema === false) {
    errors.push(`${path}: rejected by false schema`);
    return;
  }
  if (!isObjectValue(rawSchema)) return;
  const schema = resolveNode(doc, rawSchema) as Schema;
  if (!isObjectValue(schema)) return;
  if (value === null && schema["nullable"] === true) return;

  if (Array.isArray(schema["oneOf"])) {
    const branches = schema["oneOf"] as unknown[];
    const matched = branches.some((branch) => {
      const trial: string[] = [];
      validateSchema(doc, branch, value, path, trial);
      return trial.length === 0;
    });
    if (!matched) {
      const trial: string[] = [];
      if (branches.length > 0) validateSchema(doc, branches[0], value, path, trial);
      errors.push(
        `${path}: matched no oneOf branch${trial.length > 0 ? ` (${trial[0]})` : ""}`,
      );
    }
  }
  if (Array.isArray(schema["anyOf"])) {
    const branches = schema["anyOf"] as unknown[];
    const matched = branches.some((branch) => {
      const trial: string[] = [];
      validateSchema(doc, branch, value, path, trial);
      return trial.length === 0;
    });
    if (!matched) errors.push(`${path}: matched no anyOf branch`);
  }
  if (Array.isArray(schema["allOf"])) {
    for (const branch of schema["allOf"] as unknown[]) {
      validateSchema(doc, branch, value, path, errors);
    }
  }

  if (
    Object.prototype.hasOwnProperty.call(schema, "const") &&
    !sameJson(value, schema["const"])
  ) {
    errors.push(
      `${path}: expected const ${JSON.stringify(schema["const"])}, got ${JSON.stringify(value)}`,
    );
  }
  if (
    Array.isArray(schema["enum"]) &&
    !schema["enum"].some((entry: unknown) => sameJson(value, entry))
  ) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not in the documented enum`);
  }

  const rawType = schema["type"];
  if (typeof rawType === "string") {
    if (!matchesType(rawType, value)) {
      errors.push(`${path}: expected ${rawType}, got ${describeValue(value)}`);
    }
  } else if (Array.isArray(rawType)) {
    if (
      !rawType.some(
        (entry) => typeof entry === "string" && matchesType(entry, value),
      )
    ) {
      errors.push(
        `${path}: expected one of ${rawType.join("|")}, got ${describeValue(value)}`,
      );
    }
  }

  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      errors.push(`${path}: ${value} is below minimum ${schema["minimum"]}`);
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      errors.push(`${path}: ${value} is above maximum ${schema["maximum"]}`);
    }
    if (
      typeof schema["exclusiveMinimum"] === "number" &&
      value <= schema["exclusiveMinimum"]
    ) {
      errors.push(`${path}: ${value} is not above exclusiveMinimum`);
    }
    if (
      typeof schema["exclusiveMaximum"] === "number" &&
      value >= schema["exclusiveMaximum"]
    ) {
      errors.push(`${path}: ${value} is not below exclusiveMaximum`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      errors.push(`${path}: string is shorter than minLength ${schema["minLength"]}`);
    }
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) {
      errors.push(`${path}: string is longer than maxLength ${schema["maxLength"]}`);
    }
    if (typeof schema["pattern"] === "string") {
      try {
        if (!new RegExp(schema["pattern"], "u").test(value)) {
          errors.push(`${path}: string does not match documented pattern`);
        }
      } catch {
        /* ignore a pattern the YAML/OpenAPI dialect cannot compile in JS */
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) {
      errors.push(`${path}: array has fewer than minItems ${schema["minItems"]}`);
    }
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
      errors.push(`${path}: array has more than maxItems ${schema["maxItems"]}`);
    }
    if (schema["items"] !== undefined) {
      value.forEach((entry, index) => {
        validateSchema(doc, schema["items"], entry, `${path}[${index}]`, errors);
      });
    }
  }

  if (isObjectValue(value)) {
    const properties = isObjectValue(schema["properties"])
      ? (schema["properties"] as Record<string, unknown>)
      : undefined;
    if (Array.isArray(schema["required"])) {
      for (const key of schema["required"] as unknown[]) {
        if (
          typeof key === "string" &&
          !Object.prototype.hasOwnProperty.call(value, key)
        ) {
          errors.push(`${path}: missing required property ${key}`);
        }
      }
    }
    if (properties !== undefined) {
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          validateSchema(doc, propertySchema, value[key], `${path}.${key}`, errors);
        }
      }
    }
    const additional = schema["additionalProperties"];
    if (additional === false) {
      const known = new Set(properties ? Object.keys(properties) : []);
      for (const key of Object.keys(value)) {
        if (!known.has(key)) {
          errors.push(`${path}: additional property ${key} is not documented`);
        }
      }
    } else if (isObjectValue(additional)) {
      const known = new Set(properties ? Object.keys(properties) : []);
      for (const key of Object.keys(value)) {
        if (!known.has(key)) {
          validateSchema(doc, additional, value[key], `${path}.${key}`, errors);
        }
      }
    }
  }
}

function conformErrors(
  doc: OpenApiDoc,
  schema: unknown,
  value: unknown,
  label: string,
): string[] {
  const errors: string[] = [];
  validateSchema(doc, schema, value, label, errors);
  return errors;
}

function expectConforms(
  doc: OpenApiDoc,
  schema: unknown,
  value: unknown,
  label: string,
): void {
  const errors = conformErrors(doc, schema, value, label);
  if (errors.length > 0) {
    throw new Error(`${label} does not conform to OpenAPI schema:\n${errors.join("\n")}`);
  }
}

interface SchemaCandidate {
  name: string;
  schema: Schema;
}

function expectConformsToCandidate(
  doc: OpenApiDoc,
  candidates: readonly SchemaCandidate[],
  value: unknown,
  label: string,
): string {
  const details: string[] = [];
  for (const candidate of candidates) {
    const errors = conformErrors(doc, candidate.schema, value, label);
    if (errors.length === 0) return candidate.name;
    details.push(`${candidate.name}: ${errors.slice(0, 4).join("; ")}`);
  }
  if (candidates.length === 0) {
    throw new Error(`${label}: no OpenAPI schema candidate was found`);
  }
  throw new Error(
    `${label} does not conform to any OpenAPI schema candidate:\n${details.join("\n")}`,
  );
}

function componentSchema(doc: OpenApiDoc, name: string): Schema | undefined {
  const schema = doc.components?.schemas?.[name];
  return isObjectValue(schema) ? schema : undefined;
}

function propertySchema(doc: OpenApiDoc, schema: Schema, prop: string): Schema | undefined {
  const resolved = resolveNode(doc, schema) as Schema;
  const properties = resolved["properties"];
  if (!isObjectValue(properties)) return undefined;
  const property = properties[prop];
  return isObjectValue(property) ? property : undefined;
}

function schemaPropertyNames(
  doc: OpenApiDoc,
  rawSchema: Schema,
  seen = new Set<Schema>(),
): Set<string> {
  const schema = resolveNode(doc, rawSchema) as Schema;
  if (seen.has(schema)) return new Set();
  seen.add(schema);
  const names = new Set<string>();
  const properties = schema["properties"];
  if (isObjectValue(properties)) {
    for (const key of Object.keys(properties)) names.add(key);
  }
  for (const group of ["allOf", "oneOf", "anyOf"]) {
    const branches = schema[group];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isObjectValue(branch)) continue;
      for (const name of schemaPropertyNames(doc, branch, seen)) names.add(name);
    }
  }
  return names;
}

function operateNode(doc: OpenApiDoc, path: string, method: string): Schema | undefined {
  const pathItem = doc.paths?.[path];
  if (!isObjectValue(pathItem)) return undefined;
  const operation = resolveNode(doc, pathItem[method]);
  return isObjectValue(operation) ? operation : undefined;
}

function operationRequestSchema(
  doc: OpenApiDoc,
  path: string,
  method: string,
): Schema | undefined {
  const operation = operateNode(doc, path, method);
  if (operation === undefined) return undefined;
  const requestBody = resolveNode(doc, operation["requestBody"]);
  if (!isObjectValue(requestBody)) return undefined;
  const content = requestBody["content"];
  if (!isObjectValue(content)) return undefined;
  const media = content["application/json"];
  if (!isObjectValue(media)) return undefined;
  const schema = media["schema"];
  return isObjectValue(schema) ? schema : undefined;
}

function operationResponseSchema(
  doc: OpenApiDoc,
  path: string,
  method: string,
  status = "200",
): Schema | undefined {
  const operation = operateNode(doc, path, method);
  if (operation === undefined) return undefined;
  const responses = operation["responses"];
  if (!isObjectValue(responses)) return undefined;
  const response = resolveNode(doc, responses[status]);
  if (!isObjectValue(response)) return undefined;
  const content = response["content"];
  if (!isObjectValue(content)) return undefined;
  const media = content["application/json"];
  if (!isObjectValue(media)) return undefined;
  const schema = media["schema"];
  return isObjectValue(schema) ? schema : undefined;
}

function schemasWithProperties(
  doc: OpenApiDoc,
  requiredKeys: readonly string[],
): SchemaCandidate[] {
  const candidates: SchemaCandidate[] = [];
  for (const [name, schema] of Object.entries(doc.components?.schemas ?? {})) {
    if (!isObjectValue(schema)) continue;
    const names = schemaPropertyNames(doc, schema);
    if (requiredKeys.every((key) => names.has(key))) {
      candidates.push({ name: `components.schemas.${name}`, schema });
    }
  }
  return candidates;
}

function responseCandidates(
  doc: OpenApiDoc,
  path: string,
  method: string,
  shapeKeys: readonly string[],
): SchemaCandidate[] {
  const candidates: SchemaCandidate[] = [];
  const pathSchema = operationResponseSchema(doc, path, method);
  if (pathSchema !== undefined) {
    candidates.push({ name: `${method.toUpperCase()} ${path} 200`, schema: pathSchema });
  }
  for (const candidate of schemasWithProperties(doc, shapeKeys)) candidates.push(candidate);
  return candidates;
}

interface HttpResult {
  status: number;
  json: Json;
}

async function call(
  server: CortexHttpServer,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const response = await server.handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  const text = await response.text();
  const json = text.trim().length > 0 ? (JSON.parse(text) as Json) : {};
  return { status: response.status, json };
}

interface RestFixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  scopeId: string;
  close(): Promise<void>;
}

async function openRestFixture(label: string): Promise<RestFixture> {
  const dir = mkdtempSync(join(tmpdir(), `cortex-live102-rest-positive-${label}-`));
  const engine = new CortexEngine({
    dbPath: join(dir, "cortex.db"),
    now: () => BASE_NOW,
  });
  let server: CortexHttpServer | undefined;
  try {
    const signer = generateKeypair(`human:live102-rest-positive-${label}`, "human");
    engine.registerPrincipal(signer);
    const scopeId = `scope:live102-rest-positive-${label}`;
    engine.createScope(
      { id: scopeId, name: `live102 REST positive ${label}`, kind: "team" },
      signer,
    );
    server = createCortexHttpServer(engine, signer, {
      host: "127.0.0.1",
      defaultScopeId: scopeId,
      dataDir: dir,
    });
    const liveServer = server;
    return {
      engine,
      signer,
      server: liveServer,
      scopeId,
      async close() {
        await liveServer.close().catch(() => undefined);
        try {
          engine.close();
        } catch {
          /* already closed */
        }
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (server !== undefined) await server.close().catch(() => undefined);
    try {
      engine.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function expectMemoryReceipt(value: unknown, fields: readonly string[]): void {
  expect(value).toEqual({ schema: RECEIPT_SCHEMA, fields: [...fields] });
}

describe("live102 REST positive — fixtures, daemon responses and strict OpenAPI", () => {
  test("OpenAPI documents all seven restrictions, receipts, time interpretation and frozen fixtures", () => {
    const recallRequest = componentSchema(openapi, "RecallRequest");
    const recallResult = componentSchema(openapi, "RecallResult");
    const resolution = componentSchema(openapi, "Resolution");
    expect(recallRequest).toBeDefined();
    expect(recallResult).toBeDefined();
    expect(resolution).toBeDefined();

    const requestResolved = resolveNode(openapi, recallRequest) as Schema;
    const resultResolved = resolveNode(openapi, recallResult) as Schema;
    expect(requestResolved["additionalProperties"]).toBe(false);
    expect(resultResolved["additionalProperties"]).toBe(false);

    const requestPropertyNames = schemaPropertyNames(openapi, recallRequest!);
    const resultPropertyNames = schemaPropertyNames(openapi, recallResult!);
    for (const field of RESTRICTION_FIELDS) {
      expect(requestPropertyNames.has(field)).toBe(true);
      const documented = propertySchema(openapi, recallRequest!, field);
      expect(documented).toBeDefined();
      expect(typeof documented).toBe("object");
    }
    expect(resultPropertyNames.has("recallRestrictions")).toBe(true);
    expect(resultPropertyNames.has("timeInterpretation")).toBe(true);

    const receiptSchema = propertySchema(openapi, recallResult!, "recallRestrictions");
    expect(receiptSchema).toBeDefined();
    expectConforms(
      openapi,
      receiptSchema!,
      { schema: RECEIPT_SCHEMA, fields: [...RESTRICTION_FIELDS] },
      "canonical recallRestrictions receipt fixture",
    );

    const timeSchema = propertySchema(openapi, recallResult!, "timeInterpretation");
    expect(timeSchema).toBeDefined();
    expectConforms(
      openapi,
      timeSchema!,
      {
        referenceTime: 1767000000000,
        timeZone: "UTC",
        anchorSource: "referenceTime",
        eventInterval: { start: 1767000000000, end: 1767003600000 },
      },
      "canonical timeInterpretation fixture",
    );

    const positiveRestrictions = wireCases.filter(
      (entry) => entry.family === "restrictions" && entry.expected.ok,
    );
    expect(positiveRestrictions.length).toBeGreaterThan(0);
    const knownFields = new Set<string>(RESTRICTION_FIELDS);
    for (const entry of positiveRestrictions) {
      const wire = JSON.parse(entry.wire) as Json;
      const request = isObjectValue(wire["request"]) ? wire["request"] : {};
      for (const key of Object.keys(request)) {
        if (knownFields.has(key)) {
          expect(requestPropertyNames.has(key)).toBe(true);
        }
      }
      const response = isObjectValue(wire["response"]) ? wire["response"] : {};
      const receipt = response["recallRestrictions"];
      if (!isObjectValue(receipt)) continue;
      expect(receipt["schema"]).toBe(RECEIPT_SCHEMA);
      const requested = Object.keys(request).filter((key) => knownFields.has(key));
      const acknowledged = Array.isArray(receipt["fields"]) ? receipt["fields"] : [];
      for (const field of requested) expect(acknowledged).toContain(field);
      const stringFields = acknowledged.filter(
        (field): field is string => typeof field === "string",
      );
      const canonicalReceipt =
        acknowledged.length === stringFields.length &&
        stringFields.length > 0 &&
        new Set(stringFields).size === stringFields.length &&
        stringFields.every((field) => knownFields.has(field));
      if (canonicalReceipt) {
        expectConforms(
          openapi,
          receiptSchema!,
          receipt,
          `p99 fixture ${entry.id} receipt`,
        );
      }
    }

    const positiveResolutions = wireCases.filter(
      (entry) => entry.family === "resolution" && entry.expected.ok,
    );
    expect(positiveResolutions.length).toBeGreaterThan(0);
    for (const entry of positiveResolutions) {
      const wire = JSON.parse(entry.wire) as Json;
      expectConforms(
        openapi,
        resolution!,
        wire["resolution"],
        `p99 fixture ${entry.id} resolution`,
      );
    }
  });

  test("restricted recall selects independent rows and returns conforming receipt and time interpretation", async () => {
    const fx = await openRestFixture("recall");
    try {
      await fx.engine.recordEvidence(
        {
          scopeId: fx.scopeId,
          evidenceId: "ev-live102-ops",
          content: "amber quartz policy route requires two reviewers",
          validAt: BASE_NOW,
          metadata: { labels: { team: "ops" } },
        },
        fx.signer,
      );
      await fx.engine.recordEvidence(
        {
          scopeId: fx.scopeId,
          evidenceId: "ev-live102-sales",
          content: "amber quartz policy route for sales",
          validAt: BASE_NOW,
          metadata: { labels: { team: "sales" } },
        },
        fx.signer,
      );

      const responseSchema = operationResponseSchema(openapi, "/v1/recall", "post");
      expect(responseSchema).toBeDefined();

      const canonicalRequest = {
        query: "amber quartz policy route",
        scope: fx.scopeId,
        k: 5,
        asOfRecorded: BASE_NOW + 1000,
        pageSlug: "handbook",
        referenceTime: BASE_NOW,
        timeZone: "America/New_York",
        eventInterval: { start: BASE_NOW - 1000, end: BASE_NOW + 1000 },
        labels: { all: { team: "ops" } },
        sourceContextTokens: 64,
      };
      const canonical = await call(fx.server, "POST", "/v1/recall", canonicalRequest);
      expect(canonical.status).toBe(200);
      expect(canonical.json["success"]).toBe(true);
      expect(
        Array.isArray(canonical.json["items"])
          ? canonical.json["items"].map((item: Json) => item["id"])
          : [],
      ).toEqual(["ev-live102-ops"]);
      expectMemoryReceipt(canonical.json["recallRestrictions"], RESTRICTION_FIELDS);
      const expectedTimeInterpretation = {
        referenceTime: BASE_NOW,
        timeZone: "America/New_York",
        anchorSource: "referenceTime",
        eventInterval: { start: BASE_NOW - 1000, end: BASE_NOW + 1000 },
      };
      expect(canonical.json["timeInterpretation"]).toEqual(expectedTimeInterpretation);
      expectConforms(
        openapi,
        responseSchema!,
        canonical.json,
        "live restricted recall response",
      );

      const aliasRequest = {
        query: "amber quartz policy route",
        scope: fx.scopeId,
        k: 5,
        as_of_recorded: BASE_NOW + 1000,
        page_slug: "handbook",
        reference_time: BASE_NOW,
        time_zone: "America/New_York",
        event_interval: { start: BASE_NOW - 1000, end: BASE_NOW + 1000 },
        labels: { all: { team: "ops" } },
        source_context_tokens: 64,
      };
      const aliased = await call(fx.server, "POST", "/v1/recall", aliasRequest);
      expect(aliased.status).toBe(200);
      expect(
        Array.isArray(aliased.json["items"])
          ? aliased.json["items"].map((item: Json) => item["id"])
          : [],
      ).toEqual(["ev-live102-ops"]);
      expectMemoryReceipt(aliased.json["recallRestrictions"], RESTRICTION_FIELDS);
      expect(aliased.json["timeInterpretation"]).toEqual(expectedTimeInterpretation);
      expectConforms(
        openapi,
        responseSchema!,
        aliased.json,
        "live snake_case restricted recall response",
      );
    } finally {
      await fx.close();
    }
  });

  test("empty-scope recall and resolution responses conform to strict OpenAPI schemas", async () => {
    const emptyFixture = await openRestFixture("empty");
    try {
      const responseSchema = operationResponseSchema(openapi, "/v1/recall", "post");
      expect(responseSchema).toBeDefined();
      const ghostKey = new ApiKeyStore(emptyFixture.engine.db).create({
        name: "live102 rest positive ghost",
        role: "read",
        scopes: ["scope:live102-rest-ghost"],
      });
      const empty = await call(
        emptyFixture.server,
        "POST",
        "/v1/recall",
        {
          query: "workshop",
          labels: { all: { team: "ops" } },
          referenceTime: BASE_NOW,
          timeZone: "UTC",
        },
        { "x-api-key": ghostKey.key },
      );
      expect(empty.status).toBe(200);
      expect(empty.json["success"]).toBe(true);
      expect(empty.json["status"]).toBe("nothing_known");
      expect(empty.json["abstentionReason"]).toBe("scope_empty");
      expect(empty.json["items"]).toEqual([]);
      expectMemoryReceipt(empty.json["recallRestrictions"], [
        "referenceTime",
        "timeZone",
        "labels",
      ]);
      expect(empty.json["timeInterpretation"]).toEqual({
        referenceTime: BASE_NOW,
        timeZone: "UTC",
        anchorSource: "referenceTime",
      });
      expectConforms(
        openapi,
        responseSchema!,
        empty.json,
        "live empty-scope restricted recall response",
      );
    } finally {
      await emptyFixture.close();
    }

    const resolutionFixture = await openRestFixture("resolution");
    try {
      const responseSchema = operationResponseSchema(openapi, "/v1/recall", "post");
      const resolutionSchema = componentSchema(openapi, "Resolution");
      expect(responseSchema).toBeDefined();
      expect(resolutionSchema).toBeDefined();
      resolutionFixture.engine.updateScope(
        resolutionFixture.scopeId,
        {
          resolutionPolicies: [
            {
              schema: "cortex/resolution-authority-policy@1",
              revision: "policy:live102-rest-positive@1",
              effectiveFrom: 0,
              issuedAt: BASE_NOW,
              settings: [
                {
                  setting: "maintenance_window",
                  defaultSourceScopes: [resolutionFixture.scopeId],
                  registerSourceScopes: [resolutionFixture.scopeId],
                  decisionScopes: [resolutionFixture.scopeId],
                  decisionMakerPrincipalIds: [resolutionFixture.signer.principalId],
                  generalDefaultSubjects: ["Atlas"],
                },
              ],
            },
          ],
          resolutionRegisters: [
            {
              sourceId: "register-live102-rest-positive",
              settings: ["maintenance_window"],
              subjects: ["Atlas"],
              method: "register",
              revision: "register:live102-rest-positive@1",
              authorized: true,
              configured: true,
              exhaustive: true,
              consistent: true,
            },
          ],
        },
        resolutionFixture.signer,
      );
      const resolved = await call(
        resolutionFixture.server,
        "POST",
        "/v1/recall",
        {
          query: "who approved the maintenance window",
          scope: resolutionFixture.scopeId,
          asOfValid: BASE_NOW,
          asOfRecorded: BASE_NOW + 1000,
          resolution: { subject: "Atlas", setting: "maintenance_window" },
        },
      );
      expect(resolved.status).toBe(200);
      const resolution = resolved.json["resolution"] as Json;
      expect(resolution["schema"]).toBe("cortex/resolution@1");
      expect(["supported", "partial", "contested", "unknown"]).toContain(
        resolution["state"],
      );
      expect(resolution["instruction"]).toBe(false);
      expect(resolved.json["resolutionSubject"]).toBe("Atlas");
      expect(resolved.json["authoritative"]).toBe(true);
      expect(resolved.json["provenance"]).toBe("authoritative");
      expect(resolved.json["mode"]).toBe("authoritative");
      expect(typeof resolved.json["diagnostics"]).toBe("object");
      expect(resolution["authoritative"]).toBe(true);
      expect(resolution["provenance"]).toBe("authoritative");
      expect(resolution["mode"]).toBe("authoritative");
      expectConforms(
        openapi,
        resolutionSchema!,
        resolution,
        "live resolution object",
      );
      expectConforms(
        openapi,
        responseSchema!,
        resolved.json,
        "live resolution recall response",
      );
    } finally {
      await resolutionFixture.close();
    }
  });

  test("learning profile, events and promotion responses conform to documented schemas", async () => {
    const fx = await openRestFixture("learning");
    try {
      fx.engine.grantContinuity(fx.scopeId, fx.signer.principalId);

      const patchRequestSchema = operationRequestSchema(
        openapi,
        "/v1/scopes/{id}",
        "patch",
      );
      expect(patchRequestSchema).toBeDefined();
      const patchPropertyNames = schemaPropertyNames(openapi, patchRequestSchema!);
      const profileKey = ["learningProfile", "learning_profile"].find((key) =>
        patchPropertyNames.has(key),
      );
      expect(profileKey).toBeDefined();
      const profileRequest = {
        [profileKey!]: {
          purposes: ["stage", "promote"],
          ttlMs: 60_000,
          privacy: "reject",
        },
      };
      expectConforms(
        openapi,
        patchRequestSchema!,
        profileRequest,
        "learning profile configure request",
      );
      const configured = await call(
        fx.server,
        "PATCH",
        `/v1/scopes/${encodeURIComponent(fx.scopeId)}`,
        profileRequest,
      );
      expect(configured.status).toBe(200);
      expect(configured.json["success"]).toBe(true);
      expect(configured.json["learning"]).toMatchObject({
        profile: { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
        changed: true,
        dryRun: false,
      });
      expect(configured.json["profile"]).toEqual({
        purposes: ["stage", "promote"],
        ttlMs: 60_000,
        privacy: "reject",
      });
      expect(typeof configured.json["revision"]).toBe("string");
      const profileCandidates = responseCandidates(
        openapi,
        "/v1/scopes/{id}",
        "patch",
        ["learning", "profile"],
      );
      expectConformsToCandidate(
        openapi,
        profileCandidates,
        configured.json,
        "live learning profile configure response",
      );

      const sessionId = "session:live102-rest-positive";
      const eventId = "event-live102-rest-positive";
      const eventsRequest = {
        scopeId: fx.scopeId,
        sessionId,
        consent: true,
        events: [
          {
            eventId,
            sequence: 1,
            role: "user",
            content: "Schedule Atlas maintenance for Monday.",
            timestamp: BASE_NOW,
            final: true,
          },
        ],
      };
      const events = await call(
        fx.server,
        "POST",
        "/v1/continuity/events",
        eventsRequest,
      );
      expect(events.status).toBe(200);
      expect(events.json["success"]).toBe(true);
      expect(events.json["status"]).toBe("ok");
      expect(events.json["cursor"]).toBe(1);
      expect(Array.isArray(events.json["receipts"])).toBe(true);
      const receipt = events.json["receipts"][0] as Json;
      expect(receipt["eventId"]).toBe(eventId);
      expect(receipt["status"]).toBe("staged");
      expect(typeof receipt["revision"]).toBe("string");
      expect(receipt["sequence"]).toBe(1);
      expect(events.json["result"]).toEqual({
        cursor: 1,
        receipts: events.json["receipts"],
      });
      const eventCandidates = responseCandidates(
        openapi,
        "/v1/continuity/events",
        "post",
        ["cursor", "receipts"],
      );
      expectConformsToCandidate(
        openapi,
        eventCandidates,
        events.json,
        "live learning events response",
      );

      const promoted = await call(
        fx.server,
        "POST",
        "/v1/continuity/promote",
        {
          scopeId: fx.scopeId,
          sessionId,
          eventId,
          revision: receipt["revision"],
          consent: true,
        },
      );
      expect(promoted.status).toBe(200);
      expect(promoted.json["success"]).toBe(true);
      expect(promoted.json["status"]).toBe("ok");
      expect(typeof promoted.json["evidenceId"]).toBe("string");
      expect(promoted.json["evidenceId"].length).toBeGreaterThan(0);
      expect(typeof promoted.json["workOrderId"]).toBe("string");
      expect(promoted.json["workOrderId"].length).toBeGreaterThan(0);
      expect(promoted.json["duplicate"]).toBe(false);
      expect(promoted.json["result"]).toEqual({
        evidenceId: promoted.json["evidenceId"],
        workOrderId: promoted.json["workOrderId"],
        duplicate: false,
      });
      const promoteCandidates = responseCandidates(
        openapi,
        "/v1/continuity/promote",
        "post",
        ["evidenceId", "workOrderId", "duplicate"],
      );
      expectConformsToCandidate(
        openapi,
        promoteCandidates,
        promoted.json,
        "live learning promotion response",
      );
    } finally {
      await fx.close();
    }
  });

  test("work generation failure and explicit retry requests and responses conform to OpenAPI", async () => {
    const fx = await openRestFixture("work");
    try {
      const requestSchema = operationRequestSchema(openapi, "/v1/work", "post");
      const responseSchema = operationResponseSchema(openapi, "/v1/work", "post");
      expect(requestSchema).toBeDefined();
      expect(responseSchema).toBeDefined();
      const requestPropertyNames = schemaPropertyNames(openapi, requestSchema!);
      const generationKey = [
        "generation",
        "expectedGeneration",
        "expected_generation",
      ].find((key) => requestPropertyNames.has(key));
      const codeKey = ["code", "failureCode", "failure_code"].find((key) =>
        requestPropertyNames.has(key),
      );
      expect(generationKey).toBeDefined();
      expect(codeKey).toBeDefined();
      expect(requestPropertyNames.has("retryable")).toBe(true);

      const createRequest = {
        action: "create",
        scope: fx.scopeId,
        kind: "verify",
        operation: { target: "live102-rest-positive" },
      };
      expectConforms(openapi, requestSchema!, createRequest, "work create request");
      const created = await call(fx.server, "POST", "/v1/work", createRequest);
      expect(created.status).toBe(200);
      expect(created.json["success"]).toBe(true);
      const order = created.json["workOrder"] as Json;
      expect(order["status"]).toBe("open");
      expect(order["generation"]).toBe(0);
      expect(order["attempt"]).toBe(0);
      expectConforms(openapi, responseSchema!, created.json, "work create response");

      const claimRequest = {
        action: "claim",
        scope: fx.scopeId,
        workOrderId: order["id"],
        ttlMs: 30_000,
      };
      expectConforms(openapi, requestSchema!, claimRequest, "work claim request");
      const claimed = await call(fx.server, "POST", "/v1/work", claimRequest);
      expect(claimed.status).toBe(200);
      const claimedOrder = claimed.json["workOrder"] as Json;
      expect(claimedOrder["status"]).toBe("claimed");
      expect(claimedOrder["generation"]).toBe(1);
      expect(claimedOrder["attempt"]).toBe(1);
      expectConforms(openapi, responseSchema!, claimed.json, "work claim response");

      const failRequest = {
        action: "fail",
        scope: fx.scopeId,
        workOrderId: order["id"],
        [generationKey!]: 1,
        [codeKey!]: "live102.permanent",
        retryable: false,
      };
      expectConforms(openapi, requestSchema!, failRequest, "work fail request");
      const failed = await call(fx.server, "POST", "/v1/work", failRequest);
      expect(failed.status).toBe(200);
      const failedOrder = failed.json["workOrder"] as Json;
      expect(failedOrder["status"]).toBe("failed");
      expect(failedOrder["generation"]).toBe(1);
      expect(failedOrder["attempt"]).toBe(1);
      expect(failedOrder["failureCode"]).toBe("live102.permanent");
      expectConforms(openapi, responseSchema!, failed.json, "work fail response");

      const retryRequest = {
        action: "retry",
        scope: fx.scopeId,
        workOrderId: order["id"],
      };
      expectConforms(openapi, requestSchema!, retryRequest, "work retry request");
      const retried = await call(fx.server, "POST", "/v1/work", retryRequest);
      expect(retried.status).toBe(200);
      const successor = retried.json["workOrder"] as Json;
      expect(successor["id"]).not.toBe(order["id"]);
      expect(successor["status"]).toBe("open");
      expect(successor["generation"]).toBe(0);
      expect(successor["attempt"]).toBe(0);
      expect(successor["operation"]).toMatchObject({ retryOf: order["id"] });
      expectConforms(openapi, responseSchema!, retried.json, "work retry response");
    } finally {
      await fx.close();
    }
  });
});
