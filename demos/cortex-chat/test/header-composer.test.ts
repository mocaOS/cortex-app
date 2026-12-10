/**
 * Header + composer declutter regression tests.
 *
 * The operator reported a cluttered top bar (`Private`, `REMOTE GRAPH`, `Graph`
 * side by side) and a composer that repeated `Private` three times and `now`
 * twice. These tests pin the decluttered contract: the header keeps only
 * navigation, brand and icon actions; the sidebar owns the graph trigger, the
 * runtime caption and the bi-temporal picker; the composer only shows a
 * dismissible `As of <date> ×` badge after a real pin.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { renderChatHtml } from "../src/ui/html.ts";
import { createFakeDom, type FakeDom, type FakeNode } from "./helpers/fake-dom.ts";

const HTML = renderChatHtml({ nonce: "testnonce12345678" });

const headerOf = (): string => /<header class="header"[\s\S]*?<\/header>/u.exec(HTML)?.[0] ?? "";
const sidebarOf = (): string => /<aside class="sidebar"[\s\S]*?<\/aside>/u.exec(HTML)?.[0] ?? "";
const composerOf = (): string =>
  /<div class="composer-wrap">[\s\S]*?<div class="modal"/u.exec(HTML)?.[0] ?? "";

describe("decluttered top bar", () => {
  test("keeps only menu, brand and clean icon actions", () => {
    const header = headerOf();
    expect(header).toContain('id="menu-btn"');
    expect(header).toContain("brand__logo");
    expect(header).toContain('id="new-chat-btn"');
    expect(header).toContain('id="evidence-open"');
    expect(header).toContain('id="theme-toggle"');
    // The three confusing pills are gone from the top bar.
    expect(header).not.toContain('id="graph-btn"');
    expect(header).not.toContain('id="header-mode"');
    expect(header).not.toContain("pill--mode");
    expect(header).not.toContain("REMOTE GRAPH");
    expect(header).not.toContain("ZERO-KEY LOCAL");
  });

  test("a remote runtime caption lives in the sidebar, not the top bar", () => {
    const remote = renderChatHtml({ nonce: "testnonce12345678", mode: "remote" });
    const remoteHeader = /<header class="header"[\s\S]*?<\/header>/u.exec(remote)?.[0] ?? "";
    const remoteSidebar = /<aside class="sidebar"[\s\S]*?<\/aside>/u.exec(remote)?.[0] ?? "";
    expect(remoteHeader).not.toContain("REMOTE GRAPH");
    expect(remoteSidebar).toContain("REMOTE GRAPH");
  });

  test("keeps the legacy scope pill but hidden, so bindings never null-ref", () => {
    const header = headerOf();
    expect(header).toContain('id="header-scope"');
    expect(/id="header-scope"[^>]*\shidden[\s>]/u.test(header)).toBe(true);
  });
});

describe("sidebar workspace tools", () => {
  test("owns the graph trigger, runtime caption and as-of picker", () => {
    const sidebar = sidebarOf();
    expect(sidebar).toContain('id="graph-btn"');
    expect(sidebar).toContain("Graph &amp; communities");
    expect(sidebar).toContain('id="header-mode"');
    expect(sidebar).toContain('id="asof-input"');
    expect(sidebar).toContain('id="asof-apply"');
    expect(sidebar).toContain('id="asof-clear"');
    // The picker lives inside a collapsible details block, not in the composer.
    expect(sidebar).toContain("<details");
  });
});

describe("decluttered composer", () => {
  test("shows no default scope chip, as-of chip or searching caption", () => {
    const composer = composerOf();
    expect(composer).not.toContain('id="scope-chip"');
    expect(composer).not.toContain('id="asof-chip"');
    expect(composer).not.toContain('id="asof-pop"');
    expect(composer).not.toContain("composer__caption");
    expect(composer).not.toContain("composer-scope-name");
    expect(composer).not.toContain("composer-scope-id");
    expect(composer).not.toContain("Searching in");
    expect(composer).not.toContain("AS OF NOW");
    expect(composer).not.toContain(">NOW<");
  });

  test("keeps Chat | Deep research and a hidden, dismissible pinned-date badge", () => {
    const composer = composerOf();
    expect(composer).toContain('id="mode-chat"');
    expect(composer).toContain('id="mode-deep"');
    expect(composer).toContain("Deep research");
    expect(composer).toContain('id="asof-badge"');
    expect(/id="asof-badge"[^>]*\shidden[\s>]/u.test(composer)).toBe(true);
    expect(composer).toContain('id="asof-badge-clear"');
    expect(composer).toContain('id="composer-input"');
    expect(composer).toContain('id="send-btn"');
    // CSP-safe: no inline event handlers.
    expect(/<[^>]+\son[a-z]+=/iu.test(composer)).toBe(false);
  });
});

describe("bi-temporal pin badge behaviour", () => {
  let dom: FakeDom;

  beforeEach(() => {
    dom = createFakeDom();
  });

  const node = (id: string): FakeNode => dom.nodeById(id) as FakeNode;

  test("starts hidden while recall is now", () => {
    expect(dom.hooks.state.asOf).toBeNull();
    expect(node("asof-badge").hidden).toBe(true);
    expect(node("asof-badge-value").textContent).toBe("");
  });

  test("applying a date reveals exactly one badge; clearing hides it", () => {
    node("asof-input").value = "2026-06-01";
    node("asof-apply").click();

    expect(dom.hooks.state.asOfIso).toBe("2026-06-01");
    expect(dom.hooks.state.asOf).toBeGreaterThan(0);
    expect(node("asof-badge").hidden).toBe(false);
    expect(node("asof-badge-value").textContent).toBe("2026-06-01");

    node("asof-badge-clear").click();
    expect(dom.hooks.state.asOf).toBeNull();
    expect(node("asof-badge").hidden).toBe(true);
    expect(node("asof-badge-value").textContent).toBe("");
  });

  test("an invalid date never pins NaN", () => {
    node("asof-input").value = "not-a-date";
    node("asof-apply").click();
    expect(dom.hooks.state.asOf).toBeNull();
    expect(node("asof-badge").hidden).toBe(true);
  });

  test("the sidebar graph button still opens the graph drawer", () => {
    dom.setFetch(() => ({
      scope: { name: "Acme Engineering" },
      audit: { ok: true },
      entities: [],
      communities: [],
      contested: [],
    }));
    node("graph-btn").click();
    expect(node("graph-drawer").getAttribute("data-open")).toBe("true");
    expect(node("graph-btn").getAttribute("aria-expanded")).toBe("true");
  });
});
