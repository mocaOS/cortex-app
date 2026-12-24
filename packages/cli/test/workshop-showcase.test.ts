/**
 * Wave 53 §5 — standalone workshop showcase handler, CLI catalogs and
 * walkthrough.
 *
 * Exercises the real seeded engine through the injectable resolver, commit and
 * provider seams. Positive controls prove the guided correction and refusal
 * flows; discriminating negative controls mutate copies, metadata, policy
 * inputs and stale previews so each invariant can fail independently.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createWorkshopShowcase,
  buildWorkshopFirstRead,
  buildWorkshopMutationPreview,
  resolveWorkshopFromSignedContent,
  checkWorkshopImpactSubmit,
  createWorkshopImpactPreviewSession,
  describeWorkshopMutations,
  describeWorkshopShowcaseError,
  runWorkshopShowcaseCommand,
  validateWorkshopImpactPreview,
  validateWorkshopResolution,
  validateWorkshopReturnedExcerpts,
  WORKSHOP_CORRECTION_AUDIT_ORDER,
  WORKSHOP_MUTATION_KINDS,
  WORKSHOP_MUTATION_KEYS,
  WORKSHOP_SHOWCASE_CORRECTION_AT,
  WORKSHOP_SHOWCASE_INDEPENDENT_ID,
  WORKSHOP_SHOWCASE_PROJECTS,
  WORKSHOP_SHOWCASE_SCENARIO_ID,
  WORKSHOP_WALKTHROUGH_ORDER,
  type WorkshopFirstReadSnippet,
  type WorkshopImpactPreview,
  type WorkshopResolution,
  type WorkshopShowcase,
} from "../src/workshop-showcase.ts";
import {
  createWorkshopTranslator,
  getEffectiveWorkshopCatalog,
  getWorkshopCliCatalog,
  validateWorkshopCliCatalog,
  workshopCatalogKeys,
  workshopMessage,
} from "../src/locales/index.ts";
import { WORKSHOP_CLI_EN } from "../src/locales/en.ts";
import { WORKSHOP_CLI_DE } from "../src/locales/de.ts";
import {
  WORKSHOP_LOCALE_KEYS,
  WORKSHOP_MUTATION_KINDS as CONTRACT_MUTATION_KINDS,
  WORKSHOP_SETTING as CONTRACT_SETTING,
  WORKSHOP_SUBJECT as CONTRACT_SUBJECT,
  WORKSHOP_STRINGS,
  assertLiteralQuoteAndUnit,
  translateWorkshop,
  validateResolution,
  validateWorkshopLocaleCatalog,
} from "./workshop-contract.ts";

const roots: string[] = [];
const showcases: WorkshopShowcase[] = [];

afterEach(async () => {
  for (const showcase of showcases.splice(0).reverse()) {
    await showcase.cleanup().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix = "cortex-workshop-showcase-test-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function newShowcase(
  options: Parameters<typeof createWorkshopShowcase>[0] = {},
): Promise<WorkshopShowcase> {
  const showcase = await createWorkshopShowcase({
    parentDir: options.parentDir ?? tempRoot(),
    env: options.env ?? {},
    ...options,
  });
  showcases.push(showcase);
  return showcase;
}

function parseLastJson(text: string): Record<string, unknown> {
  const line = text.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error("no JSON output");
  return JSON.parse(line) as Record<string, unknown>;
}

function rolloutEvidenceMetadata(showcase: WorkshopShowcase, evidenceId: string, patch: Record<string, unknown>): void {
  const record = showcase.engine.getEvidence(evidenceId);
  if (!record) throw new Error(`missing evidence ${evidenceId}`);
  showcase.engine.db
    .prepare("UPDATE evidence SET metadata_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...(record.metadata ?? {}), ...patch }), evidenceId);
}

// ---------------------------------------------------------------------------
// Catalogs
// ---------------------------------------------------------------------------

describe("workshop CLI catalogs", () => {
  test("new en/de catalogs are complete, translated and preserve every frozen contract key", () => {
    expect(validateWorkshopCliCatalog()).toEqual([]);
    expect(Object.keys(WORKSHOP_CLI_EN).sort()).toEqual(Object.keys(WORKSHOP_CLI_DE).sort());
    expect(getWorkshopCliCatalog("de")).toBe(WORKSHOP_CLI_DE);
    expect(getWorkshopCliCatalog("de-DE")).toBe(WORKSHOP_CLI_DE);
    expect(getWorkshopCliCatalog("fr-FR")).toBe(WORKSHOP_CLI_EN);

    for (const key of WORKSHOP_LOCALE_KEYS) {
      expect(typeof WORKSHOP_STRINGS.en[key]).toBe("string");
      expect(typeof WORKSHOP_STRINGS.de[key]).toBe("string");
      const templates = [
        getEffectiveWorkshopCatalog("en")[key]!,
        getEffectiveWorkshopCatalog("de")[key]!,
      ];
      for (const locale of ["en", "de"] as const) {
        const template = getEffectiveWorkshopCatalog(locale)[key]!;
        const params: Record<string, string> = {};
        for (const match of template.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
          params[match[1]!] = "sample";
        }
        expect(workshopMessage(locale, key, params).length).toBeGreaterThan(0);
      }
      expect(templates.some((template) => template.length > 0)).toBe(true);
    }
    const effectiveEn = getEffectiveWorkshopCatalog("en");
    const effectiveDe = getEffectiveWorkshopCatalog("de");
    expect(Object.keys(effectiveEn).sort()).toEqual(workshopCatalogKeys());
    expect(Object.keys(effectiveDe).sort()).toEqual(Object.keys(effectiveEn).sort());
    for (const key of [...WORKSHOP_LOCALE_KEYS, "cli.scenario.title", "cli.step.verify.first-read"]) {
      expect(effectiveEn[key]?.trim().length).toBeGreaterThan(0);
      expect(effectiveDe[key]?.trim().length).toBeGreaterThan(0);
    }
    // Shared locale keys reuse p53-locales; CLI overlay only adds missing/CLI keys.
    expect(workshopMessage("en", "setup.title")).toBe("Disposable workshop");
    expect(workshopMessage("de", "setup.title")).toBe("Temporärer Workshop");
    expect(workshopMessage("en", "setup.databaseLocation", { path: "/tmp/db" })).toBe(
      "Database: /tmp/db",
    );
    expect(workshopMessage("de", "setup.databaseLocation", { path: "/tmp/db" })).toBe(
      "Datenbank: /tmp/db",
    );

    for (const locale of ["en", "de"] as const) {
      for (const kind of WORKSHOP_MUTATION_KINDS) {
        const keys = WORKSHOP_MUTATION_KEYS[kind];
        expect(workshopMessage(locale, keys.labelKey).length).toBeGreaterThan(0);
        expect(workshopMessage(locale, keys.confirmKey).length).toBeGreaterThan(0);
        expect(workshopMessage(locale, keys.descriptionKey).length).toBeGreaterThan(0);
        expect(workshopMessage(locale, keys.labelKey)).not.toBe(
          workshopMessage(locale, WORKSHOP_MUTATION_KEYS[kind === "correction" ? "expiry" : "correction"].labelKey),
        );
      }
      expect(assertLiteralQuoteAndUnit(locale, "A project may borrow the projector for up to 24 hours.", "hours").quote).toContain(
        "A project may borrow the projector for up to 24 hours.",
      );
      expect(translateWorkshop(locale, "review.relationshipTable").length).toBeGreaterThan(0);
      const tr = createWorkshopTranslator(locale);
      expect(tr.locale).toBe(locale);
      expect(tr.t("answer.noConclusion")).toBe(
        locale === "en" ? "No conclusion" : "Kein Ergebnis",
      );
    }
  });

  test("catalog validator rejects missing, extra, empty, malformed, placeholder drift and duplicate entries", () => {
    const en = WORKSHOP_CLI_EN as Record<string, string>;
    const de = WORKSHOP_CLI_DE as Record<string, string>;
    expect(validateWorkshopCliCatalog({ en, de })).toEqual([]);

    const missing = { ...de };
    delete missing["setup.databaseLocation"];
    expect(validateWorkshopCliCatalog({ en, de: missing })).toContainEqual(
      expect.objectContaining({ code: "locale.key_missing", key: "setup.databaseLocation" }),
    );

    const extra = { ...de, "cli.extra": "Zusatz" };
    expect(validateWorkshopCliCatalog({ en, de: extra })).toContainEqual(
      expect.objectContaining({ code: "locale.key_missing", key: "cli.extra" }),
    );

    const empty = { ...de, "setup.actors": "  " };
    expect(validateWorkshopCliCatalog({ en, de: empty })).toContainEqual(
      expect.objectContaining({ code: "locale.empty_string", key: "setup.actors" }),
    );

    const malformed = { ...de, "setup.databaseLocation": "Datenbank: {path" };
    expect(validateWorkshopCliCatalog({ en, de: malformed })).toContainEqual(
      expect.objectContaining({ code: "locale.malformed_template", key: "setup.databaseLocation" }),
    );

    const drift = { ...de, "setup.databaseLocation": "Datenbank: {path2}" };
    expect(validateWorkshopCliCatalog({ en, de: drift })).toContainEqual(
      expect.objectContaining({ code: "locale.placeholder_mismatch", key: "setup.databaseLocation" }),
    );

    const duplicate = { ...de, "setup.actors": en["setup.actors"]! };
    expect(validateWorkshopCliCatalog({ en, de: duplicate })).toContainEqual(
      expect.objectContaining({ code: "locale.duplicate_translation", key: "setup.actors" }),
    );

    // Contextually the contract fixture oracle still validates both catalogs.
    expect(validateWorkshopLocaleCatalog()).toEqual([]);
    expect(() => workshopMessage("en", "answer.quote", {})).toThrow(/Missing value/);
    expect(() => workshopMessage("en", "setup.databaseLocation", {})).toThrow(/Missing value/);
    expect(workshopMessage("en", "answer.quote", { quote: "verbatim {quote} $& 4 hours" })).toBe(
      "verbatim {quote} $& 4 hours",
    );
  });
});

describe("workshop user guide", () => {
  test("lives under packages/cli and is a user guide with both language journeys", () => {
    const guidePath = join(import.meta.dir, "../workshop.md");
    expect(existsSync(guidePath)).toBe(true);
    const guide = readFileSync(guidePath, "utf8");
    expect(guide).toContain("English journey");
    expect(guide).toContain("Deutsch");
    expect(guide).toContain("cortex showcase");
    expect(guide).toContain("consent");
    expect(guide).toContain("Limits");
    expect(guide).not.toMatch(/\bWave\s*53\b|\ba18\b|\ba19\b|\bp53-locales\b|\brunWalkthrough\b/u);
    expect(existsSync(join(import.meta.dir, "../../../docs/walkthrough-workshop.md"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Credential-free first use, setup and isolation
// ---------------------------------------------------------------------------

describe("workshop showcase — credential-free first use and isolation", () => {
  test("setup shows the real database path, active scope, actors, projects and credential-free defaults", async () => {
    const root = tempRoot();
    const home = join(root, "empty-home");
    const showcase = await newShowcase({
      parentDir: root,
      env: { HOME: home, OPENAI_API_KEY: "" },
      locale: "en",
    });
    const setup = showcase.setup();
    expect(setup.schema).toBe("cortex/workshop-showcase@1");
    expect(setup.scenario.id).toBe(WORKSHOP_SHOWCASE_SCENARIO_ID);
    expect(setup.scenario.seedScenarioId).toBe("workshop-reservation@1");
    expect(setup.scenario.projects.map((project) => project.key)).toEqual(["trailhead", "kiln"]);
    expect(setup.scenario.projects.map((project) => project.id)).toEqual([
      "project:trailhead",
      "project:kiln",
    ]);
    expect(setup.database.dbPath).toBe(showcase.paths.dbPath);
    expect(existsSync(setup.database.dbPath)).toBe(true);
    expect(existsSync(setup.database.markerPath)).toBe(true);
    expect(setup.database.dataDir.startsWith(root)).toBe(true);
    expect(setup.isolation).toMatchObject({
      ownedDirectory: true,
      cleanup: "owned_directory_only",
      markerExists: true,
    });
    expect(setup.activeScopeId).toBe(WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId);
    expect(setup.activeProjectKey).toBe("trailhead");
    expect(setup.projects.map((project) => project.scopeId)).toEqual([
      WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      WORKSHOP_SHOWCASE_PROJECTS.kiln.scopeId,
    ]);
    const ids = [
      setup.actors.author.principalId,
      setup.actors.reviewer.principalId,
      setup.actors.reader.principalId,
    ];
    expect(new Set(ids).size).toBe(3);
    expect(setup.actors.reviewer.principalId).not.toBe(setup.actors.author.principalId);
    expect(setup.actors.reader.principalId).not.toBe(setup.actors.reviewer.principalId);
    expect(setup.providerCallsDefault).toBe(0);
    expect(setup.defaultProviderCalls).toBe(0);
    expect(setup.credentialFree).toBe(true);
    expect(setup.credentialsRequired).toEqual([]);
    expect(setup.requiresExplicitConsentForExternalProcessing).toBe(true);
    expect(setup.isolatedOwnedDirectory).toBe(true);
    expect(setup.handbook).toMatchObject({ revision: "handbook@1", version: 1, verified: true });
    expect(setup.projector).toMatchObject({ value: "24", unit: "hours", verified: true });
    expect(setup.localized.lines[0]).toBe(`Database: ${setup.database.dbPath}`);
    expect(setup.localized.lines[1]).toBe(`Active scope: ${setup.activeScopeId}`);
    expect(setup.localized.lines.join("\n")).toContain("No external provider is called by default.");
    expect(setup.localized.lines.join("\n")).toContain("isolated owned directory");
    expect(setup.localized.lines.join("\n")).toContain("No API key, token or live provider credential");
    expect(existsSync(join(home, ".cortex"))).toBe(false);
    expect(showcase.getState().liveProviderCalls).toBe(0);

    // Relabel display only: data/scope/database stay identical in German.
    const de = showcase.setup("de");
    expect(de.database.dbPath).toBe(setup.database.dbPath);
    expect(de.activeScopeId).toBe(setup.activeScopeId);
    expect(de.localized.lines[0]).toBe(`Datenbank: ${setup.database.dbPath}`);
    expect(de.actors.author.principalId).toBe(setup.actors.author.principalId);
    expect(showcase.getLocale()).toBe("en"); // setup(locale) does not switch state
  });

  test("cleanup removes only the owned directory, keeps siblings and refuses foreign directories", async () => {
    const root = tempRoot();
    const siblingFile = join(root, "keep.txt");
    const siblingDir = join(root, "keep-dir");
    writeFileSync(siblingFile, "keep me", "utf8");
    mkdirSync(siblingDir);
    writeFileSync(join(siblingDir, "nested.txt"), "nested", "utf8");

    const showcase = await newShowcase({ parentDir: root });
    const ownedDir = showcase.paths.dataDir;
    expect(existsSync(ownedDir)).toBe(true);
    const cleaned = await showcase.cleanup();
    expect(cleaned).toMatchObject({ removed: true, alreadyAbsent: false, dataDir: ownedDir });
    expect(existsSync(ownedDir)).toBe(false);
    expect(readFileSync(siblingFile, "utf8")).toBe("keep me");
    expect(readFileSync(join(siblingDir, "nested.txt"), "utf8")).toBe("nested");
    expect(await showcase.cleanup()).toMatchObject({ removed: false, alreadyAbsent: true });

    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "note.txt"), "foreign", "utf8");
    await expect(createWorkshopShowcase({ dir: foreign })).rejects.toThrow(
      /workshop\.store_not_owned/,
    );
    expect(readFileSync(join(foreign, "note.txt"), "utf8")).toBe("foreign");
    expect(existsSync(join(foreign, ".cortex-workshop-store.json"))).toBe(false);
  });

  test("CLI command runs credential-free with an empty env, isolated TMPDIR and owned cleanup", async () => {
    const root = tempRoot();
    const env = { HOME: join(root, "home"), TMPDIR: join(root, "tmp") };
    const result = await runWorkshopShowcaseCommand(
      ["--json", "--cleanup", "--locale", "de"],
      { env },
    );
    expect(result.exitCode).toBe(0);
    const data = parseLastJson(result.text.length > 0 ? JSON.stringify(result.data) : "");
    expect(data["success"]).toBe(true);
    expect(data["mode"]).toBe("workshop");
    expect(data["locale"]).toBe("de");
    expect(data["providerCallsDefault"]).toBe(0);
    expect(data["liveProviderCalls"]).toBe(0);
    const setup = data["setup"] as Record<string, any>;
    expect(setup["database"]["dataDir"].startsWith(join(root, "tmp"))).toBe(true);
    expect(setup["credentialsRequired"]).toEqual([]);
    const walkthrough = data["walkthrough"] as Record<string, any>;
    expect(walkthrough["passed"]).toBe(true);
    expect(walkthrough["order"]).toEqual([...WORKSHOP_WALKTHROUGH_ORDER]);
    const cleanup = data["cleanup"] as Record<string, any>;
    expect(cleanup["removed"]).toBe(true);
    expect(existsSync(setup["database"]["dataDir"])).toBe(false);
    expect(existsSync(join(root, "home", ".cortex"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Signed-content authority and resolver boundary
// ---------------------------------------------------------------------------

describe("workshop showcase — signed content, approvals and resolver seam", () => {
  test("baseline resolutions validate from verified signed evidence and approval audits", async () => {
    const showcase = await newShowcase();
    const trailhead = await showcase.resolve("trailhead");
    const kiln = await showcase.resolve("kiln");
    expect(validateWorkshopResolution(trailhead.resolution)).toEqual([]);
    expect(validateResolution(trailhead.resolution)).toEqual([]);
    expect(validateWorkshopResolution(kiln.resolution)).toEqual([]);
    expect(validateResolution(kiln.resolution)).toEqual([]);
    expect(trailhead.resolution).toMatchObject({
      schema: "cortex/resolution@1",
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "4", unit: "hours" },
      instruction: false,
    });
    expect(trailhead.resolution.basis).toHaveLength(3);
    expect(trailhead.resolution.basis.at(-1)?.approvalAuditHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(trailhead.resolution.coverage).toEqual({
      method: "register",
      revision: "register-project-a@1",
    });
    expect(trailhead.excerptIssues).toEqual([]);
    expect(trailhead.quotePreserved).toBe(true);
    expect(trailhead.localized.stateLabel).toBe("Supported");
    expect(trailhead.localized.reasonLabel).toBe("Authorized grant");
    expect(trailhead.localized.conclusion).toBe("4 hours");
    expect(trailhead.localized.conclusionValue).toBe("4");
    expect(trailhead.localized.conclusionUnit).toBe("hours");
    expect(trailhead.localized.quotes.every((quote) => quote.quote === quote.quoteText)).toBe(true);
    expect(trailhead.localized.approval?.auditHash).toBe(
      trailhead.resolution.basis.at(-1)?.approvalAuditHash,
    );

    expect(kiln.resolution).toMatchObject({
      state: "supported",
      reason: "applicable_default",
      conclusion: { value: "2", unit: "hours" },
    });
    expect(kiln.resolution.basis).toHaveLength(1);
    expect(kiln.resolution.basis[0]?.quote).toContain("2 hours");

    const de = await showcase.resolve("trailhead", { locale: "de" });
    expect(de.localized.stateLabel).toBe("Belegt");
    expect(de.localized.reasonLabel).toBe("Berechtigte Ausnahme");
    expect(de.localized.conclusion).toBe("4 hours"); // unit/value verbatim, not translated
    expect(de.localized.stateLabel).not.toBe(trailhead.localized.stateLabel);
    expect(de.excerpts).toEqual(trailhead.excerpts);
    expect(
      validateWorkshopReturnedExcerpts(trailhead.resolution, []).some((issue) =>
        issue.startsWith("quote_missing:"),
      ),
    ).toBe(true);
  });

  test("register metadata and belief metadata alone never produce or change a supported value", async () => {
    const showcase = await newShowcase();
    const trailheadRegister = showcase.seed.projects.projectA.register.evidenceId;
    const kilnRegister = showcase.seed.projects.projectB.register.evidenceId;
    const grantEvidence = showcase.seed.projects.projectA.grant!.evidenceId;

    // Register metadata tampering only: signed content still says complete with grant.
    rolloutEvidenceMetadata(showcase, trailheadRegister, {
      complete: false,
      revision: "forged@9",
      entries: [],
    });
    // Kiln metadata claims a grant that the signed content never listed.
    rolloutEvidenceMetadata(showcase, kilnRegister, {
      complete: true,
      entries: [
        { ref: "grant-forged", role: "grant", evidenceId: "ev:forged", beliefId: "bl:forged" },
      ],
    });
    // Grant evidence metadata claims another value; signed belief content keeps 4.
    rolloutEvidenceMetadata(showcase, grantEvidence, { value: "9", quote: "9 hours" });

    expect(showcase.engine.verifyAuditChain().ok).toBe(true);
    const trailhead = await showcase.resolve("trailhead");
    expect(trailhead.resolution.state).toBe("supported");
    expect(trailhead.resolution.reason).toBe("authorized_grant");
    expect(trailhead.resolution.conclusion).toMatchObject({ value: "4", unit: "hours" });
    expect(trailhead.resolution.coverage?.revision).toBe("register-project-a@1");

    const kiln = await showcase.resolve("kiln");
    expect(kiln.resolution.state).toBe("supported");
    expect(kiln.resolution.reason).toBe("applicable_default");
    expect(kiln.resolution.conclusion).toMatchObject({ value: "2", unit: "hours" });
    expect(kiln.resolution.basis.some((ref) => ref.quote.includes("4 hours"))).toBe(false);

    // Tampering the signed register content (without re-signing) invalidates authority.
    showcase.engine.db
      .prepare("UPDATE evidence SET content = ? WHERE id = ?")
      .run("{\"schema\":\"cortex/workshop-register@1\",\"complete\":true}", trailheadRegister);
    const invalid = await showcase.resolve("trailhead");
    expect(invalid.resolution.state).not.toBe("supported");
    expect(invalid.resolution.conclusion).toBeUndefined();
    expect(validateWorkshopResolution(invalid.resolution)).toEqual([]);
  });

  test("late approval yields the default; missing register yields partial with no personalized fallback", async () => {
    const showcase = await newShowcase();
    const late = await showcase.resolve("trailhead", {
      asOfValid: 1798027200000,
      asOfRecorded: showcase.seed.projects.projectA.request.evidenceRecordedAt,
    });
    expect(late.resolution).toMatchObject({
      state: "supported",
      reason: "applicable_default",
      conclusion: { value: "2", unit: "hours" },
    });
    expect(late.resolution.basis).toHaveLength(1);

    const unavailable = await showcase.resolveWithRegisterUnavailable("trailhead", {
      restore: true,
    });
    expect(unavailable.noPersonalizedFallback).toBe(true);
    expect(unavailable.resolution).toMatchObject({
      state: "partial",
      reason: "incomplete_coverage",
      missing: ["coverage", "value"],
    });
    expect(unavailable.resolution.conclusion).toBeUndefined();
    expect(unavailable.resolution.basis).toHaveLength(2);
    expect(unavailable.resolution.basis.some((ref) => ref.quote.includes("4 hours"))).toBe(false);
    expect(unavailable.localized.conclusion).toBeNull();
    expect(validateWorkshopResolution(unavailable.resolution)).toEqual([]);
    expect(validateResolution(unavailable.resolution)).toEqual([]);
    expect(unavailable.restored).toBe(true);
    expect((await showcase.resolve("trailhead")).resolution.conclusion?.value).toBe("4");
  });

  test("default demo judgment is bound to the exact owned fixture and ignores arbitrary added data", async () => {
    const first = await newShowcase();
    const second = await newShowcase();
    const clockNow = first.getState().clockNow;
    const baseInput = {
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      projectKey: "trailhead" as const,
      seedProjectId: "project-a" as const,
      request: { subject: "workshop", setting: "reservation" },
      asOfValid: clockNow,
      asOfRecorded: clockNow,
    };
    const direct = resolveWorkshopFromSignedContent(first.engine, {
      fixture: first.fixture,
      ...baseInput,
    });
    expect(validateWorkshopResolution(direct)).toEqual([]);
    expect(direct).toMatchObject({
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "4", unit: "hours" },
    });

    // Same stable ids in another owned fixture are still another database/marker.
    const wrongEngine = resolveWorkshopFromSignedContent(second.engine, {
      fixture: first.fixture,
      ...baseInput,
    });
    expect(wrongEngine.state).not.toBe("supported");
    expect(wrongEngine.conclusion).toBeUndefined();

    const wrongScope = resolveWorkshopFromSignedContent(first.engine, {
      fixture: first.fixture,
      ...baseInput,
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.kiln.scopeId,
    });
    expect(wrongScope.state).not.toBe("supported");
    expect(wrongScope.conclusion).toBeUndefined();

    // Arbitrary extra signed grant data in the fixture scope is not adjudicated.
    const extraEvidence = await first.engine.recordEvidence(
      {
        evidenceId: "ev:arbitrary-grant",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
        content: "Arbitrary grant says 9 hours.",
        sourceUri: "workshop://arbitrary",
        sourceClass: "grant",
        validAt: clockNow,
        recordedAt: clockNow,
        metadata: { quote: "9 hours" },
      },
      first.seed.actors.author,
    );
    const extraBelief = await first.engine.assertBelief(
      {
        beliefId: "bl:arbitrary-grant",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
        kind: "fact",
        claimKey: "workshop.reservation.grant.arbitrary",
        content: JSON.stringify({
          schema: "cortex/decision@1",
          revision: "arbitrary@1",
          role: "grant",
          subject: "workshop",
          setting: "reservation",
          ref: "grant-project-a-1",
          value: "9",
          unit: "hours",
          validAt: clockNow,
        }),
        derivedFrom: [extraEvidence.id],
        quotes: ["9 hours"],
        validAt: clockNow,
      },
      first.seed.actors.author,
    );
    first.engine.approveBelief(extraBelief.id, extraBelief.payloadHash, first.seed.actors.reviewer);
    expect(first.engine.verifyAuditChain().ok).toBe(true);
    const resolved = await first.resolve("trailhead");
    expect(resolved.resolution.conclusion).toMatchObject({ value: "4", unit: "hours" });
    expect(resolved.resolution.basis.some((ref) => ref.evidenceId === "ev:arbitrary-grant")).toBe(
      false,
    );

    // Preview builder is gated by the same fixture identity.
    expect(
      buildWorkshopMutationPreview(first.engine, first.seed, "correction", first.fixture),
    ).toMatchObject({ mutationKind: "correction", readOnly: true });
    expect(() =>
      buildWorkshopMutationPreview(second.engine, second.seed, "correction", first.fixture),
    ).toThrow(/resolution\.invalid/);
    // Contract coordinates still parse as display aliases, not new fixture data.
    expect(CONTRACT_SUBJECT).toBe("workshop:main-hall");
    expect(CONTRACT_SETTING).toBe("reservation-duration");
  });

  test("injected resolver boundary is used verbatim and invalid payloads fail with resolution.invalid", async () => {
    const showcase = await newShowcase();
    const base = (await showcase.resolve("trailhead")).resolution;
    const calls: Array<Record<string, unknown>> = [];
    const injected: WorkshopResolution = {
      ...base,
      conclusion: { value: "7", unit: "hours" },
      basis: [
        {
          scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
          evidenceId: showcase.seed.projects.projectA.grant!.evidenceId,
          contentHash: "a".repeat(64),
          quote: "injected quote",
          approvalAuditHash: "b".repeat(64),
        },
      ],
    };
    const resolved = await showcase.resolve("trailhead", {
      resolver: (input) => {
        calls.push({
          engine: input.engine === showcase.engine,
          scopeId: input.scopeId,
          projectKey: input.projectKey,
          projectId: input.projectId,
          seedProjectId: input.seedProjectId,
          request: input.request,
          asOfValid: input.asOfValid,
          asOfRecorded: input.asOfRecorded,
          locale: input.locale,
        });
        return injected;
      },
    });
    expect(resolved.resolution.conclusion).toEqual({ value: "7", unit: "hours" });
    expect(resolved.quotePreserved).toBe(false); // exact quote was not in engine excerpt
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      engine: true,
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      projectKey: "trailhead",
      projectId: "project:trailhead",
      seedProjectId: "project-a",
      request: { subject: "workshop", setting: "reservation" },
      locale: "en",
    });
    // Default resolver state is untouched by the injected double.
    expect((await showcase.resolve("trailhead")).resolution.conclusion?.value).toBe("4");

    const invalid: WorkshopResolution = {
      ...base,
      state: "partial",
      reason: "missing_support",
      conclusion: { value: "9", unit: "hours" },
      missing: ["value"],
    };
    await expect(
      showcase.resolve("trailhead", { resolver: () => invalid }),
    ).rejects.toMatchObject({ code: "resolution.invalid" });
  });
});

// ---------------------------------------------------------------------------
// Guided walkthrough, correction, preview/stale/cancel, first read, reversibility
// ---------------------------------------------------------------------------

describe("workshop showcase — guided correction and first read", () => {
  test("walkthrough follows the frozen event order and proves correction plus paused first read", async () => {
    const showcase = await newShowcase();
    const result = await showcase.runWalkthrough({ locale: "en", repairPaused: true, warmCache: true });
    expect(result.passed).toBe(true);
    expect(result.order).toEqual([...WORKSHOP_WALKTHROUGH_ORDER]);
    expect(result.events.map((event) => event.id)).toEqual([...WORKSHOP_WALKTHROUGH_ORDER]);
    expect(result.events[0]?.label).toBe("Show the real database location");
    expect(result.localized.trailheadConclusion).toBe("4 hours");
    expect(result.localized.kilnConclusion).toBe("2 hours");
    expect(result.localized.correctedConclusion).toBe("3 hours");
    expect(result.trailhead.resolution.state).toBe("supported");
    expect(result.kiln.resolution.reason).toBe("applicable_default");
    expect(result.correction.preview.readOnly).toBe(true);
    expect(result.correction.preview.instruction).toBe(false);
    expect(result.correction.submit.ok).toBe(true);
    expect(result.correction.submit.wrote).toBe(true);
    expect(result.correction.submit.statusKey).toBe("status.submitted");
    const commit = result.correction.submit.commitResult as Record<string, unknown>;
    expect(commit["auditOrder"]).toEqual([...WORKSHOP_CORRECTION_AUDIT_ORDER]);
    expect(commit["value"]).toBe("3");
    expect(commit["unit"]).toBe("hours");

    const first = result.firstRead;
    expect(first.wrote).toBe(false);
    expect(first.repairPaused).toBe(true);
    expect(first.warmCache).toBe(true);
    expect(first.writesDuringRead).toBe(0);
    expect(first.resolutionValid).toBe(true);
    expect(first.resolution).toMatchObject({
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "3", unit: "hours" },
    });
    expect(validateWorkshopResolution(first.resolution!)).toEqual([]);
    expect(validateResolution(first.resolution!)).toEqual([]);
    expect(first.visibleSnippets.map((snippet) => snippet.id)).toEqual([
      WORKSHOP_SHOWCASE_INDEPENDENT_ID,
    ]);
    expect(first.withheldSnippets).toEqual([
      { id: "derived:trailhead-summary", reason: "stale_pending_repair" },
      { id: "page:trailhead-operations#reservation", reason: "stale_pending_repair" },
      { id: "derived:other-project", reason: "scope_mismatch" },
    ]);
    expect(first.pendingRepair).toEqual([
      "derived:trailhead-summary",
      "page:trailhead-operations#reservation",
    ]);
    expect(first.preservedIndependentIds).toEqual([WORKSHOP_SHOWCASE_INDEPENDENT_ID]);
    expect(first.visibleSnippets.some((snippet) => /\b4 hours\b/u.test(snippet.text))).toBe(false);
    expect(first.projector.preserved).toBe(true);
    expect(first.projector.quote).toBe("A project may borrow the projector for up to 24 hours.");
    expect(first.projector.quoteText).toBe(first.projector.quote);
    expect(first.localized.independentSurvives).toContain("1");
    expect(first.localized.remoteErasureUnproven).toContain("remote erasure");
    expect(result.audit.ok).toBe(true);
    expect(result.audit.failures).toEqual([]);

    // Localized display-only: German labels change, values/quotes/order stay.
    const german = await newShowcase();
    const de = await german.runWalkthrough({ locale: "de" });
    expect(de.passed).toBe(true);
    expect(de.order).toEqual(result.order);
    expect(de.events[0]?.label).not.toBe(result.events[0]?.label);
    expect(de.localized.trailheadConclusion).toBe("4 hours");
    expect(de.localized.kilnConclusion).toBe("2 hours");
    expect(de.localized.correctedConclusion).toBe("3 hours");
    expect(de.trailhead.resolution.conclusion).toEqual(result.trailhead.resolution.conclusion);
    expect(de.firstRead.projector.quoteText).toBe(
      "A project may borrow the projector for up to 24 hours.",
    );
    expect(de.firstRead.withheldSnippets).toEqual(first.withheldSnippets);
  });

  test("preview is read-only; cancel, stale submit, unauthorized submit and second submit write nothing or once", async () => {
    let commits = 0;
    let lastContext: Record<string, unknown> | undefined;
    const showcase = await newShowcase({
      commitCorrection: (context) => {
        commits += 1;
        lastContext = { previewId: context.preview.previewId, correctionAt: context.correctionAt };
        return { evidenceId: "ev:custom", beliefId: "bl:custom", auditOrder: ["custom"] };
      },
    });
    const auditsBefore = showcase.getState().auditEntries;
    const preview = showcase.previewCorrection();
    expect(showcase.getState().auditEntries).toBe(auditsBefore);
    expect(validateWorkshopImpactPreview(preview)).toEqual([]);
    expect(preview.readOnly).toBe(true);
    expect(preview.instruction).toBe(false);
    expect(preview.confirmation).toEqual({
      ...WORKSHOP_MUTATION_KEYS.correction,
      requiresApproval: true,
    });
    expect(preview.preserved.some((item) => item.independentlySupported)).toBe(true);
    expect(preview.effects.remoteErasureClaimed).toBe(false);
    expect(preview.effects.localCertificateScope).toBe("local_store_only");
    expect(preview.effects.acknowledgedCopies.map((copy) => copy.replicaId)).not.toContain(
      preview.effects.unknownOfflineCopies[0]?.replicaId,
    );

    // Cancel writes zero and leaves the session cancelled.
    const cancelled = showcase.cancelCorrection();
    expect(cancelled).toMatchObject({ ok: true, wrote: false, statusKey: "status.cancelled" });
    expect(showcase.getState().auditEntries).toBe(auditsBefore);
    const afterCancel = await showcase.submitCorrection();
    expect(afterCancel).toMatchObject({
      ok: false,
      wrote: false,
      code: "impact.preview_cancelled",
      httpStatus: 409,
    });
    expect(commits).toBe(0);

    // Fresh preview; a changed current revision rejects as stale without commit.
    showcase.previewCorrection();
    const current = showcase.currentCorrectionState();
    const stale = await showcase.submitCorrection({
      current: { ...current, revision: "changed-revision" },
    });
    expect(stale).toMatchObject({
      ok: false,
      wrote: false,
      code: "impact.preview_stale",
      httpStatus: 409,
      statusKey: "status.stale",
    });
    expect(stale.localizedMessage).toBe("The preview is stale.");
    expect(commits).toBe(0);
    expect(showcase.getState().previewStatus).toBe("previewed");

    // Unauthorized actor is forbidden; approval hash drift is forbidden.
    showcase.previewCorrection();
    const forbidden = await showcase.submitCorrection({
      actorId: showcase.seed.actors.author.principalId,
    });
    expect(forbidden).toMatchObject({
      ok: false,
      wrote: false,
      code: "impact.preview_forbidden",
      httpStatus: 403,
    });
    const approvalDrift = await showcase.submitCorrection({
      current: {
        ...showcase.currentCorrectionState(),
        authorization: {
          ...showcase.currentCorrectionState().authorization,
          approvalAuditHash: "b".repeat(64),
        },
      },
    });
    expect(approvalDrift.code).toBe("impact.preview_forbidden");
    expect(commits).toBe(0);

    // Real state drift (register archived) changes the digest/revision -> stale.
    showcase.previewCorrection();
    await showcase.setRegisterAvailable(false, "trailhead");
    const realStale = await showcase.submitCorrection();
    expect(realStale).toMatchObject({ ok: false, code: "impact.preview_stale", wrote: false });
    expect(commits).toBe(0);
    await showcase.setRegisterAvailable(true, "trailhead");

    // Restored state matches the still-previewed session: governed commit runs once.
    const submitted = await showcase.submitCorrection();
    expect(submitted).toMatchObject({ ok: true, wrote: true, statusKey: "status.submitted" });
    expect(commits).toBe(1);
    expect(lastContext).toEqual({
      previewId: preview.previewId,
      correctionAt: WORKSHOP_SHOWCASE_CORRECTION_AT,
    });
    expect(submitted.commitResult).toEqual({
      evidenceId: "ev:custom",
      beliefId: "bl:custom",
      auditOrder: ["custom"],
    });
    const second = await showcase.submitCorrection();
    expect(second).toMatchObject({
      ok: false,
      wrote: false,
      code: "impact.preview_already_submitted",
      httpStatus: 409,
    });
    expect(commits).toBe(1);
    // The two archive/unarchive register writes happened, but submit itself wrote nothing.
    expect(showcase.getState().auditEntries).toBe(auditsBefore + 2);
  });

  test("first-read pure seam withholds stale warm snippets, preserves independent support and rejects invalid resolution", () => {
    const snippets: WorkshopFirstReadSnippet[] = [
      {
        id: "derived:trailhead-summary",
        category: "derivation",
        scopeId: "scope:trailhead",
        text: "Trailhead may reserve for 4 hours.",
        sourceIds: ["ev:old-grant"],
        supportedByRevision: "register@1",
        cached: true,
      },
      {
        id: WORKSHOP_SHOWCASE_INDEPENDENT_ID,
        category: "page_section",
        scopeId: "scope:trailhead",
        text: "A project may borrow the projector for up to 24 hours.",
        sourceIds: ["ev:projector"],
        supportedByRevision: "register@1",
        independentlySupported: true,
        cached: true,
      },
      {
        id: "derived:other",
        category: "derivation",
        scopeId: "scope:kiln",
        text: "2 hours",
        sourceIds: ["ev:handbook"],
        supportedByRevision: "register@1",
      },
    ];
    const valid: WorkshopResolution = {
      schema: "cortex/resolution@1",
      state: "supported",
      reason: "authorized_grant",
      asOfValid: WORKSHOP_SHOWCASE_CORRECTION_AT,
      asOfRecorded: WORKSHOP_SHOWCASE_CORRECTION_AT,
      policyRevision: "handbook@1",
      coverage: { method: "register", revision: "register@2" },
      basis: [
        {
          scopeId: "scope:trailhead",
          evidenceId: "ev:new-grant",
          contentHash: "a".repeat(64),
          quote: "corrected to 3 hours",
          approvalAuditHash: "b".repeat(64),
        },
      ],
      alternatives: [],
      missing: [],
      conclusion: { value: "3", unit: "hours" },
      instruction: false,
    };
    const result = buildWorkshopFirstRead({
      scopeId: "scope:trailhead",
      currentRevision: "register@2",
      correctedSourceIds: ["ev:old-grant"],
      resolution: valid,
      snippets,
      repairPaused: true,
      warmCache: true,
    });
    expect(result.wrote).toBe(false);
    expect(result.resolutionValid).toBe(true);
    expect(result.statusKey).toBe("review.firstRead");
    expect(result.visibleSnippets.map((snippet) => snippet.id)).toEqual([
      WORKSHOP_SHOWCASE_INDEPENDENT_ID,
    ]);
    expect(result.withheldSnippets).toEqual([
      { id: "derived:trailhead-summary", reason: "stale_pending_repair" },
      { id: "derived:other", reason: "scope_mismatch" },
    ]);
    expect(result.preservedIndependentIds).toEqual([WORKSHOP_SHOWCASE_INDEPENDENT_ID]);
    expect(result.pendingRepair).toEqual(["derived:trailhead-summary"]);

    // Wrong-scope fallback is withheld; stale revision alone also withholds.
    const wrongScope = buildWorkshopFirstRead({
      scopeId: "scope:kiln",
      currentRevision: "register@1",
      correctedSourceIds: [],
      resolution: valid,
      snippets,
      repairPaused: false,
    });
    expect(wrongScope.visibleSnippets.map((snippet) => snippet.id)).toEqual(["derived:other"]);
    expect(wrongScope.withheldSnippets.map((snippet) => snippet.id)).toEqual([
      "derived:trailhead-summary",
      WORKSHOP_SHOWCASE_INDEPENDENT_ID,
    ]);

    const invalidResolution: WorkshopResolution = {
      ...valid,
      state: "partial",
      reason: "missing_support",
      missing: ["value"],
      conclusion: { value: "9", unit: "hours" },
    };
    const invalid = buildWorkshopFirstRead({
      scopeId: "scope:trailhead",
      currentRevision: "register@2",
      correctedSourceIds: ["ev:old-grant"],
      resolution: invalidResolution,
      snippets,
      repairPaused: true,
    });
    expect(invalid.resolutionValid).toBe(false);
    expect(invalid.resolution).toBeNull();
    expect(invalid.statusKey).toBe("error.resolution_invalid");
    expect(invalid.wrote).toBe(false);
  });

  test("mutation descriptors and previews stay separate and reversible; request archive/unarchive recovers bytes", async () => {
    const showcase = await newShowcase();
    const en = showcase.mutations("en");
    const de = showcase.mutations("de");
    expect(en.map((mutation) => mutation.kind)).toEqual([...WORKSHOP_MUTATION_KINDS]);
    expect(en.map((mutation) => mutation.kind)).toEqual([...CONTRACT_MUTATION_KINDS]);
    expect(de.map((mutation) => mutation.kind)).toEqual([...WORKSHOP_MUTATION_KINDS]);
    for (const list of [en, de]) {
      expect(new Set(list.map((mutation) => mutation.label)).size).toBe(5);
      expect(new Set(list.map((mutation) => mutation.confirm)).size).toBe(5);
      expect(new Set(list.map((mutation) => mutation.description)).size).toBe(5);
      expect(new Set(list.map((mutation) => mutation.cancelLabel)).size).toBe(1);
      for (const mutation of list) {
        expect(mutation.requiresApproval).toBe(
          mutation.kind === "correction" || mutation.kind === "revocation" || mutation.kind === "forget",
        );
        expect(mutation.irreversible).toBe(mutation.kind === "forget");
        expect(mutation.remoteErasureClaimed).toBe(false);
        expect(mutation.localCertificateScope).toBe("local_store_only");
        expect(mutation.confirmation.requiresApproval).toBe(mutation.requiresApproval);
      }
    }
    expect(en.map((mutation) => mutation.label)).not.toEqual(de.map((mutation) => mutation.label));
    expect(describeWorkshopMutations("en", "curator:custom")[0]?.actorId).toBe("curator:custom");
    for (const kind of WORKSHOP_MUTATION_KINDS) {
      const localized = showcase.localizeMutationConfirmation(kind, "de");
      expect(localized.label.length).toBeGreaterThan(0);
      expect(localized.remoteErasureUnproven).toContain("lokales Zertifikat");
      const preview = showcase.previewMutation(kind);
      expect(validateWorkshopImpactPreview(preview)).toEqual([]);
      expect(preview.mutationKind).toBe(kind);
      expect(preview.readOnly).toBe(true);
      expect(preview.instruction).toBe(false);
      expect(preview.effects.remoteErasureClaimed).toBe(false);
      expect(preview.effects.localCertificateScope).toBe("local_store_only");
      expect(preview.preserved.every((item) => item.independentlySupported === true)).toBe(true);
      if (kind === "forget") {
        expect(preview.effects.localVerified.deletedLocal).toBe(true);
        expect(preview.effects.localVerified.certificate).toBe("cortex/deletion-certificate@1");
      }
    }
    // Preview submit guard is a pure seam for stale and malformed previews.
    const preview = showcase.previewMutation("correction");
    expect(checkWorkshopImpactSubmit(preview, showcase.currentCorrectionState(), {
      previewId: preview.previewId,
      scopeId: preview.scopeId,
      actorId: preview.actorId,
      mutationKind: preview.mutationKind,
      expectedRevision: preview.revision,
      expectedDigest: preview.digest,
    })).toEqual({ ok: true, previewId: preview.previewId });
    expect(() => createWorkshopImpactPreviewSession({ ...preview, readOnly: false } as unknown as WorkshopImpactPreview)).toThrow(
      /impact\.invalid_request/,
    );
    const malformed = checkWorkshopImpactSubmit(
      { ...preview, confirmation: { ...preview.confirmation, labelKey: "review.confirm" } },
      showcase.currentCorrectionState(),
      {
        previewId: preview.previewId,
        scopeId: preview.scopeId,
        actorId: preview.actorId,
        mutationKind: preview.mutationKind,
        expectedRevision: preview.revision,
        expectedDigest: preview.digest,
      },
    );
    expect(malformed).toMatchObject({ ok: false, code: "impact.invalid_request", httpStatus: 400 });

    const before = showcase.engine.getEvidence(showcase.seed.projects.projectA.request.evidenceId);
    expect(before).toBeDefined();
    const archived = await showcase.archiveRequest(true, "trailhead");
    expect(archived).toMatchObject({
      archived: true,
      status: "archived",
      activeListed: false,
      contentHashPreserved: true,
    });
    const restored = await showcase.archiveRequest(false, "trailhead");
    expect(restored).toMatchObject({
      archived: false,
      status: "active",
      activeListed: true,
      contentPreserved: true,
      signedVerified: true,
    });
    expect(restored.contentRecoverable).toBe(true);
    expect(showcase.engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Optional model: explicit transfer, consent, measurement and withdrawal
// ---------------------------------------------------------------------------

describe("workshop showcase — explicit data transfer and consent", () => {
  test("default is local-only; external transfer requires explicit consent and measures data, storage, cost and undo", async () => {
    const showcase = await newShowcase();
    const auditsBefore = showcase.getState().auditEntries;
    const pending = showcase.getConsentView();
    expect(pending.status).toBe("pending");
    expect(pending.required).toBe(true);
    expect(pending.languageIsConsent).toBe(false);
    expect(pending.providerCallsDefault).toBe(0);
    expect(pending.statusText).toBe("Consent not yet given");
    expect(pending.options.map((option) => option.id)).toEqual([
      "local-deterministic",
      "external-scripted",
    ]);
    expect(pending.options[0]).toMatchObject({
      requiresConsent: false,
      providerCalls: 0,
      liveProviderCalls: 0,
      credentialsRequired: [],
    });
    expect(pending.options[1]).toMatchObject({
      requiresConsent: true,
      providerCalls: 0,
      liveProviderCalls: 0,
      credentialsRequired: [],
    });
    expect(pending.files).toHaveLength(3);
    expect(pending.files.map((file) => file.role)).toEqual(["default", "request", "grant"]);
    expect(pending.files[0]?.quote).toContain("2 hours");
    expect(pending.files[2]?.quote).toContain("4 hours");
    expect(pending.dataSentLine).toContain("3 file(s)");
    expect(pending.storageLine).toContain(showcase.paths.dbPath);
    expect(pending.costLine).toContain("0 scripted call(s)");
    expect(pending.undoLine).toContain("owned workshop directory");
    expect(pending.beforeSendText).toContain("Nothing is sent");

    // Switching display language is not consent and does not grant anything.
    showcase.setLocale("de");
    expect(showcase.getState().consentStatus).toBe("pending");
    expect(showcase.getConsentView().statusText).toBe("Zustimmung noch nicht erteilt");
    expect(showcase.getConsentView().status).toBe("pending");

    await expect(
      showcase.runOptionalModel({ model: "external:scripted-model-v1" }),
    ).rejects.toMatchObject({ code: "impact.consent_required", httpStatus: 400 });
    expect(showcase.getState().externalProviderCalls).toBe(0);

    expect(showcase.declineConsent()).toMatchObject({ status: "declined" });
    expect(showcase.getConsentView().statusText).toBe("Nur lokal");
    await expect(showcase.runOptionalModel({ model: "external:scripted-model-v1" })).rejects.toMatchObject({
      code: "impact.consent_required",
    });

    // Local deterministic option never needs external consent and sends nothing.
    const local = await showcase.runOptionalModel({ model: "local-deterministic", locale: "en" });
    expect(local).toMatchObject({
      mode: "local",
      model: "workshop-local@1",
      providerCalls: 0,
      liveProviderCalls: 0,
      bytesSent: 0,
      files: [],
    });
    expect(local.localized.dataSent).toContain("nothing sent");

    const granted = showcase.grantConsent();
    expect(granted.status).toBe("granted");
    expect(granted.statusText).toBe("Externe Verarbeitung erlaubt");
    expect(granted.grantedAt).toBeNumber();
    expect(granted.costLine).toContain("0 geskripteter Aufruf(e)");

    const sentPayloads: Array<Record<string, any>> = [];
    const run = await showcase.runOptionalModel({
      model: "external:scripted-model-v1",
      locale: "en",
      provider: (payload) => {
        sentPayloads.push(payload as unknown as Record<string, any>);
        return { model: payload.model, suggestion: "4 hours from the scripted double" };
      },
    });
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toMatchObject({
      schema: "cortex/workshop-transfer@1",
      scenarioId: WORKSHOP_SHOWCASE_SCENARIO_ID,
      model: "external:scripted-model-v1",
      locale: "en",
      request: { subject: "workshop", setting: "reservation" },
      consent: { status: "granted" },
    });
    expect(sentPayloads[0]?.files).toHaveLength(3);
    expect(sentPayloads[0]?.files[0]?.quote).toContain("2 hours");
    expect(sentPayloads[0]?.files[2]?.quote).toContain("4 hours");
    expect(run).toMatchObject({
      ok: true,
      mode: "external",
      consentStatus: "granted",
      providerCalls: 1,
      totalProviderCalls: 1,
      liveProviderCalls: 0,
      files: expect.any(Array),
    });
    expect(run.bytesSent).toBeGreaterThan(0);
    expect(run.output).toEqual({
      model: "external:scripted-model-v1",
      suggestion: "4 hours from the scripted double",
    });
    expect(run.localized.dataSent).toContain("3 file(s)");
    expect(run.localized.storage).toContain(showcase.paths.dbPath);
    expect(run.localized.cost).toContain("1 scripted call");
    expect(run.localized.undo).toContain("owned workshop directory");
    expect(run.storageLine).toContain(showcase.paths.dbPath);
    expect(run.undoLine).toContain("owned workshop directory");
    expect(run.payload?.files).toEqual(run.files);
    expect(showcase.getConsentView().costLine).toContain("1 geskripteter Aufruf(e)");

    // Withdrawal stops further external calls; local runs still work.
    const withdrawn = showcase.withdrawConsent();
    expect(withdrawn.status).toBe("withdrawn");
    expect(withdrawn.statusText).toBe("Zustimmung widerrufen");
    await expect(
      showcase.runOptionalModel({ model: "external:scripted-model-v1" }),
    ).rejects.toMatchObject({ code: "impact.consent_required" });
    expect(sentPayloads).toHaveLength(1);
    const localAfterWithdraw = await showcase.runOptionalModel({ model: "local-deterministic" });
    expect(localAfterWithdraw.providerCalls).toBe(0);
    expect(showcase.getModelRuns()).toHaveLength(3);
    expect(showcase.getState().auditEntries).toBe(auditsBefore);
    expect(showcase.engine.verifyAuditChain().ok).toBe(true);
    expect(describeWorkshopShowcaseError("impact.preview_stale", "de").message).toContain("veraltet");
  });

  test("CLI refusal and success paths keep consent explicit and clean up the owned directory", async () => {
    const root = tempRoot();
    const declined = await runWorkshopShowcaseCommand(
      ["--dir", join(root, "declined"), "--consent", "decline", "--model", "external:scripted-model-v1", "--json"],
      { env: {} },
    );
    expect(declined.exitCode).toBe(1);
    const declinedData = declined.data as Record<string, any>;
    expect(declinedData["success"]).toBe(false);
    expect(declinedData["error"]["code"]).toBe("impact.consent_required");
    expect(declinedData["error"]["httpStatus"]).toBe(400);
    expect(existsSync(join(root, "declined"))).toBe(true); // kept without --cleanup

    const succeeded = await runWorkshopShowcaseCommand(
      [
        "--dir",
        join(root, "owned"),
        "--locale",
        "de",
        "--consent",
        "grant",
        "--model",
        "external:scripted-model-v1",
        "--register-unavailable",
        "--cleanup",
        "--json",
      ],
      { env: {} },
    );
    expect(succeeded.exitCode).toBe(0);
    const succeededData = succeeded.data as Record<string, any>;
    expect(succeededData["success"]).toBe(true);
    expect(succeededData["locale"]).toBe("de");
    expect(succeededData["walkthrough"]["passed"]).toBe(true);
    expect(succeededData["consent"]["status"]).toBe("granted");
    expect(succeededData["modelRun"]["liveProviderCalls"]).toBe(0);
    expect(succeededData["modelRun"]["providerCalls"]).toBe(1);
    expect(succeededData["modelRun"]["files"]).toHaveLength(3);
    expect(succeededData["registerUnavailable"]["noPersonalizedFallback"]).toBe(true);
    expect(succeededData["registerUnavailable"]["restored"]).toBe(true);
    expect(succeededData["cleanup"]).toMatchObject({ removed: true, alreadyAbsent: false });
    expect(existsSync(join(root, "owned"))).toBe(false);

    const textRun = await runWorkshopShowcaseCommand(
      ["--dir", join(root, "text-run"), "--locale", "en", "--cleanup"],
      { env: {} },
    );
    expect(textRun.exitCode).toBe(0);
    expect(textRun.text).toContain("Show the real database location");
    expect(textRun.text).toContain("First read with repair paused");
    expect(textRun.text).toContain("Database:");
    expect(textRun.text).toContain("4 hours");
    expect(textRun.text).toContain("3 hours");
    expect(existsSync(join(root, "text-run"))).toBe(false);

    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "note.txt"), "foreign", "utf8");
    const refused = await runWorkshopShowcaseCommand(["--dir", foreign, "--json"], { env: {} });
    expect(refused.exitCode).toBe(1);
    expect((refused.data as Record<string, any>)["error"]["code"]).toBe("workshop.store_not_owned");
    expect(readFileSync(join(foreign, "note.txt"), "utf8")).toBe("foreign");
    expect(existsSync(join(foreign, ".cortex-workshop-store.json"))).toBe(false);

    const help = await runWorkshopShowcaseCommand(["--help"], { env: {} });
    expect(help.exitCode).toBe(0);
    expect(help.text).toContain("cortex showcase --workshop");
    expect((help.data as Record<string, any>)["success"]).toBe(true);
  });
});
