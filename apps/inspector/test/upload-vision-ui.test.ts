/**
 * Hermetic tests for Slice 2C of the `/ui` Inspector.
 *
 * Covers the hardened upload surface (individual + folder pickers, `/health`
 * ingest caps as a pre-flight check, a batch failure that no longer stops the
 * remaining batches, live `currentFile`/byte/ETA/warning observability and the
 * Stop control) and the vision surface (the fourth capability light, the
 * `coverage.vision` strip that stays distinct from `graphComplete`, and the
 * scope-level plus per-document caption actions).
 *
 * The shipped client functions are plain JS strings, so they are evaluated in
 * the same closure the browser uses — no daemon, no database, no network.
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_CORE } from "../src/client/core.ts";
import { CLIENT_DOCUMENTS } from "../src/client/documents.ts";

// ---------------------------------------------------------------------------
// minimal DOM
// ---------------------------------------------------------------------------

type Handler = (event?: unknown) => void;

class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  className = "";
  textContent = "";
  type = "";
  value = "";
  checked = false;
  placeholder = "";
  required = false;
  disabled = false;
  title = "";
  hidden = false;
  style: Record<string, string> = {};
  files: unknown[] = [];
  handlers: Record<string, Handler[]> = {};
  classList = {
    add: (): void => undefined,
    remove: (): void => undefined,
    toggle: (): void => undefined,
    contains: () => false,
  };

  constructor(tag: string) {
    this.tagName = tag;
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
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

  closest(): null {
    return null;
  }

  addEventListener(name: string, handler: Handler): void {
    const list = this.handlers[name] ?? [];
    list.push(handler);
    this.handlers[name] = list;
  }

  emit(name: string, extra: Record<string, unknown> = {}): void {
    for (const handler of this.handlers[name] ?? []) handler({ target: this, ...extra });
  }
}

function flatten(node: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (entry: FakeElement): void => {
    out.push(entry);
    entry.children.forEach(walk);
  };
  walk(node);
  return out;
}

function textOf(node: FakeElement | null | undefined): string {
  if (!node) return "";
  return [node.textContent, ...node.children.map((child) => textOf(child))].join(" ");
}

function fakeNode(seed: Partial<FakeElement> = {}): FakeElement {
  return Object.assign(new FakeElement("div"), seed);
}

function installFakeDom(elements: Record<string, FakeElement> = {}): () => void {
  const global = globalThis as { document?: unknown; window?: unknown };
  const savedDocument = global.document;
  const savedWindow = global.window;
  global.document = {
    getElementById: (id: string) => elements[id] ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    activeElement: null,
  };
  global.window = {
    // The client never sleeps in these tests: one explicit poll is enough.
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    sessionStorage: { getItem: () => null, setItem: () => undefined },
    localStorage: { getItem: () => null, setItem: () => undefined },
  };
  return () => {
    global.document = savedDocument;
    global.window = savedWindow;
  };
}

/** Evaluate the exact shipped client functions inside the browser closure. */
function evalDocs<T>(names: string[]): T {
  const picks = [
    ...names,
    "__docFileCount",
    "__docPaths",
    "__skippedFiles",
    "__uploadRunning",
    "__visionVisible",
    "__pollTimer",
  ]
    .map((name) => `${name}: ${name}`)
    .join(", ");
  const factory = new Function(
    `return ${CLIENT_CORE.trim()}\n${CLIENT_DOCUMENTS}\n${DOC_STATE_ACCESSORS}\nreturn { ${picks} };\n})();`,
  );
  return factory() as T;
}

/** Live accessors for closure variables a test has to observe after a reset. */
const DOC_STATE_ACCESSORS = `
  function __docFileCount() { return docFiles.length; }
  function __docPaths() { return docFiles.map(function (entry) { return entry.path; }); }
  function __skippedFiles() { return docSkippedFiles.slice(0); }
  function __uploadRunning() { return docUploadRunning; }
  function __visionVisible() { return docVisionVisible; }
  function __pollTimer() { return docPollTimer; }
`;

function fileOf(name: string, size: number, relativePath?: string): File {
  const file = new File([new Uint8Array(size)], name);
  if (relativePath) {
    Object.defineProperty(file, "webkitRelativePath", { value: relativePath, configurable: true });
  }
  return file;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

interface FetchCall {
  url: string;
  init: { method?: string; body?: unknown };
}

function stubFetch(handler: (call: FetchCall) => Promise<unknown> | unknown): {
  calls: FetchCall[];
  restore: () => void;
} {
  const calls: FetchCall[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = ((url: string, init: { method?: string; body?: unknown } = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return Promise.resolve(handler(call)) as Promise<unknown>;
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = saved;
    },
  };
}

function jsonResponse(body: unknown, ok = true, status = 200): unknown {
  return {
    ok,
    status,
    text: async () => JSON.stringify(body),
  };
}

// ---------------------------------------------------------------------------
// 1. pickers, formats and the pre-flight limit check
// ---------------------------------------------------------------------------

describe("upload pickers and accepted formats", () => {
  test("individual file picker and folder picker are separate and accept XLSX/XML", () => {
    const html = renderInspectorHtml({ nonce: "nonce-upload-offers" });
    const fileInput = /<input id="doc-file-input"[^>]*>/u.exec(html)?.[0] ?? "";
    const folderInput = /<input id="doc-folder-input"[^>]*>/u.exec(html)?.[0] ?? "";
    expect(fileInput).toContain('type="file"');
    expect(fileInput).toContain("multiple");
    // Clicking "Choose files" must let a user pick 1+ files directly.
    expect(fileInput).not.toContain("webkitdirectory");
    expect(folderInput).toContain('type="file" multiple webkitdirectory');
    for (const input of [fileInput, folderInput]) {
      expect(input).toContain('accept="');
      for (const extension of [".xlsx", ".xml", ".docx", ".pdf", ".png", ".gif"]) {
        expect(input).toContain(extension);
      }
    }
    // The hidden legacy ingest input carries the same list.
    const ingestInput = /<input id="ingest-file-input"[^>]*>/u.exec(html)?.[0] ?? "";
    expect(ingestInput).toContain(".xlsx");
    expect(ingestInput).toContain(".xml");

    expect(html).toContain('for="doc-file-input">Choose files<');
    expect(html).toContain('for="doc-folder-input">Choose folder<');
    expect(html).toContain("XLSX · XML");
    expect(html).toContain("Markdown · PDF · DOCX · PPTX · XLSX · XML · HTML · CSV · TXT · PNG · JPEG · WebP · GIF");
  });

  test("both pickers feed the same file list, preserving folder-relative paths", () => {
    const selection = fakeNode();
    const individual = fakeNode({ tagName: "input" });
    const folder = fakeNode({ tagName: "input" });
    const restore = installFakeDom({
      "doc-selection": selection,
      "doc-file-input": individual,
      "doc-folder-input": folder,
      "doc-upload-start": fakeNode({ disabled: true }),
    });
    try {
      const api = evalDocs<{
        bindDocuments(): void;
        __docFileCount(): number;
        __docPaths(): string[];
      }>(["bindDocuments"]);
      api.bindDocuments();

      folder.files = [fileOf("notes.md", 12, "handbook/notes.md")];
      folder.emit("change");
      expect(api.__docFileCount()).toBe(1);
      expect(api.__docPaths()).toEqual(["handbook/notes.md"]);
      expect(selection.textContent).toContain("1 FILE");

      // A second, individual pick replaces the folder selection: no silent mix.
      individual.files = [fileOf("single.txt", 5)];
      individual.emit("change");
      expect(api.__docFileCount()).toBe(1);
      expect(api.__docPaths()).toEqual(["single.txt"]);
      expect(selection.textContent).toContain("1 FILE");
    } finally {
      restore();
    }
  });

  test("the selection summary flags and skips files over the image/document caps", () => {
    const selection = fakeNode();
    const toast = fakeNode();
    const restore = installFakeDom({ "doc-selection": selection, toast, "doc-upload-start": fakeNode({ disabled: true }) });
    try {
      const api = evalDocs<{
        state: { health: unknown };
        docIngestCaps(): { maxFileBytes: number; maxImageBytes: number; maxBatchBytes: number; maxFiles: number };
        docAddFiles(list: unknown[]): void;
        __docFileCount(): number;
        __docPaths(): string[];
        __skippedFiles(): Array<{ name: string; size: number; cap: number }>;
      }>(["state", "docIngestCaps", "docAddFiles"]);

      // Defaults when the daemon reports no caps at all.
      expect(api.docIngestCaps()).toEqual({
        maxFileBytes: 100_000_000,
        maxImageBytes: 10 * 1024 * 1024,
        maxBatchBytes: 250 * 1024 * 1024,
        maxFiles: 2_000,
      });

      api.state.health = {
        ingest: { maxFileBytes: 4_096, maxImageBytes: 1_024, maxBatchBytes: 8_192, maxFiles: 3 },
      };
      api.docAddFiles([
        fileOf("small.md", 40),
        fileOf("huge.png", 2048),
        fileOf("huge.pdf", 5000),
        fileOf("small-2.md", 10),
      ]);
      // Two files fit, the oversized raster and document are skipped by cap.
      expect(api.__docPaths()).toEqual(["small.md", "small-2.md"]);
      const skipped = api.__skippedFiles();
      expect(skipped.map((entry) => entry.name)).toEqual(["huge.png", "huge.pdf"]);
      expect(skipped.map((entry) => entry.cap)).toEqual([1_024, 4_096]);
      expect(selection.textContent).toContain("2 FILES");
      expect(selection.textContent).toContain("2 SKIPPED OVER LIMIT");
      expect(selection.textContent).toContain("huge.png (2.0 KB > 1.0 KB)");
      expect(toast.textContent).toContain("SKIPPED OVER LIMIT");

      // The file-count cap is honoured too, without inventing a batch failure.
      api.docAddFiles([fileOf("extra-1.md", 5), fileOf("extra-2.md", 5)]);
      expect(api.__docFileCount()).toBe(3);
      expect(toast.textContent).toContain("MAX 3 FILES");
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. batch loop resilience and the Stop control
// ---------------------------------------------------------------------------

describe("multi-batch upload", () => {
  function uploadDom(): Record<string, FakeElement> {
    return {
      "doc-selection": fakeNode(),
      "doc-progress": fakeNode({ attrs: new Map() }),
      "doc-progress-bar": fakeNode(),
      "doc-progress-label": fakeNode(),
      "doc-upload-start": fakeNode({ disabled: true }),
      "doc-upload-stop": fakeNode({ hidden: true }),
      "doc-upload-result": fakeNode(),
      toast: fakeNode(),
    };
  }

  test("one rejected batch does not stop the remaining batches", async () => {
    const dom = uploadDom();
    const restore = installFakeDom(dom);
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/ingest/batch") return jsonResponse({ error: "payload too large" }, false, 413);
      return jsonResponse({});
    });
    try {
      const api = evalDocs<{
        state: { health: unknown };
        docAddFiles(list: unknown[]): void;
        docStartUpload(): void;
      }>(["state", "docAddFiles", "docStartUpload"]);

      // Tiny daemon batch cap → every file becomes its own batch.
      api.state.health = {
        ingest: { maxFileBytes: 100_000_000, maxImageBytes: 10 * 1024 * 1024, maxBatchBytes: 10, maxFiles: 2_000 },
      };
      api.docAddFiles([fileOf("a.md", 2048), fileOf("b.md", 2048), fileOf("c.md", 2048)]);

      let batchCalls = 0;
      stubbed.calls.length = 0;
      const savedFetchHandler = globalThis.fetch;
      globalThis.fetch = ((url: string, init: { method?: string; body?: unknown } = {}) => {
        const call = { url: String(url), init };
        stubbed.calls.push(call);
        if (call.url === "/v1/ingest/batch") {
          batchCalls += 1;
          // Batch 1 always rejects; batches 2 and 3 are accepted.
          if (batchCalls === 1) return Promise.resolve(jsonResponse({ error: "payload too large" }, false, 413));
          return Promise.resolve(jsonResponse({ jobId: "job_" + batchCalls }));
        }
        if (call.url.startsWith("/v1/ingest/status?")) {
          return Promise.resolve(
            jsonResponse({ status: "completed", processedFiles: 1, totalFiles: 1, evidenceCount: 2, failedFiles: 0, bytes: 2048, processedBytes: 2048 }),
          );
        }
        return Promise.resolve(jsonResponse({}));
      }) as unknown as typeof fetch;

      try {
        api.docStartUpload();
        await tick();
        await tick();

        // All three batches were submitted, the queue never stopped on batch 1.
        expect(batchCalls).toBe(3);
        const statusCalls = stubbed.calls.filter((call) => call.url.startsWith("/v1/ingest/status?"));
        expect(statusCalls.map((call) => call.url)).toEqual([
          "/v1/ingest/status?jobId=job_2",
          "/v1/ingest/status?jobId=job_3",
        ]);
        // The throughput survives: accepted batches still count their evidence.
        expect(textOf(dom["doc-upload-result"])).toContain("4");
        expect(textOf(dom["doc-upload-result"])).toContain("1 FAILED");
        expect(textOf(dom["doc-upload-result"])).toContain("payload too large");
        expect(dom["toast"]?.textContent).toContain("UPLOAD COMPLETE");
        expect(dom["doc-upload-stop"]?.hidden).toBe(true);
      } finally {
        globalThis.fetch = savedFetchHandler;
      }
    } finally {
      stubbed.restore();
      restore();
    }
  });

  test("dedupeByContent is opt-in and Stop aborts the named job", async () => {
    const dom = uploadDom();
    dom["doc-dedupe-content"] = fakeNode({ checked: true });
    const restore = installFakeDom(dom);
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/ingest/batch") return jsonResponse({ jobId: "job_1" });
      // The status poll hangs, so the upload is still "in flight" for Stop.
      if (call.url.startsWith("/v1/ingest/status?")) return new Promise(() => undefined);
      return jsonResponse({ success: true, aborted: true });
    });
    try {
      const api = evalDocs<{
        state: { health: unknown };
        docAddFiles(list: unknown[]): void;
        docStartUpload(): void;
        docStopUpload(): void;
        __uploadRunning(): boolean;
        __pollTimer(): number;
      }>(["state", "docAddFiles", "docStartUpload", "docStopUpload"]);
      api.state.health = {
        ingest: { maxFileBytes: 100_000_000, maxImageBytes: 10 * 1024 * 1024, maxBatchBytes: 1_000, maxFiles: 2_000 },
      };
      api.docAddFiles([fileOf("a.md", 2048), fileOf("b.md", 2048)]);

      api.docStartUpload();
      await tick();
      expect(api.__uploadRunning()).toBe(true);
      expect(api.__pollTimer()).not.toBe(0);
      expect(dom["doc-upload-stop"]?.hidden).toBe(false);

      const batch = stubbed.calls.find((call) => call.url === "/v1/ingest/batch");
      const form = batch?.init.body as FormData;
      expect(form.get("scopeId")).toBe("scope:private");
      expect(form.get("dedupeByContent")).toBe("true");

      const batchesBefore = stubbed.calls.filter((call) => call.url === "/v1/ingest/batch").length;
      api.docStopUpload();
      await tick();

      expect(stubbed.calls.filter((call) => call.url === "/v1/ingest/batch").length).toBe(batchesBefore);
      const abort = stubbed.calls.find((call) => call.url === "/v1/ingest/abort");
      expect(abort).toBeDefined();
      expect(abort?.init.method).toBe("POST");
      expect(JSON.parse(String(abort?.init.body))).toEqual({ scopeId: "scope:private", jobId: "job_1" });
      expect(dom["doc-upload-stop"]?.hidden).toBe(true);
      expect(api.__uploadRunning()).toBe(false);
      // The poll interval is released the moment the abort answers…
      expect(api.__pollTimer()).toBe(0);
      // …and a user-stopped batch is never reported as a failed one.
      const result = textOf(dom["doc-upload-result"]);
      expect(result).toContain("STOPPED");
      expect(result).toContain("by operator — committed batches kept");
      expect(result).not.toContain("FAILED FILES");
      expect(result).not.toContain("BATCH 1/2 · 1 FILES");
      expect(result).toContain("FAILED 0");
      expect(dom["toast"]?.textContent).toContain("FURTHER BATCHES STOPPED");
    } finally {
      stubbed.restore();
      restore();
    }
  });

  test("the upload guard names the daemon's own maxFiles cap", async () => {
    const dom = uploadDom();
    const restore = installFakeDom(dom);
    const stubbed = stubFetch(() => jsonResponse({}));
    try {
      const api = evalDocs<{
        state: { health: unknown };
        docAddFiles(list: unknown[]): void;
        docStartUpload(): void;
      }>(["state", "docAddFiles", "docStartUpload"]);
      // Selected while the cap was generous, then the daemon's real cap wins.
      api.docAddFiles([fileOf("a.md", 8), fileOf("b.md", 8)]);
      api.state.health = { ingest: { maxFileBytes: 100_000_000, maxImageBytes: 10 * 1024 * 1024, maxBatchBytes: 250_000_000, maxFiles: 1 } };
      api.docStartUpload();
      await tick();
      expect(dom["toast"]?.textContent).toBe("MAX 1 FILES PER UPLOAD · SELECT A SMALLER BATCH");
      expect(stubbed.calls).toHaveLength(0);
    } finally {
      stubbed.restore();
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. live observability (currentFile, bytes, ETA, warnings) — textContent only
// ---------------------------------------------------------------------------

describe("live ingest observability", () => {
  test("docRenderJob renders currentFile, bytes, ETA and warningFiles as text", () => {
    const label = fakeNode();
    const track = fakeNode();
    const bar = fakeNode();
    const restore = installFakeDom({
      "doc-progress": track,
      "doc-progress-bar": bar,
      "doc-progress-label": label,
    });
    try {
      const api = evalDocs<{ docRenderJob(job: unknown): void }>(["docRenderJob"]);
      api.docRenderJob({
        status: "running",
        processedFiles: 2,
        totalFiles: 5,
        evidenceCount: 9,
        failedFiles: 1,
        currentFile: '<img src=x onerror="alert(1)">.pdf',
        processedBytes: 1048576,
        bytes: 4194304,
        etaMs: 65000,
        warningFiles: 2,
        duplicateFiles: 1,
      });
      // The hostile filename is preserved verbatim and only ever used as text.
      expect(label.textContent).toContain('<img src=x onerror="alert(1)">.pdf');
      expect(label.textContent).toContain("2/5 FILES");
      expect(label.textContent).toContain("1.0 MB / 4.0 MB");
      expect(label.textContent).toContain("ETA 1m 05s");
      expect(label.textContent).toContain("2 WARNINGS");
      expect(label.textContent).toContain("1 DUPLICATE");
      expect(track.getAttribute("aria-valuenow")).toBe("40");
      expect(bar.style.width).toBe("40%");

      // Control characters and a missing ETA never produce noise.
      api.docRenderJob({
        status: "completed",
        processedFiles: 5,
        totalFiles: 5,
        currentFile: "bad\u0000name\u001f.md",
        processedBytes: 0,
        bytes: 0,
        etaMs: -5,
        warningFiles: 0,
      });
      expect(label.textContent).toContain("COMPLETED · 5/5 FILES");
      expect(label.textContent).not.toContain("\u0000");
      expect(label.textContent).not.toContain("badname.md");
      expect(label.textContent).not.toContain("ETA");
      expect(label.textContent).not.toContain("WARNING");
    } finally {
      restore();
    }
  });

  test("per-file warnings and failures are surfaced after the upload settles", async () => {
    const dom = {
      "doc-selection": fakeNode(),
      "doc-progress": fakeNode(),
      "doc-progress-bar": fakeNode(),
      "doc-progress-label": fakeNode(),
      "doc-upload-start": fakeNode({ disabled: true }),
      "doc-upload-stop": fakeNode({ hidden: true }),
      "doc-upload-result": fakeNode(),
      toast: fakeNode(),
    };
    const restore = installFakeDom(dom);
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/ingest/batch") return jsonResponse({ jobId: "job_w" });
      if (call.url.startsWith("/v1/ingest/status?")) {
        return jsonResponse({
          status: "completed",
          processedFiles: 2,
          totalFiles: 2,
          evidenceCount: 2,
          failedFiles: 1,
          warningFiles: 1,
          items: [
            {
              filename: '<b>scan.pdf</b>',
              evidenceIds: ["ev_1"],
              evidenceCount: 1,
              hasMedia: false,
              warnings: ["scanned PDF — no text layer, needs OCR"],
            },
          ],
          errors: [{ filename: "broken.docx", message: "unsupported container" }],
        });
      }
      return jsonResponse({});
    });
    try {
      const api = evalDocs<{ docAddFiles(list: unknown[]): void; docStartUpload(): void }>([
        "docAddFiles",
        "docStartUpload",
      ]);
      api.docAddFiles([fileOf("scan.pdf", 64), fileOf("broken.docx", 32)]);
      api.docStartUpload();
      await tick();
      await tick();

      const result = dom["doc-upload-result"];
      const text = textOf(result);
      expect(text).toContain("WARNINGS · 1 FILE");
      expect(text).toContain("scanned PDF — no text layer, needs OCR");
      expect(text).toContain("<b>scan.pdf</b>");
      expect(text).toContain("FAILED FILES · 1");
      expect(text).toContain("unsupported container");
      // Nothing is assigned as markup anywhere in the shipped bundle.
      expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");
    } finally {
      stubbed.restore();
      restore();
    }
  });

  test("reconciliation counters and typed PDF error codes render as text", async () => {
    const dom = {
      "doc-selection": fakeNode(),
      "doc-progress": fakeNode(),
      "doc-progress-bar": fakeNode(),
      "doc-progress-label": fakeNode(),
      "doc-upload-start": fakeNode({ disabled: true }),
      "doc-upload-stop": fakeNode({ hidden: true }),
      "doc-upload-result": fakeNode(),
      toast: fakeNode(),
    };
    const restore = installFakeDom(dom);
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/ingest/batch") return jsonResponse({ jobId: "job_reconcile" });
      if (call.url.startsWith("/v1/ingest/status?")) {
        return jsonResponse({
          status: "completed",
          processedFiles: 2,
          totalFiles: 2,
          evidenceCount: 1,
          failedFiles: 1,
          // Idempotent re-ingest: one file reconciled, three images attached
          // under the already-active parent document.
          updatedFiles: 2,
          mediaAttached: 3,
          items: [
            {
              filename: "atlas.pdf",
              sourceUri: "upload://atlas.pdf",
              evidenceIds: ["ev_new"],
              evidenceCount: 1,
              hasMedia: true,
              updated: true,
              mediaAttached: 3,
            },
          ],
          errors: [
            {
              filename: "scan.pdf",
              message: "no readable text layer after pdftotext",
              code: "pdf.no_extractable_text",
            },
          ],
        });
      }
      return jsonResponse({});
    });
    try {
      const api = evalDocs<{
        docAddFiles(list: unknown[]): void;
        docStartUpload(): void;
        docRenderJob(job: unknown): void;
      }>(["docAddFiles", "docStartUpload", "docRenderJob"]);
      api.docAddFiles([fileOf("atlas.pdf", 64), fileOf("scan.pdf", 64)]);
      api.docStartUpload();
      await tick();
      await tick();

      // The live progress line names the reconciliation counters too.
      api.docRenderJob({
        status: "running",
        processedFiles: 2,
        totalFiles: 5,
        updatedFiles: 2,
        mediaAttached: 3,
      });
      const label = dom["doc-progress-label"]?.textContent ?? "";
      expect(label).toContain("2 UPDATED");
      expect(label).toContain("3 IMAGES REGISTERED");
      expect(label).not.toContain("undefined");

      // The completion summary surfaces them as their own rows…
      const text = textOf(dom["doc-upload-result"]);
      expect(text).toContain("UPDATED");
      expect(text).toContain("2 RECONCILED");
      expect(text).toContain("IMAGES REGISTERED");
      // …and the typed code is rendered next to the human message.
      expect(text).toContain("[pdf.no_extractable_text]");
      expect(text).toContain("no readable text layer after pdftotext");
      // textContent only: no markup assignment anywhere in the client bundle.
      expect(CLIENT_DOCUMENTS).not.toContain(".innerHTML");
      expect(text).not.toContain("<b>");
    } finally {
      stubbed.restore();
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. the fourth capability light
// ---------------------------------------------------------------------------

describe("vision capability light", () => {
  function lightDom(): Record<string, FakeElement> {
    return {
      "cap-vision": fakeNode(),
      "cap-vision-mode": fakeNode({ hidden: true }),
      "light-rerank": fakeNode(),
      "light-rerank-mode": fakeNode(),
      "light-embeddings": fakeNode(),
      "light-llm": fakeNode(),
      "light-llm-mode": fakeNode(),
      "stack-tier-title": fakeNode(),
      "stack-models-summary": fakeNode(),
      "stack-enrich-concurrency": fakeNode(),
    };
  }

  test("renders dedicated, fallback and off states cleanly", () => {
    const dom = lightDom();
    const restore = installFakeDom(dom);
    try {
      const api = evalDocs<{ renderStackLights(snapshot: unknown): unknown }>(["renderStackLights"]);

      api.renderStackLights({
        rerank: { active: false, mode: "off", model: "" },
        embeddings: { active: true, model: "text-embedding-3-small", backfillRunning: false },
        llm: { active: true, model: "qwen2.5-7b", concurrency: 4, enrich: null },
        vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", concurrency: 2, reason: "" },
      });
      expect(dom["cap-vision"]?.getAttribute("data-active")).toBe("true");
      expect(dom["cap-vision"]?.getAttribute("data-mode")).toBe("dedicated");
      expect(dom["cap-vision-mode"]?.textContent).toBe("dedicated (qwen2-vl-7b)");
      expect(dom["cap-vision-mode"]?.hidden).toBe(false);
      expect(dom["cap-vision"]?.getAttribute("title")).toBe("Vision · dedicated (qwen2-vl-7b)");

      api.renderStackLights({
        rerank: { active: false, mode: "off", model: "" },
        embeddings: { active: false, model: "", backfillRunning: false },
        llm: { active: false, model: "", concurrency: 0, enrich: null },
        vision: { active: true, mode: "fallback", model: "gpt-4o-mini", concurrency: 1, reason: "" },
      });
      expect(dom["cap-vision"]?.getAttribute("data-active")).toBe("true");
      expect(dom["cap-vision"]?.getAttribute("data-mode")).toBe("fallback");
      expect(dom["cap-vision-mode"]?.textContent).toBe("fallback (gpt-4o-mini)");
      expect(dom["cap-vision"]?.getAttribute("title")).toBe("Vision · fallback (gpt-4o-mini)");

      api.renderStackLights({
        rerank: { active: false, mode: "off", model: "" },
        embeddings: { active: false, model: "", backfillRunning: false },
        llm: { active: false, model: "", concurrency: 0, enrich: null },
        vision: { active: false, mode: "off", model: "", concurrency: 0, reason: "vision_unavailable" },
      });
      expect(dom["cap-vision"]?.getAttribute("data-active")).toBe("false");
      expect(dom["cap-vision"]?.getAttribute("data-mode")).toBe("off");
      expect(dom["cap-vision-mode"]?.textContent).toBe("off (vision_unavailable)");
      expect(dom["cap-vision"]?.getAttribute("title")).toBe("Vision · off (vision_unavailable)");

      // A daemon without the vision layer is off, never a guessed "active".
      api.renderStackLights({
        rerank: { active: false, mode: "off", model: "" },
        embeddings: { active: false, model: "", backfillRunning: false },
        llm: { active: false, model: "", concurrency: 0, enrich: null },
      });
      expect(dom["cap-vision"]?.getAttribute("data-active")).toBe("false");
      expect(dom["cap-vision-mode"]?.textContent).toBe("off (vision_unconfigured)");
    } finally {
      restore();
    }
  });

  test("capabilitySnapshot normalizes /health.capabilities.vision without guessing", () => {
    const restore = installFakeDom();
    try {
      const core = evalDocs<{
        capabilitySnapshot(payload: unknown): {
          vision: { active: boolean; mode: string; model: string; concurrency: number; reason: string };
        };
      }>(["capabilitySnapshot"]);

      expect(core.capabilitySnapshot({}).vision).toEqual({
        active: false,
        mode: "off",
        model: "",
        concurrency: 0,
        reason: "vision_unconfigured",
      });
      const dedicated = core.capabilitySnapshot({
        capabilities: { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", concurrency: 3 } },
      });
      expect(dedicated.vision.active).toBe(true);
      expect(dedicated.vision.mode).toBe("dedicated");
      expect(dedicated.vision.concurrency).toBe(3);
      expect(core.capabilitySnapshot({ capabilities: { vision: { active: false, reason: "vision_unavailable" } } }).vision.reason).toBe(
        "vision_unavailable",
      );
    } finally {
      restore();
    }
  });

  test("the rendered light row lives in the header stack indicator", () => {
    const html = renderInspectorHtml({ nonce: "nonce-cap-vision" });
    expect(html).toContain('<span class="light" id="cap-vision" data-active="false" data-mode="off"');
    expect(html).toContain('id="cap-vision-mode"');
    const lights = html.indexOf('id="stack-lights"');
    const vision = html.indexOf('id="cap-vision"');
    expect(vision).toBeGreaterThan(lights);
    expect(vision).toBeLessThan(html.indexOf("</header>"));
  });
});

// ---------------------------------------------------------------------------
// 5. coverage.vision strip, caption actions, Stop
// ---------------------------------------------------------------------------

describe("image coverage and caption actions", () => {
  function coverageDom(): Record<string, FakeElement> {
    return {
      "docs-coverage-banner": fakeNode(),
      "docs-coverage-title": fakeNode(),
      "docs-coverage-hint": fakeNode(),
      "docs-coverage-percent": fakeNode(),
      "docs-coverage-bar": fakeNode(),
      "docs-coverage-bar-fill": fakeNode(),
      "docs-close-gaps-btn": fakeNode({ hidden: true }),
      "docs-reembed-btn": fakeNode({ hidden: true }),
      "docs-vision-coverage": fakeNode({ hidden: true }),
      "docs-vision-coverage-title": fakeNode(),
      "docs-vision-coverage-hint": fakeNode(),
      "docs-vision-coverage-percent": fakeNode(),
      "doc-vision-start": fakeNode({ hidden: true }),
      "doc-vision-retry-failed": fakeNode({ hidden: true }),
      "doc-vision-stop": fakeNode({ hidden: true }),
      "doc-upload-start": fakeNode({ disabled: true }),
      toast: fakeNode(),
    };
  }

  const visionPending = {
    documentsWithImages: 2,
    imagesTotal: 8,
    imagesCaptioned: 3,
    imagesSkippedLowSignal: 1,
    imagesFailed: 1,
    imagesPending: 4,
    visionComplete: false,
  };

  test("image coverage renders separately from graphComplete", () => {
    const dom = coverageDom();
    const restore = installFakeDom(dom);
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown, error?: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = {
        llm: { active: true },
        embeddings: { active: true },
        vision: { active: true, mode: "fallback", model: "gpt-4o-mini", reason: "" },
      };

      api.renderDocsCoverage({
        totalDocuments: 2,
        tierDDocuments: 1,
        embeddedDocuments: 1,
        unenrichedDocuments: 1,
        totalChunks: 4,
        enrichedChunks: 2,
        graphComplete: false,
        vision: visionPending,
      });

      // Text Tier D statement unchanged…
      expect(dom["docs-coverage-title"]?.textContent).toBe("1 / 2 docs enriched · 1 pending");
      // …and the image statement is its own line, never folded into it.
      expect(dom["docs-vision-coverage"]?.hidden).toBe(false);
      expect(dom["docs-vision-coverage-title"]?.textContent).toBe("Images: 3/8 captioned · 4 pending · 1 failed");
      expect(dom["docs-vision-coverage-hint"]?.textContent).toContain("image coverage is separate from text Tier D (text gaps)");
      expect(dom["docs-vision-coverage-hint"]?.textContent).toContain("2 documents with images");
      expect(dom["docs-vision-coverage-hint"]?.textContent).toContain("1 failed");
      expect(dom["docs-vision-coverage-percent"]?.textContent).toBe("50%");
      expect(dom["doc-vision-start"]?.hidden).toBe(false);
      expect(dom["doc-vision-start"]?.disabled).toBe(false);
      expect(dom["doc-vision-start"]?.getAttribute("data-requires-write")).toBe("self");
      expect(dom["doc-vision-start"]?.textContent).toBe("Caption images");

      // A text-complete scope with pending images stays two distinct truths.
      api.renderDocsCoverage({
        totalDocuments: 2,
        tierDDocuments: 2,
        unenrichedDocuments: 0,
        totalChunks: 4,
        enrichedChunks: 4,
        graphComplete: true,
        vision: visionPending,
      });
      expect(dom["docs-coverage-title"]?.textContent).toBe("2 docs · 100% Tier D");
      expect(dom["docs-vision-coverage-title"]?.textContent).toBe("Images: 3/8 captioned · 4 pending · 1 failed");
      expect(dom["docs-vision-coverage-hint"]?.textContent).toContain("(text complete)");

      // Vision complete but text still gapped: the reverse case is just as clear.
      api.renderDocsCoverage({
        totalDocuments: 2,
        tierDDocuments: 1,
        embeddedDocuments: 1,
        unenrichedDocuments: 1,
        totalChunks: 4,
        enrichedChunks: 2,
        graphComplete: false,
        vision: { ...visionPending, imagesCaptioned: 7, imagesSkippedLowSignal: 1, imagesFailed: 0, imagesPending: 0, visionComplete: true },
      });
      expect(dom["docs-vision-coverage-title"]?.textContent).toBe("Images: 7/8 captioned · vision complete");
      expect(dom["docs-coverage-title"]?.textContent).toBe("1 / 2 docs enriched · 1 pending");
      expect(dom["docs-vision-coverage"]?.getAttribute("data-state")).toBe("complete");

      // No images in the scope: the strip disappears instead of showing zeros.
      api.renderDocsCoverage({ totalDocuments: 2, tierDDocuments: 2, unenrichedDocuments: 0, totalChunks: 1, enrichedChunks: 1 });
      expect(dom["docs-vision-coverage"]?.hidden).toBe(true);
      expect(dom["docs-vision-coverage"]?.getAttribute("data-state")).toBe("unknown");
      expect(dom["doc-vision-start"]?.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  test("vision off disables the caption action with the exact reason", () => {
    const dom = coverageDom();
    const restore = installFakeDom(dom);
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = { vision: { active: false, mode: "off", reason: "vision_unavailable" } };
      api.renderDocsCoverage({ totalDocuments: 1, tierDDocuments: 1, unenrichedDocuments: 0, totalChunks: 1, enrichedChunks: 1, vision: visionPending });
      expect(dom["doc-vision-start"]?.hidden).toBe(false);
      expect(dom["doc-vision-start"]?.disabled).toBe(true);
      expect(dom["doc-vision-start"]?.title).toBe(
        "Vision is off (vision_unavailable) — configure a vision-capable model to caption images.",
      );
    } finally {
      restore();
    }
  });

  test("failed-only vision coverage renders as gaps, reports failed and gates Retry failed by write capability", () => {
    const dom = coverageDom();
    dom["api-key-input"] = fakeNode({ tagName: "input", value: "cortex_rw_demo" });
    const restore = installFakeDom(dom);
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", reason: "" } };
      api.renderDocsCoverage({
        totalDocuments: 3,
        tierDDocuments: 3,
        unenrichedDocuments: 0,
        totalChunks: 3,
        enrichedChunks: 3,
        graphComplete: true,
        vision: {
          documentsWithImages: 3,
          imagesTotal: 191,
          imagesCaptioned: 0,
          imagesSkippedLowSignal: 0,
          imagesFailed: 191,
          imagesPending: 0,
          visionComplete: false,
        },
      });

      expect(dom["docs-vision-coverage"]?.getAttribute("data-state")).toBe("gaps");
      expect(dom["docs-vision-coverage-percent"]?.getAttribute("data-state")).toBe("gaps");
      expect(dom["docs-vision-coverage-title"]?.textContent).toBe("Images: 0/191 captioned · 191 failed");
      expect(dom["docs-vision-coverage-title"]?.textContent).not.toContain("0 pending");
      expect(dom["doc-vision-start"]?.hidden).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.hidden).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.disabled).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.textContent).toBe("Retry 191 failed");
      expect(dom["doc-vision-retry-failed"]?.title).toBe(
        "Retry the 191 failed image(s) in this scope without re-captioning completed ones.",
      );

      // A read-only viewer never sees the mutating retry action.
      dom["api-key-input"].value = "cortex_ro_demo";
      api.renderDocsCoverage({
        totalDocuments: 3,
        tierDDocuments: 3,
        unenrichedDocuments: 0,
        totalChunks: 3,
        enrichedChunks: 3,
        vision: {
          documentsWithImages: 3,
          imagesTotal: 191,
          imagesCaptioned: 0,
          imagesSkippedLowSignal: 0,
          imagesFailed: 191,
          imagesPending: 0,
          visionComplete: false,
        },
      });
      expect(dom["docs-vision-coverage"]?.getAttribute("data-state")).toBe("gaps");
      expect(dom["doc-vision-retry-failed"]?.hidden).toBe(true);
      expect(dom["doc-vision-retry-failed"]?.disabled).toBe(true);
    } finally {
      restore();
    }
  });

  test("Retry failed posts retryFailed: true while Caption images keeps the plain scope request", async () => {
    const dom = coverageDom();
    dom["api-key-input"] = fakeNode({ tagName: "input", value: "cortex_rw_demo" });
    const restore = installFakeDom(dom);
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/vision") return jsonResponse({ jobId: "vis_1", status: "running" });
      if (call.url.startsWith("/v1/vision/status?")) {
        return jsonResponse({ status: "running", imagesTotal: 8, imagesCaptioned: 5, imagesPending: 3, imagesFailed: 0 });
      }
      return jsonResponse({});
    });
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        bindDocuments(): void;
        renderDocsCoverage(coverage: unknown): void;
        docStopVision(): void;
      }>(["state", "bindDocuments", "renderDocsCoverage", "docStopVision"]);
      api.state.capabilities = { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", reason: "" } };
      api.renderDocsCoverage({
        totalDocuments: 1,
        tierDDocuments: 1,
        unenrichedDocuments: 0,
        totalChunks: 1,
        enrichedChunks: 1,
        vision: visionPending,
      });
      api.bindDocuments();
      await tick();
      stubbed.calls.length = 0;

      dom["doc-vision-retry-failed"]?.emit("click");
      await tick();
      const retryStart = stubbed.calls.find((call) => call.url === "/v1/vision");
      expect(retryStart).toBeDefined();
      expect(JSON.parse(String(retryStart?.init.body))).toEqual({ scopeId: "scope:private", retryFailed: true });

      api.docStopVision();
      await tick();
      stubbed.calls.length = 0;

      dom["doc-vision-start"]?.emit("click");
      await tick();
      const plainStart = stubbed.calls.find((call) => call.url === "/v1/vision");
      expect(plainStart).toBeDefined();
      expect(JSON.parse(String(plainStart?.init.body))).toEqual({ scopeId: "scope:private" });
      expect(JSON.parse(String(plainStart?.init.body))).not.toHaveProperty("retryFailed");
    } finally {
      stubbed.restore();
      restore();
    }
  });

  test("Retry failed stays hidden when there are zero failed images", () => {
    const dom = coverageDom();
    dom["api-key-input"] = fakeNode({ tagName: "input", value: "cortex_rw_demo" });
    const restore = installFakeDom(dom);
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", reason: "" } };
      api.renderDocsCoverage({
        totalDocuments: 2,
        tierDDocuments: 2,
        unenrichedDocuments: 0,
        totalChunks: 2,
        enrichedChunks: 2,
        vision: { ...visionPending, imagesFailed: 0 },
      });
      expect(dom["docs-vision-coverage-title"]?.textContent).toBe("Images: 3/8 captioned · 4 pending");
      expect(dom["doc-vision-retry-failed"]?.hidden).toBe(true);
      expect(dom["doc-vision-retry-failed"]?.disabled).toBe(false);
    } finally {
      restore();
    }
  });

  test("Caption images posts /v1/vision, polls /v1/vision/status and stops via /v1/vision/abort", async () => {
    const dom = coverageDom();
    const restore = installFakeDom(dom);
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/vision") return jsonResponse({ jobId: "vis_1", status: "running" });
      if (call.url.startsWith("/v1/vision/status?")) {
        return jsonResponse({
          status: "running",
          imagesTotal: 8,
          imagesCaptioned: 5,
          imagesPending: 3,
          imagesFailed: 0,
          cacheHits: 2,
        });
      }
      if (call.url === "/v1/vision/abort") return jsonResponse({ success: true, aborted: true });
      return jsonResponse({});
    });
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
        docStartVision(): Promise<unknown>;
        docStopVision(): void;
      }>(["state", "renderDocsCoverage", "docStartVision", "docStopVision"]);
      api.state.capabilities = { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", reason: "" } };
      api.renderDocsCoverage({ totalDocuments: 1, tierDDocuments: 1, unenrichedDocuments: 0, totalChunks: 1, enrichedChunks: 1, vision: visionPending });

      await api.docStartVision();
      await tick();

      const start = stubbed.calls.find((call) => call.url === "/v1/vision");
      expect(start).toBeDefined();
      expect(JSON.parse(String(start?.init.body))).toEqual({ scopeId: "scope:private" });
      const status = stubbed.calls.find((call) => call.url.startsWith("/v1/vision/status?"));
      expect(status?.url).toBe("/v1/vision/status?scope=scope%3Aprivate&jobId=vis_1");
      expect(dom["docs-vision-coverage-hint"]?.textContent).toContain("5/8");
      expect(dom["docs-vision-coverage-hint"]?.textContent).toContain("2 cache hits");
      expect(dom["doc-vision-stop"]?.hidden).toBe(false);
      expect(dom["doc-vision-start"]?.disabled).toBe(true);
      expect(dom["doc-vision-start"]?.textContent).toBe("Captioning images…");

      api.docStopVision();
      await tick();
      const abort = stubbed.calls.find((call) => call.url === "/v1/vision/abort");
      expect(abort?.init.method).toBe("POST");
      expect(JSON.parse(String(abort?.init.body))).toEqual({ scopeId: "scope:private", jobId: "vis_1" });
      expect(dom["doc-vision-stop"]?.hidden).toBe(true);
    } finally {
      stubbed.restore();
      restore();
    }
  });

  test("a read-only key keeps the per-document Caption action disabled", async () => {
    const tableHost = fakeNode();
    const apiKey = fakeNode({ tagName: "input", value: "cortex_ro_demo" });
    const created: FakeElement[] = [];
    const restore = installFakeDom({
      "docs-table-host": tableHost,
      "api-key-input": apiKey,
      toast: fakeNode(),
    });
    const savedCreate = (globalThis as unknown as { document: { createElement: (tag: string) => FakeElement } })
      .document.createElement;
    (globalThis as unknown as { document: { createElement: (tag: string) => FakeElement } }).document.createElement = (
      tag: string,
    ) => {
      const node = new FakeElement(tag);
      created.push(node);
      return node;
    };
    const stubbed = stubFetch(() =>
      jsonResponse({
        success: true,
        total: 1,
        documents: [
          {
            sourceUri: "upload://scan.pdf",
            filename: "scan.pdf",
            chunkCount: 1,
            enrichedChunks: 1,
            enrichmentStatus: "tier_d",
            vision: { imagesTotal: 4, imagesCaptioned: 1, imagesSkippedLowSignal: 0, imagesFailed: 0 },
          },
        ],
        coverage: { totalDocuments: 1, tierDDocuments: 1, unenrichedDocuments: 0, totalChunks: 1, enrichedChunks: 1 },
      }),
    );
    try {
      const api = evalDocs<{
        state: { capabilities: unknown; health: unknown };
        applyWriteCapability(): boolean;
        loadDocuments(offset?: number): Promise<unknown>;
      }>(["state", "applyWriteCapability", "loadDocuments"]);
      api.state.health = { apiKeyRequired: false };
      api.state.capabilities = { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", reason: "" } };
      expect(api.applyWriteCapability()).toBe(false);

      await api.loadDocuments(0);
      const captionButtons = () =>
        created.filter((node) => node.tagName === "button" && node.textContent === "Caption");
      const readOnlyCaption = captionButtons().at(-1);
      expect(readOnlyCaption).toBeDefined();
      // gateWriteControl() hid + disabled it; the vision gate must not undo that.
      expect(readOnlyCaption?.disabled).toBe(true);
      expect(readOnlyCaption?.hidden).toBe(true);
      expect(readOnlyCaption?.getAttribute("data-requires-write")).toBe("true");

      // A writable key gets the same action enabled: the guard is not over-broad.
      apiKey.value = "cortex_rw_demo";
      expect(api.applyWriteCapability()).toBe(true);
      await api.loadDocuments(0);
      const writableCaption = captionButtons().at(-1);
      expect(writableCaption).toBeDefined();
      expect(writableCaption?.disabled).toBe(false);
      expect(writableCaption?.hidden).toBe(false);
    } finally {
      (
        globalThis as unknown as { document: { createElement: (tag: string) => FakeElement } }
      ).document.createElement = savedCreate;
      stubbed.restore();
      restore();
    }
  });

  test("a per-document Caption action scopes the job to that source uri", async () => {
    const restore = installFakeDom({ toast: fakeNode() });
    const stubbed = stubFetch((call) => {
      if (call.url === "/v1/vision") return jsonResponse({ jobId: "vis_doc" });
      if (call.url.startsWith("/v1/vision/status?")) return jsonResponse({ status: "completed", imagesTotal: 2, imagesCaptioned: 2 });
      return jsonResponse({});
    });
    try {
      const api = evalDocs<{
        state: { capabilities: unknown };
        docVisionCaptionDocument(doc: unknown): Promise<unknown>;
        docVisionBadge(doc: unknown): FakeElement | null;
      }>(["state", "docVisionCaptionDocument", "docVisionBadge"]);
      api.state.capabilities = { vision: { active: true, mode: "dedicated", model: "qwen2-vl-7b", reason: "" } };

      const doc = {
        sourceUri: "upload://scan.pdf",
        scopeId: "scope:private",
        vision: { imagesTotal: 3, imagesCaptioned: 1, imagesSkippedLowSignal: 0, imagesFailed: 0 },
      };
      const badge = api.docVisionBadge(doc);
      expect(badge?.textContent).toBe("1/3 img");
      expect(badge?.getAttribute("data-vision")).toBe("pending");

      await api.docVisionCaptionDocument(doc);
      await tick();
      const start = stubbed.calls.find((call) => call.url === "/v1/vision");
      expect(JSON.parse(String(start?.init.body))).toEqual({
        scopeId: "scope:private",
        sourceUri: "upload://scan.pdf",
      });
      expect(stubbed.calls.some((call) => call.url.startsWith("/v1/vision/status?"))).toBe(true);

      // A document without images never grows a badge.
      expect(api.docVisionBadge({ sourceUri: "upload://text.md" })).toBeNull();
      expect(api.docVisionBadge({ sourceUri: "upload://x.md", vision: { imagesTotal: 0, imagesCaptioned: 0 } })).toBeNull();
    } finally {
      stubbed.restore();
      restore();
    }
  });

  test("the shipped bundle stays markup-free and free of internal wave copy", () => {
    expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");
    expect(CLIENT_DOCUMENTS).not.toContain(".innerHTML");
    const html = renderInspectorHtml({ nonce: "nonce-slice-2c-copy" });
    // No internal delivery vocabulary in the copy this slice added.
    for (const userCopy of [
      "Caption images",
      "Skip duplicate text across files",
      "Choose folder",
      "XLSX · XML",
      "image coverage is separate from text Tier D",
    ]) {
      expect(userCopy).not.toMatch(/Wave\s*\d/iu);
      expect(`${html}\n${INSPECTOR_CLIENT_JS}`).toContain(userCopy);
    }
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/vision/status");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/vision/abort");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/ingest/abort");
    expect(INSPECTOR_CLIENT_JS).toContain("dedupeByContent");
    expect(html).toContain('id="doc-vision-start"');
    expect(html).toContain('id="doc-vision-retry-failed"');
    expect(html).toContain('id="doc-vision-stop"');
    expect(html).toContain('id="doc-upload-stop"');
    expect(html).toContain('id="doc-dedupe-content"');
  });
});
