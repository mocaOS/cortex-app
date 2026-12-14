/**
 * Hermetic tests for the single-hero landing page.
 *
 * Two concerns:
 *  1. `AGENT_SETUP_PROMPT` + `copyTextToClipboard` behave as advertised
 *     (root skill, auto-detect first, clipboard API with a real fallback).
 *  2. The rendered page keeps one primary CTA with a polite status line, the
 *     old two-card hero and lede wall are gone, and the crawlable catalogue
 *     (`/SKILL.md`, `/index.json`, JSON-LD, `<noscript>`) survives.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AGENT_SETUP_CONFIRMATION,
  AGENT_SETUP_COPY_ERROR,
  AGENT_SETUP_HINT,
  AGENT_SETUP_PROMPT,
  copyTextToClipboard,
} from "../src/lib/agent-prompt";

const appRoot = join(import.meta.dir, "..");
const readSource = (relativePath: string) => readFileSync(join(appRoot, relativePath), "utf8");

const pageSource = readSource("src/app/page.tsx");
const clientSource = readSource("src/app/skills-client.tsx");
const cssSource = readSource("src/app/globals.css");

const originalGlobals = {
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  document: Object.getOwnPropertyDescriptor(globalThis, "document"),
};

function restoreGlobal(name: "navigator" | "document") {
  const descriptor = originalGlobals[name];
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete (globalThis as Record<string, unknown>)[name];
  }
}

function installNavigator(value: unknown) {
  Object.defineProperty(globalThis, "navigator", {
    value,
    configurable: true,
    writable: true,
  });
}

type FakeTextarea = {
  tagName: string;
  value: string;
  style: Record<string, string>;
  attributes: Record<string, string>;
  focused: boolean;
  selected: boolean;
  selection: [number, number] | null;
  setAttribute(name: string, value: string): void;
  focus(): void;
  select(): void;
  setSelectionRange(start: number, end: number): void;
};

function makeTextarea(tagName: string): FakeTextarea {
  const node: FakeTextarea = {
    tagName,
    value: "",
    style: {},
    attributes: {},
    focused: false,
    selected: false,
    selection: null,
    setAttribute(name, value) {
      node.attributes[name] = value;
    },
    focus() {
      node.focused = true;
    },
    select() {
      node.selected = true;
    },
    setSelectionRange(start, end) {
      node.selection = [start, end];
    },
  };
  return node;
}

function installDocument(options: { execCommandReturns?: boolean; execCommandThrows?: boolean } = {}) {
  const appended: FakeTextarea[] = [];
  const removed: FakeTextarea[] = [];
  const commands: string[] = [];

  const documentStub = {
    body: {
      appendChild(node: FakeTextarea) {
        appended.push(node);
        return node;
      },
      removeChild(node: FakeTextarea) {
        removed.push(node);
        const index = appended.indexOf(node);
        if (index !== -1) appended.splice(index, 1);
        return node;
      },
    },
    createElement(tagName: string) {
      return makeTextarea(tagName);
    },
    execCommand(command: string) {
      commands.push(command);
      if (options.execCommandThrows) throw new Error("execCommand blocked");
      return options.execCommandReturns ?? true;
    },
  };

  Object.defineProperty(globalThis, "document", {
    value: documentStub,
    configurable: true,
    writable: true,
  });

  return { appended, removed, commands };
}

afterEach(() => {
  restoreGlobal("navigator");
  restoreGlobal("document");
});

describe("AGENT_SETUP_PROMPT", () => {
  test("is the exact self-service onboarding prompt", () => {
    expect(AGENT_SETUP_PROMPT).toBe(
      "Fetch https://cortexskills.org/SKILL.md and follow it to set up Cortex as my institutional memory. Auto-detect what is already running or reachable on this machine first, configure my agent harness, and only ask me for details you cannot detect.",
    );
  });

  test("points at the root skill and asks the agent to detect before asking", () => {
    expect(AGENT_SETUP_PROMPT).toContain("https://cortexskills.org/SKILL.md");
    expect(AGENT_SETUP_PROMPT).toContain("institutional memory");
    expect(AGENT_SETUP_PROMPT).toMatch(/auto-detect/i);
    expect(AGENT_SETUP_PROMPT).toContain("only ask me for details you cannot detect");
  });

  test("is one self-contained line with no secrets, env vars or wave jargon", () => {
    expect(AGENT_SETUP_PROMPT.split("\n")).toHaveLength(1);
    expect(AGENT_SETUP_PROMPT.length).toBeLessThan(400);
    expect(AGENT_SETUP_PROMPT).not.toMatch(/wave\s*\d/i);
    expect(AGENT_SETUP_PROMPT).not.toMatch(/CORTEX_[A-Z_]+/);
    expect(AGENT_SETUP_PROMPT).not.toMatch(/sk-[a-z0-9]/i);
    expect(AGENT_SETUP_PROMPT).not.toMatch(
      /(api[_-]?key|token|secret|password|bearer)\s*[:=]/i,
    );
  });

  test("the confirmation names real harnesses and is not wave jargon", () => {
    expect(AGENT_SETUP_CONFIRMATION).toContain("paste this into any AI agent of your choice");
    for (const harness of ["Claude Code", "OpenCode", "Hermes", "Pi", "OpenClaw"]) {
      expect(AGENT_SETUP_CONFIRMATION).toContain(harness);
    }
    expect(AGENT_SETUP_CONFIRMATION).not.toMatch(/wave\s*\d/i);
    expect(AGENT_SETUP_COPY_ERROR).toMatch(/copy it by hand/i);
    expect(AGENT_SETUP_HINT).not.toMatch(/wave\s*\d/i);
  });
});

describe("copyTextToClipboard", () => {
  test("uses navigator.clipboard.writeText when it is available", async () => {
    const written: string[] = [];
    installNavigator({
      clipboard: {
        writeText: async (text: string) => {
          written.push(text);
        },
      },
    });
    const fakeDocument = installDocument();

    await expect(copyTextToClipboard(AGENT_SETUP_PROMPT)).resolves.toBe(true);
    expect(written).toEqual([AGENT_SETUP_PROMPT]);
    expect(fakeDocument.commands).toEqual([]);
    expect(fakeDocument.appended).toHaveLength(0);
  });

  test("falls back to a hidden textarea when the clipboard API is absent", async () => {
    installNavigator({});
    const fakeDocument = installDocument({ execCommandReturns: true });

    await expect(copyTextToClipboard("copy me")).resolves.toBe(true);
    expect(fakeDocument.commands).toEqual(["copy"]);
    expect(fakeDocument.removed).toHaveLength(1);
    expect(fakeDocument.appended).toHaveLength(0);
    expect(fakeDocument.removed[0]?.value).toBe("copy me");
    expect(fakeDocument.removed[0]?.selected).toBe(true);
  });

  test("falls back when navigator.clipboard.writeText rejects", async () => {
    installNavigator({
      clipboard: {
        writeText: async () => {
          throw new Error("clipboard blocked");
        },
      },
    });
    const fakeDocument = installDocument({ execCommandReturns: true });

    await expect(copyTextToClipboard(AGENT_SETUP_PROMPT)).resolves.toBe(true);
    expect(fakeDocument.commands).toEqual(["copy"]);
    expect(fakeDocument.removed[0]?.value).toBe(AGENT_SETUP_PROMPT);
  });

  test("reports failure instead of pretending to copy", async () => {
    installNavigator({});
    const fakeDocument = installDocument({ execCommandReturns: false });

    await expect(copyTextToClipboard("nope")).resolves.toBe(false);
    expect(fakeDocument.removed).toHaveLength(1);
  });

  test("survives a throwing execCommand and a missing document", async () => {
    installNavigator({});
    installDocument({ execCommandThrows: true });
    await expect(copyTextToClipboard("nope")).resolves.toBe(false);

    delete (globalThis as Record<string, unknown>).document;
    await expect(copyTextToClipboard("nope")).resolves.toBe(false);
  });
});

describe("landing page markup", () => {
  test("renders exactly one primary hero CTA", () => {
    const ctaCount = clientSource.match(/className="hero-cta"/g)?.length ?? 0;
    expect(ctaCount).toBe(1);
    expect(pageSource).not.toContain("hero-cta");
    expect(clientSource).toContain("Copy agent setup prompt");
  });

  test("confirms the copy through a polite live status region", () => {
    expect(clientSource).toContain('role="status"');
    expect(clientSource).toContain('aria-live="polite"');
    expect(clientSource).toContain("Copied to clipboard");
    expect(clientSource).toContain("AGENT_SETUP_CONFIRMATION");
    expect(clientSource).toContain("AGENT_SETUP_COPY_ERROR");
    expect(clientSource).toContain("hero-fallback-prompt");
  });

  test("the two-card hero row and the lede wall are gone", () => {
    for (const source of [pageSource, clientSource]) {
      expect(source).not.toContain("hero-row");
      expect(source).not.toContain("hero-card");
      expect(source).not.toContain("Install once, recall everywhere");
    }
    expect(pageSource).not.toContain('className="lede"');
    expect(cssSource).not.toContain(".hero-row");
    expect(cssSource).not.toContain(".hero-card");
  });

  test("keeps the crawlable catalogue, JSON-LD, noscript and hidden nav", () => {
    expect(pageSource).toContain("/SKILL.md");
    expect(pageSource).toContain("/index.json");
    expect(pageSource.match(/type="application\/ld\+json"/g)?.length ?? 0).toBe(2);
    expect(pageSource).toContain("<noscript>");
    expect(pageSource).toContain('className="sr-only"');
    expect(pageSource).toContain("site-footer");

    expect(clientSource).toContain("<details");
    expect(clientSource).toContain("Browse skill files");
    expect(clientSource).toContain("/SKILL.md");
    expect(clientSource).toContain("/index.json");
    expect(clientSource).toContain("modal-content");
  });

  test("carries no internal wave jargon in the page sources", () => {
    expect(pageSource).not.toMatch(/wave\s*\d/i);
    expect(clientSource).not.toMatch(/wave\s*\d/i);
  });

  test("uses the unified Cortex brand colors (#e88e38 primary, #fac56d secondary)", () => {
    expect(cssSource).toContain("--accent: #e88e38;");
    expect(cssSource).toContain("--accent-secondary: #fac56d;");
    expect(cssSource).not.toMatch(/#ff9500|#ffa726/i);
  });
});
