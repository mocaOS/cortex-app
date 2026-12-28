/** Spec 27 §92 — strict question-definition validation and atomic gateway persistence. */
import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { enqueueWorkIntent } from "./p90-work-intent.ts";
import { noteQuestionDeadlineBaseline } from "./question-deadlines.ts";
import { questionMembers } from "./question-members.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";

export interface QuestionDefinition {
  scopeId: string; slug: string; title: string; question: string;
  sections: { sectionKey: string; heading: string; claimKeys: string[] }[];
}
export interface QuestionView {
  scopeId: string; slug: string; revision: string;
  sections: { sectionKey: string; status: "active" | "withheld_pending_repair" | "contested" | "unknown"; text: string | null; supportIds: string[] }[];
}
export interface QuestionPreview { revision: string; changed: string[]; }

export const QUESTION_MAX_SECTIONS = 16;
export const QUESTION_MAX_CLAIM_KEYS = 16;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
const SECTION_KEY_PATTERN = SLUG_PATTERN;
const PAGE_CLAIM_PREFIX = "page:";
const DEFINITION_KEYS = ["scopeId", "slug", "title", "question", "sections"];
const SECTION_KEYS = ["sectionKey", "heading", "claimKeys"];

function invalid(field: string, reason: string): CortexError {
  return new CortexError("question.invalid_definition", `${field}: ${reason}`, { field, reason });
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) throw invalid(`${prefix}.${key}`, "undeclared field");
}
function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw invalid(field, "must be a non-empty string");
  return value;
}
function opaqueText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) throw invalid(field, "must be a non-empty opaque string");
  return value;
}
function validateClaimKeys(input: unknown, prefix: string): string[] {
  if (!Array.isArray(input)) throw invalid(`${prefix}.claimKeys`, "must be an array");
  if (input.length < 1 || input.length > QUESTION_MAX_CLAIM_KEYS) throw invalid(`${prefix}.claimKeys`, `must contain 1-${QUESTION_MAX_CLAIM_KEYS} claim keys`);
  const seen = new Set<string>(), claimKeys: string[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const field = `${prefix}.claimKeys[${index}]`;
    const key = opaqueText(input[index], field);
    if (key.startsWith(PAGE_CLAIM_PREFIX)) throw invalid(field, "must not reference a knowledge page");
    if (seen.has(key)) throw invalid(field, "duplicate claimKey");
    seen.add(key); claimKeys.push(key);
  }
  return claimKeys;
}
function validateSection(input: unknown, index: number): QuestionDefinition["sections"][number] {
  const prefix = `sections[${index}]`;
  if (!isRecord(input)) throw invalid(prefix, "must be an object");
  rejectUnknownKeys(input, SECTION_KEYS, prefix);
  const sectionKey = input.sectionKey;
  if (typeof sectionKey !== "string" || !SECTION_KEY_PATTERN.test(sectionKey)) throw invalid(`${prefix}.sectionKey`, "must be a lowercase section key");
  return { sectionKey, heading: requiredText(input.heading, `${prefix}.heading`), claimKeys: validateClaimKeys(input.claimKeys, prefix) };
}

export function validateQuestionDefinition(input: unknown): QuestionDefinition {
  if (!isRecord(input)) throw invalid("definition", "must be an object");
  rejectUnknownKeys(input, DEFINITION_KEYS, "definition");
  const scopeId = opaqueText(input.scopeId, "definition.scopeId");
  const slug = input.slug;
  if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) throw invalid("definition.slug", "must be a lowercase slug");
  const title = requiredText(input.title, "definition.title");
  const question = requiredText(input.question, "definition.question");
  const rawSections = input.sections;
  if (!Array.isArray(rawSections)) throw invalid("definition.sections", "must be an array");
  if (rawSections.length < 1 || rawSections.length > QUESTION_MAX_SECTIONS) throw invalid("definition.sections", `must contain 1-${QUESTION_MAX_SECTIONS} sections`);
  const seen = new Set<string>(), sections: QuestionDefinition["sections"] = [];
  for (let index = 0; index < rawSections.length; index += 1) {
    const section = validateSection(rawSections[index], index);
    if (seen.has(section.sectionKey)) throw invalid(`sections[${index}].sectionKey`, "duplicate sectionKey");
    seen.add(section.sectionKey); sections.push(section);
  }
  return { scopeId, slug, title, question, sections };
}

function hasManualPage(engine: CortexEngine, scopeId: string, slug: string): boolean {
  const claimKey = `${PAGE_CLAIM_PREFIX}${slug}`;
  for (const belief of engine.listBeliefs(scopeId, true)) {
    if (belief.standing === "retracted" || belief.standing === "superseded") continue;
    const metadata = belief.metadata;
    const metadataSlug = metadata?.["pageSlug"];
    const pageMarked = metadata?.["pageMeta"] === true || metadata?.["pageSection"] === true;
    if (metadataSlug === slug && (pageMarked || metadata?.["heading"] !== undefined)) return true;
    if (!metadataSlug && pageMarked && (belief.claimKey === claimKey || belief.claimKey.startsWith(`${claimKey}#`))) return true;
  }
  return false;
}

export function defineQuestion(
  engine: CortexEngine,
  input: QuestionDefinition,
  signer: PrincipalKeypair,
): { revision: string } {
  const def = validateQuestionDefinition(input);
  if (!signer || typeof signer.principalId !== "string" || signer.principalId.length === 0) throw new CortexError("question.signer_required", "a registered human signer is required");
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) throw new CortexError("principal.not_registered", `principal ${signer.principalId} must be registered`);
  if (stored.publicKeyPem !== signer.publicKeyPem) throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  if (signer.kind !== "human" || stored.kind !== "human") throw new CortexError("question.human_signer_required", "question definitions require a registered human signer");
  if (!engine.getScope(def.scopeId)) throw new CortexError("scope.not_found", `scope ${def.scopeId} does not exist`, { scopeId: def.scopeId });
  const canonical = canonicalize(def);
  const revision = `question_${sha256Hex(canonical).slice(0, 24)}`;
  const gateway = engine.writeGateway;
  return gateway.transaction(() => {
    const existing = gateway.get<{ definition_json: string; revision: string }>(
      "SELECT definition_json, revision FROM learning_questions WHERE scope_id = ? AND slug = ?", [def.scopeId, def.slug]);
    if (existing) {
      let same = existing.revision === revision;
      if (!same) {
        try { same = canonicalize(JSON.parse(existing.definition_json)) === canonical; } catch { same = false; }
      }
      if (same) return { revision: existing.revision };
      throw new CortexError("question.definition_conflict", `question '${def.slug}' already exists with a different definition`,
        { scopeId: def.scopeId, slug: def.slug, revision: existing.revision });
    }
    if (hasManualPage(engine, def.scopeId, def.slug)) {
      throw new CortexError("question.slug_conflict", `slug '${def.slug}' is already a knowledge page in this scope`, { scopeId: def.scopeId, slug: def.slug });
    }
    gateway.run(`INSERT INTO learning_questions (scope_id, slug, definition_json, revision, created_by) VALUES (?, ?, ?, ?, ?)`,
      [def.scopeId, def.slug, canonical, revision, signer.principalId]);
    let selectorCount = 0;
    for (const section of def.sections) {
      for (const claimKey of section.claimKeys) {
        gateway.run(`INSERT INTO learning_selectors (scope_id, claim_key, slug, section_key) VALUES (?, ?, ?, ?)`,
          [def.scopeId, claimKey, def.slug, section.sectionKey]);
        selectorCount += 1;
      }
    }
    const defineAudit = gateway.appendAudit(signer, {
      scopeId: def.scopeId, entryType: "question.define", targetId: def.slug,
      payloadHash: sha256Hex(canonicalize({ scopeId: def.scopeId, slug: def.slug, revision })),
      metadata: { revision, sectionCount: def.sections.length, selectorCount },
    });
    // A question defined after support already exists has no earlier selector
    // invalidation to enqueue its initial projection. Enqueue one coalesced
    // refresh bound to this definition's audit sequence, inside the same
    // transaction, only when a section has live eligible membership.
    const now = engine.now();
    noteQuestionDeadlineBaseline(engine, def.scopeId, def.slug, now);
    const hasEligibleSupport = def.sections.some(
      (section) => questionMembers(engine, def.scopeId, section.claimKeys, now).status !== "unknown",
    );
    if (hasEligibleSupport) {
      enqueueWorkIntent(
        engine,
        def.scopeId,
        "learning.refresh_question",
        def.slug,
        defineAudit.seq,
        signer,
      );
    }
    return { revision };
  });
}
