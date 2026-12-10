/**
 * Inline citations + full-source inspector behaviour of the shipped client.
 *
 * These tests evaluate the real `CLIENT_JS` string in a tiny fake DOM, so the
 * click handlers, markdown renderer and inspector rendering under test are the
 * exact code the browser runs.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { byClass, collect, createFakeDom, type FakeDom, type FakeNode } from "./helpers/fake-dom.ts";

const SOURCES = [
  {
    index: 1,
    id: "ev_one",
    type: "evidence",
    title: "one.md",
    content: "One content",
    snippet: "One content",
    scopeId: "scope:test",
    integrity: "verified_internal",
    score: 0.9,
    contentHash: "h1",
    recordedAt: 1,
    quote: "One content",
  },
  {
    index: 2,
    id: "ev_two",
    type: "evidence",
    title: "two.md",
    content: "Two content",
    snippet: "Two content",
    scopeId: "scope:test",
    integrity: "verified_internal",
    score: 0.8,
    contentHash: "h2",
    recordedAt: 2,
    quote: "Two content",
  },
  {
    index: 3,
    id: "ev_three",
    type: "evidence",
    title: "three.md",
    content: "Three content",
    snippet: "Three content",
    scopeId: "scope:test",
    integrity: "verified_internal",
    score: 0.7,
    contentHash: "h3",
    recordedAt: 3,
    quote: "Three content",
  },
];

const TICK = String.fromCharCode(96);

function citeButtons(html: string): Array<{ index: string; title: string | null }> {
  const found: Array<{ index: string; title: string | null }> = [];
  const pattern = /<button class="cite" type="button" data-cite="(\d+)" aria-label="Open source \d+"(?: title="([^"]*)")?>/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    found.push({ index: match[1] as string, title: match[2] ?? null });
  }
  return found;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function evidenceDetail(id: string, title: string) {
  return {
    kind: "evidence",
    id,
    scopeId: "scope:test",
    title,
    content: "One content",
    contentHash: "hash_" + id,
    sourceUri: "upload://docs/plan.md",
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
    fullContent: "Intro chunk before the cited passage.\n\nOne content that is cited.\n\nOutro chunk after the cited passage.",
    matchedChunkId: id + "_c1",
    matchedChunkIndex: 1,
    chunkCount: 3,
    matchedContent: "One content that is cited.",
  };
}

describe("inline citations", () => {
  let dom: FakeDom;

  beforeEach(() => {
    dom = createFakeDom();
  });

  test("single, grouped and src_ forms all become clickable cite buttons", () => {
    const render = dom.hooks.renderMarkdown as (markdown: string, sources?: unknown[]) => string;
    const cases: Array<[string, string[]]> = [
      ["Claim one [1].", ["1"]],
      ["Claim one [1][3].", ["1", "3"]],
      ["Claim one [1, 3].", ["1", "3"]],
      ["Claim one [1; 3].", ["1", "3"]],
      ["Claim one [1 & 3].", ["1", "3"]],
      ["Claim one [1 and 3].", ["1", "3"]],
      ["Claim one [1, 2, 3].", ["1", "2", "3"]],
      ["Recall citation [src_1].", ["1"]],
      ["Recall citation [src_1, src_2].", ["1", "2"]],
      ["Recall citation [Research Summary, src_3].", ["3"]],
    ];
    for (const [markdown, expected] of cases) {
      const html = render(markdown, SOURCES);
      const badges = citeButtons(html);
      expect(badges.map((badge) => badge.index)).toEqual(expected);
      for (const badge of badges) {
        expect(badge.title).toContain(".md");
      }
    }
    // A grouped bracket never leaks a literal bracket into the answer.
    expect(render("Claim one [1, 3].", SOURCES)).not.toContain("[1, 3]");
  });

  test("markdown links, years and inline code are never converted", () => {
    const render = dom.hooks.renderMarkdown as (markdown: string, sources?: unknown[]) => string;

    const link = render("Read [docs](https://example.com) first.", SOURCES);
    expect(citeButtons(link)).toEqual([]);
    expect(link).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>');

    const year = render("The 2026 guidance applies [2026].", SOURCES);
    expect(citeButtons(year)).toEqual([]);
    expect(year).toContain("[2026]");

    const code = render("Write " + TICK + "[1]" + TICK + " to cite.", SOURCES);
    expect(citeButtons(code)).toEqual([]);
    expect(code).toContain("<code>[1]</code>");

    const fenced = render("```\n[1]\n[src_2]\n```", SOURCES);
    expect(citeButtons(fenced)).toEqual([]);
    expect(fenced).toContain("<pre><code>");

    // Streaming before the sources frame: [src_1] and small numbers stay live,
    // so the reader can already click while the answer is still composing.
    const streaming = render("Partial answer [src_1] and [2].", []);
    expect(citeButtons(streaming).map((badge) => badge.index)).toEqual(["1", "2"]);
  });

  test("a finished answer with no sources strips [src_N] and keeps [1] literal", () => {
    const state = dom.hooks.state;
    state.sessions = [
      {
        id: "chat_orphan",
        title: "orphan",
        scopeId: "scope:test",
        presetId: "cortex",
        createdAt: 1,
        messages: [
          {
            id: "m0",
            role: "assistant",
            content: "Finished with a recall token [src_1] and a number [1].",
            thinking: [],
            done: true,
            ts: 1,
            sources: [],
          },
        ],
      },
    ];
    state.activeId = "chat_orphan";
    (dom.hooks.renderAll as () => void)();
    const thread = dom.nodeById("thread") as FakeNode;
    const answer = collect(thread, byClass("answer"))[0]!;
    const markdown = collect(answer, byClass("markdown-content"))[0]!;
    expect(markdown.html).not.toContain("data-cite");
    expect(markdown.html).not.toContain("src_1");
    expect(markdown.html).toContain("[1]");
    expect(markdown.html).toContain("recall token and a number");
    expect(markdown.html).not.toContain("token  and");
  });

  test("an orphan [1] never falls back to an earlier turn's sources", async () => {
    const state = dom.hooks.state;
    state.sessions = [
      {
        id: "chat_fallback",
        title: "fallback",
        scopeId: "scope:test",
        presetId: "cortex",
        createdAt: 1,
        messages: [
          {
            id: "m0",
            role: "assistant",
            content: "First answer with a citation [1].",
            thinking: [],
            done: true,
            ts: 1,
            sources: [{ ...SOURCES[0], id: "ev_zero", title: "zero.md", quote: "QUOTE-ZERO" }],
          },
          {
            id: "m1",
            role: "assistant",
            content: "Second answer without sources [1].",
            thinking: [],
            done: true,
            ts: 2,
            sources: [],
          },
        ],
      },
    ];
    state.activeId = "chat_fallback";
    (dom.hooks.renderAll as () => void)();

    const thread = dom.nodeById("thread") as FakeNode;
    const second = collect(thread, byClass("answer")).find(
      (answer) => answer.getAttribute("data-msg-index") === "1",
    )!;
    const markdown = collect(second, byClass("markdown-content"))[0]!;
    // Forged badge inside the no-source message: the handler must not borrow
    // the earlier turn's source.
    const badge = dom.document.createElement("button") as FakeNode;
    badge.className = "cite";
    badge.setAttribute("data-cite", "1");
    markdown.appendChild(badge);
    for (const handler of dom.clickHandlers) handler({ target: badge });
    await flush();
    expect(state.inspectorStack.length).toBe(0);
    expect(dom.fetchCalls.some((url) => url.includes("/api/evidence/"))).toBe(false);
  });

  test("clicking [1] in an earlier turn opens THAT turn's source, not the newest", async () => {
    dom.setFetch((url) => {
      if (url.includes("/api/evidence/ev_zero")) return evidenceDetail("ev_zero", "zero.md");
      if (url.includes("/api/evidence/ev_two")) return evidenceDetail("ev_two", "two.md");
      return {};
    });
    const state = dom.hooks.state;
    state.sessions = [
      {
        id: "chat_1",
        title: "turn test",
        scopeId: "scope:test",
        presetId: "cortex",
        createdAt: 1,
        messages: [
          {
            id: "m0",
            role: "assistant",
            content: "First answer with a citation [1].",
            thought: "",
            thinking: [],
            done: true,
            ts: 1,
            sources: [{ ...SOURCES[0], id: "ev_zero", title: "zero.md", quote: "QUOTE-ZERO" }],
          },
          { id: "m1", role: "user", content: "and then?", ts: 2 },
          {
            id: "m2",
            role: "assistant",
            content: "Second answer with its own citation [1].",
            thinking: [],
            done: true,
            ts: 3,
            sources: [{ ...SOURCES[0], id: "ev_two", title: "two.md", quote: "QUOTE-TWO" }],
          },
        ],
      },
    ];
    state.activeId = "chat_1";
    (dom.hooks.renderAll as () => void)();

    const thread = dom.nodeById("thread") as FakeNode;
    const answers = collect(thread, byClass("answer"));
    expect(answers.length).toBe(2);
    const firstAnswer = answers.find(
      (answer) => answer.getAttribute("data-msg-index") === "0",
    );
    const secondAnswer = answers.find(
      (answer) => answer.getAttribute("data-msg-index") === "2",
    );
    expect(firstAnswer).toBeDefined();
    expect(secondAnswer).toBeDefined();

    // The answer markdown really carries clickable badges in both turns.
    const firstMarkdown = collect(firstAnswer!, byClass("markdown-content"))[0]!;
    const secondMarkdown = collect(secondAnswer!, byClass("markdown-content"))[0]!;
    expect(firstMarkdown.html).toContain('data-cite="1"');
    expect(secondMarkdown.html).toContain('data-cite="1"');

    // The browser materialises those badges as <button class="cite"> inside the
    // answer card; mirror that so the real document click handler resolves it.
    const citeFor = (markdown: FakeNode): FakeNode => {
      const badge = dom.document.createElement("button") as FakeNode;
      badge.className = "cite";
      badge.setAttribute("data-cite", "1");
      markdown.appendChild(badge);
      return badge;
    };
    const firstTurnBadge = citeFor(firstMarkdown);
    expect(firstTurnBadge.closest("[data-msg-index]")?.getAttribute("data-msg-index")).toBe("0");

    for (const handler of dom.clickHandlers) handler({ target: firstTurnBadge });
    expect(state.inspectorStack[0].id).toBe("ev_zero");
    await flush();
    expect(dom.nodeById("inspector-title").textContent).toBe("zero.md");

    const secondTurnBadge = citeFor(secondMarkdown);
    for (const handler of dom.clickHandlers) handler({ target: secondTurnBadge });
    const stack = state.inspectorStack as Array<{ id: string }>;
    expect(stack[stack.length - 1]?.id).toBe("ev_two");
  });

  test("bottom source pills open the full document with the cited chunk highlighted", async () => {
    dom.setFetch((url) => {
      if (url.includes("/api/evidence/ev_zero")) return evidenceDetail("ev_zero", "zero.md");
      return {};
    });
    const state = dom.hooks.state;
    state.sessions = [
      {
        id: "chat_1",
        title: "pill test",
        scopeId: "scope:test",
        presetId: "cortex",
        createdAt: 1,
        messages: [
          {
            id: "m0",
            role: "assistant",
            content: "An answer with a citation [1].",
            thinking: [],
            done: true,
            ts: 1,
            sources: [{ ...SOURCES[0], id: "ev_zero", title: "zero.md", quote: "QUOTE-ZERO" }],
          },
        ],
      },
    ];
    state.activeId = "chat_1";
    (dom.hooks.renderAll as () => void)();

    const thread = dom.nodeById("thread") as FakeNode;
    const pill = collect(thread, byClass("source-chip"))[0];
    expect(pill).toBeDefined();
    pill!.dispatch("click");
    await flush();

    // The referenced quote travels to the evidence endpoint, so the server can
    // return the exact slice to highlight.
    expect(dom.fetchCalls.some((url) => url.includes("q=QUOTE-ZERO"))).toBe(true);
    expect(state.inspectorStack[0].quote).toBe("QUOTE-ZERO");

    const body = dom.nodeById("inspector-body") as FakeNode;
    const doc = collect(body, byClass("source-doc"))[0];
    expect(doc).toBeDefined();
    expect(doc!.children.length).toBe(3);
    expect(doc!.children[0]!.className).toContain("source-doc__context");
    expect(doc!.children[1]!.className).toContain("source-doc__highlight");
    expect(doc!.children[1]!.id).toBe("inspector-highlight");
    expect(doc!.children[1]!.getAttribute("data-highlight")).toBe("true");
    expect(doc!.children[2]!.className).toContain("source-doc__context");
    expect(doc!.children[0]!.html).toContain("Intro chunk");
    expect(doc!.children[2]!.html).toContain("Outro chunk");
    // A narrower matched quote is marked inside the highlighted chunk.
    expect(doc!.children[1]!.html).toContain('<mark class="source-doc__mark">');
    // Auto-scroll ran against the highlighted passage.
    expect(doc!.children[1]!.scrollCalls.length).toBeGreaterThan(0);
    expect(dom.nodeById("inspector-passage").textContent).toBe("Passage 2 of 3");
  });

  test("single-chunk documents render the WHOLE document around the quote", () => {
    const renderSourceDoc = dom.hooks.renderSourceDoc as (detail: any, quote?: string) => FakeNode;
    const head = ("Lead paragraph before the citation. ".repeat(38) + "The 2026 guidance [2026] applies. ");
    const tail = "Trailing paragraph after the citation. ".repeat(40);
    const full = head + "\n\nThe cited sentence about Aurora availability is 99.95%.\n\n" + tail;
    const node = renderSourceDoc(
      {
        id: "ev_solo",
        content: full,
        fullContent: full,
        chunks: [{ id: "ev_solo", chunkIndex: 0, content: full, isMatch: true }],
        matchedChunkId: "ev_solo",
        matchedChunkIndex: 0,
        chunkCount: 1,
      },
      "99.95%",
    );
    expect(node.className).toContain("source-doc");
    expect(node.children.length).toBe(3);
    expect(node.children[0]!.className).toContain("source-doc__context");
    expect(node.children[1]!.id).toBe("inspector-highlight");
    expect(node.children[1]!.html).toContain("99.95%");
    expect(node.children[2]!.className).toContain("source-doc__context");
    // Zero truncation: the before/after context is the full document.
    expect(node.children[0]!.html.length).toBeGreaterThan(600);
    expect(node.children[2]!.html.length).toBeGreaterThan(600);
    expect(node.children[0]!.html).not.toContain("Trailing paragraph");
    expect(node.children[2]!.html).toContain("Trailing paragraph");
    // Document text never grows citation badges, even for [2026] or [1].
    for (const child of node.children) {
      expect(child.html).not.toContain("data-cite");
    }

    const noQuote = renderSourceDoc({
      id: "ev_solo",
      content: full,
      fullContent: full,
      chunks: [{ id: "ev_solo", chunkIndex: 0, content: full, isMatch: true }],
      matchedChunkId: "ev_solo",
      matchedChunkIndex: 0,
      chunkCount: 1,
    });
    expect(noQuote.children.length).toBe(1);
    expect(noQuote.children[0]!.id).toBe("inspector-highlight");
    expect(noQuote.children[0]!.html).toContain("99.95%");
  });
});
