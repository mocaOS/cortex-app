/**
 * Mock Paperless-ngx on `127.0.0.1:0`, zero internet.
 *
 * Mirrors the real REST shape the connector depends on: `/api/documents/` with
 * `page_size` / `page` / `modified__gt` / `ordering=modified` and the
 * `fields=id` reconciliation sweep, plus `/api/tags/`, `/api/correspondents/`
 * and `/api/document_types/`. Auth is exactly `Authorization: Token <token>`.
 * A document can be deleted upstream later in the run.
 */

import { jsonResponse } from "../util.ts";
import type { PaperlessDocFixture } from "../fixtures.ts";

export interface PaperlessMockDoc extends PaperlessDocFixture {
  added: string;
  correspondent: number | null;
  document_type: number | null;
  storage_path: number | null;
  tags: number[];
  archive_serial_number: number | null;
}

export interface PaperlessMock {
  url: string;
  token: string;
  docs: PaperlessMockDoc[];
  requests: Array<{ method: string; path: string; query: string; status: number }>;
  deleteDoc(id: number): boolean;
  close(): void;
}

export interface PaperlessMockOptions {
  token: string;
  docs: PaperlessDocFixture[];
}

const TAGS = [
  { id: 3, name: "finance" },
  { id: 4, name: "archive" },
];
const CORRESPONDENTS = [{ id: 1, name: "Acme GmbH" }];
const DOCUMENT_TYPES = [{ id: 10, name: "Invoice", slug: "invoice" }];

function toDoc(fixture: PaperlessDocFixture): PaperlessMockDoc {
  return {
    ...fixture,
    added: fixture.created,
    correspondent: 1,
    document_type: 10,
    storage_path: null,
    tags: [3],
    archive_serial_number: fixture.id,
  };
}

function parseIdFilter(value: string | null): number[] | undefined {
  if (value === null || value.length === 0) return undefined;
  const ids = value
    .split(",")
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isFinite(entry));
  return ids.length > 0 ? ids : undefined;
}

function filterDocs(docs: readonly PaperlessMockDoc[], url: URL): PaperlessMockDoc[] {
  let filtered = docs.slice();
  const modifiedGt = url.searchParams.get("modified__gt");
  if (modifiedGt !== null && modifiedGt.length > 0) {
    const threshold = Date.parse(modifiedGt);
    if (Number.isFinite(threshold)) {
      filtered = filtered.filter((doc) => Date.parse(doc.modified) > threshold);
    }
  }
  const tags = parseIdFilter(url.searchParams.get("tags__id__in"));
  if (tags !== undefined) filtered = filtered.filter((doc) => doc.tags.some((tag) => tags.includes(tag)));
  const correspondents = parseIdFilter(url.searchParams.get("correspondent__id__in"));
  if (correspondents !== undefined) {
    filtered = filtered.filter(
      (doc) => doc.correspondent !== null && correspondents.includes(doc.correspondent),
    );
  }
  const documentTypes = parseIdFilter(url.searchParams.get("document_type__id__in"));
  if (documentTypes !== undefined) {
    filtered = filtered.filter(
      (doc) => doc.document_type !== null && documentTypes.includes(doc.document_type),
    );
  }
  const ordering = url.searchParams.get("ordering");
  if (ordering === "modified" || ordering === "-modified") {
    const direction = ordering.startsWith("-") ? -1 : 1;
    filtered.sort((a, b) => direction * (Date.parse(a.modified) - Date.parse(b.modified)));
  }
  return filtered;
}

function paginate(
  url: URL,
  items: unknown[],
): { count: number; next: string | null; previous: string | null; results: unknown[] } {
  const rawSize = Number(url.searchParams.get("page_size") ?? "100");
  const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 100;
  const rawPage = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  const start = (page - 1) * pageSize;
  const results = items.slice(start, start + pageSize);
  const link = (target: number): string => {
    const params = new URLSearchParams(url.searchParams);
    params.set("page", String(target));
    return `${url.origin}${url.pathname}?${params.toString()}`;
  };
  const hasNext = start + pageSize < items.length;
  return {
    count: items.length,
    next: hasNext ? link(page + 1) : null,
    previous: page > 1 ? link(page - 1) : null,
    results,
  };
}

export function startPaperlessMock(options: PaperlessMockOptions): PaperlessMock {
  const docs = options.docs.map(toDoc);
  const requests: PaperlessMock["requests"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization") ?? "";
      let response: Response;
      if (authorization !== `Token ${options.token}`) {
        response = jsonResponse({ detail: "Invalid token." }, 401);
      } else if (url.pathname === "/api/documents/") {
        const matching = filterDocs(docs, url);
        response =
          url.searchParams.get("fields") === "id"
            ? jsonResponse(paginate(url, matching.map((doc) => ({ id: doc.id }))))
            : jsonResponse(paginate(url, matching));
      } else if (url.pathname === "/api/tags/") {
        response = jsonResponse(paginate(url, TAGS));
      } else if (url.pathname === "/api/correspondents/") {
        response = jsonResponse(paginate(url, CORRESPONDENTS));
      } else if (url.pathname === "/api/document_types/") {
        response = jsonResponse(paginate(url, DOCUMENT_TYPES));
      } else {
        response = jsonResponse({ detail: "Not found." }, 404);
      }
      requests.push({
        method: request.method,
        path: url.pathname,
        query: url.searchParams.toString(),
        status: response.status,
      });
      return response;
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    token: options.token,
    docs,
    requests,
    deleteDoc: (id: number): boolean => {
      const index = docs.findIndex((doc) => doc.id === id);
      if (index < 0) return false;
      docs.splice(index, 1);
      return true;
    },
    close: () => {
      server.stop(true);
    },
  };
}
