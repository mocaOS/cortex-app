/**
 * Durable-by-default profile facade.
 *
 * `openCortexProfile("my-project")` opens a real SQLite file at
 * `~/.cortex/profiles/my-project.db`, auto-creates the deterministic
 * `scope:profile:my-project` scope and hands back the four-verb memory surface
 * (`remember`, `ingest`, `recall`, `forget`) plus `list`.
 *
 * The facade is a thin translation layer, never a second write path: evidence
 * still goes through `record()`, beliefs through `assert()`, deletion through
 * `forget()` — so `WriteGateway`, Ed25519 signing, value-keyed tombstones and
 * the `forget` cascade all keep their guarantees. `remember()` accepts no
 * `assertedBy` and no `integrity`, so a caller cannot forge a principal or a
 * trust level.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { CortexError, sha256Hex } from "./types.ts";
import { normalizeSdkRecallProof } from "./p75-sdk-proof.ts";
import { normalizeRecallRestrictionFields } from "./recall-restrictions.ts";
import type {
  BeliefRecord,
  CortexClientInterface,
  CortexProfile,
  ForgetResult,
  ProfileForgetTarget,
  ProfileIngestMessage,
  ProfileIngestOptions,
  ProfileIngestResult,
  ProfileListOptions,
  ProfileOptions,
  ProfileRecallOptions,
  ProfileRecallResult,
  ProfileRememberOptions,
  ProfileRememberResult,
  RecallInput,
  ScopeDocumentsResult,
} from "./types.ts";

/** Default directory for profile databases: `~/.cortex/profiles`. */
export const DEFAULT_PROFILE_BASE_DIR = join(homedir(), ".cortex", "profiles");

/** Ergonomic profile recall presets; explicit `k`/`maxTokens`/`rerank` win. */
export const PROFILE_RECALL_BUDGETS = {
  low: { k: 4, maxTokens: 1024, rerank: false },
  mid: { k: 8, maxTokens: 4096, rerank: true },
  high: { k: 16, maxTokens: 8192, rerank: true },
} as const satisfies Record<
  "low" | "mid" | "high",
  { k: number; maxTokens: number; rerank: boolean }
>;

/** Prefix every profile scope id starts with. */
export const PROFILE_SCOPE_PREFIX = "scope:profile:";

const MAX_SLUG_LENGTH = 64;
const MAX_QUOTE_LENGTH = 240;
const SESSION_CHUNK_PROBE_LIMIT = 50;
const MIN_REASON_LENGTH = 3;
const MAX_REASON_LENGTH = 1000;
/** The last valid `Date` magnitude in milliseconds: 100,000,000 days. */
const MAX_DATE_MS = 8.64e15;

/**
 * Provenance/trust keys a caller must never smuggle in through metadata.
 * `record()` decides `assertedBy`/`integrity` itself, and the engine owns
 * `decisionScreening`; anything supplied here would be a forgery vector.
 */
const RESERVED_METADATA_KEYS = [
  "assertedBy",
  "integrity",
  "standing",
  "decisionScreening",
  "approvedByHuman",
] as const;

/**
 * Additive read restrictions (spec 27 §93) forwarded by the convenience path.
 * Shared SDK types are owned by the binder; these local shapes keep every
 * restriction verbatim instead of silently dropping an unsupported option.
 */
interface ProfileRecallRestrictions {
  asOfRecorded?: number;
  evidenceOnly?: boolean;
  pageSlug?: string;
  referenceTime?: number;
  timeZone?: string;
  eventInterval?: { start: number; end: number };
  labels?: unknown;
  sourceContextTokens?: number;
}

type ExtendedRecallInput = Omit<RecallInput, "labels"> & ProfileRecallRestrictions;

const PROFILE_RECALL_OPTION_KEYS = new Set<string>([
  "budget", "k", "maxTokens", "rerank", "asOfValid", "asOfRecorded", "includeHistory",
  "evidenceOnly", "pageSlug", "referenceTime", "timeZone", "eventInterval", "labels",
  "sourceContextTokens", "resolution", "as_of_recorded", "page_slug", "reference_time",
  "time_zone", "event_interval", "source_context_tokens",
]);

function profileRecallRestrictions(opts: ProfileRecallRestrictions): ProfileRecallRestrictions {
  if (opts.evidenceOnly !== undefined && typeof opts.evidenceOnly !== "boolean") {
    throw new CortexError("invalid_request", "evidenceOnly must be a boolean");
  }
  const fields = normalizeRecallRestrictionFields(opts as unknown as Record<string, unknown>).fields;
  return {
    ...(fields.asOfRecorded !== undefined ? { asOfRecorded: fields.asOfRecorded } : {}),
    ...(opts.evidenceOnly !== undefined ? { evidenceOnly: opts.evidenceOnly } : {}),
    ...(fields.pageSlug !== undefined ? { pageSlug: fields.pageSlug } : {}),
    ...(fields.referenceTime !== undefined ? { referenceTime: fields.referenceTime } : {}),
    ...(fields.timeZone !== undefined ? { timeZone: fields.timeZone } : {}),
    ...(fields.eventInterval !== undefined ? { eventInterval: fields.eventInterval } : {}),
    ...(opts.labels !== undefined
      ? { labels: opts.labels }
      : fields.labels !== undefined
        ? { labels: fields.labels }
        : {}),
    ...(fields.sourceContextTokens !== undefined
      ? { sourceContextTokens: fields.sourceContextTokens }
      : {}),
  };
}

/**
 * Deterministically sanitize a profile name into a filesystem- and
 * scope-id-safe slug (`my-project` → `my-project`, `My Project!` →
 * `my-project`). An all-symbol name still yields a stable slug.
 */
export function sanitizeProfileName(name: string): string {
  const raw = String(name ?? "").trim().toLowerCase();
  const slug = raw
    .normalize("NFKD")
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/[._-]{2,}/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/^[._-]+|[._-]+$/gu, "");
  return slug.length > 0 ? slug : `profile-${sha256Hex(raw).slice(0, 8)}`;
}

/** The deterministic scope id for a profile name. */
export function profileScopeId(name: string): string {
  return `${PROFILE_SCOPE_PREFIX}${sanitizeProfileName(name)}`;
}

/** Validate one ingested message without accepting forged extra fields. */
function normalizeMessages(messages: ProfileIngestMessage[]): ProfileIngestMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new CortexError("profile.empty_ingest", "ingest requires at least one message");
  }
  return messages.map((message, index) => {
    const role = message?.role;
    if (role !== "user" && role !== "assistant" && role !== "system") {
      throw new CortexError("profile.invalid_message", `message ${index} has an invalid role`, {
        index,
        role: typeof role === "string" ? role : null,
      });
    }
    if (typeof message.content !== "string" || message.content.trim().length === 0) {
      throw new CortexError("profile.invalid_message", `message ${index} has empty content`, {
        index,
        role,
      });
    }
    if (message.timestamp !== undefined) {
      if (
        typeof message.timestamp !== "number" ||
        !Number.isFinite(message.timestamp) ||
        Math.abs(message.timestamp) > MAX_DATE_MS
      ) {
        throw new CortexError(
          "invalid_request",
          `message ${index} has an invalid timestamp (outside the Date range)`,
          {
            index,
            role,
            timestamp:
              typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
                ? message.timestamp
                : null,
          },
        );
      }
    }
    return {
      role,
      content: message.content,
      ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
    };
  });
}

/**
 * Deterministically render a transcript. The output depends only on the
 * messages, so replaying the same conversation produces the identical string
 * (and therefore the identical content-addressed evidence row).
 */
function formatTranscript(messages: readonly ProfileIngestMessage[]): string {
  return messages
    .map((message) => {
      const stamp =
        message.timestamp !== undefined
          ? `[${new Date(message.timestamp).toISOString()}] `
          : "";
      return `${stamp}${message.role}: ${message.content}`;
    })
    .join("\n");
}

/**
 * Concrete `CortexProfile`. Create it with `openCortexProfile()` (durable
 * client, owned) or `client.profile()` (a view over the caller's client).
 */
export class CortexProfileFacade implements CortexProfile {
  readonly name: string;
  readonly scopeId: string;
  readonly client: CortexClientInterface;

  private readonly owned: boolean;
  private scopeReady?: Promise<void>;

  constructor(init: {
    client: CortexClientInterface;
    name: string;
    scopeId?: string;
    /** True when this profile owns `client` and `.close()` closes it. */
    owned?: boolean;
  }) {
    if (String(init.name ?? "").trim().length === 0) {
      throw new CortexError("invalid_request", "profile name must be non-empty");
    }
    this.client = init.client;
    this.name = init.name;
    this.scopeId = init.scopeId ?? profileScopeId(init.name);
    this.owned = init.owned ?? false;
  }

  // ---- writes ----

  async remember(
    content: string,
    options: ProfileRememberOptions = {},
  ): Promise<ProfileRememberResult> {
    await this.ensureScope();
    const text = String(content ?? "");
    if (text.trim().length === 0) {
      throw new CortexError("profile.empty_content", "remember requires non-empty content");
    }
    // Only known fields are forwarded: `assertedBy` and `integrity` can never
    // arrive from a caller, so trust level and principal stay unforgeable.
    // Reserved provenance keys smuggled through metadata are stripped too.
    const metadata: Record<string, unknown> = { ...(options.metadata ?? {}) };
    for (const key of RESERVED_METADATA_KEYS) delete metadata[key];
    if (typeof options.title === "string" && options.title.trim().length > 0) {
      metadata.title = options.title.trim();
    }
    const sourceUri =
      typeof options.sourceUri === "string" && options.sourceUri.trim().length > 0
        ? options.sourceUri
        : undefined;
    const evidence = await this.client.record({
      scopeId: this.scopeId,
      content: text,
      ...(sourceUri !== undefined ? { sourceUri } : {}),
      ...(options.validAt !== undefined ? { validAt: options.validAt } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });

    let belief: BeliefRecord | undefined;
    const claimKey =
      typeof options.claimKey === "string" ? options.claimKey.trim() : "";
    if (claimKey.length > 0) {
      // The quote is the verbatim evidence prefix, so `verifyQuotes()` proves
      // the belief is supported by exactly the evidence this call recorded.
      belief = await this.client.assert({
        scopeId: this.scopeId,
        kind: "fact",
        claimKey,
        content: text,
        derivedFrom: [evidence.id],
        quotes: [text.slice(0, MAX_QUOTE_LENGTH)],
        // The derived belief carries the same validity window as its evidence.
        ...(options.validAt !== undefined ? { validAt: options.validAt } : {}),
      });
    }

    return {
      evidenceId: evidence.id,
      evidence,
      ...(belief !== undefined ? { beliefId: belief.id, belief } : {}),
    };
  }

  async ingest(
    messages: ProfileIngestMessage[],
    options: ProfileIngestOptions = {},
  ): Promise<ProfileIngestResult> {
    await this.ensureScope();
    const normalized = normalizeMessages(messages);
    const transcript = formatTranscript(normalized);
    const transcriptHash = sha256Hex(transcript);
    const requestedSession =
      typeof options.sessionId === "string" ? options.sessionId.trim() : "";
    const sessionId =
      requestedSession.length > 0 ? requestedSession : `session-${transcriptHash.slice(0, 16)}`;
    const sourceUri = `session://${sessionId}`;

    // A replay of the same transcript hits the same content-addressed evidence
    // row, so the session document's chunk count does not grow.
    const before = await this.countSessionChunks(sourceUri);
    const evidence = await this.client.record({
      scopeId: this.scopeId,
      content: transcript,
      sourceUri,
      sourceClass: "conversation",
      metadata: {
        kind: "conversation",
        sessionId,
        messageCount: normalized.length,
        transcriptHash,
      },
    });
    const after = await this.countSessionChunks(sourceUri);

    return {
      evidenceId: evidence.id,
      messageCount: normalized.length,
      deduplicated: after <= before,
    };
  }

  async forget(target: ProfileForgetTarget): Promise<ForgetResult> {
    await this.ensureScope();
    const reason = typeof target?.reason === "string" ? target.reason.trim() : "";
    if (reason.length < MIN_REASON_LENGTH || reason.length > MAX_REASON_LENGTH) {
      throw new CortexError(
        "invalid_request",
        `forget reason must be ${MIN_REASON_LENGTH}-${MAX_REASON_LENGTH} characters`,
        { length: reason.length },
      );
    }
    if (
      target.value === undefined &&
      target.evidenceId === undefined &&
      target.beliefId === undefined
    ) {
      throw new CortexError(
        "forget.empty_target",
        "forget requires a value, evidenceId or beliefId",
      );
    }
    return this.client.forget({
      scopeId: this.scopeId,
      reason,
      ...(target.value !== undefined ? { value: target.value } : {}),
      ...(target.evidenceId !== undefined ? { evidenceId: target.evidenceId } : {}),
      ...(target.beliefId !== undefined ? { beliefId: target.beliefId } : {}),
    });
  }

  // ---- reads ----

  async recall(
    query: string,
    options: ProfileRecallOptions = {},
  ): Promise<ProfileRecallResult> {
    await this.ensureScope();
    const opts = (options ?? {}) as ProfileRecallOptions & ProfileRecallRestrictions;
    for (const key of Object.keys(opts)) {
      if (!PROFILE_RECALL_OPTION_KEYS.has(key)) {
        throw new CortexError("invalid_request", `unsupported profile recall option '${key}'`, {
          option: key,
        });
      }
    }
    let k = opts.k;
    let maxTokens = opts.maxTokens;
    let rerank = opts.rerank;
    if (opts.budget !== undefined) {
      const preset =
        PROFILE_RECALL_BUDGETS[opts.budget as keyof typeof PROFILE_RECALL_BUDGETS];
      if (preset === undefined) {
        throw new CortexError(
          "invalid_request",
          `budget must be one of low|mid|high, got ${JSON.stringify(opts.budget)}`,
        );
      }
      if (k === undefined) k = preset.k;
      if (maxTokens === undefined) maxTokens = preset.maxTokens;
      if (rerank === undefined) rerank = preset.rerank;
    }
    const resolution = (opts as { resolution?: ExtendedRecallInput["resolution"] }).resolution;
    const request: ExtendedRecallInput = {
      scopeId: this.scopeId,
      query: String(query ?? ""),
      ...(k !== undefined ? { k } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(rerank !== undefined ? { rerank } : {}),
      ...(opts.asOfValid !== undefined ? { asOfValid: opts.asOfValid } : {}),
      ...(opts.includeHistory !== undefined ? { includeHistory: opts.includeHistory } : {}),
      ...profileRecallRestrictions(opts),
      ...(resolution !== undefined ? { resolution } : {}),
    };
    const response = await this.client.recall(request as unknown as RecallInput);
    const responseRecord = response as unknown as Record<string, unknown>;
    if (
      responseRecord["status"] === "unsupported" ||
      (responseRecord["unsupported"] !== undefined && Boolean(responseRecord["unsupported"]))
    ) {
      throw new CortexError(
        "recall.unsupported",
        "client does not support the requested recall restrictions",
        { reason: responseRecord["reason"] ?? responseRecord["abstentionReason"] ?? null },
      );
    }
    const proof = normalizeSdkRecallProof(
      response as unknown as Record<string, unknown>,
    );
    return {
      status: response.status,
      items: response.items,
      texts: response.items.map((item) => item.content),
      fencedContext: response.fencedContext,
      ...(response.abstentionReason !== undefined
        ? { abstentionReason: response.abstentionReason }
        : {}),
      clarificationNeeded: proof.clarificationNeeded as ProfileRecallResult["clarificationNeeded"],
      livingBlocks: proof.livingBlocks as ProfileRecallResult["livingBlocks"],
      ...(response.timeInterpretation !== undefined
        ? { timeInterpretation: response.timeInterpretation }
        : {}),
      ...(responseRecord["recallRestrictions"] !== undefined
        ? {
            recallRestrictions:
              responseRecord["recallRestrictions"] as ProfileRecallResult["recallRestrictions"],
          }
        : {}),
      ...(responseRecord["resolution"] !== undefined
        ? { resolution: responseRecord["resolution"] as ProfileRecallResult["resolution"] }
        : {}),
      ...(typeof responseRecord["resolutionSubject"] === "string"
        ? { resolutionSubject: responseRecord["resolutionSubject"] }
        : {}),
      legacyServerMode: proof.legacyServerMode,
      stats: response.stats,
    };
  }

  async list(options: ProfileListOptions = {}): Promise<ScopeDocumentsResult> {
    await this.ensureScope();
    return this.client.listDocuments({
      scope: this.scopeId,
      ...(options.q !== undefined ? { query: options.q } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
    });
  }

  /** Closes an owned client; a `client.profile()` view leaves its parent open. */
  close(): void {
    if (!this.owned) return;
    this.client.close();
  }

  // ---- internals ----

  private async countSessionChunks(sourceUri: string): Promise<number> {
    const page = await this.client.listDocuments({
      scope: this.scopeId,
      query: sourceUri,
      limit: SESSION_CHUNK_PROBE_LIMIT,
    });
    const document = page.documents.find((candidate) => candidate.sourceUri === sourceUri);
    return document?.chunkCount ?? 0;
  }

  /**
   * Auto-create the deterministic profile scope exactly once. `createScope()`
   * is idempotent on both clients, so reopening an existing profile is a no-op.
   */
  private async ensureScope(): Promise<void> {
    if (this.scopeReady === undefined) {
      this.scopeReady = this.client
        .createScope({ id: this.scopeId, name: this.name, kind: "private" })
        .then(() => undefined)
        .catch((error: unknown) => {
          // A transient failure must not poison the profile forever.
          this.scopeReady = undefined;
          throw error;
        });
    }
    await this.scopeReady;
  }
}

/** True when the target already is a profile facade. */
function isProfileFacade(target: CortexProfile | CortexClientInterface): target is CortexProfile {
  const candidate = target as Partial<CortexProfile>;
  return (
    typeof candidate.scopeId === "string" &&
    typeof candidate.remember === "function" &&
    typeof candidate.recall === "function" &&
    typeof candidate.forget === "function"
  );
}

/**
 * Normalize a target into a profile facade: a `CortexProfile` as-is, or a
 * non-owning view over a `CortexClientInterface` at `options.scopeId`.
 */
export function asCortexProfile(
  target: CortexProfile | CortexClientInterface,
  options: { scopeId?: string } = {},
): CortexProfile {
  if (isProfileFacade(target)) {
    if (options.scopeId === undefined || options.scopeId === target.scopeId) return target;
    return new CortexProfileFacade({
      client: target.client,
      name: options.scopeId,
      scopeId: options.scopeId,
    });
  }
  const scopeId = options.scopeId ?? targetScopeId(target);
  const name = scopeId.startsWith(PROFILE_SCOPE_PREFIX)
    ? scopeId.slice(PROFILE_SCOPE_PREFIX.length)
    : scopeId;
  return new CortexProfileFacade({ client: target, name, scopeId });
}

function targetScopeId(client: CortexClientInterface): string {
  const candidate = client as { defaultScopeId?: unknown };
  return typeof candidate.defaultScopeId === "string"
    ? candidate.defaultScopeId
    : "scope:private";
}

/**
 * Open a durable profile in one line:
 *
 *   const profile = await openCortexProfile("my-project");
 *
 * By default the SQLite file lives at `~/.cortex/profiles/<name>.db`; pass
 * `baseDir` or `dbPath` (tests) to move it. An in-memory database is only used
 * when the caller explicitly asks for one.
 */
export async function openCortexProfile(
  name: string,
  options: ProfileOptions = {},
): Promise<CortexProfile> {
  if (String(name ?? "").trim().length === 0) {
    throw new CortexError("invalid_request", "profile name must be non-empty");
  }
  const slug = sanitizeProfileName(name);
  const dbPath =
    options.dbPath ??
    (options.db === undefined
      ? join(options.baseDir ?? DEFAULT_PROFILE_BASE_DIR, `${slug}.db`)
      : undefined);
  if (dbPath !== undefined && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  // Dynamic import keeps `facade.ts` free of a static local.ts cycle.
  const { createLocalCortex } = await import("./local.ts");
  const client = createLocalCortex({
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(options.db !== undefined ? { db: options.db } : {}),
    ...(options.embedder !== undefined ? { embedder: options.embedder } : {}),
    ...(options.identity !== undefined ? { identity: options.identity } : {}),
    ...(options.identityPath !== undefined ? { identityPath: options.identityPath } : {}),
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
    ...(options.principalKind !== undefined ? { principalKind: options.principalKind } : {}),
    ...(options.machineId !== undefined ? { machineId: options.machineId } : {}),
    ...(options.ownerPrincipalId !== undefined
      ? { ownerPrincipalId: options.ownerPrincipalId }
      : {}),
    ...(options.curatorPrincipalId !== undefined
      ? { curatorPrincipalId: options.curatorPrincipalId }
      : {}),
    ...(options.reranker !== undefined ? { reranker: options.reranker } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.markdownDir !== undefined ? { markdownDir: options.markdownDir } : {}),
    ...(options.trustedPrincipals !== undefined
      ? { trustedPrincipals: options.trustedPrincipals }
      : {}),
    scopeId: options.scopeId ?? profileScopeId(slug),
  });

  const profile = new CortexProfileFacade({
    client,
    name,
    scopeId: options.scopeId ?? profileScopeId(slug),
    owned: true,
  });
  try {
    // Fail fast (inside the open call) instead of on the first write.
    await client.createScope({ id: profile.scopeId, name, kind: "private" });
  } catch (error) {
    client.close();
    throw error;
  }
  return profile;
}
