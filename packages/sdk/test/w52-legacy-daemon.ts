/**
 * Legacy Cortex daemon test double for W52 §4.3 compatibility.
 *
 * The daemon predates the `resolution` recall extension. It serves only
 * `GET /health` and `POST /v1/recall`, answers the two frozen fixture queries
 * with byte-for-byte ordinary-recall payloads, and ignores an unknown
 * `resolution` request field exactly as an old daemon does. Every request is
 * recorded so tests can assert the unextended wire body and inspect whether a
 * resolution extension was requested.
 */

import { createHash } from "node:crypto";

import type { CortexHealth, HttpFetch, RecallResponse } from "../src/index.ts";
import fixture from "./fixtures/w52-legacy-recall.json";

export type LegacyRecallResponse = RecallResponse & { success: boolean; scope: string };

export interface LegacyFixture {
  schema: string;
  scope: string;
  queries: { ok: string; nothingKnown: string };
  health: CortexHealth;
  responses: { ok: LegacyRecallResponse; nothingKnown: LegacyRecallResponse };
  frozenSha256: { health: string; ok: string; nothingKnown: string };
}

export const LEGACY_FIXTURE = fixture as unknown as LegacyFixture;

export const LEGACY_UNEXPECTED_QUERY_ERROR = {
  success: false,
  code: "legacy_double.unexpected_query",
  error: "unexpected query",
} as const;

export const LEGACY_UNKNOWN_ROUTE_ERROR = {
  success: false,
  code: "not_found",
  error: "legacy daemon: no route",
} as const;

export interface LegacyDoubleRequest {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
  /** True when the request body carried the opt-in `resolution` field. */
  extensionPresent: boolean;
}

export interface LegacyDaemonDouble {
  fetch: HttpFetch;
  requests: LegacyDoubleRequest[];
}

/** Deterministic compact JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

/**
 * True only when a health or recall payload carries a resolution-extension
 * marker (a truthy `resolution` member, the schema marker, or an extension
 * list naming `resolution`). A legacy daemon's payload yields false, so its
 * absence can never be mistaken for a verified resolution answer.
 */
export function hasResolutionExtension(value: unknown): boolean {
  if (typeof value === "string") return value === "cortex/resolution@1";
  if (Array.isArray(value)) {
    return value.some((entry) => entry === "resolution" || hasResolutionExtension(entry));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, "resolution")) {
      const marker = record.resolution;
      if (marker !== false && marker !== null && marker !== undefined) return true;
    }
    return Object.values(record).some((entry) => hasResolutionExtension(entry));
  }
  return false;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parseObjectBody(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function createLegacyDaemonDouble(): LegacyDaemonDouble {
  const requests: LegacyDoubleRequest[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = parseObjectBody(init?.body);
    const extensionPresent =
      body !== undefined && Object.prototype.hasOwnProperty.call(body, "resolution");
    requests.push({
      method,
      path: url.pathname,
      search: url.search,
      headers,
      body,
      extensionPresent,
    });

    if (method === "GET" && url.pathname === "/health") {
      return jsonResponse(fixture.health);
    }
    if (method === "POST" && url.pathname === "/v1/recall") {
      const query = typeof body?.query === "string" ? body.query : undefined;
      if (query === fixture.queries.ok) return jsonResponse(fixture.responses.ok);
      if (query === fixture.queries.nothingKnown) {
        return jsonResponse(fixture.responses.nothingKnown);
      }
      return jsonResponse(LEGACY_UNEXPECTED_QUERY_ERROR, 400);
    }
    return jsonResponse(LEGACY_UNKNOWN_ROUTE_ERROR, 404);
  }) as HttpFetch;
  return { fetch: fetchImpl, requests };
}
