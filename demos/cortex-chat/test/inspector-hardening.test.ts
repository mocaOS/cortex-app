/**
 * Security + race hardening of the shipped Cortex Chat client.
 *
 * The client ships as a string (`CLIENT_JS`); these tests evaluate that exact
 * string in the fake DOM and drive the real handlers — no network.
 */

import { describe, expect, test } from "bun:test";

import { byClass, collect, createFakeDom, type FakeDom, type FakeNode } from "./helpers/fake-dom.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function evidenceDetail(id: string, title: string) {
  return {
    kind: "evidence",
    id,
    scopeId: "scope:test",
    title,
    content: "One content that is cited.",
    contentHash: "hash_" + id,
    sourceUri: "https://example.com/doc",
    sourceClass: "document",
    integrity: "verified_internal",
    status: "active",
    recordedAt: Date.UTC(2026, 0, 1),
    quoteVerified: true,
    quotes: [],
    citingBeliefs: [],
    contestedAlternatives: [],
    matchedQuote: "One content",
    chunks: [
      { id: id + "_c0", chunkIndex: 0, content: "Intro chunk before the cited passage.", isMatch: false },
      { id: id + "_c1", chunkIndex: 1, content: "One content that is cited.", isMatch: true },
      { id: id + "_c2", chunkIndex: 2, content: "Outro chunk after the cited passage.", isMatch: false },
    ],
    fullContent:
      "Intro chunk before the cited passage.\n\nOne content that is cited.\n\nOutro chunk after the cited passage.",
    matchedChunkId: id + "_c1",
    matchedChunkIndex: 1,
    chunkCount: 3,
    matchedContent: "One content that is cited.",
  };
}

function buttonsWithText(dom: FakeDom, text: string): FakeNode[] {
  return collect(dom.nodeById("inspector-body") as FakeNode, byClass("btn")).filter(
    (node) => node.textContent === text,
  );
}

describe("Open source URI scheme guard", () => {
  test("javascript:, data:, file: and upload: URIs render no button and never call window.open", async () => {
    const unsafe = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "upload://foo.md",
    ];
    for (const uri of unsafe) {
      const dom = createFakeDom();
      const opened: unknown[][] = [];
      dom.window.open = (...args: unknown[]) => {
        opened.push(args);
        return null;
      };
      dom.setFetch(() => ({ ...evidenceDetail("ev_unsafe", "doc.md"), sourceUri: uri }));
      dom.hooks.openEvidence("ev_unsafe", null, null);
      await flush();

      expect(buttonsWithText(dom, "Open source URI").length).toBe(0);

      // The compact subbar "Open source" button is hidden for unsafe schemes.
      const subbar = dom.nodeById("inspector-subbar") as FakeNode;
      const linkButton = subbar.children.find((child) => child.id === "inspector-link-btn");
      expect(linkButton).toBeDefined();
      expect(linkButton!.hidden).toBe(true);
      linkButton!.dispatch("click");

      // The provenance tab carries its own action row too.
      const provTab = collect(dom.nodeById("inspector-body") as FakeNode, byClass("inspector-tab")).find(
        (node) => node.textContent === "Provenance & lineage",
      );
      expect(provTab).toBeDefined();
      provTab!.dispatch("click");
      expect(buttonsWithText(dom, "Open source URI").length).toBe(0);
      expect(opened.length).toBe(0);
    }
  });

  test("https:// source URIs render Open source URI and open the tab", async () => {
    const dom = createFakeDom();
    const opened: unknown[][] = [];
    dom.window.open = (...args: unknown[]) => {
      opened.push(args);
      return null;
    };
    const detail = { ...evidenceDetail("ev_safe", "doc.md"), sourceUri: "https://example.com/doc" };
    const actions = dom.hooks.renderEvidenceActions(detail, "content") as FakeNode;
    const button = collect(actions, byClass("btn")).find((node) => node.textContent === "Open source URI");
    expect(button).toBeDefined();
    button!.dispatch("click");
    expect(opened).toEqual([["https://example.com/doc", "_blank", "noopener"]]);

    // The subbar link is live for https and opens the same URI.
    dom.setFetch(() => detail);
    dom.hooks.openEvidence("ev_safe", null, { title: "doc.md" });
    await flush();
    const subbar = dom.nodeById("inspector-subbar") as FakeNode;
    const linkButton = subbar.children.find((child) => child.id === "inspector-link-btn");
    expect(linkButton).toBeDefined();
    expect(linkButton!.hidden).toBe(false);
    linkButton!.dispatch("click");
    expect(opened.length).toBe(2);

    // Even if a stale/forged action button exists, its handler re-checks the
    // scheme against the current detail before opening.
    detail.sourceUri = "javascript:alert(1)";
    button!.dispatch("click");
    expect(opened.length).toBe(2);
  });
});

describe("markInHtml", () => {
  test("never marks inside an HTML attribute", () => {
    const dom = createFakeDom();
    const markInHtml = dom.hooks.markInHtml as (html: string, quote: string) => string;
    const render = dom.hooks.renderMarkdown as (markdown: string, sources?: unknown[]) => string;
    const html = render("See [the docs](https://httpbin.org) please.", []);
    expect(html).toContain('<a href="https://httpbin.org"');

    const untouched = markInHtml(html, "http");
    expect(untouched).toContain('href="https://httpbin.org"');
    expect(untouched).not.toContain("<mark");
    expect(untouched).not.toContain("href=\"<mark");

    const marked = markInHtml(html, "the docs");
    expect(marked).toContain('<mark class="source-doc__mark">the docs</mark>');
    expect(marked).toContain('href="https://httpbin.org"');
    expect(marked).toBe(html.replace("the docs", '<mark class="source-doc__mark">the docs</mark>'));
  });
});

describe("inspector navigation race", () => {
  test("Evidence A → B clears the subbar while B loads, then shows B", async () => {
    const dom = createFakeDom();
    let resolveB: ((value: unknown) => void) | undefined;
    dom.setFetch((url) => {
      if (url.includes("/api/evidence/ev_a")) return evidenceDetail("ev_a", "a.md");
      if (url.includes("/api/evidence/ev_b")) {
        return new Promise((resolve) => {
          resolveB = resolve;
        });
      }
      return {};
    });

    dom.hooks.openEvidence("ev_a", "QUOTE-A", { title: "a.md" });
    await flush();
    const subbar = dom.nodeById("inspector-subbar") as FakeNode;
    expect(subbar.hidden).toBe(false);

    dom.hooks.openEvidence("ev_b", "QUOTE-B", { title: "b.md" });
    expect(subbar.hidden).toBe(true);
    expect(subbar.children.length).toBe(0);
    const loading = dom.nodeById("inspector-body") as FakeNode;
    expect(loading.children.some((child) => (child.textContent || "").includes("Loading evidence"))).toBe(true);

    resolveB!(evidenceDetail("ev_b", "b.md"));
    await flush();
    expect(subbar.hidden).toBe(false);
    expect(buttonsWithText(dom, "Open source URI").length).toBe(1);
  });

  test("Evidence A → B keeps the subbar hidden when B fails", async () => {
    const dom = createFakeDom();
    let rejectB: ((reason: unknown) => void) | undefined;
    dom.setFetch((url) => {
      if (url.includes("/api/evidence/ev_a")) return evidenceDetail("ev_a", "a.md");
      if (url.includes("/api/evidence/ev_b")) {
        return new Promise((_resolve, reject) => {
          rejectB = reject;
        });
      }
      return {};
    });

    dom.hooks.openEvidence("ev_a", "QUOTE-A", { title: "a.md" });
    await flush();
    const subbar = dom.nodeById("inspector-subbar") as FakeNode;
    expect(subbar.hidden).toBe(false);

    dom.hooks.openEvidence("ev_b", "QUOTE-B", { title: "b.md" });
    expect(subbar.hidden).toBe(true);

    rejectB!(new Error("evidence not found"));
    await flush();
    expect(subbar.hidden).toBe(true);
    expect(subbar.children.length).toBe(0);
    const notices = collect(dom.nodeById("inspector-body") as FakeNode, byClass("notice--error"));
    expect(notices.length).toBe(1);
    expect(notices[0]!.textContent).toContain("evidence not found");
  });

  test("a slow earlier response never paints over a newer evidence selection", async () => {
    const dom = createFakeDom();
    let resolveA: ((value: unknown) => void) | undefined;
    dom.setFetch((url) => {
      if (url.includes("/api/evidence/ev_a")) {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      if (url.includes("/api/evidence/ev_b")) return evidenceDetail("ev_b", "b.md");
      return {};
    });

    dom.hooks.openEvidence("ev_a", "QUOTE-A", { title: "a.md" });
    dom.hooks.openEvidence("ev_b", "QUOTE-B", { title: "b.md" });
    await flush();
    expect(dom.nodeById("inspector-title").textContent).toBe("b.md");

    resolveA!(evidenceDetail("ev_a", "a.md"));
    await flush();
    expect(dom.nodeById("inspector-title").textContent).toBe("b.md");
    expect(collect(dom.nodeById("inspector-body") as FakeNode, byClass("markdown-content"))[0]!.html).toContain(
      "Intro chunk",
    );
  });
});

describe("media evidence", () => {
  test("media-only evidence shows its image on the default Full source tab", async () => {
    const dom = createFakeDom();
    dom.setFetch(() => ({
      ...evidenceDetail("ev_image", "whiteboard.png"),
      content: "",
      fullContent: "",
      matchedQuote: "",
      matchedContent: "",
      chunks: [],
      matchedChunkId: "",
      matchedChunkIndex: 0,
      chunkCount: 0,
      media: {
        mimeType: "image/png",
        dataBase64: PNG,
        caption: "Whiteboard: retry budget",
        sha256: "f".repeat(64),
      },
    }));
    dom.hooks.openEvidence("ev_image", null, { title: "whiteboard.png" });
    await flush();

    const body = dom.nodeById("inspector-body") as FakeNode;
    const fullTab = collect(body, byClass("inspector-tab")).find((node) => node.textContent === "Full source");
    expect(fullTab?.getAttribute("aria-pressed")).toBe("true");

    const pane = collect(body, byClass("inspector-pane"))[0];
    expect(pane).toBeDefined();
    expect(pane!.children[0]!.className).toContain("modal__section");
    const thumbs = collect(pane!, byClass("evidence-thumb"));
    expect(thumbs.length).toBe(1);
    expect(thumbs[0]!.getAttribute("src")).toMatch(/^data:image\/png;base64,/u);
    const captions = collect(pane!, byClass("evidence-media__caption"));
    expect(captions[0]!.textContent).toBe("Whiteboard: retry budget");
    // The image sits above the document body, never behind it.
    expect(pane!.children[0]!.children.some((child) => collect(child, byClass("evidence-thumb")).length > 0)).toBe(true);
  });
});

describe("highlight scrolling", () => {
  test("scrollIntoView is called with smooth/center on the cited passage", async () => {
    const dom = createFakeDom();
    dom.setFetch(() => evidenceDetail("ev_scroll", "scroll.md"));
    dom.hooks.openEvidence("ev_scroll", "One content", { title: "scroll.md" });
    await flush();

    const body = dom.nodeById("inspector-body") as FakeNode;
    const doc = collect(body, byClass("source-doc"))[0];
    expect(doc).toBeDefined();
    const highlighted = collect(doc!, byClass("source-doc__highlight"))[0];
    expect(highlighted).toBeDefined();
    expect(highlighted!.scrollCalls[0]).toEqual({ behavior: "smooth", block: "center" });
  });
});
