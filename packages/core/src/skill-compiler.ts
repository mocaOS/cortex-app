/**
 * Wave 30 Slice E — compiled, traceable `SKILL.md` exporter.
 *
 * A Cortex scope is already a graph of signed evidence, standing-scored
 * beliefs and derivation edges. This module *compiles* that graph into a
 * deterministic, portal-compatible `SKILL.md` where every rule cites the belief
 * (`[bl_…]`), the evidence (`[ev_…]`) and the verbatim quote behind it — the
 * multi-hop provenance a "skills" file usually loses.
 *
 * `checkCompiledSkillFreshness()` makes the artifact falsifiable: it re-checks
 * every cited evidence and belief id against the live graph and reports the
 * exact ids that were retracted, superseded, tombstoned, content-hash-changed
 * or newly contested since compilation.
 *
 * Determinism: for the same graph and the same `compiledAt` (passed through
 * `options.compiledAt` / `options.now`, defaulting to `engine.now()`), the
 * rendered Markdown is **byte-identical** across calls and processes. Rule
 * order is `claimKey` then `beliefId`; contested beliefs never become settled
 * rules.
 */

import { normalizeClaimValueKey, normalizeValueKey } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type BeliefRecord,
  type IntegrityLevel,
  type Standing,
  type WhyNode,
} from "./types.ts";

/** Closed category set — mirrors `apps/skills-portal/scripts/build-manifest.mjs`. */
export const SKILL_CATEGORIES = [
  "core",
  "features",
  "harnesses",
  "ecosystem",
  "design",
] as const;

export type SkillCategory = (typeof SKILL_CATEGORIES)[number];

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const DEFAULT_VERSION = "1.0.0";
const MAX_DEFAULT_BELIEFS = 50;
const MAX_BELIEFS_CEILING = 500;
const MAX_QUOTE_CHARS = 280;

export interface CompileSkillOptions {
  name: string;
  version?: string;
  description: string;
  category?: SkillCategory;
  /** Restrict the compile to these claim keys (default: every claim key). */
  claimKeys?: string[];
  /** Belief standings included as rules (default `["accepted","corroborated"]`). */
  standings?: BeliefStanding[];
  /** Cap on compiled rules (default 50, hard ceiling 500). */
  maxBeliefs?: number;
  /**
   * Surface unresolved `contested` beliefs in an explicit
   * `## Open Contested Claims` section (default `true`, so dissent is never
   * silently hidden). When `false`, contested beliefs are excluded entirely —
   * even if `standings` lists `"contested"`.
   */
  includeContested?: boolean;
  /** Compile timestamp; defaults to `now`, then `engine.now()`. */
  compiledAt?: number;
  /** Alias for `compiledAt` (deterministic compile at an explicit clock). */
  now?: number;
}

/** Standings a caller may select for compiled rules. */
export type BeliefStanding = Standing;

export interface CompiledSkillEvidence {
  evidenceId: string;
  contentHash: string;
  sourceUri?: string;
  /** Verbatim quote taken from the cited evidence, when readable. */
  quote?: string;
  /** Live status at compile time (`active` / `retracted` / `missing`). */
  status: string;
}

export interface CompiledSkillRule {
  beliefId: string;
  claimKey: string;
  content: string;
  standing: Standing;
  integrity: IntegrityLevel;
  validAt?: number;
  invalidAt?: number;
  evidence: CompiledSkillEvidence[];
  /** Cited parent *belief* ids (multi-hop provenance). */
  beliefParents: string[];
}

export interface CompiledSkillProvenanceBelief {
  beliefId: string;
  claimKey: string;
  standing: Standing;
  integrity: IntegrityLevel;
  contentHash: string;
  role: "rule" | "parent" | "contested";
}

export interface CompiledSkillProvenanceEvidence {
  evidenceId: string;
  contentHash: string;
  sourceUri?: string;
  quote?: string;
}

export interface CompiledSkillProvenance {
  scopeId: string;
  compiledAt: number;
  beliefIds: string[];
  evidenceIds: string[];
  beliefs: CompiledSkillProvenanceBelief[];
  evidence: CompiledSkillProvenanceEvidence[];
  contestedBeliefIds: string[];
}

export interface CompiledSkillFrontmatter {
  name: string;
  version: string;
  description: string;
  category: SkillCategory;
  status: "active";
  license: "Apache-2.0";
}

export interface CompiledSkillArtifact {
  slug: string;
  name: string;
  version: string;
  description: string;
  category: SkillCategory;
  status: "active";
  scopeId: string;
  frontmatter: CompiledSkillFrontmatter;
  /** The complete, ready-to-write `SKILL.md`. */
  markdown: string;
  rules: CompiledSkillRule[];
  openContested: Array<{
    beliefId: string;
    claimKey: string;
    content: string;
    standing: Standing;
  }>;
  provenance: CompiledSkillProvenance;
  counts: { rules: number; evidence: number; contested: number };
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Graph walking
// ---------------------------------------------------------------------------

/**
 * Read one belief's `why` lineage.
 *
 * The canonical engine route is `engine.why(id)`; older engines (and the local
 * SDK) expose the identical tree through `graphInspect(scope, { beliefId })`,
 * so both are supported without a second provenance implementation.
 */
function readWhy(engine: CortexEngine, scopeId: string, beliefId: string): WhyNode | undefined {
  const candidate = (engine as CortexEngine & {
    why?: (id: string, scope?: string) => unknown;
  }).why;
  if (typeof candidate === "function") {
    const result = candidate.call(engine, beliefId, scopeId);
    if (result && typeof (result as { then?: unknown }).then === "function") {
      // A promise-shaped `why()` cannot be awaited from a sync compiler.
      (result as Promise<unknown>).catch(() => undefined);
    } else if (result && typeof result === "object") {
      return result as WhyNode;
    }
  }
  return engine.graphInspect(scopeId, { beliefId }).why;
}

interface WhyCites {
  evidenceIds: string[];
  beliefIds: string[];
}

function collectWhyCites(why: WhyNode | undefined): WhyCites {
  const evidence = new Set<string>();
  const beliefs = new Set<string>();
  const visited = new Set<string>();
  const walk = (node: WhyNode | undefined): void => {
    if (!node || visited.has(node.beliefId)) return;
    visited.add(node.beliefId);
    for (const edge of node.derivedFrom) {
      if (edge.parentType === "evidence") {
        evidence.add(edge.parentId);
      } else {
        beliefs.add(edge.parentId);
        walk(edge.node);
      }
    }
  };
  walk(why);
  return { evidenceIds: [...evidence].sort(), beliefIds: [...beliefs].sort() };
}

function beliefQuotes(belief: BeliefRecord): string[] {
  const raw = belief.metadata?.["quotes"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/** A verbatim, single-line-safe quote taken directly from evidence content. */
function quoteFromContent(content: string | null | undefined): string | undefined {
  if (typeof content !== "string") return undefined;
  const trimmed = content.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= MAX_QUOTE_CHARS) return trimmed;
  return trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd();
}

function pickQuote(belief: BeliefRecord, content: string | null | undefined): string | undefined {
  const contentText = typeof content === "string" ? content : undefined;
  for (const quote of beliefQuotes(belief)) {
    const trimmed = quote.trim();
    if (trimmed.length === 0) continue;
    if (contentText === undefined || contentText.includes(trimmed)) return trimmed;
  }
  return quoteFromContent(contentText);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "compiled-skill";
}

/** YAML scalar with a fully escaped double-quoted form (valid for any input). */
function yamlScalar(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9 ._()/@-]*$/u.test(value) && !value.endsWith(" ")) return value;
  const escaped = value
    .replace(/\\/gu, "\\\\")
    .replace(/"/gu, '\\"')
    .replace(/\r/gu, "\\r")
    .replace(/\n/gu, "\\n")
    .replace(/\t/gu, "\\t")
    .replace(
      /[\u0000-\u001f\u007f]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  return `"${escaped}"`;
}

function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareRules(a: CompiledSkillRule, b: CompiledSkillRule): number {
  return compareStrings(a.claimKey, b.claimKey) || compareStrings(a.beliefId, b.beliefId);
}

function renderMarkdown(input: {
  name: string;
  version: string;
  description: string;
  category: SkillCategory;
  scopeId: string;
  compiledAt: number;
  rules: CompiledSkillRule[];
  openContested: CompiledSkillArtifact["openContested"];
  provenance: CompiledSkillProvenance;
  truncationNote?: string;
}): string {
  const lines: string[] = [];
  lines.push("---");
  lines.push(`name: ${yamlScalar(input.name)}`);
  lines.push(`version: ${yamlScalar(input.version)}`);
  lines.push(`description: ${yamlScalar(input.description)}`);
  lines.push(`category: ${input.category}`);
  lines.push("status: active");
  lines.push("license: Apache-2.0");
  lines.push("---");
  lines.push("");
  lines.push(`# ${input.name}`);
  lines.push("");
  lines.push(input.description);
  lines.push("");
  lines.push(
    `_Compiled from Cortex scope \`${input.scopeId}\` at ${new Date(input.compiledAt).toISOString()}. ` +
      "Every rule below cites its belief id, its evidence id and a verbatim quote, so any claim can be re-verified or retracted at its source._",
  );
  lines.push("");
  if (input.truncationNote) {
    lines.push(input.truncationNote);
    lines.push("");
  }
  lines.push("## Rules");
  lines.push("");

  input.rules.forEach((rule, index) => {
    lines.push(`### R${index + 1}. ${rule.claimKey}`);
    lines.push("");
    lines.push(rule.content);
    lines.push("");
    lines.push(
      `- Belief: \`[${rule.beliefId}]\` — standing \`${rule.standing}\`, integrity \`${rule.integrity}\``,
    );
    if (rule.beliefParents.length > 0) {
      lines.push(`- Derived from beliefs: ${rule.beliefParents.map((id) => `\`[${id}]\``).join(", ")}`);
    }
    for (const evidence of rule.evidence) {
      const source = evidence.sourceUri ? ` from \`${evidence.sourceUri}\`` : "";
      lines.push(
        `- Evidence: \`[${evidence.evidenceId}]\`${source} — sha256 \`${evidence.contentHash}\``,
      );
      if (evidence.quote !== undefined) {
        lines.push(`  - Quote: ${JSON.stringify(evidence.quote)}`);
      } else {
        lines.push("  - Quote: (evidence content unavailable — crypto-shredded)");
      }
    }
    lines.push("");
  });

  if (input.openContested.length > 0) {
    lines.push("## Open Contested Claims");
    lines.push("");
    lines.push(
      "These claims are unresolved: the graph holds competing values under the same claim key. Do not treat either side as settled.",
    );
    lines.push("");
    for (const contested of input.openContested) {
      lines.push(
        `- \`[${contested.beliefId}]\` (\`${contested.claimKey}\`, standing \`${contested.standing}\`): ${contested.content}`,
      );
    }
    lines.push("");
  }

  lines.push("## Provenance");
  lines.push("");
  lines.push(`- Scope: \`${input.provenance.scopeId}\``);
  lines.push(`- Compiled at: \`${input.compiledAt}\``);
  lines.push(`- Rules: ${input.rules.length}`);
  lines.push(`- Cited beliefs: ${input.provenance.beliefIds.length}`);
  lines.push(`- Cited evidence: ${input.provenance.evidenceIds.length}`);
  lines.push(`- Open contested claims: ${input.openContested.length}`);
  lines.push("");
  lines.push("### Cited beliefs");
  lines.push("");
  for (const belief of input.provenance.beliefs) {
    lines.push(
      `- \`[${belief.beliefId}]\` — ${belief.claimKey} (standing \`${belief.standing}\`, role \`${belief.role}\`)`,
    );
  }
  lines.push("");
  lines.push("### Cited evidence");
  lines.push("");
  for (const evidence of input.provenance.evidence) {
    const source = evidence.sourceUri ? ` — \`${evidence.sourceUri}\`` : "";
    lines.push(`- \`[${evidence.evidenceId}]\` — sha256 \`${evidence.contentHash}\`${source}`);
  }
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Compile
// ---------------------------------------------------------------------------

/**
 * Compile a scope's standing beliefs into a deterministic, traceable
 * `SKILL.md`.
 *
 * The artifact is a pure function of the graph: ordering is by claim key then
 * belief id, quotes are taken verbatim from signed evidence, and contested
 * claims get their own unresolved section instead of being dropped.
 */
export function compileSkillFromGraph(
  engine: CortexEngine,
  scopeId: string,
  options: CompileSkillOptions,
): CompiledSkillArtifact {
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("skill.scope_not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const name = options.name?.trim();
  if (!name) throw new CortexError("skill.invalid_name", "skill name is required");
  const description = options.description?.trim();
  if (!description) {
    throw new CortexError("skill.invalid_description", "skill description is required");
  }
  const version = (options.version ?? DEFAULT_VERSION).trim();
  if (!SEMVER.test(version)) {
    throw new CortexError("skill.invalid_version", `'${version}' is not semver`);
  }
  const category = options.category ?? "core";
  if (!SKILL_CATEGORIES.includes(category)) {
    throw new CortexError("skill.invalid_category", `unknown category '${category}'`);
  }

  const warnings: string[] = [];
  if (description.length < 20) {
    warnings.push(
      "description is shorter than 20 characters; the skills-portal manifest requires at least 20",
    );
  }

  const includeContested = options.includeContested ?? true;
  const standings = new Set<Standing>(options.standings ?? ["accepted", "corroborated"]);
  const claimKeys = options.claimKeys ? new Set(options.claimKeys) : undefined;
  const maxBeliefs = Math.max(
    1,
    Math.min(Math.trunc(options.maxBeliefs ?? MAX_DEFAULT_BELIEFS), MAX_BELIEFS_CEILING),
  );

  // A contested belief is never a settled rule: it is either surfaced in the
  // open-contested section (`includeContested`) or dropped entirely — even when
  // the caller explicitly listed `"contested"` in `standings`.
  const isEligible = (belief: BeliefRecord): boolean => {
    if (belief.standing === "contested") return includeContested;
    return standings.has(belief.standing);
  };
  const selected = engine
    .listBeliefs(scopeId)
    .filter(isEligible)
    .filter((belief) => (claimKeys ? claimKeys.has(belief.claimKey) : true))
    .sort((a, b) => compareStrings(a.claimKey, b.claimKey) || compareStrings(a.id, b.id));

  const capped = selected.slice(0, maxBeliefs);
  let truncationNote: string | undefined;
  if (selected.length > capped.length) {
    warnings.push(
      `compiled ${capped.length} of ${selected.length} eligible beliefs (maxBeliefs=${maxBeliefs})`,
    );
    truncationNote = `_Note: truncated to ${capped.length} of ${selected.length} matching beliefs._`;
  }

  const compiledAt = options.compiledAt ?? options.now ?? engine.now();
  const rules: CompiledSkillRule[] = [];
  const openContested: CompiledSkillArtifact["openContested"] = [];
  const evidenceById = new Map<string, CompiledSkillProvenanceEvidence>();
  const beliefsById = new Map<string, CompiledSkillProvenanceBelief>();

  for (const belief of capped) {
    if (belief.standing === "contested") {
      openContested.push({
        beliefId: belief.id,
        claimKey: belief.claimKey,
        content: belief.content,
        standing: belief.standing,
      });
      beliefsById.set(belief.id, {
        beliefId: belief.id,
        claimKey: belief.claimKey,
        standing: belief.standing,
        integrity: belief.integrity,
        contentHash: belief.contentHash,
        role: "contested",
      });
      continue;
    }
    const cites = collectWhyCites(readWhy(engine, scopeId, belief.id));
    if (cites.evidenceIds.length === 0) {
      warnings.push(`belief ${belief.id} (${belief.claimKey}) has no cited evidence; skipped as a rule`);
      continue;
    }
    const evidence: CompiledSkillEvidence[] = [];
    for (const evidenceId of cites.evidenceIds) {
      const record = engine.getEvidence(evidenceId);
      const quote = pickQuote(belief, record?.content);
      const ref: CompiledSkillEvidence = {
        evidenceId,
        contentHash: record?.contentHash ?? "",
        ...(record?.sourceUri ? { sourceUri: record.sourceUri } : {}),
        ...(quote !== undefined ? { quote } : {}),
        status: record?.status ?? "missing",
      };
      evidence.push(ref);
      const existing = evidenceById.get(evidenceId);
      if (!existing) {
        evidenceById.set(evidenceId, {
          evidenceId,
          contentHash: ref.contentHash,
          ...(ref.sourceUri ? { sourceUri: ref.sourceUri } : {}),
          ...(ref.quote !== undefined ? { quote: ref.quote } : {}),
        });
      }
      if (!record) {
        warnings.push(`cited evidence ${evidenceId} for ${belief.id} is missing`);
      } else if (!isEvidenceStatusAlive(record.status)) {
        warnings.push(`cited evidence ${evidenceId} for ${belief.id} is ${record.status}`);
      }
    }

    for (const parentId of cites.beliefIds) {
      if (beliefsById.has(parentId)) continue;
      const parent = engine.getBelief(parentId);
      if (!parent) {
        warnings.push(`cited parent belief ${parentId} for ${belief.id} is missing`);
        continue;
      }
      beliefsById.set(parentId, {
        beliefId: parent.id,
        claimKey: parent.claimKey,
        standing: parent.standing,
        integrity: parent.integrity,
        contentHash: parent.contentHash,
        role: "parent",
      });
    }

    beliefsById.set(belief.id, {
      beliefId: belief.id,
      claimKey: belief.claimKey,
      standing: belief.standing,
      integrity: belief.integrity,
      contentHash: belief.contentHash,
      role: "rule",
    });

    rules.push({
      beliefId: belief.id,
      claimKey: belief.claimKey,
      content: belief.content,
      standing: belief.standing,
      integrity: belief.integrity,
      ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
      ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
      evidence,
      beliefParents: cites.beliefIds,
    });
  }

  rules.sort(compareRules);
  openContested.sort(
    (a, b) => compareStrings(a.claimKey, b.claimKey) || compareStrings(a.beliefId, b.beliefId),
  );

  const provenance: CompiledSkillProvenance = {
    scopeId,
    compiledAt,
    beliefIds: [...beliefsById.keys()].sort(),
    evidenceIds: [...evidenceById.keys()].sort(),
    beliefs: [...beliefsById.values()].sort((a, b) => compareStrings(a.beliefId, b.beliefId)),
    evidence: [...evidenceById.values()].sort((a, b) =>
      compareStrings(a.evidenceId, b.evidenceId),
    ),
    contestedBeliefIds: openContested.map((entry) => entry.beliefId).sort(),
  };

  const frontmatter: CompiledSkillFrontmatter = {
    name,
    version,
    description,
    category,
    status: "active",
    license: "Apache-2.0",
  };

  const markdown = renderMarkdown({
    name,
    version,
    description,
    category,
    scopeId,
    compiledAt,
    rules,
    openContested,
    provenance,
    ...(truncationNote !== undefined ? { truncationNote } : {}),
  });

  const artifact: CompiledSkillArtifact = {
    slug: slugify(name),
    name,
    version,
    description,
    category,
    status: "active",
    scopeId,
    frontmatter,
    markdown,
    rules,
    openContested,
    provenance,
    counts: {
      rules: rules.length,
      evidence: provenance.evidenceIds.length,
      contested: openContested.length,
    },
    warnings,
  };
  // Wave 60: register the compiled snapshot so commit-time invalidation can
  // mark dependent rules stale and zero-LLM reads can withhold them.
  const registrar = (engine as unknown as {
    registerCompiledSkillArtifact?: (compiled: CompiledSkillArtifact) => void;
  }).registerCompiledSkillArtifact;
  if (typeof registrar === "function") {
    try {
      registrar.call(engine, artifact);
    } catch {
      // Registration is additive; the compiled artifact is already complete.
    }
  }
  return artifact;
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

export interface CompiledSkillFreshness {
  fresh: boolean;
  /** Cited evidence ids that are retracted, tombstoned or gone. */
  staleEvidenceIds: string[];
  /** Cited belief ids that are retracted, superseded, expired or gone. */
  staleBeliefIds: string[];
  /** Cited beliefs that were not contested at compile time but are now. */
  contestedBeliefIds: string[];
  checkedEvidence: number;
  checkedBeliefs: number;
  reasons: string[];
}

/**
 * Check whether a compiled artifact still matches the live graph.
 *
 * Fail-closed by construction: a missing cited record or a **content hash that
 * no longer matches the compiled provenance** counts as stale, and a belief
 * whose standing changed from compiled to `contested` is reported even though
 * it is not retracted — because the compiled skill no longer tells the truth
 * about the graph.
 */
export function checkCompiledSkillFreshness(
  engine: CortexEngine,
  scopeId: string,
  artifact: CompiledSkillArtifact,
): CompiledSkillFreshness {
  const staleEvidenceIds = new Set<string>();
  const staleBeliefIds = new Set<string>();
  const contestedBeliefIds = new Set<string>();
  const reasons: string[] = [];

  for (const cited of artifact.provenance.evidence) {
    const record = engine.getEvidence(cited.evidenceId);
    if (!record) {
      staleEvidenceIds.add(cited.evidenceId);
      reasons.push(`evidence ${cited.evidenceId} is missing`);
      continue;
    }
    if (record.scopeId !== scopeId) {
      staleEvidenceIds.add(cited.evidenceId);
      reasons.push(`evidence ${cited.evidenceId} moved out of scope ${scopeId}`);
      continue;
    }
    if (!isEvidenceStatusAlive(record.status)) {
      staleEvidenceIds.add(cited.evidenceId);
      reasons.push(`evidence ${cited.evidenceId} is ${record.status}`);
      continue;
    }
    if (cited.contentHash.length > 0 && record.contentHash !== cited.contentHash) {
      staleEvidenceIds.add(cited.evidenceId);
      reasons.push(
        `evidence ${cited.evidenceId} content hash changed since compilation (${cited.contentHash.slice(0, 12)}… → ${record.contentHash.slice(0, 12)}…)`,
      );
      continue;
    }
    if (record.content !== null) {
      const tombstone = engine.writeGateway.tombstoneForValue(scopeId, record.content);
      if (tombstone) {
        staleEvidenceIds.add(cited.evidenceId);
        reasons.push(
          `evidence ${cited.evidenceId} is tombstoned (${tombstone.reason})`,
        );
      }
    }
  }

  for (const cited of artifact.provenance.beliefs) {
    const record = engine.getBelief(cited.beliefId);
    if (!record) {
      staleBeliefIds.add(cited.beliefId);
      reasons.push(`belief ${cited.beliefId} is missing`);
      continue;
    }
    if (record.scopeId !== scopeId) {
      staleBeliefIds.add(cited.beliefId);
      reasons.push(`belief ${cited.beliefId} moved out of scope ${scopeId}`);
      continue;
    }
    if (cited.contentHash.length > 0 && record.contentHash !== cited.contentHash) {
      staleBeliefIds.add(cited.beliefId);
      reasons.push(
        `belief ${cited.beliefId} content hash changed since compilation (${cited.contentHash.slice(0, 12)}… → ${record.contentHash.slice(0, 12)}…)`,
      );
      continue;
    }
    if (record.standing === "retracted" || record.standing === "superseded") {
      staleBeliefIds.add(cited.beliefId);
      reasons.push(`belief ${cited.beliefId} is ${record.standing}`);
      continue;
    }
    if (record.expiredAt !== undefined) {
      staleBeliefIds.add(cited.beliefId);
      reasons.push(`belief ${cited.beliefId} expired at ${record.expiredAt}`);
      continue;
    }
    if (record.standing === "contested" && cited.standing !== "contested") {
      contestedBeliefIds.add(cited.beliefId);
      reasons.push(
        `belief ${cited.beliefId} was ${cited.standing} at compile time and is contested now`,
      );
      continue;
    }
    const claimTombstone = engine.writeGateway.findTombstone(
      scopeId,
      normalizeClaimValueKey(record.claimKey, record.content),
    );
    if (claimTombstone) {
      staleBeliefIds.add(cited.beliefId);
      reasons.push(
        `belief ${cited.beliefId} is claim-tombstoned (${claimTombstone.reason})`,
      );
      continue;
    }
    if (record.content.length > 0) {
      const valueTombstone = engine.writeGateway.findTombstone(
        scopeId,
        normalizeValueKey(record.content),
      );
      if (valueTombstone) {
        staleBeliefIds.add(cited.beliefId);
        reasons.push(
          `belief ${cited.beliefId} value is tombstoned (${valueTombstone.reason})`,
        );
      }
    }
  }

  return {
    fresh:
      staleEvidenceIds.size === 0 &&
      staleBeliefIds.size === 0 &&
      contestedBeliefIds.size === 0,
    staleEvidenceIds: [...staleEvidenceIds].sort(),
    staleBeliefIds: [...staleBeliefIds].sort(),
    contestedBeliefIds: [...contestedBeliefIds].sort(),
    checkedEvidence: artifact.provenance.evidence.length,
    checkedBeliefs: artifact.provenance.beliefs.length,
    reasons,
  };
}
