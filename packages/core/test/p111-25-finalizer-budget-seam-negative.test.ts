/**
 * Wave 111 lane 1 negative controls: the shared internal combined-budget and
 * mode-selection seam.
 *
 * Counterexamples:
 *   CE1/CE2/CE3: at a tight budget that fits only one half of a contested
 *   conflict group, p74 and p63 must withhold the group atomically — never
 *   return one side of a conflict group.
 *   CE4: static source ownership rejects duplicate mode-selection or
 *   conflict-group-key helpers left in p63/p74 and rejects any re-export of
 *   finalizer-budget-seam from packages/core/src/index.ts.
 *
 * Matched clean controls: at the exact combined fit both conflict sides and
 * the support item survive with a clean p74 verifier audit, and a clean tree
 * with one internal seam imported by p63/p74 passes the static detector.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import {
  finalizeRecallResponse,
  measurePinnedTokens,
} from "../src/p63-recall-finalizer.ts";
import {
  finalizeAnyRecallResponse,
  verifyFinalizedResponseConsistency,
} from "../src/p74-unified-finalizer.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope-p111-25-budget-seam";
const QUERY = "What is the renewal notice window?";
const SUPPORT_ID = "support";
const SIDE_A_ID = "side-a";
const SIDE_B_ID = "side-b";
const SUPPORT_CONTENT = "Renewal terms depend on written notice.";
const SIDE_A_CONTENT =
  "The renewal notice window is thirty days before term end.";
const SIDE_B_CONTENT =
  "The renewal notice window is seven days before term end.";

type ConflictGroupField = "conflictGroupId" | "conflictGroup" | "conflict_group_id";

type ConflictRecallItem = RecallItem & {
  conflictGroupId?: string;
  conflictGroup?: string;
  conflict_group_id?: string;
};

interface ConflictSide {
  id: string;
  content: string;
}

function makeEvidence(id: string, content: string, score = 1): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: SCOPE,
    score,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "upload://lease.md",
  };
}

function makeStats(returned: number): RecallStats {
  return {
    scopeId: SCOPE,
    query: QUERY,
    k: 8,
    fts: { candidates: returned, bestScore: returned > 0 ? 1 : 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: returned,
    returned,
    abstained: returned === 0,
    elapsedMs: 1,
  };
}

function makeConflictBelief(input: {
  id: string;
  content: string;
  score: number;
  altId: string;
  altContent: string;
  group?: string;
  groupField?: ConflictGroupField;
}): ConflictRecallItem {
  const item: ConflictRecallItem = {
    ...makeEvidence(input.id, input.content, input.score),
    type: "belief",
    kind: "fact",
    standing: "contested",
    claimKey: "claim:renewal.notice.window",
    contestedAlternatives: [
      {
        beliefId: input.altId,
        content: input.altContent,
        standing: "proposed",
        authorPrincipalId: "agent:p111-25-other",
      },
    ],
  };
  if (input.group !== undefined && input.groupField !== undefined) {
    item[input.groupField] = input.group;
  }
  return item;
}

function makeResponse(items: readonly RecallItem[]): RecallResponse {
  return {
    status: "ok",
    items: [...items],
    watchDeltas: [],
    fencedContext: "",
    stats: makeStats(items.length),
    instruction: false,
  };
}

/** Independent combined agent-visible token accounting for the fixtures. */
function combinedVisibleTokens(response: RecallResponse): number {
  const fence = response.fencedContext ?? "";
  let total = fence.length > 0 ? measurePinnedTokens(fence) : 0;
  for (const item of response.items) {
    for (const alternative of item.contestedAlternatives ?? []) {
      if (fence.includes(alternative.content)) continue;
      const line = `[alternative ${alternative.beliefId} standing=${alternative.standing}] ${alternative.content}`;
      total += measurePinnedTokens(line);
    }
  }
  if (Array.isArray(response.watchDeltas) && response.watchDeltas.length > 0) {
    total += measurePinnedTokens(JSON.stringify(response.watchDeltas) ?? "");
  }
  if (response.livingBlocks !== undefined) {
    total += measurePinnedTokens(JSON.stringify(response.livingBlocks) ?? "");
  }
  if (response.explanation !== undefined) {
    total += measurePinnedTokens(JSON.stringify(response.explanation) ?? "");
  }
  return total;
}

function assertNoHalfConflict(
  response: RecallResponse,
  sides: readonly ConflictSide[],
): void {
  const present = sides.filter((side) =>
    response.items.some((item) => item.id === side.id),
  );
  expect(present.length === 0 || present.length === sides.length).toBe(true);
  for (const side of sides) {
    const inItems = response.items.some((item) => item.id === side.id);
    expect(response.fencedContext.includes(side.id)).toBe(inItems);
    if (!inItems) {
      expect(response.fencedContext.includes(side.content)).toBe(false);
    }
  }
}

function p74ConflictFixture(groupField: ConflictGroupField): {
  input: RecallResponse;
  support: RecallItem;
  sideA: ConflictRecallItem;
  sideB: ConflictRecallItem;
} {
  const support = makeEvidence(SUPPORT_ID, SUPPORT_CONTENT, 1);
  const sideA = makeConflictBelief({
    id: SIDE_A_ID,
    content: SIDE_A_CONTENT,
    score: 0.99,
    altId: `${SIDE_A_ID}-alt`,
    altContent: `Short counterposition for ${SIDE_A_ID}.`,
    group: "group:renewal-window",
    groupField,
  });
  const sideB = makeConflictBelief({
    id: SIDE_B_ID,
    content: SIDE_B_CONTENT,
    score: 0.98,
    altId: `${SIDE_B_ID}-alt`,
    altContent: `Short counterposition for ${SIDE_B_ID}.`,
    group: "group:renewal-window",
    groupField,
  });
  return {
    input: makeResponse([support, sideA, sideB]),
    support,
    sideA,
    sideB,
  };
}

function expectP74AtomicConflict(
  groupField: ConflictGroupField,
): void {
  const { input, support, sideA, sideB } = p74ConflictFixture(groupField);
  const sides: ConflictSide[] = [
    { id: SIDE_A_ID, content: SIDE_A_CONTENT },
    { id: SIDE_B_ID, content: SIDE_B_CONTENT },
  ];

  const full = finalizeAnyRecallResponse(input, {
    route: "single_scope",
    maxTokens: 100_000,
  });
  expect(full.audit.ok).toBe(true);
  expect(full.audit.issues).toEqual([]);
  expect(full.response.items.map((item) => item.id)).toEqual([
    SUPPORT_ID,
    SIDE_A_ID,
    SIDE_B_ID,
  ]);
  const exactFit = combinedVisibleTokens(full.response);

  const singleSide = finalizeAnyRecallResponse(
    makeResponse([support, sideA]),
    { route: "single_scope", maxTokens: 100_000 },
  );
  expect(singleSide.audit.ok).toBe(true);
  const singleFit = combinedVisibleTokens(singleSide.response);
  expect(singleFit).toBeLessThan(exactFit);

  // Matched clean control: at the exact combined fit both conflict sides stay.
  const exact = finalizeAnyRecallResponse(input, {
    route: "single_scope",
    maxTokens: exactFit,
  });
  expect(exact.audit.ok).toBe(true);
  expect(exact.audit.issues).toEqual([]);
  expect(exact.response.items.map((item) => item.id)).toEqual([
    SUPPORT_ID,
    SIDE_A_ID,
    SIDE_B_ID,
  ]);
  expect(combinedVisibleTokens(exact.response)).toBeLessThanOrEqual(exactFit);
  expect(exact.response.fencedContext).toContain(SIDE_A_CONTENT);
  expect(exact.response.fencedContext).toContain(SIDE_B_CONTENT);
  const verifyExact = verifyFinalizedResponseConsistency(exact.response, {
    route: "single_scope",
    maxTokens: exactFit,
  });
  expect(verifyExact.ok).toBe(true);
  expect(verifyExact.issues).toEqual([]);

  // Counterexample: a flat packer would keep support+side-a at these budgets.
  for (const budget of [exactFit - 1, singleFit]) {
    const tight = finalizeAnyRecallResponse(input, {
      route: "single_scope",
      maxTokens: budget,
    });
    expect(combinedVisibleTokens(tight.response)).toBeLessThanOrEqual(budget);
    expect(tight.audit.ok).toBe(true);
    expect(tight.audit.issues).toEqual([]);
    expect(
      tight.response.items.some(
        (item) => item.id === SIDE_A_ID || item.id === SIDE_B_ID,
      ),
    ).toBe(false);
    assertNoHalfConflict(tight.response, sides);
    expect(tight.response.fencedContext).not.toContain(SIDE_A_CONTENT);
    expect(tight.response.fencedContext).not.toContain(SIDE_B_CONTENT);
  }
}

function p63ConflictFixture(): {
  input: RecallResponse;
  sideA: ConflictRecallItem;
  sideB: ConflictRecallItem;
} {
  const support = makeEvidence(SUPPORT_ID, SUPPORT_CONTENT, 1);
  const sideA = makeConflictBelief({
    id: SIDE_A_ID,
    content: SIDE_A_CONTENT,
    score: 0.99,
    altId: SIDE_B_ID,
    altContent: SIDE_B_CONTENT,
  });
  const sideB = makeConflictBelief({
    id: SIDE_B_ID,
    content: SIDE_B_CONTENT,
    score: 0.98,
    altId: SIDE_A_ID,
    altContent: SIDE_A_CONTENT,
  });
  return {
    input: makeResponse([support, sideA, sideB]),
    sideA,
    sideB,
  };
}

function finalizeP63(input: RecallResponse, maxTokens: number): RecallResponse {
  return finalizeRecallResponse({
    response: input,
    query: QUERY,
    k: 8,
    maxTokens,
    defaultPackedSufficiency: false,
    conflictVisible: true,
  });
}

function expectP63AtomicConflict(): void {
  const { input } = p63ConflictFixture();
  const sides: ConflictSide[] = [
    { id: SIDE_A_ID, content: SIDE_A_CONTENT },
    { id: SIDE_B_ID, content: SIDE_B_CONTENT },
  ];

  const full = finalizeP63(input, 100_000);
  expect(full.items.map((item) => item.id)).toEqual([
    SUPPORT_ID,
    SIDE_A_ID,
    SIDE_B_ID,
  ]);
  expect(full.explanation?.qfsrDecision?.route).toBe("conflict");
  expect(full.explanation?.qfsrDecision?.conflictUnderpacked).toBe(false);
  const exactFenceFit = measurePinnedTokens(full.fencedContext);
  expect(exactFenceFit).toBeGreaterThan(0);

  // Matched clean control: the whole conflict group fits at exact fence fit.
  const exact = finalizeP63(input, exactFenceFit);
  expect(exact.status).toBe("ok");
  expect(exact.items.map((item) => item.id)).toEqual([
    SUPPORT_ID,
    SIDE_A_ID,
    SIDE_B_ID,
  ]);
  expect(exact.fencedContext).toContain(SIDE_A_CONTENT);
  expect(exact.fencedContext).toContain(SIDE_B_CONTENT);
  expect(combinedVisibleTokens(exact)).toBeLessThanOrEqual(exactFenceFit);

  // Counterexample: one token short must not split the conflict group.
  const tightBudget = exactFenceFit - 1;
  const tight = finalizeP63(input, tightBudget);
  expect(combinedVisibleTokens(tight)).toBeLessThanOrEqual(tightBudget);
  expect(
    tight.items.some((item) => item.id === SIDE_A_ID || item.id === SIDE_B_ID),
  ).toBe(false);
  assertNoHalfConflict(tight, sides);
  expect(tight.fencedContext).not.toContain(SIDE_A_CONTENT);
  expect(tight.fencedContext).not.toContain(SIDE_B_CONTENT);
  const receipt = JSON.stringify(tight);
  expect(
    /conflict_underpacked|conflict_counter_side|conflict_group/.test(receipt),
  ).toBe(true);
}

// ---------------------------------------------------------------------------
// Static ownership seam check
// ---------------------------------------------------------------------------

interface SourceHit {
  path: string;
  line: number;
  symbol: string;
  kind: string;
  snippet: string;
}

const CORE_SRC = resolve(import.meta.dir, "../src");

function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let state: "code" | "single" | "double" | "template" | "line" | "block" =
    "code";
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        index += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        index += 2;
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out += ch;
      index += 1;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      } else {
        out += " ";
      }
      index += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        index += 2;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }
    if (ch === "\\") {
      out += ch + (next ?? "");
      index += 2;
      continue;
    }
    const closes =
      (state === "single" && ch === "'") ||
      (state === "double" && ch === '"') ||
      (state === "template" && ch === "`");
    if (closes) state = "code";
    out += ch;
    index += 1;
  }
  return out;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function snippetForLine(lines: readonly string[], lineNumber: number): string {
  return (lines[lineNumber - 1] ?? "").trim().slice(0, 180);
}

function isConflictGroupHelperName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.includes("conflict") &&
    lower.includes("group") &&
    (lower.includes("key") || lower.includes("grouping"))
  );
}

function isModeSelectionHelperName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "getminimal" ||
    lower === "getnone" ||
    lower === "fullcandidate" ||
    lower === "minimalcandidate" ||
    lower === "nonecandidate"
  );
}

function analyzeModuleForDuplicateHelpers(
  path: string,
  source: string,
): SourceHit[] {
  const stripped = stripComments(source);
  const lines = stripped.split("\n");
  const hits: SourceHit[] = [];
  const patterns = [
    {
      kind: "function-declaration",
      regex: /(?:\bexport\s+)?\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/gu,
    },
    {
      kind: "arrow-declaration",
      regex:
        /(?:\bexport\s+)?\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gu,
    },
    {
      kind: "type-declaration",
      regex: /(?:\bexport\s+)?\b(?:type|interface)\s+([A-Za-z_$][\w$]*)\b/gu,
    },
    {
      kind: "variable-declaration",
      regex: /(?:\bexport\s+)?\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gu,
    },
  ] as const;

  for (const { kind, regex } of patterns) {
    for (const match of stripped.matchAll(regex)) {
      const symbol = match[1];
      if (symbol === undefined) continue;
      const line = lineAt(stripped, match.index ?? 0);
      let helperKind: string | undefined;
      if (isConflictGroupHelperName(symbol)) {
        const body = lines.slice(line - 1, line + 24).join("\n");
        const readsExplicitGroupFields =
          /["']conflictGroupId["']/u.test(body) &&
          /["']conflict_group_id["']/u.test(body);
        if (readsExplicitGroupFields) {
          helperKind = "duplicate-conflict-group-helper";
        }
      } else if (isModeSelectionHelperName(symbol)) {
        helperKind = "duplicate-mode-selection-helper";
      }
      if (helperKind === undefined) continue;
      hits.push({
        path,
        line,
        symbol,
        kind: helperKind,
        snippet: snippetForLine(lines, line),
      });
    }
  }

  for (const match of stripped.matchAll(/["'`](?:group|claim):/gu)) {
    const line = lineAt(stripped, match.index ?? 0);
    hits.push({
      path,
      line,
      symbol: match[0],
      kind: "inline-conflict-group-key",
      snippet: snippetForLine(lines, line),
    });
  }

  for (const match of stripped.matchAll(
    /\b(?:runFinalizeMode|buildCandidate)\(\s*["'](?:minimal|none)["']\s*\)/gu,
  )) {
    const line = lineAt(stripped, match.index ?? 0);
    hits.push({
      path,
      line,
      symbol: match[0],
      kind: "inline-mode-selection",
      snippet: snippetForLine(lines, line),
    });
  }

  const unique = new Map<string, SourceHit>();
  for (const hit of hits) {
    unique.set(`${hit.path}:${hit.line}:${hit.kind}:${hit.symbol}`, hit);
  }
  return [...unique.values()].sort(
    (a, b) =>
      a.line - b.line || a.symbol.localeCompare(b.symbol) || a.kind.localeCompare(b.kind),
  );
}

function findStatementsReferencing(
  source: string,
  needle: string,
): Array<{ offset: number; statement: string }> {
  const stripped = stripComments(source);
  const results: Array<{ offset: number; statement: string }> = [];
  const specifier = new RegExp(`["'][^"']*${needle}[^"']*["']`, "gu");
  for (const match of stripped.matchAll(specifier)) {
    const offset = match.index ?? 0;
    const start = stripped.lastIndexOf(";", offset) + 1;
    const nextSemicolon = stripped.indexOf(";", offset + match[0].length);
    const end = nextSemicolon < 0 ? stripped.length : nextSemicolon + 1;
    results.push({
      offset,
      statement: stripped.slice(start, end).trim(),
    });
  }
  return results;
}

function importsBudgetSeam(source: string): boolean {
  return findStatementsReferencing(source, "finalizer-budget-seam").some(
    (entry) => /\bimport\b/.test(entry.statement),
  );
}

function importedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\{([\s\S]*?)\}/u.exec(statement);
  if (braces !== null) {
    for (const raw of (braces[1] ?? "").split(",")) {
      const cleaned = raw
        .trim()
        .replace(/^type\s+/u, "")
        .split(/\s+as\s+/u)[0];
      if (cleaned !== undefined && /^[A-Za-z_$][\w$]*$/u.test(cleaned)) {
        names.push(cleaned);
      }
    }
  }
  const namespace = /\*\s+as\s+([A-Za-z_$][\w$]*)/u.exec(statement);
  if (namespace !== null) names.push(namespace[1]!);
  return names;
}

function exportedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\bexport\s*\{([\s\S]*?)\}/u.exec(statement);
  if (braces === null) return names;
  for (const raw of (braces[1] ?? "").split(",")) {
    const cleaned = raw
      .trim()
      .replace(/^type\s+/u, "")
      .split(/\s+as\s+/u)[0];
    if (cleaned !== undefined && /^[A-Za-z_$][\w$]*$/u.test(cleaned)) {
      names.push(cleaned);
    }
  }
  return names;
}

function findIndexSeamExports(
  indexSource: string,
): Array<{ kind: string; statement: string }> {
  const stripped = stripComments(indexSource);
  const seamStatements = findStatementsReferencing(
    stripped,
    "finalizer-budget-seam",
  );
  const violations: Array<{ kind: string; statement: string }> = [];
  const importedSymbols = new Set<string>();

  for (const entry of seamStatements) {
    if (/\bexport\b/u.test(entry.statement)) {
      violations.push({ kind: "direct-export", statement: entry.statement });
    }
    if (/\bimport\b/u.test(entry.statement)) {
      for (const name of importedNamesFromStatement(entry.statement)) {
        importedSymbols.add(name);
      }
    }
  }

  if (importedSymbols.size > 0) {
    for (const match of stripped.matchAll(/\bexport\s*\{[\s\S]*?\}/gu)) {
      const statement = match[0].trim();
      if (statement.includes("finalizer-budget-seam")) continue;
      for (const exported of exportedNamesFromStatement(statement)) {
        if (importedSymbols.has(exported)) {
          violations.push({ kind: "indirect-export", statement });
        }
      }
    }
  }
  return violations;
}

function listTsFiles(root: string, current = root, out: string[] = []): string[] {
  for (const entry of readdirSync(current).sort()) {
    const full = join(current, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      listTsFiles(root, full, out);
      continue;
    }
    if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("p111-25 budget seam negative controls", () => {
  test("p74 withholds a contested conflict group atomically at tight budgets (conflictGroupId)", () => {
    expectP74AtomicConflict("conflictGroupId");
  });

  test("p74 conflictGroup and conflict_group_id aliases withhold atomically", () => {
    expectP74AtomicConflict("conflictGroup");
    expectP74AtomicConflict("conflict_group_id");
  });

  test("p63 withholds a claimKey contested conflict group atomically at tight budget", () => {
    expectP63AtomicConflict();
  });

  test("static detectors catch injected duplicate helpers and seam re-exports", () => {
    const dirtyP63 = [
      'function packingConflictGroupKey(item) { const keys = ["conflictGroupId", "conflict_group_id"]; return keys.length + `group:${item.id}`; }',
      'const fullCandidate = runFinalizeMode("full");',
      "let minimalCandidate;",
      "const getMinimal = () => (minimalCandidate ??= runFinalizeMode('minimal'));",
      "const getNone = () => (noneCandidate ??= runFinalizeMode('none'));",
    ].join("\n");
    const hits63 = analyzeModuleForDuplicateHelpers(
      "p63-recall-finalizer.ts",
      dirtyP63,
    );
    expect(
      hits63.some(
        (hit) =>
          hit.kind === "duplicate-conflict-group-helper" ||
          (hit.kind === "inline-conflict-group-key" &&
            hit.symbol.includes("group:")),
      ),
    ).toBe(true);
    expect(
      hits63.some(
        (hit) =>
          hit.kind === "duplicate-mode-selection-helper" &&
          hit.symbol === "fullCandidate",
      ),
    ).toBe(true);
    expect(
      hits63.some(
        (hit) =>
          hit.kind === "duplicate-mode-selection-helper" &&
          hit.symbol === "getMinimal",
      ),
    ).toBe(true);
    expect(
      hits63.some(
        (hit) =>
          hit.kind === "duplicate-mode-selection-helper" &&
          hit.symbol === "getNone",
      ),
    ).toBe(true);
    expect(
      hits63.some((hit) => hit.kind === "inline-mode-selection"),
    ).toBe(true);

    const dirtyP74 = [
      'function p74ConflictGroupKey(item) { const keys = ["conflictGroupId", "conflict_group_id"]; return keys.length + `claim:${item.claimKey}`; }',
      'const fullCandidate = buildCandidate("full");',
      "let noneCandidate;",
      "const getMinimal = () => (minimalCandidate ??= buildCandidate('minimal'));",
      "const getNone = () => (noneCandidate ??= buildCandidate('none'));",
    ].join("\n");
    const hits74 = analyzeModuleForDuplicateHelpers(
      "p74-unified-finalizer.ts",
      dirtyP74,
    );
    expect(
      hits74.some(
        (hit) =>
          hit.kind === "duplicate-conflict-group-helper" ||
          (hit.kind === "inline-conflict-group-key" &&
            hit.symbol.includes("claim:")),
      ),
    ).toBe(true);
    expect(
      hits74.some(
        (hit) =>
          hit.kind === "duplicate-mode-selection-helper" &&
          hit.symbol === "fullCandidate",
      ),
    ).toBe(true);
    expect(
      hits74.some(
        (hit) =>
          hit.kind === "duplicate-mode-selection-helper" &&
          hit.symbol === "getMinimal",
      ),
    ).toBe(true);
    expect(
      hits74.some(
        (hit) =>
          hit.kind === "duplicate-mode-selection-helper" &&
          hit.symbol === "getNone",
      ),
    ).toBe(true);

    const cleanModule = [
      'import { conflictGroupPackingKey, selectLazyExplanationMode } from "./internal/finalizer-budget-seam.ts";',
      'function packingConflictGroupKey(item) { return conflictGroupPackingKey(item); }',
      'const runFinalizeMode = (mode) => ({ mode });',
      'const buildCandidate = (mode) => ({ mode });',
      'const chosen = selectLazyExplanationMode(runFinalizeMode, { maxTokens: 10, view: (c) => c, trigger: () => undefined });',
    ].join("\n");
    expect(
      analyzeModuleForDuplicateHelpers(
        "p63-recall-finalizer.ts",
        cleanModule,
      ),
    ).toEqual([]);
    expect(importsBudgetSeam(cleanModule)).toBe(true);

    expect(
      findIndexSeamExports('export * from "./p63-recall-finalizer.ts";'),
    ).toEqual([]);
    expect(
      findIndexSeamExports(
        'export * from "./internal/finalizer-budget-seam.ts";',
      ).length,
    ).toBe(1);
    expect(
      findIndexSeamExports(
        'export type { BudgetSeamMode } from "./internal/finalizer-budget-seam.ts";',
      ).length,
    ).toBe(1);
    expect(
      findIndexSeamExports(
        '// export * from "./internal/finalizer-budget-seam.ts";',
      ),
    ).toEqual([]);
    const indirect =
      'import { conflictGroupKey } from "./internal/finalizer-budget-seam.ts";\nexport { conflictGroupKey };';
    expect(findIndexSeamExports(indirect).length).toBeGreaterThan(0);
  });

  test("p63 and p74 own no duplicate helpers and finalizer-budget-seam stays internal", () => {
    const p63Path = join(CORE_SRC, "p63-recall-finalizer.ts");
    const p74Path = join(CORE_SRC, "p74-unified-finalizer.ts");
    const index = join(CORE_SRC, "index.ts");
    const p63Source = readFileSync(p63Path, "utf8");
    const p74Source = readFileSync(p74Path, "utf8");
    const indexSource = readFileSync(index, "utf8");

    const duplicateHits = [
      ...analyzeModuleForDuplicateHelpers("p63-recall-finalizer.ts", p63Source),
      ...analyzeModuleForDuplicateHelpers("p74-unified-finalizer.ts", p74Source),
    ];
    expect(duplicateHits).toEqual([]);

    const seamFiles = listTsFiles(CORE_SRC).filter(
      (file) => basename(file) === "finalizer-budget-seam.ts",
    );
    expect(seamFiles.length).toBe(1);
    expect(importsBudgetSeam(p63Source)).toBe(true);
    expect(importsBudgetSeam(p74Source)).toBe(true);

    expect(findIndexSeamExports(indexSource)).toEqual([]);
  });
});
