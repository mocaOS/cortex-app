/**
 * Cortex Chat opt-in `cortex/resolution@1` presentation and fallback safety.
 *
 * A resolution request must render from the returning `Resolution` object —
 * never from the general extractive fallback, which could present the general
 * handbook policy as a personalized conclusion. Each state has its own
 * presentation: supported conclusion + dates + approval attribution; partial
 * visible context + missing fields only; contested both positions + review;
 * unknown withheld with no answer-bearing sources.
 */

import {
  RESOLUTION_SCHEMA,
  sha256Hex,
  validateResolution,
  type CortexEngine,
  type RecallItem,
  type Resolution,
  type ResolutionRequest,
  type ResolutionUnsupported,
  type SourceRef as CoreSourceRef,
} from "@mocaos/cortex-core";

import type { SourceRef } from "./pi-bridge.ts";

type Json = Record<string, unknown>;

export interface ChatResolutionItem {
  id?: string;
  type?: string;
  scopeId?: string;
  scope_id?: string;
  content?: string;
  contentHash?: string;
  content_hash?: string;
  sourceUri?: string;
  source_uri?: string;
  integrity?: string;
  score?: number;
  recordedAt?: number;
  recorded_at?: number;
}

export interface ResolutionChatView {
  state: string;
  reason?: string;
  markdown: string;
  sources: SourceRef[];
  resolution: Resolution | ResolutionUnsupported | Json;
  nothingKnown: boolean;
  unsupported: boolean;
}

function asObject(value: unknown): Json | undefined {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Parse/normalize the optional `/api/ask` `resolution` body field. */
export function parseChatResolution(raw: unknown): ResolutionRequest | undefined {
  if (raw === undefined || raw === null) return undefined;
  const obj = asObject(raw);
  if (!obj) throw new Error("resolution must be a JSON object");
  const subject = typeof obj["subject"] === "string" ? obj["subject"].trim() : "";
  const setting = typeof obj["setting"] === "string" ? obj["setting"].trim() : "";
  if (!subject || !setting) {
    throw new Error("resolution requires subject and setting");
  }
  const out: ResolutionRequest = { subject, setting };
  if (obj["options"] !== undefined && obj["options"] !== null) {
    out.options = obj["options"] as ResolutionRequest["options"];
  }
  if (obj["ablation"] !== undefined && obj["ablation"] !== null) {
    out.ablation = obj["ablation"] as ResolutionRequest["ablation"];
  }
  const deadlineAt = obj["deadlineAt"] ?? obj["deadline_at"];
  if (typeof deadlineAt === "number" && Number.isFinite(deadlineAt)) out.deadlineAt = deadlineAt;
  const projectId = obj["projectId"] ?? obj["project_id"];
  if (nonEmpty(projectId)) out.projectId = projectId;
  const ambiguousSubject = obj["ambiguousSubject"] ?? obj["ambiguous_subject"];
  if (typeof ambiguousSubject === "boolean") out.ambiguousSubject = ambiguousSubject;
  if (obj["aliases"] !== undefined && obj["aliases"] !== null) {
    const aliases = asObject(obj["aliases"]);
    if (!aliases) throw new Error("resolution.aliases must be a JSON object");
    out.aliases = aliases as Record<string, string>;
  }
  return out;
}

export function chatResolutionCapability(): { schema: string; supported: boolean } {
  return { schema: RESOLUTION_SCHEMA, supported: true };
}

export function chatResolutionUnsupported(): ResolutionUnsupported {
  return {
    schema: RESOLUTION_SCHEMA,
    status: "unsupported",
    feature: "resolution",
    supportedSchemas: [],
    instruction: false,
  };
}

function normalizeApprovalHash(ref: CoreSourceRef): CoreSourceRef {
  const copy = { ...ref };
  if (nonEmpty(copy.approvalAuditHash) && !/^[0-9a-f]{64}$/u.test(copy.approvalAuditHash)) {
    copy.approvalAuditHash = sha256Hex(copy.approvalAuditHash);
  }
  return copy;
}

/** Runtime validation: core schema + state/status + returned-item quote checks. */
export function chatResolutionIssues(
  resolution: unknown,
  response?: { status?: string; items?: readonly ChatResolutionItem[]; abstentionReason?: string },
): string[] {
  const obj = asObject(resolution);
  if (!obj) return ["extension_missing"];
  const copy = JSON.parse(JSON.stringify(obj)) as Resolution;
  if (Array.isArray(copy.basis)) copy.basis = copy.basis.map(normalizeApprovalHash);
  if (Array.isArray(copy.alternatives)) copy.alternatives = copy.alternatives.map(normalizeApprovalHash);
  const issues = validateResolution(copy);
  if (issues.length > 0) return issues;
  const state = obj["state"];
  const basis = Array.isArray(obj["basis"]) ? (obj["basis"] as CoreSourceRef[]) : [];
  const alternatives = Array.isArray(obj["alternatives"])
    ? (obj["alternatives"] as CoreSourceRef[])
    : [];
  const items = response?.items ?? [];
  const seen = new Set<string>();
  for (const ref of [...basis, ...alternatives]) {
    const span = `${ref.scopeId}\u0000${ref.evidenceId}\u0000${ref.quote}`;
    if (seen.has(span)) issues.push("citation_duplicate");
    seen.add(span);
    if (response) {
      const matches = items.filter((item) => {
        const scopeId = item.scopeId ?? item.scope_id;
        const contentHash = item.contentHash ?? item.content_hash;
        return (
          scopeId === ref.scopeId &&
          (item.id === ref.evidenceId || contentHash === ref.contentHash)
        );
      });
      const hashMatch = matches.find(
        (item) => (item.contentHash ?? item.content_hash) === ref.contentHash,
      );
      if (!hashMatch) {
        issues.push("quote_not_in_returned_excerpt");
      } else if (!(String(hashMatch.content ?? "")).includes(ref.quote)) {
        issues.push("citation_quote_not_verbatim");
      }
    }
  }
  if (response) {
    const itemCount = items.length;
    if (state === "supported" || state === "contested") {
      if (response.status !== "ok") issues.push("status_inconsistent");
    } else if (state === "partial") {
      if (itemCount > 0 && response.status !== "ok") issues.push("status_inconsistent");
      if (itemCount === 0) {
        if (response.status !== "nothing_known") issues.push("status_inconsistent");
        if (!nonEmpty(response.abstentionReason)) issues.push("abstention_reason_missing");
      }
    } else if (state === "unknown") {
      if (response.status !== "nothing_known") issues.push("status_inconsistent");
      if (itemCount !== 0) issues.push("items_not_empty");
      if (!nonEmpty(response.abstentionReason)) issues.push("abstention_reason_missing");
    }
  }
  return issues;
}

function isoMs(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  try {
    return new Date(value).toISOString();
  } catch {
    return String(value);
  }
}

function dateRange(validAt: unknown, invalidAt: unknown): string {
  const from = isoMs(validAt);
  const to = isoMs(invalidAt);
  if (!from && !to) return "";
  return `valid ${from || "open"} → ${to || "open"} (${String(validAt ?? "open")}–${String(
    invalidAt ?? "open",
  )})`;
}

function cleanTitle(sourceUri: unknown, quote: string): string {
  if (nonEmpty(sourceUri)) {
    const path = sourceUri.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "").split(/[?#]/u)[0] ?? "";
    const segments = path.split(/[\\/]+/u).filter((entry) => entry.trim().length > 0);
    const base = segments[segments.length - 1]?.trim();
    if (base) return base.slice(0, 140);
  }
  const flat = quote.replace(/\s+/gu, " ").trim();
  return flat.length > 70 ? `${flat.slice(0, 67)}…` : flat || "cited source";
}

function sourceFromRef(
  ref: CoreSourceRef,
  index: number,
  items: readonly ChatResolutionItem[],
): SourceRef {
  const match = items.find((item) => {
    const scopeId = item.scopeId ?? item.scope_id;
    const contentHash = item.contentHash ?? item.content_hash;
    return (
      scopeId === ref.scopeId &&
      (item.id === ref.evidenceId || contentHash === ref.contentHash)
    );
  });
  const content = String(match?.content ?? ref.quote);
  const sourceUri = match?.sourceUri ?? match?.source_uri;
  const recordedAt = match?.recordedAt ?? match?.recorded_at;
  return {
    index,
    id: ref.evidenceId,
    type: "evidence",
    title: cleanTitle(sourceUri, ref.quote),
    scopeId: ref.scopeId,
    integrity: match?.integrity ?? "verified_internal",
    score: typeof match?.score === "number" ? match.score : 1,
    contentHash: ref.contentHash,
    recordedAt: typeof recordedAt === "number" ? recordedAt : 0,
    content,
    snippet: ref.quote,
    ...(typeof sourceUri === "string" ? { sourceUri } : {}),
    quote: ref.quote,
  };
}

function refLine(ref: CoreSourceRef, index: number): string {
  const extras: string[] = [];
  if (nonEmpty(ref.beliefId)) extras.push(`belief \`${ref.beliefId}\``);
  if (nonEmpty(ref.approvalAuditHash)) {
    extras.push(`approval receipt \`${ref.approvalAuditHash}\``);
  }
  const locator = ref.locator?.section ? ` · §${ref.locator.section}` : "";
  return `- [${ref.scopeId}] \`${ref.evidenceId}\`${locator} — “${ref.quote}” [src_${index}]${
    extras.length > 0 ? ` (${extras.join(" · ")})` : ""
  }`;
}

function unsupportedView(raw?: unknown): ResolutionChatView {
  const unsupported = chatResolutionUnsupported();
  const markdown = [
    "**Resolution unsupported** (`status: unsupported`)",
    "",
    "The responder did not return the `cortex/resolution@1` extension; no verified conclusion is implied.",
    "",
    "`instruction: false` — no state grants a tool permission.",
  ].join("\n");
  return {
    state: "unsupported",
    reason: "extension_missing",
    markdown,
    sources: [],
    resolution: unsupported as unknown as Json,
    nothingKnown: true,
    unsupported: true,
  };
}

/**
 * Build the state-specific chat presentation. `unsupported` is set both for a
 * missing extension (old daemon) and an invalid/mutated runtime payload.
 */
export function buildResolutionChatView(input: {
  resolution: unknown;
  items?: readonly ChatResolutionItem[];
  status?: string;
  abstentionReason?: string;
  rawResponse?: boolean;
}): ResolutionChatView {
  const obj = asObject(input.resolution);
  if (!obj) return unsupportedView();
  const items = input.items ?? [];
  const issues = chatResolutionIssues(obj, {
    ...(input.status !== undefined ? { status: input.status } : {}),
    items,
    ...(input.abstentionReason !== undefined
      ? { abstentionReason: input.abstentionReason }
      : {}),
  });
  if (issues.length > 0) return unsupportedView(obj);
  const resolution = obj as unknown as Resolution;
  const state = resolution.state;
  const basis = resolution.basis;
  const alternatives = resolution.alternatives;
  const refs = [...basis, ...alternatives];
  const sources =
    state === "unknown"
      ? []
      : refs.map((ref, index) => sourceFromRef(ref, index + 1, items));
  const indexFor = (ref: CoreSourceRef): number => {
    const found = refs.findIndex(
      (entry) =>
        entry.scopeId === ref.scopeId &&
        entry.evidenceId === ref.evidenceId &&
        entry.quote === ref.quote,
    );
    return found >= 0 ? found + 1 : 0;
  };
  const lines: string[] = [];
  if (state === "supported") {
    lines.push(`**Verified decision — supported** (\`${resolution.reason}\`)`);
    lines.push("");
    const conclusion = resolution.conclusion;
    if (conclusion) {
      lines.push(
        `**Conclusion:** ${conclusion.value}${conclusion.unit ? ` ${conclusion.unit}` : ""}`,
      );
      const range = dateRange(conclusion.validAt, conclusion.invalidAt);
      if (range) lines.push(`**Applies:** ${range}`);
    }
    lines.push("");
    lines.push("**Basis:**");
    for (const ref of basis) lines.push(refLine(ref, indexFor(ref)));
    for (const ref of basis) {
      if (!nonEmpty(ref.approvalAuditHash)) continue;
      lines.push(
        `**Approval:** receipt \`${ref.approvalAuditHash}\`${
          nonEmpty(ref.beliefId) ? ` · belief \`${ref.beliefId}\`` : ""
        }`,
      );
    }
    if (resolution.coverage) {
      lines.push(
        `**Coverage:** \`${resolution.coverage.method}\` \`${resolution.coverage.revision}\``,
      );
    }
    lines.push(
      `**Clocks:** asOfValid ${isoMs(resolution.asOfValid)} · asOfRecorded ${isoMs(
        resolution.asOfRecorded,
      )} · policy \`${resolution.policyRevision}\``,
    );
    lines.push("");
    lines.push("`instruction: false` — no state grants a tool permission.");
  } else if (state === "partial") {
    lines.push(`**Partial — clarification needed** (\`${resolution.reason}\`)`);
    lines.push("");
    lines.push(`**Missing:** ${resolution.missing.join(", ")}`);
    if (basis.length > 0) {
      lines.push("");
      lines.push("**Visible context (no conclusion):**");
      for (const ref of basis) lines.push(refLine(ref, indexFor(ref)));
    }
    lines.push("");
    lines.push("No conclusion — this is visible context only.");
    lines.push("`instruction: false` — no state grants a tool permission.");
  } else if (state === "contested") {
    lines.push("**Contested — review required** (`conflict`)");
    lines.push("");
    lines.push("**Visible positions:**");
    for (const ref of alternatives) lines.push(refLine(ref, indexFor(ref)));
    if (basis.length > 0) {
      lines.push("");
      lines.push("**Shared rule:**");
      for (const ref of basis) lines.push(refLine(ref, indexFor(ref)));
    }
    if (resolution.coverage) {
      lines.push("");
      lines.push(
        `**Coverage:** \`${resolution.coverage.method}\` \`${resolution.coverage.revision}\``,
      );
    }
    lines.push("");
    lines.push("No conclusion — review both conflicting positions; the higher score is not promoted.");
    lines.push("`instruction: false` — no state grants a tool permission.");
  } else {
    lines.push(`**Nothing known** — resolution \`${state}\` (\`${resolution.reason}\`)`);
    lines.push("");
    lines.push("No conclusion; no answer-bearing material is claimed.");
    lines.push("`instruction: false` — no state grants a tool permission.");
  }
  return {
    state,
    reason: resolution.reason,
    markdown: lines.join("\n"),
    sources,
    resolution: resolution as unknown as Json,
    nothingKnown: state === "unknown",
    unsupported: false,
  };
}

/**
 * Repeat current authorization and freshness checks before using a resolution
 * returned by an in-process engine. A stale/mutated reference withholds it.
 */
export function verifyResolutionLive(
  engine: CortexEngine,
  resolution: Resolution,
  allowedScopes?: ReadonlySet<string>,
): boolean {
  const refs = [...resolution.basis, ...resolution.alternatives];
  for (const ref of refs) {
    if (allowedScopes && !allowedScopes.has(ref.scopeId)) return false;
    const evidence = engine.getEvidence(ref.evidenceId);
    if (
      !evidence ||
      evidence.scopeId !== ref.scopeId ||
      evidence.status !== "active" ||
      typeof evidence.content !== "string" ||
      sha256Hex(evidence.content) !== ref.contentHash ||
      !evidence.content.includes(ref.quote)
    ) {
      return false;
    }
    if (nonEmpty(ref.beliefId)) {
      const belief = engine.getBelief(ref.beliefId);
      if (
        !belief ||
        belief.scopeId !== ref.scopeId ||
        belief.standing === "retracted" ||
        belief.standing === "superseded"
      ) {
        return false;
      }
    }
    if (nonEmpty(ref.approvalAuditHash)) {
      const found = engine
        .listAuditEntries()
        .some(
          (entry) =>
            entry.entryHash === ref.approvalAuditHash &&
            entry.entryType === "belief.approve" &&
            (ref.beliefId === undefined || entry.targetId === ref.beliefId),
        );
      if (!found) return false;
    }
  }
  return true;
}

/** Withheld view for a resolution whose live/permission recheck failed. */
export function withheldResolution(
  resolution: Resolution,
  reason: Resolution["reason"] = "missing_support",
): Resolution {
  const { conclusion: _conclusion, ...rest } = resolution;
  return {
    ...rest,
    state: "unknown",
    reason,
    basis: [],
    alternatives: [],
    missing: ["decision"],
    instruction: false,
  };
}

export function chatItemsFromRecall(items: readonly RecallItem[]): ChatResolutionItem[] {
  return items.map((item) => ({
    id: item.id,
    type: item.type,
    scopeId: item.scopeId,
    content: item.content,
    contentHash: item.contentHash,
    ...(item.sourceUri ? { sourceUri: item.sourceUri } : {}),
    integrity: item.integrity,
    score: item.score,
    recordedAt: item.recordedAt,
  }));
}
