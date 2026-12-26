/**
 * Wave 33 Slice 33E — comprehensive live-daemon E2E for the Wave 32 surfaces.
 *
 * ONE real Cortex daemon (`CortexEngine` + `createCortexHttpServer` on
 * `127.0.0.1:0`, isolated SQLite under `/tmp/opencode/cortex-w32-e2e-<uuid>`)
 * plus hermetic loopback mocks: eight upstream systems (web crawl, WebDAV,
 * Nextcloud, Dropbox, Google Drive, OneDrive, SharePoint, YouTube), one
 * OpenAI-compatible LLM, and one HMAC-verifying webhook receiver. Nothing
 * touches the internet, no dependency is added, no `CORTEX_*` variable is read.
 *
 * Five pillars, each pinned to the product surface, never to an internal:
 *
 *  1. the 8 remaining Wave 32 connectors connect, verify, sync a first delta,
 *     skip unchanged content by hash, replace a modified document and retract a
 *     deleted one with zero stale recall hits, over the real HTTP daemon
 *     (`/v1/connectors/:id/verify`, `/v1/sources/connectors`, `…/sync`,
 *     `POST /v1/recall`), and all thirteen built-in plugins are surfaced by
 *     `GET /v1/connectors` and `cortex_sources({ action: "catalog" })`;
 *  2. unified Tier D: `POST /v1/enrich` answers `202` immediately with a bare
 *     `{}` and with the deprecated `profile: "fast"`, bisects a deliberately
 *     truncated multi-chunk batch, stamps `skipped_low_signal` stubs so
 *     `graphComplete` honestly reaches `true`, and `/v1/enrich/abort` tears
 *     down the held model socket (observed server-side) while leaving the
 *     daemon reusable;
 *  3. governance over REST: signed deletion certificate (issue → verify →
 *     one-character tamper fails), conflicts (list → `accept_winner` resolve
 *     with a standing change and a signed audit row), the bi-temporal entity
 *     timeline (`validAt` before `recordedAt`), the TTL prune dry-run/real
 *     sweep that expires a stale belief and keeps a pinned one, and a signed
 *     webhook ping verified (and tamper-rejected) by the receiver;
 *  4. the 4 governance `/mcp` tools answer over real `POST /mcp` JSON-RPC with
 *     payloads matching their REST routes;
 *  5. secret hygiene: every connector credential, the webhook HMAC secret, the
 *     admin key and the curator token (and their base64 forms) appear in no
 *     captured response body, error body or plaintext SQLite column.
 *
 * Two honest mock-side deviations, recorded rather than hidden:
 *
 *  - The WebDAV / Dropbox mocks advertise no ETag / `rev` / `content_hash`, so
 *    their plugins cannot skip upstream and the ENGINE's content-hash compare is
 *    the only skip — exactly the shape the Paperless-ngx suite proves.
 *  - The YouTube connector is append-only by design: its delta stream skips
 *    tracked videos by id (`cursor.itemHashes[videoId]`) before any watch-page
 *    request and emits no `delete` event for a video that leaves the feed, so
 *    its sync counters report `itemsSkipped` / `itemsDeleted` as `0` where the
 *    other plugins report the skip/retraction. The suite proves YouTube's
 *    *real* invariants (verify, first delta, in-plugin incremental skip with
 *    zero extra watch requests, additive growth for a newly published video)
 *    and proves retraction through the source-level purge path, while the
 *    other seven connectors exercise the full skip → replace → retract matrix.
 */

import { Database } from "bun:sqlite";
import { createVerify, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "@mocaos/cortex";
import { verifyWebhookSignature } from "@mocaos/cortex-feeders";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixture constants
// ---------------------------------------------------------------------------

const RUN_DIR = join("/tmp/opencode", `cortex-w32-e2e-${randomUUID()}`);
const DATA_DIR = join(RUN_DIR, "daemon-data");
const DB_PATH = join(RUN_DIR, "wave32.sqlite");

const SCOPE = DEFAULT_PRIVATE_SCOPE_ID;
const ADMIN_KEY = "cortex_w32_e2e_admin_key_5f3a9c1b";
const CURATOR_TOKEN = "cortex_w32_e2e_curator_token_8b17de42";

/** Every synthetic credential the suite plants, so hygiene can be proven. */
const SECRET = {
  webCrawlToken: "w32-crawl-bearer-token-4f8a1c9d2e",
  webDavUser: "w32-dav-alice",
  webDavPassword: "w32-dav-app-password-7c2b9e4a1f",
  nextcloudAppPassword: "w32-nc-app-password-1d9f3b6c8e",
  dropboxAccessToken: "w32-dropbox-access-token-2a7e5c13b9",
  oneDriveAccessToken: "w32-onedrive-access-token-9b3c7a21d5",
  sharePointClientSecret: "w32-sharepoint-client-secret-6e1d4f92ab",
  youTubeApiKey: "w32-youtube-api-key-3c8b2f57e0",
  webhookSecret: "w32-webhook-hmac-secret-5a1e9d63c7",
  adminKey: ADMIN_KEY,
  curatorToken: CURATOR_TOKEN,
};

/** Real ephemeral service-account RSA keypair for the Google Drive mock. */
const GDRIVE_SERVICE_ACCOUNT = (() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
})();

const GDRIVE_CLIENT_EMAIL = "w32-sync@cortex-e2e.iam.gserviceaccount.com";
const GDRIVE_ACCESS_TOKEN = "w32-ya29-google-drive-access-token";

/** Needles: one distinctive token per connector, plus its replacement. */
const NEEDLE = {
  crawl: "zirconwave",
  crawlNext: "zircondelta",
  webdav: "amberlith",
  webdavNext: "ambergranite",
  nextcloud: "berylquartz",
  nextcloudNext: "berylgneiss",
  dropbox: "cobaltmica",
  dropboxNext: "cobaltslate",
  gdrive: "dolomitex",
  gdriveNext: "dolomitespar",
  onedrive: "euxenite",
  onedriveNext: "euxenolive",
  sharepoint: "fergusonite",
  sharepointNext: "fergusbasalt",
  youtube: "gahnitemark",
  youtubeNext: "gahniteflint",
};

// ---------------------------------------------------------------------------
// Secret tracking + response capture (pillar 5)
// ---------------------------------------------------------------------------

interface TrackedSecret {
  label: string;
  value: string;
}

const TRACKED_SECRETS: TrackedSecret[] = [];
const CAPTURED_BODIES: Array<{ label: string; text: string; allowSecret?: boolean }> = [];
const ERROR_BODIES: Array<{ label: string; status: number; text: string }> = [];

function trackSecret(label: string, value: string): void {
  if (value.length > 0) TRACKED_SECRETS.push({ label, value });
}

/** Every form a secret could take in a body, a column or an error message. */
function secretVariants(value: string): string[] {
  const variants = [value];
  if (value.length >= 12) {
    variants.push(Buffer.from(value, "utf8").toString("base64"));
  }
  return variants;
}

function recordBody(label: string, text: string, allowSecret = false): void {
  CAPTURED_BODIES.push({ label, text, ...(allowSecret ? { allowSecret } : {}) });
}

function leaksIn(text: string): string[] {
  const found: string[] = [];
  for (const secret of TRACKED_SECRETS) {
    for (const variant of secretVariants(secret.value)) {
      if (text.includes(variant)) found.push(secret.label);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  text: string;
  json: Json;
}

let daemonBaseUrl = "";

async function rawCall(
  baseUrl: string,
  method: string,
  path: string,
  init: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const requestInit: RequestInit = { method, headers };
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    requestInit.body = JSON.stringify(init.body);
  }
  const response = await fetch(`${baseUrl}${path}`, requestInit);
  const text = await response.text();
  let json: Json = {};
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = {};
    }
  }
  return { status: response.status, text, json };
}

/** Admin-authenticated daemon call; every body is captured for the leak scan. */
async function api(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const result = await rawCall(daemonBaseUrl, method, path, {
    ...(body !== undefined ? { body } : {}),
    headers: { "x-api-key": ADMIN_KEY, ...headers },
  });
  const label = `${method} ${path}`;
  recordBody(label, result.text);
  if (result.status >= 400) ERROR_BODIES.push({ label, status: result.status, text: result.text });
  return result;
}

interface McpResult {
  status: number;
  isError: boolean;
  body: Json;
  raw: Json;
  text: string;
}

/** One real `POST /mcp` `tools/call` (JSON-RPC), captured like any other body. */
async function mcpCall(name: string, args: Json = {}): Promise<McpResult> {
  const response = await rawCall(daemonBaseUrl, "POST", "/mcp", {
    headers: { "x-api-key": ADMIN_KEY, "x-cortex-mcp-surface": "legacy-extended" },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
  recordBody(`mcp:${name}`, response.text);
  const result = (response.json["result"] ?? {}) as Json;
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const text = typeof content[0]?.["text"] === "string" ? content[0]["text"] : "{}";
  let parsed: Json = {};
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    parsed = {};
  }
  return {
    status: response.status,
    isError: result["isError"] === true,
    body: parsed,
    raw: result,
    text,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Mock 1 — web crawl site
// ---------------------------------------------------------------------------

interface CrawlSiteState {
  title: string;
  body: string;
  etag: string;
  gone: boolean;
  requests: Array<{ method: string; path: string; ifNoneMatch: string | null }>;
}

function startCrawlSite(initial: { title: string; body: string }): {
  state: CrawlSiteState;
  baseUrl: string;
  pageUrl: string;
  close: () => void;
} {
  const state: CrawlSiteState = {
    title: initial.title,
    body: initial.body,
    etag: '"crawl-v1"',
    gone: false,
    requests: [],
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      const ifNoneMatch = request.headers.get("if-none-match");
      state.requests.push({ method: request.method, path: url.pathname, ifNoneMatch });
      const authorization = request.headers.get("authorization") ?? "";
      if (authorization !== `Bearer ${SECRET.webCrawlToken}`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.pathname !== "/handbook" || state.gone) {
        return new Response("not found", { status: 404 });
      }
      const headers: Record<string, string> = {
        etag: state.etag,
        "last-modified": "Mon, 06 May 2024 09:00:00 GMT",
        "content-type": "text/html; charset=utf-8",
      };
      if (request.method === "HEAD") return new Response(null, { status: 200, headers });
      if (ifNoneMatch === state.etag) return new Response(null, { status: 304, headers });
      const html = [
        "<!doctype html>",
        "<html>",
        `<head><title>${escapeXml(state.title)}</title></head>`,
        "<body>",
        `<h1>${escapeXml(state.title)}</h1>`,
        "<h2>Collector notes</h2>",
        `<p>${escapeXml(state.body)}</p>`,
        "</body>",
        "</html>",
      ].join("");
      return new Response(html, { status: 200, headers });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    state,
    baseUrl,
    pageUrl: `${baseUrl}/handbook`,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 2 — WebDAV collection
// ---------------------------------------------------------------------------

interface DavFile {
  content: string;
  mtime: number;
  etag: string;
}

interface DavResource {
  href: string;
  path: string;
  name: string;
  isCollection: boolean;
}

function startWebDavServer(): {
  files: Map<string, DavFile>;
  directories: Set<string>;
  requests: Array<{ method: string; path: string }>;
  baseUrl: string;
  /** Some WebDAV servers advertise no ETag / Last-Modified at all. */
  flags: { omitFileValidators: boolean };
  close: () => void;
} {
  const files = new Map<string, DavFile>();
  const directories = new Set<string>(["/", "/notes"]);
  const requests: Array<{ method: string; path: string }> = [];
  const flags = { omitFileValidators: false };
  const expectedAuth = `Basic ${Buffer.from(
    `${SECRET.webDavUser}:${SECRET.webDavPassword}`,
    "utf8",
  ).toString("base64")}`;

  const parentOf = (path: string): string => {
    if (path === "/") return "/";
    const index = path.lastIndexOf("/");
    return index <= 0 ? "/" : path.slice(0, index);
  };
  const encodeHref = (path: string): string =>
    path
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
  const knownDirectory = (path: string): boolean => {
    if (path === "/") return true;
    if (directories.has(path)) return true;
    const prefix = `${path}/`;
    for (const filePath of files.keys()) if (filePath.startsWith(prefix)) return true;
    return false;
  };
  const children = (directory: string): DavResource[] => {
    const out: DavResource[] = [];
    for (const dir of directories) {
      if (dir === directory || parentOf(dir) !== directory) continue;
      out.push({
        href: dir,
        path: dir,
        name: dir.slice(dir.lastIndexOf("/") + 1),
        isCollection: true,
      });
    }
    for (const filePath of files.keys()) {
      if (parentOf(filePath) !== directory) continue;
      out.push({
        href: filePath,
        path: filePath,
        name: filePath.slice(filePath.lastIndexOf("/") + 1),
        isCollection: false,
      });
    }
    return out.sort((left, right) => left.path.localeCompare(right.path));
  };
  const entryXml = (resource: DavResource): string => {
    const file = files.get(resource.path);
    const props: string[] = [
      resource.isCollection ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>",
    ];
    if (file !== undefined && !flags.omitFileValidators) {
      props.unshift(
        `<D:getetag>"${escapeXml(file.etag)}"</D:getetag>`,
        `<D:getlastmodified>${new Date(file.mtime).toUTCString()}</D:getlastmodified>`,
      );
    }
    if (file !== undefined) {
      props.push(
        `<D:getcontentlength>${new TextEncoder().encode(file.content).byteLength}</D:getcontentlength>`,
      );
    }
    return (
      "<D:response>" +
      `<D:href>${encodeHref(resource.path)}</D:href>` +
      "<D:propstat><D:prop>" +
      props.join("") +
      "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
      "</D:response>"
    );
  };
  const multiStatus = (resources: DavResource[]): Response =>
    new Response(
      '<?xml version="1.0" encoding="utf-8"?>' +
        '<D:multistatus xmlns:D="DAV:">' +
        resources.map(entryXml).join("") +
        "</D:multistatus>",
      { status: 207, headers: { "content-type": "application/xml; charset=utf-8" } },
    );

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const path = decodeURIComponent(url.pathname).replace(/\/+$/, "") || "/";
      requests.push({ method, path });
      if ((request.headers.get("authorization") ?? "") !== expectedAuth) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="webdav"' },
        });
      }
      if (method === "PROPFIND") {
        const file = files.get(path);
        if (file === undefined && !knownDirectory(path)) {
          return new Response("not found", { status: 404 });
        }
        if (file !== undefined) {
          return multiStatus([
            { href: path, path, name: path.slice(path.lastIndexOf("/") + 1), isCollection: false },
          ]);
        }
        const self: DavResource = {
          href: path,
          path,
          name: path === "/" ? "" : path.slice(path.lastIndexOf("/") + 1),
          isCollection: true,
        };
        const depth = request.headers.get("depth") ?? "0";
        return multiStatus(depth === "1" ? [self, ...children(path)] : [self]);
      }
      if (method === "GET") {
        const file = files.get(path);
        if (file === undefined) return new Response("not found", { status: 404 });
        return new Response(file.content, {
          status: 200,
          headers: { etag: `"${file.etag}"`, "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if (method === "OPTIONS") return new Response(null, { status: 200, headers: { DAV: "1, 2" } });
      if (method === "HEAD") return new Response(null, { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });

  return {
    files,
    directories,
    requests,
    baseUrl: `http://127.0.0.1:${server.port}`,
    flags,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 3 — Nextcloud (OCS user + WebDAV files root)
// ---------------------------------------------------------------------------

interface NextcloudFile {
  content: string;
  modified: string;
  etag: string;
}

function startNextcloudServer(): {
  files: Map<string, NextcloudFile>;
  requests: string[];
  baseUrl: string;
  close: () => void;
} {
  const files = new Map<string, NextcloudFile>();
  const requests: string[] = [];
  const username = SECRET.webDavUser;
  const appPassword = SECRET.nextcloudAppPassword;
  const expectedAuth = `Basic ${Buffer.from(`${username}:${appPassword}`, "utf8").toString("base64")}`;

  const hrefFor = (relPath: string, isCollection: boolean): string => {
    const root = `/remote.php/dav/files/${encodeURIComponent(username)}`;
    if (relPath.length === 0) return `${root}/`;
    const encoded = relPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `${root}/${encoded}${isCollection ? "/" : ""}`;
  };
  const multiStatus = (relPath: string, withChildren: boolean): Response => {
    const entries: Array<{ relPath: string; isCollection: boolean; file?: NextcloudFile }> = [
      { relPath, isCollection: true },
    ];
    if (withChildren) {
      const prefix = relPath.length === 0 ? "" : `${relPath}/`;
      const collections = new Set<string>();
      for (const [path, file] of files) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (rest.length === 0) continue;
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          collections.add(rest.slice(0, slash));
          continue;
        }
        entries.push({ relPath: path, isCollection: false, file });
      }
      for (const name of [...collections].sort()) {
        entries.push({ relPath: `${prefix}${name}`, isCollection: true });
      }
    }
    const responses = entries.map((entry) => {
      const props: string[] = [
        entry.isCollection ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/>",
      ];
      if (entry.file) {
        props.push(`<d:getetag>${escapeXml(entry.file.etag)}</d:getetag>`);
        props.push(`<d:getlastmodified>${escapeXml(entry.file.modified)}</d:getlastmodified>`);
        props.push(`<d:getcontentlength>${entry.file.content.length}</d:getcontentlength>`);
      } else {
        props.push(`<d:getetag>"dir-${escapeXml(relPath || "root")}"</d:getetag>`);
      }
      return [
        "  <d:response>",
        `    <d:href>${escapeXml(hrefFor(entry.relPath, entry.isCollection))}</d:href>`,
        "    <d:propstat>",
        "      <d:prop>",
        ...props.map((prop) => `        ${prop}`),
        "      </d:prop>",
        "      <d:status>HTTP/1.1 200 OK</d:status>",
        "    </d:propstat>",
        "  </d:response>",
      ].join("\n");
    });
    const body = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<d:multistatus xmlns:d="DAV:">',
      ...responses,
      "</d:multistatus>",
    ].join("\n");
    return new Response(body, {
      status: 207,
      headers: { "content-type": "application/xml; charset=utf-8" },
    });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      if ((request.headers.get("authorization") ?? "") !== expectedAuth) {
        return new Response("<d:error/>", {
          status: 401,
          headers: { "content-type": "application/xml" },
        });
      }
      if (url.pathname === "/ocs/v2.php/cloud/user") {
        return jsonResponse({
          ocs: {
            meta: { status: "ok", statuscode: 200, message: "OK" },
            data: { id: username, "display-name": "Wave 32 E2E", email: "w32@example.test" },
          },
        });
      }
      const marker = "/remote.php/dav/files/";
      if (url.pathname.startsWith(marker)) {
        const segments = url.pathname
          .slice(marker.length)
          .split("/")
          .map((segment) => {
            try {
              return decodeURIComponent(segment);
            } catch {
              return segment;
            }
          });
        if ((segments[0] ?? "") !== username) {
          return new Response("<d:error/>", { status: 403 });
        }
        const relPath = segments.slice(1).join("/").replace(/\/+$/, "");
        if (request.method === "PROPFIND") {
          return multiStatus(relPath, (request.headers.get("depth") ?? "0") === "1");
        }
        if (request.method === "GET") {
          const file = files.get(relPath);
          if (!file) return new Response("<d:error/>", { status: 404 });
          return new Response(file.content, {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
          });
        }
        return new Response("<d:error/>", { status: 405 });
      }
      return new Response("<d:error/>", { status: 404 });
    },
  });

  return {
    files,
    requests,
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 4 — Dropbox (account + list_folder feed + download)
// ---------------------------------------------------------------------------

interface DropboxFile {
  pathLower: string;
  name: string;
  content: string;
  serverModified: string;
}

function startDropboxServer(): {
  files: Map<string, DropboxFile>;
  tombstones: string[];
  requests: string[];
  baseUrl: string;
  close: () => void;
} {
  const files = new Map<string, DropboxFile>();
  const tombstones: string[] = [];
  const requests: string[] = [];

  // No `rev` / `content_hash`: the plugin hands every listed file to the
  // engine, which is what makes the content-hash skip observable.
  const fileEntry = (file: DropboxFile): Json => ({
    ".tag": "file",
    name: file.name,
    path_lower: file.pathLower,
    path_display: file.pathLower,
    id: `id:${file.pathLower}`,
    size: file.content.length,
    server_modified: file.serverModified,
    is_downloadable: true,
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      if ((request.headers.get("authorization") ?? "") !== `Bearer ${SECRET.dropboxAccessToken}`) {
        return jsonResponse({ error_summary: "invalid_access_token/.." }, 401);
      }
      if (url.pathname === "/2/users/get_current_account") {
        return jsonResponse({
          account_id: "dbid:w32",
          email: "w32@example.test",
          name: { display_name: "Wave 32 Dropbox" },
        });
      }
      if (url.pathname === "/2/files/list_folder" || url.pathname === "/2/files/list_folder/continue") {
        await request.text();
        const entries: Json[] = [];
        for (const file of [...files.values()].sort((left, right) =>
          left.pathLower.localeCompare(right.pathLower),
        )) {
          entries.push(fileEntry(file));
        }
        for (const path of tombstones) {
          entries.push({
            ".tag": "deleted",
            name: path.split("/").pop() ?? path,
            path_lower: path,
            path_display: path,
          });
        }
        return jsonResponse({ entries, cursor: "w32-dropbox-cursor", has_more: false });
      }
      if (url.pathname === "/2/files/download") {
        const raw = request.headers.get("dropbox-api-arg") ?? "{}";
        let path = "";
        try {
          path = String((JSON.parse(raw) as { path?: unknown }).path ?? "");
        } catch {
          path = "";
        }
        const file = files.get(path.toLowerCase());
        if (file === undefined) {
          return jsonResponse({ error_summary: "path/not_found/.." }, 409);
        }
        return new Response(file.content, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      return jsonResponse({ error_summary: "not_found/.." }, 404);
    },
  });

  return {
    files,
    tombstones,
    requests,
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 5 — Google Drive (OAuth service account + files + changes)
// ---------------------------------------------------------------------------

interface DriveFile {
  id: string;
  name: string;
  content: string;
  modifiedTime: string;
}

function startGoogleDriveServer(): {
  files: Map<string, DriveFile>;
  removed: Set<string>;
  requests: string[];
  tokenAssertions: string[];
  baseUrl: string;
  serviceAccountJson: string;
  close: () => void;
} {
  const files = new Map<string, DriveFile>();
  const removed = new Set<string>();
  const requests: string[] = [];
  const tokenAssertions: string[] = [];
  const holder = { base: "" };
  const startPageToken = "w32-start-token";

  const apiFile = (file: DriveFile): Json => ({
    id: file.id,
    name: file.name,
    mimeType: "text/markdown",
    modifiedTime: file.modifiedTime,
    md5Checksum: `md5-${file.id}`,
    size: String(file.content.length),
    trashed: false,
    parents: [],
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/oauth2/token") {
        const form = new URLSearchParams(await request.text());
        const assertion = form.get("assertion") ?? "";
        tokenAssertions.push(assertion);
        if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
          return jsonResponse({ error: "unsupported_grant_type" }, 400);
        }
        const parts = assertion.split(".");
        if (parts.length !== 3) {
          return jsonResponse(
            { error: "invalid_grant", error_description: `bad assertion ${assertion}` },
            401,
          );
        }
        const verifier = createVerify("RSA-SHA256");
        verifier.update(`${parts[0]}.${parts[1]}`);
        verifier.end();
        let valid = false;
        try {
          valid = verifier.verify(
            GDRIVE_SERVICE_ACCOUNT.publicKeyPem,
            Buffer.from(parts[2] as string, "base64url"),
          );
        } catch {
          valid = false;
        }
        if (!valid) {
          // Echo the assertion so a scrubbing bug would surface as a leak.
          return jsonResponse(
            { error: "invalid_grant", error_description: `signature mismatch for ${assertion}` },
            401,
          );
        }
        return jsonResponse({
          access_token: GDRIVE_ACCESS_TOKEN,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if ((request.headers.get("authorization") ?? "") !== `Bearer ${GDRIVE_ACCESS_TOKEN}`) {
        return jsonResponse({ error: { code: 401, message: "Invalid Credentials" } }, 401);
      }
      if (url.pathname === "/drive/v3/about") {
        return jsonResponse({
          user: { emailAddress: GDRIVE_CLIENT_EMAIL, displayName: "Wave 32 Drive" },
        });
      }
      if (url.pathname === "/drive/v3/changes/startPageToken") {
        return jsonResponse({ startPageToken });
      }
      if (url.pathname === "/drive/v3/changes") {
        const changes: Json[] = [];
        for (const file of files.values()) {
          if (removed.has(file.id)) {
            changes.push({ fileId: file.id, removed: true });
            continue;
          }
          changes.push({ fileId: file.id, removed: false, file: apiFile(file) });
        }
        for (const id of removed) {
          if (!changes.some((entry) => entry.fileId === id)) {
            changes.push({ fileId: id, removed: true });
          }
        }
        return jsonResponse({ changes, newStartPageToken: startPageToken });
      }
      const mediaMatch = /^\/drive\/v3\/files\/([^/]+)$/u.exec(url.pathname);
      if (mediaMatch) {
        const file = files.get(decodeURIComponent(mediaMatch[1] as string));
        if (file === undefined) {
          return jsonResponse({ error: { code: 404, message: "File not found" } }, 404);
        }
        if (url.searchParams.get("alt") !== "media") return jsonResponse(apiFile(file));
        return new Response(file.content, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if (url.pathname === "/drive/v3/files") {
        const listed: Json[] = [];
        for (const file of [...files.values()].sort((left, right) =>
          left.id.localeCompare(right.id),
        )) {
          if (removed.has(file.id)) continue;
          listed.push(apiFile(file));
        }
        return jsonResponse({ files: listed });
      }
      return jsonResponse({ error: { code: 404, message: "not found" } }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  holder.base = baseUrl;
  const serviceAccountJson = JSON.stringify({
    type: "service_account",
    project_id: "cortex-w32-e2e",
    client_email: GDRIVE_CLIENT_EMAIL,
    private_key: GDRIVE_SERVICE_ACCOUNT.privateKeyPem,
    token_uri: `${baseUrl}/oauth2/token`,
  });
  return {
    files,
    removed,
    requests,
    tokenAssertions,
    baseUrl,
    serviceAccountJson,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 6 — OneDrive (Graph delta + pre-authenticated downloads)
// ---------------------------------------------------------------------------

interface GraphFile {
  id: string;
  name: string;
  content: string;
  lastModified: string;
}

function startOneDriveServer(): {
  files: Map<string, GraphFile>;
  removed: Set<string>;
  baseUrl: string;
  close: () => void;
} {
  const files = new Map<string, GraphFile>();
  const removed = new Set<string>();
  const holder = { base: "" };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/download/")) {
        const id = decodeURIComponent(url.pathname.slice("/download/".length));
        const file = files.get(id);
        if (file === undefined) return new Response("not found", { status: 404 });
        return new Response(file.content, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if ((request.headers.get("authorization") ?? "") !== `Bearer ${SECRET.oneDriveAccessToken}`) {
        return jsonResponse({ error: { code: "InvalidAuthenticationToken" } }, 401);
      }
      if (url.pathname === "/v1.0/me/drive") {
        return jsonResponse({
          id: "w32-drive",
          driveType: "business",
          owner: { user: { displayName: "Wave 32 OneDrive", email: "w32@example.test" } },
        });
      }
      if (url.pathname.endsWith("/delta")) {
        const value: Json[] = [];
        for (const file of [...files.values()].sort((left, right) =>
          left.id.localeCompare(right.id),
        )) {
          if (removed.has(file.id)) {
            value.push({ id: file.id, deleted: { state: "deleted" } });
            continue;
          }
          value.push({
            id: file.id,
            name: file.name,
            file: { mimeType: "text/markdown" },
            size: file.content.length,
            lastModifiedDateTime: file.lastModified,
            webUrl: `https://w32.example/items/${file.id}`,
            parentReference: { id: "w32-root", path: "/drive/root:" },
            "@microsoft.graph.downloadUrl": `${holder.base}/download/${encodeURIComponent(file.id)}`,
          });
        }
        return jsonResponse({
          value,
          "@odata.deltaLink": `${holder.base}/v1.0/me/drive/root/delta?delta=w32-token`,
        });
      }
      const contentMatch = /^\/v1\.0\/me\/drive\/items\/([^/]+)\/content$/u.exec(url.pathname);
      if (contentMatch) {
        const file = files.get(decodeURIComponent(contentMatch[1] as string));
        if (file === undefined) return new Response("not found", { status: 404 });
        return new Response(file.content, { status: 200 });
      }
      return jsonResponse({ error: { code: "itemNotFound" } }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  holder.base = baseUrl;
  return {
    files,
    removed,
    baseUrl,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 7 — SharePoint (Entra client-credentials + Graph site/drives/delta)
// ---------------------------------------------------------------------------

const SHAREPOINT_TENANT_ID = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const SHAREPOINT_CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const SHAREPOINT_ACCESS_TOKEN = "w32-graph-access-token-value";
const SHAREPOINT_SITE_ID =
  "127.0.0.1,11111111-1111-1111-1111-111111111111,22222222-2222-2222-2222-222222222222";

function startSharePointServer(): {
  files: Map<string, GraphFile>;
  removed: Set<string>;
  requests: string[];
  baseUrl: string;
  close: () => void;
} {
  const files = new Map<string, GraphFile>();
  const removed = new Set<string>();
  const requests: string[] = [];
  const holder = { base: "" };
  const driveId = "w32-drive-documents";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (url.pathname === `/${SHAREPOINT_TENANT_ID}/oauth2/v2.0/token`) {
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") !== "client_credentials") {
          return jsonResponse({ error: "unsupported_grant_type" }, 400);
        }
        if (
          form.get("client_id") !== SHAREPOINT_CLIENT_ID ||
          form.get("client_secret") !== SECRET.sharePointClientSecret
        ) {
          return jsonResponse(
            {
              error: "invalid_client",
              error_description: "AADSTS7000215: Invalid client secret provided.",
            },
            401,
          );
        }
        return jsonResponse({
          token_type: "Bearer",
          expires_in: 3599,
          access_token: SHAREPOINT_ACCESS_TOKEN,
        });
      }
      const download = /^\/sp-download\/([^/]+)\/([^/]+)$/u.exec(url.pathname);
      if (download) {
        const file = files.get(decodeURIComponent(download[2] as string));
        if (file === undefined) return new Response("not found", { status: 404 });
        return new Response(file.content, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if ((request.headers.get("authorization") ?? "") !== `Bearer ${SHAREPOINT_ACCESS_TOKEN}`) {
        return jsonResponse({ error: { code: "InvalidAuthenticationToken" } }, 401);
      }
      if (url.pathname === `/v1.0/sites/${url.hostname}:/sites/Engineering`) {
        return jsonResponse({
          id: SHAREPOINT_SITE_ID,
          displayName: "Engineering",
          name: "Engineering",
          webUrl: `${holder.base}/sites/Engineering`,
        });
      }
      if (url.pathname === `/v1.0/sites/${SHAREPOINT_SITE_ID}/drives`) {
        return jsonResponse({
          value: [
            {
              id: driveId,
              name: "Documents",
              driveType: "documentLibrary",
              webUrl: `${holder.base}/sites/Engineering/Documents`,
            },
          ],
        });
      }
      if (url.pathname === `/v1.0/drives/${driveId}/root/delta`) {
        const value: Json[] = [];
        for (const file of [...files.values()].sort((left, right) =>
          left.id.localeCompare(right.id),
        )) {
          if (removed.has(file.id)) {
            value.push({ id: file.id, deleted: { state: "deleted" } });
            continue;
          }
          value.push({
            id: file.id,
            name: file.name,
            size: file.content.length,
            file: { mimeType: "text/markdown" },
            lastModifiedDateTime: file.lastModified,
            webUrl: `${holder.base}/sites/Engineering/Documents/${file.name}`,
            parentReference: { driveId, path: `/drives/${driveId}/root:` },
            "@microsoft.graph.downloadUrl": `${holder.base}/sp-download/${driveId}/${encodeURIComponent(file.id)}`,
          });
        }
        return jsonResponse({
          value,
          "@odata.deltaLink": `${holder.base}/v1.0/drives/${driveId}/root/delta?token=w32`,
        });
      }
      return jsonResponse({ error: { code: "itemNotFound" } }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  holder.base = baseUrl;
  return {
    files,
    removed,
    requests,
    baseUrl,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 8 — YouTube (channel feed + watch page + timedtext captions)
// ---------------------------------------------------------------------------

interface YouTubeVideo {
  id: string;
  title: string;
  published: string;
  transcript: string;
}

function startYouTubeServer(initial: YouTubeVideo[]): {
  videos: Map<string, YouTubeVideo>;
  requests: string[];
  baseUrl: string;
  channelId: string;
  close: () => void;
} {
  const videos = new Map<string, YouTubeVideo>(initial.map((video) => [video.id, video]));
  const requests: string[] = [];
  const channelId = "UCw32E2eChannel0000001";
  const holder = { base: "" };

  const feedXml = (): string =>
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">',
      "<title>Wave 32 Channel</title>",
      "<author><name>Wave 32 Channel</name></author>",
      ...[...videos.values()].map(
        (video) =>
          "<entry>" +
          `<id>yt:video:${video.id}</id>` +
          `<yt:videoId>${video.id}</yt:videoId>` +
          `<yt:channelId>${channelId}</yt:channelId>` +
          `<title>${escapeXml(video.title)}</title>` +
          `<link rel="alternate" href="${holder.base}/watch?v=${video.id}"/>` +
          "<author><name>Wave 32 Channel</name></author>" +
          `<published>${video.published}</published>` +
          "</entry>",
      ),
      "</feed>",
    ].join("");

  const watchHtml = (video: YouTubeVideo): string => {
    const player = {
      videoDetails: {
        videoId: video.id,
        title: video.title,
        author: "Wave 32 Channel",
        channelId,
        lengthSeconds: "754",
        shortDescription: `Description of ${video.title}.`,
      },
      microformat: {
        playerMicroformatRenderer: { publishDate: video.published, uploadDate: video.published },
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: `${holder.base}/timedtext?v=${video.id}&lang=en`,
              languageCode: "en",
              name: { simpleText: "en captions" },
            },
          ],
        },
      },
    };
    return (
      `<html><head><title>${escapeXml(video.title)} - YouTube</title></head><body>` +
      `<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>` +
      "</body></html>"
    );
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/feeds/videos.xml") {
        if (url.searchParams.get("channel_id") !== channelId) {
          return new Response("not found", { status: 404 });
        }
        return new Response(feedXml(), {
          status: 200,
          headers: { "content-type": "application/xml; charset=utf-8" },
        });
      }
      if (url.pathname === "/watch") {
        const video = videos.get(url.searchParams.get("v") ?? "");
        if (video === undefined) return new Response("missing video", { status: 404 });
        return new Response(watchHtml(video), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.pathname === "/timedtext") {
        const video = videos.get(url.searchParams.get("v") ?? "");
        if (video === undefined) return new Response("missing caption", { status: 404 });
        const body =
          "<transcript>" +
          `<text start="0" dur="2.5">Hello and welcome to ${escapeXml(video.title)}</text>` +
          `<text start="2.5" dur="2">${escapeXml(video.transcript)}</text>` +
          "</transcript>";
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/xml; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  holder.base = baseUrl;
  return {
    videos,
    requests,
    baseUrl,
    channelId,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 9 — OpenAI-compatible LLM (truncation, slowness, a held socket)
// ---------------------------------------------------------------------------

type LlmMode = "valid" | "bisect" | "slow" | "hold";

const VALID_EXTRACTION = JSON.stringify({
  entities: [{ name: "Wave 32 Entity", type: "org", chunks: [0] }],
  relations: [],
  claims: [],
});

/** Deliberately truncated: an unclosed object that cannot be repaired. */
const TRUNCATED_EXTRACTION = '{"entities": [{"name": "Wave 32 Bisection", "type": "org"';

interface LlmCall {
  chunks: number;
  mode: LlmMode;
  answered: boolean;
}

function startLlmServer(): {
  state: {
    mode: LlmMode;
    slowMs: number;
    calls: LlmCall[];
    open: number;
    /** Held requests whose client socket the daemon actually tore down. */
    aborted: number;
    held: Array<() => void>;
  };
  baseUrl: string;
  releaseHeld: () => void;
  close: () => void;
} {
  const state = {
    mode: "valid" as LlmMode,
    slowMs: 500,
    calls: [] as LlmCall[],
    open: 0,
    aborted: 0,
    held: [] as Array<() => void>,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
        return jsonResponse({ error: { message: "not found" } }, 404);
      }
      state.open += 1;
      try {
        const body = (await request.json()) as {
          messages?: Array<{ role?: string; content?: string }>;
        };
        const userPrompt =
          (body.messages ?? []).find((message) => message.role === "user")?.content ?? "";
        const chunks = (userPrompt.match(/<<<CORTEX_CHUNK_/gu) ?? []).length;
        const mode = state.mode;
        const call: LlmCall = { chunks, mode, answered: false };
        state.calls.push(call);
        if (mode === "hold") {
          // Accept the request and never answer. Bun aborts `request.signal`
          // when the client disconnects, so a real wire-level cancellation is
          // observable here; a between-batch-only abort would leave it open.
          await new Promise<void>((resolve) => {
            const finish = () => {
              request.signal.removeEventListener("abort", onAbort);
              resolve();
            };
            const onAbort = () => {
              state.aborted += 1;
              finish();
            };
            request.signal.addEventListener("abort", onAbort, { once: true });
            state.held.push(finish);
          });
        }
        if (mode === "slow") await Bun.sleep(state.slowMs);
        const content =
          mode === "bisect" && chunks > 3 ? TRUNCATED_EXTRACTION : VALID_EXTRACTION;
        call.answered = true;
        return jsonResponse({
          id: `chatcmpl-${state.calls.length}`,
          object: "chat.completion",
          model: "w32-e2e-llm",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        });
      } finally {
        state.open -= 1;
      }
    },
  });

  return {
    state,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    releaseHeld: () => {
      for (const release of state.held.splice(0)) release();
    },
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Mock 10 — HMAC-verifying webhook receiver
// ---------------------------------------------------------------------------

function startWebhookReceiver(): {
  state: {
    deliveries: Array<{ headers: Record<string, string>; body: string; verified: boolean }>;
    rejects: number;
  };
  url: string;
  verify: (body: string, signature: string) => boolean;
  close: () => void;
} {
  const state = {
    deliveries: [] as Array<{ headers: Record<string, string>; body: string; verified: boolean }>,
    rejects: 0,
  };
  const verify = (body: string, signature: string): boolean =>
    verifyWebhookSignature(body, SECRET.webhookSecret, signature);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const body = await request.text();
      const headers = Object.fromEntries(request.headers.entries());
      const signature = headers["x-cortex-signature-256"] ?? "";
      const verified = verify(body, signature);
      state.deliveries.push({ headers, body, verified });
      if (!verified) {
        state.rejects += 1;
        return jsonResponse({ ok: false, reason: "bad signature" }, 401);
      }
      return jsonResponse({ ok: true });
    },
  });

  return {
    state,
    url: `http://127.0.0.1:${server.port}/cortex-hook`,
    verify,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// The daemon
// ---------------------------------------------------------------------------

interface Daemon {
  engine: CortexEngine;
  server: CortexHttpServer;
  signer: ReturnType<typeof generateKeypair>;
  curator: ReturnType<typeof generateKeypair>;
}

let daemon: Daemon;

interface ConnectorFixture {
  pluginId: string;
  label: string;
  config: Json;
  secrets: Record<string, string>;
  /** `sourceUri` the connector records on every chunk of the tracked item. */
  sourceUri: string;
  needle: string;
  nextNeedle: string;
  /** Upstream metadata touch: re-emits the same content, no new hash. */
  touch: () => void;
  /** Upstream edit: new content, new needle. */
  modify: () => void;
  /** Upstream delete. */
  remove: () => void;
  /**
   * `skip` — the plugin re-emits the unchanged document so the ENGINE skips it
   * by content hash. `modify` / `remove` — the connector's delta carries the
   * edit / the retraction. YouTube is append-only (id-tracked), see the header.
   */
  supports: { skip: boolean; modify: boolean; remove: boolean };
  /** Extra assertion after the unchanged re-sync (e.g. zero watch requests). */
  afterSkip?: () => void;
}

const fixtures = new Map<string, ConnectorFixture>();

let crawlMock: ReturnType<typeof startCrawlSite>;
let webDavMock: ReturnType<typeof startWebDavServer>;
let nextcloudMock: ReturnType<typeof startNextcloudServer>;
let dropboxMock: ReturnType<typeof startDropboxServer>;
let gdriveMock: ReturnType<typeof startGoogleDriveServer>;
let oneDriveMock: ReturnType<typeof startOneDriveServer>;
let sharePointMock: ReturnType<typeof startSharePointServer>;
let youtubeMock: ReturnType<typeof startYouTubeServer>;
let llmMock: ReturnType<typeof startLlmServer>;
let webhookReceiver: ReturnType<typeof startWebhookReceiver>;

const WEBDAV_PATH = "/notes/w32-note.md";
const NEXTCLOUD_PATH = "docs/w32-note.md";
const DROPBOX_PATH = "/notes/w32-note.md";

function nextcloudSourceUri(host: string): string {
  return `nextcloud://${host}/${SECRET.webDavUser}/${NEXTCLOUD_PATH}`;
}

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });

  // ---- secrets the suite plants (pillar 5) --------------------------------
  trackSecret("crawl.bearerToken", SECRET.webCrawlToken);
  trackSecret("webdav.password", SECRET.webDavPassword);
  trackSecret("nextcloud.appPassword", SECRET.nextcloudAppPassword);
  trackSecret("dropbox.accessToken", SECRET.dropboxAccessToken);
  trackSecret("gdrive.serviceAccountKey", GDRIVE_SERVICE_ACCOUNT.privateKeyPem);
  trackSecret("gdrive.accessToken", GDRIVE_ACCESS_TOKEN);
  trackSecret("onedrive.accessToken", SECRET.oneDriveAccessToken);
  trackSecret("sharepoint.clientSecret", SECRET.sharePointClientSecret);
  trackSecret("youtube.apiKey", SECRET.youTubeApiKey);
  trackSecret("webhook.hmacSecret", SECRET.webhookSecret);
  trackSecret("daemon.adminKey", ADMIN_KEY);
  trackSecret("daemon.curatorToken", CURATOR_TOKEN);
  // Both Basic credentials travel as one base64 blob on the wire.
  trackSecret(
    "webdav.basicAuthorization",
    Buffer.from(`${SECRET.webDavUser}:${SECRET.webDavPassword}`, "utf8").toString("base64"),
  );
  trackSecret(
    "nextcloud.basicAuthorization",
    Buffer.from(`${SECRET.webDavUser}:${SECRET.nextcloudAppPassword}`, "utf8").toString("base64"),
  );

  // ---- hermetic upstreams --------------------------------------------------
  crawlMock = startCrawlSite({
    title: "Wave 32 Handbook",
    body: `The ${NEEDLE.crawl} collector is deployed at the edge.`,
  });

  // A WebDAV server that publishes no ETag / Last-Modified: the plugin cannot
  // skip upstream, so the ENGINE's content-hash compare is the only skip — the
  // same shape the Paperless-ngx suite proves.
  webDavMock = startWebDavServer();
  webDavMock.flags.omitFileValidators = true;
  webDavMock.files.set(WEBDAV_PATH, {
    content: `# Wave 32 note\n\nThe ${NEEDLE.webdav} ledger is reconciled nightly.`,
    mtime: Date.parse("2024-05-06T09:00:00Z"),
    etag: "dav-v1",
  });

  nextcloudMock = startNextcloudServer();
  nextcloudMock.files.set(NEXTCLOUD_PATH, {
    content: `# Wave 32 note\n\nThe ${NEEDLE.nextcloud} ledger is reconciled nightly.`,
    modified: "Mon, 06 May 2024 09:00:00 GMT",
    etag: '"nc-v1"',
  });

  dropboxMock = startDropboxServer();
  dropboxMock.files.set(DROPBOX_PATH, {
    pathLower: DROPBOX_PATH,
    name: "w32-note.md",
    content: `# Wave 32 note\n\nThe ${NEEDLE.dropbox} ledger is reconciled nightly.`,
    serverModified: "2024-05-06T09:00:00Z",
  });

  gdriveMock = startGoogleDriveServer();
  // The service-account JSON carries the same key with JSON-escaped newlines;
  // scan both encodings so an echoed credential cannot hide in the escape.
  trackSecret("gdrive.serviceAccountJson", gdriveMock.serviceAccountJson);
  trackSecret(
    "gdrive.serviceAccountKeyEscaped",
    GDRIVE_SERVICE_ACCOUNT.privateKeyPem.replace(/\n/gu, "\\n"),
  );
  gdriveMock.files.set("drive-note-1", {
    id: "drive-note-1",
    name: "w32-note.md",
    content: `# Wave 32 note\n\nThe ${NEEDLE.gdrive} ledger is reconciled nightly.`,
    modifiedTime: "2024-05-06T09:00:00Z",
  });

  oneDriveMock = startOneDriveServer();
  oneDriveMock.files.set("od-note-1", {
    id: "od-note-1",
    name: "w32-note.md",
    content: `# Wave 32 note\n\nThe ${NEEDLE.onedrive} ledger is reconciled nightly.`,
    lastModified: "2024-05-06T09:00:00Z",
  });

  sharePointMock = startSharePointServer();
  sharePointMock.files.set("sp-note-1", {
    id: "sp-note-1",
    name: "w32-note.md",
    content: `# Wave 32 note\n\nThe ${NEEDLE.sharepoint} ledger is reconciled nightly.`,
    lastModified: "2024-05-06T09:00:00Z",
  });

  youtubeMock = startYouTubeServer([
    {
      id: "w32vid0001",
      title: "Wave 32 briefing",
      published: "2024-05-06T09:00:00Z",
      transcript: `The ${NEEDLE.youtube} programme is on schedule.`,
    },
  ]);

  llmMock = startLlmServer();
  webhookReceiver = startWebhookReceiver();

  // ---- the real daemon -----------------------------------------------------
  const engine = new CortexEngine({ dbPath: DB_PATH });
  const signer = generateKeypair("human:w32-e2e", "human");
  const curator = generateKeypair("human:w32-e2e-curator", "curator");
  engine.registerPrincipal(signer);
  engine.registerPrincipal(curator);
  const server = createCortexHttpServer(engine, signer, {
    apiKey: ADMIN_KEY,
    curatorToken: CURATOR_TOKEN,
    curatorSigner: curator,
    defaultScopeId: SCOPE,
    dataDir: DATA_DIR,
    port: 0,
    host: "127.0.0.1",
    allowPrivateWebhooks: true,
    builderLlm: {
      baseUrl: llmMock.baseUrl,
      model: "w32-e2e-llm",
      apiKey: "w32-e2e-llm-key",
      endpointLabel: "test:w32-e2e-llm",
    },
  });
  const info = await server.listen(0, "127.0.0.1");
  daemonBaseUrl = info.url;
  daemon = { engine, server, signer, curator };

  // ---- connector fixtures --------------------------------------------------
  fixtures.set("web-crawl", {
    pluginId: "web-crawl",
    label: "Web import",
    config: {
      seedUrls: [crawlMock.pageUrl],
      maxDepth: 0,
      maxPages: 5,
      allowPrivate: true,
    },
    secrets: { bearerToken: SECRET.webCrawlToken },
    sourceUri: crawlMock.pageUrl,
    needle: NEEDLE.crawl,
    nextNeedle: NEEDLE.crawlNext,
    touch: () => {
      // A server-side ETag refresh: the crawler re-reads the page, the engine
      // then skips it because the content hash is unchanged.
      crawlMock.state.etag = '"crawl-v2"';
    },
    modify: () => {
      crawlMock.state.etag = '"crawl-v3"';
      crawlMock.state.body = `The ${NEEDLE.crawlNext} collector replaced it at the edge.`;
    },
    remove: () => {
      crawlMock.state.gone = true;
    },
    supports: { skip: true, modify: true, remove: true },
  });

  const webDavHost = new URL(webDavMock.baseUrl).host;
  fixtures.set("webdav", {
    pluginId: "webdav",
    label: "WebDAV",
    config: { baseUrl: webDavMock.baseUrl, folders: ["/notes"], extensions: ".md" },
    secrets: { username: SECRET.webDavUser, password: SECRET.webDavPassword },
    sourceUri: `webdav://${webDavHost}${WEBDAV_PATH}`,
    needle: NEEDLE.webdav,
    nextNeedle: NEEDLE.webdavNext,
    touch: () => undefined,
    modify: () => {
      webDavMock.files.set(WEBDAV_PATH, {
        content: `# Wave 32 note\n\nThe ${NEEDLE.webdavNext} ledger replaced the old one.`,
        mtime: Date.parse("2024-05-07T09:00:00Z"),
        etag: "dav-v2",
      });
    },
    remove: () => {
      webDavMock.files.delete(WEBDAV_PATH);
    },
    supports: { skip: true, modify: true, remove: true },
  });

  const nextcloudHost = new URL(nextcloudMock.baseUrl).host;
  fixtures.set("nextcloud", {
    pluginId: "nextcloud",
    label: "Nextcloud",
    config: {
      baseUrl: nextcloudMock.baseUrl,
      username: SECRET.webDavUser,
      folders: ["/docs"],
      extensions: "md",
    },
    secrets: { appPassword: SECRET.nextcloudAppPassword },
    sourceUri: nextcloudSourceUri(nextcloudHost),
    needle: NEEDLE.nextcloud,
    nextNeedle: NEEDLE.nextcloudNext,
    touch: () => {
      // An ETag refresh with an unchanged body: the plugin re-downloads, the
      // engine skips the identical content hash.
      const file = nextcloudMock.files.get(NEXTCLOUD_PATH);
      if (file) {
        file.etag = '"nc-v1-refreshed"';
        file.modified = "Mon, 06 May 2024 11:00:00 GMT";
      }
    },
    modify: () => {
      nextcloudMock.files.set(NEXTCLOUD_PATH, {
        content: `# Wave 32 note\n\nThe ${NEEDLE.nextcloudNext} ledger replaced the old one.`,
        modified: "Tue, 07 May 2024 09:00:00 GMT",
        etag: '"nc-v2"',
      });
    },
    remove: () => {
      nextcloudMock.files.delete(NEXTCLOUD_PATH);
    },
    supports: { skip: true, modify: true, remove: true },
  });

  fixtures.set("dropbox", {
    pluginId: "dropbox",
    label: "Dropbox",
    config: { apiBaseUrl: dropboxMock.baseUrl, contentBaseUrl: dropboxMock.baseUrl },
    secrets: { accessToken: SECRET.dropboxAccessToken },
    sourceUri: `dropbox://${DROPBOX_PATH}`,
    needle: NEEDLE.dropbox,
    nextNeedle: NEEDLE.dropboxNext,
    // The mock advertises no `rev` / `content_hash`, so every listed file is
    // handed to the engine and the ENGINE's content hash decides.
    touch: () => undefined,
    modify: () => {
      dropboxMock.files.set(DROPBOX_PATH, {
        pathLower: DROPBOX_PATH,
        name: "w32-note.md",
        content: `# Wave 32 note\n\nThe ${NEEDLE.dropboxNext} ledger replaced the old one.`,
        serverModified: "2024-05-07T09:00:00Z",
      });
    },
    remove: () => {
      dropboxMock.files.delete(DROPBOX_PATH);
      dropboxMock.tombstones.push(DROPBOX_PATH);
    },
    supports: { skip: true, modify: true, remove: true },
  });

  fixtures.set("gdrive", {
    pluginId: "gdrive",
    label: "Google Drive",
    // Both overrides the brief names: the REST base and the token endpoint.
    // (The service-account key's own `token_uri` already points at the mock.)
    config: {
      apiBaseUrl: gdriveMock.baseUrl,
      tokenUrl: `${gdriveMock.baseUrl}/oauth2/token`,
    },
    secrets: { serviceAccountJson: gdriveMock.serviceAccountJson },
    sourceUri: "gdrive://files/drive-note-1",
    needle: NEEDLE.gdrive,
    nextNeedle: NEEDLE.gdriveNext,
    touch: () => undefined,
    modify: () => {
      gdriveMock.files.set("drive-note-1", {
        id: "drive-note-1",
        name: "w32-note.md",
        content: `# Wave 32 note\n\nThe ${NEEDLE.gdriveNext} ledger replaced the old one.`,
        modifiedTime: "2024-05-07T09:00:00Z",
      });
    },
    remove: () => {
      gdriveMock.removed.add("drive-note-1");
    },
    supports: { skip: true, modify: true, remove: true },
  });

  fixtures.set("onedrive", {
    pluginId: "onedrive",
    label: "OneDrive",
    config: { graphBaseUrl: `${oneDriveMock.baseUrl}/v1.0`, authBaseUrl: oneDriveMock.baseUrl },
    secrets: { accessToken: SECRET.oneDriveAccessToken },
    sourceUri: "onedrive://items/od-note-1",
    needle: NEEDLE.onedrive,
    nextNeedle: NEEDLE.onedriveNext,
    touch: () => undefined,
    modify: () => {
      oneDriveMock.files.set("od-note-1", {
        id: "od-note-1",
        name: "w32-note.md",
        content: `# Wave 32 note\n\nThe ${NEEDLE.onedriveNext} ledger replaced the old one.`,
        lastModified: "2024-05-07T09:00:00Z",
      });
    },
    remove: () => {
      oneDriveMock.removed.add("od-note-1");
    },
    supports: { skip: true, modify: true, remove: true },
  });

  fixtures.set("sharepoint", {
    pluginId: "sharepoint",
    label: "SharePoint",
    config: {
      tenantId: SHAREPOINT_TENANT_ID,
      clientId: SHAREPOINT_CLIENT_ID,
      siteUrl: `${sharePointMock.baseUrl}/sites/Engineering`,
      graphBaseUrl: `${sharePointMock.baseUrl}/v1.0`,
      authBaseUrl: sharePointMock.baseUrl,
    },
    secrets: { clientSecret: SECRET.sharePointClientSecret },
    sourceUri: `sharepoint://127.0.0.1/drives/w32-drive-documents/items/sp-note-1`,
    needle: NEEDLE.sharepoint,
    nextNeedle: NEEDLE.sharepointNext,
    touch: () => undefined,
    modify: () => {
      sharePointMock.files.set("sp-note-1", {
        id: "sp-note-1",
        name: "w32-note.md",
        content: `# Wave 32 note\n\nThe ${NEEDLE.sharepointNext} ledger replaced the old one.`,
        lastModified: "2024-05-07T09:00:00Z",
      });
    },
    remove: () => {
      sharePointMock.removed.add("sp-note-1");
    },
    supports: { skip: true, modify: true, remove: true },
  });

  fixtures.set("youtube", {
    pluginId: "youtube",
    label: "YouTube",
    config: {
      urls: [`https://www.youtube.com/channel/${youtubeMock.channelId}`],
      youtubeBaseUrl: youtubeMock.baseUrl,
      maxVideos: 5,
    },
    secrets: { apiKey: SECRET.youTubeApiKey },
    sourceUri: "youtube://videos/w32vid0001",
    needle: NEEDLE.youtube,
    nextNeedle: NEEDLE.youtubeNext,
    touch: () => undefined,
    modify: () => undefined,
    remove: () => undefined,
    afterSkip: () => {
      // The whole point of the id cursor: the tracked video costs zero further
      // watch-page and zero caption requests.
      const watch = youtubeMock.requests.filter((entry) => entry.startsWith("/watch?"));
      expect(watch).toHaveLength(1);
    },
    supports: { skip: false, modify: false, remove: false },
  });
}, 90_000);

afterAll(async () => {
  try {
    daemon?.server.server.closeAllConnections?.();
    await daemon?.server.close().catch(() => undefined);
  } catch {
    /* daemon already closed */
  }
  try {
    daemon?.engine.close();
  } catch {
    /* engine already closed */
  }
  for (const mock of [
    crawlMock,
    webDavMock,
    nextcloudMock,
    dropboxMock,
    gdriveMock,
    oneDriveMock,
    sharePointMock,
    youtubeMock,
    llmMock,
    webhookReceiver,
  ]) {
    try {
      mock?.close();
    } catch {
      /* already stopped */
    }
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Shared daemon helpers
// ---------------------------------------------------------------------------

function fixtureFor(pluginId: string): ConnectorFixture {
  const fixture = fixtures.get(pluginId);
  if (!fixture) throw new Error(`no fixture for connector ${pluginId}`);
  return fixture;
}

async function recallBody(query: string, extra: Json = {}): Promise<Json> {
  const response = await api("POST", "/v1/recall", {
    scope: SCOPE,
    query,
    k: 10,
    maxTokens: 100_000,
    ...extra,
  });
  expect(response.status).toBe(200);
  return response.json;
}

async function recallItems(query: string, extra: Json = {}): Promise<Json[]> {
  return ((await recallBody(query, extra)).items ?? []) as Json[];
}

/** True when any recalled item carries the needle from that exact source. */
function recalledFrom(items: readonly Json[], sourceUri: string, needle: string): boolean {
  return items.some(
    (item) => item.sourceUri === sourceUri && String(item.content ?? "").includes(needle),
  );
}

async function activeEvidence(sourceUri: string): Promise<Json[]> {
  const response = await api(
    "GET",
    `/v1/evidence/by-source?scope=${encodeURIComponent(SCOPE)}&sourceUri=${encodeURIComponent(
      sourceUri,
    )}&limit=200`,
  );
  expect(response.status).toBe(200);
  return (response.json.items ?? []) as Json[];
}

async function syncSource(sourceId: string, label: string): Promise<Json> {
  const response = await api("POST", `/v1/sources/connectors/${sourceId}/sync`);
  expect(response.status, `${label} sync: ${response.text}`).toBe(200);
  return response.json.result as Json;
}

// ---------------------------------------------------------------------------
// Pillar 1 — the eight Wave 32 connectors over the live daemon
// ---------------------------------------------------------------------------

/**
 * The full connector lifecycle against real product surfaces.
 *
 * verify → connect → first delta → unchanged re-sync (engine content-hash
 * skip) → upstream edit (old fact gone, new fact recallable) → upstream delete
 * (retraction with zero stale recall hits).
 */
async function runConnectorLifecycle(fixture: ConnectorFixture): Promise<void> {
  const { pluginId, label } = fixture;

  // ---- 1. verify the credential against the loopback upstream ------------
  const verified = await api("POST", `/v1/connectors/${pluginId}/verify`, {
    config: fixture.config,
    secrets: fixture.secrets,
  });
  expect(verified.status, `${label} verify: ${verified.text}`).toBe(200);
  expect(verified.json.ok).toBe(true);
  expect(String(verified.json.message ?? "").length).toBeGreaterThan(10);

  // ---- 2. connect (secrets encrypted at rest, never echoed) --------------
  const created = await api("POST", "/v1/sources/connectors", {
    pluginId,
    scope: SCOPE,
    name: `${label} E2E`,
    config: fixture.config,
    secrets: fixture.secrets,
  });
  expect(created.status, `${label} create: ${created.text}`).toBe(201);
  const source = created.json.source as Json;
  const sourceId = String(source.id);
  expect(source.pluginId).toBe(pluginId);
  expect(source.scopeId).toBe(SCOPE);
  expect(source.hasSecrets).toBe(true);
  expect(source).not.toHaveProperty("secrets");
  expect(created.text).not.toContain("secrets_ciphertext");

  // ---- 3. first delta --------------------------------------------------
  const first = await syncSource(sourceId, `${label} initial`);
  expect(Number(first.itemsUpserted), `${label} first delta`).toBeGreaterThan(0);
  expect(Number(first.itemsSkipped), `${label} first delta skips`).toBe(0);
  expect(Number(first.itemsDeleted), `${label} first delta deletes`).toBe(0);
  expect(Number(first.itemsBlocked), `${label} first delta blocked`).toBe(0);
  expect(Number(first.evidenceCount), `${label} first delta evidence`).toBeGreaterThan(0);

  const chunks = await activeEvidence(fixture.sourceUri);
  expect(chunks.length, `${label} evidence rows at ${fixture.sourceUri}`).toBeGreaterThan(0);
  expect(String(chunks[0]?.sourceUri)).toBe(fixture.sourceUri);

  const initialRecall = await recallItems(fixture.needle);
  expect(recalledFrom(initialRecall, fixture.sourceUri, fixture.needle)).toBe(true);

  // ---- 4. unchanged re-sync: the ENGINE skips by content hash ----------
  fixture.touch();
  const second = await syncSource(sourceId, `${label} unchanged`);
  expect(Number(second.itemsUpserted), `${label} unchanged upserts`).toBe(0);
  expect(Number(second.itemsDeleted), `${label} unchanged deletes`).toBe(0);
  expect(Number(second.evidenceCount), `${label} unchanged evidence`).toBe(0);
  if (fixture.supports.skip) {
    expect(Number(second.itemsSkipped), `${label} content-hash skips`).toBeGreaterThan(0);
  } else {
    // YouTube: the plugin skips the tracked video by id before any fetch.
    expect(Number(second.itemsSkipped), `${label} in-plugin skips`).toBe(0);
    fixture.afterSkip?.();
  }
  // The first delta is still intact and recallable after the no-op pass.
  expect(recalledFrom(await recallItems(fixture.needle), fixture.sourceUri, fixture.needle)).toBe(
    true,
  );

  if (fixture.supports.modify) {
    // ---- 5. upstream edit replaces the content -------------------------
    fixture.modify();
    const modified = await syncSource(sourceId, `${label} modified`);
    expect(Number(modified.itemsUpserted), `${label} modified upserts`).toBeGreaterThan(0);
    expect(Number(modified.itemsDeleted), `${label} modified deletes`).toBe(0);

    const modifiedRecall = await recallItems(fixture.nextNeedle);
    expect(
      recalledFrom(modifiedRecall, fixture.sourceUri, fixture.nextNeedle),
      `${label} new fact recallable`,
    ).toBe(true);
    const staleRecall = await recallItems(fixture.needle);
    expect(
      recalledFrom(staleRecall, fixture.sourceUri, fixture.needle),
      `${label} replaced fact must be gone`,
    ).toBe(false);
  }

  if (fixture.supports.remove) {
    // ---- 6. upstream delete retracts with zero stale hits --------------
    fixture.remove();
    const deleted = await syncSource(sourceId, `${label} deleted`);
    expect(Number(deleted.itemsDeleted), `${label} retractions`).toBeGreaterThanOrEqual(1);
    expect(await activeEvidence(fixture.sourceUri)).toHaveLength(0);

    const staleNeedle = await recallItems(fixture.needle);
    expect(recalledFrom(staleNeedle, fixture.sourceUri, fixture.needle)).toBe(false);
    expect(
      staleNeedle.some((item) => String(item.content ?? "").includes(fixture.needle)),
      `${label} retracted text must not surface`,
    ).toBe(false);
    if (fixture.supports.modify) {
      const staleNext = await recallItems(fixture.nextNeedle);
      expect(recalledFrom(staleNext, fixture.sourceUri, fixture.nextNeedle)).toBe(false);
    }
  }
}

describe("wave32 connectors over the live daemon (pillar 1)", () => {
  test("web-crawl: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("web-crawl"));
    // Verify is one cheap HEAD probe; a re-crawl uses a conditional GET.
    expect(crawlMock.state.requests.some((entry) => entry.method === "HEAD")).toBe(true);
    expect(crawlMock.state.requests.some((entry) => entry.ifNoneMatch !== null)).toBe(true);
  }, 90_000);

  test("webdav: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("webdav"));
    expect(webDavMock.requests.some((entry) => entry.method === "PROPFIND")).toBe(true);
    expect(webDavMock.requests.some((entry) => entry.method === "GET")).toBe(true);
  }, 90_000);

  test("nextcloud: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("nextcloud"));
    expect(
      nextcloudMock.requests.some((entry) => entry.startsWith("GET /ocs/v2.php/cloud/user")),
    ).toBe(true);
  }, 90_000);

  test("dropbox: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("dropbox"));
    expect(dropboxMock.requests).toContain("POST /2/users/get_current_account");
  }, 90_000);

  test("gdrive: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("gdrive"));
    // The mock verified a real RS256 service-account assertion.
    expect(gdriveMock.tokenAssertions.length).toBeGreaterThan(0);
  }, 90_000);

  test("onedrive: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("onedrive"));
  }, 90_000);

  test("sharepoint: verify, delta, content-hash skip, replace, retract", async () => {
    await runConnectorLifecycle(fixtureFor("sharepoint"));
    expect(sharePointMock.requests.some((entry) => entry.includes("/oauth2/v2.0/token"))).toBe(true);
  }, 90_000);

  test("youtube: verify, delta, in-plugin skip, additive growth, purge retraction", async () => {
    const fixture = fixtureFor("youtube");
    await runConnectorLifecycle(fixture);

    // Append-only by design: a new upload is transcribed, the tracked one is
    // not re-read, and a video that leaves the feed is retracted through the
    // source-level purge (the only retraction path YouTube offers).
    youtubeMock.videos.set("w32vid0002", {
      id: "w32vid0002",
      title: "Wave 32 follow-up",
      published: "2024-05-08T09:00:00Z",
      transcript: `The ${NEEDLE.youtubeNext} review is scheduled.`,
    });
    const sources = await api(
      "GET",
      `/v1/sources/connectors?pluginId=youtube&scope=${encodeURIComponent(SCOPE)}`,
    );
    expect(sources.status).toBe(200);
    const sourceId = String((sources.json.sources as Json[])[0]?.id);
    const growth = await syncSource(sourceId, "youtube additive");
    expect(Number(growth.itemsUpserted)).toBe(1);
    expect(Number(growth.itemsSkipped)).toBe(0);
    expect(
      recalledFrom(
        await recallItems(NEEDLE.youtubeNext),
        "youtube://videos/w32vid0002",
        NEEDLE.youtubeNext,
      ),
    ).toBe(true);

    youtubeMock.videos.delete("w32vid0001");
    const purged = await api("DELETE", `/v1/sources/connectors/${sourceId}?purgeDocuments=true`);
    expect(purged.status).toBe(200);
    expect(purged.json.deleted).toBe(true);
    expect(await activeEvidence(fixture.sourceUri)).toHaveLength(0);
    const stale = await recallItems(fixture.needle);
    expect(recalledFrom(stale, fixture.sourceUri, fixture.needle)).toBe(false);
  }, 90_000);
});

describe("wave32 connector catalogue (pillar 1)", () => {
  test("GET /v1/connectors and cortex_sources catalog surface every plugin", async () => {
    const discovered = await api("GET", "/v1/connectors");
    expect(discovered.status).toBe(200);
    expect(discovered.json.success).toBe(true);
    const plugins = (discovered.json.plugins ?? []) as Json[];
    const ids = plugins.map((plugin) => String(plugin.id)).sort();
    // All thirteen built-ins: the nine Wave 32 zero-dependency connectors plus
    // the four Wave 33/33G connectors. REST and `/mcp` must agree exactly.
    const expectedIds = [
      "dropbox",
      "gdrive",
      "linear",
      "nextcloud",
      "notion",
      "onedrive",
      "paperless-ngx",
      "s3",
      "sharepoint",
      "slack",
      "web-crawl",
      "webdav",
      "youtube",
    ].sort();
    expect(ids).toEqual(expectedIds);
    expect(ids).toHaveLength(13);
    for (const plugin of plugins) {
      expect(typeof plugin.label).toBe("string");
      expect(String(plugin.description ?? "").length).toBeGreaterThan(20);
      const schema = plugin.configSchema as Json[];
      expect(Array.isArray(schema)).toBe(true);
      for (const field of schema) {
        expect(typeof field.key).toBe("string");
        expect(typeof field.label).toBe("string");
        expect(["text", "url", "secret", "number", "boolean", "csv"]).toContain(field.type);
      }
    }

    const catalog = await mcpCall("cortex_sources", { action: "catalog" });
    expect(catalog.isError).toBe(false);
    const catalogIds = ((catalog.body["connectorPlugins"] ?? []) as Json[])
      .map((plugin) => String(plugin.id))
      .sort();
    expect(catalogIds).toEqual(ids);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Pillar 2 — unified Tier D enrichment, bisection and abort
// ---------------------------------------------------------------------------

function newScope(id: string, name: string): string {
  return daemon.engine.createScope({ id, name, kind: "team" }, daemon.signer).id;
}

function proseChunk(index: number): string {
  return (
    `The wave thirty two enrichment pipeline packs short chunks from the same scope into one ` +
    `extraction call while keeping quote provenance exact for chunk number ${index}. ` +
    `Bisection splits an oversized batch instead of silently shortening it.`
  );
}

async function recordProseChunks(scopeId: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await daemon.engine.recordEvidence(
      {
        scopeId,
        content: proseChunk(index),
        sourceUri: `doc://w32/e2e/enrich/${index}`,
      },
      daemon.signer,
    );
  }
}

async function waitForEnrichJob(jobId: string, timeoutMs = 90_000): Promise<Json> {
  await waitFor(
    async () => {
      const status = await api("GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
      const state = String(status.json.status ?? "");
      return state === "completed" || state === "failed" || state === "cancelled";
    },
    `enrichment job ${jobId}`,
    timeoutMs,
  );
  const status = await api("GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
  expect(status.status).toBe(200);
  return status.json;
}

describe("wave32 unified Tier D enrichment (pillar 2)", () => {
  const scopeId = "scope:w32-e2e-enrich";

  test("202 immediately, bisects a truncated batch, stamps low-signal stubs, graphComplete", async () => {
    newScope(scopeId, "wave32 enrich");
    await recordProseChunks(scopeId, 6);
    await daemon.engine.recordEvidence(
      { scopeId, content: "stub", sourceUri: "doc://w32/e2e/enrich/stub" },
      daemon.signer,
    );

    llmMock.state.mode = "bisect";
    const callsBefore = llmMock.state.calls.length;

    const startedAt = Date.now();
    const started = await api("POST", "/v1/enrich", { scope: scopeId });
    const elapsed = Date.now() - startedAt;
    expect(started.status, started.text).toBe(202);
    expect(started.json.status).toBe("running");
    expect(started.json.scopeId).toBe(scopeId);
    // `202` is answered before the worker runs: a synchronous evidence scan
    // would blow this bound on any real corpus.
    expect(elapsed).toBeLessThan(500);
    // Tier D is one pipeline: the deprecated `profile` is never echoed back.
    expect(started.json.profile).toBeUndefined();
    const jobId = String(started.json.jobId);

    const finished = await waitForEnrichJob(jobId);
    expect(finished.status).toBe("completed");
    const progress = finished.progress as Json;
    expect(progress.failedChunks, JSON.stringify(progress)).toBe(0);
    expect(progress.processedChunks).toBe(6);
    expect(progress.skippedLowSignal).toBe(1);
    expect(progress.entitiesUpserted).toBeGreaterThan(0);

    // ---- bisection proof: one oversized call, then two healthy halves ----
    const calls = llmMock.state.calls.slice(callsBefore);
    const chunkCounts = calls.map((call) => call.chunks);
    expect(
      chunkCounts.length,
      `LLM calls: ${JSON.stringify(chunkCounts)}`,
    ).toBeGreaterThanOrEqual(3);
    expect(chunkCounts[0]).toBeGreaterThan(3);
    const halves = calls.slice(1);
    expect(halves.length).toBeGreaterThanOrEqual(2);
    for (const call of halves) expect(call.chunks).toBeLessThanOrEqual(3);
    expect(calls.every((call) => call.answered)).toBe(true);

    // ---- honest completion accounting ----
    const counts = finished.counts as Json;
    expect(counts.activeEvidence).toBe(7);
    expect(counts.enrichedEvidence).toBe(6);
    expect(counts.skippedLowSignalEvidence).toBe(1);
    expect(counts.unenrichedEvidence).toBe(0);
    expect(counts.graphComplete, JSON.stringify(counts)).toBe(true);

    // A stub is terminal but never reported as enriched evidence.
    const documents = await api(
      "GET",
      `/v1/documents?scope=${encodeURIComponent(scopeId)}&enrichment=skipped_low_signal`,
    );
    expect(documents.status).toBe(200);
    expect(Number(documents.json.total)).toBe(1);
  }, 120_000);

  test('legacy { profile: "fast" } is accepted, runs the same pipeline and re-runs at zero cost', async () => {
    llmMock.state.mode = "valid";
    const callsBefore = llmMock.state.calls.length;

    const startedAt = Date.now();
    const started = await api("POST", "/v1/enrich", { scope: scopeId, profile: "fast" });
    const elapsed = Date.now() - startedAt;
    // The deprecated compat field never becomes a 400, and never brands Tier D.
    expect(started.status, started.text).toBe(202);
    expect(elapsed).toBeLessThan(500);
    expect(started.json.profile).toBeUndefined();
    expect(started.json.status).toBe("running");

    const finished = await waitForEnrichJob(String(started.json.jobId));
    expect(finished.status).toBe("completed");
    const progress = finished.progress as Json;
    expect(progress.failedChunks).toBe(0);
    // Everything was terminal: the sweep is idempotent at zero LLM cost.
    expect(progress.processedChunks).toBe(0);
    expect(llmMock.state.calls.length).toBe(callsBefore);
    expect((finished.counts as Json).graphComplete).toBe(true);
  }, 120_000);

  test("a bare POST /v1/enrich {} targets the default scope and still answers 202 at once", async () => {
    // Doc 18 §2.2 names both shapes: the legacy `profile: "fast"` payload above
    // and a bare `{}` that falls back to the daemon's default scope.
    llmMock.state.mode = "valid";
    await daemon.engine.recordEvidence(
      {
        scopeId: SCOPE,
        content: proseChunk(9_999),
        sourceUri: "doc://w32/e2e/enrich/default-scope",
      },
      daemon.signer,
    );

    const startedAt = Date.now();
    const started = await api("POST", "/v1/enrich", {});
    const elapsed = Date.now() - startedAt;
    expect(started.status, started.text).toBe(202);
    expect(elapsed).toBeLessThan(500);
    expect(started.json.status).toBe("running");
    expect(started.json.scopeId).toBe(SCOPE);
    expect(started.json.profile).toBeUndefined();

    const finished = await waitForEnrichJob(String(started.json.jobId));
    expect(finished.status).toBe("completed");
    expect((finished.progress as Json).failedChunks).toBe(0);
    const counts = finished.counts as Json;
    expect(counts.activeEvidence).toBeGreaterThanOrEqual(1);
    expect(counts.unenrichedEvidence).toBe(0);
    expect(counts.graphComplete, JSON.stringify(counts)).toBe(true);
  }, 120_000);

  test("POST /v1/enrich/abort cancels an in-flight run and the daemon stays reusable", async () => {
    const abortScope = "scope:w32-e2e-enrich-abort";
    newScope(abortScope, "wave32 enrich abort");
    await recordProseChunks(abortScope, 3);

    llmMock.state.mode = "hold";
    const started = await api("POST", "/v1/enrich", { scope: abortScope });
    expect(started.status).toBe(202);
    const jobId = String(started.json.jobId);

    // The mock accepted the request and never answers: the run is in flight.
    await waitFor(() => llmMock.state.open > 0, "a held LLM socket");

    const abortStartedAt = Date.now();
    const aborted = await api("POST", "/v1/enrich/abort", { scope: abortScope });
    const abortElapsed = Date.now() - abortStartedAt;
    expect(aborted.status).toBe(200);
    expect(aborted.json.status).toBe("aborted");
    expect(aborted.json.aborted).toBe(true);
    expect((aborted.json.job as Json).status).toBe("cancelled");
    expect((aborted.json.job as Json).lastStatus).toBe("aborted");
    // The abort route never waits on the socket.
    expect(abortElapsed).toBeLessThan(250);
    // The proof is wire-level: the mock's held request saw its client socket
    // torn down, not merely a flag flipped between batches.
    await waitFor(() => llmMock.state.aborted >= 1, "the held LLM socket to be torn down", 1_000);
    expect(llmMock.state.aborted).toBe(1);

    const cancelled = await api("GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
    expect(cancelled.json.status).toBe("cancelled");

    // Idempotent: a second abort has nothing left to cancel.
    const again = await api("POST", "/v1/enrich/abort", { jobId });
    expect(again.status).toBe(200);
    expect(again.json.aborted).toBe(false);

    // The daemon is immediately reusable: release the held socket and enrich
    // the same scope again from a clean job.
    llmMock.state.mode = "valid";
    const followUp = await api("POST", "/v1/enrich", { scope: abortScope });
    expect(followUp.status).toBe(202);
    expect(followUp.json.alreadyRunning).toBeUndefined();
    expect(followUp.json.jobId).not.toBe(jobId);
    llmMock.releaseHeld();

    const finished = await waitForEnrichJob(String(followUp.json.jobId));
    expect(finished.status).toBe("completed");
    expect((finished.progress as Json).failedChunks).toBe(0);

    await waitFor(
      async () => {
        const status = await api(
          "GET",
          `/v1/enrich/status?scope=${encodeURIComponent(abortScope)}`,
        );
        return (status.json.counts as Json)?.graphComplete === true;
      },
      "the abort scope to become terminal",
    );

    const health = await api("GET", "/health");
    expect(health.status).toBe(200);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Pillar 3 — governance surfaces over REST
// ---------------------------------------------------------------------------

/** Cross-pillar state so the `/mcp` parity test reads the REST truth. */
const governance: {
  tombstoneId: string;
  certificate: Json;
  certScope: string;
  conflictScope: string;
  conflictWinnerId: string;
  conflictLoserId: string;
  mcpConflictScope: string;
  mcpConflictWinnerId: string;
  timelineScope: string;
  timelineEntity: string;
  timelineEvents: Json[];
  pruneScope: string;
} = {
  tombstoneId: "",
  certificate: {},
  certScope: "scope:w32-e2e-cert",
  conflictScope: "scope:w32-e2e-conflict",
  conflictWinnerId: "",
  conflictLoserId: "",
  mcpConflictScope: "scope:w32-e2e-conflict-mcp",
  mcpConflictWinnerId: "",
  timelineScope: "scope:w32-e2e-timeline",
  timelineEntity: "Acme Corporation",
  timelineEvents: [],
  pruneScope: "scope:w32-e2e-prune",
};

async function seedContradiction(
  scopeId: string,
  prefix: string,
): Promise<{ claimKey: string; sideIds: string[] }> {
  const bob = generateKeypair(
    `agent:${prefix}-bob`,
    "agent",
    `machine-${prefix}-bob`,
    daemon.signer.principalId,
  );
  const dan = generateKeypair(
    `agent:${prefix}-dan`,
    "agent",
    `machine-${prefix}-dan`,
    daemon.signer.principalId,
  );
  daemon.engine.registerPrincipal(bob);
  daemon.engine.registerPrincipal(dan);

  const january = await daemon.engine.recordEvidence(
    {
      scopeId,
      content: "Acme's headcount reached 42 employees in January 2026.",
      sourceUri: `https://hr.example.test/${prefix}/january`,
    },
    bob,
  );
  const sideA = await daemon.engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      derivedFrom: [january.id],
      quotes: ["42 employees"],
    },
    bob,
  );
  const february = await daemon.engine.recordEvidence(
    {
      scopeId,
      content: "Acme's headcount reached 57 employees by February 2026.",
      sourceUri: `https://hr.example.test/${prefix}/february`,
    },
    dan,
  );
  const sideB = await daemon.engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      derivedFrom: [february.id],
      quotes: ["57 employees"],
    },
    dan,
  );
  return { claimKey: "acme#headcount", sideIds: [sideA.id, sideB.id] };
}

describe("wave32 governance over REST (pillar 3)", () => {
  test("signed deletion certificate issues, verifies offline and fails on a one-character tamper", async () => {
    const scopeId = governance.certScope;
    newScope(scopeId, "wave32 deletion cert");
    const plaintext =
      "SECRET-PLAINTEXT-W32: Renate Huetter, Hauptstrasse 9, invoice 4711, erasure request.";
    const evidence = await daemon.engine.recordEvidence(
      { scopeId, content: plaintext, sourceClass: "email" },
      daemon.signer,
    );

    const forgotten = await api("POST", "/v1/forget", {
      scope: scopeId,
      evidenceId: evidence.id,
      reason: "GDPR Art. 17 erasure request",
    });
    expect(forgotten.status, forgotten.text).toBe(200);
    const tombstoneId = String(
      forgotten.json.tombstoneId ??
        forgotten.json.tombstone_id ??
        (forgotten.json.tombstoneIds as string[])?.[0],
    );
    expect(tombstoneId.length).toBeGreaterThan(0);
    governance.tombstoneId = tombstoneId;

    const issued = await api(
      "GET",
      `/v1/audit/deletion-certificate/${encodeURIComponent(tombstoneId)}`,
    );
    expect(issued.status, issued.text).toBe(200);
    const certificate = issued.json.certificate as Json;
    governance.certificate = certificate;
    expect(String(certificate.certificateId)).toMatch(/^dcert_[0-9a-f]{16}$/u);
    expect(certificate.tombstoneId).toBe(tombstoneId);
    expect(certificate.scopeId).toBe(scopeId);
    expect(certificate.cryptoShredded).toBe(true);
    expect(certificate.auditChainVerified).toBe(true);
    expect(String(issued.json.markdown)).toContain(String(certificate.certificateId));
    // Content-free by construction.
    expect(JSON.stringify(issued.json)).not.toContain("Hauptstrasse");
    expect(JSON.stringify(issued.json)).not.toContain("Renate");
    expect(String(issued.json.markdown)).not.toContain("Hauptstrasse");

    const verified = await api("POST", "/v1/audit/deletion-certificate/verify", {
      certificate,
      expectedPublicKeyPem: certificate.issuerPublicKeyPem,
    });
    expect(verified.status, verified.text).toBe(200);
    expect(verified.json.valid, JSON.stringify(verified.json)).toBe(true);
    expect(verified.json.issues).toEqual([]);

    // A single flipped hex character inside the signature invalidates it.
    const signature = String(certificate.signature);
    const flipAt = Math.floor(signature.length / 2);
    const originalChar = signature[flipAt] as string;
    const flippedChar = originalChar === "a" ? "b" : "a";
    const tampered = {
      ...certificate,
      signature: signature.slice(0, flipAt) + flippedChar + signature.slice(flipAt + 1),
    };
    expect(tampered.signature).not.toBe(signature);
    expect(tampered.signature.length).toBe(signature.length);

    const rejected = await api("POST", "/v1/audit/deletion-certificate/verify", {
      certificate: tampered,
    });
    expect(rejected.status).toBe(200);
    expect(rejected.json.valid).toBe(false);
    expect((rejected.json.issues as string[]).length).toBeGreaterThan(0);

    const wrongKey = await api("POST", "/v1/audit/deletion-certificate/verify", {
      certificate,
      expectedPublicKeyPem: generateKeypair("human:w32-someone-else", "human").publicKeyPem,
    });
    expect(wrongKey.json.valid).toBe(false);

    const unknown = await api("GET", "/v1/audit/deletion-certificate/tmb_w32_missing");
    expect(unknown.status).toBe(404);
  }, 60_000);

  test("conflicts list and resolve with a standing change and a signed audit proof", async () => {
    const scopeId = governance.conflictScope;
    newScope(scopeId, "wave32 conflicts");
    const seeded = await seedContradiction(scopeId, "w32-rest");
    const [sideA, sideB] = seeded.sideIds as [string, string];

    const listed = await api("GET", `/v1/conflicts?scope=${encodeURIComponent(scopeId)}`);
    expect(listed.status, listed.text).toBe(200);
    const conflicts = listed.json.conflicts as Json[];
    expect(conflicts).toHaveLength(1);
    const group = conflicts[0] as Json;
    expect(group.claimKey).toBe(seeded.claimKey);
    const candidates = group.candidates as Json[];
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect(candidate.standing).toBe("contested");
      expect(String(candidate.assertedBy)).toMatch(/^agent:/u);
      expect(Array.isArray(candidate.quotes)).toBe(true);
    }

    // A wrong curator token is rejected before any write.
    const denied = await api(
      "POST",
      "/v1/conflicts/resolve",
      {
        scopeId,
        claimKey: seeded.claimKey,
        action: "accept_winner",
        winnerBeliefId: sideB,
        reason: "February HR report supersedes January.",
      },
      { "x-curator-token": "w32-wrong-curator-token" },
    );
    expect(denied.status).toBe(403);

    const resolved = await api(
      "POST",
      "/v1/conflicts/resolve",
      {
        scopeId,
        claimKey: seeded.claimKey,
        action: "accept_winner",
        winnerBeliefId: sideB,
        reason: "February HR report supersedes January.",
      },
      { "x-curator-token": CURATOR_TOKEN },
    );
    expect(resolved.status, resolved.text).toBe(200);
    const result = resolved.json.result as Json;
    expect(result.winnerBeliefId).toBe(sideB);
    expect(result.retractedBeliefIds).toContain(sideA);
    expect(result.approvedBeliefId).toBe(sideB);
    governance.conflictWinnerId = sideB;
    governance.conflictLoserId = sideA;

    // Standing really changed, and the list is clean.
    expect(daemon.engine.getBelief(sideB)?.standing).toBe("accepted");
    expect(daemon.engine.getBelief(sideA)?.standing).toBe("retracted");
    const after = await api("GET", `/v1/conflicts?scope=${encodeURIComponent(scopeId)}`);
    expect(after.json.conflicts).toHaveLength(0);

    // Signed audit proof: the curator's retraction is a signed ledger entry and
    // the whole hash chain still verifies.
    const db = new Database(DB_PATH, { readonly: true });
    try {
      const rows = db
        .prepare(
          "SELECT entry_type, target_id, signature, signed_by FROM audit_log WHERE scope_id = ? AND target_id = ?",
        )
        .all(scopeId, sideA) as Json[];
      // `belief.assert` also targeted this belief; the signed retraction is the
      // curator's own ledger entry.
      const retraction = rows.filter((row) =>
        ["belief.retract", "forget"].includes(String(row.entry_type)),
      );
      expect(retraction.length).toBeGreaterThan(0);
      const row = retraction[0] as Json;
      expect(String(row.signed_by)).toBe(daemon.curator.principalId);
      expect(String(row.signature).length).toBeGreaterThan(60);
    } finally {
      db.close();
    }
    const chain = await api("POST", "/v1/verify");
    expect(chain.status).toBe(200);
    expect(chain.json.ok, JSON.stringify(chain.json)).toBe(true);
  }, 60_000);

  test("GET /v1/graph/entity/:id/timeline returns the bi-temporal strip", async () => {
    const scopeId = governance.timelineScope;
    newScope(scopeId, "wave32 timeline");
    const evidence = await daemon.engine.recordEvidence(
      {
        scopeId,
        content: `${governance.timelineEntity} employed 42 people in January 2026.`,
        sourceUri: "https://hr.example.test/w32/acme/january",
      },
      daemon.signer,
    );
    // An agent proposes, a human accepts: the producing principal may never
    // approve its own belief, and the timeline must show the accepted standing.
    const agent = generateKeypair(
      "agent:w32-timeline",
      "agent",
      "w32-timeline-machine",
      daemon.signer.principalId,
    );
    daemon.engine.registerPrincipal(agent);
    const belief = await daemon.engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: `${governance.timelineEntity.toLowerCase()}#headcount`,
        content: `${governance.timelineEntity} has 42 employees.`,
        derivedFrom: [evidence.id],
        quotes: ["42 people"],
        entities: [{ name: governance.timelineEntity, kind: "org" }],
        // The claim was true a day before Cortex recorded it: the timeline
        // must expose both instants, not collapse them into one.
        validAt: evidence.recordedAt - 86_400_000,
      },
      agent,
    );
    daemon.engine.approveBelief(belief.id, belief.payloadHash, daemon.signer);
    daemon.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: governance.timelineEntity,
      kind: "org",
      evidenceIds: [evidence.id],
      modelId: "w32-e2e-timeline",
    });

    const response = await api(
      "GET",
      `/v1/graph/entity/${encodeURIComponent(governance.timelineEntity)}/timeline?scope=${encodeURIComponent(scopeId)}`,
    );
    expect(response.status, response.text).toBe(200);
    const timeline = response.json.timeline as Json;
    expect(timeline.scopeId).toBe(scopeId);
    expect((timeline.entity as Json).name).toBe(governance.timelineEntity);
    const events = timeline.events as Json[];
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((event) => event.kind === "evidence" && event.id === evidence.id)).toBe(true);

    const beliefEvents = events.filter((event) => event.kind === "belief");
    expect(beliefEvents.length).toBeGreaterThan(0);
    const beliefEvent = beliefEvents.find((event) => event.standing === "accepted");
    expect(beliefEvent, JSON.stringify(beliefEvents)).toBeDefined();
    // Bi-temporal: when the claim became true (`validAt`) and when Cortex
    // recorded it (`recordedAt`) are both present and distinct fields.
    expect(typeof beliefEvent?.validAt).toBe("number");
    expect(typeof beliefEvent?.recordedAt).toBe("number");
    expect(beliefEvent?.validAt).toBeLessThan(beliefEvent?.recordedAt as number);
    expect(beliefEvent?.quotes).toEqual([{ evidenceId: evidence.id, quote: "42 people" }]);
    governance.timelineEvents = events;

    const limited = await api(
      "GET",
      `/v1/graph/entity/${encodeURIComponent(governance.timelineEntity)}/timeline?scope=${encodeURIComponent(scopeId)}&includeRetracted=true&limit=1`,
    );
    expect(limited.status).toBe(200);
    expect((limited.json.timeline.events as Json[]).length).toBe(1);

    const missing = await api(
      "GET",
      `/v1/graph/entity/Nobody%20At%20All/timeline?scope=${encodeURIComponent(scopeId)}`,
    );
    expect(missing.status).toBe(404);
  }, 60_000);

  test("POST /v1/prune dry-runs without mutating, then prunes a stale belief but keeps a pinned one", async () => {
    const scopeId = governance.pruneScope;
    newScope(scopeId, "wave32 prune");

    // An immortal anchor so the stale belief can be expired without its
    // evidence expiring underneath it (that would cascade first).
    const anchor = await daemon.engine.recordEvidence(
      {
        scopeId,
        content: "The wave 32 stale claim records a temporary rotation window.",
        sourceUri: "https://example.test/w32/anchor",
      },
      daemon.signer,
    );
    const staleEvidence = await daemon.engine.recordEvidence(
      {
        scopeId,
        content: "Ephemeral wave 32 status note that should expire quickly.",
        sourceUri: "https://example.test/w32/ephemeral",
        metadata: { ttlMs: 60_000 },
      },
      daemon.signer,
    );
    const staleBelief = await daemon.engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "w32#rotation-window",
        content: "The wave 32 rotation window closes on Friday.",
        derivedFrom: [anchor.id],
        quotes: ["temporary rotation window"],
        metadata: { ttlMs: 60_000 },
      },
      daemon.signer,
    );

    const pinnedEvidence = await daemon.engine.recordEvidence(
      {
        scopeId,
        content: "Pinned wave 32 retention note a human asked Cortex to keep forever.",
        sourceUri: "https://example.test/w32/pinned",
        metadata: { ttlMs: 60_000, pin: true },
      },
      daemon.signer,
    );
    const pinnedBelief = await daemon.engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "w32#retention",
        content: "The wave 32 retention decision is permanent.",
        derivedFrom: [pinnedEvidence.id],
        quotes: ["keep forever"],
        metadata: { ttlMs: 60_000, pin: true },
      },
      daemon.signer,
    );
    const now = Math.max(staleBelief.recordedAt, staleEvidence.recordedAt) + 120_000;

    const dry = await api("POST", "/v1/prune", { scopeId, now, dryRun: true });
    expect(dry.status, dry.text).toBe(200);
    const dryReport = dry.json.report as Json;
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.expiredEvidenceIds).toContain(staleEvidence.id);
    expect(dryReport.expiredEvidenceIds).not.toContain(pinnedEvidence.id);
    expect(dryReport.expiredBeliefIds).toContain(staleBelief.id);
    expect(dryReport.expiredBeliefIds).not.toContain(pinnedBelief.id);
    expect(dryReport.prunedEvidenceCount).toBe(0);
    expect(dryReport.prunedBeliefCount).toBe(0);
    expect(dryReport.pinnedSkipped).toBeGreaterThanOrEqual(2);
    // A dry run computes, it never mutates.
    expect(daemon.engine.getEvidence(staleEvidence.id)?.status).toBe("active");
    expect(daemon.engine.getEvidence(pinnedEvidence.id)?.status).toBe("active");
    expect(daemon.engine.getBelief(staleBelief.id)?.standing).not.toBe("retracted");
    expect(daemon.engine.getBelief(pinnedBelief.id)?.standing).not.toBe("retracted");

    const real = await api("POST", "/v1/prune", { scopeId, now });
    expect(real.status).toBe(200);
    const report = real.json.report as Json;
    expect(report.dryRun).toBe(false);
    expect(report.prunedEvidenceCount).toBe(1);
    expect(report.prunedBeliefCount).toBe(1);
    expect(daemon.engine.getEvidence(pinnedEvidence.id)?.status).toBe("active");
    expect(daemon.engine.getBelief(pinnedBelief.id)?.standing).not.toBe("retracted");
    expect(daemon.engine.getEvidence(staleEvidence.id)?.status).not.toBe("active");
    expect(daemon.engine.getBelief(staleBelief.id)?.standing).toBe("retracted");

    // The sweep is accountable: a second pass finds nothing left.
    const again = await api("POST", "/v1/prune", { scopeId, now, dryRun: true });
    const againReport = again.json.report as Json;
    expect(againReport.expiredEvidenceIds).not.toContain(staleEvidence.id);
    expect(againReport.expiredBeliefIds).not.toContain(staleBelief.id);

    const unknown = await api("POST", "/v1/prune", { scopeId: "scope:w32-e2e-missing" });
    expect(unknown.status).toBe(404);
  }, 60_000);

  test("signed webhooks deliver one HMAC-valid ping and reject a tampered signature", async () => {
    const scopeId = "scope:w32-e2e-hooks";
    newScope(scopeId, "wave32 hooks");

    const created = await api("POST", "/v1/webhooks", {
      scope: scopeId,
      url: webhookReceiver.url,
      name: "wave32 watch feed",
      secret: SECRET.webhookSecret,
      events: ["watch.delta"],
    });
    // The one response allowed to show a secret once (the product masks it too).
    recordBody("webhook create (secret shown once)", created.text, true);
    expect(created.status, created.text).toBe(201);
    const webhook = created.json.webhook as Json;
    expect(webhook.scopeId).toBe(scopeId);
    expect(webhook.hasSecret).toBe(true);
    expect(webhook.enabled).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(webhook, "secret")).toBe(false);
    const webhookId = String(webhook.id);

    const listed = await api("GET", `/v1/webhooks?scope=${encodeURIComponent(scopeId)}`);
    expect(listed.status).toBe(200);
    expect((listed.json.webhooks as Json[]).map((entry) => entry.id)).toEqual([webhookId]);

    const before = webhookReceiver.state.deliveries.length;
    const ping = await api("POST", `/v1/webhooks/${webhookId}/test`);
    expect(ping.status, ping.text).toBe(200);
    expect(ping.json.delivered).toBe(true);
    expect(webhookReceiver.state.deliveries.length).toBe(before + 1);

    const delivery = webhookReceiver.state.deliveries[before] as {
      headers: Record<string, string>;
      body: string;
      verified: boolean;
    };
    expect(delivery.verified).toBe(true);
    expect(delivery.headers["x-cortex-event"]).toBe("watch.delta");
    const signature = delivery.headers["x-cortex-signature-256"] ?? "";
    expect(signature.startsWith("t=")).toBe(true);
    expect(signature).toContain(",v1=");
    expect(webhookReceiver.verify(delivery.body, signature)).toBe(true);
    expect(delivery.body).toContain("cortex webhook test ping");

    // A tampered signature is rejected by the receiver's own verifier…
    const tamperedSignature = signature.replace(
      /v1=([0-9a-f])([0-9a-f]*)/u,
      (_match, first: string, rest: string) => `v1=${first === "0" ? "1" : "0"}${rest}`,
    );
    expect(tamperedSignature).not.toBe(signature);
    expect(webhookReceiver.verify(delivery.body, tamperedSignature)).toBe(false);
    // …and it really answers 401 when the header lies.
    const rejects = webhookReceiver.state.rejects;
    const tamperedDelivery = await fetch(webhookReceiver.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cortex-event": "watch.delta",
        "x-cortex-signature-256": tamperedSignature,
      },
      body: delivery.body,
    });
    expect(tamperedDelivery.status).toBe(401);
    expect(webhookReceiver.state.rejects).toBe(rejects + 1);

    const deleted = await api("DELETE", `/v1/webhooks/${webhookId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.json.deleted).toBe(true);
    const gone = await api("GET", `/v1/webhooks/${webhookId}`);
    expect(gone.status).toBe(404);

    // One endpoint stays registered so the plaintext-column audit below has a
    // real `webhook_endpoints` row (with ciphertext, never the HMAC secret).
    const retained = await api("POST", "/v1/webhooks", {
      scope: scopeId,
      url: webhookReceiver.url,
      name: "wave32 retained feed",
      secret: SECRET.webhookSecret,
      events: ["watch.delta"],
    });
    expect(retained.status, retained.text).toBe(201);
    expect(retained.text).not.toContain(SECRET.webhookSecret);
    expect((retained.json.webhook as Json).hasSecret).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Pillar 4 — the four governance `/mcp` tools
// ---------------------------------------------------------------------------

describe("wave32 governance /mcp tools (pillar 4)", () => {
  test("tools/list advertises the four Wave 32 governance tools", async () => {
    const listed = await rawCall(daemonBaseUrl, "POST", "/mcp", {
      headers: { "x-api-key": ADMIN_KEY, "x-cortex-mcp-surface": "legacy-extended" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    recordBody("mcp:tools/list", listed.text);
    expect(listed.status).toBe(200);
    const names = ((listed.json["result"] as Json)["tools"] as Json[]).map((tool) =>
      String(tool.name),
    );
    for (const tool of [
      "cortex_conflicts",
      "cortex_entity_timeline",
      "cortex_deletion_cert",
      "cortex_prune",
      "cortex_sources",
    ]) {
      expect(names).toContain(tool);
    }
  }, 30_000);

  test("conflicts list + resolve over /mcp agree with REST", async () => {
    const scopeId = governance.mcpConflictScope;
    // A contradiction of its own, so the REST result above stays untouched.
    newScope(scopeId, "wave32 conflicts mcp");
    const seeded = await seedContradiction(scopeId, "w32-mcp");
    const loser = seeded.sideIds[0] as string;
    governance.mcpConflictWinnerId = seeded.sideIds[1] as string;

    const restList = await api("GET", `/v1/conflicts?scope=${encodeURIComponent(scopeId)}`);
    expect(restList.status).toBe(200);
    const restConflicts = restList.json.conflicts as Json[];
    expect(restConflicts).toHaveLength(1);

    const mcpList = await mcpCall("cortex_conflicts", { action: "list", scopeId });
    expect(mcpList.isError).toBe(false);
    const mcpConflicts = (mcpList.body["conflicts"] ?? []) as Json[];
    expect(mcpConflicts).toHaveLength(restConflicts.length);
    expect(mcpConflicts[0]?.claimKey).toBe(restConflicts[0]?.claimKey);
    expect((mcpConflicts[0]?.candidates as Json[]).length).toBe(
      (restConflicts[0]?.candidates as Json[]).length,
    );

    const resolved = await mcpCall("cortex_conflicts", {
      action: "resolve",
      scopeId,
      claimKey: "acme#headcount",
      resolutionAction: "accept_winner",
      winnerBeliefId: governance.mcpConflictWinnerId,
      reason: "The February HR report is the latest signed statement.",
    });
    expect(resolved.isError, JSON.stringify(resolved.body)).toBe(false);
    const result = resolved.body["result"] as Json;
    // Same payload contract as `POST /v1/conflicts/resolve`.
    expect(result.scopeId).toBe(scopeId);
    expect(result.claimKey).toBe("acme#headcount");
    expect(result.action).toBe("accept_winner");
    expect(result.winnerBeliefId).toBe(governance.mcpConflictWinnerId);
    expect(result.approvedBeliefId).toBe(governance.mcpConflictWinnerId);
    expect(result.retractedBeliefIds).toContain(loser);

    // REST sees the MCP act: the conflict is gone and standing moved.
    const restAfter = await api("GET", `/v1/conflicts?scope=${encodeURIComponent(scopeId)}`);
    expect(restAfter.json.conflicts).toHaveLength(0);
    expect(daemon.engine.getBelief(governance.mcpConflictWinnerId)?.standing).toBe("accepted");
    const chain = await api("POST", "/v1/verify");
    expect(chain.json.ok).toBe(true);
  }, 60_000);

  test("cortex_entity_timeline returns the same bi-temporal strip as REST", async () => {
    const timeline = await mcpCall("cortex_entity_timeline", {
      entityIdOrName: governance.timelineEntity,
      scopeId: governance.timelineScope,
      limit: 100,
    });
    expect(timeline.isError).toBe(false);
    const payload = timeline.body["timeline"] as Json;
    expect((payload.entity as Json).name).toBe(governance.timelineEntity);
    const mcpEvents = payload.events as Json[];
    expect(mcpEvents.length).toBeGreaterThan(0);
    expect(JSON.stringify(mcpEvents)).toBe(JSON.stringify(governance.timelineEvents));

    const rest = await api(
      "GET",
      `/v1/graph/entity/${encodeURIComponent(governance.timelineEntity)}/timeline?scope=${encodeURIComponent(governance.timelineScope)}&limit=100`,
    );
    expect(rest.status).toBe(200);
    expect(JSON.stringify(mcpEvents)).toBe(JSON.stringify(rest.json.timeline.events));
  }, 60_000);

  test("cortex_deletion_cert issues and verifies the same receipt as REST", async () => {
    const issued = await mcpCall("cortex_deletion_cert", {
      action: "issue",
      tombstoneId: governance.tombstoneId,
    });
    expect(issued.isError, JSON.stringify(issued.body)).toBe(false);
    const certificate = issued.body["certificate"] as Json;
    expect(certificate.tombstoneId).toBe(governance.tombstoneId);
    expect(certificate.valueHash).toBe(governance.certificate.valueHash);
    expect(certificate.scopeId).toBe(governance.certScope);
    expect(certificate.issuerPrincipalId).toBe(governance.certificate.issuerPrincipalId);
    expect(certificate.cryptoShredded).toBe(true);
    expect(String(issued.body["markdown"])).toContain(String(certificate.certificateId));

    const verified = await mcpCall("cortex_deletion_cert", {
      action: "verify",
      certificate,
    });
    expect(verified.isError).toBe(false);
    expect(verified.body["valid"]).toBe(true);
    expect(verified.body["issues"]).toEqual([]);

    // Cross-parity: the REST-issued certificate verifies over `/mcp`…
    const cross = await mcpCall("cortex_deletion_cert", {
      action: "verify",
      certificate: governance.certificate,
    });
    expect(cross.body["valid"]).toBe(true);
    // …and the MCP-issued one verifies over REST.
    const restVerify = await api("POST", "/v1/audit/deletion-certificate/verify", {
      certificate,
    });
    expect(restVerify.json.valid).toBe(true);
  }, 60_000);

  test("cortex_prune matches the REST dry run and its real sweep prunes with pins intact", async () => {
    const scopeId = "scope:w32-e2e-prune-mcp";
    newScope(scopeId, "wave32 prune mcp");
    const stale = await daemon.engine.recordEvidence(
      {
        scopeId,
        content: "Ephemeral wave 32 mcp note that expires immediately.",
        sourceUri: "https://example.test/w32/mcp-ephemeral",
        metadata: { ttlMs: 1 },
      },
      daemon.signer,
    );
    const pinned = await daemon.engine.recordEvidence(
      {
        scopeId,
        content: "Pinned wave 32 mcp retention note that a human keeps forever.",
        sourceUri: "https://example.test/w32/mcp-pinned",
        metadata: { ttlMs: 1, pin: true },
      },
      daemon.signer,
    );
    await Bun.sleep(25);

    const restDry = await api("POST", "/v1/prune", { scopeId, dryRun: true });
    expect(restDry.status, restDry.text).toBe(200);
    const restIds = (restDry.json.report as Json).expiredEvidenceIds as string[];
    expect(restIds).toContain(stale.id);
    expect(restIds).not.toContain(pinned.id);

    const mcpDry = await mcpCall("cortex_prune", { scopeId, dryRun: true });
    expect(mcpDry.isError).toBe(false);
    const mcpReport = mcpDry.body["report"] as Json;
    expect(mcpReport.dryRun).toBe(true);
    expect(mcpReport.scopeId).toBe(scopeId);
    expect((mcpReport.expiredEvidenceIds as string[]).sort()).toEqual([...restIds].sort());
    expect(daemon.engine.getEvidence(stale.id)?.status).toBe("active");

    const mcpRun = await mcpCall("cortex_prune", { scopeId, dryRun: false });
    expect(mcpRun.isError).toBe(false);
    const runReport = mcpRun.body["report"] as Json;
    expect(runReport.dryRun).toBe(false);
    expect(runReport.prunedEvidenceCount).toBe(1);
    expect(daemon.engine.getEvidence(pinned.id)?.status).toBe("active");

    const restAfter = await api("POST", "/v1/prune", { scopeId, dryRun: true });
    expect((restAfter.json.report as Json).expiredEvidenceIds).not.toContain(stale.id);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Pillar 5 — secret hygiene audit
// ---------------------------------------------------------------------------

describe("wave32 secret hygiene (pillar 5)", () => {
  test("no tracked secret appears in any response body, error body or plaintext column", async () => {
    // The scanner is not vacuous: a planted secret is always found.
    expect(leaksIn(`prefix ${SECRET.webhookSecret} suffix`)).toContain("webhook.hmacSecret");
    expect(leaksIn(`prefix ${GDRIVE_ACCESS_TOKEN} suffix`)).toContain("gdrive.accessToken");
    expect(TRACKED_SECRETS.length).toBeGreaterThanOrEqual(12);

    // ---- every captured HTTP and `/mcp` body, except the one-time create ----
    const allowedSecretBodies = CAPTURED_BODIES.filter((entry) => entry.allowSecret === true);
    expect(allowedSecretBodies).toHaveLength(1);
    expect(CAPTURED_BODIES.length).toBeGreaterThan(100);
    const bodyLeaks: string[] = [];
    for (const entry of CAPTURED_BODIES) {
      if (entry.allowSecret === true) continue;
      for (const label of leaksIn(entry.text)) bodyLeaks.push(`${label} in ${entry.label}`);
    }
    expect(bodyLeaks, bodyLeaks.join("; ")).toEqual([]);

    // ---- every error body the suite observed ----
    expect(ERROR_BODIES.length).toBeGreaterThanOrEqual(2);
    const errorLeaks: string[] = [];
    for (const entry of ERROR_BODIES) {
      for (const label of leaksIn(entry.text)) errorLeaks.push(`${label} in ${entry.label}`);
    }
    expect(errorLeaks, errorLeaks.join("; ")).toEqual([]);

    // ---- every plaintext SQLite column the credentials touch ----
    const db = new Database(DB_PATH, { readonly: true });
    const columnLeaks: string[] = [];
    try {
      // Every table, every text column — not a hand-picked subset. The five
      // surfaces named by Doc 18 §2.2 must be present, and every one of them
      // must carry real rows after the suite ran.
      const tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      for (const required of [
        "connector_sources",
        "webhook_endpoints",
        "evidence",
        "beliefs",
        "audit_log",
      ]) {
        expect(tables).toContain(required);
      }
      const rowCounts: Record<string, number> = {};
      for (const table of tables) {
        const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Json[];
        rowCounts[table] = rows.length;
        for (const row of rows) {
          for (const [column, value] of Object.entries(row)) {
            if (typeof value !== "string" || value.length === 0) continue;
            for (const label of leaksIn(value)) {
              columnLeaks.push(`${label} in ${table}.${column}`);
            }
          }
        }
      }
      expect(columnLeaks, columnLeaks.join("; ")).toEqual([]);
      // The scan covered real rows, so a green result means something.
      expect(rowCounts["connector_sources"]).toBeGreaterThan(0);
      expect(rowCounts["webhook_endpoints"]).toBeGreaterThan(0);
      expect(rowCounts["evidence"]).toBeGreaterThan(0);
      expect(rowCounts["beliefs"]).toBeGreaterThan(0);
      expect(rowCounts["audit_log"]).toBeGreaterThan(0);

      // The AES-256-GCM columns really hold ciphertext, never the plaintext.
      const sourceRows = db
        .prepare("SELECT plugin_id, secrets_ciphertext, config_json FROM connector_sources")
        .all() as Json[];
      for (const row of sourceRows) {
        expect(typeof row.secrets_ciphertext).toBe("string");
        expect(String(row.secrets_ciphertext).length).toBeGreaterThan(20);
        expect(String(row.config_json)).not.toContain(SECRET.dropboxAccessToken);
        expect(String(row.config_json)).not.toContain(SECRET.webDavPassword);
      }
      // No connector source was ever stored with a secret smuggled in config.
      for (const row of sourceRows) {
        const config = JSON.parse(String(row.config_json ?? "{}")) as Json;
        for (const key of [
          "token",
          "password",
          "appPassword",
          "clientSecret",
          "accessToken",
          "refreshToken",
        ]) {
          expect(config[key]).toBeUndefined();
        }
      }
    } finally {
      db.close();
    }
  }, 60_000);
});
