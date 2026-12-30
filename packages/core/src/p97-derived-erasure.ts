/**
 * Spec 27 §97 — verified closure of derived-payload erasure after
 * forget() + rebuildFromEvidence(). Read-only: every check is a SELECT, so an
 * inspection never repairs, enqueues or mutates the store.
 */
import type { CortexEngine } from "./engine.ts";
import {
  isBeliefRecordLive,
  isEvidenceStatusVisible,
} from "./internal/visibility-seam.ts";

export interface DerivedErasureLeak {
  surface: string;
  detail: string;
}

export interface DerivedErasureClosureResult {
  ok: boolean;
  leaks: DerivedErasureLeak[];
  survivingSiblingCount: number;
}

type Row = Record<string, unknown>;

function tablePresent(engine: CortexEngine, name: string): boolean {
  try {
    return (
      engine.writeGateway.get<{ name?: string }>(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?",
        [name],
      ) !== undefined
    );
  } catch {
    return false;
  }
}

function readScopeRows(engine: CortexEngine, table: string, scopeId: string): Row[] {
  if (!tablePresent(engine, table)) return [];
  try {
    return engine.writeGateway.all<Row>(`SELECT * FROM ${table} WHERE scope_id = ?`, [scopeId]);
  } catch {
    return [];
  }
}

function textHasNeedle(text: string, needle: string): boolean {
  if (needle.length === 0) return false;
  return text.includes(needle) || text.toLowerCase().includes(needle.toLowerCase());
}

function rowContains(row: Row, needle: string): boolean {
  if (needle.length === 0) return false;
  for (const value of Object.values(row)) {
    if (typeof value === "string" && textHasNeedle(value, needle)) return true;
  }
  return false;
}

function countMatches(rows: readonly Row[], needle: string): number {
  let count = 0;
  for (const row of rows) if (rowContains(row, needle)) count += 1;
  return count;
}

function decodedEvidenceText(engine: CortexEngine, row: Row): string {
  if (typeof row["content"] === "string") return row["content"];
  const id = typeof row["id"] === "string" ? row["id"] : "";
  if (id.length === 0) return "";
  try {
    return engine.getEvidence(id)?.content ?? "";
  } catch {
    return "";
  }
}

/** Audit evidence, beliefs, FTS, living pages, questions, learning events and rebuild output. */
export function verifyDerivedErasureClosure(
  engine: CortexEngine,
  scopeId: string,
  forgottenEvidenceId: string,
  forbiddenPlaintext: string,
): DerivedErasureClosureResult {
  const needle = forbiddenPlaintext;
  const leaks: DerivedErasureLeak[] = [];
  const evidenceRows = readScopeRows(engine, "evidence", scopeId);

  let evidenceLeaks = 0;
  let survivingSiblingCount = 0;
  let forgottenActive = false;
  let rebuildLeaks = 0;
  for (const row of evidenceRows) {
    const id = typeof row["id"] === "string" ? row["id"] : "";
    const decoded = decodedEvidenceText(engine, row);
    const texts: string[] = [];
    for (const value of Object.values(row)) {
      if (typeof value === "string") texts.push(value);
    }
    if (decoded.length > 0) texts.push(decoded);
    const hasForbidden = needle.length > 0 && texts.some((t) => textHasNeedle(t, needle));
    if (hasForbidden) evidenceLeaks += 1;
    const active = isEvidenceStatusVisible(row["status"]);
    if (id === forgottenEvidenceId && active) forgottenActive = true;
    if (id !== forgottenEvidenceId && active) survivingSiblingCount += 1;
    if (active && hasForbidden) rebuildLeaks += 1;
  }
  if (evidenceLeaks > 0) {
    leaks.push({ surface: "evidence", detail: `${evidenceLeaks} evidence row(s) retain forbidden plaintext` });
  }

  const beliefRows = readScopeRows(engine, "beliefs", scopeId).filter((row) => {
    return isBeliefRecordLive(row["standing"], row["expired_at"] as number | null | undefined);
  });
  const beliefLeaks = countMatches(beliefRows, needle);
  if (beliefLeaks > 0) {
    leaks.push({ surface: "beliefs", detail: `${beliefLeaks} live belief row(s) retain forbidden plaintext` });
  }

  const evidenceFts = readScopeRows(engine, "evidence_fts", scopeId);
  const ftsLeaks =
    countMatches(evidenceFts, needle) +
    countMatches(readScopeRows(engine, "belief_fts", scopeId), needle);
  if (ftsLeaks > 0) leaks.push({ surface: "fts", detail: `${ftsLeaks} FTS row(s) retain forbidden plaintext` });

  const livingLeaks = countMatches(readScopeRows(engine, "p65_living_pages", scopeId), needle);
  if (livingLeaks > 0) {
    leaks.push({ surface: "living_pages", detail: `${livingLeaks} living page row(s) retain forbidden plaintext` });
  }

  const questionLeaks =
    countMatches(readScopeRows(engine, "learning_questions", scopeId), needle) +
    countMatches(readScopeRows(engine, "learning_sections", scopeId), needle);
  if (questionLeaks > 0) {
    leaks.push({ surface: "question_sections", detail: `${questionLeaks} question/section row(s) retain forbidden plaintext` });
  }

  const learningLeaks =
    countMatches(readScopeRows(engine, "learning_events", scopeId), needle) +
    countMatches(readScopeRows(engine, "session_capture_turns", scopeId), needle);
  if (learningLeaks > 0) {
    leaks.push({ surface: "learning_events", detail: `${learningLeaks} learning event/capture row(s) retain forbidden plaintext` });
  }

  if (forgottenActive) rebuildLeaks += 1;
  if (forgottenEvidenceId.length > 0 && evidenceFts.some((row) => row["id"] === forgottenEvidenceId)) {
    rebuildLeaks += 1;
  }
  if (rebuildLeaks > 0) {
    leaks.push({ surface: "rebuild", detail: `${rebuildLeaks} rebuild-visible artifact(s) retain the forgotten row` });
  }

  return { ok: leaks.length === 0, leaks, survivingSiblingCount };
}

export interface DerivedErasureScrubInput {
  scopeId: string;
  erasedIds?: readonly string[];
  forbiddenTexts?: readonly string[];
}

function hasForbiddenText(value: unknown, forbiddenTexts: readonly string[]): boolean {
  if (typeof value === "string") {
    return forbiddenTexts.some((text) => text.length > 0 && textHasNeedle(value, text));
  }
  if (Array.isArray(value)) return value.some((entry) => hasForbiddenText(entry, forbiddenTexts));
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasForbiddenText(entry, forbiddenTexts),
    );
  }
  return false;
}

const REFERENCE_KEYS = new Set(["evidenceId", "beliefId", "id", "supportIds", "sourceIds"]);

function collectErasedReferences(
  value: unknown,
  erasedIds: ReadonlySet<string>,
  out: Set<string>,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectErasedReferences(entry, erasedIds, out);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (REFERENCE_KEYS.has(key)) {
      if (typeof entry === "string" && erasedIds.has(entry)) out.add(entry);
      if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === "string" && erasedIds.has(item)) out.add(item);
        }
      }
    }
    collectErasedReferences(entry, erasedIds, out);
  }
}

function scrubForbiddenValue(
  value: unknown,
  forbiddenTexts: readonly string[],
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (forbiddenTexts.some((text) => text.length > 0 && textHasNeedle(value, text))) {
      return { value: "withheld_pending_repair", changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((entry) => {
      const cleaned = scrubForbiddenValue(entry, forbiddenTexts);
      if (cleaned.changed) changed = true;
      return cleaned.value;
    });
    return { value: changed ? out : value, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = scrubForbiddenValue(entry, forbiddenTexts);
      if (cleaned.changed) changed = true;
      out[key] = cleaned.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

function scrubNestedValue(
  value: unknown,
  erasedIds: ReadonlySet<string>,
  forbiddenTexts: readonly string[],
): { value: unknown; changed: boolean } {
  if (typeof value === "string") return scrubForbiddenValue(value, forbiddenTexts);
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const entry of value) {
      if (entry !== null && typeof entry === "object") {
        const refs = new Set<string>();
        collectErasedReferences(entry, erasedIds, refs);
        if (refs.size > 0) {
          changed = true;
          continue;
        }
      }
      const cleaned = scrubNestedValue(entry, erasedIds, forbiddenTexts);
      if (cleaned.changed) changed = true;
      out.push(cleaned.value);
    }
    return { value: changed ? out : value, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (REFERENCE_KEYS.has(key)) {
        if (typeof entry === "string" && erasedIds.has(entry)) {
          changed = true;
          continue;
        }
        if (Array.isArray(entry)) {
          const filtered = entry.filter(
            (item) => !(typeof item === "string" && erasedIds.has(item)),
          );
          if (filtered.length !== entry.length) changed = true;
          const cleaned = scrubNestedValue(filtered, erasedIds, forbiddenTexts);
          if (cleaned.changed) changed = true;
          out[key] = cleaned.value;
          continue;
        }
      }
      const cleaned = scrubNestedValue(entry, erasedIds, forbiddenTexts);
      if (cleaned.changed) changed = true;
      out[key] = cleaned.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

function scrubLivingBlock(
  block: unknown,
  erasedIds: ReadonlySet<string>,
  forbiddenTexts: readonly string[],
): { value: unknown; changed: boolean } {
  if (block === null || typeof block !== "object" || Array.isArray(block)) {
    return scrubForbiddenValue(block, forbiddenTexts);
  }
  const referenced = new Set<string>();
  collectErasedReferences(block, erasedIds, referenced);
  const forbidden = hasForbiddenText(block, forbiddenTexts);
  if (referenced.size === 0 && !forbidden) return { value: block, changed: false };
  const source = block as Record<string, unknown>;
  const invalidatedSupportIds: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key === "supportIds" && Array.isArray(entry)) {
      // Keep opaque support IDs intact so paused-repair living-block projection
      // still surfaces the block as withheld_pending_repair with its
      // invalidatedSupportIds; only human-readable text/quotes are scrubbed.
      for (const item of entry) {
        if (typeof item === "string" && erasedIds.has(item)) {
          invalidatedSupportIds.push(item);
        }
      }
      out[key] = entry.filter((item): item is string => typeof item === "string");
    } else if (key === "sourceIds" && Array.isArray(entry)) {
      out[key] = entry.filter((item) => !(typeof item === "string" && erasedIds.has(item)));
    } else if (key === "citations" && Array.isArray(entry)) {
      out[key] = entry
        .filter((citation) => {
          if (typeof citation === "string") {
            return !erasedIds.has(citation) && !hasForbiddenText(citation, forbiddenTexts);
          }
          if (citation === null || typeof citation !== "object") return true;
          const refs = new Set<string>();
          collectErasedReferences(citation, erasedIds, refs);
          return refs.size === 0 && !hasForbiddenText(citation, forbiddenTexts);
        })
        .map((citation) => scrubNestedValue(citation, erasedIds, forbiddenTexts).value);
    } else if (
      (key === "evidenceId" || key === "beliefId" || key === "id") &&
      typeof entry === "string" &&
      erasedIds.has(entry)
    ) {
      // Drop direct erased-id references from the persisted block.
    } else if (
      (key === "evidenceId" || key === "beliefId" || key === "id") &&
      Array.isArray(entry)
    ) {
      out[key] = scrubNestedValue(
        entry.filter((item) => !(typeof item === "string" && erasedIds.has(item))),
        erasedIds,
        forbiddenTexts,
      ).value;
    } else {
      out[key] = scrubNestedValue(entry, erasedIds, forbiddenTexts).value;
    }
  }
  if (invalidatedSupportIds.length > 0) {
    out["invalidatedSupportIds"] = [...new Set(invalidatedSupportIds)].sort();
  }
  if (forbidden || referenced.size > 0) {
    out["markdown"] = "withheld_pending_repair";
  }
  return { value: out, changed: true };
}

/**
 * Persisted-derived-payload scrubber for the erase transaction. Scrubs stale
 * living-page blocks/citations that reference erased ids or carry erased
 * plaintext (keeping block ids and invalidated support refs so paused-repair
 * withholding still names the invalidated block). Writes only to rows that
 * actually change; runs inside the caller's transaction.
 */
export function scrubDerivedErasurePayloads(
  engine: CortexEngine,
  input: DerivedErasureScrubInput,
): number {
  const erasedIds = new Set(
    (input.erasedIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const forbiddenTexts = (input.forbiddenTexts ?? []).filter(
    (text): text is string => typeof text === "string" && text.length > 0,
  );
  if (erasedIds.size === 0 && forbiddenTexts.length === 0) return 0;
  if (!tablePresent(engine, "p65_living_pages")) return 0;
  let changedRows = 0;
  let rows: Array<{ slug: string; page_json: string }> = [];
  try {
    rows = engine.writeGateway.all<{ slug: string; page_json: string }>(
      "SELECT slug, page_json FROM p65_living_pages WHERE scope_id = ?",
      [input.scopeId],
    );
  } catch {
    return 0;
  }
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(row.page_json) as unknown;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      parsed = raw as Record<string, unknown>;
    } catch {
      continue;
    }
    const blocks = Array.isArray(parsed["blocks"]) ? (parsed["blocks"] as unknown[]) : [];
    let changed = false;
    const nextBlocks = blocks.map((block) => {
      const cleaned = scrubLivingBlock(block, erasedIds, forbiddenTexts);
      if (cleaned.changed) changed = true;
      return cleaned.value;
    });
    const remainder: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "blocks") remainder[key] = value;
    }
    let next: Record<string, unknown> = { ...parsed, blocks: nextBlocks };
    const topReferences = new Set<string>();
    collectErasedReferences(remainder, erasedIds, topReferences);
    if (topReferences.size > 0) {
      const cleaned = scrubNestedValue(remainder, erasedIds, forbiddenTexts);
      next = { ...(cleaned.value as Record<string, unknown>), blocks: nextBlocks };
      changed = true;
    }
    if (hasForbiddenText(next, forbiddenTexts)) {
      const scrubbed = scrubForbiddenValue(next, forbiddenTexts);
      next = scrubbed.value as Record<string, unknown>;
      changed = true;
    }
    if (!changed) continue;
    if (typeof next["markdown"] === "string") {
      next["markdown"] = nextBlocks
        .map((block) =>
          block !== null &&
          typeof block === "object" &&
          typeof (block as Record<string, unknown>)["markdown"] === "string"
            ? ((block as Record<string, unknown>)["markdown"] as string)
            : "",
        )
        .filter((text) => text.length > 0)
        .join("\n\n");
    }
    const nextJson = JSON.stringify(next);
    if (nextJson === row.page_json) continue;
    engine.writeGateway.run(
      "UPDATE p65_living_pages SET page_json = ? WHERE scope_id = ? AND slug = ?",
      [nextJson, input.scopeId, row.slug],
    );
    changedRows += 1;
  }
  return changedRows;
}
