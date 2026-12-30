/**
 * Google Drive Sync connector against a hermetic mock Google API.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the Drive REST
 * API and OAuth token endpoint the connector uses:
 *
 * - `POST /oauth2/token` verifies the RS256 service-account assertion against a
 *   real ephemeral RSA public key (`createVerify("RSA-SHA256")`), checks the
 *   issuer, scope, audience and lifetime, then issues a bearer token;
 * - `GET /drive/v3/about`, `/drive/v3/files` (folder queries + pagination),
 *   `/drive/v3/files/:id/export`, `/drive/v3/files/:id?alt=media`,
 *   `/drive/v3/changes/startPageToken` and `/drive/v3/changes` behave like the
 *   real endpoints — so the tests exercise real HTTP, real JWT signing and the
 *   real Changes API flow instead of a stubbed `fetch`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  isConnectorSyncActive,
  syncConnectorSource,
} from "../src/index.ts";
import {
  GOOGLE_DRIVE_READONLY_SCOPE,
  GOOGLE_JWT_BEARER_GRANT,
  createGoogleDrivePlugin,
  createServiceAccountJwt,
  mintServiceAccountToken,
  parseGoogleDriveFolderIds,
  parseServiceAccountJson,
} from "../src/gdrive.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorSyncCursor,
} from "../src/types.ts";

const CLEANUPS: Array<() => void> = [];

afterEach(() => {
  while (CLEANUPS.length > 0) (CLEANUPS.pop() as () => void)();
});

/** Real ephemeral RSA keypair shared by every mock token endpoint. */
const RSA_KEYPAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = RSA_KEYPAIR.privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString();
const PUBLIC_KEY_PEM = RSA_KEYPAIR.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();

const CLIENT_EMAIL = "sync-bot@cortex-test.iam.gserviceaccount.com";
const ACCESS_TOKEN = "ya29.cortex-drive-access-token";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DOC_MIME = "application/vnd.google-apps.document";
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const SLIDES_MIME = "application/vnd.google-apps.presentation";

// ---------------------------------------------------------------------------
// Mock Google server
// ---------------------------------------------------------------------------

interface MockDriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  md5Checksum?: string;
  size?: string;
  trashed?: boolean;
  parents?: string[];
  /** Export mime type → exported body. */
  exports?: Record<string, string>;
  /** Regular-file bytes, served for `alt=media`. */
  media?: string;
}

interface MockChange {
  fileId: string;
  removed?: boolean;
  file?: MockDriveFile;
}

interface MockChangePage {
  changes: MockChange[];
  newStartPageToken?: string;
  nextPageToken?: string;
}

interface MockState {
  clientEmail: string;
  publicKeyPem: string;
  accessToken: string;
  user: { emailAddress: string; displayName: string };
  files: MockDriveFile[];
  startPageToken: string;
  changePages: Record<string, MockChangePage>;
  requests: string[];
  tokenRequests: number;
  /** Last `assertion` form value received by the token endpoint. */
  lastAssertion: string;
  aboutStatus?: number;
  filesStatus?: number;
  /** Emit a nextPageToken on every listing page to hit the pagination bound. */
  endlessListing?: boolean;
  delayMs: number;
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  serviceAccountJson: string;
  close: () => void;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function tokenError(error: string, detail = "mock token rejection"): Response {
  return json({ error, error_description: detail }, 401);
}

function verifyJwt(
  jwt: string,
  publicKeyPem: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | undefined {
  const parts = jwt.split(".");
  if (parts.length !== 3) return undefined;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerPart}.${payloadPart}`);
  verifier.end();
  const valid = verifier.verify(publicKeyPem, Buffer.from(signaturePart, "base64url"));
  if (!valid) return undefined;
  if (header === null || typeof header !== "object") return undefined;
  if (payload === null || typeof payload !== "object") return undefined;
  return {
    header: header as Record<string, unknown>,
    payload: payload as Record<string, unknown>,
  };
}

function apiFile(file: MockDriveFile): Record<string, unknown> {
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    modifiedTime: file.modifiedTime ?? "2024-05-01T10:00:00Z",
    md5Checksum: file.md5Checksum,
    size: file.size,
    trashed: file.trashed === true,
    parents: file.parents ?? [],
  };
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    clientEmail: CLIENT_EMAIL,
    publicKeyPem: PUBLIC_KEY_PEM,
    accessToken: ACCESS_TOKEN,
    user: {
      emailAddress: "sync-bot@cortex-test.iam.gserviceaccount.com",
      displayName: "Cortex Sync Bot",
    },
    files: [],
    startPageToken: "start-token",
    changePages: {},
    requests: [],
    tokenRequests: 0,
    lastAssertion: "",
    delayMs: 0,
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      state.requests.push(`${url.pathname}${url.search}`);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      // --- OAuth token endpoint -------------------------------------------
      if (url.pathname === "/oauth2/token") {
        state.tokenRequests += 1;
        if (request.method !== "POST") return tokenError("invalid_request");
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") !== GOOGLE_JWT_BEARER_GRANT) {
          return tokenError("unsupported_grant_type");
        }
        const assertion = form.get("assertion") ?? "";
        state.lastAssertion = assertion;
        const verified = verifyJwt(assertion, state.publicKeyPem);
        // Echo the assertion so a scrubbing bug would leak a credential.
        const echoed = `invalid_grant for assertion ${assertion}`;
        if (!verified) return tokenError("invalid_grant", echoed);
        const { header, payload } = verified;
        if (header.alg !== "RS256") return tokenError("invalid_grant", echoed);
        if (payload.iss !== state.clientEmail) return tokenError("invalid_grant", echoed);
        if (payload.scope !== GOOGLE_DRIVE_READONLY_SCOPE) {
          return tokenError("invalid_scope", echoed);
        }
        if (payload.aud !== `${url.origin}/oauth2/token`) {
          return tokenError("invalid_grant", echoed);
        }
        if (!(Number(payload.exp) > Number(payload.iat))) {
          return tokenError("invalid_grant", echoed);
        }
        return json({
          access_token: state.accessToken,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }

      // --- Authenticated Drive endpoints ----------------------------------
      if (request.headers.get("authorization") !== `Bearer ${state.accessToken}`) {
        return json({ error: { code: 401, message: "Invalid Credentials" } }, 401);
      }

      if (url.pathname === "/drive/v3/about") {
        if (state.aboutStatus !== undefined) {
          return json({ error: { code: state.aboutStatus, message: "mock about" } }, state.aboutStatus);
        }
        return json({ user: state.user });
      }

      if (url.pathname === "/drive/v3/changes/startPageToken") {
        return json({ startPageToken: state.startPageToken });
      }

      if (url.pathname === "/drive/v3/changes") {
        const pageToken = url.searchParams.get("pageToken") ?? "";
        const page = state.changePages[pageToken];
        if (page === undefined) {
          return json({ error: { code: 410, message: "Invalid page token" } }, 410);
        }
        const body: Record<string, unknown> = {
          changes: page.changes.map((change) => ({
            fileId: change.fileId,
            removed: change.removed === true,
            ...(change.file !== undefined ? { file: apiFile(change.file) } : {}),
          })),
        };
        if (page.newStartPageToken !== undefined) body.newStartPageToken = page.newStartPageToken;
        if (page.nextPageToken !== undefined) body.nextPageToken = page.nextPageToken;
        return json(body);
      }

      const exportMatch = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(url.pathname);
      if (exportMatch) {
        const file = state.files.find((entry) => entry.id === decodeURIComponent(exportMatch[1] as string));
        if (file === undefined) {
          return json({ error: { code: 404, message: "File not found" } }, 404);
        }
        const mimeType = url.searchParams.get("mimeType") ?? "";
        const exported = file.exports?.[mimeType];
        if (exported === undefined) {
          return json(
            { error: { code: 400, message: `Unsupported export type ${mimeType}` } },
            400,
          );
        }
        return new Response(exported, { headers: { "content-type": mimeType } });
      }

      const mediaMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (mediaMatch) {
        const file = state.files.find((entry) => entry.id === decodeURIComponent(mediaMatch[1] as string));
        if (file === undefined) {
          return json({ error: { code: 404, message: "File not found" } }, 404);
        }
        if (url.searchParams.get("alt") !== "media") return json(apiFile(file));
        if (file.media === undefined) {
          return json({ error: { code: 404, message: "No media" } }, 404);
        }
        return new Response(file.media, {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      if (url.pathname === "/drive/v3/files") {
        if (state.filesStatus !== undefined) {
          return json({ error: { code: state.filesStatus, message: "mock listing" } }, state.filesStatus);
        }
        const q = url.searchParams.get("q") ?? "";
        const parentMatch = /'((?:[^'\\]|\\.)*)'\s+in\s+parents/.exec(q);
        const parentId = parentMatch
          ? (parentMatch[1] as string).replace(/\\([\\'])/g, "$1")
          : undefined;
        let files = state.files.filter((file) => file.trashed !== true);
        if (parentId !== undefined) {
          files = files.filter((file) => (file.parents ?? []).includes(parentId));
        }
        files = files.slice().sort((a, b) => a.id.localeCompare(b.id));
        const rawSize = Number(url.searchParams.get("pageSize") ?? "1000");
        const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 1000;
        const rawOffset = url.searchParams.get("pageToken") ?? "offset-0";
        const offsetMatch = /^offset-(\d+)$/.exec(rawOffset);
        const offset = offsetMatch ? Number(offsetMatch[1]) : 0;
        const slice = files.slice(offset, offset + pageSize);
        const body: Record<string, unknown> = { files: slice.map(apiFile) };
        if (state.endlessListing === true || offset + pageSize < files.length) {
          body.nextPageToken = `offset-${offset + pageSize}`;
        }
        return json(body);
      }

      return json({ error: { code: 404, message: "not found" } }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const serviceAccountJson = JSON.stringify({
    type: "service_account",
    project_id: "cortex-test",
    client_email: state.clientEmail,
    private_key: PRIVATE_KEY_PEM,
    token_uri: `${baseUrl}/oauth2/token`,
  });
  const close = (): void => {
    server.stop(true);
  };
  CLEANUPS.push(close);
  return { state, baseUrl, serviceAccountJson, close };
}

function driveFile(
  overrides: Partial<MockDriveFile> & { id: string; name: string; mimeType: string },
): MockDriveFile {
  return { modifiedTime: "2024-05-01T10:00:00Z", ...overrides };
}

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

async function collectEvents(
  iterable: AsyncIterable<ConnectorDeltaEvent>,
): Promise<ConnectorDeltaEvent[]> {
  const events: ConnectorDeltaEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function upsertDocs(events: ConnectorDeltaEvent[]): ConnectorDocument[] {
  const docs: ConnectorDocument[] = [];
  for (const event of events) if (event.kind === "upsert") docs.push(event.doc);
  return docs;
}

function deleteEvents(
  events: ConnectorDeltaEvent[],
): Array<{ externalId: string; sourceUri: string }> {
  const out: Array<{ externalId: string; sourceUri: string }> = [];
  for (const event of events) {
    if (event.kind === "delete") {
      out.push({ externalId: event.externalId, sourceUri: event.sourceUri });
    }
  }
  return out;
}

const EMPTY_CURSOR = (): ConnectorSyncCursor => ({ itemHashes: {} });

function engineSetup(
  mock: MockServer,
  config: Record<string, unknown>,
  secrets?: Record<string, string>,
) {
  const engine = new CortexEngine();
  CLEANUPS.push(() => engine.close());
  const human = generateKeypair("human:gdrive", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("gdrive-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createGoogleDrivePlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "gdrive",
    scopeId,
    name: "Google Drive",
    config,
    secrets: secrets ?? { serviceAccountJson: mock.serviceAccountJson },
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

// ---------------------------------------------------------------------------
// Service account auth
// ---------------------------------------------------------------------------

describe("Google Drive service account auth", () => {
  test("createServiceAccountJwt builds a verifiable RS256 assertion", () => {
    const nowMs = Date.parse("2024-05-01T10:00:00Z");
    const jwt = createServiceAccountJwt({
      clientEmail: CLIENT_EMAIL,
      privateKey: PRIVATE_KEY_PEM,
      audience: "https://oauth2.googleapis.com/token",
      nowMs,
    });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0] as string, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1] as string, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload.iss).toBe(CLIENT_EMAIL);
    expect(payload.scope).toBe(GOOGLE_DRIVE_READONLY_SCOPE);
    expect(payload.aud).toBe("https://oauth2.googleapis.com/token");
    expect(payload.iat).toBe(Math.floor(nowMs / 1000));
    expect(payload.exp - payload.iat).toBe(3600);

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    expect(
      verifier.verify(PUBLIC_KEY_PEM, Buffer.from(parts[2] as string, "base64url")),
    ).toBe(true);

    // A tampered payload no longer verifies.
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...payload, iss: "attacker@example.com" }),
      "utf8",
    ).toString("base64url");
    const tamperedVerifier = createVerify("RSA-SHA256");
    tamperedVerifier.update(`${parts[0]}.${tamperedPayload}`);
    tamperedVerifier.end();
    expect(
      tamperedVerifier.verify(PUBLIC_KEY_PEM, Buffer.from(parts[2] as string, "base64url")),
    ).toBe(false);
  });

  test("createServiceAccountJwt clamps the lifetime and honors scopes/subject", () => {
    const jwt = createServiceAccountJwt({
      clientEmail: CLIENT_EMAIL,
      privateKey: PRIVATE_KEY_PEM,
      scopes: ["scope:one", "scope:two"],
      subject: "user@example.com",
      nowMs: 0,
      expiresInSeconds: 99_999,
    });
    const payload = JSON.parse(
      Buffer.from(jwt.split(".")[1] as string, "base64url").toString("utf8"),
    );
    expect(payload.scope).toBe("scope:one scope:two");
    expect(payload.sub).toBe("user@example.com");
    expect(payload.iat).toBe(0);
    expect(payload.exp - payload.iat).toBe(3600);
    expect(() =>
      createServiceAccountJwt({ clientEmail: "", privateKey: PRIVATE_KEY_PEM }),
    ).toThrow(/client_email is required/);
    expect(() =>
      createServiceAccountJwt({ clientEmail: CLIENT_EMAIL, privateKey: "not-a-key" }),
    ).toThrow(/could not sign/);
  });

  test("parseServiceAccountJson normalizes escaped newlines and rejects incomplete keys", () => {
    const escaped = JSON.stringify({
      client_email: CLIENT_EMAIL,
      private_key: PRIVATE_KEY_PEM.replace(/\n/g, "\\n"),
      token_uri: "https://oauth2.example/token",
    });
    const key = parseServiceAccountJson(escaped);
    expect(key.client_email).toBe(CLIENT_EMAIL);
    expect(key.private_key.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
    expect(key.private_key).toContain("\n");
    expect(key.token_uri).toBe("https://oauth2.example/token");

    expect(() => parseServiceAccountJson("{not json")).toThrow(/not valid JSON/);
    expect(() => parseServiceAccountJson("")).toThrow(/required/);
    expect(() =>
      parseServiceAccountJson(JSON.stringify({ client_email: CLIENT_EMAIL })),
    ).toThrow(/private_key is required/);
    expect(() =>
      parseServiceAccountJson(JSON.stringify({ private_key: PRIVATE_KEY_PEM })),
    ).toThrow(/client_email is required/);
  });

  test("mintServiceAccountToken exchanges a signed assertion for a bearer token", async () => {
    const mock = startMock();
    const minted = await mintServiceAccountToken(mock.serviceAccountJson, {
      tokenUrl: `${mock.baseUrl}/oauth2/token`,
      timeoutMs: 5_000,
    });
    expect(minted.accessToken).toBe(mock.state.accessToken);
    expect(minted.tokenUri).toBe(`${mock.baseUrl}/oauth2/token`);
    expect(minted.expiresAt).toBeGreaterThan(Date.now() - 1_000);
    expect(mock.state.tokenRequests).toBe(1);
  });

  test("mintServiceAccountToken scrubs a rejected key", async () => {
    const mock = startMock();
    const rogueKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const serviceAccountJson = JSON.stringify({
      client_email: mock.state.clientEmail,
      private_key: rogueKey,
      token_uri: `${mock.baseUrl}/oauth2/token`,
    });
    let error: unknown;
    try {
      await mintServiceAccountToken(serviceAccountJson, { timeoutMs: 5_000 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toMatch(/token exchange failed \(HTTP 401\)/);
    // The mock echoes the signed assertion: it must be replaced by `***`.
    expect(mock.state.lastAssertion.length).toBeGreaterThan(0);
    expect((error as Error).message).toContain("***");
    expect((error as Error).message).not.toContain(mock.state.lastAssertion);
    expect((error as Error).message).not.toContain("BEGIN PRIVATE KEY");
    expect((error as Error).message).not.toContain(rogueKey.split("\n")[1] as string);
  });
});

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

describe("Google Drive config", () => {
  const plugin = createGoogleDrivePlugin();

  test("descriptor matches the Google Drive Sync app", () => {
    expect(plugin.id).toBe("gdrive");
    expect(plugin.label).toBe("Google Drive Sync");
    expect(plugin.description).toContain("Docs, Sheets & Slides export cleanly");
    expect(plugin.description).toContain("regular files sync as-is");
    expect(plugin.configSchema.map((field) => field.key)).toEqual([
      "folderIds",
      "serviceAccountJson",
      "includeSharedDrives",
    ]);
    const folderIds = plugin.configSchema.find((field) => field.key === "folderIds");
    expect(folderIds?.type).toBe("csv");
    expect(folderIds?.placeholder).toBe("1AbC..., 1XyZ...");
    expect(folderIds?.description).toBe(
      "Optional folder IDs; leave blank to sync all folders shared with the service account",
    );
    const serviceAccount = plugin.configSchema.find(
      (field) => field.key === "serviceAccountJson",
    );
    expect(serviceAccount?.type).toBe("secret");
    expect(serviceAccount?.required).toBe(true);
    expect(
      plugin.configSchema.find((field) => field.key === "includeSharedDrives")?.defaultValue,
    ).toBe(true);
  });

  test("csv folder ids parse, dedupe and reject pasted URLs", () => {
    expect(parseGoogleDriveFolderIds(undefined)).toEqual([]);
    expect(parseGoogleDriveFolderIds("")).toEqual([]);
    expect(parseGoogleDriveFolderIds("1AbC, 1XyZ")).toEqual(["1AbC", "1XyZ"]);
    expect(parseGoogleDriveFolderIds(["a_1", "a_1", "-b2"])).toEqual(["a_1", "-b2"]);
    expect(() => parseGoogleDriveFolderIds("https://drive.google.com/drive/folders/x")).toThrow(
      /not a valid Google Drive folder id/,
    );
  });

  test("validateConfig rejects credential-shaped config keys", () => {
    expect(() => plugin.validateConfig({ accessToken: "plain" } as never)).toThrow(
      /must be supplied in secrets/,
    );
    expect(() => plugin.validateConfig({ serviceAccountJson: "{}" } as never)).toThrow(
      /must be supplied in secrets/,
    );
    expect(() => plugin.validateConfig({ privateKey: "pem" } as never)).toThrow(
      /must be supplied in secrets/,
    );
    expect(() => plugin.validateConfig({ token: "plain" } as never)).toThrow(
      /token must be supplied in secrets/,
    );
    expect(() => plugin.validateConfig({ password: "plain" } as never)).toThrow(
      /password must be supplied in secrets/,
    );
    // Untouched empty form fields round-trip fine.
    expect(() =>
      plugin.validateConfig({
        folderIds: "folder-a",
        accessToken: "",
        serviceAccountJson: "",
      } as never),
    ).not.toThrow();
  });

  test("validateConfig checks apiBaseUrl, tokenUrl, booleans and maxFileBytes", () => {
    expect(() =>
      plugin.validateConfig({
        folderIds: ["folder-a", "folder-b"],
        includeSharedDrives: false,
        maxFileBytes: 1024,
        apiBaseUrl: "http://127.0.0.1:9999",
        tokenUrl: "http://127.0.0.1:9999/oauth2/token",
      }),
    ).not.toThrow();
    expect(() => plugin.validateConfig({ apiBaseUrl: "ftp://host" })).toThrow(/http:\/\//);
    expect(() => plugin.validateConfig({ apiBaseUrl: "https://host/?q=1" })).toThrow(/query/);
    expect(() => plugin.validateConfig({ tokenUrl: "not a url" })).toThrow(/http:\/\//);
    expect(() => plugin.validateConfig({ maxFileBytes: 0 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ maxFileBytes: 1.5 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ includeSharedDrives: "maybe" as never })).toThrow(
      /boolean/,
    );
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Google Drive verify", () => {
  test("reports the service account email", async () => {
    const mock = startMock();
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { apiBaseUrl: mock.baseUrl },
      { serviceAccountJson: mock.serviceAccountJson },
    );
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe(
      `Connected to Google Drive (${mock.state.user.emailAddress})`,
    );
    expect(
      mock.state.requests.some(
        (entry) => entry.startsWith("/drive/v3/about") && entry.includes("fields=user"),
      ),
    ).toBe(true);
    expect(mock.state.tokenRequests).toBe(1);
  });

  test("a direct accessToken secret skips the token exchange", async () => {
    const mock = startMock();
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { apiBaseUrl: mock.baseUrl },
      { accessToken: mock.state.accessToken },
    );
    expect(result.ok).toBe(true);
    expect(mock.state.tokenRequests).toBe(0);
  });

  test("maps 401 to a scrubbed rejection", async () => {
    const mock = startMock({ aboutStatus: 401, accessToken: "ya29.super-secret-token-value" });
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { apiBaseUrl: mock.baseUrl },
      { accessToken: "ya29.super-secret-token-value" },
    );
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toMatch(/rejected the credentials/);
    expect(result.message).not.toContain("ya29.super-secret-token-value");
  });

  test("network errors never echo the key material", async () => {
    const plugin = createGoogleDrivePlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED ${CLIENT_EMAIL} Bearer secret-token-value`);
      }) as unknown as typeof fetch,
    });
    const result = await plugin.verify(
      { apiBaseUrl: "http://127.0.0.1:9" },
      { accessToken: "secret-token-value" },
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("secret-token-value");
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Initial sync
// ---------------------------------------------------------------------------

function initialFolderTree(): MockDriveFile[] {
  return [
    driveFile({ id: "folder-a", name: "Team", mimeType: FOLDER_MIME, parents: ["root"] }),
    driveFile({ id: "folder-b", name: "Archive", mimeType: FOLDER_MIME, parents: ["folder-a"] }),
    driveFile({
      id: "notes",
      name: "notes.txt",
      mimeType: "text/plain",
      parents: ["folder-a"],
      modifiedTime: "2024-05-01T10:00:00Z",
      media: "Team notes body marker",
    }),
    driveFile({
      id: "doc-1",
      name: "Project plan",
      mimeType: DOC_MIME,
      parents: ["folder-a"],
      modifiedTime: "2024-05-02T08:30:00Z",
      exports: { "text/markdown": "# Project plan\n\nDoc body marker." },
    }),
    driveFile({
      id: "sheet-1",
      name: "Budget",
      mimeType: SHEET_MIME,
      parents: ["folder-a"],
      modifiedTime: "2024-05-03T09:00:00Z",
      exports: { "text/csv": "name,price\nWidget,9.99\n" },
    }),
    driveFile({
      id: "slides-1",
      name: "Kickoff",
      mimeType: SLIDES_MIME,
      parents: ["folder-b"],
      exports: { "text/plain": "Slide one marker" },
    }),
    driveFile({
      id: "nested",
      name: "nested.txt",
      mimeType: "text/plain",
      parents: ["folder-b"],
      media: "nested body marker",
    }),
    driveFile({
      id: "trashed",
      name: "trashed.txt",
      mimeType: "text/plain",
      parents: ["folder-a"],
      trashed: true,
      media: "should never be fetched",
    }),
  ];
}

describe("Google Drive initial sync", () => {
  test("walks folders recursively and exports Docs, Sheets and Slides", async () => {
    const mock = startMock({ files: initialFolderTree() });
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const cursor = EMPTY_CURSOR();
    const controller = new AbortController();
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl, folderIds: "folder-a" as unknown as string[] },
        { accessToken: mock.state.accessToken },
        cursor,
        controller.signal,
      ),
    );
    const docs = upsertDocs(events);
    expect(docs.map((doc) => doc.externalId).sort()).toEqual([
      "doc-1",
      "nested",
      "notes",
      "sheet-1",
      "slides-1",
    ]);
    expect(deleteEvents(events)).toEqual([]);
    for (const doc of docs) {
      expect(doc.sourceUri).toBe(`gdrive://files/${doc.externalId}`);
      expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }

    const byId = new Map(docs.map((doc) => [doc.externalId, doc]));
    const notes = byId.get("notes") as ConnectorDocument;
    expect(notes.content).toContain("Team notes body marker");
    expect(notes.validAt).toBe(Date.parse("2024-05-01T10:00:00Z"));
    expect(notes.metadata.parents).toEqual(["folder-a"]);
    expect(notes.metadata.mimeType).toBe("text/plain");

    const doc = byId.get("doc-1") as ConnectorDocument;
    expect(doc.title).toBe("Project plan");
    expect(doc.content).toContain("Doc body marker");
    expect(doc.metadata.exportedMimeType).toBe("text/markdown");
    expect(doc.validAt).toBe(Date.parse("2024-05-02T08:30:00Z"));

    const sheet = byId.get("sheet-1") as ConnectorDocument;
    expect(sheet.content).toContain("| name | price |");
    expect(sheet.content).toContain("| Widget | 9.99 |");
    expect(sheet.metadata.exportedMimeType).toBe("text/csv");

    const slides = byId.get("slides-1") as ConnectorDocument;
    expect(slides.content).toContain("Slide one marker");
    expect(slides.metadata.exportedMimeType).toBe("text/plain");

    expect(cursor.cursor).toBe(mock.state.startPageToken);
    // Token first, then the configured folder (recursively into folder-b).
    expect(mock.state.requests[0]).toBe("/drive/v3/changes/startPageToken?supportsAllDrives=true");
    expect(mock.state.requests.some((entry) => entry.includes("%27folder-a%27+in+parents"))).toBe(
      true,
    );
    expect(mock.state.requests.some((entry) => entry.includes("%27folder-b%27+in+parents"))).toBe(
      true,
    );
    expect(
      mock.state.requests.every(
        (entry) =>
          entry.startsWith("/drive/v3/changes") ||
          entry.startsWith("/drive/v3/files") ||
          entry.startsWith("/oauth2/token"),
      ),
    ).toBe(true);
    // Shared drives are included by default.
    expect(mock.state.requests.some((entry) => entry.includes("includeItemsFromAllDrives=true"))).toBe(
      true,
    );
    // The trashed file was filtered upstream and never downloaded/exported.
    expect(mock.state.requests.some((entry) => entry.includes("/files/trashed"))).toBe(false);
  });

  test("Docs fall back from Markdown to plain-text export", async () => {
    const mock = startMock({
      files: [
        driveFile({
          id: "doc-plain",
          name: "Legacy doc",
          mimeType: DOC_MIME,
          parents: ["folder-a"],
          exports: { "text/plain": "Plain fallback marker" },
        }),
      ],
    });
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl, folderIds: ["folder-a"] },
        { accessToken: mock.state.accessToken },
        EMPTY_CURSOR(),
        new AbortController().signal,
      ),
    );
    const docs = upsertDocs(events);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.content).toContain("Plain fallback marker");
    const exports = mock.state.requests.filter((entry) => entry.includes("/export?"));
    expect(exports[0]).toContain("mimeType=text%2Fmarkdown");
    expect(exports[1]).toContain("mimeType=text%2Fplain");
  });

  test("regular files above maxFileBytes are skipped before download", async () => {
    const mock = startMock({
      files: [
        driveFile({
          id: "big",
          name: "big.txt",
          mimeType: "text/plain",
          size: "4096",
          media: "big marker",
        }),
        driveFile({
          id: "small",
          name: "small.txt",
          mimeType: "text/plain",
          size: "10",
          media: "small marker",
        }),
      ],
    });
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl, maxFileBytes: 100 },
        { accessToken: mock.state.accessToken },
        EMPTY_CURSOR(),
        new AbortController().signal,
      ),
    );
    expect(upsertDocs(events).map((doc) => doc.externalId)).toEqual(["small"]);
    expect(mock.state.requests.some((entry) => entry.startsWith("/drive/v3/files/big"))).toBe(false);
  });

  test("lists every shared non-trashed file when no folder ids are configured", async () => {
    const mock = startMock({
      files: [
        driveFile({ id: "a", name: "a.txt", mimeType: "text/plain", media: "a marker" }),
        driveFile({ id: "b", name: "b.txt", mimeType: "text/plain", media: "b marker" }),
        driveFile({ id: "gone", name: "gone.txt", mimeType: "text/plain", trashed: true }),
      ],
    });
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl },
        { accessToken: mock.state.accessToken },
        EMPTY_CURSOR(),
        new AbortController().signal,
      ),
    );
    expect(upsertDocs(events).map((doc) => doc.externalId).sort()).toEqual(["a", "b"]);
    const listing = mock.state.requests.find((entry) => entry.startsWith("/drive/v3/files?"));
    expect(listing).toContain("q=trashed+%3D+false");
    expect(listing).toContain("corpora=allDrives");
  });
});

// ---------------------------------------------------------------------------
// Incremental changes
// ---------------------------------------------------------------------------

describe("Google Drive incremental sync", () => {
  test("applies Changes API deltas and retracts removed and trashed files (E2E)", async () => {
    const mock = startMock({
      files: [
        driveFile({
          id: "notes",
          name: "notes.txt",
          mimeType: "text/plain",
          parents: ["folder-a"],
          modifiedTime: "2024-05-01T10:00:00Z",
          media: "initial marker",
        }),
        driveFile({
          id: "doc-1",
          name: "Research",
          mimeType: DOC_MIME,
          parents: ["folder-a"],
          exports: { "text/markdown": "Research body marker" },
        }),
        driveFile({
          id: "sheet-1",
          name: "Budget",
          mimeType: SHEET_MIME,
          parents: ["folder-a"],
          exports: { "text/csv": "item,amount\nHosting,10\n" },
        }),
      ],
    });
    const harness = engineSetup(mock, { apiBaseUrl: mock.baseUrl, folderIds: "folder-a" });
    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(3);
    const firstCursor = harness.store.getCursor(harness.source.id);
    expect(firstCursor.cursor).toBe(mock.state.startPageToken);
    expect(Object.keys(firstCursor.itemHashes).sort()).toEqual(["doc-1", "notes", "sheet-1"]);

    const notesUri = "gdrive://files/notes";
    expect(harness.engine.listEvidenceBySource(harness.scopeId, notesUri, 50).length).toBeGreaterThan(
      0,
    );
    expect(
      harness.engine
        .listEvidenceBySource(harness.scopeId, notesUri, 50)
        .some((record) => record.content?.includes("initial marker")),
    ).toBe(true);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "gdrive://files/doc-1", 50).length).toBeGreaterThan(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "gdrive://files/sheet-1", 50).length).toBeGreaterThan(0);

    // Deltas: notes changed, a new file appeared, doc-1 was permanently
    // removed, sheet-1 was trashed — split across two pages on purpose.
    const updatedNotes = driveFile({
      id: "notes",
      name: "notes.txt",
      mimeType: "text/plain",
      parents: ["folder-a"],
      modifiedTime: "2024-06-01T10:00:00Z",
      media: "updated marker",
    });
    const trashedSheet = driveFile({
      id: "sheet-1",
      name: "Budget",
      mimeType: SHEET_MIME,
      parents: ["folder-a"],
      trashed: true,
    });
    const newFile = driveFile({
      id: "new-1",
      name: "new.txt",
      mimeType: "text/plain",
      parents: ["folder-a"],
      media: "brand new marker",
    });
    // Upstream state follows the deltas (downloads read the live file bodies).
    mock.state.files = [updatedNotes, trashedSheet, newFile];
    mock.state.changePages[mock.state.startPageToken] = {
      changes: [
        { fileId: "notes", file: updatedNotes },
        { fileId: "doc-1", removed: true },
      ],
      nextPageToken: "changes-page-2",
    };
    mock.state.changePages["changes-page-2"] = {
      changes: [
        { fileId: "sheet-1", file: trashedSheet },
        { fileId: "new-1", file: newFile },
      ],
      newStartPageToken: "token-2",
    };

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(2);
    expect(second.itemsDeleted).toBe(2);

    const cursor = harness.store.getCursor(harness.source.id);
    expect(cursor.cursor).toBe("token-2");
    expect(Object.keys(cursor.itemHashes).sort()).toEqual(["new-1", "notes"]);
    expect(
      mock.state.requests.some((entry) =>
        entry.startsWith(`/drive/v3/changes?pageToken=${mock.state.startPageToken}`),
      ),
    ).toBe(true);
    expect(
      mock.state.requests.some((entry) => entry.startsWith("/drive/v3/changes?pageToken=changes-page-2")),
    ).toBe(true);

    const notesAfter = harness.engine.listEvidenceBySource(harness.scopeId, notesUri, 50);
    expect(notesAfter.some((record) => record.content?.includes("updated marker"))).toBe(true);
    expect(notesAfter.some((record) => record.content?.includes("initial marker"))).toBe(false);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "gdrive://files/doc-1", 50)).toHaveLength(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, "gdrive://files/sheet-1", 50)).toHaveLength(0);

    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "brand new marker",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("brand new marker"))).toBe(true);

    // Third run polls token-2: no changes, cursor advances cleanly.
    mock.state.changePages["token-2"] = { changes: [], newStartPageToken: "token-3" };
    const third = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(third.itemsUpserted).toBe(0);
    expect(harness.store.getCursor(harness.source.id).cursor).toBe("token-3");
    expect(harness.store.get(harness.source.id)?.lastStatus).toBe("ok");
  });

  test("enforces folderIds on changes: out-of-scope ignored, moved-out retracted, subfolders in scope", async () => {
    const subFolder = driveFile({
      id: "folder-a-sub",
      name: "Sub",
      mimeType: FOLDER_MIME,
      parents: ["folder-a"],
    });
    const nestedInScope = driveFile({
      id: "nested-in-scope",
      name: "nested.txt",
      mimeType: "text/plain",
      parents: ["folder-a-sub"],
      media: "nested in scope marker",
    });
    const outsideNew = driveFile({
      id: "outside-new",
      name: "outside.txt",
      mimeType: "text/plain",
      parents: ["other-folder"],
      media: "outside marker",
    });
    const movedOut = driveFile({
      id: "moved-out",
      name: "moved.txt",
      mimeType: "text/plain",
      parents: ["other-folder"],
      media: "moved marker",
    });
    const mock = startMock({
      startPageToken: "token-1",
      files: [subFolder, nestedInScope],
    });
    mock.state.changePages["token-1"] = {
      changes: [
        { fileId: outsideNew.id, file: outsideNew },
        { fileId: nestedInScope.id, file: nestedInScope },
        { fileId: movedOut.id, file: movedOut },
      ],
      newStartPageToken: "token-2",
    };
    const cursor: ConnectorSyncCursor = {
      cursor: "token-1",
      itemHashes: { "nested-in-scope": "hash-a", "moved-out": "hash-b" },
    };
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl, folderIds: ["folder-a"] },
        { accessToken: mock.state.accessToken },
        cursor,
        new AbortController().signal,
      ),
    );

    // The nested subfolder was discovered, so its file is in scope.
    expect(upsertDocs(events).map((doc) => doc.externalId)).toEqual(["nested-in-scope"]);
    // The file moved out of the configured folder is retracted.
    expect(deleteEvents(events)).toEqual([
      { externalId: "moved-out", sourceUri: "gdrive://files/moved-out" },
    ]);
    // The out-of-scope new file is ignored, never downloaded.
    expect(mock.state.requests.some((entry) => entry.includes("/files/outside-new"))).toBe(false);
    expect(mock.state.requests.some((entry) => entry.includes("/files/moved-out"))).toBe(false);
    expect(cursor.cursor).toBe("token-2");
  });

  test("a partial failed initial Google Drive listing does not advance cursor.cursor and retries the full listing on the next sync", async () => {
    const mock = startMock({
      startPageToken: "fresh-start-token",
      files: [
        driveFile({ id: "a", name: "a.txt", mimeType: "text/plain", media: "alpha marker" }),
      ],
    });
    // First page yields file `a`, then every following page keeps claiming a
    // next page so the initial listing fails at the pagination safety bound.
    mock.state.endlessListing = true;
    const harness = engineSetup(mock, { apiBaseUrl: mock.baseUrl });

    const partial = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(partial.partialSweep).toBe(true);
    expect(partial.enumerationComplete).toBe(false);
    expect(partial.uncertaintyReason).toBe("listing_failure");
    // The failed full walk must not persist the fresh startPageToken, or the
    // next sync would poll changes and skip every pre-existing unseen file.
    expect(harness.store.getCursor(harness.source.id).cursor).toBeUndefined();
    const aUri = "gdrive://files/a";
    expect(
      harness.engine
        .listEvidenceBySource(harness.scopeId, aUri, 50)
        .filter((record) => record.status === "active").length,
    ).toBeGreaterThan(0);

    // Next sync retries the full listing, now seeing the pre-existing `b` too.
    mock.state.endlessListing = false;
    mock.state.files.push(
      driveFile({ id: "b", name: "b.txt", mimeType: "text/plain", media: "beta marker" }),
    );
    const recovered = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(recovered.partialSweep).toBe(false);
    expect(recovered.enumerationComplete).toBe(true);
    expect(harness.store.getCursor(harness.source.id).cursor).toBe("fresh-start-token");
    const bUri = "gdrive://files/b";
    expect(
      harness.engine
        .listEvidenceBySource(harness.scopeId, bUri, 50)
        .filter((record) => record.status === "active").length,
    ).toBeGreaterThan(0);
  });

  test("recovers from an expired Changes token (HTTP 410) with a fresh listing and reconciliation", async () => {
    const mock = startMock({
      startPageToken: "fresh-token",
      files: [
        driveFile({ id: "kept", name: "kept.txt", mimeType: "text/plain", media: "kept marker" }),
        driveFile({ id: "new", name: "new.txt", mimeType: "text/plain", media: "new marker" }),
      ],
    });
    // No `expired-token` page: the mock answers 410 like a real expired cursor.
    const cursor: ConnectorSyncCursor = {
      cursor: "expired-token",
      itemHashes: { kept: "hash-kept", gone: "hash-gone" },
    };
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl },
        { accessToken: mock.state.accessToken },
        cursor,
        new AbortController().signal,
      ),
    );

    expect(upsertDocs(events).map((doc) => doc.externalId).sort()).toEqual(["kept", "new"]);
    // The file deleted during the expired-token window is retracted.
    expect(deleteEvents(events)).toEqual([
      { externalId: "gone", sourceUri: "gdrive://files/gone" },
    ]);
    expect(cursor.cursor).toBe("fresh-token");
    expect(
      mock.state.requests.some((entry) =>
        entry.startsWith("/drive/v3/changes?pageToken=expired-token"),
      ),
    ).toBe(true);
    expect(
      mock.state.requests.some((entry) => entry.startsWith("/drive/v3/changes/startPageToken")),
    ).toBe(true);
    expect(mock.state.requests.some((entry) => entry.startsWith("/drive/v3/files?"))).toBe(true);
  });

  test("emits deletes for removed and trashed changes without touching content", async () => {
    const mock = startMock({ startPageToken: "token-1" });
    mock.state.changePages["token-1"] = {
      changes: [
        { fileId: "gone", removed: true },
        {
          fileId: "trashed",
          file: driveFile({
            id: "trashed",
            name: "trashed.txt",
            mimeType: "text/plain",
            trashed: true,
          }),
        },
      ],
      newStartPageToken: "token-2",
    };
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const cursor: { cursor?: string; itemHashes: Record<string, string> } = {
      cursor: "token-1",
      itemHashes: {},
    };
    const events = await collectEvents(
      plugin.fetchDelta(
        { apiBaseUrl: mock.baseUrl },
        { accessToken: mock.state.accessToken },
        cursor,
        new AbortController().signal,
      ),
    );
    expect(deleteEvents(events)).toEqual([
      { externalId: "gone", sourceUri: "gdrive://files/gone" },
      { externalId: "trashed", sourceUri: "gdrive://files/trashed" },
    ]);
    expect(upsertDocs(events)).toEqual([]);
    expect(cursor.cursor).toBe("token-2");
  });

  test("a rejected token fails the sync with a scrubbed error", async () => {
    const mock = startMock({
      files: [driveFile({ id: "a", name: "a.txt", mimeType: "text/plain", media: "a" })],
      filesStatus: 401,
    });
    const harness = engineSetup(mock, { apiBaseUrl: mock.baseUrl, folderIds: "folder-a" });
    let error: unknown;
    try {
      await syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: harness.source.id,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toMatch(/rejected the credentials/);
    expect((error as Error).message).not.toContain("private_key");
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).not.toContain("private_key");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
  });

  test("an already-aborted signal stops before any upstream request", async () => {
    const mock = startMock();
    const plugin = createGoogleDrivePlugin({ timeoutMs: 5_000 });
    const controller = new AbortController();
    controller.abort();
    let error: unknown;
    try {
      await collectEvents(
        plugin.fetchDelta(
          { apiBaseUrl: mock.baseUrl },
          { accessToken: mock.state.accessToken },
          EMPTY_CURSOR(),
          controller.signal,
        ),
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("aborted");
    expect(mock.state.requests).toHaveLength(0);
  });

  test("an abort mid-sync unlocks the source and keeps the cursor", async () => {
    const mock = startMock({
      files: [driveFile({ id: "a", name: "a.txt", mimeType: "text/plain", media: "a marker" })],
      delayMs: 60,
    });
    const harness = engineSetup(mock, { apiBaseUrl: mock.baseUrl, folderIds: "folder-a" });
    const controller = new AbortController();
    const running = syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
      signal: controller.signal,
    });
    // Wait until the sync has started talking to the mock, then abort.
    const deadline = Date.now() + 3_000;
    while (mock.state.requests.length === 0 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    controller.abort();
    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
    expect(harness.store.get(harness.source.id)?.lastError).toBe("Sync aborted");
    expect(harness.store.getCursor(harness.source.id)).toEqual({ itemHashes: {} });
  });
});
