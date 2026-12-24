/**
 * Hermetic tests for the Wave 53 standalone accessible relationship table
 * (`apps/inspector/src/p53-table.ts`). No Inspector shell edits, no network and
 * no live providers: the projection fixtures are frozen local GraphCore shapes
 * and the DOM seam is a small structural double.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_RELATIONSHIP_ACTIONS,
  RELATIONSHIP_TABLE_CSS,
  RELATIONSHIP_TABLE_ID,
  RELATIONSHIP_TABLE_LOCALES,
  RELATIONSHIP_TABLE_STRINGS,
  buildRelationshipProjectionPath,
  buildRelationshipRows,
  createRelationshipTable,
  formatRelationshipDate,
  getRelationshipTableStrings,
  normalizeRelationshipLocale,
  normalizeRelationshipStanding,
  relationshipDateParts,
  renderRelationshipTableHtml,
  type BoundedGraphProjection,
  type RelationshipSelection,
  type RelationshipTableController,
} from "../src/p53-table.ts";

// ---------------------------------------------------------------------------
// Frozen local fixture (UTC ms, bounded GraphCore projection shape)
// ---------------------------------------------------------------------------

const FIXTURE: BoundedGraphProjection = {
  scopeId: "workshop-a",
  connectedOnly: true,
  limit: 120,
  nodes: [
    { id: "n-handbook", name: "Workshop Handbook", kind: "document", scopeId: "workshop-a", degree: 2 },
    { id: "n-project-a", name: "Project Alpha", kind: "project", scopeId: "workshop-a", degree: 2 },
    { id: "n-project-b", name: "Project Beta", kind: "project", scopeId: "workshop-a", degree: 1 },
    { id: "n-facilities", name: "Facilities Lead", kind: "person", scopeId: "workshop-a", degree: 1 },
    { id: "n-grant", name: "Four-hour grant", kind: "decision", scopeId: "workshop-a", degree: 2 },
  ],
  edges: [
    {
      id: "edge-1",
      source: "n-handbook",
      target: "n-project-a",
      predicate: "applies_to",
      weight: 2,
      description: 'Handbook says "two hours".',
      sourceLabel: "handbook@2026-12-01",
      standing: "accepted",
      validAt: Date.UTC(2026, 11, 1),
      recordedAt: Date.UTC(2026, 11, 2),
      scopeId: "workshop-a",
    },
    {
      id: "edge-2",
      source: "n-facilities",
      target: "n-grant",
      predicate: "approved",
      weight: 1.5,
      sourceRef: "approval-42",
      standing: "corroborated",
      validAt: Date.UTC(2026, 11, 5),
      invalidAt: Date.UTC(2026, 11, 20),
      recordedAt: Date.UTC(2026, 11, 10),
      value: "4",
      unit: "hours",
      quote: "approved four hours",
      scopeId: "workshop-a",
    },
    {
      id: "edge-3",
      source: "n-project-a",
      target: "n-grant",
      predicate: "has_exception",
      standing: "contested",
      validAt: Date.UTC(2026, 11, 6),
      recordedAt: Date.UTC(2026, 11, 7),
      scopeId: "workshop-a",
    },
  ],
};

function fixtureWithEdges(count: number): BoundedGraphProjection {
  const nodes = [{ id: "n-root", name: "Root Entity", kind: "entity" }];
  const edges = [] as NonNullable<BoundedGraphProjection["edges"]>;
  for (let index = 0; index < count; index += 1) {
    const id = `n-${index}`;
    nodes.push({ id, name: `Entity ${index}`, kind: "entity" });
    edges.push({
      id: `edge-${index}`,
      source: "n-root",
      target: id,
      predicate: `rel_${index}`,
      standing: "proposed",
    });
  }
  return { scopeId: "scope-list", nodes, edges };
}

// ---------------------------------------------------------------------------
// Minimal structural DOM double (only the surface the controller uses)
// ---------------------------------------------------------------------------

type FakeListener = (event: FakeEvent) => void;

class FakeEvent {
  type: string;
  target: FakeElement | null = null;
  currentTarget: FakeElement | null = null;
  key = "";
  defaultPrevented = false;
  stopped = false;
  constructor(type: string) {
    this.type = type;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.stopped = true;
  }
}

class FakeTextNode {
  nodeType = 3;
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument;
  textContent: string;
  constructor(ownerDocument: FakeDocument, text: string) {
    this.ownerDocument = ownerDocument;
    this.textContent = text;
  }
}

class FakeElement {
  nodeType = 1;
  readonly localName: string;
  readonly ownerDocument: FakeDocument;
  readonly childNodes: Array<FakeElement | FakeTextNode> = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, FakeListener[]>();
  parentNode: FakeElement | null = null;
  private ownText = "";
  readonly classList = {
    add: (...names: string[]): void => {
      const tokens = this.className.split(/\s+/u).filter((entry) => entry.length > 0);
      for (const name of names) if (name && !tokens.includes(name)) tokens.push(name);
      this.className = tokens.join(" ");
    },
    remove: (...names: string[]): void => {
      const tokens = this.className
        .split(/\s+/u)
        .filter((entry) => entry.length > 0 && !names.includes(entry));
      this.className = tokens.join(" ");
    },
    contains: (name: string): boolean => this.className.split(/\s+/u).includes(name),
  };
  private readonly elementClassList = this.classList;

  constructor(ownerDocument: FakeDocument, localName: string) {
    this.ownerDocument = ownerDocument;
    this.localName = localName.toLowerCase();
    Object.defineProperty(this, "classList", { value: this.elementClassList });
  }

  get tagName(): string {
    return this.localName.toUpperCase();
  }
  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(value: string) {
    this.setAttribute("id", String(value));
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(value: string) {
    this.setAttribute("class", String(value));
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node.nodeType === 1);
  }
  get firstChild(): FakeElement | FakeTextNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return (
      this.ownText +
      this.childNodes
        .map((child) => (child.nodeType === 3 ? (child as FakeTextNode).textContent : child.textContent))
        .join("")
    );
  }
  set textContent(value: string | null) {
    this.ownText = String(value ?? "");
    for (const child of this.childNodes) {
      if (child.nodeType === 1) child.parentNode = null;
    }
    this.childNodes.length = 0;
  }
  setAttribute(name: string, value: unknown): void {
    this.attrs.set(String(name).toLowerCase(), String(value));
  }
  getAttribute(name: string): string | null {
    const value = this.attrs.get(String(name).toLowerCase());
    return value === undefined ? null : value;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(String(name).toLowerCase());
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(String(name).toLowerCase());
  }
  appendChild<T extends FakeElement | FakeTextNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild<T extends FakeElement | FakeTextNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...nodes: Array<FakeElement | FakeTextNode>): void {
    this.ownText = "";
    for (const child of this.childNodes) if (child.nodeType === 1) child.parentNode = null;
    this.childNodes.length = 0;
    for (const node of nodes) this.appendChild(node);
  }
  addEventListener(type: string, listener: FakeListener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: FakeListener): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
    );
  }
  dispatchEvent(event: FakeEvent): boolean {
    if (!event.target) event.target = this;
    this.dispatchTo(event);
    return !event.defaultPrevented;
  }
  dispatchTo(event: FakeEvent): void {
    event.currentTarget = this;
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      listener(event);
      if (event.stopped) return;
    }
    if (event.stopped) return;
    if (this.parentNode) this.parentNode.dispatchTo(event);
    else this.ownerDocument.dispatchTo(event);
  }
  click(): void {
    this.dispatchEvent(this.ownerDocument.createEvent("click", this));
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(this.ownerDocument.createEvent("focus", this));
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  readonly listeners = new Map<string, FakeListener[]>();
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(this, text);
  }
  createEvent(type: string, target?: FakeElement): FakeEvent {
    const event = new FakeEvent(type);
    if (target) event.target = target;
    return event;
  }
  dispatchTo(event: FakeEvent): void {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
  }
  keydown(element: FakeElement, key: string): FakeEvent {
    const event = this.createEvent("keydown", element);
    event.key = key;
    element.dispatchEvent(event);
    return event;
  }
}

function walkElements(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement): void => {
    out.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

function elementById(root: FakeElement, id: string): FakeElement | null {
  return walkElements(root).find((element) => element.id === id) ?? null;
}

function elementsByTag(root: FakeElement, tag: string): FakeElement[] {
  return walkElements(root).filter((element) => element.localName === tag.toLowerCase());
}

function rowsIn(root: FakeElement): FakeElement[] {
  return walkElements(root).filter(
    (element) => element.localName === "tr" && element.getAttribute("data-row-id") !== null,
  );
}

function mountController(
  options: Parameters<typeof createRelationshipTable>[1] = {},
): { host: FakeElement; doc: FakeDocument; controller: RelationshipTableController } {
  const doc = new FakeDocument();
  const host = doc.createElement("div");
  const controller = createRelationshipTable(host, { document: doc, ...options });
  return { host, doc, controller };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Pure projection + bounded path
// ---------------------------------------------------------------------------

describe("relationship table pure projection", () => {
  test("maps the bounded graph projection to subject/relationship/source/standing/dates rows", () => {
    const rows = buildRelationshipRows(FIXTURE);
    expect(rows.map((row) => row.id)).toEqual(["edge-1", "edge-2", "edge-3"]);
    expect(rows[0]).toMatchObject({
      subjectId: "n-handbook",
      subject: "Workshop Handbook",
      subjectKind: "document",
      relationship: "applies_to",
      predicate: "applies_to",
      objectId: "n-project-a",
      object: "Project Alpha",
      source: "handbook@2026-12-01",
      standing: "accepted",
      scopeId: "workshop-a",
      weight: 2,
      description: 'Handbook says "two hours".',
    });
    expect(rows[1]).toMatchObject({
      subject: "Facilities Lead",
      relationship: "approved",
      object: "Four-hour grant",
      source: "approval-42",
      standing: "corroborated",
      value: "4",
      unit: "hours",
      quote: "approved four hours",
    });
    expect(rows[1]?.validAt).toBe(Date.UTC(2026, 11, 5));
    expect(rows[1]?.invalidAt).toBe(Date.UTC(2026, 11, 20));
    expect(rows[2]?.standing).toBe("contested");
    // Standing is normalized and unknown/missing standing is honest.
    expect(rows[0]?.standing).toBe("accepted");
  });

  test("drops dangling, self-loop and duplicate edges and defaults predicate/standing honestly", () => {
    const projection: BoundedGraphProjection = {
      scopeId: "s",
      nodes: [
        { id: "a", name: "Alpha" },
        { id: "b", name: "Beta" },
      ],
      edges: [
        { id: "keep", source: "a", target: "b", predicate: "mentions", weight: 1 },
        { id: "keep", source: "a", target: "b", predicate: "mentions", weight: 2 },
        { source: "a", target: "b", predicate: "mentions", weight: 3 },
        { id: "dangling", source: "a", target: "missing", predicate: "mentions" },
        { id: "self", source: "a", target: "a", predicate: "mentions" },
        { id: "empty", source: "", target: "b", predicate: "mentions" },
      ],
    };
    const rows = buildRelationshipRows(projection);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("keep");
    expect(rows[0]?.standing).toBe("unknown");
    expect(rows[0]?.source).toBe("");

    const fallback = buildRelationshipRows({
      nodes: [
        { id: "a", name: "Alpha" },
        { id: "b", name: "Beta" },
      ],
      edges: [
        { source: { id: "a" }, target: { id: "b" }, standing: "not-a-standing" },
        { id: "reverse", source: "b", target: "a", predicate: "relation" },
      ],
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0]?.predicate).toBe("relation");
    expect(fallback[0]?.standing).toBe("unknown");
    expect(fallback[0]?.object).toBe("Beta");
  });

  test("handles empty shapes, omitted nodes and maxRows bounds deterministically", () => {
    expect(buildRelationshipRows(null)).toEqual([]);
    expect(buildRelationshipRows(undefined)).toEqual([]);
    expect(buildRelationshipRows({ nodes: FIXTURE.nodes, edges: [] })).toEqual([]);
    expect(buildRelationshipRows({ nodes: [], edges: [{ source: "a", target: "b" }] })).toEqual([]);
    const edgesOnly = buildRelationshipRows({ edges: [{ source: "a", target: "b", predicate: "links" }] });
    expect(edgesOnly).toHaveLength(1);
    expect(edgesOnly[0]?.subject).toBe("a");
    expect(edgesOnly[0]?.object).toBe("b");
    expect(buildRelationshipRows(FIXTURE, { maxRows: 2 })).toHaveLength(2);
    expect(buildRelationshipRows(FIXTURE, { maxRows: 0 })).toHaveLength(1);
    expect(normalizeRelationshipStanding(" ACCEPTED ")).toBe("accepted");
    expect(normalizeRelationshipStanding("superseded")).toBe("superseded");
    expect(normalizeRelationshipStanding(undefined)).toBe("unknown");
    expect(normalizeRelationshipStanding("weird")).toBe("unknown");
  });

  test("formats UTC dates deterministically and keeps absent dates honest", () => {
    expect(formatRelationshipDate(Date.UTC(2026, 11, 23, 10, 15, 30, 123))).toBe(
      "2026-12-23T10:15:30.123Z",
    );
    expect(formatRelationshipDate(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(formatRelationshipDate(undefined)).toBeNull();
    expect(formatRelationshipDate(Number.NaN)).toBeNull();
    const strings = getRelationshipTableStrings("en");
    const rows = buildRelationshipRows(FIXTURE);
    expect(relationshipDateParts(rows[0]!, strings).map((part) => part.key)).toEqual([
      "valid",
      "recorded",
    ]);
    expect(relationshipDateParts(rows[1]!, strings).map((part) => part.label)).toEqual([
      "Valid",
      "Until",
      "Recorded",
    ]);
    expect(relationshipDateParts(rows[2]!, strings).map((part) => part.key)).toEqual([
      "valid",
      "recorded",
    ]);
  });

  test("builds a bounded /v1/graph/core path and clamps the node limit to 500", () => {
    expect(buildRelationshipProjectionPath()).toBe(
      "/v1/graph/core?scope=*&limit=120&connectedOnly=true",
    );
    expect(buildRelationshipProjectionPath({ scopeId: "workshop a/b", limit: 9999 })).toBe(
      "/v1/graph/core?scope=workshop%20a%2Fb&limit=500&connectedOnly=true",
    );
    expect(buildRelationshipProjectionPath({ scopeId: "s", limit: 0, connectedOnly: false })).toBe(
      "/v1/graph/core?scope=s&limit=1&connectedOnly=false",
    );
    expect(buildRelationshipProjectionPath({ scopeIds: ["scope-a", "scope-b"], limit: 12.9 })).toBe(
      "/v1/graph/core?scopes=scope-a%2Cscope-b&limit=12&connectedOnly=true",
    );
    expect(buildRelationshipProjectionPath({ scopeId: "s", limit: Number.NaN })).toContain(
      "limit=120",
    );
    expect(buildRelationshipProjectionPath({ scopeId: "s", limit: 10_000 })).not.toContain(
      "limit=10000",
    );
  });
});

// ---------------------------------------------------------------------------
// Static accessible markup
// ---------------------------------------------------------------------------

function leafPaths(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object") return [prefix];
  const out: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out.push(...leafPaths(entry, prefix ? `${prefix}.${key}` : key));
  }
  return out.sort();
}

describe("accessibility markup", () => {
  test("renders a semantic grid with six labeled columns, live status, row selection and contextual action labels", () => {
    const html = renderRelationshipTableHtml(FIXTURE);
    expect(html).toContain(`id="${RELATIONSHIP_TABLE_ID}"`);
    expect(html).toContain(`id="relationship-table-style"`);
    expect(html).toContain(RELATIONSHIP_TABLE_CSS.trim().slice(0, 40));
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-labelledby="relationship-table-title"');
    expect(html).toContain('id="relationship-table-status"');
    expect(html).toContain('role="status" aria-live="polite" aria-atomic="true"');
    expect(html).toContain("3 relationships");
    expect(html).toContain('role="grid"');
    expect(html).toContain("<caption");
    expect(html).toContain('role="columnheader" scope="col">Subject</th>');
    for (const label of ["Subject", "Relationship", "Source", "Standing", "Dates", "Actions"]) {
      expect(html).toContain(`scope="col">${label}</th>`);
    }
    expect(html).toContain('aria-rowcount="4"');
    expect(html).toContain('aria-colcount="6"');
    expect(html).toContain('data-row-id="edge-1"');
    expect(html).toContain('aria-selected="false"');
    expect(html).toContain('data-standing="accepted"');
    expect(html).toContain('>Accepted</span>');
    expect(html).toContain('data-standing="contested"');
    expect(html).toContain('>Contested</span>');
    expect(html).toContain("Workshop Handbook");
    expect(html).toContain("applies_to");
    expect(html).toContain("Project Alpha");
    expect(html).toContain("handbook@2026-12-01");
    expect(html).toContain("2026-12-01T00:00:00.000Z");
    expect(html).toContain("approved");
    expect(html).toContain("4 hours");
    expect(html).toContain('aria-label="Inspect: Facilities Lead approved Four-hour grant"');
    expect(html).toContain('aria-label="Correct: Facilities Lead approved Four-hour grant"');
    expect(html).toContain(">Inspect</button>");
    expect(html).toContain(">Correct</button>");
    // First row is in the roving tab order; the rest are reachable by arrow keys.
    expect(html).toMatch(/data-row-id="edge-1"[^>]*tabindex="0"|tabindex="0"[^>]*data-row-id="edge-1"/u);
    expect(html).toMatch(/data-row-id="edge-2"[^>]*tabindex="-1"|tabindex="-1"[^>]*data-row-id="edge-2"/u);
    // Dates are marked up as time elements with UTC instants.
    expect(html).toContain('<time datetime="2026-12-05T00:00:00.000Z">2026-12-05T00:00:00.000Z</time>');
    expect(html).not.toContain("innerHTML");
  });

  test("selected row and selected-entity sync render explicit accessible state", () => {
    const html = renderRelationshipTableHtml(FIXTURE, {
      selectedRowId: "edge-2",
      selectedEntityId: "n-project-a",
    });
    expect(html).toContain('data-row-id="edge-2"');
    expect(html).toMatch(/data-row-id="edge-2"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-row-id="edge-2"/u);
    expect(html).toMatch(/data-row-id="edge-2"[^>]*tabindex="0"|tabindex="0"[^>]*data-row-id="edge-2"/u);
    expect(html).toContain("Selected: Facilities Lead — approved → Four-hour grant");
    expect(html).toMatch(/data-row-id="edge-1"[^>]*data-incident="true"|data-incident="true"[^>]*data-row-id="edge-1"/u);
    expect(html).toMatch(/data-row-id="edge-3"[^>]*data-incident="true"|data-incident="true"[^>]*data-row-id="edge-3"/u);
    expect(html).not.toMatch(/data-row-id="edge-2"[^>]*data-incident="true"/u);
  });

  test("renders explicit empty, loading and error states without stale rows", () => {
    const empty = renderRelationshipTableHtml({ scopeId: "empty", nodes: [], edges: [] });
    expect(empty).toContain('data-state="empty"');
    expect(empty).toContain('id="relationship-table-empty"');
    expect(empty).toContain("No relationships in the current bounded view.");
    expect(empty).not.toContain('role="grid"');
    expect(empty).not.toContain("edge-1");

    const nodesOnly = renderRelationshipTableHtml({
      nodes: [{ id: "a", name: "Alpha" }],
      edges: [],
    });
    expect(nodesOnly).toContain("No relationships in the current bounded view.");
    expect(nodesOnly).not.toContain('role="grid"');

    const loading = renderRelationshipTableHtml(FIXTURE, { loading: true, message: "Loading page…" });
    expect(loading).toContain('data-state="loading"');
    expect(loading).toContain('aria-busy="true"');
    expect(loading).toContain("Loading page…");
    expect(loading).not.toContain('role="grid"');

    const error = renderRelationshipTableHtml(FIXTURE, { error: 'Scope "b" <forbidden>' });
    expect(error).toContain('data-state="error"');
    expect(error).toContain('role="alert"');
    expect(error).toContain("Unable to load relationships: Scope &quot;b&quot; &lt;forbidden&gt;");
    expect(error).toContain("Relationships unavailable.");
    expect(error).not.toContain('role="grid"');
    expect(error).not.toContain("Workshop Handbook");
  });

  test("English and German catalogs have exact key parity and preserve literal quotes/units", () => {
    const en = RELATIONSHIP_TABLE_STRINGS.en;
    const de = RELATIONSHIP_TABLE_STRINGS.de;
    expect(RELATIONSHIP_TABLE_LOCALES).toEqual(["en", "de"]);
    expect(leafPaths(en)).toEqual(leafPaths(de));
    expect(normalizeRelationshipLocale("de")).toBe("de");
    expect(normalizeRelationshipLocale("fr")).toBe("en");
    expect(de.title).not.toBe(en.title);
    expect(de.columns.subject).toBe("Subjekt");
    expect(de.standings.accepted).toBe("Akzeptiert");
    const custom = getRelationshipTableStrings("de", { columns: { subject: "Thema" } });
    expect(custom.columns.subject).toBe("Thema");
    expect(custom.columns.relationship).toBe("Beziehung");

    const literal: BoundedGraphProjection = {
      scopeId: "literal",
      nodes: [
        { id: "n1", name: 'Projekt "Alpha"' },
        { id: "n2", name: "Werkstatt" },
      ],
      edges: [
        {
          id: "literal-1",
          source: "n1",
          target: "n2",
          predicate: 'erlaubt "4"',
          sourceLabel: '"Anhang 2"',
          standing: "accepted",
          value: "4",
          unit: "hours",
          quote: '"approved" 4 hours',
          recordedAt: Date.UTC(2026, 11, 23),
        },
      ],
    };
    const html = renderRelationshipTableHtml(literal, { locale: "de" });
    expect(html).toContain("Beziehungen");
    expect(html).toContain("Subjekt");
    expect(html).toContain("Quelle");
    expect(html).toContain("Aktionen");
    expect(html).toContain("Prüfen");
    expect(html).toContain("Korrigieren");
    expect(html).toContain("1 Beziehung");
    expect(html).toContain("Akzeptiert");
    expect(html).toContain("Projekt &quot;Alpha&quot;");
    expect(html).toContain("erlaubt &quot;4&quot;");
    expect(html).toContain("4 hours");
    expect(html).toContain("&quot;approved&quot; 4 hours");
    expect(html).toContain("&quot;Anhang 2&quot;");
    expect(html).toContain("Erfasst");
  });

  test("escapes every projection value and never relies on color-only standing", () => {
    const malicious: BoundedGraphProjection = {
      scopeId: "s",
      nodes: [
        { id: "a", name: '<img src=x onerror="alert(1)">&' },
        { id: "b", name: "<script>evil()</script>" },
      ],
      edges: [
        {
          id: 'edge-"quoted"',
          source: "a",
          target: "b",
          predicate: '"><script>boom()</script>',
          sourceLabel: "<b>source</b>",
          description: "A & B < C",
          quote: '<i>"literal"</i>',
          standing: "contested",
        },
      ],
    };
    const html = renderRelationshipTableHtml(malicious);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>source</b>");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;");
    expect(html).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;source&lt;/b&gt;");
    expect(html).toContain("A &amp; B &lt; C");
    expect(html).toContain("Contested");
    expect(html).toContain('data-standing="contested"');

    const unknown = renderRelationshipTableHtml({
      nodes: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ],
      edges: [{ id: "u", source: "a", target: "b", predicate: "p" }],
    });
    expect(unknown).toContain("Unrecorded");
    expect(unknown).toContain('data-standing="unknown"');
  });

  test("supports custom actions and reduced-motion/zoom-safe component CSS", () => {
    const html = renderRelationshipTableHtml(FIXTURE, {
      actions: [{ id: "review", label: "Review", ariaLabel: 'Review "workshop" row' }],
    });
    expect(html).toContain('data-action="review"');
    expect(html).toContain('aria-label="Review &quot;workshop&quot; row"');
    expect(html).toContain(">Review</button>");
    expect(html).not.toContain('data-action="inspect"');
    expect(DEFAULT_RELATIONSHIP_ACTIONS.map((action) => action.id)).toEqual(["inspect", "correct"]);
    expect(RELATIONSHIP_TABLE_CSS).toContain(":focus-visible");
    expect(RELATIONSHIP_TABLE_CSS).toContain("prefers-reduced-motion: reduce");
    expect(RELATIONSHIP_TABLE_CSS).toContain("overflow-x: auto");
    expect(RELATIONSHIP_TABLE_CSS).toContain("outline:");
    expect(RELATIONSHIP_TABLE_CSS).not.toContain("px");
  });
});

// ---------------------------------------------------------------------------
// DOM controller: selection, keyboard traversal, empty/error and stale replies
// ---------------------------------------------------------------------------

describe("relationship table controller", () => {
  test("mounts the table id with accessible structure, renders rows and supports click/action selection", () => {
    const selections: Array<RelationshipSelection | null> = [];
    const actions: Array<{ id: string; rowId: string }> = [];
    const { host, controller } = mountController({
      locale: "en",
      onSelect: (selection) => selections.push(selection),
      onAction: (actionId, row) => actions.push({ id: actionId, rowId: row.id }),
    });
    expect(host.id).toBe("relationship-table");
    expect(host.getAttribute("role")).toBe("region");
    expect(host.getAttribute("data-state")).toBe("empty");
    expect(elementById(host, "relationship-table-empty")).not.toBeNull();
    expect(elementById(host, "relationship-table-status")?.textContent).toContain(
      "No relationships",
    );
    expect(elementById(host, "relationship-table-style")?.textContent).toContain(
      "prefers-reduced-motion",
    );

    const rows = controller.setProjection(FIXTURE);
    expect(rows).toHaveLength(3);
    expect(controller.getRows().map((row) => row.id)).toEqual(["edge-1", "edge-2", "edge-3"]);
    expect(host.getAttribute("data-state")).toBe("ready");
    expect(host.getAttribute("aria-busy")).toBeNull();
    expect(controller.getStatusText()).toBe("3 relationships");
    expect(elementById(host, "relationship-table-status")?.textContent).toBe("3 relationships");
    const table = elementById(host, "relationship-table-grid");
    expect(table).not.toBeNull();
    expect(table?.getAttribute("role")).toBe("grid");
    expect(table?.getAttribute("aria-rowcount")).toBe("4");
    const headers = elementsByTag(host, "th").map((node) => node.textContent);
    expect(headers).toEqual(["Subject", "Relationship", "Source", "Standing", "Dates", "Actions"]);
    expect(elementsByTag(host, "th").every((th) => th.getAttribute("scope") === "col")).toBe(true);

    const renderedRows = rowsIn(host);
    expect(renderedRows).toHaveLength(3);
    expect(renderedRows[0]?.textContent).toContain("Workshop Handbook");
    expect(renderedRows[0]?.textContent).toContain("applies_to");
    expect(renderedRows[0]?.textContent).toContain("Project Alpha");
    expect(renderedRows[0]?.textContent).toContain("handbook@2026-12-01");
    expect(renderedRows[0]?.textContent).toContain("Accepted");
    expect(renderedRows[0]?.textContent).toContain("2026-12-01T00:00:00.000Z");
    expect(renderedRows[0]?.textContent).toContain("Inspect");
    expect(renderedRows[0]?.textContent).toContain("Correct");
    expect(renderedRows[0]?.getAttribute("tabindex")).toBe("0");
    expect(renderedRows[1]?.getAttribute("tabindex")).toBe("-1");
    expect(renderedRows[0]?.getAttribute("aria-selected")).toBe("false");

    renderedRows[0]?.click();
    expect(selections).toHaveLength(1);
    expect(selections[0]?.rowId).toBe("edge-1");
    expect(selections[0]?.subject).toBe("Workshop Handbook");
    expect(renderedRows[0]?.getAttribute("aria-selected")).toBe("true");
    expect(renderedRows[0]?.getAttribute("data-selected")).toBe("true");
    expect(controller.getSelection()?.edgeId).toBe("edge-1");
    expect(controller.getStatusText()).toBe("Selected: Workshop Handbook — applies_to → Project Alpha");
    expect(elementById(host, "relationship-table-status")?.textContent).toContain("Selected:");

    const correctButton = walkElements(renderedRows[1]!).find(
      (node) => node.getAttribute("data-action") === "correct",
    );
    expect(correctButton?.getAttribute("aria-label")).toBe(
      "Correct: Facilities Lead approved Four-hour grant",
    );
    correctButton?.click();
    expect(actions).toEqual([{ id: "correct", rowId: "edge-2" }]);
    expect(selections).toHaveLength(2);
    expect(selections[1]?.rowId).toBe("edge-2");
    expect(renderedRows[1]?.getAttribute("aria-selected")).toBe("true");
    expect(renderedRows[0]?.getAttribute("aria-selected")).toBe("false");
    controller.destroy();
  });

  test("roving keyboard navigation reaches the whole result list and Enter/Space selects", () => {
    const projection = fixtureWithEdges(6);
    const selections: Array<RelationshipSelection | null> = [];
    const { host, doc, controller } = mountController({
      pageSize: 2,
      onSelect: (selection) => selections.push(selection),
    });
    controller.setProjection(projection);
    let rows = rowsIn(host);
    expect(rows).toHaveLength(6);
    expect(controller.focusRow(0)).toBe(true);
    expect(doc.activeElement).toBe(rows[0] ?? null);
    expect(rows[0]?.getAttribute("tabindex")).toBe("0");
    expect(rows[1]?.getAttribute("tabindex")).toBe("-1");

    const down = doc.keydown(rows[0]!, "ArrowDown");
    expect(down.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(rows[1] ?? null);
    expect(rows[1]?.getAttribute("tabindex")).toBe("0");
    expect(rows[0]?.getAttribute("tabindex")).toBe("-1");

    doc.keydown(rows[1]!, "End");
    expect(doc.activeElement).toBe(rows[5] ?? null);
    expect(rows[5]?.getAttribute("tabindex")).toBe("0");
    doc.keydown(rows[5]!, "Home");
    expect(doc.activeElement).toBe(rows[0] ?? null);
    doc.keydown(rows[0]!, "PageDown");
    expect(doc.activeElement).toBe(rows[2] ?? null);
    doc.keydown(rows[2]!, "PageUp");
    expect(doc.activeElement).toBe(rows[0] ?? null);
    doc.keydown(rows[0]!, "ArrowUp");
    expect(doc.activeElement).toBe(rows[0] ?? null);

    // Reach a later result (beyond the first screen) and select it.
    doc.keydown(rows[0]!, "End");
    const enter = doc.keydown(rows[5]!, "Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(selections.at(-1)?.rowId).toBe("edge-5");
    expect(rows[5]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[0]?.getAttribute("aria-selected")).toBe("false");
    expect(controller.getStatusText()).toContain("Entity 5");

    // Space selects the focused row; arrows also work from an action button.
    doc.keydown(rows[5]!, "Home");
    const space = doc.keydown(rows[0]!, " ");
    expect(space.defaultPrevented).toBe(true);
    expect(selections.at(-1)?.rowId).toBe("edge-0");
    const firstAction = walkElements(rows[0]!).find(
      (node) => node.getAttribute("data-action") === "inspect",
    );
    expect(firstAction).toBeDefined();
    doc.keydown(firstAction!, "ArrowDown");
    expect(doc.activeElement).toBe(rows[1] ?? null);
    rows = rowsIn(host);
    expect(rows[1]?.getAttribute("tabindex")).toBe("0");
    controller.destroy();
  });

  test("syncs external graph selection bidirectionally without stale incident marks", () => {
    const selections: Array<RelationshipSelection | null> = [];
    const { host, controller } = mountController({
      onSelect: (selection) => selections.push(selection),
    });
    controller.setProjection(FIXTURE);
    expect(controller.syncGraphSelection({ edgeId: "edge-2" })?.id).toBe("edge-2");
    expect(selections).toHaveLength(0);
    let rows = rowsIn(host);
    expect(rows[1]?.getAttribute("aria-selected")).toBe("true");
    expect(controller.getStatusText()).toContain("Facilities Lead");

    expect(controller.syncGraphSelection({ entityId: "n-project-a" })?.id).toBe("edge-1");
    expect(selections).toHaveLength(0);
    rows = rowsIn(host);
    expect(rows[0]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[0]?.getAttribute("data-incident")).toBe("true");
    expect(rows[2]?.getAttribute("data-incident")).toBe("true");
    expect(rows[1]?.getAttribute("data-incident")).toBeNull();

    expect(controller.syncGraphSelection({ entityId: "n-missing" })).toBeNull();
    expect(controller.getSelection()).toBeNull();
    expect(controller.getStatusText()).toBe("3 relationships");
    rows = rowsIn(host);
    expect(rows.every((row) => row.getAttribute("aria-selected") === "false")).toBe(true);
    expect(rows.every((row) => row.getAttribute("data-incident") === null)).toBe(true);

    expect(controller.select("edge-2")?.id).toBe("edge-2");
    expect(selections.at(-1)?.edgeId).toBe("edge-2");
    expect(controller.select("not-found")).toBeNull();
    expect(controller.getSelection()).toBeNull();
    expect(selections.at(-1)).toBeNull();
    expect(controller.focusSelected()).toBe(true);
    expect(controller.getRows()).toHaveLength(3);
    controller.destroy();
  });

  test("replaces empty, loading and error states without stale rows", () => {
    const { host, controller } = mountController();
    controller.setProjection(FIXTURE);
    expect(rowsIn(host)).toHaveLength(3);

    controller.setProjection({ scopeId: "workshop-a", nodes: FIXTURE.nodes, edges: [] });
    expect(rowsIn(host)).toHaveLength(0);
    expect(elementById(host, "relationship-table-empty")).not.toBeNull();
    expect(host.textContent).toContain("No relationships in the current bounded view.");
    expect(host.textContent).not.toContain("Workshop Handbook");
    expect(controller.getStatusText()).toContain("No relationships");

    controller.setProjection(FIXTURE);
    controller.setLoading("Fetching bounded projection…");
    expect(host.getAttribute("data-state")).toBe("loading");
    expect(host.getAttribute("aria-busy")).toBe("true");
    expect(rowsIn(host)).toHaveLength(0);
    expect(elementById(host, "relationship-table-loading")?.textContent).toBe(
      "Fetching bounded projection…",
    );
    expect(host.textContent).not.toContain("Workshop Handbook");

    controller.setProjection(FIXTURE);
    controller.setError('Forbidden "scope-b"');
    expect(host.getAttribute("data-state")).toBe("error");
    expect(host.getAttribute("aria-busy")).toBeNull();
    expect(rowsIn(host)).toHaveLength(0);
    const alert = elementById(host, "relationship-table-error");
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toBe('Unable to load relationships: Forbidden "scope-b"');
    expect(host.textContent).not.toContain("Facilities Lead");
    expect(controller.getStatusText()).toBe("Relationships unavailable.");

    controller.setProjection(FIXTURE);
    expect(elementById(host, "relationship-table-error")).toBeNull();
    expect(rowsIn(host)).toHaveLength(3);
    controller.destroy();
  });

  test("clears stale rows on scope and authorization change and discards superseded replies", async () => {
    const { host, controller } = mountController();
    controller.setContext({ scopeId: "scope-a", authorization: "reader-token-1" });
    controller.setProjection(FIXTURE);
    expect(controller.setContext({ scopeId: "scope-a", authorization: "reader-token-1" })).toBe(false);
    expect(rowsIn(host)).toHaveLength(3);
    expect(controller.setContext({ scopeId: "scope-b", authorization: "reader-token-1" })).toBe(true);
    expect(controller.getRows()).toEqual([]);
    expect(rowsIn(host)).toHaveLength(0);
    expect(host.textContent).not.toContain("Workshop Handbook");
    expect(host.getAttribute("data-state")).toBe("empty");

    // A reply from the old scope/authorization context never lands.
    controller.setContext({ scopeId: "scope-a", authorization: "reader-token-1" });
    controller.setProjection(FIXTURE);
    const oldScope = deferred<BoundedGraphProjection>();
    const oldScopeLoad = controller.load(() => oldScope.promise);
    expect(host.getAttribute("data-state")).toBe("loading");
    expect(rowsIn(host)).toHaveLength(0);
    expect(controller.setContext({ scopeId: "scope-b", authorization: "reader-token-1" })).toBe(true);
    oldScope.resolve(FIXTURE);
    expect(await oldScopeLoad).toBeNull();
    expect(controller.getRows()).toEqual([]);
    expect(host.textContent).not.toContain("Workshop Handbook");

    const oldAuth = deferred<BoundedGraphProjection>();
    controller.setContext({ scopeId: "scope-b", authorization: "reader-token-2" });
    const oldAuthLoad = controller.load(() => oldAuth.promise);
    expect(controller.setContext({ scopeId: "scope-b", authorization: "reader-token-3" })).toBe(true);
    oldAuth.resolve(FIXTURE);
    expect(await oldAuthLoad).toBeNull();
    expect(controller.getRows()).toEqual([]);
    controller.destroy();
  });

  test("discards superseded same-context replies and stale rejections, keeps the newest result", async () => {
    const { host, controller } = mountController();
    controller.setContext({ scopeId: "scope-a", authorization: "token-a" });
    const first = deferred<BoundedGraphProjection>();
    const second = deferred<BoundedGraphProjection>();
    const firstLoad = controller.load(() => first.promise);
    const secondLoad = controller.load(() => second.promise);
    second.resolve(FIXTURE);
    const secondRows = await secondLoad;
    expect(secondRows?.map((row) => row.id)).toEqual(["edge-1", "edge-2", "edge-3"]);
    first.resolve(fixtureWithEdges(1));
    expect(await firstLoad).toBeNull();
    expect(controller.getRows().map((row) => row.id)).toEqual(["edge-1", "edge-2", "edge-3"]);
    expect(rowsIn(host)).toHaveLength(3);

    const supersededError = deferred<BoundedGraphProjection>();
    const latest = deferred<BoundedGraphProjection>();
    const errorLoad = controller.load(() => supersededError.promise);
    const latestLoad = controller.load(() => latest.promise);
    latest.resolve(fixtureWithEdges(2));
    expect((await latestLoad)?.map((row) => row.id)).toEqual(["edge-0", "edge-1"]);
    supersededError.reject(new Error("stale failure"));
    expect(await errorLoad).toBeNull();
    expect(elementById(host, "relationship-table-error")).toBeNull();
    expect(controller.getRows().map((row) => row.id)).toEqual(["edge-0", "edge-1"]);
    expect(controller.getStatusText()).toBe("2 relationships");
    controller.destroy();
  });

  test("captures loader context, shows current load errors and recovers on the next result", async () => {
    const { host, controller } = mountController();
    let seenContext: unknown = null;
    const rows = await controller.load(
      (context) => {
        seenContext = context;
        return FIXTURE;
      },
      { scopeId: "scope-c", authorization: "token-c" },
    );
    expect(rows).toHaveLength(3);
    expect(seenContext).toEqual({ scopeId: "scope-c", authorization: "token-c" });
    expect(controller.getContext()).toEqual({ scopeId: "scope-c", authorization: "token-c" });

    const failed = await controller.load(() => Promise.reject(new Error('Boom "quoted" <x>')));
    expect(failed).toBeNull();
    expect(controller.getRows()).toEqual([]);
    expect(host.getAttribute("data-state")).toBe("error");
    expect(elementById(host, "relationship-table-error")?.textContent).toBe(
      'Unable to load relationships: Boom "quoted" <x>',
    );
    expect(host.textContent).not.toContain("Workshop Handbook");

    const recovered = await controller.load(() => FIXTURE);
    expect(recovered).toHaveLength(3);
    expect(elementById(host, "relationship-table-error")).toBeNull();
    expect(controller.getStatusText()).toBe("3 relationships");
    controller.destroy();
  });

  test("switches locales without translating literals, restores focus and tears down cleanly", async () => {
    const { host, doc, controller } = mountController({ locale: "en" });
    controller.setProjection(FIXTURE);
    expect(controller.focusRow("edge-2")).toBe(true);
    expect(doc.activeElement?.getAttribute("data-row-id")).toBe("edge-2");
    const activeBefore = doc.activeElement;

    // A re-render while the table holds focus restores focus to the same row.
    controller.setProjection(FIXTURE);
    expect(doc.activeElement).not.toBe(activeBefore);
    expect(doc.activeElement?.getAttribute("data-row-id")).toBe("edge-2");
    expect(doc.activeElement?.getAttribute("tabindex")).toBe("0");
    const rows = rowsIn(host);
    expect(rows[1]?.textContent).toContain("4 hours");
    expect(rows[1]?.textContent).toContain("approved four hours");

    controller.setLocale("de");
    expect(host.getAttribute("data-locale")).toBe("de");
    expect(controller.getStatusText()).toBe("3 Beziehungen");
    expect(elementsByTag(host, "th").map((node) => node.textContent)).toEqual([
      "Subjekt",
      "Beziehung",
      "Quelle",
      "Status",
      "Daten",
      "Aktionen",
    ]);
    expect(rowsIn(host)[1]?.textContent).toContain("4 hours");
    expect(rowsIn(host)[1]?.textContent).toContain("approved four hours");
    expect(rowsIn(host)[1]?.textContent).toContain("Bestätigt");
    expect(rowsIn(host)[1]?.textContent).toContain("Korrigieren");

    controller.destroy();
    expect(host.childNodes).toHaveLength(0);
    expect(controller.setProjection(FIXTURE)).toEqual([]);
    expect(await controller.load(() => FIXTURE)).toBeNull();
    controller.setError("ignored after destroy");
    expect(host.childNodes).toHaveLength(0);
  });
});
