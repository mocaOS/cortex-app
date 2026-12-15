/**
 * Canonical source reconciliation (Defects 2.2 / 2.3).
 *
 * Every test drives a real `CortexEngine` over an in-memory database, with the
 * engine's default `cryptoShred: true` rows: the verification step must read
 * *decrypted* plaintext, so a mock would prove nothing. Scope isolation is
 * asserted explicitly — a `upload://report.md` in `scope:alpha` must never be
 * the target of an ingest into `scope:beta`.
 *
 * The failure mode these tests exist for is the false merge: `README.pdf`
 * eating an unrelated `README.md`, `budget.xlsx` eating `budget.docx`, or a
 * truncated interim conversion surviving instead of being superseded.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  canonicalStemInfo,
  findActiveDocumentByBodyHash,
  findActiveDocumentBySourceUri,
  findAnyCanonicalSiblingForMedia,
  findConvertedMarkdownTarget,
  findCopySuffixCanonicalTarget,
  findTombstoneBlockedCanonicalTarget,
  parseIngestReconcileMode,
  resolveReconcilePlan,
  tokenJaccardSimilarity,
} from "../src/ingest-reconcile.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

function setup(): {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
} {
  const engine = new CortexEngine();
  engines.push(engine);
  const human = generateKeypair("human:reconcile-test", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function newScope(engine: CortexEngine, human: PrincipalKeypair, name: string): string {
  return engine.createScope({ name, kind: "team" }, human).id;
}

/** The `dedupeByContent` identity the ingest route stamps on the first chunk. */
function bodyHashOf(markdown: string): string {
  return sha256Hex(markdown.toLowerCase().replace(/\s+/g, " ").trim());
}

interface SeedChunk {
  content: string;
  metadata?: Record<string, unknown>;
}

/**
 * Write one document's chunks exactly like the ingest route does: the same
 * `sourceUri`, one metadata object per chunk, `cryptoShred` on by default.
 */
async function seedDocument(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  chunks: readonly SeedChunk[],
  options: { cryptoShred?: boolean; bodyHashInFirstChunk?: string } = {},
): Promise<string[]> {
  const filename = sourceUri.split("/").pop() ?? sourceUri;
  const result = await engine.recordEvidenceBatch(
    chunks.map((chunk, index) => ({
      scopeId,
      content: chunk.content,
      sourceUri,
      sourceClass: "bulk_upload",
      cryptoShred: options.cryptoShred ?? true,
      metadata: {
        filename,
        ...(index === 0 && options.bodyHashInFirstChunk !== undefined
          ? { normalizedBodySha256: options.bodyHashInFirstChunk }
          : {}),
        ...(chunk.metadata ?? {}),
      },
    })),
    signer,
  );
  return result.records.map((record) => record.id);
}

// Realistic German marketplace copy: the interim conversion and the clean
// `pdftotext` body carry the same words.
const STANDARDS_CONVERSION = [
  "> Collection: Standards",
  "> Source: product-standards-de-pl.pdf",
  "> Page: 1",
  "",
  "## Page 1",
  "",
  "Die Produktstandards legen fest, wie Erlebnisse im Marktplatz beschrieben werden. Jedes Erlebnis braucht einen Titel, eine Spielstätte und eine Platzkategorie.",
  "",
  "## Page 2",
  "",
  "Die Servicegebühr beträgt fünf Prozent des Ticketpreises. Wertgutscheine behalten drei Jahre ihre Gültigkeit.",
].join("\n");

const STANDARDS_RAW = [
  "Produktstandards",
  "",
  "Die Produktstandards legen fest, wie Erlebnisse im Marktplatz beschrieben werden. Jedes Erlebnis braucht einen Titel, eine Spielstätte und eine Platzkategorie.",
  "",
  "Die Servicegebühr beträgt fünf Prozent des Ticketpreises. Wertgutscheine behalten drei Jahre ihre Gültigkeit.",
].join("\n");

const REPORT_BODY = [
  "Der Report beschreibt die Platzvergabe im Spielplan.",
  "",
  "Jede Vorstellung hat Platzkategorien und einen Kontingentdeckel für den Vorverkauf.",
].join("\n");

describe("parseIngestReconcileMode", () => {
  test("accepts the four modes case-insensitively, including attach-media", () => {
    expect(parseIngestReconcileMode("auto")).toBe("auto");
    expect(parseIngestReconcileMode("AUTO")).toBe("auto");
    expect(parseIngestReconcileMode("attach_media")).toBe("attach_media");
    expect(parseIngestReconcileMode("Attach-Media")).toBe("attach_media");
    expect(parseIngestReconcileMode(" attach media ")).toBe("attach_media");
    expect(parseIngestReconcileMode("supersede")).toBe("supersede");
    expect(parseIngestReconcileMode("NONE")).toBe("none");
  });

  test("falls back to auto (or the caller's fallback) when absent", () => {
    expect(parseIngestReconcileMode(undefined)).toBe("auto");
    expect(parseIngestReconcileMode(null)).toBe("auto");
    expect(parseIngestReconcileMode("")).toBe("auto");
    expect(parseIngestReconcileMode("   ")).toBe("auto");
    expect(parseIngestReconcileMode(undefined, "supersede")).toBe("supersede");
  });

  test("rejects unknown values with invalid_request", () => {
    for (const raw of ["sometimes", "attach", 42, true]) {
      let caught: unknown;
      try {
        parseIngestReconcileMode(raw);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CortexError);
      expect((caught as CortexError).code).toBe("invalid_request");
    }
  });
});

describe("canonicalStemInfo", () => {
  test("decomposes an interim Markdown conversion name", () => {
    const info = canonicalStemInfo("upload://Standards/report.pdf.md");
    expect(info.scheme).toBe("upload");
    expect(info.dir).toBe("Standards");
    expect(info.base).toBe("report.pdf.md");
    expect(info.ext).toBe("md");
    expect(info.stem).toBe("report.pdf");
    expect(info.innerBase).toBe("report.pdf");
    expect(info.innerStem).toBe("report");
    expect(info.innerExt).toBe("pdf");
    expect(info.cleanStem).toBe("report.pdf");
  });

  test("strips v1 migration ids and copy suffixes", () => {
    const legacy = canonicalStemInfo("upload://a1b2c3d4--report.md");
    expect(legacy.stem).toBe("a1b2c3d4--report");
    expect(legacy.cleanStem).toBe("report");
    expect(legacy.hasCopySuffix).toBe(false);

    const copy = canonicalStemInfo("upload://download-zip/report (1).docx");
    expect(copy.dir).toBe("download-zip");
    expect(copy.stem).toBe("report (1)");
    expect(copy.cleanStem).toBe("report (1)");
    expect(copy.strippedCopyStem).toBe("report");
    expect(copy.hasCopySuffix).toBe(true);
  });

  test("strips URI schemes, normalizes slashes and lowercases extensions", () => {
    const file = canonicalStemInfo("file:///tmp/x/sub/Doc.PDF");
    expect(file.scheme).toBe("file");
    expect(file.dir).toBe("tmp/x/sub");
    expect(file.base).toBe("Doc.PDF");
    expect(file.ext).toBe("pdf");
    expect(file.stem).toBe("Doc");

    const windows = canonicalStemInfo("upload://sub\\nested\\plan.docx?v=2");
    expect(windows.dir).toBe("sub/nested");
    expect(windows.base).toBe("plan.docx");

    const extensionless = canonicalStemInfo("Makefile");
    expect(extensionless.ext).toBe("");
    expect(extensionless.stem).toBe("Makefile");
    expect(extensionless.innerStem).toBe("Makefile");
  });
});

describe("tokenJaccardSimilarity", () => {
  test("is 1 for identical text and 0 for disjoint or empty text", () => {
    expect(tokenJaccardSimilarity(STANDARDS_RAW, STANDARDS_RAW)).toBe(1);
    expect(tokenJaccardSimilarity("Tomaten brauchen Sonne", "VAT codes map categories")).toBe(0);
    expect(tokenJaccardSimilarity("", "anything")).toBe(0);
    expect(tokenJaccardSimilarity("a b", "a b")).toBe(0);
  });

  test("ignores interim-conversion boilerplate so a conversion matches its raw body", () => {
    const similarity = tokenJaccardSimilarity(STANDARDS_CONVERSION, STANDARDS_RAW);
    // The `> Collection:` / `> Source:` / `## Page N` wrapper is fully inert:
    // what remains is the same word set as the raw `pdftotext` body.
    expect(similarity).toBe(1);
  });
});

describe("findActiveDocumentBySourceUri", () => {
  test("returns every active id in reading order and the first as canonical parent", async () => {
    const { engine, human, scopeId } = setup();
    const ids = await seedDocument(engine, human, scopeId, "upload://reports/quarterly.pdf", [
      { content: "Das erste Quartal zeigt stabile Buchungen." },
      { content: "Das zweite Quartal wächst im Varieté Segment." },
    ]);
    expect(ids).toHaveLength(2);
    const ref = findActiveDocumentBySourceUri(engine, scopeId, "upload://reports/quarterly.pdf");
    expect(ref).toBeDefined();
    expect(ref?.evidenceId).toBe(ids[0] as string);
    expect(ref?.evidenceIds).toEqual(ids);
    expect(findActiveDocumentBySourceUri(engine, scopeId, "upload://reports/unknown.pdf")).toBeUndefined();
  });

  test("never returns retracted rows", async () => {
    const { engine, human, scopeId } = setup();
    const ids = await seedDocument(engine, human, scopeId, "upload://gone.pdf", [
      { content: "Dieses Dokument wird verworfen." },
    ]);
    engine.forget({ evidenceId: ids[0] as string, reason: "reconcile test" }, human);
    expect(findActiveDocumentBySourceUri(engine, scopeId, "upload://gone.pdf")).toBeUndefined();
  });
});

describe("findActiveDocumentByBodyHash", () => {
  test("returns both the source uri and the canonical parent, strictly per scope", async () => {
    const { engine, human, scopeId } = setup();
    const otherScope = newScope(engine, human, "Reconcile other scope");
    const hash = bodyHashOf(STANDARDS_RAW);
    const ids = await seedDocument(
      engine,
      human,
      scopeId,
      "upload://standards/body-hash.pdf",
      [{ content: "Die Produktstandards beschreiben Erlebnisse." }, { content: "Die Servicegebühr beträgt fünf Prozent." }],
      { bodyHashInFirstChunk: hash },
    );

    const found = findActiveDocumentByBodyHash(engine, scopeId, hash);
    expect(found?.sourceUri).toBe("upload://standards/body-hash.pdf");
    expect(found?.evidenceId).toBe(ids[0] as string);
    expect(found?.evidenceIds).toEqual(ids);
    // Same hash in another scope: no leak, no cross-scope target.
    expect(findActiveDocumentByBodyHash(engine, otherScope, hash)).toBeUndefined();
    expect(findActiveDocumentByBodyHash(engine, scopeId, "0".repeat(64))).toBeUndefined();
  });

  test("ignores retracted documents that still carry the stamp", async () => {
    const { engine, human, scopeId } = setup();
    const hash = bodyHashOf("Ein kurzer Bericht über Platzkategorien.");
    const ids = await seedDocument(engine, human, scopeId, "upload://short.pdf", [
      { content: "Ein kurzer Bericht über Platzkategorien." },
    ], { bodyHashInFirstChunk: hash });
    expect(findActiveDocumentByBodyHash(engine, scopeId, hash)?.evidenceIds).toEqual(ids);
    engine.forget({ evidenceId: ids[0] as string, reason: "superseded body" }, human);
    expect(findActiveDocumentByBodyHash(engine, scopeId, hash)).toBeUndefined();
  });
});

describe("resolveReconcilePlan: exact uri re-ingest", () => {
  test("identical chunk ids mean unchanged_attach_media, changed ids mean supersede", async () => {
    const { engine, human, scopeId } = setup();
    const sourceUri = "upload://reports/quarterly.pdf";
    const ids = await seedDocument(engine, human, scopeId, sourceUri, [
      { content: "Das erste Quartal zeigt stabile Buchungen." },
      { content: "Das zweite Quartal wächst im Varieté Segment." },
    ]);

    const unchanged = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri,
      filename: "quarterly.pdf",
      markdown: "Das erste Quartal zeigt stabile Buchungen.",
      newEvidenceIds: [...ids].reverse(),
    });
    expect(unchanged.action).toBe("unchanged_attach_media");
    expect(unchanged.target?.evidenceId).toBe(ids[0] as string);
    expect(unchanged.target?.evidenceIds).toEqual(ids);

    const changed = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri,
      filename: "quarterly.pdf",
      markdown: "Das dritte Quartal zeigt neue Buchungen.",
      newEvidenceIds: ["ev_fresh_1", "ev_fresh_2", "ev_fresh_3"],
    });
    expect(changed.action).toBe("supersede");
    // Every stale id travels with the plan, so the caller can retract them all.
    expect(changed.target?.evidenceIds).toEqual(ids);

    const none = resolveReconcilePlan(engine, scopeId, {
      mode: "none",
      sourceUri,
      filename: "quarterly.pdf",
      markdown: "Das erste Quartal zeigt stabile Buchungen.",
      newEvidenceIds: [...ids],
    });
    expect(none.action).toBe("insert");
  });

  test("every plan target names the match kind and its similarity", async () => {
    const { engine, human, scopeId } = setup();
    const sourceUri = "upload://reports/quarterly.pdf";
    const ids = await seedDocument(engine, human, scopeId, sourceUri, [
      { content: "Das erste Quartal zeigt stabile Buchungen." },
    ]);

    const unchanged = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri,
      filename: "quarterly.pdf",
      markdown: "Das erste Quartal zeigt stabile Buchungen.",
      newEvidenceIds: [...ids],
    });
    expect(unchanged.action).toBe("unchanged_attach_media");
    expect(unchanged.target?.matchKind).toBe("exact_uri");
    expect(unchanged.target?.similarity).toBe(1);
    expect(unchanged.target?.evidenceIds).toEqual(ids);

    const changed = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri,
      filename: "quarterly.pdf",
      markdown: "Das dritte Quartal zeigt neue Buchungen.",
      newEvidenceIds: ["ev_changed"],
    });
    expect(changed.action).toBe("supersede");
    expect(changed.target?.matchKind).toBe("exact_uri");
    expect(changed.target?.similarity).toBe(0);
    expect(changed.target?.evidenceIds).toEqual(ids);
  });

  test("recognises an identical body hash before the new chunk ids exist", async () => {
    const { engine, human, scopeId } = setup();
    const sourceUri = "upload://prewrite/standards.pdf";
    const hash = bodyHashOf(STANDARDS_RAW);
    const ids = await seedDocument(engine, human, scopeId, sourceUri, [
      { content: STANDARDS_RAW },
    ], { bodyHashInFirstChunk: hash });

    // No `newEvidenceIds` at all: the stored stamp is the only identity.
    const preWrite = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri,
      filename: "standards.pdf",
      markdown: STANDARDS_RAW,
      normalizedBodySha256: hash,
    });
    expect(preWrite.action).toBe("unchanged_attach_media");
    expect(preWrite.target?.matchKind).toBe("exact_uri");
    expect(preWrite.target?.similarity).toBe(1);
    expect(preWrite.target?.evidenceIds).toEqual(ids);

    // `mode: "none"` still recognises the identical body instead of inserting.
    const noneDedupe = resolveReconcilePlan(engine, scopeId, {
      mode: "none",
      dedupeByContent: true,
      sourceUri,
      filename: "standards.pdf",
      markdown: STANDARDS_RAW,
      normalizedBodySha256: hash,
    });
    expect(noneDedupe.action).toBe("unchanged_attach_media");
    expect(noneDedupe.target?.evidenceIds).toEqual(ids);

    // A genuinely changed body never becomes "unchanged", and `none` never
    // supersedes it either.
    const changedHash = bodyHashOf("Ein anderer Stand der Produktstandards.");
    const changed = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri,
      filename: "standards.pdf",
      markdown: "Ein anderer Stand der Produktstandards.",
      normalizedBodySha256: changedHash,
    });
    expect(changed.action).toBe("supersede");
    expect(changed.target?.similarity).toBe(0);

    const noneChanged = resolveReconcilePlan(engine, scopeId, {
      mode: "none",
      dedupeByContent: true,
      sourceUri,
      filename: "standards.pdf",
      markdown: "Ein anderer Stand der Produktstandards.",
      normalizedBodySha256: changedHash,
    });
    expect(noneChanged.action).toBe("insert");
  });
});

describe("resolveReconcilePlan: content dedupe", () => {
  test("an in-job body hash match attaches media under the existing parent", async () => {
    const { engine, human, scopeId } = setup();
    const hash = bodyHashOf(STANDARDS_RAW);
    const ids = await seedDocument(
      engine,
      human,
      scopeId,
      "upload://standards/original.pdf",
      [{ content: STANDARDS_RAW }],
      { bodyHashInFirstChunk: hash },
    );

    const inJob = resolveReconcilePlan(engine, scopeId, {
      mode: "none",
      dedupeByContent: true,
      sourceUri: "upload://copy-elsewhere.pdf",
      filename: "copy-elsewhere.pdf",
      markdown: STANDARDS_RAW,
      normalizedBodySha256: hash,
      seenBodyHashes: new Map([[hash, "upload://standards/original.pdf"]]),
      newEvidenceIds: ["ev_new"],
    });
    expect(inJob.action).toBe("attach_media");
    expect(inJob.target?.sourceUri).toBe("upload://standards/original.pdf");
    expect(inJob.target?.evidenceId).toBe(ids[0] as string);
    expect((inJob.target as { matchKind?: string }).matchKind).toBe("body_hash");
    expect((inJob.target as { similarity?: number }).similarity).toBe(1);

    const storedHash = resolveReconcilePlan(engine, scopeId, {
      mode: "none",
      dedupeByContent: true,
      sourceUri: "upload://another-name.pdf",
      filename: "another-name.pdf",
      markdown: STANDARDS_RAW,
      normalizedBodySha256: hash,
      newEvidenceIds: ["ev_new"],
    });
    expect(storedHash.action).toBe("attach_media");
    expect(storedHash.target?.evidenceIds).toEqual(ids);
  });
});

describe("resolveReconcilePlan: interim Markdown reconciliation", () => {
  test("a clean conversion matches its raw PDF at auto=attach_media and supersede mode supersedes", async () => {
    const { engine, human, scopeId } = setup();
    const sourceUri = "upload://product-standards-de-pl.md";
    const ids = await seedDocument(
      engine,
      human,
      scopeId,
      sourceUri,
      [
        {
          content:
            "> Collection: Standards\n> Source: product-standards-de-pl.pdf\n\n# Produktstandards\n\nDie Produktstandards legen fest, wie Erlebnisse im Marktplatz beschrieben werden.",
        },
        {
          content:
            "## Page 2\n\nDie Servicegebühr beträgt fünf Prozent des Ticketpreises. Wertgutscheine behalten drei Jahre ihre Gültigkeit.",
          metadata: { chunkId: "page-2" },
        },
      ],
      { cryptoShred: true },
    );
    // Encrypted rows: verification must decrypt, not see null.
    expect(engine.getEvidence(ids[0] as string)?.cryptoShred).toBe(true);
    expect(engine.getEvidence(ids[0] as string)?.content).toContain("Produktstandards");

    const incoming = {
      sourceUri: "upload://product-standards-de-pl.pdf",
      filename: "product-standards-de-pl.pdf",
      markdown: STANDARDS_RAW,
    };
    const target = findConvertedMarkdownTarget(
      engine,
      scopeId,
      incoming.sourceUri,
      incoming.filename,
      incoming.markdown,
    );
    expect(target?.sourceUri).toBe(sourceUri);
    expect(target?.evidenceId).toBe(ids[0] as string);
    expect(target?.evidenceIds).toEqual(ids);
    expect(target?.matchKind).toBe("markdown_sibling");
    expect(target?.similarity).toBeGreaterThanOrEqual(0.7);

    const autoPlan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      ...incoming,
      newEvidenceIds: ["ev_raw_1"],
    });
    expect(autoPlan.action).toBe("attach_media");
    expect(autoPlan.target?.evidenceId).toBe(ids[0] as string);

    const supersedePlan = resolveReconcilePlan(engine, scopeId, {
      mode: "supersede",
      ...incoming,
      newEvidenceIds: ["ev_raw_1"],
    });
    expect(supersedePlan.action).toBe("supersede");
    expect(supersedePlan.target?.evidenceIds).toEqual(ids);

    const attachPlan = resolveReconcilePlan(engine, scopeId, {
      mode: "attach_media",
      ...incoming,
      newEvidenceIds: ["ev_raw_1"],
    });
    expect(attachPlan.action).toBe("attach_media");
  });

  test("matches a same-path interim conversion and a v1-prefixed stem sibling", async () => {
    const { engine, human } = setup();
    const pathScope = newScope(engine, human, "Reconcile path scope");
    const legacyScope = newScope(engine, human, "Reconcile legacy scope");

    const pathIds = await seedDocument(engine, human, pathScope, "upload://Standards/report.pdf.md", [
      { content: REPORT_BODY },
    ], { cryptoShred: true });
    const pathPlan = resolveReconcilePlan(engine, pathScope, {
      mode: "auto",
      sourceUri: "upload://report.pdf",
      filename: "report.pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_raw"],
    });
    expect(pathPlan.action).toBe("attach_media");
    expect(pathPlan.target?.sourceUri).toBe("upload://Standards/report.pdf.md");
    expect(pathPlan.target?.evidenceIds).toEqual(pathIds);

    const legacyIds = await seedDocument(engine, human, legacyScope, "upload://a1b2c3d4--report.md", [
      { content: REPORT_BODY },
    ]);
    const legacyPlan = resolveReconcilePlan(engine, legacyScope, {
      mode: "auto",
      sourceUri: "upload://report.pdf",
      filename: "report.pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_raw"],
    });
    expect(legacyPlan.action).toBe("attach_media");
    expect(legacyPlan.target?.sourceUri).toBe("upload://a1b2c3d4--report.md");
    expect(legacyPlan.target?.evidenceIds).toEqual(legacyIds);
  });

  test("supersedes a truncated interim conversion in auto mode", async () => {
    const { engine, human, scopeId } = setup();
    const truncated = [
      "> Collection: Standards",
      "> Source: broken.pdf",
      "",
      "## Page 1",
      "",
      "Die Produktstandards beschreiben Titel und Platzkategorie.",
    ].join("\n");
    const complete = [
      "Produktstandards",
      "",
      "Die Produktstandards beschreiben Titel und Platzkategorie.",
      "",
      "Zusätzlich gelten Regeln für Spielstätten, Servicegebühren, Wertgutscheine, Kontingente und Krimidinner.",
      "Varieté Abende werden mit Menü und Getränk angeboten, Krimidinner dauern etwa vier Stunden.",
    ].join("\n");
    const ids = await seedDocument(engine, human, scopeId, "upload://broken.md", [
      { content: truncated },
    ]);
    const similarity = tokenJaccardSimilarity(truncated, complete);
    // Declared source + real overlap: the candidate is verified, but far below
    // the `auto` keep threshold, so the stale conversion is replaced.
    expect(similarity).toBeGreaterThanOrEqual(0.2);
    expect(similarity).toBeLessThan(0.7);

    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://broken.pdf",
      filename: "broken.pdf",
      markdown: complete,
      newEvidenceIds: ["ev_raw"],
    });
    expect(plan.action).toBe("supersede");
    expect(plan.target?.sourceUri).toBe("upload://broken.md");
    expect(plan.target?.evidenceIds).toEqual(ids);
  });

  test("refuses an unrelated same-name Markdown file (README gardening vs README ERP)", async () => {
    const { engine, human, scopeId } = setup();
    const garden = [
      "Tomaten brauchen Sonne und regelmäßiges Gießen. Der Kompost liegt hinter dem Schuppen.",
      "Rosen schneidet man im Frühjahr, Kräuter erst nach der Blüte.",
    ].join("\n");
    const erp = [
      "The tax code table maps each product category to a VAT rate.",
      "Export invoices carry a customs tariff number and an origin country code.",
    ].join("\n");
    await seedDocument(engine, human, scopeId, "upload://README.md", [{ content: garden }], {
      cryptoShred: true,
    });

    // The names match, the content does not: no candidate may be returned.
    expect(
      findConvertedMarkdownTarget(engine, scopeId, "upload://README.pdf", "README.pdf", erp),
    ).toBeUndefined();
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://README.pdf",
      filename: "README.pdf",
      markdown: erp,
      newEvidenceIds: ["ev_readme"],
    });
    expect(plan.action).toBe("insert");
  });

  test("honours a declared `> Source:` header below the plain sibling floor", async () => {
    const { engine, human } = setup();
    const declaredScope = newScope(engine, human, "Reconcile declared source");
    const silentScope = newScope(engine, human, "Reconcile silent source");
    // The interim conversion's own filename does not name the source PDF and
    // the body is a short excerpt: only the header ties the two together, and
    // it is what lowers the floor from 0.45 to 0.20.
    const excerpt = (declaration: readonly string[]): string =>
      [
        ...declaration,
        "## Page 1",
        "",
        "Die Produktstandards beschreiben Titel und Platzkategorie.",
      ].join("\n");
    const complete = [
      "Produktstandards",
      "",
      "Die Produktstandards beschreiben Titel und Platzkategorie.",
      "",
      "Zusätzlich gelten Regeln für Spielstätten, Servicegebühren, Wertgutscheine, Kontingente und Krimidinner.",
      "Varieté Abende werden mit Menü und Getränk angeboten, Krimidinner dauern etwa vier Stunden.",
    ].join("\n");
    const similarity = tokenJaccardSimilarity(excerpt(["> Source: broken.pdf"]), complete);
    expect(similarity).toBeGreaterThanOrEqual(0.2);
    expect(similarity).toBeLessThan(0.45);

    const declaredIds = await seedDocument(engine, human, declaredScope, "upload://Standards/broken.md", [
      {
        content: excerpt(["> Collection: Standards", "> Source: broken.pdf"]),
        metadata: { filename: "scan-output.md" },
      },
    ]);
    const target = findConvertedMarkdownTarget(
      engine,
      declaredScope,
      "upload://broken.pdf",
      "broken.pdf",
      complete,
    );
    expect(target?.sourceUri).toBe("upload://Standards/broken.md");
    expect(target?.evidenceIds).toEqual(declaredIds);
    expect(target?.similarity).toBe(similarity);

    // Same name, same excerpt, no declaration, same sub-floor similarity: the
    // candidate stays a separate document instead of being merged.
    await seedDocument(engine, human, silentScope, "upload://Standards/broken.md", [
      {
        content: excerpt(["> Collection: Standards"]),
        metadata: { filename: "scan-output.md" },
      },
    ]);
    expect(
      findConvertedMarkdownTarget(
        engine,
        silentScope,
        "upload://broken.pdf",
        "broken.pdf",
        complete,
      ),
    ).toBeUndefined();
  });

  test("refuses an ambiguous tie between two equally similar conversions", async () => {
    const { engine, human, scopeId } = setup();
    // Both are name-siblings of `doc.pdf` (interim base name and clean stem)
    // and both carry the identical body: no candidate may win.
    await seedDocument(engine, human, scopeId, "upload://Standards/doc.pdf.md", [
      { content: REPORT_BODY },
    ]);
    await seedDocument(engine, human, scopeId, "upload://Other/doc.md", [
      { content: REPORT_BODY },
    ]);
    expect(
      findConvertedMarkdownTarget(engine, scopeId, "upload://sub/doc.pdf", "doc.pdf", REPORT_BODY),
    ).toBeUndefined();
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://sub/doc.pdf",
      filename: "doc.pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_doc"],
    });
    expect(plan.action).toBe("insert");
  });

  test("never merges across raw extensions (budget.xlsx vs budget.docx.md)", async () => {
    const { engine, human, scopeId } = setup();
    const docxConversion = [
      "> Source: budget.docx",
      "",
      "Die Budgettabelle listet Platzkategorien, Kontingente und Servicegebühren für jede Spielstätte.",
      "Jede Zeile trägt einen Kontingentdeckel für den Vorverkauf und einen Preis pro Kategorie.",
    ].join("\n");
    const incoming = [
      "Die Budgettabelle listet Platzkategorien, Kontingente und Servicegebühren für jede Spielstätte.",
      "Jede Zeile trägt einen Kontingentdeckel für den Vorverkauf und einen Preis pro Kategorie.",
      "Zusätzlich eine Spalte für Rabatte.",
    ].join("\n");
    // The text is a near-perfect match: only the extension rule keeps the two
    // spreadsheets apart.
    expect(tokenJaccardSimilarity(docxConversion, incoming)).toBeGreaterThanOrEqual(0.7);

    await seedDocument(
      engine,
      human,
      scopeId,
      "upload://docs/budget.docx.md",
      [{ content: docxConversion }],
      { cryptoShred: true },
    );
    expect(
      findConvertedMarkdownTarget(engine, scopeId, "upload://docs/budget.xlsx", "budget.xlsx", incoming),
    ).toBeUndefined();
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://docs/budget.xlsx",
      filename: "budget.xlsx",
      markdown: incoming,
      newEvidenceIds: ["ev_xlsx"],
    });
    expect(plan.action).toBe("insert");
  });

  test("matches NFC and NFD spellings of the same filename", async () => {
    const { engine, human } = setup();
    const nfcScope = newScope(engine, human, "Reconcile NFC");
    const nfdScope = newScope(engine, human, "Reconcile NFD");
    const body = "Die Äpfel werden im Herbst geerntet und zu Most gepresst.";
    const nfdName = "A\u0308pfel.pdf";
    const nfcName = "Äpfel.pdf";

    // macOS exports NFD; this module compares NFC everywhere.
    expect(canonicalStemInfo(nfdName).stem).toBe("Äpfel");
    expect(canonicalStemInfo(nfdName).stem).toBe(canonicalStemInfo(nfcName).stem);

    const nfcIds = await seedDocument(engine, human, nfcScope, "upload://Äpfel.md", [
      { content: body },
    ]);
    const fromNfd = resolveReconcilePlan(engine, nfcScope, {
      mode: "auto",
      sourceUri: `upload://${nfdName}`,
      filename: nfdName,
      markdown: body,
      newEvidenceIds: ["ev_apfel"],
    });
    expect(fromNfd.action).toBe("attach_media");
    expect(fromNfd.target?.sourceUri).toBe("upload://Äpfel.md");
    expect(fromNfd.target?.evidenceIds).toEqual(nfcIds);

    const nfdIds = await seedDocument(engine, human, nfdScope, "upload://A\u0308pfel.md", [
      { content: body },
    ]);
    const fromNfc = resolveReconcilePlan(engine, nfdScope, {
      mode: "auto",
      sourceUri: `upload://${nfcName}`,
      filename: nfcName,
      markdown: body,
      newEvidenceIds: ["ev_apfel"],
    });
    expect(fromNfc.action).toBe("attach_media");
    expect(fromNfc.target?.sourceUri).toBe("upload://A\u0308pfel.md");
    expect(fromNfc.target?.evidenceIds).toEqual(nfdIds);
  });

  test("matches a mixed-case raw name against a lowercase conversion", async () => {
    const { engine, human, scopeId } = setup();
    const ids = await seedDocument(engine, human, scopeId, "upload://notes/report.md", [
      { content: REPORT_BODY },
    ]);
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://notes/Report.PDF",
      filename: "Report.PDF",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_upper"],
    });
    expect(plan.action).toBe("attach_media");
    expect(plan.target?.sourceUri).toBe("upload://notes/report.md");
    expect(plan.target?.evidenceIds).toEqual(ids);
  });

  test("ignores archived conversions (status must be active)", async () => {
    const { engine, human, scopeId } = setup();
    const ids = await seedDocument(engine, human, scopeId, "upload://notes/report.md", [
      { content: REPORT_BODY },
    ], { bodyHashInFirstChunk: bodyHashOf(REPORT_BODY) });
    engine.archiveEvidence({ evidenceId: ids[0] as string, reason: "reconcile test" }, human);

    expect(findActiveDocumentBySourceUri(engine, scopeId, "upload://notes/report.md")).toBeUndefined();
    expect(
      findActiveDocumentByBodyHash(engine, scopeId, bodyHashOf(REPORT_BODY)),
    ).toBeUndefined();
    expect(
      findConvertedMarkdownTarget(engine, scopeId, "upload://notes/report.pdf", "report.pdf", REPORT_BODY),
    ).toBeUndefined();
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://notes/report.pdf",
      filename: "report.pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_report_pdf"],
    });
    expect(plan.action).toBe("insert");
  });

  test("finds a conversion at position 2,051 of a large scope", async () => {
    const { engine, human, scopeId } = setup();
    const filler: Array<{ content: string; sourceUri: string }> = [];
    for (let index = 0; index < 2_050; index += 1) {
      const id = String(index).padStart(4, "0");
      filler.push({
        content: `Notiz ${id} beschreibt Kontingente und Platzkategorien im Spielplan.`,
        sourceUri: `upload://zzz/bulk-${id}.md`,
      });
    }
    // Sorted by source_uri, the target lands last: a blind LIMIT over the
    // scope would cut it, the stem filter finds it.
    const ids = await seedDocument(engine, human, scopeId, "upload://zzz/target.pdf.md", [
      { content: REPORT_BODY },
    ]);
    await engine.recordEvidenceBatch(
      filler.map((entry) => ({
        scopeId,
        content: entry.content,
        sourceUri: entry.sourceUri,
        sourceClass: "bulk_upload",
      })),
      human,
    );

    const listCount = engine.db
      .prepare(
        `SELECT COUNT(DISTINCT source_uri) AS n FROM evidence
          WHERE scope_id = ? AND status = 'active' AND source_uri IS NOT NULL
            AND lower(source_uri) LIKE '%.md'`,
      )
      .get<{ n: number }>(scopeId)?.n;
    expect(listCount).toBe(2_051);

    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://zzz/target.pdf",
      filename: "target.pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_target_pdf"],
    });
    expect(plan.action).toBe("attach_media");
    expect(plan.target?.sourceUri).toBe("upload://zzz/target.pdf.md");
    expect(plan.target?.evidenceIds).toEqual(ids);
  });

  test("never matches a Markdown document of another scope", async () => {
    const { engine, human } = setup();
    const alpha = newScope(engine, human, "Reconcile alpha");
    const beta = newScope(engine, human, "Reconcile beta");
    await seedDocument(engine, human, alpha, "upload://report.md", [{ content: REPORT_BODY }]);

    const plan = resolveReconcilePlan(engine, beta, {
      mode: "auto",
      sourceUri: "upload://report.pdf",
      filename: "report.pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_raw"],
    });
    expect(plan.action).toBe("insert");
    expect(
      findConvertedMarkdownTarget(engine, beta, "upload://report.pdf", "report.pdf", REPORT_BODY),
    ).toBeUndefined();
  });

  test("never merges two raw files that merely share a stem", async () => {
    const { engine, human, scopeId } = setup();
    await seedDocument(engine, human, scopeId, "upload://budget.docx", [
      { content: "Das Budget für Varieté Abende liegt bei fünfzig Prozent." },
    ]);
    const incomingMarkdown = [
      "Die Budgettabelle listet Platzkategorien und Kontingente.",
      "Jede Zeile trägt einen Kontingentdeckel für den Vorverkauf.",
    ].join("\n");
    // Raw `.docx` is not a converted Markdown sibling, so nothing is listed.
    expect(
      findConvertedMarkdownTarget(
        engine,
        scopeId,
        "upload://budget.xlsx",
        "budget.xlsx",
        incomingMarkdown,
      ),
    ).toBeUndefined();
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://budget.xlsx",
      filename: "budget.xlsx",
      markdown: incomingMarkdown,
      newEvidenceIds: ["ev_xlsx"],
    });
    expect(plan.action).toBe("insert");
  });

  test("never merges two ordinary Markdown uploads by stem", async () => {
    const { engine, human, scopeId } = setup();
    await seedDocument(engine, human, scopeId, "upload://notes.md", [{ content: REPORT_BODY }]);
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      sourceUri: "upload://notes-2.md",
      filename: "notes-2.md",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_md"],
    });
    expect(plan.action).toBe("insert");
  });

  test("requires high similarity before accepting a copy-suffixed sibling", async () => {
    const { engine, human } = setup();
    const similarScope = newScope(engine, human, "Reconcile copy scope");
    const unrelatedScope = newScope(engine, human, "Reconcile copy unrelated");

    await seedDocument(engine, human, similarScope, "upload://foo.md", [{ content: REPORT_BODY }]);
    const accepted = resolveReconcilePlan(engine, similarScope, {
      mode: "auto",
      sourceUri: "upload://foo (1).pdf",
      filename: "foo (1).pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_copy"],
    });
    expect(accepted.action).toBe("attach_media");
    expect(accepted.target?.sourceUri).toBe("upload://foo.md");

    await seedDocument(engine, human, unrelatedScope, "upload://foo.md", [
      { content: "Tomaten brauchen Sonne und regelmäßiges Gießen." },
    ]);
    const refused = resolveReconcilePlan(engine, unrelatedScope, {
      mode: "auto",
      sourceUri: "upload://foo (1).pdf",
      filename: "foo (1).pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_copy"],
    });
    expect(refused.action).toBe("insert");
  });
});

describe("resolveReconcilePlan: copy-suffix canonical matching", () => {
  test("`foo (1).docx` reconciles into an already-active raw `foo.docx` without content dedupe", async () => {
    const { engine, human, scopeId } = setup();
    const canonicalUri = "upload://download-zip/foo.docx";
    const canonicalIds = await seedDocument(engine, human, scopeId, canonicalUri, [
      { content: REPORT_BODY },
    ]);

    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://download-zip/foo (1).docx",
      filename: "foo (1).docx",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_copy_docx"],
    });
    expect(plan.action).toBe("attach_media");
    expect(plan.target?.matchKind).toBe("copy_suffix");
    expect(plan.target?.sourceUri).toBe(canonicalUri);
    expect(plan.target?.evidenceId).toBe(canonicalIds[0] as string);
    expect(plan.target?.evidenceIds).toEqual(canonicalIds);
  });

  test("`foo (1).pdf` reconciles into `foo.pdf` after `foo.pdf` superseded `foo.md`", async () => {
    const { engine, human, scopeId } = setup();
    const markdownIds = await seedDocument(engine, human, scopeId, "upload://foo.md", [
      {
        content: [
          "> Source: foo.pdf",
          "",
          "## Page 1",
          "",
          REPORT_BODY,
        ].join("\n"),
      },
    ]);
    const pdfIds = await seedDocument(engine, human, scopeId, "upload://foo.pdf", [
      { content: REPORT_BODY },
    ]);
    // The raw PDF replaced the earlier interim Markdown conversion.
    engine.supersedeEvidence(
      { scopeId, evidenceId: markdownIds[0] as string, reason: "raw re-ingest reconciliation" },
      human,
    );
    expect(findActiveDocumentBySourceUri(engine, scopeId, "upload://foo.md")).toBeUndefined();

    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://download-zip/foo (1).pdf",
      filename: "foo (1).pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_copy_pdf"],
    });
    expect(plan.action).toBe("attach_media");
    expect(plan.target?.matchKind).toBe("copy_suffix");
    expect(plan.target?.sourceUri).toBe("upload://foo.pdf");
    expect(plan.target?.evidenceIds).toEqual(pdfIds);
  });

  test("normalizes ` - Kopie` and ` - Copy (2)` suffixes and reconciles both", async () => {
    const { engine, human } = setup();
    const kopieScope = newScope(engine, human, "Reconcile Kopie");
    const copyScope = newScope(engine, human, "Reconcile Copy");

    const kopie = canonicalStemInfo("upload://download-zip/foo - Kopie.docx");
    expect(kopie.cleanStem).toBe("foo - Kopie");
    expect(kopie.strippedCopyStem).toBe("foo");
    expect(kopie.hasCopySuffix).toBe(true);
    const copy = canonicalStemInfo("upload://download-zip/foo - Copy (2).pdf");
    expect(copy.cleanStem).toBe("foo - Copy (2)");
    expect(copy.strippedCopyStem).toBe("foo");
    expect(copy.hasCopySuffix).toBe(true);

    const docxIds = await seedDocument(engine, human, kopieScope, "upload://foo.docx", [
      { content: REPORT_BODY },
    ]);
    const kopiePlan = resolveReconcilePlan(engine, kopieScope, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://download-zip/foo - Kopie.docx",
      filename: "foo - Kopie.docx",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_kopie"],
    });
    expect(kopiePlan.action).toBe("attach_media");
    expect(kopiePlan.target?.matchKind).toBe("copy_suffix");
    expect(kopiePlan.target?.sourceUri).toBe("upload://foo.docx");
    expect(kopiePlan.target?.evidenceIds).toEqual(docxIds);

    const pdfIds = await seedDocument(engine, human, copyScope, "upload://other/foo.pdf", [
      { content: STANDARDS_RAW },
    ]);
    const copyTarget = findCopySuffixCanonicalTarget(
      engine,
      copyScope,
      "upload://download-zip/foo - Copy (2).pdf",
      "foo - Copy (2).pdf",
      STANDARDS_RAW,
    );
    expect(copyTarget?.matchKind).toBe("copy_suffix");
    expect(copyTarget?.sourceUri).toBe("upload://other/foo.pdf");
    expect(copyTarget?.evidenceIds).toEqual(pdfIds);
    const copyPlan = resolveReconcilePlan(engine, copyScope, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://download-zip/foo - Copy (2).pdf",
      filename: "foo - Copy (2).pdf",
      markdown: STANDARDS_RAW,
      newEvidenceIds: ["ev_copy2"],
    });
    expect(copyPlan.action).toBe("attach_media");
    expect(copyPlan.target?.matchKind).toBe("copy_suffix");
    expect(copyPlan.target?.sourceUri).toBe("upload://other/foo.pdf");
  });

  test("never collapses a copy-suffixed file whose content is genuinely different", async () => {
    const { engine, human, scopeId } = setup();
    await seedDocument(engine, human, scopeId, "upload://report.docx", [
      { content: REPORT_BODY },
    ]);
    const differentText = [
      "Tomaten brauchen Sonne und regelmäßiges Gießen. Der Kompost liegt hinter dem Schuppen.",
      "Rosen schneidet man im Frühjahr, Kräuter erst nach der Blüte.",
    ].join("\n");
    expect(tokenJaccardSimilarity(REPORT_BODY, differentText)).toBeLessThan(0.85);

    const target = findCopySuffixCanonicalTarget(
      engine,
      scopeId,
      "upload://report (1).docx",
      "report (1).docx",
      differentText,
    );
    expect(target).toBeUndefined();
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://report (1).docx",
      filename: "report (1).docx",
      markdown: differentText,
      newEvidenceIds: ["ev_report_copy"],
    });
    expect(plan.action).toBe("insert");
  });

  test("preserves distinct provenance roots for differently named identical Markdown uploads (OB-07)", async () => {
    const { engine, human, scopeId } = setup();
    await seedDocument(engine, human, scopeId, "upload://a.md", [{ content: REPORT_BODY }]);
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://b.md",
      filename: "b.md",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_b"],
    });
    expect(plan.action).toBe("insert");
  });

  test("reconciles an uncommitted in-job seen body hash for `foo (1).docx`", async () => {
    const { engine, scopeId } = setup();
    const hash = bodyHashOf(REPORT_BODY);
    // `upload://foo.docx` is still buffered in the same batch (not in SQLite).
    const plan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://download-zip/foo (1).docx",
      filename: "foo (1).docx",
      markdown: REPORT_BODY,
      normalizedBodySha256: hash,
      seenBodyHashes: new Map([[hash, "upload://download-zip/foo.docx"]]),
      newEvidenceIds: ["ev_copy_pending"],
    });
    expect(plan.action).toBe("attach_media");
    expect(plan.target?.matchKind).toBe("copy_suffix");
    expect(plan.target?.sourceUri).toBe("upload://download-zip/foo.docx");
    expect(plan.target?.evidenceId).toBe("");
    expect(plan.target?.evidenceIds).toEqual([]);
  });

  test("bracketed years and 4-digit parenthesized years are not copy suffixes", async () => {
    const { engine, human, scopeId } = setup();
    const spec = canonicalStemInfo("upload://Spec [2026].pdf");
    expect(spec.hasCopySuffix).toBe(false);
    expect(spec.strippedCopyStem).toBe("Spec [2026]");
    const report = canonicalStemInfo("upload://Report (2026).pdf");
    expect(report.hasCopySuffix).toBe(false);
    expect(report.strippedCopyStem).toBe("Report (2026)");
    // Sanity: real 1–3 digit copy indexes still match.
    expect(canonicalStemInfo("upload://foo (1).docx").hasCopySuffix).toBe(true);
    expect(canonicalStemInfo("upload://foo (12).docx").hasCopySuffix).toBe(true);

    await seedDocument(engine, human, scopeId, "upload://Spec.pdf", [
      { content: REPORT_BODY },
    ]);
    await seedDocument(engine, human, scopeId, "upload://Report.pdf", [
      { content: REPORT_BODY },
    ]);
    const specPlan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://Spec [2026].pdf",
      filename: "Spec [2026].pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_spec_year"],
    });
    expect(specPlan.action).toBe("insert");
    const reportPlan = resolveReconcilePlan(engine, scopeId, {
      mode: "auto",
      dedupeByContent: false,
      sourceUri: "upload://Report (2026).pdf",
      filename: "Report (2026).pdf",
      markdown: REPORT_BODY,
      newEvidenceIds: ["ev_report_year"],
    });
    expect(reportPlan.action).toBe("insert");
  });
});

describe("findAnyCanonicalSiblingForMedia", () => {
  test("finds an active interim Markdown sibling when a raw upload is tombstone-blocked", async () => {
    const { engine, human, scopeId } = setup();
    const interimBody = [
      "> Source: broken.pdf",
      "",
      "Interne Notiz über Platzkategorien und Kontingente im Spielplan.",
    ].join("\n");
    const rawBody = "Ein völlig anderer Text über Tomaten im Garten und Kompost hinter dem Schuppen.";
    const markdownIds = await seedDocument(
      engine,
      human,
      scopeId,
      "upload://Standards/broken.md",
      [{ content: interimBody }],
    );

    // Create a durable value tombstone for the raw body, then prove the raw
    // upload's insert is completely blocked.
    const poisonIds = await seedDocument(
      engine,
      human,
      scopeId,
      "upload://poison/seed.txt",
      [{ content: rawBody }],
    );
    engine.forget({ evidenceId: poisonIds[0] as string, reason: "reconcile tombstone" }, human);
    const blocked = await engine.recordEvidenceBatch(
      [
        {
          scopeId,
          content: rawBody,
          sourceUri: "upload://broken.pdf",
          sourceClass: "bulk_upload",
        },
      ],
      human,
    );
    expect(blocked.records).toHaveLength(0);
    expect(blocked.blocked).toHaveLength(1);

    // The ordinary plan is `insert`: the bodies do not pass any similarity gate.
    expect(
      resolveReconcilePlan(engine, scopeId, {
        mode: "auto",
        dedupeByContent: false,
        sourceUri: "upload://broken.pdf",
        filename: "broken.pdf",
        markdown: rawBody,
        newEvidenceIds: ["ev_blocked"],
      }).action,
    ).toBe("insert");

    const sibling = findAnyCanonicalSiblingForMedia(
      engine,
      scopeId,
      "upload://broken.pdf",
      "broken.pdf",
      rawBody,
    );
    expect(sibling?.sourceUri).toBe("upload://Standards/broken.md");
    expect(sibling?.evidenceId).toBe(markdownIds[0] as string);
    expect(sibling?.evidenceIds).toEqual(markdownIds);
    expect(sibling?.matchKind).toBe("markdown_sibling");

    const aliasSibling = findTombstoneBlockedCanonicalTarget(
      engine,
      scopeId,
      "upload://broken.pdf",
      "broken.pdf",
      rawBody,
    );
    expect(aliasSibling?.sourceUri).toBe("upload://Standards/broken.md");
  });

  test("never attaches a tombstone-blocked same-stem upload to unrelated content", async () => {
    const { engine, human, scopeId } = setup();
    const garden = [
      "Tomaten brauchen Sonne und regelmäßiges Gießen. Der Kompost liegt hinter dem Schuppen.",
      "Rosen schneidet man im Frühjahr, Kräuter erst nach der Blüte.",
    ].join("\n");
    const erp = [
      "The tax code table maps each product category to a VAT rate.",
      "Export invoices carry a customs tariff number and an origin country code.",
    ].join("\n");
    await seedDocument(engine, human, scopeId, "upload://README.md", [{ content: garden }]);
    expect(tokenJaccardSimilarity(garden, erp)).toBe(0);
    expect(
      findAnyCanonicalSiblingForMedia(engine, scopeId, "upload://README.pdf", "README.pdf", erp),
    ).toBeUndefined();

    // Related same-stem interim Markdown: similarity clears the 0.25 fallback
    // floor (but stays below the 0.45 verified sibling floor), so the fallback
    // gate itself accepts it.
    const storedStandards = [
      "Die Produktstandards beschreiben Erlebnisse im Marktplatz und legen Prüfregeln für Spielstätten fest.",
    ].join("\n");
    const relatedStandards = [
      storedStandards,
      "Tomaten Sonne Kompost Schuppen Rosen Frühjahr Kräuter Blüte Steuer Zoll Rechnung Export",
      "Produkt Kategorie Zinssatz Rabatt",
    ].join(" ");
    const similarity = tokenJaccardSimilarity(storedStandards, relatedStandards);
    expect(similarity).toBeGreaterThanOrEqual(0.25);
    expect(similarity).toBeLessThan(0.45);
    const standardsIds = await seedDocument(
      engine,
      human,
      scopeId,
      "upload://standards.md",
      [{ content: storedStandards, metadata: { filename: "scan-output.md" } }],
    );
    const target = findAnyCanonicalSiblingForMedia(
      engine,
      scopeId,
      "upload://standards.pdf",
      "standards.pdf",
      relatedStandards,
    );
    expect(target?.sourceUri).toBe("upload://standards.md");
    expect(target?.evidenceId).toBe(standardsIds[0] as string);
    expect(target?.evidenceIds).toEqual(standardsIds);
    expect(target?.matchKind).toBe("markdown_sibling");
    expect(target?.similarity).toBe(similarity);
  });
});
