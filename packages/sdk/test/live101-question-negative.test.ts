/**
 * p101-29 negative consumer test for the typed SDK question browse surface.
 *
 * Drives defineQuestion / readQuestion / previewQuestion / refreshQuestion
 * through the embedded client and an HTTP client over an in-process responder
 * (mirroring the daemon's /v1/pages question routes). The known-bad path is a
 * stale preview revision presented after membership changed: it must reject,
 * leave the published view/revision untouched and perform zero durable writes.
 * Reads (read/preview) must write nothing before and after publication. Each
 * negative assertion is paired with the matching control: the current preview
 * revision refreshes and publishes the exact support.
 *
 * A legacy /v1/pages responder whose payloads lack the question extension is
 * also exercised: every question call must reject explicitly instead of
 * treating an old page envelope as a QuestionView or QuestionPreview.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type {
  CortexEngine,
  QuestionDefinition,
  QuestionPreview,
  QuestionView,
} from "@mocaos/cortex-core";
import {
  CortexHttpClient,
  createLocalCortex,
  type HttpFetch,
  type LocalCortexClient,
} from "../src/index.ts";

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const ORDINARY = "Ordinary parcels route to the Blue depot.";
const COLD = "Refrigerated parcels route to the Green depot.";

type QuestionBrowseApi = {
  defineQuestion(definition: QuestionDefinition): Promise<{ revision: string }>;
  readQuestion(scopeId: string, slug: string): Promise<QuestionView>;
  previewQuestion(scopeId: string, slug: string): Promise<QuestionPreview>;
  refreshQuestion(
    scopeId: string,
    slug: string,
    expectedRevision: string,
  ): Promise<QuestionView>;
};

const QUESTION_METHODS = [
  "defineQuestion",
  "readQuestion",
  "previewQuestion",
  "refreshQuestion",
] as const;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      cleanup?.();
    } catch {
      /* teardown must not mask the assertion */
    }
  }
});

/** Require the typed optional extension explicitly; absence is a clear failure. */
function typedQuestionClient(client: object): QuestionBrowseApi {
  const record = client as unknown as Record<string, unknown>;
  const missing = QUESTION_METHODS.filter((name) => typeof record[name] !== "function");
  if (missing.length > 0) {
    throw new Error(`SDK missing typed question browse extension: ${missing.join(", ")}`);
  }
  return client as unknown as QuestionBrowseApi;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.db.prepare("SELECT total_changes() AS n").get() as {
    n: number | bigint;
  };
  return Number(row.n);
}

/** Durable scope state independent of any in-memory client state. */
function durableSnapshot(engine: CortexEngine, scopeId: string): string {
  return JSON.stringify({
    evidence: engine.listEvidence(scopeId, true, true),
    beliefs: engine.listBeliefs(scopeId, true),
    audit: engine.listAuditEntries(scopeId),
    workOrders: engine.listWorkOrders(scopeId),
  });
}

function sectionOf(
  view: QuestionView,
  sectionKey: string,
): QuestionView["sections"][number] | undefined {
  return view.sections.find((section) => section.sectionKey === sectionKey);
}

function expectStaleRejection(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  const record = error as { code?: unknown; status?: unknown; message?: unknown };
  const message = String(record.message ?? "");
  expect(
    record.code === "question.stale_preview" ||
      record.status === 409 ||
      /\b409\b|stale|conflict|revision/i.test(message),
  ).toBe(true);
}

function expectExplicitMissingExtension(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(TypeError);
  const record = error as { code?: unknown; status?: unknown; message?: unknown };
  const message = String(record.message ?? "");
  const explicit =
    (typeof record.code === "string" && record.code.length > 0) ||
    typeof record.status === "number" ||
    /question|extension|unsupported|missing|invalid|shape|legacy/i.test(message);
  expect(explicit).toBe(true);
}

function routesDefinition(scopeId: string): QuestionDefinition {
  return {
    scopeId,
    slug: "routes",
    title: "Dispatch routes",
    question: "Where should ordinary and refrigerated parcels route?",
    sections: [
      {
        sectionKey: "ordinary",
        heading: "Ordinary parcels",
        claimKeys: ["dispatch.route.ordinary"],
      },
      {
        sectionKey: "cold",
        heading: "Refrigerated parcels",
        claimKeys: ["dispatch.route.cold"],
      },
    ],
  };
}

function createLocal(
  dir: string,
  label: string,
): LocalCortexClient {
  const client = createLocalCortex({
    dbPath: join(dir, `${label}.db`),
    markdownDir: join(dir, `${label}-export`),
    identityPath: false,
    principalId: `human:${label}`,
    principalKind: "human",
    now: () => NOW,
  });
  cleanups.push(() => client.close());
  return client;
}

async function seedClaim(
  client: LocalCortexClient,
  scopeId: string,
  claimKey: string,
  content: string,
): Promise<{ id: string }> {
  const evidence = await client.record({
    scopeId,
    content,
    sourceUri: `https://live101.example/${claimKey}`,
  });
  const belief = await client.assert({
    scopeId,
    kind: "fact",
    claimKey,
    content,
    derivedFrom: [evidence.id],
    quotes: [content],
  });
  return { id: belief.id };
}

async function exerciseStaleAndReads(
  api: QuestionBrowseApi,
  backend: LocalCortexClient,
  scopeId: string,
): Promise<void> {
  const engine = backend.engine;
  const ordinary = await seedClaim(
    backend,
    scopeId,
    "dispatch.route.ordinary",
    ORDINARY,
  );
  const defined = await api.defineQuestion(routesDefinition(scopeId));
  expect(typeof defined.revision).toBe("string");
  expect(defined.revision.length).toBeGreaterThan(0);

  // Reads before publication write nothing and are repeatable.
  const changesBeforeReads = totalChanges(engine);
  const initialPreview = await api.previewQuestion(scopeId, "routes");
  const initialPreviewAgain = await api.previewQuestion(scopeId, "routes");
  const initialView = await api.readQuestion(scopeId, "routes");
  const initialViewAgain = await api.readQuestion(scopeId, "routes");
  expect(totalChanges(engine)).toBe(changesBeforeReads);
  expect(initialPreviewAgain).toEqual(initialPreview);
  expect(initialViewAgain).toEqual(initialView);
  expect(Array.isArray(initialPreview.changed)).toBe(true);
  expect(typeof initialPreview.revision).toBe("string");

  // Matched control 1: the current preview revision publishes the ordinary section.
  const first = await api.refreshQuestion(
    scopeId,
    "routes",
    initialPreview.revision,
  );
  expect(sectionOf(first, "ordinary")).toMatchObject({
    status: "active",
    text: ORDINARY,
  });
  expect(sectionOf(first, "ordinary")?.supportIds).toContain(ordinary.id);
  expect(sectionOf(first, "cold")).toMatchObject({ status: "unknown", text: null });

  // Membership changes after the initial preview was taken.
  const cold = await seedClaim(
    backend,
    scopeId,
    "dispatch.route.cold",
    COLD,
  );
  const dirtyPreview = await api.previewQuestion(scopeId, "routes");
  expect(dirtyPreview.revision).not.toBe(initialPreview.revision);
  expect(dirtyPreview.changed).toContain("cold");
  const viewBeforeStale = await api.readQuestion(scopeId, "routes");
  expect(viewBeforeStale.revision).toBe(first.revision);
  expect(sectionOf(viewBeforeStale, "cold")).toMatchObject({
    status: "unknown",
    text: null,
  });

  // Known-bad counterexample: presenting the stale preview revision must reject
  // with zero writes and must not alter the readable or previewable state.
  const snapshotBeforeStale = durableSnapshot(engine, scopeId);
  const changesBeforeStale = totalChanges(engine);
  const staleError = await caught(
    api.refreshQuestion(scopeId, "routes", initialPreview.revision),
  );
  expectStaleRejection(staleError);
  expect(totalChanges(engine)).toBe(changesBeforeStale);
  expect(durableSnapshot(engine, scopeId)).toBe(snapshotBeforeStale);
  expect(await api.readQuestion(scopeId, "routes")).toEqual(viewBeforeStale);
  expect(await api.previewQuestion(scopeId, "routes")).toEqual(dirtyPreview);

  // Reads after a stale rejection remain write-free and keep the dirty preview.
  const changesAfterStale = totalChanges(engine);
  const readAfterStale = await api.readQuestion(scopeId, "routes");
  const previewAfterStale = await api.previewQuestion(scopeId, "routes");
  expect(totalChanges(engine)).toBe(changesAfterStale);
  expect(readAfterStale).toEqual(viewBeforeStale);
  expect(previewAfterStale).toEqual(dirtyPreview);

  // Matched control 2: applying with the current preview revision succeeds,
  // publishes cold support and preserves the independent ordinary section.
  const refreshed = await api.refreshQuestion(
    scopeId,
    "routes",
    dirtyPreview.revision,
  );
  expect(refreshed.revision).not.toBe(viewBeforeStale.revision);
  expect(sectionOf(refreshed, "ordinary")).toEqual(
    sectionOf(viewBeforeStale, "ordinary"),
  );
  const coldSection = sectionOf(refreshed, "cold");
  expect(coldSection).toMatchObject({ status: "active", text: COLD });
  expect(coldSection?.supportIds).toContain(cold.id);
  expect(await api.previewQuestion(scopeId, "routes")).toMatchObject({
    changed: [],
  });
  expect((await api.readQuestion(scopeId, "routes")).sections).toEqual(
    refreshed.sections,
  );
}

function createQuestionResponder(backend: LocalCortexClient): {
  fetch: HttpFetch;
  calls: Array<{ method: string; path: string; body: Record<string, unknown> }>;
} {
  const calls: Array<{
    method: string;
    path: string;
    body: Record<string, unknown>;
  }> = [];
  const engine = backend.engine;

  const questionViewPayload = (
    scopeId: string,
    slug: string,
    view: QuestionView,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    success: true,
    scopeId,
    slug,
    revision: view.revision,
    question: view,
    view,
    sections: view.sections,
    ...extra,
  });

  const refreshReply = async (
    scopeId: string,
    slug: string,
    body: Record<string, unknown>,
  ): Promise<Response> => {
    const expectedRevision =
      typeof body.expected_revision === "string"
        ? body.expected_revision
        : typeof body.expectedRevision === "string"
          ? body.expectedRevision
          : typeof body.revision === "string"
            ? body.revision
            : typeof body.base_revision === "string"
              ? body.base_revision
              : undefined;
    if (expectedRevision === undefined) {
      return jsonResponse(
        {
          success: false,
          code: "question.invalid_request",
          error: "expected_revision is required",
        },
        400,
      );
    }
    const before = engine.previewQuestion(scopeId, slug);
    try {
      const view = await engine.refreshQuestion(
        scopeId,
        slug,
        expectedRevision,
        backend.identity,
      );
      const outcome =
        before.changed.length === 0
          ? "unchanged"
          : view.sections.some(
                (section) =>
                  section.status === "withheld_pending_repair" ||
                  section.status === "contested",
              )
            ? "withheld"
            : "updated";
      const preview = engine.previewQuestion(scopeId, slug);
      return jsonResponse(
        questionViewPayload(scopeId, slug, view, {
          outcome,
          status: outcome,
          updated: outcome === "updated",
          unchanged: outcome === "unchanged",
          withheld: outcome === "withheld",
          preview,
        }),
      );
    } catch (error) {
      const record = error as { code?: unknown; message?: unknown };
      const code = typeof record.code === "string" ? record.code : "error";
      const message =
        typeof record.message === "string" ? record.message : String(error);
      return jsonResponse(
        { success: false, code, error: message, message },
        code === "question.stale_preview" ? 409 : 400,
      );
    }
  };

  const fetchImpl: HttpFetch = async (input, init) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    calls.push({ method, path: url.pathname, body });
    const scopeId =
      (typeof body.scopeId === "string" && body.scopeId) ||
      (typeof body.scope === "string" && body.scope) ||
      (typeof body.scope_id === "string" && body.scope_id) ||
      url.searchParams.get("scope") ||
      url.searchParams.get("scope_id") ||
      backend.defaultScopeId;
    const path = url.pathname;

    const previewMatch = /^\/v1\/pages\/([^/]+)\/preview$/.exec(path);
    if (previewMatch && (method === "GET" || method === "HEAD")) {
      const slug = decodeURIComponent(previewMatch[1] as string);
      const preview = engine.previewQuestion(scopeId, slug);
      return jsonResponse({
        success: true,
        scopeId,
        slug,
        preview,
        revision: preview.revision,
        changed: preview.changed,
      });
    }

    const refreshMatch = /^\/v1\/pages\/([^/]+)\/refresh$/.exec(path);
    if (refreshMatch && (method === "POST" || method === "PATCH")) {
      return refreshReply(
        scopeId,
        decodeURIComponent(refreshMatch[1] as string),
        body,
      );
    }

    const freshnessMatch = /^\/v1\/pages\/([^/]+)\/freshness$/.exec(path);
    if (freshnessMatch && (method === "GET" || method === "HEAD")) {
      const slug = decodeURIComponent(freshnessMatch[1] as string);
      const view = engine.readQuestion(scopeId, slug);
      const preview = engine.previewQuestion(scopeId, slug);
      const gaps = view.sections
        .filter((section) => section.status !== "active")
        .map((section) => ({
          sectionKey: section.sectionKey,
          status: section.status,
          claimKeys: [],
          reason: section.status,
        }));
      return jsonResponse({
        success: true,
        scopeId,
        slug,
        revision: preview.revision,
        changed: preview.changed,
        coveredRevision: view.revision,
        covered_revision: view.revision,
        gaps,
        preview,
        freshness: {
          scopeId,
          slug,
          fresh: preview.changed.length === 0,
          coveredRevision: view.revision,
          revision: preview.revision,
          changed: preview.changed,
          gaps,
          sections: view.sections,
          staleSections: preview.changed.map((sectionKey) => ({
            sectionKey,
            reason: "membership_or_base_changed",
          })),
          freshSections: view.sections
            .filter((section) => section.status === "active")
            .map((section) => section.sectionKey),
          checkedEvidence: 0,
          checkedBeliefs: 0,
          reasons: [],
        },
      });
    }

    const pageMatch = /^\/v1\/pages\/([^/]+)$/.exec(path);
    if (pageMatch) {
      const slug = decodeURIComponent(pageMatch[1] as string);
      if (method === "GET" || method === "HEAD") {
        const view = engine.readQuestion(scopeId, slug);
        const preview = engine.previewQuestion(scopeId, slug);
        return jsonResponse(
          questionViewPayload(scopeId, slug, view, { preview }),
        );
      }
      if (method === "PATCH") {
        if (body.dry_run === true || body.dryRun === true) {
          const preview = engine.previewQuestion(scopeId, slug);
          return jsonResponse({
            success: true,
            scopeId,
            slug,
            dry_run: true,
            preview,
            revision: preview.revision,
            changed: preview.changed,
          });
        }
        return refreshReply(scopeId, slug, body);
      }
    }

    if (path === "/v1/pages" && method === "POST") {
      const nested =
        body.definition &&
        typeof body.definition === "object" &&
        !Array.isArray(body.definition)
          ? (body.definition as Record<string, unknown>)
          : body.question &&
              typeof body.question === "object" &&
              !Array.isArray(body.question)
            ? (body.question as Record<string, unknown>)
            : body;
      const definition: QuestionDefinition = {
        scopeId:
          typeof nested.scopeId === "string"
            ? nested.scopeId
            : typeof nested.scope === "string"
              ? nested.scope
              : scopeId,
        slug: String(nested.slug),
        title: String(nested.title),
        question:
          typeof nested.question === "string"
            ? nested.question
            : typeof body.question === "string"
              ? body.question
              : "",
        sections: nested.sections as QuestionDefinition["sections"],
      };
      const defined = engine.defineQuestion(definition, backend.identity);
      const preview = engine.previewQuestion(
        definition.scopeId,
        definition.slug,
      );
      const view = engine.readQuestion(definition.scopeId, definition.slug);
      return jsonResponse(
        questionViewPayload(definition.scopeId, definition.slug, view, {
          defined: true,
          definition,
          definitionRevision: defined.revision,
          preview,
          markdown: null,
        }),
        201,
      );
    }

    if (path === "/v1/pages" && (method === "GET" || method === "HEAD")) {
      return jsonResponse({ success: true, scopeId, pages: [] });
    }

    return jsonResponse(
      { success: false, code: "not_found", error: "no route", path },
      404,
    );
  };

  return { fetch: fetchImpl, calls };
}

describe("live101 question browse negative — stale preview and write-free reads", () => {
  test("embedded client rejects a stale preview with zero writes and applies the current preview", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-qneg-local-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const local = createLocal(dir, "local");
    const scopeId = "scope:live101-qneg-local";
    await local.createScope({ id: scopeId, name: "live101 local", kind: "private" });
    await exerciseStaleAndReads(typedQuestionClient(local), local, scopeId);
  });

  test("HTTP client over the /v1/pages responder rejects a stale preview with zero writes and applies the current preview", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-qneg-http-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const backend = createLocal(dir, "http-backend");
    const scopeId = "scope:live101-qneg-http";
    await backend.createScope({ id: scopeId, name: "live101 http", kind: "private" });
    const responder = createQuestionResponder(backend);
    const http = new CortexHttpClient({
      baseUrl: "http://question-daemon.test",
      apiKey: "live101-key",
      fetch: responder.fetch,
      maxRetries: 0,
      timeoutMs: 2_000,
    });
    await exerciseStaleAndReads(typedQuestionClient(http), backend, scopeId);
    expect(responder.calls.length).toBeGreaterThan(0);
    expect(responder.calls.every((call) => call.path.startsWith("/v1/pages"))).toBe(true);
  });

  test("legacy responder without the question extension rejects every question method explicitly", async () => {
    const legacyScope = "scope:live101-qneg-legacy";
    const legacyPage = {
      scopeId: legacyScope,
      slug: "routes",
      title: "Legacy page",
      version: 1,
      updatedAt: NOW,
      sections: [],
    };
    const calls: Array<{ method: string; path: string }> = [];
    const legacyFetch: HttpFetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });
      if (
        url.pathname === "/v1/pages" &&
        (method === "GET" || method === "HEAD")
      ) {
        return jsonResponse({
          success: true,
          scopeId: legacyScope,
          pages: [legacyPage],
        });
      }
      if (url.pathname === "/v1/pages" && method === "POST") {
        return jsonResponse(
          { success: true, page: legacyPage, markdown: "# Legacy page" },
          201,
        );
      }
      if (
        url.pathname === "/v1/pages/routes" &&
        (method === "GET" || method === "HEAD")
      ) {
        return jsonResponse({
          success: true,
          page: legacyPage,
          markdown: "# Legacy page",
        });
      }
      if (
        url.pathname === "/v1/pages/routes/freshness" &&
        (method === "GET" || method === "HEAD")
      ) {
        return jsonResponse({
          success: true,
          freshness: {
            scopeId: legacyScope,
            slug: "routes",
            fresh: true,
            staleSections: [],
            freshSections: ["routes"],
            checkedEvidence: 0,
            checkedBeliefs: 0,
            reasons: [],
          },
        });
      }
      return jsonResponse(
        {
          success: false,
          code: "not_found",
          error: "legacy daemon: no route",
          path: url.pathname,
        },
        404,
      );
    };
    const http = new CortexHttpClient({
      baseUrl: "http://legacy-daemon.test",
      apiKey: "legacy-key",
      fetch: legacyFetch,
      scopeId: legacyScope,
      maxRetries: 0,
      timeoutMs: 2_000,
    });
    const api = typedQuestionClient(http);

    const readError = await caught(api.readQuestion(legacyScope, "routes"));
    expectExplicitMissingExtension(readError);
    const previewError = await caught(
      api.previewQuestion(legacyScope, "routes"),
    );
    expectExplicitMissingExtension(previewError);
    const refreshError = await caught(
      api.refreshQuestion(legacyScope, "routes", "legacy-revision"),
    );
    expectExplicitMissingExtension(refreshError);
    const defineError = await caught(
      api.defineQuestion(routesDefinition(legacyScope)),
    );
    expectExplicitMissingExtension(defineError);

    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(calls.every((call) => call.path.startsWith("/v1/pages"))).toBe(true);
  });
});
