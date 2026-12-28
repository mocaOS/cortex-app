/**
 * Spec 28 p102-26 negative consumer test — REST supported fields missing from
 * a strict OpenAPI schema.
 *
 * Known-bad counterexample: a strict `RecallRequest` schema
 * (`additionalProperties: false`) with `asOfRecorded` removed rejects the
 * daemon's supported wire body, and the live `RecallResult` carries
 * `recallRestrictions` plus `timeInterpretation` that a strict response schema
 * must declare.
 *
 * Matched control: the same strict schema with the supported field present
 * accepts the field, and the unmutated OpenAPI schemas declare all seven
 * restriction fields plus both response fields.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  RECALL_RESTRICTION_FIELDS,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, unknown>;

const OPENAPI_PATH = resolve(
  import.meta.dir,
  "../../../apps/docs/apis/openapi.yaml",
);
const RESPONSE_FIELDS = ["recallRestrictions", "timeInterpretation"] as const;

const dirs: string[] = [];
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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function asObject(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function loadOpenApi(): Json {
  const yaml = (Bun as unknown as { YAML: { parse(input: string): unknown } }).YAML;
  const parsed = yaml.parse(readFileSync(OPENAPI_PATH, "utf8"));
  const doc = asObject(parsed);
  if (doc === undefined) throw new Error("openapi.yaml did not parse to an object");
  return doc;
}

function schemaNamed(openapi: Json, name: string): Json {
  const components = asObject(openapi["components"]);
  const schemas = asObject(components?.["schemas"]);
  const schema = asObject(schemas?.[name]);
  if (schema === undefined) throw new Error(`OpenAPI schema ${name} is missing`);
  return schema;
}

function schemaProperties(schema: Json): Json {
  const properties = asObject(schema["properties"]);
  if (properties === undefined) throw new Error("OpenAPI schema has no properties map");
  return properties;
}

/** Keys a strict (`additionalProperties: false`) schema would reject. */
function missingInStrictSchema(
  schema: Json,
  observedFields: readonly string[],
): string[] {
  if (schema["additionalProperties"] !== false) {
    throw new Error("expected a strict schema with additionalProperties: false");
  }
  const properties = schemaProperties(schema);
  return observedFields.filter(
    (field) => !Object.prototype.hasOwnProperty.call(properties, field),
  );
}

function cloneSchema(schema: Json): Json {
  return JSON.parse(JSON.stringify(schema)) as Json;
}

function withoutProperty(schema: Json, field: string): Json {
  const copy = cloneSchema(schema);
  const properties = schemaProperties(copy);
  copy["properties"] = Object.fromEntries(
    Object.entries(properties).filter(([key]) => key !== field),
  ) as Json;
  return copy;
}

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  scopeId: string;
  apiKey: string;
}

function setupFixture(): Fixture {
  const engine = new CortexEngine({ dbPath: ":memory:" });
  engines.push(engine);
  const signer = generateKeypair("human:p102-26-rest-negative", "human");
  engine.registerPrincipal(signer);
  const dir = mkdtempSync(join(tmpdir(), "cortex-p102-26-rest-negative-"));
  dirs.push(dir);
  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir: dir,
  });
  servers.push(server);
  const scope = engine.createScope(
    { id: "scope:p102-26-rest-negative", name: "p102-26 rest negative", kind: "team" },
    signer,
  );
  const created = new ApiKeyStore(engine.db).create({
    name: "p102-26-rest-negative",
    role: "read",
    scopes: [scope.id],
  });
  return { engine, signer, server, scopeId: scope.id, apiKey: created.key };
}

describe("p102-26 REST strict schema negative — supported fields must be declared", () => {
  test("strict RecallRequest and RecallResult schemas declare all seven restrictions and response fields", () => {
    const openapi = loadOpenApi();
    const requestSchema = schemaNamed(openapi, "RecallRequest");
    const resultSchema = schemaNamed(openapi, "RecallResult");

    expect(requestSchema["additionalProperties"]).toBe(false);
    expect(resultSchema["additionalProperties"]).toBe(false);
    expect(missingInStrictSchema(requestSchema, RECALL_RESTRICTION_FIELDS)).toEqual([]);
    expect(missingInStrictSchema(resultSchema, RESPONSE_FIELDS)).toEqual([]);
  });

  test("removing a supported restriction from a strict schema is detected, while the matched control passes", () => {
    const openapi = loadOpenApi();
    const requestSchema = schemaNamed(openapi, "RecallRequest");
    const resultSchema = schemaNamed(openapi, "RecallResult");

    expect(requestSchema["additionalProperties"]).toBe(false);
    expect(resultSchema["additionalProperties"]).toBe(false);

    // Known-bad counterexample: `asOfRecorded` is a supported restriction on
    // the wire; deleting it from the strict schema makes a valid body invalid.
    const knownBadRequest = withoutProperty(requestSchema, "asOfRecorded");
    expect(missingInStrictSchema(knownBadRequest, ["asOfRecorded"])).toEqual([
      "asOfRecorded",
    ]);

    // Matched control: the same schema with the field retained reports no gap.
    const controlRequest = cloneSchema(requestSchema);
    expect(missingInStrictSchema(controlRequest, ["asOfRecorded"])).toEqual([]);

    const knownBadResult = withoutProperty(resultSchema, "status");
    expect(missingInStrictSchema(knownBadResult, ["status"])).toEqual(["status"]);
    const controlResult = cloneSchema(resultSchema);
    expect(missingInStrictSchema(controlResult, ["status"])).toEqual([]);
  });

  test("the live handle carries supported restrictions and response projections that strict schemas must allow", async () => {
    const fx = setupFixture();
    const t = Date.UTC(2026, 11, 28, 2, 0, 0);
    await fx.engine.recordEvidence(
      {
        scopeId: fx.scopeId,
        evidenceId: "ev-p102-26-rest",
        content: "Atlas maintenance is approved for Monday by Mira.",
        validAt: t,
        metadata: { labels: { team: "ops" } },
      },
      fx.signer,
    );

    const requestBody: Json = {
      query: "Atlas maintenance approval today",
      scope: fx.scopeId,
      k: 5,
      asOfRecorded: t + 86_400_000,
      pageSlug: "ops",
      referenceTime: t,
      timeZone: "America/New_York",
      eventInterval: { start: t - 1_000, end: t + 1_000 },
      labels: { all: { team: "ops" } },
      sourceContextTokens: 64,
    };

    const response = await fx.server.handle(
      new Request("http://127.0.0.1/v1/recall", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": fx.apiKey,
        },
        body: JSON.stringify(requestBody),
      }),
    );
    expect(response.status).toBe(200);
    const body = asObject(await response.json());
    if (body === undefined) throw new Error("recall response was not a JSON object");

    const receipt = asObject(body["recallRestrictions"]);
    expect(receipt?.["schema"]).toBe("cortex/recall-restrictions@1");
    const receiptFields = Array.isArray(receipt?.["fields"])
      ? (receipt["fields"] as unknown[]).filter(
          (field): field is string => typeof field === "string",
        )
      : [];
    expect(receiptFields.sort()).toEqual([...RECALL_RESTRICTION_FIELDS].sort());

    const interpretation = asObject(body["timeInterpretation"]);
    expect(interpretation?.["referenceTime"]).toBe(t);
    expect(interpretation?.["timeZone"]).toBe("America/New_York");
    expect(interpretation?.["anchorSource"]).toBe("referenceTime");

    // The live request and response observed above are what a strict client
    // validates; every supported field must be representable in the schema.
    const openapi = loadOpenApi();
    const requestSchema = schemaNamed(openapi, "RecallRequest");
    const resultSchema = schemaNamed(openapi, "RecallResult");
    expect(requestSchema["additionalProperties"]).toBe(false);
    expect(resultSchema["additionalProperties"]).toBe(false);

    const observedRequestFields = [
      ...RECALL_RESTRICTION_FIELDS,
      ...["query", "scope", "k"],
    ];
    expect(missingInStrictSchema(requestSchema, observedRequestFields)).toEqual([]);
    expect(
      missingInStrictSchema(resultSchema, [
        ...RESPONSE_FIELDS,
        ...["success", "scope", "status", "items", "watchDeltas", "fencedContext", "stats", "instruction"],
      ]),
    ).toEqual([]);
  });
});
