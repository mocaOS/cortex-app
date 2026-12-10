/**
 * S3 / MinIO / R2 connector against a hermetic mock S3 server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the S3 REST API
 * the connector uses — signed `ListObjectsV2` with pagination, `GetObject`,
 * `NoSuchBucket`/`NoSuchKey`/`SignatureDoesNotMatch` error bodies and optional
 * response delay — so the tests exercise real HTTP, real SigV4 headers and the
 * real XML reader instead of a stubbed `fetch`.
 *
 * The mock **recomputes** the AWS Signature Version 4 chain from the test
 * secret and rejects a wrong secret with HTTP 403 `SignatureDoesNotMatch`.
 * That makes the signature tests a proof, not a snapshot: if the connector
 * signs a non-canonical request, valid credentials fail here.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { createHash, createHmac } from "node:crypto";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  syncConnectorSource,
} from "../src/index.ts";
import {
  S3_EMPTY_PAYLOAD_SHA256,
  awsEncodePath,
  awsEncodeQueryParam,
  buildS3Target,
  createS3Plugin,
  describeS3Failure,
  normalizeS3Bucket,
  parseListObjectsV2,
  parseS3Extensions,
  parseS3PathStyle,
  s3ObjectFingerprint,
  s3SourceUri,
  signAwsV4Request,
  validateS3Config,
} from "../src/s3.ts";
import type { S3Config } from "../src/s3.ts";
import type { ConnectorDeltaEvent, ConnectorDocument } from "../src/types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

const TEST_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const TEST_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const TEST_SESSION_TOKEN = "session-token/test+value==";
const TEST_REGION = "us-east-1";
const DEFAULT_LASTMODIFIED = "2024-03-04T10:00:00.000Z";

// ---------------------------------------------------------------------------
// Mock S3 server (verifies the SigV4 signature server-side)
// ---------------------------------------------------------------------------

interface MockObject {
  content: Uint8Array;
  etag: string;
  lastModified: string;
}

interface MockRequest {
  method: string;
  path: string;
  search: string;
  authorization: string | null;
  host: string | null;
  amzDate: string | null;
  contentSha256: string | null;
  securityToken: string | null;
}

interface MockState {
  buckets: Map<string, Map<string, MockObject>>;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  requestSessionToken?: string;
  /** Objects per listing page (kept small so pagination is exercised). */
  pageSize: number;
  delayMs: number;
  /** When set, error bodies echo the credentials (scrubbing regression). */
  leakSecretsInErrors: boolean;
  requests: MockRequest[];
  listCount: number;
  getObjectCount: number;
  onRequest?: (info: { method: string; path: string }) => void;
  addObject: (
    bucket: string,
    key: string,
    content: string,
    options?: { etag?: string; lastModified?: string },
  ) => MockObject;
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  host: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sha256HexLocal(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function decodePath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

/**
 * Recompute the SigV4 signature from the received request.
 *
 * Independent of the connector: it re-derives the signing key from the test
 * secret and rebuilds the canonical request from the wire headers, so a
 * non-canonical request signed with the correct secret still fails.
 */
function verifySignature(
  request: Request,
  url: URL,
  state: MockState,
): { ok: true } | { ok: false; code: "AccessDenied" | "InvalidAccessKeyId" | "SignatureDoesNotMatch"; detail: string } {
  const authorization = request.headers.get("authorization") ?? "";
  if (authorization.length === 0) {
    return { ok: false, code: "AccessDenied", detail: "missing authorization" };
  }
  const parsed =
    /^AWS4-HMAC-SHA256 Credential=([^/\s,]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      authorization,
    );
  if (!parsed) {
    return { ok: false, code: "AccessDenied", detail: "malformed authorization" };
  }
  const accessKeyId = parsed[1] as string;
  const credentialScope = parsed[2] as string;
  const signedHeaders = parsed[3] as string;
  const signature = parsed[4] as string;
  const scopeParts = credentialScope.split("/");
  const [dateStamp, region, service, terminator] = scopeParts;
  if (
    scopeParts.length !== 4 ||
    dateStamp === undefined ||
    region === undefined ||
    service !== "s3" ||
    terminator !== "aws4_request"
  ) {
    return { ok: false, code: "AccessDenied", detail: "malformed credential scope" };
  }

  const amzDate = request.headers.get("x-amz-date") ?? "";
  const payloadHash = request.headers.get("x-amz-content-sha256") ?? "";
  if (amzDate.length === 0 || payloadHash.length === 0) {
    return { ok: false, code: "AccessDenied", detail: "missing signed headers" };
  }

  const canonicalUri = awsEncodePath(decodePath(url.pathname));
  const queryPairs: Array<[string, string]> = [];
  for (const [name, value] of url.searchParams.entries()) {
    queryPairs.push([awsEncodeQueryParam(name), awsEncodeQueryParam(value)]);
  }
  queryPairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const canonicalQuery = queryPairs.map(([name, value]) => `${name}=${value}`).join("&");

  const canonicalHeaders = signedHeaders
    .split(";")
    .map((name) => {
      const value = (request.headers.get(name) ?? "").trim().replace(/\s+/g, " ");
      return `${name}:${value}\n`;
    })
    .join("");

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256HexLocal(canonicalRequest),
  ].join("\n");

  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${state.secretAccessKey}`, dateStamp), region), service),
    "aws4_request",
  );
  const expected = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  const sessionToken = request.headers.get("x-amz-security-token");
  if (accessKeyId !== state.accessKeyId) {
    return { ok: false, code: "InvalidAccessKeyId", detail: "unknown access key id" };
  }
  if (expected !== signature) {
    return { ok: false, code: "SignatureDoesNotMatch", detail: "signature mismatch" };
  }
  if (region !== state.region) {
    return { ok: false, code: "SignatureDoesNotMatch", detail: "region mismatch" };
  }
  if (state.requestSessionToken !== undefined && sessionToken !== state.requestSessionToken) {
    return { ok: false, code: "AccessDenied", detail: "session token mismatch" };
  }
  return { ok: true };
}

function xmlResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function errorResponse(
  state: MockState,
  status: number,
  code: string,
  message: string,
): Response {
  const detail = state.leakSecretsInErrors
    ? `${message} (key ${state.accessKeyId}, secret ${state.secretAccessKey})`
    : message;
  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code>` +
      `<Message>${escapeXml(detail)}</Message><RequestId>mock-request</RequestId></Error>`,
    status,
  );
}

function listObjectsXml(
  state: MockState,
  bucketName: string,
  prefix: string | undefined,
  token: string | undefined,
  maxKeys: number,
): string {
  const bucket = state.buckets.get(bucketName) ?? new Map<string, MockObject>();
  const keys = [...bucket.keys()]
    .filter((key) => prefix === undefined || key.startsWith(prefix))
    .sort();
  const start = token === undefined ? 0 : Number(token.replace(/^tok\//, ""));
  const offset = Number.isFinite(start) && start > 0 ? start : 0;
  const pageSize = Math.max(1, Math.min(maxKeys, state.pageSize));
  const page = keys.slice(offset, offset + pageSize);
  const nextOffset = offset + pageSize;
  const truncated = nextOffset < keys.length;

  const contents = page
    .map((key) => {
      const object = bucket.get(key) as MockObject;
      return (
        "<Contents>" +
        `<Key>${escapeXml(key)}</Key>` +
        `<LastModified>${escapeXml(object.lastModified)}</LastModified>` +
        `<ETag>&quot;${escapeXml(object.etag)}&quot;</ETag>` +
        `<Size>${object.content.byteLength}</Size>` +
        "<StorageClass>STANDARD</StorageClass>" +
        "</Contents>"
      );
    })
    .join("");

  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
    `<Name>${escapeXml(bucketName)}</Name>` +
    `<Prefix>${escapeXml(prefix ?? "")}</Prefix>` +
    `<KeyCount>${page.length}</KeyCount>` +
    `<MaxKeys>${maxKeys}</MaxKeys>` +
    `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>` +
    (truncated ? `<NextContinuationToken>tok/${nextOffset}</NextContinuationToken>` : "") +
    contents +
    "</ListBucketResult>"
  );
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  let counter = 0;
  const state: MockState = {
    buckets: new Map(),
    accessKeyId: TEST_ACCESS_KEY_ID,
    secretAccessKey: TEST_SECRET_ACCESS_KEY,
    region: TEST_REGION,
    pageSize: 1000,
    delayMs: 0,
    leakSecretsInErrors: false,
    requests: [],
    listCount: 0,
    getObjectCount: 0,
    addObject(bucket, key, content, options = {}): MockObject {
      counter += 1;
      const object: MockObject = {
        content: new TextEncoder().encode(content),
        etag: options.etag ?? `etag-${counter}`,
        lastModified: options.lastModified ?? DEFAULT_LASTMODIFIED,
      };
      let target = state.buckets.get(bucket);
      if (target === undefined) {
        target = new Map<string, MockObject>();
        state.buckets.set(bucket, target);
      }
      target.set(key, object);
      return object;
    },
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = decodePath(url.pathname);
      state.requests.push({
        method: request.method.toUpperCase(),
        path,
        search: url.search,
        authorization: request.headers.get("authorization"),
        host: request.headers.get("host"),
        amzDate: request.headers.get("x-amz-date"),
        contentSha256: request.headers.get("x-amz-content-sha256"),
        securityToken: request.headers.get("x-amz-security-token"),
      });
      state.onRequest?.({ method: request.method.toUpperCase(), path });
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      const auth = verifySignature(request, url, state);
      if (!auth.ok) {
        return errorResponse(
          state,
          403,
          auth.code,
          `${auth.code}: the request signature we calculated does not match`,
        );
      }

      if (request.method.toUpperCase() !== "GET") {
        return errorResponse(state, 405, "MethodNotAllowed", "only GET is supported");
      }

      const segments = path.replace(/^\//, "").split("/");
      const bucketName = segments.shift() ?? "";
      const key = segments.join("/");
      const bucket = state.buckets.get(bucketName);
      if (bucket === undefined) {
        return errorResponse(
          state,
          404,
          "NoSuchBucket",
          "The specified bucket does not exist",
        );
      }

      if (key.length === 0) {
        if (url.searchParams.get("list-type") !== "2") {
          return errorResponse(state, 400, "InvalidRequest", "list-type=2 is required");
        }
        state.listCount += 1;
        const prefix = url.searchParams.get("prefix") ?? undefined;
        const token = url.searchParams.get("continuation-token") ?? undefined;
        const maxKeys = Number(url.searchParams.get("max-keys") ?? "1000");
        return xmlResponse(
          listObjectsXml(
            state,
            bucketName,
            prefix === null ? undefined : prefix,
            token === null ? undefined : token,
            Number.isFinite(maxKeys) && maxKeys > 0 ? maxKeys : 1000,
          ),
          200,
        );
      }

      state.getObjectCount += 1;
      const object = bucket.get(key);
      if (object === undefined) {
        return errorResponse(state, 404, "NoSuchKey", "The specified key does not exist");
      }
      return new Response(object.content, {
        status: 200,
        headers: {
          etag: `"${object.etag}"`,
          "content-type": "application/octet-stream",
        },
      });
    },
  });

  cleanups.push(() => server.stop(true));
  return {
    state,
    baseUrl: `http://127.0.0.1:${server.port}`,
    host: `127.0.0.1:${server.port}`,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function secrets(
  overrides: Partial<Record<"accessKeyId" | "secretAccessKey" | "sessionToken", string>> = {},
): Record<string, string> {
  return {
    accessKeyId: TEST_ACCESS_KEY_ID,
    secretAccessKey: TEST_SECRET_ACCESS_KEY,
    ...overrides,
  };
}

function s3Config(mock: MockServer, overrides: Partial<S3Config> = {}): S3Config {
  return {
    bucket: "docs-bucket",
    region: TEST_REGION,
    endpoint: mock.baseUrl,
    pathStyle: true,
    ...overrides,
  };
}

function plugin(): ReturnType<typeof createS3Plugin> {
  return createS3Plugin({ timeoutMs: 5_000 });
}

function fetchHeaders(signed: { headers: Record<string, string> }): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(signed.headers)) {
    if (name === "host") continue;
    headers[name] = value;
  }
  return headers;
}

async function collect(
  events: AsyncIterable<ConnectorDeltaEvent>,
): Promise<ConnectorDeltaEvent[]> {
  const out: ConnectorDeltaEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function upserts(events: ConnectorDeltaEvent[]): ConnectorDocument[] {
  return events.filter((event) => event.kind === "upsert").map((event) => event.doc);
}

function deletes(events: ConnectorDeltaEvent[]): Array<{ externalId: string; sourceUri: string }> {
  return events
    .filter(
      (event): event is { kind: "delete"; externalId: string; sourceUri: string } =>
        event.kind === "delete",
    )
    .map((event) => ({ externalId: event.externalId, sourceUri: event.sourceUri }));
}

function seedMock(mock: MockServer): void {
  mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme\n\nHello S3 docs.", {
    etag: "etag-readme",
  });
  mock.state.addObject("docs-bucket", "docs/a & b.md", "# Amp\n\nEntity encoded key.", {
    etag: "etag-amp",
  });
  mock.state.addObject("docs-bucket", "docs/nested/deep.txt", "deep note in a nested prefix", {
    etag: "etag-deep",
  });
  mock.state.addObject(
    "docs-bucket",
    "docs/sibling.md",
    "# Sibling\n\nzebrafish sibling marker.",
    { etag: "etag-sibling" },
  );
  mock.state.addObject("docs-bucket", "docs/photo.png", "not a document", { etag: "etag-png" });
  mock.state.addObject("docs-bucket", "docs/huge.md", `# Huge\n\n${"x".repeat(600)}`, {
    etag: "etag-huge",
  });
  // Directory marker: a zero-byte object whose key ends in "/".
  mock.state.addObject("docs-bucket", "docs/", "", { etag: "etag-dir" });
  mock.state.addObject("docs-bucket", "outside/ignored.md", "# Outside\n\nNot in the prefix.", {
    etag: "etag-outside",
  });
}

function engineSetup(config: S3Config, secretValues: Record<string, string>) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:s3", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("s3-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createS3Plugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "s3",
    scopeId,
    name: "S3",
    config: config as unknown as Record<string, unknown>,
    secrets: secretValues,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

function assertNoSecrets(value: unknown): void {
  const text = JSON.stringify(value) ?? "";
  for (const secret of [TEST_ACCESS_KEY_ID, TEST_SECRET_ACCESS_KEY, TEST_SESSION_TOKEN]) {
    expect(text).not.toContain(secret);
  }
}

// ---------------------------------------------------------------------------
// AWS Signature Version 4
// ---------------------------------------------------------------------------

describe("AWS SigV4 signing", () => {
  test("matches the published AWS S3 GET-object example byte for byte", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers: { range: "bytes=0-9" },
      region: "us-east-1",
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      now: new Date("2013-05-24T00:00:00Z"),
    });

    expect(signed.amzDate).toBe("20130524T000000Z");
    expect(signed.canonicalUri).toBe("/test.txt");
    expect(signed.canonicalQuery).toBe("");
    expect(signed.payloadHash).toBe(S3_EMPTY_PAYLOAD_SHA256);
    expect(signed.headers.host).toBe("examplebucket.s3.amazonaws.com");
    expect(signed.headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(signed.headers["x-amz-content-sha256"]).toBe(S3_EMPTY_PAYLOAD_SHA256);
    expect(signed.signedHeaders).toBe("host;range;x-amz-content-sha256;x-amz-date");
    expect(signed.credentialScope).toBe("20130524/us-east-1/s3/aws4_request");
    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/test.txt",
        "",
        "host:examplebucket.s3.amazonaws.com",
        "range:bytes=0-9",
        `x-amz-content-sha256:${S3_EMPTY_PAYLOAD_SHA256}`,
        "x-amz-date:20130524T000000Z",
        "",
        "host;range;x-amz-content-sha256;x-amz-date",
        S3_EMPTY_PAYLOAD_SHA256,
      ].join("\n"),
    );
    expect(signed.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20130524T000000Z",
        "20130524/us-east-1/s3/aws4_request",
        "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972",
      ].join("\n"),
    );
    expect(signed.signature).toBe(
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(signed.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 " +
        `Credential=${TEST_ACCESS_KEY_ID}/20130524/us-east-1/s3/aws4_request, ` +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  test("sorts and RFC 3986-encodes the canonical query, keeps a non-default port", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "http://127.0.0.1:9000/docs-bucket",
      query: [
        ["prefix", "a & b/"],
        ["list-type", "2"],
        ["continuation-token", "tok/2"],
        ["max-keys", "1000"],
      ],
      region: "auto",
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      sessionToken: TEST_SESSION_TOKEN,
      now: new Date("2026-12-10T09:30:00Z"),
    });

    expect(signed.canonicalQuery).toBe(
      "continuation-token=tok%2F2&list-type=2&max-keys=1000&prefix=a%20%26%20b%2F",
    );
    expect(signed.url).toBe(
      `http://127.0.0.1:9000/docs-bucket?continuation-token=tok%2F2&list-type=2&max-keys=1000&prefix=a%20%26%20b%2F`,
    );
    expect(signed.headers.host).toBe("127.0.0.1:9000");
    expect(signed.headers["x-amz-security-token"]).toBe(TEST_SESSION_TOKEN);
    expect(signed.signedHeaders).toContain("x-amz-security-token");
    expect(signed.amzDate).toBe("20261210T093000Z");
    expect(signed.credentialScope).toBe("20261210/auto/s3/aws4_request");
  });

  test("the mock server verifies the signature: valid secret passes, wrong secret is 403", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "readme.md", "# Readme\n\nhello", { etag: "e1" });
    const url = `${mock.baseUrl}/docs-bucket`;

    const valid = signAwsV4Request({
      method: "GET",
      url,
      query: [["list-type", "2"]],
      region: TEST_REGION,
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      now: new Date("2024-03-04T10:00:00Z"),
    });
    const accepted = await fetch(valid.url, { headers: fetchHeaders(valid) });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toContain("<Key>readme.md</Key>");
    expect(mock.state.listCount).toBe(1);

    const wrongSecret = signAwsV4Request({
      method: "GET",
      url,
      query: [["list-type", "2"]],
      region: TEST_REGION,
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: "definitely-not-the-secret",
      now: new Date("2024-03-04T10:00:00Z"),
    });
    const rejected = await fetch(wrongSecret.url, { headers: fetchHeaders(wrongSecret) });
    expect(rejected.status).toBe(403);
    expect(await rejected.text()).toContain("SignatureDoesNotMatch");
  });
});

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

describe("S3 config helpers", () => {
  test("validates buckets, regions, endpoints and sizes", () => {
    expect(normalizeS3Bucket(" docs-bucket ")).toBe("docs-bucket");
    expect(() => normalizeS3Bucket("")).toThrow(/bucket is required/);
    expect(() => normalizeS3Bucket("my bucket")).toThrow(/bucket must contain/);
    expect(() => normalizeS3Bucket("a/b")).toThrow(/bucket must contain/);
    expect(() => normalizeS3Bucket("bad\u0000name")).toThrow(/bucket must contain/);

    expect(buildS3Target({ bucket: "docs", region: "eu-central-1", pathStyle: true })).toEqual({
      origin: "https://s3.eu-central-1.amazonaws.com",
      host: "s3.eu-central-1.amazonaws.com",
      bucketPath: "/docs",
    });
    expect(buildS3Target({ bucket: "docs", region: "eu-central-1", pathStyle: false })).toEqual({
      origin: "https://docs.s3.eu-central-1.amazonaws.com",
      host: "docs.s3.eu-central-1.amazonaws.com",
      bucketPath: "",
    });
    expect(
      buildS3Target({
        bucket: "docs",
        endpoint: "https://acct.r2.cloudflarestorage.com/",
        pathStyle: true,
      }),
    ).toEqual({
      origin: "https://acct.r2.cloudflarestorage.com",
      host: "acct.r2.cloudflarestorage.com",
      bucketPath: "/docs",
    });
    expect(
      buildS3Target({
        bucket: "docs",
        endpoint: "http://minio:9000",
        pathStyle: true,
      }),
    ).toEqual({
      origin: "http://minio:9000",
      host: "minio:9000",
      bucketPath: "/docs",
    });
    expect(s3SourceUri("docs-bucket", "docs/a & b.md")).toBe("s3://docs-bucket/docs/a & b.md");

    expect(parseS3PathStyle(undefined)).toBe(true);
    expect(parseS3PathStyle("false")).toBe(false);
    expect(parseS3PathStyle("TRUE")).toBe(true);
    expect(() => parseS3PathStyle("maybe")).toThrow(/boolean/);

    expect(parseS3Extensions(undefined)).toContain("md");
    expect(parseS3Extensions(" .MD, txt ,.Pdf")).toEqual(["md", "txt", "pdf"]);
    expect(() => parseS3Extensions("md,??")).toThrow(/not valid/);
  });

  test("validateConfig rejects plaintext credentials and bad endpoints", () => {
    expect(() =>
      validateS3Config({
        bucket: "docs-bucket",
        endpoint: "http://127.0.0.1:9000",
        maxFileBytes: "2048" as unknown as number,
      }),
    ).not.toThrow();

    expect(() =>
      validateS3Config({ bucket: "docs", accessKeyId: "AKIA" } as unknown as S3Config),
    ).toThrow(/accessKeyId must be supplied in secrets/);
    expect(() =>
      validateS3Config({ bucket: "docs", secretAccessKey: "s" } as unknown as S3Config),
    ).toThrow(/secretAccessKey must be supplied in secrets/);
    expect(() =>
      validateS3Config({ bucket: "docs", sessionToken: "t" } as unknown as S3Config),
    ).toThrow(/sessionToken must be supplied in secrets/);
    expect(() =>
      validateS3Config({ bucket: "docs", password: "p" } as unknown as S3Config),
    ).toThrow(/password must be supplied in secrets/);
    expect(() =>
      validateS3Config({ bucket: "docs", token: "t" } as unknown as S3Config),
    ).toThrow(/token must be supplied in secrets/);
    expect(() =>
      validateS3Config({ bucket: "docs", secret: "s" } as unknown as S3Config),
    ).toThrow(/secret must be supplied in secrets/);
    expect(() =>
      validateS3Config({ bucket: "docs", apiKey: "k" } as unknown as S3Config),
    ).toThrow(/apiKey must be supplied in secrets/);

    // Untouched empty form fields are tolerated.
    expect(() =>
      validateS3Config({ bucket: "docs", accessKeyId: "" } as unknown as S3Config),
    ).not.toThrow();

    expect(() => validateS3Config({ bucket: "docs", endpoint: "minio:9000" })).toThrow(
      /http:\/\/ or https:\/\//,
    );
    expect(() => validateS3Config({ bucket: "docs", endpoint: "ftp://minio" })).toThrow(
      /http:\/\/ or https:\/\//,
    );
    expect(() =>
      validateS3Config({ bucket: "docs", endpoint: "http://minio:9000?x=1" }),
    ).toThrow(/query/);
    expect(() => validateS3Config({ bucket: "", endpoint: "http://minio" })).toThrow(
      /bucket is required/,
    );
    expect(() => validateS3Config({ bucket: "docs", maxFileBytes: 0 })).toThrow(
      /positive integer/,
    );
    expect(() => validateS3Config({ bucket: "docs", maxFileBytes: -5 })).toThrow(
      /positive integer/,
    );
    expect(() => validateS3Config({ bucket: "docs", maxFileBytes: 1.5 })).toThrow(
      /positive integer/,
    );
  });

  test("parses ListObjectsV2 XML with entities and pagination", () => {
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      "<Name>docs-bucket</Name><Prefix>docs/</Prefix>" +
      "<IsTruncated>true</IsTruncated>" +
      "<NextContinuationToken>tok/2</NextContinuationToken>" +
      "<Contents><Key>docs/a &amp; b.md</Key><LastModified>2024-03-04T10:00:00.000Z</LastModified>" +
      "<ETag>&quot;abc123&quot;</ETag><Size>42</Size></Contents>" +
      "<Contents><Key>&#100;ocs/unicode.md</Key><ETag>&quot;e2&quot;</ETag></Contents>" +
      "<Contents><Key>docs/</Key><Size>0</Size></Contents>" +
      "</ListBucketResult>";

    const page = parseListObjectsV2(body);
    expect(page.isTruncated).toBe(true);
    expect(page.nextContinuationToken).toBe("tok/2");
    expect(page.objects.map((object) => object.key)).toEqual([
      "docs/a & b.md",
      "docs/unicode.md",
      "docs/",
    ]);
    expect(page.objects[0]?.etag).toBe("abc123");
    expect(page.objects[0]?.size).toBe(42);
    expect(page.objects[0]?.lastModified).toBe(Date.parse("2024-03-04T10:00:00Z"));

    const empty = parseListObjectsV2("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    expect(empty.objects).toEqual([]);
    expect(empty.isTruncated).toBe(false);
    expect(parseListObjectsV2("not xml at all").objects).toEqual([]);
  });

  test("fingerprints the ETag (not the mtime) and gives plain-language errors", () => {
    const base = { key: "docs/readme.md", etag: "abc123", size: 42, lastModified: 1 };
    expect(s3ObjectFingerprint("docs-bucket", base)).toBe(
      sha256Hex("s3-v1|docs-bucket|docs/readme.md|abc123"),
    );
    // Same ETag, different mtime/size: still the same fingerprint.
    expect(
      s3ObjectFingerprint("docs-bucket", {
        key: "docs/readme.md",
        etag: "abc123",
        size: 99,
        lastModified: 2,
      }),
    ).toBe(s3ObjectFingerprint("docs-bucket", base));
    // No ETag: falls back to mtime + size so the skip still works.
    expect(s3ObjectFingerprint("docs-bucket", { key: "k", size: 5, lastModified: 7 })).toBe(
      sha256Hex("s3-stat-v1|docs-bucket|k|7|5"),
    );

    expect(describeS3Failure(403, "SignatureDoesNotMatch", "docs")).toMatch(/secret access key/);
    expect(describeS3Failure(403, "InvalidAccessKeyId", "docs")).toMatch(/access key id/);
    expect(describeS3Failure(403, "AccessDenied", "docs")).toMatch(/bucket policy/);
    expect(describeS3Failure(404, "NoSuchBucket", "docs")).toMatch(/does not exist/);
    expect(describeS3Failure(500, undefined, "docs")).toMatch(/HTTP 500/);
  });
});

// ---------------------------------------------------------------------------
// verify()
// ---------------------------------------------------------------------------

describe("S3 verify", () => {
  test("a signed ListObjectsV2 proves bucket and prefix reachability", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme\n\nhello", { etag: "e1" });

    const result = await plugin().verify(
      s3Config(mock, { prefix: "docs/" }),
      secrets(),
    );
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe("Connected to S3 bucket docs-bucket");

    const listing = mock.state.requests[0];
    expect(listing?.method).toBe("GET");
    expect(listing?.path).toBe("/docs-bucket");
    expect(listing?.search).toContain("list-type=2");
    expect(listing?.search).toContain("max-keys=1");
    expect(listing?.search).toContain("prefix=docs%2F");
    expect(
      listing?.authorization?.startsWith(
        `AWS4-HMAC-SHA256 Credential=${TEST_ACCESS_KEY_ID}/`,
      ),
    ).toBe(true);
    expect(listing?.contentSha256).toBe(S3_EMPTY_PAYLOAD_SHA256);
    expect(listing?.host).toBe(mock.host);
  });

  test("bad credentials fail without echoing a secret", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme");
    mock.state.leakSecretsInErrors = true;

    const wrongSecret = await plugin().verify(
      s3Config(mock),
      secrets({ secretAccessKey: "wrong-secret-value" }),
    );
    expect(wrongSecret.ok).toBe(false);
    expect(wrongSecret.statusCode).toBe(403);
    expect(wrongSecret.message).toMatch(/signature/i);
    expect(wrongSecret.message).not.toContain("wrong-secret-value");
    expect(wrongSecret.message).not.toContain(TEST_ACCESS_KEY_ID);
    expect(wrongSecret.message).not.toContain(TEST_SECRET_ACCESS_KEY);
    assertNoSecrets(wrongSecret);

    const wrongKeyId = await plugin().verify(
      s3Config(mock),
      secrets({ accessKeyId: "AKIAWRONGKEYID" }),
    );
    expect(wrongKeyId.ok).toBe(false);
    expect(wrongKeyId.statusCode).toBe(403);
    expect(wrongKeyId.message).toMatch(/access key id/i);
    expect(wrongKeyId.message).not.toContain("AKIAWRONGKEYID");

    const missing = await plugin().verify(s3Config(mock), {});
    expect(missing.ok).toBe(false);
    expect(missing.message).toMatch(/access key id and a secret access key/);
  });

  test("a missing bucket is 404, invalid config is a message not a throw", async () => {
    const mock = startMock();
    const missing = await plugin().verify(s3Config(mock, { bucket: "missing-bucket" }), secrets());
    expect(missing.ok).toBe(false);
    expect(missing.statusCode).toBe(404);
    expect(missing.message).toMatch(/does not exist/);
    expect(missing.message).toContain("missing-bucket");

    const invalid = await plugin().verify({ bucket: "bad bucket" }, secrets());
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toMatch(/bucket must contain/);

    const noScheme = await plugin().verify(
      { bucket: "docs", endpoint: "minio:9000" },
      secrets(),
    );
    expect(noScheme.ok).toBe(false);
    expect(noScheme.message).toMatch(/http:\/\/ or https:\/\//);
  });

  test("network errors and a session token are both handled without leaks", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme");
    mock.state.requestSessionToken = TEST_SESSION_TOKEN;

    const withToken = await plugin().verify(
      s3Config(mock),
      secrets({ sessionToken: TEST_SESSION_TOKEN }),
    );
    expect(withToken.ok).toBe(true);
    expect(mock.state.requests[0]?.securityToken).toBe(TEST_SESSION_TOKEN);
    assertNoSecrets(withToken);

    const missingToken = await plugin().verify(s3Config(mock), secrets());
    expect(missingToken.ok).toBe(false);
    expect(missingToken.message).toMatch(/denied|session/i);
    expect(missingToken.message).not.toContain(TEST_SESSION_TOKEN);

    const networkFailure = await createS3Plugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED with ${TEST_SECRET_ACCESS_KEY}`);
      }) as unknown as typeof fetch,
    }).verify({ bucket: "docs", endpoint: "http://127.0.0.1:9" }, secrets());
    expect(networkFailure.ok).toBe(false);
    expect(networkFailure.message).not.toContain(TEST_SECRET_ACCESS_KEY);
    expect(networkFailure.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// fetchDelta() — initial sync
// ---------------------------------------------------------------------------

describe("S3 delta sync", () => {
  test("paginates ListObjectsV2, scopes the prefix, filters and converts documents", async () => {
    const mock = startMock();
    seedMock(mock);
    mock.state.pageSize = 2;

    const cursor = { itemHashes: {} as Record<string, string> };
    const events = await collect(
      plugin().fetchDelta(
        s3Config(mock, { prefix: "docs/", maxFileBytes: 300 }),
        secrets(),
        cursor,
        new AbortController().signal,
      ),
    );

    const docs = upserts(events);
    expect(docs.map((doc) => doc.externalId).sort()).toEqual([
      "docs/a & b.md",
      "docs/nested/deep.txt",
      "docs/readme.md",
      "docs/sibling.md",
    ]);
    expect(deletes(events)).toEqual([]);

    const readme = docs.find((doc) => doc.externalId === "docs/readme.md") as ConnectorDocument;
    expect(readme.sourceUri).toBe("s3://docs-bucket/docs/readme.md");
    expect(readme.title).toBe("Readme");
    expect(readme.content).toContain("Hello S3 docs.");
    expect(readme.validAt).toBe(Date.parse(DEFAULT_LASTMODIFIED));
    expect(readme.contentHash).toBe(
      sha256Hex("s3-v1|docs-bucket|docs/readme.md|etag-readme"),
    );
    expect(readme.metadata.provider).toBe("s3");
    expect(readme.metadata.bucket).toBe("docs-bucket");
    expect(readme.metadata.key).toBe("docs/readme.md");
    expect(readme.metadata.etag).toBe("etag-readme");
    expect(readme.metadata.lastModified).toBe(Date.parse(DEFAULT_LASTMODIFIED));

    // The XML entity in the key is decoded, not dropped.
    const amp = docs.find((doc) => doc.externalId === "docs/a & b.md") as ConnectorDocument;
    expect(amp.sourceUri).toBe("s3://docs-bucket/docs/a & b.md");
    expect(amp.content).toContain("Entity encoded key.");

    // Real pagination: more than one listing request, every one prefix-scoped.
    expect(mock.state.listCount).toBeGreaterThanOrEqual(2);
    const listings = mock.state.requests.filter((entry) => entry.path === "/docs-bucket");
    for (const listing of listings) {
      expect(listing.search).toContain("prefix=docs%2F");
    }
    expect(
      listings.some((entry) => decodeURIComponent(entry.search).includes("continuation-token=tok/2")),
    ).toBe(true);

    // Only the four allowed, in-prefix, small objects were downloaded:
    // no png, no oversized markdown, no directory marker, nothing outside.
    expect(mock.state.getObjectCount).toBe(4);
    expect(
      mock.state.requests.some((entry) => entry.path === "/docs-bucket/docs/photo.png"),
    ).toBe(false);
    expect(mock.state.requests.some((entry) => entry.path === "/docs-bucket/outside/ignored.md")).toBe(
      false,
    );

    // Every active key is tracked with its ETag-derived fingerprint.
    expect(Object.keys(cursor.itemHashes).sort()).toEqual([
      "docs/a & b.md",
      "docs/nested/deep.txt",
      "docs/readme.md",
      "docs/sibling.md",
    ]);
    expect(cursor.itemHashes["docs/readme.md"]).toBe(
      sha256Hex("s3-v1|docs-bucket|docs/readme.md|etag-readme"),
    );
  });

  test("an unchanged ETag skips GetObject; a changed ETag re-downloads", async () => {
    const mock = startMock();
    seedMock(mock);
    const s3 = plugin();
    const config = s3Config(mock, { prefix: "docs/", extensions: "md, txt" });
    const cursor = { itemHashes: {} as Record<string, string> };

    const first = await collect(
      s3.fetchDelta(config, secrets(), cursor, new AbortController().signal),
    );
    expect(upserts(first)).toHaveLength(5);
    const getsAfterFirst = mock.state.getObjectCount;
    expect(getsAfterFirst).toBe(5);

    // Second run: identical ETags, zero downloads.
    const second = await collect(
      s3.fetchDelta(config, secrets(), cursor, new AbortController().signal),
    );
    expect(upserts(second)).toHaveLength(0);
    expect(deletes(second)).toHaveLength(0);
    expect(mock.state.getObjectCount).toBe(getsAfterFirst);

    // Touch only the mtime: the ETag is still the content signal, so still no GET.
    const readme = mock.state.buckets.get("docs-bucket")?.get("docs/readme.md");
    if (readme !== undefined) readme.lastModified = "2024-05-05T12:00:00.000Z";
    const touched = await collect(
      s3.fetchDelta(config, secrets(), cursor, new AbortController().signal),
    );
    expect(upserts(touched)).toHaveLength(0);
    expect(mock.state.getObjectCount).toBe(getsAfterFirst);

    // Rewrite the object: new ETag, exactly one download and one upsert.
    mock.state.addObject(
      "docs-bucket",
      "docs/readme.md",
      "# Readme\n\nRewritten S3 body.",
      { etag: "etag-readme-v2" },
    );
    const third = await collect(
      s3.fetchDelta(config, secrets(), cursor, new AbortController().signal),
    );
    const changed = upserts(third);
    expect(changed).toHaveLength(1);
    expect(changed[0]?.externalId).toBe("docs/readme.md");
    expect(changed[0]?.content).toContain("Rewritten S3 body.");
    expect(mock.state.getObjectCount).toBe(getsAfterFirst + 1);
    expect(cursor.itemHashes["docs/readme.md"]).toBe(
      sha256Hex("s3-v1|docs-bucket|docs/readme.md|etag-readme-v2"),
    );
  });

  test("emits delete events for every tracked key that vanished upstream", async () => {
    const mock = startMock();
    seedMock(mock);
    const s3 = plugin();
    const config = s3Config(mock, { prefix: "docs/" });
    const cursor = { itemHashes: {} as Record<string, string> };
    await collect(s3.fetchDelta(config, secrets(), cursor, new AbortController().signal));
    expect(Object.keys(cursor.itemHashes)).toHaveLength(5);

    // Remove two objects upstream; the directory marker and sibling stay.
    const bucket = mock.state.buckets.get("docs-bucket") as Map<string, MockObject>;
    bucket.delete("docs/a & b.md");
    bucket.delete("docs/nested/deep.txt");

    const events = await collect(
      s3.fetchDelta(config, secrets(), cursor, new AbortController().signal),
    );
    expect(upserts(events)).toHaveLength(0);
    expect(deletes(events).sort((a, b) => a.externalId.localeCompare(b.externalId))).toEqual([
      { externalId: "docs/a & b.md", sourceUri: "s3://docs-bucket/docs/a & b.md" },
      { externalId: "docs/nested/deep.txt", sourceUri: "s3://docs-bucket/docs/nested/deep.txt" },
    ]);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual([
      "docs/huge.md",
      "docs/readme.md",
      "docs/sibling.md",
    ]);
  });

  test("a non-200 listing and an aborted signal both surface as CortexError", async () => {
    const mock = startMock();
    seedMock(mock);
    const missing = createS3Plugin({ timeoutMs: 2_000 });
    let listingError: unknown;
    try {
      await collect(
        missing.fetchDelta(
          s3Config(mock, { bucket: "missing-bucket" }),
          secrets(),
          { itemHashes: {} },
          new AbortController().signal,
        ),
      );
    } catch (error) {
      listingError = error;
    }
    expect(listingError).toBeInstanceOf(CortexError);
    expect((listingError as CortexError).code).toBe("connector_sync_failed");
    expect((listingError as Error).message).toMatch(/does not exist/);

    const pre = new AbortController();
    pre.abort();
    let abortError: unknown;
    try {
      await collect(
        plugin().fetchDelta(s3Config(mock), secrets(), { itemHashes: {} }, pre.signal),
      );
    } catch (error) {
      abortError = error;
    }
    expect(abortError).toBeInstanceOf(CortexError);
    expect((abortError as CortexError).code).toBe("aborted");
    expect((abortError as Error).message).toMatch(/sync aborted/i);
  });
});

// ---------------------------------------------------------------------------
// Full sync through the engine
// ---------------------------------------------------------------------------

describe("syncConnectorSource with S3", () => {
  test("ingests, skips, retracts and rewrites evidence end to end", async () => {
    const mock = startMock();
    seedMock(mock);
    const harness = engineSetup(s3Config(mock, { prefix: "docs/" }), secrets());

    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(5);
    expect(first.itemsDeleted).toBe(0);
    expect(first.evidenceCount).toBeGreaterThanOrEqual(5);

    const readmeUri = "s3://docs-bucket/docs/readme.md";
    const records = harness.engine.listEvidenceBySource(harness.scopeId, readmeUri, 50);
    expect(records.length).toBeGreaterThan(0);
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("Hello S3 docs.");
    expect(records[0]?.sourceClass).toBe("s3");
    expect(records[0]?.validAt).toBe(Date.parse(DEFAULT_LASTMODIFIED));
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("docs/readme.md");
    expect(metadata.provider).toBe("s3");
    expect(metadata.bucket).toBe("docs-bucket");
    expect(metadata.key).toBe("docs/readme.md");

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(5);
    expect(row?.config).not.toHaveProperty("accessKeyId");
    expect(row?.secretKeys.sort()).toEqual(["accessKeyId", "secretAccessKey"]);

    // Second run: nothing changed upstream, no body is downloaded.
    const getsBefore = mock.state.getObjectCount;
    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsSkipped).toBe(0);
    expect(second.evidenceCount).toBe(0);
    expect(mock.state.getObjectCount).toBe(getsBefore);

    // Rewrite upstream: only the changed document is re-recorded.
    mock.state.addObject(
      "docs-bucket",
      "docs/readme.md",
      "# Readme\n\nSecond version of the S3 body.",
      { etag: "etag-readme-edited" },
    );
    const third = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(third.itemsUpserted).toBe(1);
    const updated = harness.engine
      .listEvidenceBySource(harness.scopeId, readmeUri, 50)
      .map((record) => record.content ?? "")
      .join("\n");
    expect(updated).toContain("Second version of the S3 body.");

    // Delete upstream: evidence is retracted exactly while siblings survive.
    (mock.state.buckets.get("docs-bucket") as Map<string, MockObject>).delete(
      "docs/readme.md",
    );
    const fourth = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(fourth.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, readmeUri, 50)).toHaveLength(0);
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        "s3://docs-bucket/docs/sibling.md",
        50,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      Object.keys(harness.store.getCursor(harness.source.id).itemHashes).sort(),
    ).toEqual([
      "docs/a & b.md",
      "docs/huge.md",
      "docs/nested/deep.txt",
      "docs/sibling.md",
    ]);
  });

  test("a deleted object leaves zero stale recall hits and spares its sibling", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme\n\nzebrafish s3 marker.", {
      etag: "e-readme",
    });
    mock.state.addObject("docs-bucket", "docs/sibling.md", "# Sibling\n\nordinary sibling text.", {
      etag: "e-sibling",
    });
    const harness = engineSetup(s3Config(mock, { prefix: "docs/" }), secrets());

    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const before = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "zebrafish s3 marker",
      k: 5,
    });
    expect(before.items.some((item) => item.content.includes("zebrafish"))).toBe(true);

    (mock.state.buckets.get("docs-bucket") as Map<string, MockObject>).delete("docs/readme.md");
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsDeleted).toBe(1);

    const after = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "zebrafish s3 marker",
      k: 5,
    });
    expect(after.items.some((item) => item.content.includes("zebrafish"))).toBe(false);
    const sibling = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "ordinary sibling text",
      k: 5,
    });
    expect(sibling.items.some((item) => item.content.includes("ordinary sibling"))).toBe(true);
    expect(harness.store.getCursor(harness.source.id).itemHashes["docs/sibling.md"]).toBe(
      sha256Hex("s3-v1|docs-bucket|docs/sibling.md|e-sibling"),
    );
  });

  test("an abort mid-sync throws CortexError(aborted) and preserves the prior cursor", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme\n\ninitial body.", {
      etag: "e-readme",
    });
    const harness = engineSetup(s3Config(mock, { prefix: "docs/" }), secrets());

    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const cursorBefore = harness.store.getCursor(harness.source.id);
    expect(Object.keys(cursorBefore.itemHashes)).toEqual(["docs/readme.md"]);

    // A new object forces a GetObject; the mock aborts the caller's signal
    // exactly while that download is in flight (deterministic, no sleeps).
    mock.state.addObject("docs-bucket", "docs/new.md", "# New\n\naborted body.", {
      etag: "e-new",
    });
    const controller = new AbortController();
    let sawGet = false;
    mock.state.onRequest = ({ method, path }) => {
      if (method === "GET" && path === "/docs-bucket/docs/new.md" && !sawGet) {
        sawGet = true;
        controller.abort();
      }
    };

    let caught: unknown;
    try {
      await syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: harness.source.id,
        signal: controller.signal,
      });
    } catch (error) {
      caught = error;
    }
    expect(sawGet).toBe(true);
    expect(caught).toBeInstanceOf(CortexError);
    expect((caught as CortexError).code).toBe("aborted");
    expect(harness.store.getCursor(harness.source.id)).toEqual(cursorBefore);
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).toBe("Sync aborted");
    // The aborted run did not retract the previously synced document.
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        "s3://docs-bucket/docs/readme.md",
        50,
      ).length,
    ).toBeGreaterThan(0);

    // A direct generator consumer sees the same contract between yields.
    mock.state.onRequest = undefined;
    const directCursor = { itemHashes: { ...cursorBefore.itemHashes } };
    const iterator = plugin()
      .fetchDelta(
        s3Config(mock, { prefix: "docs/" }),
        secrets(),
        directCursor,
        controller.signal,
      )
      [Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow(/aborted/i);
  });

  test("credentials never appear in responses, errors or stored records", async () => {
    const mock = startMock();
    mock.state.addObject("docs-bucket", "docs/readme.md", "# Readme\n\nsecret hygiene.", {
      etag: "e-readme",
    });
    mock.state.leakSecretsInErrors = true;
    const harness = engineSetup(s3Config(mock, { prefix: "docs/" }), secrets({ sessionToken: TEST_SESSION_TOKEN }));

    mock.state.requestSessionToken = TEST_SESSION_TOKEN;
    const verified = await plugin().verify(s3Config(mock), secrets({ sessionToken: TEST_SESSION_TOKEN }));
    expect(verified.ok).toBe(true);
    assertNoSecrets(verified);

    const synced = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(synced.itemsUpserted).toBe(1);
    assertNoSecrets(synced);

    const record = harness.store.get(harness.source.id);
    expect(record?.config).toEqual({ ...s3Config(mock, { prefix: "docs/" }) });
    assertNoSecrets(record);
    assertNoSecrets(harness.store.list());
    expect(harness.store.decryptSecretsFor(harness.source.id)).toEqual(
      secrets({ sessionToken: TEST_SESSION_TOKEN }),
    );

    // The mock echoes the credentials in its error body; the connector must
    // scrub them before the message is stored or re-served.
    const failing = engineSetup(
      s3Config(mock, { bucket: "missing-bucket" }),
      secrets(),
    );
    let caught: unknown;
    try {
      await syncConnectorSource({
        engine: failing.engine,
        signer: failing.human,
        store: failing.store,
        registry: failing.registry,
        sourceId: failing.source.id,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CortexError);
    const message = (caught as Error).message;
    expect(message).not.toContain(TEST_ACCESS_KEY_ID);
    expect(message).not.toContain(TEST_SECRET_ACCESS_KEY);
    const failedRow = failing.store.get(failing.source.id);
    expect(failedRow?.lastStatus).toBe("error");
    assertNoSecrets(failedRow);

    // Request headers are the only place a credential may appear — never a body.
    for (const request of mock.state.requests) {
      expect(request.path).not.toContain(TEST_ACCESS_KEY_ID);
      expect(request.search).not.toContain(TEST_SECRET_ACCESS_KEY);
    }
  });
});
