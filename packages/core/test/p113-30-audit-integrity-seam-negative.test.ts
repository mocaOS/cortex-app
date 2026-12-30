/**
 * Wave 113 lane 6 negative controls: internal audit integrity seam.
 *
 * Independent negative controls that exercise real SQLite state through the
 * public engine (no module mocking, no ts-nocheck pragma):
 *   CE1: a belief derived from `untrusted_external` evidence inherits that
 *        integrity; a raw SQL `UPDATE beliefs SET integrity = 'trusted_human'`
 *        must make `verifyAuditChain()` fail with the signed-integrity and
 *        equal-or-down parent-evidence diagnostics.
 *   CE2a: tampering an audit row's `prev_hash` hash-link must break chain
 *         verification with an `audit_prev_hash_mismatch` failure.
 *   CE2b: tampering an audit row's `entry_hash` must break chain verification
 *         with an `audit_entry_hash_mismatch` failure.
 *   CE3: the internal `audit-integrity-seam` module must not be exported from
 *        `packages/core/src/index.ts` directly or indirectly, and no public
 *        runtime export may carry an `auditIntegritySeam` token.
 *
 * Matched recovery controls restore each raw mutation to its original value
 * and prove `verifyAuditChain()` returns clean again, and a standalone clean
 * fixture proves healthy untrusted-derived beliefs and audit chains verify.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as publicSurface from "../src/index.ts";
import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "../src/index.ts";

const NOW = 1_760_000_000_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

const engines: CortexEngine[] = [];
const dirs: string[] = [];

afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      // already closed
    }
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createFixture(label: string, scopeId: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p113-30-${label}-`));
  dirs.push(dir);
  const engine = new CortexEngine({
    dbPath: join(dir, "cortex.db"),
    now: () => NOW,
  });
  engines.push(engine);
  const human = generateKeypair(`human:p113-30-${label}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, human);
  return { engine, human, scopeId };
}

async function seedUntrustedBelief(
  fixture: Fixture,
  suffix: string,
): Promise<{ beliefId: string; evidenceId: string }> {
  const content = `p113-30 ${suffix} evidence: an external feed claimed the notice window is 7 days.`;
  const evidence = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      content,
      sourceUri: `https://p113-30.test/${suffix}`,
      integrity: "untrusted_external",
      cryptoShred: false,
    },
    fixture.human,
  );
  expect(evidence.integrity).toBe("untrusted_external");

  const belief = await fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: "fact",
      claimKey: `p113-30.${suffix}`,
      content: `p113-30 ${suffix} belief derived from untrusted external evidence.`,
      derivedFrom: [evidence.id],
    },
    fixture.human,
  );
  expect(belief.integrity).toBe("untrusted_external");
  return { beliefId: belief.id, evidenceId: evidence.id };
}

interface AuditRow {
  seq: number | bigint;
  prev_hash: string;
  entry_hash: string;
}

function auditRows(engine: CortexEngine): AuditRow[] {
  return engine.db
    .prepare(
      "SELECT seq, prev_hash, entry_hash FROM audit_log ORDER BY seq ASC",
    )
    .all<AuditRow>();
}

function assertCleanVerification(engine: CortexEngine): void {
  const full = engine.verifyAuditChain();
  expect(full.ok).toBe(true);
  expect(full.failures).toEqual([]);
  expect(full.verificationStatus).toBe("verified");
  expect(full.auditEntries).toBeGreaterThanOrEqual(1);

  const incremental = engine.verifyAuditChain({ mode: "incremental" });
  expect(incremental.ok).toBe(true);
  expect(incremental.failures).toEqual([]);
  expect(incremental.verificationStatus).toBe("verified");
}

describe("p113-30 audit integrity seam negative controls", () => {
  test("counterexample 1: raw SQL integrity promotion on untrusted-derived belief fails verifyAuditChain", async () => {
    const fixture = createFixture("integrity", "scope:p113-30:integrity");
    const { beliefId } = await seedUntrustedBelief(fixture, "integrity");
    assertCleanVerification(fixture.engine);

    const before = fixture.engine.db
      .prepare(
        "SELECT integrity, signed_integrity FROM beliefs WHERE id = ?",
      )
      .get<{ integrity: string; signed_integrity: string | null }>(beliefId);
    expect(before?.integrity).toBe("untrusted_external");
    expect(before?.signed_integrity).toBe("untrusted_external");

    // Raw SQLite promotion: only the live belief row is rewritten, bypassing
    // the write gateway and its signed payload preimage.
    const tamper = fixture.engine.db
      .prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?")
      .run(beliefId);
    expect(Number(tamper.changes)).toBe(1);

    const afterTamper = fixture.engine.verifyAuditChain();
    expect(afterTamper.ok).toBe(false);
    expect(afterTamper.verificationStatus).toBe("invalid");
    const failures = afterTamper.failures.join("\n");
    expect(failures).toContain(
      `belief ${beliefId}: integrity tampered (belief_integrity_tampered)`,
    );
    expect(failures).toContain(
      `belief ${beliefId}: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)`,
    );

    // Matched recovery: restoring only the raw-mutated column makes the same
    // fixture verify cleanly again.
    const restore = fixture.engine.db
      .prepare("UPDATE beliefs SET integrity = 'untrusted_external' WHERE id = ?")
      .run(beliefId);
    expect(Number(restore.changes)).toBe(1);
    assertCleanVerification(fixture.engine);
  });

  test("counterexample 2a: tampered audit prev_hash link breaks chain verification", async () => {
    const fixture = createFixture("audit-prev", "scope:p113-30:audit-prev");
    await seedUntrustedBelief(fixture, "audit-prev");
    assertCleanVerification(fixture.engine);

    const rows = auditRows(fixture.engine);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const target = rows[rows.length - 1];
    if (target === undefined) throw new Error("expected audit row");
    const targetSeq = Number(target.seq);
    const originalPrevHash = target.prev_hash;
    const tamperedPrevHash =
      originalPrevHash === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
    expect(tamperedPrevHash).not.toBe(originalPrevHash);

    const tamper = fixture.engine.db
      .prepare("UPDATE audit_log SET prev_hash = ? WHERE seq = ?")
      .run(tamperedPrevHash, targetSeq);
    expect(Number(tamper.changes)).toBe(1);

    const afterTamper = fixture.engine.verifyAuditChain();
    expect(afterTamper.ok).toBe(false);
    expect(afterTamper.verificationStatus).toBe("invalid");
    expect(afterTamper.failures.join("\n")).toContain(
      `audit ${targetSeq}: prev_hash mismatch (audit_prev_hash_mismatch)`,
    );

    // Matched recovery: restoring the original hash link clears the failure.
    const restore = fixture.engine.db
      .prepare("UPDATE audit_log SET prev_hash = ? WHERE seq = ?")
      .run(originalPrevHash, targetSeq);
    expect(Number(restore.changes)).toBe(1);
    assertCleanVerification(fixture.engine);
  });

  test("counterexample 2b: tampered audit entry_hash breaks chain verification", async () => {
    const fixture = createFixture("audit-entry", "scope:p113-30:audit-entry");
    await seedUntrustedBelief(fixture, "audit-entry");
    assertCleanVerification(fixture.engine);

    const rows = auditRows(fixture.engine);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const target = rows[rows.length - 1];
    if (target === undefined) throw new Error("expected audit row");
    const targetSeq = Number(target.seq);
    const originalEntryHash = target.entry_hash;
    const tamperedEntryHash =
      originalEntryHash === "c".repeat(64) ? "d".repeat(64) : "c".repeat(64);
    expect(tamperedEntryHash).not.toBe(originalEntryHash);

    const tamper = fixture.engine.db
      .prepare("UPDATE audit_log SET entry_hash = ? WHERE seq = ?")
      .run(tamperedEntryHash, targetSeq);
    expect(Number(tamper.changes)).toBe(1);

    const afterTamper = fixture.engine.verifyAuditChain();
    expect(afterTamper.ok).toBe(false);
    expect(afterTamper.verificationStatus).toBe("invalid");
    expect(afterTamper.failures.join("\n")).toContain(
      `audit ${targetSeq}: entry_hash mismatch (audit_entry_hash_mismatch)`,
    );

    // Matched recovery: restoring the original entry hash clears the failure.
    const restore = fixture.engine.db
      .prepare("UPDATE audit_log SET entry_hash = ? WHERE seq = ?")
      .run(originalEntryHash, targetSeq);
    expect(Number(restore.changes)).toBe(1);
    assertCleanVerification(fixture.engine);
  });

  test("counterexample 3: audit-integrity-seam is not exported from index.ts", () => {
    // Synthetic detector controls: direct and indirect seam exports are
    // flagged, while comments and clean barrel exports are ignored.
    expect(
      findAuditIntegritySeamExports(
        'export * from "./internal/audit-integrity-seam.ts";',
      ),
    ).toHaveLength(1);
    expect(
      findAuditIntegritySeamExports(
        'export { verifyIntegritySeam } from "./internal/audit-integrity-seam.ts";',
      ),
    ).toHaveLength(1);
    expect(
      findAuditIntegritySeamExports(
        'export type { IntegritySeamResult } from "./internal/audit-integrity-seam.ts";',
      ),
    ).toHaveLength(1);
    const indirect =
      'import { verifyIntegritySeam } from "./internal/audit-integrity-seam.ts";\n' +
      "export { verifyIntegritySeam };";
    expect(findAuditIntegritySeamExports(indirect).length).toBeGreaterThan(0);
    expect(
      findAuditIntegritySeamExports(
        '// export * from "./internal/audit-integrity-seam.ts";',
      ),
    ).toEqual([]);
    expect(
      findAuditIntegritySeamExports(
        '/* export { verifyIntegritySeam } from "./internal/audit-integrity-seam.ts"; */',
      ),
    ).toEqual([]);
    expect(
      findAuditIntegritySeamExports('export * from "./engine.ts";'),
    ).toEqual([]);

    const indexPath = resolve(import.meta.dir, "../src/index.ts");
    const indexSource = readFileSync(indexPath, "utf8");
    expect(findAuditIntegritySeamExports(indexSource)).toEqual([]);

    const publicSeamKeys = Object.keys(publicSurface).filter((key) =>
      /audit.?integrity.?seam/i.test(key),
    );
    expect(publicSeamKeys).toEqual([]);
  });

  test("matched recovery control: clean untrusted-derived belief and healthy audit chain verify", async () => {
    const fixture = createFixture("clean", "scope:p113-30:clean");
    const { beliefId, evidenceId } = await seedUntrustedBelief(
      fixture,
      "clean",
    );
    expect(evidenceId.length).toBeGreaterThan(0);
    expect(beliefId.length).toBeGreaterThan(0);

    const rows = auditRows(fixture.engine);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < rows.length; index += 1) {
      expect(rows[index]?.prev_hash).toBe(rows[index - 1]?.entry_hash);
    }

    const full = fixture.engine.verifyAuditChain();
    expect(full.ok).toBe(true);
    expect(full.failures).toEqual([]);
    expect(full.verificationStatus).toBe("verified");
    expect(full.evidenceChecked).toBe(1);
    expect(full.beliefChecked).toBe(1);
    expect(full.auditEntries).toBe(rows.length);

    const incremental = fixture.engine.verifyAuditChain({
      mode: "incremental",
    });
    expect(incremental.ok).toBe(true);
    expect(incremental.failures).toEqual([]);
    expect(incremental.verificationStatus).toBe("verified");
  });
});

// ---------------------------------------------------------------------------
// Static index.ts seam-export detector
// ---------------------------------------------------------------------------

interface SeamExportHit {
  kind: "direct-export" | "indirect-export";
  statement: string;
}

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

function findStatementsReferencing(
  strippedSource: string,
  needle: string,
): string[] {
  const results: string[] = [];
  const specifier = new RegExp(`["'][^"']*${needle}[^"']*["']`, "gu");
  for (const match of strippedSource.matchAll(specifier)) {
    const offset = match.index ?? 0;
    const start = strippedSource.lastIndexOf(";", offset) + 1;
    const nextSemicolon = strippedSource.indexOf(
      ";",
      offset + match[0].length,
    );
    const end = nextSemicolon < 0 ? strippedSource.length : nextSemicolon + 1;
    const statement = strippedSource.slice(start, end).trim();
    if (statement.length > 0 && !results.includes(statement)) {
      results.push(statement);
    }
  }
  return results;
}

function importedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\bimport\s+(?:type\s+)?\{([\s\S]*?)\}/u.exec(statement);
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
  const namespace = /\bimport\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)/u.exec(
    statement,
  );
  if (namespace !== null) names.push(namespace[1]!);
  const defaultImport =
    /\bimport\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|\s+from\b)/u.exec(
      statement,
    );
  if (
    defaultImport !== null &&
    defaultImport[1] !== undefined &&
    defaultImport[1] !== "type"
  ) {
    names.push(defaultImport[1]);
  }
  return names;
}

function exportedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}/u.exec(statement);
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
  const defaultExport =
    /\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*;?/u.exec(statement);
  if (defaultExport !== null && defaultExport[1] !== undefined) {
    names.push(defaultExport[1]);
  }
  return names;
}

function findAuditIntegritySeamExports(
  indexSource: string,
): SeamExportHit[] {
  const stripped = stripComments(indexSource);
  const seamStatements = findStatementsReferencing(
    stripped,
    "audit-integrity-seam",
  );
  const violations: SeamExportHit[] = [];
  const importedSymbols = new Set<string>();

  for (const statement of seamStatements) {
    const isImport = /^\s*import\b/u.test(statement);
    const isExport = /^\s*export\b/u.test(statement);
    if (isExport) {
      violations.push({ kind: "direct-export", statement });
    }
    if (isImport) {
      for (const name of importedNamesFromStatement(statement)) {
        importedSymbols.add(name);
      }
    }
  }

  if (importedSymbols.size > 0) {
    for (const match of stripped.matchAll(
      /\bexport\s+(?:type\s+)?(?:\{[\s\S]*?\}|default\s+[A-Za-z_$][\w$]*)/gu,
    )) {
      const statement = match[0].trim();
      if (statement.includes("audit-integrity-seam")) continue;
      for (const exported of exportedNamesFromStatement(statement)) {
        if (importedSymbols.has(exported)) {
          violations.push({ kind: "indirect-export", statement });
        }
      }
    }
  }
  return violations;
}
