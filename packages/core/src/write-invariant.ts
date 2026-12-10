/**
 * Deterministic write-path invariant (Wave 28, L4).
 *
 * MGMem (arXiv:2611.33174) and LongMemOS (arXiv:2612.04831) both make the same
 * architectural claim from opposite directions: the *write* path of an agent
 * memory system must be a pure function of evidence, because every generative
 * or network call on that path turns replay into re-invention. Two identical
 * extractions must produce two byte-identical memory layers, or "rebuild from
 * evidence" is no longer a verification, only a regeneration.
 *
 * This module is the enforcement surface for that claim. It is 100% pure,
 * deterministic TypeScript — no network, no LLM, no clock:
 *
 *  - {@link createThrowingModelGuards} hands a deterministic layer throwing
 *    `fetch`/`embed`/`embedBatch`/`complete` stubs. Wiring them into an
 *    extraction path means any generative escape hatch fails loudly with
 *    `write_invariant.generative_call_forbidden` instead of silently changing
 *    the bytes on disk.
 *  - {@link assertZeroGenerativeCalls} / {@link assertZeroGenerativeCallsAsync}
 *    wrap a whole function (including `globalThis.fetch`) so a unit or
 *    invariant test can prove a code path never reaches the network.
 *  - {@link replayKeyForClaim} is the idempotence key for one
 *    `(scope, claimKey, contentHash)` triple.
 *  - {@link buildSupersedesChain} derives a single supersedes link from the
 *    standing set, replaying to `noop_idempotent` and never duplicating links.
 *  - {@link validateSupersedesChain} rejects self-supersession, cycles,
 *    cross-scope edges, duplicate replay keys and dangling/forward pointers.
 *  - {@link computeDeterministicLayerHash} canonicalizes the whole derived
 *    layer (mentions, edges, supersedes) so `rebuildFromEvidence()` byte
 *    equality is a one-line assertion.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import { CortexError } from "./types.ts";

/** One supersedes link in the deterministic layer. */
export interface SupersedesLink {
  claimId: string;
  scopeId: string;
  claimKey: string;
  contentHash: string;
  supersedesClaimId?: string | null;
  recordedAt: number;
}

/** Result of validating a supersedes chain. */
export interface SupersedesValidationResult {
  valid: boolean;
  errors: string[];
  replayKeys: string[];
  headClaimIds: string[];
}

/** The deterministic (zero-generative) layer derived from evidence. */
export interface DeterministicLayerSnapshot {
  scopeId: string;
  mentions: ReadonlyArray<{
    evidenceId: string;
    sentenceIndex: number;
    startOffset: number;
    endOffset: number;
    entityId: string;
    mentionClass: string;
  }>;
  edges: ReadonlyArray<{ src: string; dst: string; kind: string; predicate?: string }>;
  supersedes: ReadonlyArray<{ claimId: string; supersedesClaimId: string }>;
}

/**
 * Throwing stubs for every generative escape hatch a deterministic layer might
 * reach for. Each call increments {@link ThrowingModelGuards.calls} and then
 * throws, so the first stray call is also measurable.
 */
export interface ThrowingModelGuards {
  fetch: typeof fetch;
  embed: (text: string) => Promise<Float32Array>;
  embedBatch: (texts: string[]) => Promise<Float32Array[]>;
  complete: (prompt: string) => Promise<string>;
  calls: number;
}

export const WRITE_INVARIANT_GENERATIVE_FORBIDDEN = "write_invariant.generative_call_forbidden";

function forbidden(label: string, kind: string, calls: number): never {
  throw new CortexError(
    WRITE_INVARIANT_GENERATIVE_FORBIDDEN,
    `generative ${kind}() called inside deterministic layer "${label}"`,
    { label, kind, calls },
  );
}

/**
 * Throwing `fetch`/`embed`/`embedBatch`/`complete` stubs for one deterministic
 * layer. Inject these into whatever extraction path is supposed to be pure:
 * a request or an embedding call then fails with
 * `write_invariant.generative_call_forbidden` instead of quietly changing the
 * bytes that `rebuildFromEvidence()` is supposed to reproduce.
 */
export function createThrowingModelGuards(label = "deterministic_layer"): ThrowingModelGuards {
  let calls = 0;
  const bump = (kind: string): never => {
    calls += 1;
    return forbidden(label, kind, calls);
  };
  return {
    get calls(): number {
      return calls;
    },
    fetch: ((..._args: Parameters<typeof fetch>) => bump("fetch")) as unknown as typeof fetch,
    embed: async (_text: string) => bump("embed"),
    embedBatch: async (_texts: string[]) => bump("embedBatch"),
    complete: async (_prompt: string) => bump("complete"),
  };
}

function guardedFetch(label: string, kind: string, counter: { calls: number }): typeof fetch {
  return ((..._args: Parameters<typeof fetch>) => {
    counter.calls += 1;
    return forbidden(label, kind, counter.calls);
  }) as unknown as typeof fetch;
}

/**
 * Run `fn` with `globalThis.fetch` replaced by a throwing guard, restoring the
 * original in `finally`. Use this around any deterministic layer (extraction,
 * supersedes building, rebuild) to *prove* it never touches the network.
 */
export function assertZeroGenerativeCalls<T>(label: string, fn: () => T): T {
  const original = globalThis.fetch;
  const counter = { calls: 0 };
  globalThis.fetch = guardedFetch(label, "fetch", counter);
  try {
    return fn();
  } finally {
    globalThis.fetch = original;
  }
}

/** Async variant of {@link assertZeroGenerativeCalls}. */
export async function assertZeroGenerativeCallsAsync<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const counter = { calls: 0 };
  globalThis.fetch = guardedFetch(label, "fetch", counter);
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * Deterministic idempotence key for one claim assertion.
 *
 * `claimKey` and `contentHash` are trimmed and case-folded so re-extracting the
 * same content with different incidental casing lands on the same key;
 * `scopeId` is compared verbatim (scopes are opaque ids, never free text).
 */
export function replayKeyForClaim(scopeId: string, claimKey: string, contentHash: string): string {
  return sha256Hex(
    `${scopeId}\u0000${claimKey.trim().toLowerCase()}\u0000${contentHash.trim().toLowerCase()}`,
  );
}

function normalizedClaimKey(claimKey: string): string {
  return claimKey.trim().toLowerCase();
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Derive the supersedes link for one incoming claim against the standing set.
 *
 * - `(scopeId, claimKey, contentHash)` already present -> `noop_idempotent`,
 *   returning the existing link unchanged. Replaying identical extraction is
 *   a no-op, so a supersedes chain can never grow duplicate links.
 * - otherwise the latest standing link for `(scopeId, claimKey)` (ordered by
 *   `recordedAt DESC, claimId ASC`, never the incoming claim itself) becomes
 *   the parent -> `supersede`.
 * - no standing link for the claim key -> `insert_fresh` with a `null` parent.
 *
 * Pure and total: the same inputs always produce the same link and replay key.
 */
export function buildSupersedesChain(
  existingStanding: readonly SupersedesLink[],
  incoming: Omit<SupersedesLink, "supersedesClaimId">,
): {
  action: "noop_idempotent" | "insert_fresh" | "supersede";
  link: SupersedesLink;
  replayKey: string;
} {
  const replayKey = replayKeyForClaim(incoming.scopeId, incoming.claimKey, incoming.contentHash);

  for (const existing of existingStanding) {
    if (
      replayKeyForClaim(existing.scopeId, existing.claimKey, existing.contentHash) === replayKey
    ) {
      return { action: "noop_idempotent", link: existing, replayKey };
    }
  }

  const claimKey = normalizedClaimKey(incoming.claimKey);
  const candidates = existingStanding
    .filter(
      (link) =>
        link.claimId !== incoming.claimId &&
        link.scopeId === incoming.scopeId &&
        normalizedClaimKey(link.claimKey) === claimKey,
    )
    .sort(
      (a, b) =>
        b.recordedAt - a.recordedAt ||
        compareStrings(a.claimId, b.claimId),
    );

  const latest = candidates[0];
  if (latest) {
    return {
      action: "supersede",
      link: { ...incoming, supersedesClaimId: latest.claimId },
      replayKey,
    };
  }
  return { action: "insert_fresh", link: { ...incoming, supersedesClaimId: null }, replayKey };
}

function findCycles(nextOf: ReadonlyMap<string, string>): string[][] {
  const cycles: string[][] = [];
  const reported = new Set<string>();
  for (const start of [...nextOf.keys()].sort(compareStrings)) {
    const path: string[] = [];
    let current: string | undefined = start;
    while (current !== undefined && !path.includes(current)) {
      path.push(current);
      current = nextOf.get(current);
    }
    if (current !== undefined) {
      const cycle = path.slice(path.indexOf(current));
      const key = [...cycle].sort(compareStrings).join("\u0000");
      if (!reported.has(key)) {
        reported.add(key);
        cycles.push(cycle);
      }
    }
  }
  return cycles;
}

/**
 * Validate a supersedes chain as a whole.
 *
 * Rejects, with one stable error string per violation:
 *
 *  - `self_supersession:<claimId>`
 *  - `duplicate_claim_id:<claimId>`
 *  - `cycle:<id>-><id>->...`
 *  - `cross_scope_supersession:<claimId>-><target>`
 *  - `claim_key_mismatch:<claimId>-><target>`
 *  - `missing_supersedes_target:<claimId>-><target>`
 *  - `supersedes_target_not_earlier:<claimId>-><target>`
 *  - `duplicate_replay_key:<replayKey>`
 *
 * `headClaimIds` lists, ascending, every claim in the set that no other claim
 * supersedes — i.e. the current standing head of each claim key.
 */
export function validateSupersedesChain(
  links: readonly SupersedesLink[],
): SupersedesValidationResult {
  const errors: string[] = [];
  const byId = new Map<string, SupersedesLink>();
  const idCounts = new Map<string, number>();

  for (const link of links) {
    idCounts.set(link.claimId, (idCounts.get(link.claimId) ?? 0) + 1);
    if (!byId.has(link.claimId)) byId.set(link.claimId, link);
  }
  for (const [claimId, count] of [...idCounts].sort(([a], [b]) => compareStrings(a, b))) {
    if (count > 1) errors.push(`duplicate_claim_id:${claimId}`);
  }

  const replayKeyCounts = new Map<string, number>();
  const replayKeys: string[] = [];
  for (const link of links) {
    const key = replayKeyForClaim(link.scopeId, link.claimKey, link.contentHash);
    replayKeys.push(key);
    replayKeyCounts.set(key, (replayKeyCounts.get(key) ?? 0) + 1);
  }
  replayKeys.sort(compareStrings);
  for (const [key, count] of [...replayKeyCounts].sort(([a], [b]) => compareStrings(a, b))) {
    if (count > 1) errors.push(`duplicate_replay_key:${key}`);
  }

  const nextOf = new Map<string, string>();
  for (const link of links) {
    const parent = link.supersedesClaimId;
    if (parent === undefined || parent === null || parent === "") continue;
    if (parent === link.claimId) {
      errors.push(`self_supersession:${link.claimId}`);
      continue;
    }
    nextOf.set(link.claimId, parent);

    const target = byId.get(parent);
    if (!target) {
      errors.push(`missing_supersedes_target:${link.claimId}->${parent}`);
      continue;
    }
    if (target.scopeId !== link.scopeId) {
      errors.push(`cross_scope_supersession:${link.claimId}->${parent}`);
    }
    if (normalizedClaimKey(target.claimKey) !== normalizedClaimKey(link.claimKey)) {
      errors.push(`claim_key_mismatch:${link.claimId}->${parent}`);
    }
    if (target.recordedAt > link.recordedAt) {
      errors.push(`supersedes_target_not_earlier:${link.claimId}->${parent}`);
    }
  }

  for (const cycle of findCycles(nextOf)) {
    errors.push(`cycle:${[...cycle].sort(compareStrings).join("->")}`);
  }

  const superseded = new Set<string>();
  for (const link of links) {
    const parent = link.supersedesClaimId;
    if (parent === undefined || parent === null) continue;
    if (parent === link.claimId) continue;
    if (byId.has(parent)) superseded.add(parent);
  }
  const headClaimIds = [...new Set(links.map((link) => link.claimId))]
    .filter((claimId) => !superseded.has(claimId))
    .sort(compareStrings);

  return { valid: errors.length === 0, errors, replayKeys, headClaimIds };
}

function compareMentions(
  a: DeterministicLayerSnapshot["mentions"][number],
  b: DeterministicLayerSnapshot["mentions"][number],
): number {
  return (
    compareStrings(a.evidenceId, b.evidenceId) ||
    a.sentenceIndex - b.sentenceIndex ||
    a.startOffset - b.startOffset ||
    a.endOffset - b.endOffset ||
    compareStrings(a.entityId, b.entityId) ||
    compareStrings(a.mentionClass, b.mentionClass)
  );
}

function compareEdges(
  a: DeterministicLayerSnapshot["edges"][number],
  b: DeterministicLayerSnapshot["edges"][number],
): number {
  return (
    compareStrings(a.src, b.src) ||
    compareStrings(a.dst, b.dst) ||
    compareStrings(a.kind, b.kind) ||
    compareStrings(a.predicate ?? "", b.predicate ?? "")
  );
}

function compareSupersedes(
  a: DeterministicLayerSnapshot["supersedes"][number],
  b: DeterministicLayerSnapshot["supersedes"][number],
): number {
  return compareStrings(a.claimId, b.claimId) || compareStrings(a.supersedesClaimId, b.supersedesClaimId);
}

/**
 * SHA-256 of the canonical, sorted deterministic layer.
 *
 * Mentions, edges and supersedes links are each sorted by their full tuple and
 * object keys are canonicalized, so array order in the input is irrelevant.
 * Any single changed field changes the hash — which is exactly what lets a test
 * assert `rebuildFromEvidence()` produced byte-identical output.
 */
export function computeDeterministicLayerHash(snapshot: DeterministicLayerSnapshot): string {
  const canonical = {
    scopeId: snapshot.scopeId,
    mentions: [...snapshot.mentions].sort(compareMentions).map((mention) => ({
      evidenceId: mention.evidenceId,
      sentenceIndex: mention.sentenceIndex,
      startOffset: mention.startOffset,
      endOffset: mention.endOffset,
      entityId: mention.entityId,
      mentionClass: mention.mentionClass,
    })),
    edges: [...snapshot.edges].sort(compareEdges).map((edge) => ({
      src: edge.src,
      dst: edge.dst,
      kind: edge.kind,
      predicate: edge.predicate,
    })),
    supersedes: [...snapshot.supersedes].sort(compareSupersedes).map((link) => ({
      claimId: link.claimId,
      supersedesClaimId: link.supersedesClaimId,
    })),
  };
  return sha256Hex(canonicalize(canonical));
}
