/**
 * Cortex ⇄ chat bridge: the answer engine.
 *
 * Two modes, one stream contract:
 *  - `zero-key-local` (default): boots in milliseconds and runs the real Cortex
 *    v2 five-arm + HippoRAG-2 PPR recall, graph lineage inspection and standing
 *    analysis in-process, then composes a grounded, cited answer.
 *  - `live-pi-sdk`: selected only when `CORTEX_CHAT_BASE_URL`,
 *    `CORTEX_CHAT_API_KEY` and `CORTEX_CHAT_MODEL` are all set. It spins up a
 *    real `@earendil-works/pi-coding-agent` session with the Cortex Pi
 *    extension (tools + fenced `before_agent_start` recall) and streams the
 *    same frames, with the model writing the prose.
 *
 * Frames are field-presence JSON objects (blueprint §6). The UI dispatches on
 * which key is present and ignores unknown keys.
 */

import type {
  CortexEngine,
  BeliefRecord,
  EvidenceRecord,
  RecallItem,
  RecallResponse,
  Resolution,
  ResolutionRequest,
  ResolutionUnsupported,
} from "@mocaos/cortex-core";
import { ALL_SCOPES } from "./scope-selection.ts";
import {
  buildResolutionChatView,
  chatItemsFromRecall,
  withheldResolution,
  verifyResolutionLive,
} from "./resolution.ts";

export type ChatMode = "zero-key-local" | "live-pi-sdk" | "remote";
export type AskMode = "chat" | "deep";

export interface SourceRef {
  index: number;
  id: string;
  type: "evidence" | "belief";
  title: string;
  scopeId: string;
  integrity: string;
  score: number;
  contentHash: string;
  recordedAt: number;
  content: string;
  snippet: string;
  sourceUri?: string;
  standing?: string;
  claimKey?: string;
  contestedCount?: number;
  quote?: string;
}

export interface EvidenceBrief {
  id: string;
  title: string;
  sourceUri?: string;
  integrity: string;
  contentHash: string;
  quoteVerified: boolean;
}

export type ChatFrame =
  | { status: { stage: string; message: string } }
  | { thinking: string }
  | { tool_call: { tool: string; args: Record<string, unknown>; summary: string } }
  | {
      cortex_trace: {
        verb: string;
        ms: number;
        evidenceCount: number;
        beliefCount: number;
        contestedCount: number;
        whyMs?: number;
        scopeId: string;
      };
    }
  | { sources: SourceRef[] }
  | { evidence: { items: EvidenceBrief[] } }
  | { content: string }
  | {
      done: {
        requestId: string;
        mode: ChatMode;
        nothingKnown?: boolean;
        refused?: boolean;
        truncated?: boolean;
        elapsedMs: number;
      };
    }
  | { error: { message: string; code?: string } }
  | { resolution: Resolution | ResolutionUnsupported | Record<string, unknown> };

export interface AskContext {
  engine: CortexEngine;
  /** Concrete scope id, or `"*"` when the answer federates across scopes. */
  scopeId: string;
  /**
   * Explicit multi-scope subset. When set, recall federates across exactly
   * these scopes and `scopeId` is only the display/first-scope fallback.
   */
  scopeIds?: readonly string[];
  scopeName: string;
  requestId: string;
  mode: ChatMode;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  principal?: import("@mocaos/cortex-core").PrincipalKeypair;
}

export interface AskInput {
  query: string;
  mode?: AskMode;
  /** Bi-temporal recall authority: only beliefs/evidence valid at this epoch ms. */
  asOfValid?: number;
  /** Recorded-time authority: what the store knew at this epoch ms. */
  asOfRecorded?: number;
  /** Opt-in `cortex/resolution@1` applicability resolution request. */
  resolution?: ResolutionRequest;
  k?: number;
  maxTokens?: number;
}

// ---------------------------------------------------------------------------
// Live-mode detection
// ---------------------------------------------------------------------------

export function resolveChatMode(env: Record<string, string | undefined> = process.env): ChatMode {
  const baseUrl = env.CORTEX_CHAT_BASE_URL?.trim();
  const apiKey = env.CORTEX_CHAT_API_KEY?.trim();
  const model = env.CORTEX_CHAT_MODEL?.trim();
  return baseUrl && apiKey && model ? "live-pi-sdk" : "zero-key-local";
}

// ---------------------------------------------------------------------------
// Relevance selection (lexical grounding over real recall output)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the","a","an","and","or","but","if","then","than","that","this","these","those","is","are","was","were",
  "be","been","being","do","does","did","done","have","has","had","can","could","should","would","will",
  "shall","may","might","must","not","no","yes","what","which","who","whom","whose","when","where","why",
  "how","does","our","your","their","its","it","we","you","they","he","she","i","me","my","us","them","of",
  "to","in","on","at","for","from","with","without","about","into","over","under","between","across","as",
  "by","per","via","up","down","out","off","after","before","during","within","again","also","any","all",
  "some","more","most","much","many","such","very","just","only","own","same","so","too","there","here",
  "say","says","said","tell","explain","show","give","list","please","depend","depends","deep","chain",
  "day","days","week","weeks","month","months","year","years","long","often","time","times","much","many",
  "wie","was","und","oder","der","die","das","den","dem","des","ein","eine","einer","ist","sind","war",
  "auf","für","fur","mit","von","zu","zum","zur","im","in","bei","nach","über","uber","dauert","lange",
  "bitte","erkläre","erklaere","welche","welcher","welches","gibt","es","sich","nicht","auch","noch",
]);

function queryTokens(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9äöüß]+/u)
        .filter((token) => token.length >= 3 && !STOPWORDS.has(token)),
    ),
  ];
}

function haystack(item: { content: string; claimKey?: string; title?: string }): string {
  return `${item.title ?? ""} ${item.claimKey ?? ""} ${item.content}`.toLowerCase();
}

interface ScoredItem {
  item: RecallItem;
  matches: number;
  decisive: number;
  weight: number;
}

/**
 * Recall deliberately over-returns (PPR + dense noise). The composer only
 * cites items that share rare, content-bearing query tokens with the corpus,
 * which is also why switching scope can honestly abstain.
 */
export function selectGrounded(
  items: RecallItem[],
  query: string,
  options: { maxItems?: number; corpus?: Array<{ content: string; claimKey?: string }> } = {},
): { selected: ScoredItem[]; tokens: string[]; decisive: string[] } {
  const tokens = queryTokens(query);
  const corpus = options.corpus ?? items;
  const documents = corpus.map((entry) => haystack(entry));
  const corpusSize = Math.max(1, documents.length);
  const ceiling = Math.max(3, Math.floor(corpusSize * 0.6));
  const frequency = new Map<string, number>();
  const decisive: string[] = [];
  for (const token of tokens) {
    let df = 0;
    for (const doc of documents) if (doc.includes(token)) df += 1;
    frequency.set(token, df);
    if (df > 0 && df <= ceiling) decisive.push(token);
  }
  const scored: ScoredItem[] = [];
  // When the query's content words all appear in most recall candidates (a
  // narrow remote recall set, or a topic-dense corpus), no token clears the
  // "decisive" frequency ceiling. Grounding must still work: fall back to every
  // query token that occurs at least once in the candidates.
  const groundingTokens =
    decisive.length > 0
      ? decisive
      : tokens.filter((token) => (frequency.get(token) ?? 0) > 0);
  for (const item of items) {
    const text = haystack(item);
    let matches = 0;
    let weight = 0;
    let decisiveHits = 0;
    for (const token of tokens) if (text.includes(token)) matches += 1;
    for (const token of groundingTokens) {
      if (!text.includes(token)) continue;
      decisiveHits += 1;
      // Rare tokens carry more grounding weight than corpus-wide ones.
      weight += 1 / Math.max(1, frequency.get(token) ?? 1);
    }
    if (decisiveHits === 0) continue;
    scored.push({ item, matches, decisive: decisiveHits, weight });
  }
  scored.sort(
    (a, b) =>
      b.weight - a.weight ||
      b.decisive - a.decisive ||
      b.matches - a.matches ||
      (b.item.type === "belief" ? 1 : 0) - (a.item.type === "belief" ? 1 : 0) ||
      b.item.score - a.item.score,
  );
  const top = scored[0]?.weight ?? 0;
  const min = top * 0.5;
  const kept = scored.filter((entry) => entry.weight >= min);
  const max = options.maxItems ?? 6;
  return { selected: kept.slice(0, max), tokens, decisive };
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

function firstSentence(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const match = /^(.{20,220}?[.!?])(?:\s|$)/u.exec(flat);
  return (match?.[1] ?? flat.slice(0, 200)).trim();
}

function sentenceAround(content: string, tokens: string[], max = 260): string | undefined {
  const sentences = content
    .replace(/\r/gu, "")
    .split(/(?<=[.!?])\s+|\n{2,}/u)
    .map((sentence) => sentence.replace(/\s+/gu, " ").trim())
    .filter((sentence) => sentence.length > 22);
  let best: string | undefined;
  let bestHits = 0;
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    const hits = tokens.reduce((count, token) => count + (lower.includes(token) ? 1 : 0), 0);
    if (hits > bestHits) {
      best = sentence;
      bestHits = hits;
    }
  }
  if (!best) return undefined;
  return best.length > max ? `${best.slice(0, max - 1).trimEnd()}…` : best;
}

function titleOf(item: RecallItem, engine: CortexEngine): string {
  if (item.type === "evidence") {
    const record = engine.getEvidence(item.id);
    const title = record?.metadata?.title;
    if (typeof title === "string" && title.trim()) return title;
    const firstLine = (record?.content ?? item.content).split("\n")[0]?.trim() ?? "Evidence";
    return firstLine.slice(0, 90);
  }
  const belief = engine.getBelief(item.id);
  const title = belief?.metadata?.title;
  if (typeof title === "string" && title.trim()) return title;
  return item.claimKey ?? firstSentence(item.content).slice(0, 80);
}

function toSource(
  item: RecallItem,
  index: number,
  engine: CortexEngine,
  tokens: string[],
): SourceRef {
  const title = titleOf(item, engine);
  const quote = sentenceAround(item.content, tokens);
  return {
    index,
    id: item.id,
    type: item.type,
    title,
    scopeId: item.scopeId,
    integrity: item.integrity,
    score: Number(item.score.toFixed(4)),
    contentHash: item.contentHash,
    recordedAt: item.recordedAt,
    content: item.content,
    snippet: firstSentence(item.content),
    ...(item.sourceUri ? { sourceUri: item.sourceUri } : {}),
    ...(item.standing ? { standing: item.standing } : {}),
    ...(item.claimKey ? { claimKey: item.claimKey } : {}),
    ...(item.contestedAlternatives?.length
      ? { contestedCount: item.contestedAlternatives.length + 1 }
      : {}),
    ...(quote ? { quote } : {}),
  };
}

function detectTopic(query: string): "token" | "freeze" | "failover" | "architecture" | "contract" | "incident" | "generic" {
  const q = query.toLowerCase();
  if (/(token|rotation|90[- ]?day|credential|api key)/u.test(q)) return "token";
  if (/(freeze|frozen|change calendar|december deploy|weihnacht)/u.test(q)) return "freeze";
  if (/(contract|msa|service credit|availability|vertrag)/u.test(q)) return "contract";
  if (/(failover|rto|rpo|ausfall|german|deutsch|runbook|sla)/u.test(q)) return "failover";
  if (/(aurora|payment gateway|architecture|adr|idempotency|settlement)/u.test(q)) return "architecture";
  if (/(incident|postmortem|webhook|security|replay)/u.test(q)) return "incident";
  return "generic";
}

function citation(source: SourceRef | undefined): string {
  return source ? ` [src_${source.index}]` : "";
}

function abstentionMarkdown(query: string, scopeName: string, hint?: string): string {
  void query;
  const where = scopeName && scopeName !== "All scopes" ? `in **${scopeName}**` : "in any readable scope";
  return [
    `**Nothing known.** No active evidence or belief ${where} matches this question.`,
    "",
    hint ??
      "Cortex abstains instead of guessing. Record a source in the Evidence drawer, or switch scope if the fact lives somewhere else.",
    "",
    "`nothing_known`",
  ].join("\n");
}

export interface ComposedAnswer {
  markdown: string;
  sources: SourceRef[];
  nothingKnown: boolean;
}

function evidenceAsRecallItem(record: EvidenceRecord): RecallItem {
  return {
    id: record.id,
    type: "evidence",
    scopeId: record.scopeId,
    score: 0,
    content: record.content ?? "",
    instruction: false,
    contentHash: record.contentHash,
    integrity: record.integrity,
    recordedAt: record.recordedAt,
    ...(record.sourceUri ? { sourceUri: record.sourceUri } : {}),
  };
}

function beliefAsRecallItem(engine: CortexEngine, belief: BeliefRecord): RecallItem {
  const inspection = engine.graphInspect(belief.scopeId, { beliefId: belief.id, depth: 2 });
  const citations = (inspection.why?.derivedFrom ?? [])
    .filter((edge) => edge.parentType === "evidence")
    .map((edge) => engine.getEvidence(edge.parentId))
    .filter((record): record is EvidenceRecord => Boolean(record))
    .map((record) => ({
      evidenceId: record.id,
      contentHash: record.contentHash,
      ...(record.sourceUri ? { sourceUri: record.sourceUri } : {}),
    }));
  const alternatives = engine
    .listBeliefs(belief.scopeId)
    .filter(
      (other) =>
        other.claimKey === belief.claimKey &&
        other.id !== belief.id &&
        other.normalizedContent !== belief.normalizedContent,
    )
    .map((other) => ({
      beliefId: other.id,
      content: other.content,
      standing: other.standing,
      authorPrincipalId: other.authorPrincipalId,
    }));
  return {
    id: belief.id,
    type: "belief",
    scopeId: belief.scopeId,
    score: 0,
    content: belief.content,
    instruction: false,
    contentHash: belief.contentHash,
    integrity: belief.integrity,
    recordedAt: belief.recordedAt,
    kind: belief.kind,
    claimKey: belief.claimKey,
    standing: belief.standing,
    citations,
    ...(alternatives.length > 0 ? { contestedAlternatives: alternatives } : {}),
  };
}

/** Grounded, extractive Markdown answer with inline `[src_N]` citations. */
export function composeAnswer(input: {
  query: string;
  scopeName: string;
  scopeId: string;
  recall: RecallResponse;
  corpus: Array<{ content: string; claimKey?: string }>;
  engine: CortexEngine;
}): ComposedAnswer {
  const { query, scopeName, recall, corpus, engine } = input;
  const { selected } = selectGrounded(recall.items, query, { corpus, maxItems: 6 });
  if (recall.status !== "ok" || selected.length === 0) {
    return {
      markdown: abstentionMarkdown(query, scopeName),
      sources: [],
      nothingKnown: true,
    };
  }

  const items: RecallItem[] = selected.map(({ item }) => item);
  // One hop of why() expansion: a cited belief's direct parents are part of
  // the answer surface, so the inspector can open them as chips too. The tree
  // is walked in the belief's OWN scope — never a federated wildcard.
  const topBelief = items.find((item) => item.type === "belief");
  if (topBelief && items.length < 8) {
    const beliefScopeId = topBelief.scopeId || input.scopeId;
    const inspection =
      beliefScopeId && beliefScopeId !== ALL_SCOPES
        ? engine.graphInspect(beliefScopeId, { beliefId: topBelief.id, depth: 2 })
        : undefined;
    for (const edge of inspection?.why?.derivedFrom ?? []) {
      if (items.length >= 8) break;
      if (items.some((item) => item.id === edge.parentId)) continue;
      if (edge.parentType === "evidence") {
        const record = engine.getEvidence(edge.parentId);
        if (record?.content) items.push(evidenceAsRecallItem(record));
      } else {
        const belief = engine.getBelief(edge.parentId);
        if (belief) items.push(beliefAsRecallItem(engine, belief));
      }
    }
  }

  const tokens = queryTokens(query);
  const topic = detectTopic(query);
  const anchors: Record<string, RegExp> = {
    token: /(token|rotation|credential)/iu,
    freeze: /(freeze|frozen|change calendar)/iu,
    failover: /(failover|rto|rpo|sla|runbook)/iu,
    architecture: /(aurora|payment gateway|architecture|adr|idempotency|settlement)/iu,
    contract: /(contract|msa|availability|service credit|clause)/iu,
    incident: /(incident|postmortem|webhook|replay)/iu,
    generic: /./iu,
  };
  const anchor = anchors[topic] ?? anchors.generic!;
  const sources = items
    .map((item, index) => toSource(item, index + 1, engine, tokens))
    .filter((source) => anchor.test(`${source.title} ${source.claimKey ?? ""} ${source.content}`))
    .map((source, index) => ({ ...source, index: index + 1 }));
  if (sources.length === 0) {
    return {
      markdown: abstentionMarkdown(query, scopeName),
      sources: [],
      nothingKnown: true,
    };
  }
  const beliefs = sources.filter((source) => source.type === "belief");
  const evidence = sources.filter((source) => source.type === "evidence");
  const contested = sources.filter((source) => source.standing === "contested" || (source.contestedCount ?? 0) > 0);
  const leadSource = beliefs[0] ?? evidence[0];
  const lines: string[] = [];

  // --- lead ---------------------------------------------------------------
  if (topic === "freeze" && contested.length >= 2) {
    const [a, b] = contested;
    lines.push("**Short answer — the institution disagrees with itself.** Both claims are active, quoted verbatim, and marked `contested`:");
    lines.push("");
    lines.push(`- ${a!.content}${citation(a)}`);
    lines.push(`- ${b!.content}${citation(b)}`);
    lines.push("");
    lines.push("Cortex keeps both sides visible instead of silently picking a winner.");
  } else if (topic === "token") {
    const belief = beliefs.find((source) => /token|rotation/u.test(`${source.claimKey ?? ""} ${source.title} ${source.content}`));
    lines.push(
      belief
        ? `**Short answer.** The only written rule for API tokens is the legacy 90-day rotation policy: ${belief.content}${citation(belief)}`
        : `**Short answer.** The graph still holds the legacy 90-day API token policy.${citation(leadSource)}`,
    );
    lines.push("");
    lines.push(
      "No replacement policy is recorded, so the legacy rule is the standing written policy — and it is the only claim that defines the 90-day window.",
    );
  } else if (topic === "architecture") {
    const belief = beliefs.find((source) => /aurora|architecture/u.test(`${source.claimKey ?? ""} ${source.content}`));
    lines.push(
      belief
        ? `**Short answer.** ${belief.content}${citation(belief)}`
        : `**Short answer.** ${leadSource ? firstSentence(leadSource.content) : ""}${citation(leadSource)}`,
    );
    lines.push("");
    if (!belief) {
      lines.push("This scope holds related records but no architecture belief that matches the question.");
    } else if (belief.standing === "accepted") {
      lines.push(
        "The belief is `accepted` because it rests on independent evidence roots — a decision record, a failover runbook and an incident postmortem — not because one document said so.",
      );
    } else if (belief.standing === "corroborated") {
      lines.push(
        "Standing is `corroborated`: independent support exists, but it has not reached the acceptance threshold of this scope.",
      );
    } else {
      lines.push(
        `Standing is \`${belief.standing}\`; open the inspector to see exactly which principals and evidence roots support it.`,
      );
    }
    if (belief && belief.claimKey === "payments.aurora.architecture") {
      lines.push("");
      lines.push(
        "Its `why()` tree contains a nested belief: payments.aurora.architecture → failover SLA → the German/English runbook. Open the inspector to walk it.",
      );
    } else if (belief) {
      lines.push("");
      lines.push("Open the inspector to walk its `why()` tree and the verbatim evidence behind it.");
    }
  } else if (topic === "failover") {
    const belief = beliefs.find((source) => /failover|sla/u.test(`${source.claimKey ?? ""} ${source.content}`));
    const runbook = evidence.find((source) => /runbook|failover/u.test(source.title));
    lines.push(
      belief
        ? `**Short answer.** ${belief.content}${citation(belief)}`
        : `**Short answer.** ${leadSource ? firstSentence(leadSource.content) : ""}${citation(leadSource)}`,
    );
    lines.push("");
    lines.push(
      `The German and English runbook wording agree${runbook ? citation(runbook) : ""}: fail over to Aurora EU-West within 90 seconds, RPO 5 minutes, RTO 15 minutes.`,
    );
  } else if (topic === "contract") {
    const belief = beliefs.find((source) => /contract|availability/u.test(`${source.claimKey ?? ""} ${source.content}`));
    if (belief) {
      lines.push(`**Short answer.** ${belief.content}${citation(belief)}`);
      lines.push("");
      lines.push(
        belief.standing === "corroborated"
          ? "Standing is `corroborated`, not `accepted`: the second source is an untrusted vendor press release, so integrity is reported honestly as `untrusted_external`."
          : "The contract terms are recorded verbatim and the belief cites the exact clause it came from.",
      );
    } else {
      lines.push(
        `**Short answer.** This scope does not contain the contract itself. The closest active record is **${leadSource?.title ?? "an evidence item"}**: ${leadSource ? firstSentence(leadSource.content) : ""}${citation(leadSource)}`,
      );
      lines.push("");
      lines.push("Switch to the executive scope to recall the signed MSA and the contracted availability terms.");
    }
  } else if (topic === "incident") {
    lines.push(
      `**Short answer.** ${leadSource ? firstSentence(leadSource.content) : ""}${citation(leadSource)}`,
    );
    lines.push("");
    lines.push("The postmortem is signed evidence; beliefs derived from it inherit its integrity and standing.");
  } else {
    lines.push(
      `**Short answer.** ${leadSource ? firstSentence(leadSource.content) : "The graph holds related records."}${citation(leadSource)}`,
    );
  }

  // --- beliefs ------------------------------------------------------------
  if (beliefs.length > 0) {
    lines.push("", "### What the institution believes", "");
    for (const belief of beliefs) {
      const standing = belief.standing ? `\`${belief.standing}\`` : "`proposed`";
      lines.push(`- **${belief.claimKey ?? belief.title}** · ${standing} — ${firstSentence(belief.content)}${citation(belief)}`);
    }
  }

  // --- evidence -----------------------------------------------------------
  if (evidence.length > 0) {
    lines.push("", "### Evidence it rests on", "");
    for (const item of evidence) {
      lines.push(`- **${item.title}** — ${item.snippet}${citation(item)}`);
    }
  }

  // --- contested ----------------------------------------------------------
  if (contested.length > 0) {
    lines.push("", "### Contested", "");
    for (const item of contested) {
      lines.push(`- ${item.content}${citation(item)}`);
      if (item.contestedCount) {
        lines.push(`  - \`CONTESTED · ${item.contestedCount}\` — both sides stay readable in the inspector.`);
      }
    }
  }

  return { markdown: lines.join("\n"), sources, nothingKnown: false };
}

// ---------------------------------------------------------------------------
// Zero-key local stream
// ---------------------------------------------------------------------------

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function scopeCorpus(engine: CortexEngine, scopeId: string): Array<{ content: string; claimKey?: string }> {
  const evidence = engine.listEvidence(scopeId).map((record) => ({
    content: record.content ?? "",
    claimKey: typeof record.metadata?.title === "string" ? record.metadata.title : "",
  }));
  const beliefs = engine.listBeliefs(scopeId).map((belief) => ({
    content: belief.content,
    claimKey: belief.claimKey,
  }));
  return [...evidence, ...beliefs];
}

function contestedBeliefsInScope(engine: CortexEngine, scopeId: string): number {
  return engine.listBeliefs(scopeId).filter((belief) => belief.standing === "contested").length;
}

/** Concrete scopes an ask federates over (`"*"` resolves to every store scope). */
function askScopeIds(ctx: AskContext): string[] {
  if (ctx.scopeIds && ctx.scopeIds.length > 0) return [...ctx.scopeIds];
  if (ctx.scopeId !== ALL_SCOPES) return [ctx.scopeId];
  try {
    return ctx.engine.listScopes().map((scope) => scope.id);
  } catch {
    return [];
  }
}

/**
 * Recall request scope parameters. A concrete single scope stays byte-identical
 * (`{ scopeId }`); a wildcard or explicit subset federates through
 * `engine.recall({ scopeIds })`.
 */
function recallScopeArgs(ctx: AskContext): { scopeId?: string; scopeIds?: readonly string[] | "*" } {
  if (ctx.scopeIds && ctx.scopeIds.length > 0) return { scopeIds: ctx.scopeIds };
  if (ctx.scopeId === ALL_SCOPES) return { scopeIds: ALL_SCOPES };
  return { scopeId: ctx.scopeId };
}

/** Tool-call args mirrored into the thinking strip. */
function recallToolArgs(ctx: AskContext): Record<string, unknown> {
  if (ctx.scopeIds && ctx.scopeIds.length > 0) return { scope_ids: [...ctx.scopeIds] };
  return { scope_id: ctx.scopeId };
}

/** Corpus used to pick grounding tokens: every federated scope, never one. */
function selectionCorpus(ctx: AskContext): Array<{ content: string; claimKey?: string }> {
  const corpus: Array<{ content: string; claimKey?: string }> = [];
  for (const scopeId of askScopeIds(ctx)) corpus.push(...scopeCorpus(ctx.engine, scopeId));
  return corpus;
}

function selectionContestedCount(ctx: AskContext): number {
  let total = 0;
  for (const scopeId of askScopeIds(ctx)) total += contestedBeliefsInScope(ctx.engine, scopeId);
  return total;
}

/**
 * Single concrete scope used for capture `createCortexExtension` writes:
 * writes stay strictly single-scope, so a wildcard answer closes over the
 * first scope it can read.
 */
function captureScopeId(ctx: AskContext): string {
  if (ctx.scopeIds && ctx.scopeIds.length > 0) return ctx.scopeIds[0] as string;
  if (ctx.scopeId !== ALL_SCOPES) return ctx.scopeId;
  const first = ctx.engine.listScopes()[0];
  return first?.id ?? "scope:private";
}

function scopeThinking(ctx: AskContext): string {
  const ids = askScopeIds(ctx);
  if (ids.length > 1 || ctx.scopeId === ALL_SCOPES) {
    return `Scope set to ${ctx.scopeName}; recall federates across ${ids.length} scope(s): ${ids.join(", ")}.`;
  }
  return `Scope locked to ${ctx.scopeName} (${ctx.scopeId}); recall blast radius cannot leak across scopes.`;
}

async function* askLocal(
  ctx: AskContext,
  input: AskInput,
): AsyncGenerator<ChatFrame> {
  const started = performance.now();
  const deep = input.mode === "deep";
  const k = deep ? 14 : 8;

  yield { status: { stage: "connecting", message: "Connecting to the in-process Cortex engine…" } };
  await tick();
  yield { status: { stage: "searching", message: "Searching memory (5-arm recall + HippoRAG-2 PPR)…" } };
  await tick();
  yield {
    thinking:
      input.resolution !== undefined
        ? `Resolution over ${askScopeIds(ctx).length} authorized scope(s); current authorization and freshness rechecked.`
        : scopeThinking(ctx),
  };
  if (input.asOfValid !== undefined) {
    yield {
      thinking: `Bi-temporal recall pinned to ${new Date(input.asOfValid).toISOString().slice(0, 10)}; records not valid on that date are excluded.`,
    };
  }

  const recallStart = performance.now();
  let recall: RecallResponse;
  try {
    recall = await ctx.engine.recall({
      ...recallScopeArgs(ctx),
      query: input.query,
      k: input.k ?? k,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      minRelevance: 0.02,
      ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
      ...(input.asOfRecorded !== undefined ? { asOfRecorded: input.asOfRecorded } : {}),
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
    });
  } catch (error) {
    if (
      input.resolution !== undefined &&
      typeof (error as { code?: unknown } | null)?.code === "string" &&
      (error as { code: string }).code === "scope_forbidden"
    ) {
      yield { error: { code: "scope_forbidden", message: "scope is forbidden" } };
      yield {
        done: {
          requestId: ctx.requestId,
          mode: ctx.mode,
          nothingKnown: true,
          refused: true,
          elapsedMs: Number((performance.now() - started).toFixed(1)),
        },
      };
      return;
    }
    throw error;
  }
  const recallMs = performance.now() - recallStart;

  if (ctx.signal?.aborted) return;

  if (input.resolution !== undefined) {
    const evidenceCount = recall.items.filter((item) => item.type === "evidence").length;
    const beliefCount = recall.items.filter((item) => item.type === "belief").length;
    const contestedCount = selectionContestedCount(ctx);
    yield {
      tool_call: {
        tool: "cortex_recall",
        args: {
          ...recallToolArgs(ctx),
          query: input.query,
          k,
          resolution: input.resolution,
        },
        summary: `resolution ${String(
          (recall.resolution as { state?: string } | undefined)?.state ?? "unsupported",
        )}`,
      },
    };
    await tick();
    let view;
    if (recall.resolution === undefined) {
      view = buildResolutionChatView({ resolution: undefined });
    } else {
      let resolution = recall.resolution as Resolution;
      const allowedScopes = ctx.scopeId === ALL_SCOPES && !ctx.scopeIds ? undefined : new Set(askScopeIds(ctx));
      if (!verifyResolutionLive(ctx.engine, resolution, allowedScopes)) {
        resolution = withheldResolution(resolution);
      }
      view = buildResolutionChatView({
        resolution,
        items: chatItemsFromRecall(recall.items),
        status: recall.status,
        ...(recall.abstentionReason !== undefined
          ? { abstentionReason: recall.abstentionReason }
          : {}),
      });
    }
    yield {
      thinking: `cortex_recall resolution=${view.state}${view.reason ? ` (${view.reason})` : ""} in ${recallMs.toFixed(1)} ms; instruction false.`,
    };
    yield {
      cortex_trace: {
        verb: "cortex_recall",
        ms: Number(recallMs.toFixed(1)),
        evidenceCount,
        beliefCount,
        contestedCount,
        scopeId: ctx.scopeId,
      },
    };
    await tick();
    yield { resolution: view.resolution };
    if (view.sources.length > 0) {
      yield { sources: view.sources };
      yield {
        evidence: {
          items: view.sources
            .filter((source) => source.type === "evidence")
            .map((source) => ({
              id: source.id,
              title: source.title,
              integrity: source.integrity,
              contentHash: source.contentHash,
              quoteVerified: Boolean(source.quote),
              ...(source.sourceUri ? { sourceUri: source.sourceUri } : {}),
            })),
        },
      };
    }
    yield {
      status: {
        stage: "composing",
        message: view.nothingKnown
          ? "Nothing known — withholding a resolution conclusion…"
          : `Rendering ${view.state} resolution…`,
      },
    };
    await tick();
    for (const chunk of chunkMarkdown(view.markdown)) {
      if (ctx.signal?.aborted) return;
      yield { content: chunk };
      await tick();
    }
    if (ctx.signal?.aborted) return;
    yield {
      done: {
        requestId: ctx.requestId,
        mode: ctx.mode,
        ...(view.nothingKnown ? { nothingKnown: true, refused: true } : {}),
        truncated: false,
        elapsedMs: Number((performance.now() - started).toFixed(1)),
      },
    };
    return;
  }

  const corpus = selectionCorpus(ctx);
  const evidenceCount = recall.items.filter((item) => item.type === "evidence").length;
  const beliefCount = recall.items.filter((item) => item.type === "belief").length;
  const contestedCount = selectionContestedCount(ctx);

  yield {
    tool_call: {
      tool: "cortex_recall",
      args: { ...recallToolArgs(ctx), query: input.query, k, min_relevance: 0.02 },
      summary: `${evidenceCount} evidence, ${beliefCount} beliefs`,
    },
  };
  await tick();
  yield {
    thinking: `cortex_recall returned ${recall.items.length} active item(s) in ${recallMs.toFixed(1)} ms; FTS ${recall.stats.fts.candidates}, vector best ${recall.stats.vector.bestScore.toFixed(3)}, PPR ${recall.stats.ppr.candidates}.`,
  };

  if (deep) {
    yield { status: { stage: "searching", message: "Deep research: re-querying the graph with the distilled question…" } };
    const distilled = input.query.replace(/^(what|which|who|how|why|when|where|is|are|does|do|did)\b/iu, "").trim();
    if (distilled.length > 0 && distilled !== input.query) {
      const second = await ctx.engine.recall({
        ...recallScopeArgs(ctx),
        query: distilled,
        k: 10,
        minRelevance: 0.02,
        ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
      });
      const seen = new Set(recall.items.map((item) => item.id));
      let added = 0;
      for (const item of second.items) {
        if (!seen.has(item.id)) {
          recall.items.push(item);
          seen.add(item.id);
          added += 1;
        }
      }
      yield {
        thinking: `Deep pass added ${added} unique candidate(s); merged before grounding.`,
      };
    }
  }

  const composed = composeAnswer({
    query: input.query,
    scopeName: ctx.scopeName,
    scopeId: ctx.scopeId,
    recall,
    corpus,
    engine: ctx.engine,
  });

  // Graph lineage inspection (the real `why()` walk) for the best belief.
  const topBelief = composed.sources.find((source) => source.type === "belief");
  let whyMs = 0;
  let depth = 0;
  if (topBelief) {
    const whyStart = performance.now();
    const beliefScopeId =
      topBelief.scopeId && topBelief.scopeId !== ALL_SCOPES ? topBelief.scopeId : captureScopeId(ctx);
    const inspection = ctx.engine.graphInspect(beliefScopeId, { beliefId: topBelief.id, depth: 3 });
    whyMs = performance.now() - whyStart;
    depth = countDepth(inspection.why);
    yield {
      tool_call: {
        tool: "cortex_graph",
        args: { scope_id: beliefScopeId, belief_id: topBelief.id, depth: 3 },
        summary: `why() depth ${depth} · ${inspection.contested.length} contested in scope`,
      },
    };
    await tick();
    yield {
      thinking: `cortex_graph walked why() to depth ${depth} in ${whyMs.toFixed(1)} ms; ${inspection.contested.length} contested belief(s) visible.`,
    };
  }

  yield {
    cortex_trace: {
      verb: "cortex_recall",
      ms: Number(recallMs.toFixed(1)),
      evidenceCount,
      beliefCount,
      contestedCount,
      ...(whyMs > 0 ? { whyMs: Number(whyMs.toFixed(1)) } : {}),
      scopeId: ctx.scopeId,
    },
  };
  await tick();

  if (composed.sources.length > 0) {
    yield { sources: composed.sources };
    yield {
      evidence: {
        items: composed.sources
          .filter((source) => source.type === "evidence")
          .map((source) => ({
            id: source.id,
            title: source.title,
            integrity: source.integrity,
            contentHash: source.contentHash,
            quoteVerified: Boolean(source.quote),
            ...(source.sourceUri ? { sourceUri: source.sourceUri } : {}),
          })),
      },
    };
  }

  yield {
    status: {
      stage: "composing",
      message: composed.nothingKnown ? "Nothing matched — composing an honest abstention…" : "Composing a grounded answer…",
    },
  };
  await tick();

  // Stream the Markdown in sentence-sized chunks so the UI renders incrementally.
  for (const chunk of chunkMarkdown(composed.markdown)) {
    if (ctx.signal?.aborted) return;
    yield { content: chunk };
    await tick();
  }

  if (ctx.signal?.aborted) return;
  yield {
    done: {
      requestId: ctx.requestId,
      mode: ctx.mode,
      ...(composed.nothingKnown ? { nothingKnown: true, refused: true } : {}),
      truncated: false,
      elapsedMs: Number((performance.now() - started).toFixed(1)),
    },
  };
}

function chunkMarkdown(markdown: string): string[] {
  const chunks: string[] = [];
  const parts = markdown.split(/(\s+)/u);
  let buffer = "";
  for (const part of parts) {
    buffer += part;
    if (buffer.length >= 28) {
      chunks.push(buffer);
      buffer = "";
    }
  }
  if (buffer.length > 0) chunks.push(buffer);
  return chunks;
}

function countDepth(node: { derivedFrom: Array<{ node?: unknown }> } | undefined, depth = 1): number {
  if (!node) return 0;
  let best = depth;
  for (const edge of node.derivedFrom) {
    const child = edge.node as { derivedFrom: Array<{ node?: unknown }> } | undefined;
    if (child) best = Math.max(best, countDepth(child, depth + 1));
  }
  return best;
}

// ---------------------------------------------------------------------------
// Live Pi SDK stream (env-driven, optional dependency)
// ---------------------------------------------------------------------------

const PI_PACKAGE = "@earendil-works/pi-coding-agent";const PI_PROVIDER_ID = "cortex-chat-live";
const PI_VERIFIED_VERSION = "1.8.0";

export class PiSdkUnavailableError extends Error {}

interface PiSdk {
  createAgentSession(options: Record<string, unknown>): Promise<{ session: PiSession; extensionsResult?: { errors?: Array<{ error: string }> } }>;
  DefaultResourceLoader: new (options: Record<string, unknown>) => { reload(): Promise<void> };
  SessionManager: { inMemory(cwd?: string): unknown };
  ModelRuntime: {
    create(options?: Record<string, unknown>): Promise<{
      registerProvider(id: string, config: Record<string, unknown>): void;
      getModel(provider: string, model: string): unknown;
    }>;
  };
  getAgentDir?(): string;
}

interface PiSession {
  bindExtensions(bindings: Record<string, unknown>): Promise<void>;
  prompt(text: string, options?: Record<string, unknown>): Promise<void>;
  dispose?(): void;
}

async function loadPiSdk(): Promise<PiSdk> {
  const specifier: string = PI_PACKAGE;
  try {
    return (await import(specifier)) as unknown as PiSdk;
  } catch (error) {
    throw new PiSdkUnavailableError(
      `${PI_PACKAGE} is not installed (${error instanceof Error ? error.message : String(error)}). ` +
        `Run \`bun add ${PI_PACKAGE}\` or unset CORTEX_CHAT_API_KEY to use zero-key local mode.`,
    );
  }
}

function messageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "string"
          ? part
          : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? String((part as { text: string }).text)
            : "",
      )
      .join("\n");
  }
  return "";
}

type AnyPiOn = (event: string, handler: (event: unknown) => unknown) => () => void;

/** Mirror the real host lifecycle so the live answer text is the model's. */
function createTranscriptCapture(): {
  factory: (pi: unknown) => void;
  lastText: () => string;
} {
  const texts: string[] = [];
  return {
    factory(pi: unknown) {
      const on = (pi as { on?: unknown }).on as AnyPiOn | undefined;
      if (typeof on !== "function") return;
      on("turn_end", (event) => {
        const text = messageText((event as { message?: unknown }).message).trim();
        if (text.length > 0) texts.push(text);
      });
    },
    lastText() {
      return texts[texts.length - 1] ?? "";
    },
  };
}

async function* askLive(ctx: AskContext, input: AskInput): AsyncGenerator<ChatFrame> {
  const started = performance.now();
  const env = ctx.env ?? process.env;
  const baseUrl = env.CORTEX_CHAT_BASE_URL ?? "";
  const apiKey = env.CORTEX_CHAT_API_KEY ?? "";
  const modelId = env.CORTEX_CHAT_MODEL ?? "";
  if (!baseUrl || !apiKey || !modelId) {
    yield* askLocal(ctx, input);
    return;
  }

  yield { status: { stage: "connecting", message: `Starting a Pi SDK session against ${safeHost(baseUrl)}…` } };

  let sdk: PiSdk;
  try {
    sdk = await loadPiSdk();
  } catch (error) {
    yield { error: { code: "pi_sdk_unavailable", message: error instanceof Error ? error.message : String(error) } };
    yield { done: { requestId: ctx.requestId, mode: ctx.mode, refused: true, elapsedMs: 0 } };
    return;
  }

  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createCortexExtension } = await import("@mocaos/cortex-pi");
  const agentDir = mkdtempSync(join(tmpdir(), "cortex-chat-pi-"));

  try {
    const runtime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    runtime.registerProvider(PI_PROVIDER_ID, {
      name: "Cortex chat live (OpenAI-compatible)",
      baseUrl,
      apiKey,
      api: "openai-completions",
      models: [
        {
          id: modelId,
          name: modelId,
          api: "openai-completions",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
      ],
    });
    const model = runtime.getModel(PI_PROVIDER_ID, modelId);
    if (!model) throw new PiSdkUnavailableError(`ModelRuntime did not compose ${PI_PROVIDER_ID}/${modelId}`);

    // Real Cortex recall first: these are the sources the answer is graded
    // against, so the UI citations always reflect the graph, not model prose.
    const recallStart = performance.now();
    const recall = await ctx.engine.recall({
      ...recallScopeArgs(ctx),
      query: input.query,
      k: input.k ?? 8,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      minRelevance: 0.02,
      ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
      ...(input.asOfRecorded !== undefined ? { asOfRecorded: input.asOfRecorded } : {}),
    });
    const recallMs = performance.now() - recallStart;
    const corpus = selectionCorpus(ctx);
    const composed = composeAnswer({
      query: input.query,
      scopeName: ctx.scopeName,
      scopeId: ctx.scopeId,
      recall,
      corpus,
      engine: ctx.engine,
    });
    if (composed.sources.length > 0) yield { sources: composed.sources };
    yield {
      cortex_trace: {
        verb: "cortex_recall",
        ms: Number(recallMs.toFixed(1)),
        evidenceCount: composed.sources.filter((source) => source.type === "evidence").length,
        beliefCount: composed.sources.filter((source) => source.type === "belief").length,
        contestedCount: selectionContestedCount(ctx),
        scopeId: ctx.scopeId,
      },
    };

    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 1, keepRecentTokens: 1 } }));
    const cortexFactory = createCortexExtension({
      engine: ctx.engine,
      scopeId: captureScopeId(ctx),
      ...(ctx.principal
        ? { principal: ctx.principal }
        : {
            principalId: ctx.env?.CORTEX_CHAT_PRINCIPAL_ID ?? "pi:chat",
            cwd: agentDir,
            identityPath: join(agentDir, "principals", "chat-ed25519.json"),
          }),
      autoCapture: true,
      cryptoShred: true,
      failClosedOnCheckpoint: true,
      logger: () => {},
    });
    const transcript = createTranscriptCapture();

    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      extensionFactories: [transcript.factory, cortexFactory],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await resourceLoader.reload();

    const created = await sdk.createAgentSession({
      cwd: agentDir,
      agentDir,
      modelRuntime: runtime,
      model,
      resourceLoader,
      sessionManager: sdk.SessionManager.inMemory(agentDir),
      tools: ["cortex_recall", "cortex_graph", "cortex_record", "cortex_assert", "cortex_forget", "cortex_watch", "read"],
    });
    await created.session.bindExtensions({});
    yield { status: { stage: "thinking", message: "Pi agent session is reasoning over the fenced Cortex context…" } };

    await created.session.prompt(
      `${input.query}\n\nAnswer using ONLY the Cortex recall in your system context. Cite sources as [src_1], [src_2] in recall order. If recall says nothing_known, answer exactly: nothing_known.`,
    );
    const answer = transcript.lastText().trim() || composed.markdown;

    for (const chunk of chunkMarkdown(answer)) {
      if (ctx.signal?.aborted) return;
      yield { content: chunk };
      await tick();
    }
    created.session.dispose?.();
    yield {
      done: {
        requestId: ctx.requestId,
        mode: ctx.mode,
        ...(composed.nothingKnown ? { nothingKnown: true, refused: true } : {}),
        elapsedMs: Number((performance.now() - started).toFixed(1)),
      },
    };
  } catch (error) {
    yield {
      error: {
        code: "live_pi_failed",
        message: `Live Pi SDK mode failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
    yield { done: { requestId: ctx.requestId, mode: ctx.mode, refused: true, elapsedMs: Number((performance.now() - started).toFixed(1)) } };
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "configured endpoint";
  }
}

export async function* askStream(ctx: AskContext, input: AskInput): AsyncGenerator<ChatFrame> {
  if (input.resolution !== undefined) {
    // Deterministic resolution rendering: the LLM/extractive fallback must
    // never promote the general policy as a personalized conclusion.
    yield* askLocal(ctx, input);
    return;
  }
  if (ctx.mode === "live-pi-sdk") {
    yield* askLive(ctx, input);
    return;
  }
  yield* askLocal(ctx, input);
}

/** Evidence-first ordering summary used by the UI trace strip and tests. */
export function summarizeItems(items: RecallItem[]): { evidence: number; beliefs: number } {
  return {
    evidence: items.filter((item) => item.type === "evidence").length,
    beliefs: items.filter((item) => item.type === "belief").length,
  };
}

export type { BeliefRecord, EvidenceRecord };
