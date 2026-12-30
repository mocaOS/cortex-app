/**
 * Wave 113 lane 5 negative controls: the subject mention seam boundary.
 *
 * Counterexamples:
 *   CE1: garbled spellings and incidental/prepositional occurrences of a known
 *        entity never resolve to a primary subject mention and never become a
 *        preferred bridge seed.
 *   CE2: a shared acronym collision fails closed, stays scoped to the entities
 *        in scope, and is byte-identical regardless of entity order or index
 *        strategy.
 *   CE3: packages/core/src/internal/subject-mention-seam.ts exists, imports
 *        zero SQLite/engine modules, is imported by a production owner
 *        (engine.ts or subject-mentions.ts), and is exported zero ways from
 *        packages/core/src/index.ts.
 *
 * Matched clean controls: an incidental-only document classifies every mention
 * incidental with an empty preferred bridge list; a sole owner of the acronym
 * resolves it deterministically; the static detector accepts a clean internal
 * seam imported only for internal use and rejects indirect index re-exports.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { normalizeAutoEntityName } from "../src/auto-graph.ts";
import {
  buildSurfaceResolutionIndex,
  canonicalizeSurface,
  classifyMention,
  compileSubjectMentions,
  prioritizeMentionBridges,
  splitIntoSentences,
  type KnownEntity,
} from "../src/subject-mentions.ts";

function entity(id: string, name: string, aliases?: readonly string[]): KnownEntity {
  return {
    id,
    name,
    normalizedName: normalizeAutoEntityName(name),
    ...(aliases !== undefined ? { aliases: [...aliases] } : {}),
  };
}

const MOCA = entity("ent-moca", "Museum of Crypto Art", ["the Museum"]);
const BERLIN = entity("ent-berlin", "Berlin");
const JAPAN = entity("ent-japan", "Japan");
const ALICE = entity("ent-alice", "Alice Weber");
const ALPHA = entity("ent-alpha", "Alpha Beta Corp");
const ATLANTIC = entity("ent-atlantic", "Atlantic Bio Center");
const APERTURE = entity("ent-aperture", "Aperture Science");

// ---------------------------------------------------------------------------
// CE1 — garbled and incidental mentions never promote to primary
// ---------------------------------------------------------------------------

describe("p113-29 CE1 garbled and incidental mentions never promote", () => {
  test("prepositional alias and demonym occurrences stay incidental and unpreferred", () => {
    const text = [
      "The catalogue lists essays about the Berliner collective and the Museum.",
      "The archive lists many works by Berliner artists at the Museum of Crypto Art.",
    ].join("\n");
    const mentions = compileSubjectMentions({
      text,
      evidenceId: "ev-incidental-only",
      entities: [MOCA, BERLIN, JAPAN, ALICE],
    });

    expect(mentions.length).toBeGreaterThanOrEqual(3);
    for (const mention of mentions) {
      expect(mention.mentionClass).toBe("incidental");
      expect(mention.entityId === "ent-berlin" || mention.entityId === "ent-moca").toBe(true);
      expect(mention.matchedVia === "demonym" || mention.matchedVia === "alias").toBe(true);
      expect(mention.sentenceIndex).toBeGreaterThanOrEqual(0);
      expect(text.slice(mention.startOffset, mention.endOffset)).toBe(mention.surface);
    }

    const bridges = prioritizeMentionBridges(mentions);
    expect(bridges.preferred).toEqual([]);
    expect(bridges.fallback.map((mention) => `${mention.startOffset}:${mention.entityId}`)).toEqual(
      mentions.map((mention) => `${mention.startOffset}:${mention.entityId}`),
    );
  });

  test("a full canonical name in an object position is explicit, never primary", () => {
    const text = "The archive lists many works by Museum of Crypto Art.";
    const mentions = compileSubjectMentions({ text, entities: [MOCA] });

    expect(mentions).toHaveLength(1);
    expect(mentions[0]?.entityId).toBe("ent-moca");
    expect(mentions[0]?.matchedVia).toBe("exact");
    expect(mentions[0]?.mentionClass).toBe("explicit");
    expect(mentions[0]?.mentionClass).not.toBe("primary");
    const bridges = prioritizeMentionBridges(mentions);
    expect(bridges.preferred).toHaveLength(1);
    expect(bridges.preferred[0]?.mentionClass).toBe("explicit");
    expect(bridges.preferred.every((mention) => mention.mentionClass !== "primary")).toBe(true);
    expect(bridges.fallback).toEqual([]);
  });

  test("garbled surfaces fail closed and never promote to primary", () => {
    const text = [
      "A garble snippet, a MOCAesque clipping, a M.O.C.A. fragment, and an MOCAish",
      "draft were misfiled.",
      "A Cyrillic Musеum of Crypto Art fragment was misfiled too.",
    ].join(" ");
    const mentions = compileSubjectMentions({ text, entities: [MOCA, BERLIN, JAPAN] });

    expect(mentions).toEqual([]);
    expect(
      mentions.some(
        (mention) => mention.entityId === "ent-moca" && mention.mentionClass === "primary",
      ),
    ).toBe(false);
  });

  test("classifyMention keeps a prepositional demonym incidental directly", () => {
    const text = "The catalogue lists essays about the Berliner collective.";
    const sentence = splitIntoSentences(text)[0];
    expect(sentence).toBeDefined();
    const start = text.indexOf("Berliner");
    expect(start).toBeGreaterThan(0);
    expect(
      classifyMention(
        sentence!,
        start,
        start + "Berliner".length,
        BERLIN,
        false,
      ),
    ).toBe("incidental");
  });
});

// ---------------------------------------------------------------------------
// CE2 — ambiguous acronym collision stays scoped and deterministic
// ---------------------------------------------------------------------------

describe("p113-29 CE2 ambiguous acronym collision stays scoped and deterministic", () => {
  test("canonicalizeSurface fails closed with sorted candidates for both entity orders", () => {
    for (const entities of [
      [ALPHA, ATLANTIC],
      [ATLANTIC, ALPHA],
    ]) {
      const resolution = canonicalizeSurface("ABC", entities);
      expect(resolution.entityId).toBeNull();
      expect(resolution.matchedVia).toBe("ambiguous");
      expect(resolution.candidateIds).toEqual(["ent-alpha", "ent-atlantic"]);
    }
  });

  test("compileSubjectMentions drops the colliding acronym but keeps explicit mentions", () => {
    const text = "ABC reported record growth. Alpha Beta Corp denied it.";
    const input = { text, evidenceId: "ev-abc-collision" };
    const forward = compileSubjectMentions({
      ...input,
      entities: [ALPHA, ATLANTIC, APERTURE],
    });
    const reverse = compileSubjectMentions({
      ...input,
      entities: [APERTURE, ATLANTIC, ALPHA],
    });
    const repeat = compileSubjectMentions({
      ...input,
      entities: [ALPHA, ATLANTIC, APERTURE],
    });

    expect(forward).toEqual(reverse);
    expect(JSON.stringify(repeat)).toBe(JSON.stringify(forward));
    expect(forward.some((mention) => mention.sentenceIndex === 0)).toBe(false);
    expect(
      forward.map((mention) => ({
        sentenceIndex: mention.sentenceIndex,
        entityId: mention.entityId,
        mentionClass: mention.mentionClass,
        matchedVia: mention.matchedVia,
      })),
    ).toEqual([
      {
        sentenceIndex: 1,
        entityId: "ent-alpha",
        mentionClass: "primary",
        matchedVia: "exact",
      },
    ]);
  });

  test("the collision stays scoped: each sole owner resolves deterministically", () => {
    const declared = [
      [ALPHA, "ent-alpha"],
      [ATLANTIC, "ent-atlantic"],
    ] as const;
    for (const [owner, expectedId] of declared) {
      const mentions = compileSubjectMentions({
        text: "ABC reported record growth.",
        entities: [owner],
      });
      expect(mentions).toHaveLength(1);
      expect(mentions[0]?.entityId).toBe(expectedId);
      expect(mentions[0]?.matchedVia).toBe("acronym");
      expect(mentions[0]?.mentionClass).toBe("primary");
    }

    // Adding an unrelated in-scope entity never creates a cross-scope hit for
    // the entity that is not in scope.
    const scoped = compileSubjectMentions({
      text: "ABC reported record growth. Atlantic Bio Center agreed.",
      entities: [ALPHA, APERTURE],
    });
    expect(scoped.map((mention) => mention.entityId)).toEqual(["ent-alpha"]);
    expect(scoped.map((mention) => mention.surface)).toEqual(["ABC"]);
    expect(scoped.some((mention) => mention.entityId === "ent-atlantic")).toBe(false);
  });

  test("indexed and linear resolution agree at the ambiguity boundary", () => {
    for (const entities of [
      [ALPHA, ATLANTIC],
      [ATLANTIC, ALPHA],
    ]) {
      const indexed = compileSubjectMentions({
        text: "ABC reported record growth.",
        entities,
        index: buildSurfaceResolutionIndex(entities),
      });
      const linear = compileSubjectMentions({
        text: "ABC reported record growth.",
        entities,
        index: buildSurfaceResolutionIndex(entities, undefined, { strategy: "linear" }),
      });
      expect(indexed).toEqual([]);
      expect(linear).toEqual([]);
      expect(JSON.stringify(indexed)).toBe(JSON.stringify(linear));
    }
  });
});

// ---------------------------------------------------------------------------
// CE3 — static subject-mention-seam ownership boundary
// ---------------------------------------------------------------------------

const CORE_SRC = resolve(import.meta.dir, "../src");
const SEAM_BASENAME = "subject-mention-seam.ts";
const SEAM_NEEDLE = "subject-mention-seam";

function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  while (index < source.length) {
    const ch = source[index] as string;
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

function statementsReferencing(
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
    results.push({ offset, statement: stripped.slice(start, end).trim() });
  }
  return results;
}

function extractImportSpecifiers(source: string): string[] {
  const stripped = stripComments(source);
  const specifiers: string[] = [];
  for (const match of stripped.matchAll(/\bfrom\s*["']([^"']+)["']/gu)) {
    specifiers.push(match[1] as string);
  }
  for (const match of stripped.matchAll(/\bimport\s*["']([^"']+)["']/gu)) {
    specifiers.push(match[1] as string);
  }
  return [...new Set(specifiers)];
}

function importsSeam(source: string): boolean {
  return statementsReferencing(source, SEAM_NEEDLE).some(
    (entry) => /\bimport\b/u.test(entry.statement) && !/\bexport\b/u.test(entry.statement.slice(0, 20)),
  );
}

function namesFromBraces(clause: string): string[] {
  const names: string[] = [];
  for (const raw of clause.split(",")) {
    const cleaned = raw
      .trim()
      .replace(/^type\s+/u, "")
      .split(/\s+as\s+/u);
    const exported = cleaned[cleaned.length - 1];
    if (exported !== undefined && /^[A-Za-z_$][\w$]*$/u.test(exported)) names.push(exported);
  }
  return names;
}

function importedNamesFromStatement(statement: string): string[] {
  const braces = /\{([\s\S]*?)\}/u.exec(statement);
  if (braces === null) return [];
  return namesFromBraces(braces[1] as string);
}

function findSeamExportViolations(source: string): string[] {
  const stripped = stripComments(source);
  const violations: string[] = [];
  const importedSymbols = new Set<string>();
  for (const entry of statementsReferencing(stripped, SEAM_NEEDLE)) {
    if (/\bexport\b/u.test(entry.statement)) violations.push(entry.statement);
    if (/\bimport\b/u.test(entry.statement)) {
      for (const name of importedNamesFromStatement(entry.statement)) importedSymbols.add(name);
    }
  }
  if (importedSymbols.size > 0) {
    for (const match of stripped.matchAll(/\bexport\s*\{([\s\S]*?)\}/gu)) {
      if (match[0].includes(SEAM_NEEDLE)) continue;
      for (const name of namesFromBraces(match[1] as string)) {
        if (importedSymbols.has(name)) violations.push(match[0].trim());
      }
    }
    for (const match of stripped.matchAll(
      /\bexport\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gu,
    )) {
      const name = match[1] as string;
      if (importedSymbols.has(name)) violations.push(match[0].trim());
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

describe("p113-29 CE3 subject-mention-seam has zero SQLite/engine imports and stays off index", () => {
  test("synthetic re-export controls catch direct and indirect seam exports", () => {
    expect(
      findSeamExportViolations('export * from "./internal/subject-mention-seam.ts";').length,
    ).toBeGreaterThan(0);
    expect(
      findSeamExportViolations(
        'export type { MentionSeamInput } from "./internal/subject-mention-seam.ts";',
      ).length,
    ).toBeGreaterThan(0);
    expect(
      findSeamExportViolations(
        '// export * from "./internal/subject-mention-seam.ts";',
      ),
    ).toEqual([]);
    expect(
      findSeamExportViolations(
        'import { buildMentionUniverse } from "./internal/subject-mention-seam.ts";\nexport { buildMentionUniverse };',
      ).length,
    ).toBeGreaterThan(0);
    expect(
      findSeamExportViolations(
        'import { buildMentionUniverse } from "./internal/subject-mention-seam.ts";\nexport const useSeam = buildMentionUniverse;',
      ).length,
    ).toBe(0);
  });

  test("subject-mention-seam exists once under src/internal, is imported by an owner, and has zero SQLite/engine imports", () => {
    expect(existsSync(CORE_SRC)).toBe(true);
    const seamFiles = listTsFiles(CORE_SRC).filter(
      (file) => basename(file) === SEAM_BASENAME,
    );
    const seamPath = join(CORE_SRC, "internal", SEAM_BASENAME);
    expect(seamFiles).toEqual([seamPath]);
    expect(existsSync(seamPath)).toBe(true);

    const seamSource = readFileSync(seamPath, "utf8");
    const seamStripped = stripComments(seamSource);
    expect(seamStripped.length).toBeGreaterThan(0);
    expect(
      /\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+[A-Za-z_$][\w$]*/u.test(
        seamStripped,
      ),
    ).toBe(true);

    const seamSpecifiers = extractImportSpecifiers(seamStripped);
    for (const specifier of seamSpecifiers) {
      expect(specifier).not.toMatch(/sqlite/iu);
      expect(specifier).not.toMatch(/(?:^|[/.-])engine(?:[/.-]|$)|engine\.ts/iu);
    }
    expect(seamStripped).not.toMatch(/\bbun:sqlite\b/u);

    const productionFiles = listTsFiles(CORE_SRC).filter((file) => !file.endsWith(".test.ts"));
    const seamImporters = productionFiles.filter((file) => {
      if (file === seamPath) return false;
      return importsSeam(readFileSync(file, "utf8"));
    });
    expect(seamImporters.length).toBeGreaterThan(0);
    const owners = new Set([
      join(CORE_SRC, "engine.ts"),
      join(CORE_SRC, "subject-mentions.ts"),
    ]);
    expect(seamImporters.some((file) => owners.has(file))).toBe(true);
  });

  test("subject-mention-seam is not exported from packages/core/src/index.ts", () => {
    const indexSource = readFileSync(join(CORE_SRC, "index.ts"), "utf8");
    const indexStripped = stripComments(indexSource);
    expect(indexStripped.includes(SEAM_NEEDLE)).toBe(false);
    expect(/\bfrom\s*["']\.\/internal\//u.test(indexStripped)).toBe(false);
    expect(findSeamExportViolations(indexSource)).toEqual([]);

    for (const file of listTsFiles(CORE_SRC)) {
      if (basename(file) === SEAM_BASENAME) continue;
      const source = readFileSync(file, "utf8");
      expect(findSeamExportViolations(source), file).toEqual([]);
    }
  });
});
