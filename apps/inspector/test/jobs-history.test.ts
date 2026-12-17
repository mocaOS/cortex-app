/**
 * Hermetic tests for the Inspector durable job-history drawer.
 *
 * The global job bar's Details drawer must load `GET /v1/jobs?limit=20`,
 * render durable job rows (`kind`, `status`, `phase`, `scopeId`, `createdAt`,
 * `error`, `interrupted`) and open `GET /v1/jobs/:id` on click. An older daemon
 * that answers 404 degrades to a quiet "unavailable" note with no errors.
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { CLIENT_CORE } from "../src/client/core.ts";
import { CLIENT_JOBS } from "../src/client/jobs.ts";

class FakeNode {
  tagName: string;
  children: FakeNode[] = [];
  attrs = new Map<string, string>();
  className = "";
  textContent = "";
  type = "";
  value = "";
  hidden = false;
  disabled = false;
  title = "";
  style: Record<string, string> = {};
  handlers: Record<string, Array<(event?: unknown) => unknown>> = {};
  classList = { toggle() {}, add() {}, remove() {} };

  constructor(tag: string) {
    this.tagName = tag;
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    this.children = this.children.filter((entry) => entry !== child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  addEventListener(name: string, handler: (event?: unknown) => unknown): void {
    this.handlers[name] = [...(this.handlers[name] ?? []), handler];
  }

  click(): void {
    for (const handler of this.handlers["click"] ?? []) handler({ preventDefault() {} });
  }
}

function flatten(node: FakeNode): FakeNode[] {
  const out: FakeNode[] = [];
  const walk = (entry: FakeNode): void => {
    out.push(entry);
    entry.children.forEach(walk);
  };
  walk(node);
  return out;
}

function textOf(node: FakeNode | null | undefined): string {
  if (!node) return "";
  return [node.textContent, ...flatten(node).map((entry) => entry.textContent)].join(" ");
}

function installDom(elements: Record<string, FakeNode>): () => void {
  const global = globalThis as { document?: unknown };
  const saved = global.document;
  global.document = {
    getElementById: (id: string) => elements[id] ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    activeElement: null,
    createElement: (tag: string) => new FakeNode(tag),
  };
  return () => {
    global.document = saved;
  };
}

interface FakeResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

function installFetch(
  handler: (url: string, init?: RequestInit) => FakeResponse,
): { restore: () => void; requests: string[] } {
  const global = globalThis as { fetch?: unknown };
  const saved = global.fetch;
  const requests: string[] = [];
  global.fetch = async (input: string | URL, init?: RequestInit): Promise<FakeResponse> => {
    const url = String(input);
    requests.push(url);
    return handler(url, init);
  };
  return {
    restore: () => {
      global.fetch = saved;
    },
    requests,
  };
}

function jsonResponse(body: unknown, status = 200): FakeResponse {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function jobElements(): Record<string, FakeNode> {
  return {
    "global-jobs-history": new FakeNode("div"),
    "global-jobs-list": new FakeNode("div"),
    "global-jobs-note": new FakeNode("span"),
    "global-job-detail": new FakeNode("div"),
    "global-jobs-refresh": new FakeNode("button"),
  };
}

function evalJobs<T>(names: string[]): T {
  const picks = names.map((name) => `${name}: ${name}`).join(", ");
  const body = `return ${CLIENT_CORE.trim()}\n${CLIENT_JOBS}\nreturn { ${picks} };\n})();`;
  return new Function(body)() as T;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("Inspector job history drawer", () => {
  test("markup renders the job-history hosts inside the global details panel with no Wave copy", () => {
    const html = renderInspectorHtml({ nonce: "nonce-jobs-history" });
    for (const id of [
      "global-job-bar",
      "global-job-details",
      "global-jobs-history",
      "global-jobs-list",
      "global-jobs-note",
      "global-jobs-refresh",
      "global-job-detail",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).not.toContain("Wave ");
  });

  test("renders durable jobs and opens GET /v1/jobs/:id on click", async () => {
    const dom = jobElements();
    dom["global-job-detail"]!.hidden = true;
    const restoreDom = installDom(dom);
    const jobs = [
      {
        jobId: "job_interrupted",
        kind: "ingest",
        status: "interrupted",
        phase: "ingest",
        scopeId: "scope:private",
        createdAt: 1_700_000_000_000,
        error: "daemon restarted",
        durable: true,
        live: false,
      },
      {
        jobId: "job_failed",
        kind: "enrich",
        status: "failed",
        phase: "extract",
        scopeId: "scope:private",
        createdAt: 1_700_000_100_000,
        error: "provider exploded",
        durable: true,
        live: false,
      },
    ];
    const fetchStub = installFetch((url) => {
      if (url === "/v1/jobs?limit=20") {
        return jsonResponse({ success: true, jobs, total: 2, limit: 20, offset: 0 });
      }
      if (url === "/v1/jobs/job_interrupted") {
        return jsonResponse({ success: true, job: jobs[0] });
      }
      return jsonResponse({ success: false, error: "not_found", code: "not_found" }, 404);
    });
    try {
      const api = evalJobs<{
        loadJobsHistory: () => Promise<{ ok?: boolean }>;
        openJobDetail: (id: string) => Promise<unknown>;
        bindJobsHistory: () => void;
      }>(["loadJobsHistory", "openJobDetail", "bindJobsHistory"]);
      api.bindJobsHistory();

      const result = await api.loadJobsHistory();
      expect(result.ok).toBe(true);
      expect(fetchStub.requests).toEqual(["/v1/jobs?limit=20"]);

      const rows = dom["global-jobs-list"]!.children;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.getAttribute("data-job-id")).toBe("job_interrupted");
      expect(rows[0]?.getAttribute("data-status")).toBe("interrupted");
      expect(rows[0]?.getAttribute("data-interrupted")).toBe("true");
      const firstText = textOf(rows[0]);
      expect(firstText).toContain("ingest");
      expect(firstText).toContain("INTERRUPTED");
      expect(firstText).toContain("phase=ingest");
      expect(firstText).toContain("scope:private");
      expect(firstText).toContain("interrupted");
      expect(firstText).toContain("error: daemon restarted");
      const secondText = textOf(rows[1]);
      expect(secondText).toContain("enrich");
      expect(secondText).toContain("FAILED");
      expect(secondText).toContain("phase=extract");
      expect(secondText).toContain("error: provider exploded");
      expect(dom["global-jobs-note"]!.textContent).toBe("2 jobs");

      // Clickable row calls GET /v1/jobs/:id and renders the detail panel.
      rows[0]!.click();
      await flush();
      expect(fetchStub.requests).toContain("/v1/jobs/job_interrupted");
      expect(dom["global-job-detail"]!.hidden).toBe(false);
      const detailText = textOf(dom["global-job-detail"]);
      expect(detailText).toContain("JOB");
      expect(detailText).toContain("job_interrupted");
      expect(detailText).toContain("Kind ingest");
      expect(detailText).toContain("INTERRUPTED");
      expect(detailText).toContain("ingest");
      expect(detailText).toContain("Interrupted");
      expect(detailText).toContain("daemon restarted");
    } finally {
      fetchStub.restore();
      restoreDom();
    }
  });

  test("404 from an older daemon falls back quietly without throwing", async () => {
    const dom = jobElements();
    dom["global-job-detail"]!.hidden = true;
    const restoreDom = installDom(dom);
    const fetchStub = installFetch((url) => {
      if (url.startsWith("/v1/jobs")) {
        return jsonResponse({ success: false, error: "not found", code: "not_found" }, 404);
      }
      return jsonResponse({}, 404);
    });
    try {
      const api = evalJobs<{
        loadJobsHistory: () => Promise<{ ok?: boolean; notSupported?: boolean }>;
      }>(["loadJobsHistory"]);
      const result = await api.loadJobsHistory();
      expect(result.ok).toBe(false);
      expect(result.notSupported).toBe(true);
      expect(dom["global-jobs-note"]!.textContent).toContain("unavailable");
      const listText = textOf(dom["global-jobs-list"]);
      expect(listText).toContain("UNAVAILABLE");
      expect(listText).toContain("OLDER DAEMON");
    } finally {
      fetchStub.restore();
      restoreDom();
    }
  });
});
