/**
 * Wave 76 — clarification policy.
 *
 * Plans at most one focused clarification question over visible,
 * evidence-backed branches, never leaks hidden subjects, abstains when there
 * is no evidence, and resolves a single user reply deterministically.
 */

export const P76_CLARIFICATION_POLICY_SCHEMA =
  "cortex/p76-clarification-policy@1" as const;

export interface ClarificationCandidateBranch {
  branchId: string;
  label: string;
  scopeId: string;
  evidenceIds: readonly string[];
  summary: string;
}

export interface ClarificationDecision {
  schema: typeof P76_CLARIFICATION_POLICY_SCHEMA;
  route: "answer" | "clarify" | "abstain";
  question: string | null;
  options: Array<{ branchId: string; label: string }>;
  leakedHiddenSubject: boolean;
  reason:
    | "unique_branch"
    | "disambiguate_visible_branches"
    | "no_evidence_abstain";
}

export interface ClarificationResolution {
  resolved: boolean;
  branchId: string | null;
  evidenceIds: string[];
  reason: "resolved_single_reply" | "ambiguous_reply" | "no_match";
}

function normalizeText(value: string): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizedHiddenSubjects(hiddenSubjects: readonly string[]): string[] {
  const raw = Array.isArray(hiddenSubjects) ? hiddenSubjects : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const subject of raw) {
    if (typeof subject !== "string") continue;
    const normalized = normalizeText(subject);
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function mentionsHiddenSubject(text: string, hidden: readonly string[]): boolean {
  if (hidden.length === 0) return false;
  const normalized = normalizeText(text);
  if (normalized.length === 0) return false;
  return hidden.some((subject) => normalized.includes(subject));
}

function normalizeEvidenceIds(evidenceIds: unknown): string[] {
  if (!Array.isArray(evidenceIds)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of evidenceIds) {
    if (typeof rawId !== "string") continue;
    const trimmed = rawId.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

interface NormalizedBranch {
  branchId: string;
  label: string;
  scopeId: string;
  evidenceIds: string[];
  summary: string;
}

function normalizeBranch(raw: unknown): NormalizedBranch | null {
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Partial<ClarificationCandidateBranch>;
  const branchId =
    typeof record.branchId === "string" ? record.branchId.trim() : "";
  const label = typeof record.label === "string" ? record.label.trim() : "";
  const scopeId =
    typeof record.scopeId === "string" ? record.scopeId.trim() : "";
  if (branchId.length === 0 || label.length === 0 || scopeId.length === 0) {
    return null;
  }
  const evidenceIds = normalizeEvidenceIds(record.evidenceIds);
  if (evidenceIds.length === 0) return null;
  const summary =
    typeof record.summary === "string" ? record.summary.trim() : "";
  return { branchId, label, scopeId, evidenceIds, summary };
}

function hasUsableEvidence(branch: ClarificationCandidateBranch): boolean {
  return normalizeEvidenceIds(branch?.evidenceIds).length > 0;
}

const ORDINAL_WORDS: Readonly<Record<string, number>> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

function parseOrdinal(reply: string): number | null {
  const numeric = reply.match(
    /^(?:the\s+)?(?:option\s+)?(\d+)(?:(?:st|nd|rd|th)(?:\s+option)?|\s+option)?$/u,
  );
  if (numeric !== null) {
    const value = Number(numeric[1]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }
  const word = reply.match(
    /^(?:the\s+)?(?:option\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?:\s+option)?$/u,
  );
  if (word !== null) {
    return ORDINAL_WORDS[word[1]!] ?? null;
  }
  return null;
}

export function planFocusedClarification(input: {
  query: string;
  visibleBranches: readonly ClarificationCandidateBranch[];
  hiddenSubjects?: readonly string[];
}): ClarificationDecision {
  const safeInput =
    input !== null && typeof input === "object"
      ? (input as {
          query?: unknown;
          visibleBranches?: unknown;
          hiddenSubjects?: unknown;
        })
      : {};
  const rawVisibleBranches = Array.isArray(safeInput.visibleBranches)
    ? safeInput.visibleBranches
    : [];
  const hidden = normalizedHiddenSubjects(
    Array.isArray(safeInput.hiddenSubjects)
      ? (safeInput.hiddenSubjects as string[])
      : [],
  );

  const safeBranches: NormalizedBranch[] = [];
  const seenBranchIds = new Set<string>();
  for (const rawBranch of rawVisibleBranches) {
    const branch = normalizeBranch(rawBranch);
    if (branch === null) continue;
    if (mentionsHiddenSubject(branch.label, hidden)) continue;
    if (mentionsHiddenSubject(branch.summary, hidden)) continue;
    if (mentionsHiddenSubject(branch.branchId, hidden)) continue;
    if (seenBranchIds.has(branch.branchId)) continue;
    seenBranchIds.add(branch.branchId);
    safeBranches.push(branch);
  }

  if (safeBranches.length === 0) {
    return {
      schema: P76_CLARIFICATION_POLICY_SCHEMA,
      route: "abstain",
      question: null,
      options: [],
      leakedHiddenSubject: false,
      reason: "no_evidence_abstain",
    };
  }

  if (safeBranches.length === 1) {
    const only = safeBranches[0]!;
    const leakedHiddenSubject =
      mentionsHiddenSubject(only.branchId, hidden) ||
      mentionsHiddenSubject(only.label, hidden);
    return {
      schema: P76_CLARIFICATION_POLICY_SCHEMA,
      route: "answer",
      question: null,
      options: [],
      leakedHiddenSubject,
      reason: "unique_branch",
    };
  }

  const options = safeBranches.map((branch) => ({
    branchId: branch.branchId,
    label: branch.label,
  }));
  const labels = safeBranches.map((branch) => `"${branch.label}"`).join(", ");
  let question = `Which did you mean: ${labels}?`;
  if (mentionsHiddenSubject(question, hidden)) {
    question = "Which visible branch did you mean?";
  }
  if (mentionsHiddenSubject(question, hidden)) {
    question = "Branch?";
  }
  if (mentionsHiddenSubject(question, hidden)) {
    question = "?";
  }

  const leakedHiddenSubject =
    mentionsHiddenSubject(question, hidden) ||
    options.some(
      (option) =>
        mentionsHiddenSubject(option.branchId, hidden) ||
        mentionsHiddenSubject(option.label, hidden),
    );

  return {
    schema: P76_CLARIFICATION_POLICY_SCHEMA,
    route: "clarify",
    question,
    options,
    leakedHiddenSubject,
    reason: "disambiguate_visible_branches",
  };
}

export function resolveClarificationReply(
  decision: ClarificationDecision,
  branches: readonly ClarificationCandidateBranch[],
  userReply: string,
): ClarificationResolution {
  const noMatch: ClarificationResolution = {
    resolved: false,
    branchId: null,
    evidenceIds: [],
    reason: "no_match",
  };
  const reply = typeof userReply === "string" ? normalizeText(userReply) : "";
  if (reply.length === 0) return noMatch;
  if (
    decision === null ||
    typeof decision !== "object" ||
    decision.route !== "clarify" ||
    typeof decision.question !== "string" ||
    decision.question.trim().length === 0 ||
    !Array.isArray(decision.options) ||
    decision.options.length < 2
  ) {
    return noMatch;
  }

  const seenOptionBranchIds = new Set<string>();
  const options: Array<{ branchId: string; label: string }> = [];
  for (const rawOption of decision.options) {
    if (rawOption === null || typeof rawOption !== "object") continue;
    const branchId =
      typeof rawOption.branchId === "string" ? rawOption.branchId.trim() : "";
    const label =
      typeof rawOption.label === "string" ? rawOption.label.trim() : "";
    if (branchId.length === 0 || seenOptionBranchIds.has(branchId)) continue;
    seenOptionBranchIds.add(branchId);
    options.push({ branchId, label });
  }
  if (options.length === 0) return noMatch;

  const ordinal = parseOrdinal(reply);
  const matchedBranchIds: string[] = [];
  const substringEligible = reply.length >= 2;
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]!;
    const optionBranchId = normalizeText(option.branchId);
    const optionLabel = normalizeText(option.label).replace(/\s+/g, " ");
    const matchesOrdinal = ordinal !== null && ordinal === index + 1;
    const matchesBranchId =
      reply === optionBranchId ||
      (substringEligible &&
        optionBranchId.length >= 2 &&
        (reply.includes(optionBranchId) || optionBranchId.includes(reply)));
    const matchesLabel =
      reply === optionLabel ||
      (substringEligible &&
        optionLabel.length >= 2 &&
        (reply.includes(optionLabel) || optionLabel.includes(reply)));
    if (
      (matchesOrdinal || matchesBranchId || matchesLabel) &&
      !matchedBranchIds.includes(option.branchId)
    ) {
      matchedBranchIds.push(option.branchId);
    }
  }

  if (matchedBranchIds.length === 0) return noMatch;
  if (matchedBranchIds.length > 1) {
    return {
      resolved: false,
      branchId: null,
      evidenceIds: [],
      reason: "ambiguous_reply",
    };
  }

  const matchedBranchId = matchedBranchIds[0]!;
  const rawBranches = Array.isArray(branches) ? branches : [];
  let matchedBranch: NormalizedBranch | null = null;
  for (const rawBranch of rawBranches) {
    const branch = normalizeBranch(rawBranch);
    if (branch === null) continue;
    if (branch.branchId.trim() === matchedBranchId) {
      matchedBranch = branch;
      break;
    }
  }
  if (matchedBranch === null) return noMatch;

  return {
    resolved: true,
    branchId: matchedBranch.branchId,
    evidenceIds: [...matchedBranch.evidenceIds],
    reason: "resolved_single_reply",
  };
}
