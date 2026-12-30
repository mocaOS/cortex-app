/**
 * S3 / MinIO / Cloudflare R2 connector.
 *
 * One dependency-free plugin that syncs an S3-compatible bucket — AWS S3,
 * MinIO, Cloudflare R2, Backblaze B2, Wasabi, Ceph, Garage, SeaweedFS, … —
 * using plain `fetch` and AWS Signature Version 4 implemented with nothing but
 * `node:crypto`. No AWS SDK, no XML library, no new SQLite table.
 *
 * Sync semantics:
 *
 * - Every request is signed with SigV4: canonical URI + sorted canonical
 *   query string, `x-amz-content-sha256`, `x-amz-date`, a `host` header that
 *   keeps a non-default port, and an optional `x-amz-security-token`.
 * - `verify()` sends a signed `ListObjectsV2` (`max-keys=1`, with the
 *   configured prefix) so the check proves bucket *and* prefix reachability,
 *   and maps `403`/`404` to plain-language diagnostics without echoing a
 *   credential.
 * - `fetchDelta()` walks `ListObjectsV2` page by page (`IsTruncated` +
 *   `NextContinuationToken`), scoping every request to the configured prefix.
 *   The XML is parsed with a small namespace-agnostic reader, so no external
 *   XML parser is involved.
 * - The object ETag is the change signal: `contentHash` is
 *   `sha256("s3-v1|" + bucket + "|" + key + "|" + etag)`, so an unchanged
 *   object is skipped **before** `GetObject` is issued and a rewritten object
 *   is re-downloaded.
 * - Changed objects are `GET`-ed and converted to Markdown by
 *   `parseDocument()`, exactly like every other ingestion path, and emitted as
 *   one `upsert` with `s3://<bucket>/<key>` provenance and `LastModified` as
 *   bi-temporal `validAt`.
 * - After a complete listing, every tracked key that no longer appears in the
 *   bucket is emitted as a `delete`, so vanished objects retract their
 *   evidence instead of lingering in recall.
 */

import { createHash, createHmac } from "node:crypto";

import { CortexError, sha256Hex } from "@mocaos/cortex-core";
import { parseDocument, SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS } from "@mocaos/cortex-parsers";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface S3Config {
  bucket: string;
  /** Signing region (`us-east-1` by default; R2 accepts `auto`). */
  region?: string;
  /** Custom endpoint for MinIO / R2 / on-prem gateways (`https://…`). */
  endpoint?: string;
  /** Object-key prefix the sync is scoped to (`docs/`). */
  prefix?: string;
  /**
   * Force path-style URLs (`https://endpoint/bucket/key`). Default `true`;
   * disable for virtual-hosted AWS S3 (`https://bucket.s3.<region>…/key`).
   */
  pathStyle?: boolean | string;
  /** Lower-case extension allow-list without the dot; CSV strings accepted. */
  extensions?: string[] | string;
  maxFileBytes?: number;
}

/** Credentials travel in the encrypted `secrets` payload, never in `config`. */
export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** Default signing region (AWS and most S3-compatible gateways). */
export const DEFAULT_S3_REGION = "us-east-1";

/** Default per-object ceiling: 25 MiB (mirrors the form default). */
export const DEFAULT_S3_MAX_FILE_BYTES = 26_214_400;

/** Absolute per-object ceiling accepted from configuration (guards memory). */
export const MAX_S3_FILE_BYTES = 1024 * 1024 * 1024;

/** SHA-256 of an empty body: the `x-amz-content-sha256` of a bodyless GET. */
export const S3_EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Objects per `ListObjectsV2` page (the S3 maximum). */
export const S3_MAX_KEYS_PER_PAGE = 1000;

/**
 * Document formats ingested when no `extensions` filter is configured.
 *
 * Derived from `@mocaos/cortex-parsers`' `SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS`
 * so a bucket is never silently missing a format the parser supports (`.xlsx`,
 * `.xml`, …). Rasters are excluded so a bucket full of assets does not flood
 * the graph with binary noise; configuring `extensions` overrides the list.
 */
export const DEFAULT_S3_EXTENSIONS: readonly string[] = [...SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS];

const DEFAULT_TIMEOUT_MS = 30_000;

/** Safety bound for `ListObjectsV2` pagination against a misbehaving upstream. */
const MAX_LIST_PAGES = 10_000;

/** Config keys that must never carry a plaintext credential. */
const S3_SECRET_CONFIG_KEYS = [
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
] as const;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "bucket",
    label: "Bucket name",
    type: "text",
    required: true,
    placeholder: "institutional-knowledge",
    description: "Bucket to sync. The plugin only ever reads from it.",
  },
  {
    key: "region",
    label: "Region",
    type: "text",
    required: false,
    defaultValue: DEFAULT_S3_REGION,
    placeholder: "us-east-1 or auto (R2)",
    description:
      "Signing region. AWS uses the bucket's region; Cloudflare R2 uses auto; MinIO accepts any value.",
  },
  {
    key: "endpoint",
    label: "Custom endpoint URL",
    type: "url",
    required: false,
    placeholder: "https://<account>.r2.cloudflarestorage.com or http://minio:9000",
    description:
      "Endpoint of an S3-compatible server. Leave empty to use AWS S3 (https://s3.<region>.amazonaws.com).",
  },
  {
    key: "prefix",
    label: "Key prefix",
    type: "text",
    required: false,
    placeholder: "docs/",
    description: "Only objects whose key starts with this prefix are ingested.",
  },
  {
    key: "pathStyle",
    label: "Force path-style URLs",
    type: "boolean",
    required: false,
    defaultValue: true,
    description:
      "Recommended for MinIO, R2, and custom endpoints; disable for virtual-hosted AWS S3.",
  },
  {
    key: "extensions",
    label: "File extensions",
    type: "csv",
    required: false,
    placeholder: "md, txt, pdf, docx, html, json, csv",
    description:
      "Comma-separated extensions to ingest. Empty means the supported document formats.",
  },
  {
    key: "maxFileBytes",
    label: "Max file size (bytes)",
    type: "number",
    required: false,
    defaultValue: DEFAULT_S3_MAX_FILE_BYTES,
    description: "Objects above this size are skipped (default 25 MiB).",
  },
  {
    key: "accessKeyId",
    label: "Access Key ID",
    type: "secret",
    required: true,
    description: "Stored encrypted at rest (AES-256-GCM), never echoed back.",
  },
  {
    key: "secretAccessKey",
    label: "Secret Access Key",
    type: "secret",
    required: true,
    description: "Used only to derive the SigV4 signing key.",
  },
  {
    key: "sessionToken",
    label: "Session Token (optional STS)",
    type: "secret",
    required: false,
    description: "Only for temporary STS credentials; sent as x-amz-security-token.",
  },
];

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

// ---------------------------------------------------------------------------
// RFC 3986 encoding (AWS flavour: only A-Z a-z 0-9 - _ . ~ survive)
// ---------------------------------------------------------------------------

const AWS_UNRESERVED = /[A-Za-z0-9\-_.~]/;

/**
 * Percent-encode a **decoded** string the way AWS SigV4 requires: every byte
 * outside `A-Z a-z 0-9 - _ . ~` becomes uppercase `%XX` (UTF-8 bytes first).
 */
export function awsUriEncode(value: string): string {
  let out = "";
  for (const byte of Buffer.from(String(value ?? ""), "utf8")) {
    const character = String.fromCharCode(byte);
    if (AWS_UNRESERVED.test(character)) {
      out += character;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** Encode a decoded object path, keeping the `/` separators. */
export function awsEncodePath(path: string): string {
  const raw = String(path ?? "");
  const prefix = raw.startsWith("/") ? "/" : "";
  return prefix + raw.replace(/^\/+/, "").split("/").map(awsUriEncode).join("/");
}

/** Encode one canonical query parameter value (or name). */
export function awsEncodeQueryParam(value: string): string {
  return awsUriEncode(value);
}

function decodePathOnce(pathname: string): string {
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

/** Canonical URI: decode once, then re-encode so the form is unambiguous. */
function canonicalUriFor(pathname: string): string {
  const decoded = decodePathOnce(pathname.length === 0 ? "/" : pathname);
  return decoded.length === 0 ? "/" : awsEncodePath(decoded);
}

interface CanonicalQuery {
  /** Canonical (sorted, encoded) query string without the leading `?`. */
  canonical: string;
  /** Canonical pairs, used to rebuild the wire URL. */
  pairs: Array<[string, string]>;
}

function canonicalQueryFor(
  query: ReadonlyArray<readonly [string, string]> | undefined,
): CanonicalQuery {
  const pairs: Array<[string, string]> = [];
  for (const [rawName, rawValue] of query ?? []) {
    pairs.push([awsEncodeQueryParam(String(rawName)), awsEncodeQueryParam(String(rawValue))]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return { pairs, canonical: pairs.map(([name, value]) => `${name}=${value}`).join("&") };
}

/** `YYYYMMDDTHHMMSSZ` plus the `YYYYMMDD` scope date, both in UTC. */
export function awsAmzDateParts(date: Date): { amzDate: string; dateStamp: string } {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw invalid("signing date is not a valid Date");
  }
  const iso = date.toISOString();
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  return { dateStamp, amzDate: `${dateStamp}T${iso.slice(11, 19).replace(/:/g, "")}Z` };
}

function sha256HexOf(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** Derive the SigV4 signing key: `AWS4<secret>` → date → region → service. */
export function deriveAwsSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = "s3",
): Buffer {
  const dateKey = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, "aws4_request");
}

// ---------------------------------------------------------------------------
// AWS Signature Version 4
// ---------------------------------------------------------------------------

export interface AwsV4SignOptions {
  method: string;
  /** Absolute request URL. Its path is canonicalized, its own query dropped. */
  url: string;
  /** Decoded query parameters; encoded, sorted and signed by this function. */
  query?: ReadonlyArray<readonly [string, string]>;
  /** Extra headers to sign (already plain values, e.g. `range`). */
  headers?: Record<string, string>;
  /** Hex SHA-256 of the body; defaults to the empty-body hash. */
  payloadHash?: string;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now: Date;
}

export interface AwsV4SignedRequest {
  /** Wire URL carrying the canonical path + canonical query string. */
  url: string;
  /** Every signed header plus the `Authorization` header. */
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  signedHeaders: string;
  credentialScope: string;
  amzDate: string;
  payloadHash: string;
  canonicalUri: string;
  canonicalQuery: string;
}

/**
 * Sign one HTTP request with AWS Signature Version 4.
 *
 * Pure and exported so a test (or an operator diagnostic) can inspect the
 * canonical request, the string-to-sign and the `Authorization` header
 * directly, and so a mock server can recompute the signature independently.
 */
export function signAwsV4Request(options: AwsV4SignOptions): AwsV4SignedRequest {
  const method = String(options.method ?? "GET").toUpperCase();
  const accessKeyId = String(options.accessKeyId ?? "").trim();
  const secretAccessKey = String(options.secretAccessKey ?? "");
  if (accessKeyId.length === 0) throw invalid("accessKeyId is required");
  if (secretAccessKey.length === 0) throw invalid("secretAccessKey is required");
  const region = String(options.region ?? "").trim();
  if (region.length === 0) throw invalid("region is required");
  const service = String(options.service ?? "s3").trim();
  const payloadHash = String(options.payloadHash ?? S3_EMPTY_PAYLOAD_SHA256).toLowerCase();

  let parsed: URL;
  try {
    parsed = new URL(String(options.url ?? ""));
  } catch {
    throw invalid("signing URL is not a valid absolute URL");
  }

  const { amzDate, dateStamp } = awsAmzDateParts(options.now);
  const canonicalUri = canonicalUriFor(parsed.pathname);
  const query = canonicalQueryFor(options.query);

  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(options.headers ?? {})) {
    const name = rawName.trim().toLowerCase();
    if (name.length === 0) continue;
    headers[name] = String(rawValue).trim().replace(/\s+/g, " ");
  }
  // The host header (with its non-default port) is part of the signature.
  headers.host = parsed.host.toLowerCase();
  headers["x-amz-date"] = amzDate;
  headers["x-amz-content-sha256"] = payloadHash;
  const sessionToken = String(options.sessionToken ?? "");
  if (sessionToken.length > 0) headers["x-amz-security-token"] = sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers[name]}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    query.canonical,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256HexOf(canonicalRequest),
  ].join("\n");

  const signingKey = deriveAwsSigningKey(secretAccessKey, dateStamp, region, service);
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: `${parsed.protocol}//${parsed.host}${canonicalUri}${query.canonical.length > 0 ? `?${query.canonical}` : ""}`,
    headers,
    canonicalRequest,
    stringToSign,
    signature,
    signedHeaders,
    credentialScope,
    amzDate,
    payloadHash,
    canonicalUri,
    canonicalQuery: query.canonical,
  };
}

// ---------------------------------------------------------------------------
// Config parsing (UI csv strings and API arrays share one path)
// ---------------------------------------------------------------------------

function toStringList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text.length > 0) out.push(text);
      continue;
    }
    if (typeof entry === "number" && Number.isFinite(entry)) {
      out.push(String(entry));
      continue;
    }
    throw invalid("list entries must be strings");
  }
  return out;
}

/** Validate and normalize a bucket name (no slashes, whitespace or controls). */
export function normalizeS3Bucket(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (text.length === 0) throw invalid("bucket is required");
  if (text.length > 255) throw invalid("bucket must be at most 255 characters");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text)) {
    throw invalid(
      "bucket must contain only letters, digits, dots, hyphens and underscores (no slashes or whitespace)",
    );
  }
  return text;
}

/** Validate and normalize the signing region (`auto` is valid for R2). */
export function normalizeS3Region(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return DEFAULT_S3_REGION;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text)) {
    throw invalid("region must contain only letters, digits, dots, hyphens and underscores");
  }
  return text;
}

/**
 * Normalize an S3 endpoint to `scheme://host[:port][/path]` without a trailing
 * slash, dropping embedded userinfo (credentials belong in `secrets`).
 */
export function normalizeS3Endpoint(raw: unknown): string | undefined {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return undefined;
  if (!/^https?:\/\//i.test(text)) {
    throw invalid("endpoint must start with http:// or https://");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid("endpoint is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("endpoint must start with http:// or https://");
  }
  if (!url.hostname) throw invalid("endpoint must contain a host");
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid("endpoint must not contain a query string or fragment");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/** Normalize the key prefix: leading slashes dropped, empty means "whole bucket". */
export function normalizeS3Prefix(raw: unknown): string | undefined {
  const text = String(raw ?? "").trim().replace(/^\/+/, "");
  if (text.length === 0) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw invalid("prefix must not contain control characters");
  }
  return text;
}

/** Parse `pathStyle` from a boolean or a UI form string; default `true`. */
export function parseS3PathStyle(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (text === "true" || text === "1" || text === "yes" || text === "on") return true;
  if (text === "false" || text === "0" || text === "no" || text === "off") return false;
  throw invalid("pathStyle must be a boolean");
}

/**
 * Parse and normalize the extension allow-list (`".md, MD, .pdf"`).
 *
 * Entries are lower-cased and stripped of leading dots; an empty list falls
 * back to {@link DEFAULT_S3_EXTENSIONS} so an untouched form field never means
 * "ingest every object in the bucket".
 */
export function parseS3Extensions(value: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of toStringList(value)) {
    const extension = entry.replace(/^\.+/, "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9._+-]*$/.test(extension)) {
      throw invalid(`extension "${entry}" is not valid`);
    }
    if (!seen.has(extension)) {
      seen.add(extension);
      out.push(extension);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_S3_EXTENSIONS];
}

function parseBoundedInteger(
  value: unknown,
  key: string,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid(`${key} must be a positive integer`);
  }
  return Math.min(parsed, maximum);
}

/** Full config validation shared by `validateConfig`, `verify` and the sync. */
export function validateS3Config(config: S3Config): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as unknown as Record<string, unknown>;
  for (const key of S3_SECRET_CONFIG_KEYS) {
    const value = record[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
  assertNoConfigSecrets(record);
  normalizeS3Bucket(config.bucket);
  normalizeS3Region(config.region);
  normalizeS3Endpoint(config.endpoint);
  normalizeS3Prefix(config.prefix);
  parseS3PathStyle(config.pathStyle);
  parseS3Extensions(config.extensions);
  parseBoundedInteger(
    config.maxFileBytes,
    "maxFileBytes",
    DEFAULT_S3_MAX_FILE_BYTES,
    MAX_S3_FILE_BYTES,
  );
}

/** Read the three SigV4 credentials out of the decrypted secrets payload. */
export function readS3Credentials(secrets: Record<string, string> | undefined): S3Credentials {
  const source = secrets ?? {};
  const accessKeyId = typeof source.accessKeyId === "string" ? source.accessKeyId.trim() : "";
  const secretAccessKey =
    typeof source.secretAccessKey === "string" ? source.secretAccessKey : "";
  if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
    throw new CortexError(
      "connector_sync_failed",
      "S3 needs an access key id and a secret access key. Store both as secrets on the source.",
    );
  }
  const credentials: S3Credentials = { accessKeyId, secretAccessKey };
  const sessionToken = typeof source.sessionToken === "string" ? source.sessionToken.trim() : "";
  if (sessionToken.length > 0) credentials.sessionToken = sessionToken;
  return credentials;
}

/** Only the non-empty credential values, for `scrubConnectorSecrets`. */
function secretValues(credentials: S3Credentials | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (credentials === undefined) return out;
  if (credentials.accessKeyId.length > 0) out.accessKeyId = credentials.accessKeyId;
  if (credentials.secretAccessKey.length > 0) out.secretAccessKey = credentials.secretAccessKey;
  if (credentials.sessionToken !== undefined && credentials.sessionToken.length > 0) {
    out.sessionToken = credentials.sessionToken;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request target (path-style vs virtual-hosted)
// ---------------------------------------------------------------------------

export interface S3Target {
  /** Absolute `scheme://host[:port]` (any endpoint path kept). */
  origin: string;
  /** Host used for the signed `host` header. */
  host: string;
  /** Encoded path of the bucket (`"/bucket"`, or the endpoint path). */
  bucketPath: string;
}

/**
 * Resolve the request target for a config.
 *
 * Path-style targets a single host + `/bucket` (MinIO, R2, gateways); the
 * virtual-hosted form prefixes the bucket onto the host (AWS S3).
 */
export function buildS3Target(config: S3Config): S3Target {
  const bucket = normalizeS3Bucket(config.bucket);
  const region = normalizeS3Region(config.region);
  const endpoint = normalizeS3Endpoint(config.endpoint);
  const pathStyle = parseS3PathStyle(config.pathStyle);
  const encodedBucket = awsUriEncode(bucket);

  if (endpoint === undefined) {
    if (pathStyle) {
      const host = `s3.${region}.amazonaws.com`;
      return { origin: `https://${host}`, host, bucketPath: `/${encodedBucket}` };
    }
    const host = `${bucket}.s3.${region}.amazonaws.com`.toLowerCase();
    return { origin: `https://${host}`, host, bucketPath: "" };
  }

  const url = new URL(endpoint);
  const basePath = url.pathname.replace(/\/+$/, "");
  if (pathStyle) {
    return {
      origin: `${url.protocol}//${url.host}`,
      host: url.host.toLowerCase(),
      bucketPath: `${basePath}/${encodedBucket}`,
    };
  }
  const host = `${bucket}.${url.host}`.toLowerCase();
  return { origin: `${url.protocol}//${host}`, host, bucketPath: basePath };
}

/** `s3://<bucket>/<key>` provenance URI, identical for upsert and delete. */
export function s3SourceUri(bucket: string, key: string): string {
  const normalizedKey = key.startsWith("/") ? key.slice(1) : key;
  return `s3://${bucket}/${normalizedKey}`;
}

/** Canonical (encoded) path of one object under a target. */
function objectPath(target: S3Target, key: string): string {
  const normalizedKey = key.startsWith("/") ? key.slice(1) : key;
  return `${target.bucketPath}/${awsEncodePath(normalizedKey)}`;
}

/** Canonical (encoded) path of the bucket itself. */
function bucketPath(target: S3Target): string {
  return target.bucketPath.length === 0 ? "/" : target.bucketPath;
}

// ---------------------------------------------------------------------------
// XML (namespace-agnostic, no external parser)
// ---------------------------------------------------------------------------

/** Any XML namespace prefix, optional: `<s3:Key>`, `<Key>`. */
const XML_PREFIX = "(?:[A-Za-z_][A-Za-z0-9_.-]*)?";

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, decimal: string) => safeCodePoint(Number(decimal)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTags(value: string): string {
  return value.replace(/<[^>]*>/g, "");
}

/** Every direct XML element with `local` name, regardless of prefix. */
function elementBlocks(xml: string, local: string): string[] {
  const pattern = new RegExp(
    `<${XML_PREFIX}${local}\\b(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${XML_PREFIX}${local}\\s*>`,
    "gi",
  );
  const out: string[] = [];
  for (const match of xml.matchAll(pattern)) out.push(match[1] ?? "");
  return out;
}

/** Text of the first `local` element (self-closing elements yield `""`). */
function elementText(xml: string, local: string): string | undefined {
  const paired = new RegExp(
    `<${XML_PREFIX}${local}\\b(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${XML_PREFIX}${local}\\s*>`,
    "i",
  ).exec(xml);
  if (paired) return decodeXmlText(stripTags(paired[1] ?? "")).trim();
  const selfClosing = new RegExp(`<${XML_PREFIX}${local}\\b(?:\\s[^>]*)?/\\s*>`, "i").exec(xml);
  return selfClosing ? "" : undefined;
}

/** One `<Contents>` entry of a `ListObjectsV2` response. */
export interface S3ObjectEntry {
  key: string;
  /** ETag without the surrounding quotes. */
  etag?: string;
  size?: number;
  /** `LastModified` as epoch milliseconds. */
  lastModified?: number;
}

export interface S3ListPage {
  objects: S3ObjectEntry[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

function stripEtagQuotes(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const quoted = /^"(.*)"$/s.exec(trimmed);
  const unquoted = quoted ? (quoted[1] ?? "") : trimmed;
  return unquoted.length > 0 ? unquoted : undefined;
}

/**
 * Parse a `ListObjectsV2` body into objects plus pagination state.
 *
 * Namespace prefixes and attribute order are irrelevant; XML entities are
 * decoded (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, numeric). A body
 * without any `<Contents>` entry is an empty page, not an error.
 */
export function parseListObjectsV2(xml: string): S3ListPage {
  const source = typeof xml === "string" ? xml : "";
  const objects: S3ObjectEntry[] = [];
  for (const contents of elementBlocks(source, "Contents")) {
    const key = elementText(contents, "Key");
    if (key === undefined || key.length === 0) continue;
    const entry: S3ObjectEntry = { key };
    const etag = stripEtagQuotes(elementText(contents, "ETag"));
    if (etag !== undefined) entry.etag = etag;
    const size = elementText(contents, "Size");
    if (size !== undefined && /^\d+$/.test(size)) {
      const parsed = Number(size);
      if (Number.isFinite(parsed)) entry.size = parsed;
    }
    const lastModified = elementText(contents, "LastModified");
    if (lastModified !== undefined && lastModified.length > 0) {
      const parsed = Date.parse(lastModified);
      if (Number.isFinite(parsed)) entry.lastModified = parsed;
    }
    objects.push(entry);
  }

  const truncatedText = elementText(source, "IsTruncated");
  const isTruncated = truncatedText !== undefined && /^true$/i.test(truncatedText);
  const page: S3ListPage = { objects, isTruncated };
  const token = elementText(source, "NextContinuationToken");
  if (isTruncated && token !== undefined && token.length > 0) page.nextContinuationToken = token;
  return page;
}

/**
 * Extract the S3 error `<Code>`/`<Message>` pair from an error body.
 *
 * Pure and exported so a diagnostic can show what the bucket actually said.
 */
export function parseS3ErrorBody(
  body: string,
): { code?: string; message?: string } {
  const source = typeof body === "string" ? body : "";
  const parsed: { code?: string; message?: string } = {};
  const code = elementText(source, "Code");
  if (code !== undefined && code.length > 0) parsed.code = code;
  const message = elementText(source, "Message");
  if (message !== undefined && message.length > 0) parsed.message = message;
  return parsed;
}

/** Plain-language diagnostic for a non-2xx S3 response (never echoes a secret). */
export function describeS3Failure(
  status: number,
  code: string | undefined,
  bucket: string,
): string {
  switch (code) {
    case "SignatureDoesNotMatch":
      return "S3 rejected the request signature (SignatureDoesNotMatch). Check the secret access key and the region.";
    case "InvalidAccessKeyId":
      return "S3 did not recognise the access key id (InvalidAccessKeyId). Check the access key id.";
    case "AccessDenied":
      return "S3 denied access to this bucket (AccessDenied). Check the bucket policy and the key's permissions.";
    case "NoSuchBucket":
      return `Bucket "${bucket}" does not exist (NoSuchBucket). Check the bucket name, endpoint and region.`;
    case "ExpiredToken":
    case "InvalidToken":
    case "TokenRefreshRequired":
      return "The session token was rejected or has expired. Paste a fresh session token.";
    case "PermanentRedirect":
    case "AuthorizationHeaderMalformed":
      return "S3 answered for a different region. Check the region setting (and use auto for Cloudflare R2).";
    case "InvalidBucketName":
      return `S3 rejected the bucket name "${bucket}" (InvalidBucketName).`;
    default:
      break;
  }
  if (status === 401) {
    return "S3 rejected the credentials (HTTP 401). Check the access key id, secret and session token.";
  }
  if (status === 403) {
    return "S3 denied the request (HTTP 403). Check the signature, region and bucket policy.";
  }
  if (status === 404) {
    return `Bucket "${bucket}" was not found (HTTP 404). Check the bucket name and endpoint.`;
  }
  if (status === 301 || status === 307) {
    return "S3 redirected the request (HTTP 3xx). Check the region and the endpoint URL.";
  }
  return `S3 returned HTTP ${status}.`;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
  nowFn: () => Date;
}

interface S3Response {
  status: number;
  text: string;
  bytes?: Uint8Array;
  errorCode?: string;
}

interface S3RequestInput {
  method: "GET";
  /** Absolute URL without a query string. */
  url: string;
  query?: ReadonlyArray<readonly [string, string]>;
  credentials: S3Credentials;
  region: string;
  scrub: Record<string, string>;
  signal: AbortSignal | undefined;
  as: "text" | "bytes";
}

/**
 * One signed S3 request.
 *
 * The caller's `signal` is linked to a request-local controller so an operator
 * abort and a timeout both terminate the socket; network errors are scrubbed
 * of every credential value before they become a `CortexError`. Redirects are
 * not followed: a signed request sent to another host is invalid anyway, so a
 * `3xx` is reported as a region/endpoint diagnostic.
 */
async function s3Request(context: RequestContext, input: S3RequestInput): Promise<S3Response> {
  if (input.signal?.aborted) throw aborted();

  const controller = new AbortController();
  let timedOut = false;
  const forwardAbort = (): void => controller.abort();
  if (input.signal) input.signal.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, context.timeoutMs);

  try {
    const signed = signAwsV4Request({
      method: input.method,
      url: input.url,
      ...(input.query !== undefined ? { query: input.query } : {}),
      region: input.region,
      accessKeyId: input.credentials.accessKeyId,
      secretAccessKey: input.credentials.secretAccessKey,
      ...(input.credentials.sessionToken !== undefined
        ? { sessionToken: input.credentials.sessionToken }
        : {}),
      now: context.nowFn(),
    });

    // `host` is derived from the URL by the HTTP client; sending it manually
    // would be redundant (and rejected by some runtimes).
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(signed.headers)) {
      if (name === "host") continue;
      headers[name] = value;
    }

    const response = await context.fetchImpl(signed.url, {
      method: input.method,
      headers,
      signal: controller.signal,
      redirect: "manual",
    });

    if (input.as === "bytes") {
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const errorCode =
        response.status >= 400
          ? parseS3ErrorBody(new TextDecoder().decode(bytes.slice(0, 4096))).code
          : undefined;
      return {
        status: response.status,
        text: "",
        bytes,
        ...(errorCode !== undefined ? { errorCode } : {}),
      };
    }

    const text = await response.text();
    const errorCode = response.status >= 400 ? parseS3ErrorBody(text).code : undefined;
    return { status: response.status, text, ...(errorCode !== undefined ? { errorCode } : {}) };
  } catch (error) {
    if (input.signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    const reason = timedOut
      ? `S3 request timed out after ${context.timeoutMs} ms`
      : `S3 request failed: ${raw}`;
    throw new CortexError("connector_sync_failed", scrubConnectorSecrets(reason, input.scrub));
  } finally {
    clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener("abort", forwardAbort);
  }
}

// ---------------------------------------------------------------------------
// Change detection
// ---------------------------------------------------------------------------

/**
 * Stable per-object fingerprint for the cursor.
 *
 * The ETag is the S3 contract for "content unchanged"; when a bucket omits it
 * (rare, but some gateways do), `lastModified:size` keeps the skip honest
 * instead of re-downloading every object on every run.
 */
export function s3ObjectFingerprint(
  bucket: string,
  entry: Pick<S3ObjectEntry, "key" | "etag" | "lastModified" | "size">,
): string {
  if (typeof entry.etag === "string" && entry.etag.length > 0) {
    return sha256Hex(`s3-v1|${bucket}|${entry.key}|${entry.etag}`);
  }
  return sha256Hex(
    `s3-stat-v1|${bucket}|${entry.key}|${entry.lastModified ?? ""}|${entry.size ?? ""}`,
  );
}

function hasAllowedExtension(key: string, extensions: readonly string[]): boolean {
  const lower = key.toLowerCase();
  return extensions.some((extension) => lower.endsWith(`.${extension}`));
}

function isDirectoryMarker(key: string): boolean {
  return key.endsWith("/");
}

async function readS3Document(
  bucket: string,
  entry: S3ObjectEntry,
  bytes: Uint8Array,
): Promise<ConnectorDocument | undefined> {
  const filename = entry.key.slice(entry.key.lastIndexOf("/") + 1);
  if (filename.length === 0) return undefined;
  let parsed;
  try {
    parsed = await parseDocument(bytes, filename);
  } catch {
    // One unparsable object must not fail the whole sync; it stays untracked
    // and is retried on the next run.
    return undefined;
  }
  const content = parsed.markdown;
  if (typeof content !== "string" || content.trim().length === 0) return undefined;

  const doc: ConnectorDocument = {
    externalId: entry.key,
    sourceUri: s3SourceUri(bucket, entry.key),
    title: parsed.title.trim().length > 0 ? parsed.title.trim() : filename,
    content,
    contentHash: s3ObjectFingerprint(bucket, entry),
    metadata: {
      provider: "s3",
      bucket,
      key: entry.key,
      filename,
      etag: entry.etag ?? null,
      size: entry.size ?? bytes.byteLength,
      lastModified: entry.lastModified ?? null,
      format: parsed.format,
      warnings: parsed.warnings,
    },
  };
  if (entry.lastModified !== undefined) doc.validAt = entry.lastModified;
  return doc;
}

interface DeltaOptions {
  bucket: string;
  target: S3Target;
  region: string;
  prefix?: string;
  extensions: readonly string[];
  maxFileBytes: number;
  credentials: S3Credentials;
  scrub: Record<string, string>;
}

function listQuery(prefix: string | undefined, continuationToken?: string): Array<[string, string]> {
  const query: Array<[string, string]> = [
    ["list-type", "2"],
    ["max-keys", String(S3_MAX_KEYS_PER_PAGE)],
  ];
  if (prefix !== undefined && prefix.length > 0) query.push(["prefix", prefix]);
  if (continuationToken !== undefined && continuationToken.length > 0) {
    query.push(["continuation-token", continuationToken]);
  }
  return query;
}

function listFailure(status: number, code: string | undefined, bucket: string): CortexError {
  return new CortexError(
    "connector_sync_failed",
    `S3 ListObjectsV2 failed. ${describeS3Failure(status, code, bucket)}`,
  );
}

async function* fetchS3Delta(
  context: RequestContext,
  config: S3Config,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const bucket = normalizeS3Bucket(config.bucket);
  const region = normalizeS3Region(config.region);
  const prefix = normalizeS3Prefix(config.prefix);
  const extensions = parseS3Extensions(config.extensions);
  const pathStyle = parseS3PathStyle(config.pathStyle);
  const maxFileBytes = parseBoundedInteger(
    config.maxFileBytes,
    "maxFileBytes",
    DEFAULT_S3_MAX_FILE_BYTES,
    MAX_S3_FILE_BYTES,
  );
  const target = buildS3Target({ ...config, bucket, region, pathStyle });
  const credentials = readS3Credentials(secrets);
  const scrub = secretValues(credentials);

  const options: DeltaOptions = {
    bucket,
    target,
    region,
    extensions,
    maxFileBytes,
    credentials,
    scrub,
  };
  if (prefix !== undefined) options.prefix = prefix;

  /** Every key that is currently present upstream and matches the filters. */
  const seenKeys = new Set<string>();

  let continuationToken: string | undefined;
  let pages = 0;

  let listingTruncated = false;
  do {
    if (signal.aborted) throw aborted();
    if (pages >= MAX_LIST_PAGES) {
      throw new CortexError(
        "connector_sync_failed",
        `S3 listing exceeded ${MAX_LIST_PAGES} pages; narrow the prefix and retry.`,
      );
    }
    pages += 1;

    const listing = await s3Request(context, {
      method: "GET",
      url: `${target.origin}${bucketPath(target)}`,
      query: listQuery(options.prefix, continuationToken),
      credentials,
      region,
      scrub,
      signal,
      as: "text",
    });

    if (listing.status !== 200) {
      throw listFailure(listing.status, listing.errorCode, bucket);
    }

    const page = parseListObjectsV2(listing.text);
    for (const entry of page.objects) {
      if (signal.aborted) throw aborted();
      // Directory markers carry no body and must never become evidence.
      if (isDirectoryMarker(entry.key)) continue;
      if (!hasAllowedExtension(entry.key, extensions)) continue;
      if (entry.size !== undefined && entry.size > maxFileBytes) continue;

      seenKeys.add(entry.key);

      const fingerprint = s3ObjectFingerprint(bucket, entry);
      if (cursor.itemHashes[entry.key] === fingerprint) {
        // Unchanged upstream: skip before the GetObject. This is the whole
        // point of persisting the ETag-derived fingerprint in the cursor.
        continue;
      }

      const object = await s3Request(context, {
        method: "GET",
        url: `${target.origin}${objectPath(target, entry.key)}`,
        credentials,
        region,
        scrub,
        signal,
        as: "bytes",
      });

      if (object.status === 404 || object.status === 410) {
        // Vanished between listing and download: the next run reconciles it,
        // and it must not masquerade as present in this run's sweep.
        seenKeys.delete(entry.key);
        continue;
      }
      if (object.status !== 200 && object.status !== 206) {
        throw new CortexError(
          "connector_sync_failed",
          `S3 GetObject failed for ${entry.key}. ${describeS3Failure(object.status, object.errorCode, bucket)}`,
        );
      }

      const bytes = object.bytes ?? new Uint8Array();
      if (bytes.byteLength === 0) continue;

      const doc = await readS3Document(bucket, entry, bytes);
      if (!doc) continue;

      // The engine reads `itemHashes[externalId]` before applying an upsert,
      // so the fingerprint is recorded *after* the yield; `doc.contentHash` is
      // the same value, so the engine's own cursor write agrees with it.
      yield { kind: "upsert", doc };
      cursor.itemHashes[entry.key] = fingerprint;
    }

    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    if (page.isTruncated && continuationToken === undefined) {
      listingTruncated = true;
      break;
    }
  } while (continuationToken !== undefined);

  if (signal.aborted) throw aborted();

  if (listingTruncated) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: "listing_failure",
    };
  }
  // Full-ID reconciliation sweep: a key that was tracked but is no longer in
  // the complete listing disappeared upstream, so its evidence is retracted.
  for (const key of Object.keys(cursor.itemHashes)) {
    if (listingTruncated) break;
    if (signal.aborted) throw aborted();
    if (seenKeys.has(key)) continue;
    // Drop the entry before yielding so a direct generator consumer never sees
    // the same delete twice.
    delete cursor.itemHashes[key];
    yield { kind: "delete", externalId: key, sourceUri: s3SourceUri(bucket, key) };
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Build the S3 / MinIO / R2 plugin.
 *
 * `fetchImpl`, `timeoutMs` and `nowFn` are injectable so hermetic tests can
 * point the connector at a local mock server, keep timeouts short and pin the
 * SigV4 clock.
 */
export function createS3Plugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; nowFn?: () => Date } = {},
): ConnectorPlugin<S3Config> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const nowFn = options.nowFn ?? (() => new Date());
  const context: RequestContext = { fetchImpl, timeoutMs, nowFn };

  return {
    id: "s3",
    label: "S3 / MinIO / R2",
    description:
      "Sync documents from AWS S3, MinIO, Cloudflare R2 or any S3-compatible bucket. Requests are signed with AWS Signature V4, unchanged objects are skipped by ETag, and deleted objects are retracted.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: S3Config): void {
      validateS3Config(config);
    },
    async verify(
      config: S3Config,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let bucket: string;
      let target: S3Target;
      let region: string;
      let prefix: string | undefined;
      try {
        validateS3Config(config);
        bucket = normalizeS3Bucket(config.bucket);
        region = normalizeS3Region(config.region);
        prefix = normalizeS3Prefix(config.prefix);
        target = buildS3Target(config);
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }

      let credentials: S3Credentials;
      try {
        credentials = readS3Credentials(secrets);
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            secretValues(undefined),
          ),
        };
      }
      const scrub = secretValues(credentials);

      try {
        const listing = await s3Request(context, {
          method: "GET",
          url: `${target.origin}${bucketPath(target)}`,
          query: [
            ["list-type", "2"],
            ["max-keys", "1"],
            ...(prefix !== undefined ? ([["prefix", prefix]] as Array<[string, string]>) : []),
          ],
          credentials,
          region,
          scrub,
          signal: undefined,
          as: "text",
        });

        if (listing.status === 200) {
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to S3 bucket ${bucket}`,
          };
        }

        return {
          ok: false,
          statusCode: listing.status,
          message: scrubConnectorSecrets(
            describeS3Failure(listing.status, listing.errorCode, bucket),
            scrub,
          ),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            scrub,
          ),
        };
      }
    },
    fetchDelta(
      config: S3Config,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchS3Delta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default S3 connector instance (registered by the default registry). */
export const s3Plugin: ConnectorPlugin<S3Config> = createS3Plugin();
