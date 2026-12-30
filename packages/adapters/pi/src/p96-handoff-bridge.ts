/**
 * Spec 27 §96 — Pi <-> Hermes cross-host handoff packets. Pure refs-only JSON
 * bound to one scope, one portable task and distinct actor/recipient principals.
 * No cwd or ambient clock is captured. Verify is fail-closed: a persisted
 * explicit recipient grant must validate at the caller clock; install implies none.
 */
import {
  CONTINUITY_MAX_SOURCE_REFS, CONTINUITY_MAX_UNRESOLVED_SETTINGS, RECIPIENT_GRANT_SCHEMA,
  canonicalize, derivePortableTaskKey, sha256Hex, validateRecipientGrant,
  type ContinuitySourceRef, type RecipientGrant, type RecipientGrantRejectionReason,
} from "@mocaos/cortex-core";

export const CROSS_HOST_HANDOFF_SCHEMA = "cortex/cross-host-handoff@1" as const;
export const CROSS_HOST_HANDOFF_STATE_SCHEMA = "cortex/cross-host-handoff-state@1" as const;
export type CrossHost = "pi" | "hermes";
export type CrossHostHandoffDirection = "pi->hermes" | "hermes->pi";
export interface CrossHostPrincipalRef { host: CrossHost; principalId: string; }
export interface CrossHostHandoffInput {
  scopeId?: string; scope?: string; taskKey?: string; sessionId?: string; turnId?: string;
  actor?: CrossHostPrincipalRef | string; recipient?: CrossHostPrincipalRef | string;
  actorPrincipalId?: string; senderPrincipalId?: string; sender?: string;
  recipientPrincipalId?: string; targetPrincipalId?: string; toPrincipal?: string;
  fromHost?: CrossHost; toHost?: CrossHost; sourceHost?: CrossHost; targetHost?: CrossHost;
  from?: CrossHost; to?: CrossHost; source?: CrossHost; target?: CrossHost;
  sequence?: number; priorSequence?: number;
  sourceRefs?: readonly ContinuitySourceRef[]; refs?: readonly ContinuitySourceRef[];
  unresolvedSettings?: readonly string[];
  grant?: RecipientGrant | null; recipientGrant?: RecipientGrant | null; grantId?: string | null;
  createdAt?: number; now?: number;
  repoRootOrRemote?: string; repoRoot?: string; branchOrTaskSlug?: string; branch?: string;
  taskSlug?: string; workingDirectory?: string; cwd?: string;
  direction?: CrossHostHandoffDirection;
  hostInstalled?: boolean; installedHosts?: readonly string[];
  [key: string]: unknown;
}
export interface CrossHostHandoffPacket {
  schema: typeof CROSS_HOST_HANDOFF_SCHEMA; packetId: string; scopeId: string; direction: CrossHostHandoffDirection;
  taskKey: string; sessionId: string; turnId: string; sequence: number; priorSequence: number;
  actor: CrossHostPrincipalRef; recipient: CrossHostPrincipalRef; sourceRefs: ContinuitySourceRef[];
  unresolvedSettings: string[]; grant: RecipientGrant | null; grantId: string | null; createdAt: number; digest: string;
  [key: string]: unknown;
}
export type CrossHostHandoffRejectionReason =
  | Exclude<RecipientGrantRejectionReason, "invalid_context">
  | "invalid_context" | "invalid_input" | "invalid_packet" | "invalid_direction" | "same_principal"
  | "digest_mismatch" | "grant_mismatch" | "missing_grant" | "sender_mismatch";
export type CrossHostHandoffReason = "ok" | CrossHostHandoffRejectionReason;
export interface CrossHostHandoffVerifyContext {
  now: number; scopeId?: string; scope?: string; expectedScopeId?: string; taskKey?: string;
  expectedTaskKey?: string; expectedActorPrincipalId?: string; senderPrincipalId?: string;
  actorPrincipalId?: string; actor?: string | { principalId?: string }; sender?: string;
  expectedRecipientPrincipalId?: string; recipientPrincipalId?: string; targetPrincipalId?: string;
  recipient?: string | { principalId?: string }; caller?: string; callerPrincipalId?: string;
  revoked?: boolean; revokedAt?: number; revokedGrantIds?: readonly string[]; revokedPrincipalIds?: readonly string[];
  grant?: RecipientGrant | null; recipientGrant?: RecipientGrant | null; grants?: readonly RecipientGrant[];
  workingDirectory?: string; cwd?: string; installed?: boolean; hostInstalled?: boolean;
  installedHosts?: readonly string[];
}
export interface CrossHostHandoffVerification {
  ok: boolean; allowed: boolean; reason: CrossHostHandoffReason; message: string; field?: string;
  packetId?: string; digest?: string; direction?: CrossHostHandoffDirection; scopeId?: string;
  actorPrincipalId?: string; recipientPrincipalId?: string; grantId?: string;
}
export class CrossHostHandoffError extends Error {
  readonly reason: CrossHostHandoffRejectionReason; readonly field?: string;
  constructor(reason: CrossHostHandoffRejectionReason, message: string, field?: string) {
    super(message); this.name = "CrossHostHandoffError"; this.reason = reason; this.field = field;
  }
}
interface HandoffCore {
  schema: typeof CROSS_HOST_HANDOFF_SCHEMA; scopeId: string; direction: CrossHostHandoffDirection;
  taskKey: string; sessionId: string; turnId: string; sequence: number; priorSequence: number;
  actor: CrossHostPrincipalRef; recipient: CrossHostPrincipalRef; sourceRefs: ContinuitySourceRef[];
  unresolvedSettings: string[]; createdAt: number;
}
const PACKET_KEYS = [
  "schema", "packetId", "scopeId", "direction", "taskKey", "sessionId", "turnId", "sequence",
  "priorSequence", "actor", "recipient", "sourceRefs", "unresolvedSettings", "grant", "grantId",
  "createdAt", "digest",
] as const;

function invalid(reason: CrossHostHandoffRejectionReason, message: string, field?: string): never {
  throw new CrossHostHandoffError(reason, message, field);
}
function assert(c: unknown, reason: CrossHostHandoffRejectionReason, message: string, field?: string): asserts c {
  if (!c) invalid(reason, message, field);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isOpaque(value: unknown, max = 128): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= max && value.trim() === value;
}
function isSafeInt(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}
function isHost(value: unknown): value is CrossHost {
  return value === "pi" || value === "hermes";
}
function oppositeHost(host: CrossHost): CrossHost {
  return host === "pi" ? "hermes" : "pi";
}
function inferHost(value: unknown): CrossHost | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (/^pi(?::|-|_|\b)/u.test(normalized) || normalized.startsWith("principal:pi")) return "pi";
  if (/^hermes(?::|-|_|\b)/u.test(normalized) || normalized.startsWith("principal:hermes")) return "hermes";
  return undefined;
}
function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}
function hostField(record: Record<string, unknown>, keys: readonly string[]): CrossHost | undefined {
  for (const key of keys) {
    const value = record[key];
    if (isHost(value)) return value;
  }
  return undefined;
}
function principalOf(
  value: unknown,
  idKeys: readonly string[],
  record: Record<string, unknown>,
): { host?: CrossHost; principalId?: string } {
  if (isRecord(value)) {
    return {
      ...(isHost(value["host"]) ? { host: value["host"] } : {}),
      ...(typeof value["principalId"] === "string" ? { principalId: value["principalId"] } : {}),
    };
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return { principalId: value.trim() };
  }
  return { principalId: stringField(record, idKeys) };
}
function isSingleScope(value: unknown): value is string {
  return isOpaque(value) && value !== "*" && !value.includes(",");
}
function isTaskKey(value: unknown): value is string {
  return isOpaque(value, 256) && !/\s/u.test(value);
}
function isContentHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function readPrincipal(raw: unknown, field: string): CrossHostPrincipalRef {
  assert(isRecord(raw), "invalid_packet", `${field} must be an object`, field);
  const { host, principalId } = raw;
  assert(isHost(host), "invalid_packet", `${field}.host must be pi or hermes`, `${field}.host`);
  assert(isOpaque(principalId), "invalid_packet", `${field}.principalId must be an opaque id`, `${field}.principalId`);
  return { host, principalId };
}
function normalizeCore(value: unknown): HandoffCore {
  assert(isRecord(value), "invalid_packet", "handoff must be an object", "packet");
  const scopeId = value.scopeId; assert(isSingleScope(scopeId), "scope_mismatch", "scopeId must name one concrete scope", "scopeId");
  const actor = readPrincipal(value.actor, "actor"), recipient = readPrincipal(value.recipient, "recipient");
  assert(actor.host !== recipient.host, "invalid_direction", "handoff must cross pi and hermes hosts", "direction");
  assert(actor.principalId !== recipient.principalId, "same_principal", "actor and recipient principals must differ", "recipient.principalId");
  const direction: CrossHostHandoffDirection = actor.host === "pi" ? "pi->hermes" : "hermes->pi";
  assert(value.direction === undefined || value.direction === direction, "invalid_direction", "direction must match actor and recipient hosts", "direction");
  const taskKey = value.taskKey; assert(isTaskKey(taskKey), "task_mismatch", "taskKey must be one opaque key without whitespace", "taskKey");
  const sessionId = value.sessionId; assert(isOpaque(sessionId), "invalid_packet", "sessionId must be an opaque id", "sessionId");
  const turnId = value.turnId; assert(isOpaque(turnId), "invalid_packet", "turnId must be an opaque id", "turnId");
  const sequence = value.sequence; assert(isSafeInt(sequence, 1), "invalid_packet", "sequence must be a positive integer", "sequence");
  const priorSequence = value.priorSequence === undefined ? sequence - 1 : value.priorSequence;
  assert(isSafeInt(priorSequence, 0), "invalid_packet", "priorSequence must be a non-negative integer", "priorSequence");
  assert(sequence === priorSequence + 1, "invalid_packet", "sequence must follow priorSequence by one", "sequence");
  const createdAt = value.createdAt; assert(isSafeInt(createdAt, 0), "invalid_packet", "createdAt must be UTC milliseconds", "createdAt");
  const refsRaw = value.sourceRefs ?? [];
  assert(Array.isArray(refsRaw), "invalid_packet", "sourceRefs must be an array", "sourceRefs");
  assert(refsRaw.length <= CONTINUITY_MAX_SOURCE_REFS, "invalid_packet", `sourceRefs exceeds ${CONTINUITY_MAX_SOURCE_REFS}`, "sourceRefs");
  const sourceRefs: ContinuitySourceRef[] = [];
  for (const raw of refsRaw) {
    assert(isRecord(raw), "invalid_packet", "source reference must be an object", "sourceRefs");
    assert(raw.scopeId === scopeId, "scope_mismatch", "source reference scope must match handoff scope", "sourceRefs.scopeId");
    const evidenceId = raw.evidenceId; assert(isOpaque(evidenceId), "invalid_packet", "evidenceId must be an opaque id", "sourceRefs.evidenceId");
    const contentHash = raw.contentHash; assert(isContentHash(contentHash), "invalid_packet", "contentHash must be 64 lowercase hex characters", "sourceRefs.contentHash");
    const beliefId = raw.beliefId; assert(beliefId === undefined || isOpaque(beliefId), "invalid_packet", "beliefId must be an opaque id", "sourceRefs.beliefId");
    sourceRefs.push({ scopeId, evidenceId, contentHash, ...(beliefId !== undefined ? { beliefId } : {}) });
  }
  const settingsRaw = value.unresolvedSettings ?? [];
  assert(Array.isArray(settingsRaw), "invalid_packet", "unresolvedSettings must be an array", "unresolvedSettings");
  assert(settingsRaw.length <= CONTINUITY_MAX_UNRESOLVED_SETTINGS, "invalid_packet", "unresolvedSettings exceeds bound", "unresolvedSettings");
  assert(settingsRaw.every((item) => isOpaque(item)), "invalid_packet", "unresolved setting must be an opaque id", "unresolvedSettings");
  const unresolvedSettings = settingsRaw as string[];
  assert(new Set(unresolvedSettings).size === unresolvedSettings.length, "invalid_packet", "unresolved settings must be unique", "unresolvedSettings");
  return { schema: CROSS_HOST_HANDOFF_SCHEMA, scopeId, direction, taskKey, sessionId, turnId, sequence, priorSequence, actor, recipient, sourceRefs, unresolvedSettings, createdAt };
}

function deriveTaskKey(input: Record<string, unknown>, scopeId: string): string {
  const explicit = stringField(input, ["taskKey", "portableTaskKey"]);
  if (explicit !== undefined) return explicit;
  const repoRootOrRemote =
    stringField(input, ["repoRootOrRemote", "repoRoot", "repository", "repo"]) ?? "cortex-repository";
  const branchOrTaskSlug =
    stringField(input, ["branchOrTaskSlug", "branch", "taskSlug", "branchName"]) ?? "handoff";
  try {
    return derivePortableTaskKey({ repoRootOrRemote, branchOrTaskSlug, scopeId });
  } catch {
    return `task_${sha256Hex(canonicalize({ repoRootOrRemote, branchOrTaskSlug, scopeId })).slice(0, 32)}`;
  }
}

/** Build a deterministic refs-only packet; absent grant yields a packet verify refuses. */
export function buildCrossHostHandoffPacket(fromHost: CrossHost, toHost: CrossHost, input: CrossHostHandoffInput): CrossHostHandoffPacket;
export function buildCrossHostHandoffPacket(fromHost: CrossHost, input: CrossHostHandoffInput | CrossHost): CrossHostHandoffPacket;
export function buildCrossHostHandoffPacket(input: CrossHostHandoffInput): CrossHostHandoffPacket;
export function buildCrossHostHandoffPacket(first: unknown, second?: unknown, third?: unknown): CrossHostHandoffPacket {
  assert(isRecord(first) || isHost(first), "invalid_input", "handoff input must be an object or source host", "input");
  let input: Record<string, unknown>;
  let posFrom: CrossHost | undefined;
  let posTo: CrossHost | undefined;
  if (isRecord(first)) {
    input = first;
    if (isHost(second)) posFrom = second;
    if (isHost(third)) posTo = third;
  } else if (isHost(first)) {
    posFrom = first;
    if (isHost(second) && isRecord(third)) {
      posTo = second;
      input = third;
    } else if (isRecord(second)) {
      input = second;
    } else if (isHost(second)) {
      posTo = second;
      input = {};
    } else {
      invalid("invalid_input", "handoff input must be an object", "input");
    }
  } else {
    invalid("invalid_input", "handoff input must be an object or source host", "input");
  }

  const actorPrincipal = principalOf(input.actor, ["actorPrincipalId", "senderPrincipalId", "sender", "actorId"], input);
  const recipientPrincipal = principalOf(input.recipient, ["recipientPrincipalId", "targetPrincipalId", "toPrincipal", "recipientId"], input);
  const actorHost =
    posFrom ??
    hostField(input, ["fromHost", "sourceHost", "from", "source"]) ??
    actorPrincipal.host ??
    inferHost(actorPrincipal.principalId);
  const recipientHost =
    posTo ??
    hostField(input, ["toHost", "targetHost", "to", "target"]) ??
    recipientPrincipal.host ??
    inferHost(recipientPrincipal.principalId);
  const from = actorHost ?? (recipientHost !== undefined ? oppositeHost(recipientHost) : undefined);
  const to = recipientHost ?? (from !== undefined ? oppositeHost(from) : undefined);
  assert(from !== undefined && to !== undefined, "invalid_direction", "source and target hosts are required", "direction");
  const actorId = actorPrincipal.principalId;
  const recipientId = recipientPrincipal.principalId;
  assert(isOpaque(actorId), "invalid_input", "actor principal id is required", "actor");
  assert(isOpaque(recipientId), "invalid_input", "recipient principal id is required", "recipient");

  const scopeId = stringField(input, ["scopeId", "scope"]);
  assert(isSingleScope(scopeId), "scope_mismatch", "scopeId must name one concrete scope", "scopeId");
  const taskKey = deriveTaskKey(input, scopeId);
  const sequence = typeof input.sequence === "number" ? input.sequence : 1;
  const createdAt = typeof input.createdAt === "number" ? input.createdAt : typeof input.now === "number" ? input.now : 0;
  const sourceRefs = Array.isArray(input.sourceRefs)
    ? input.sourceRefs
    : Array.isArray(input.refs)
      ? input.refs
      : [];
  const unresolvedSettings = Array.isArray(input.unresolvedSettings) ? input.unresolvedSettings : [];

  let grant: RecipientGrant | null = null;
  const grantRaw = input.grant ?? input.recipientGrant ?? null;
  if (grantRaw !== null && grantRaw !== undefined) {
    assert(isRecord(grantRaw), "invalid_grant", "grant must be an object or null", "grant");
    const candidate = grantRaw as unknown as RecipientGrant;
    assert(isOpaque(candidate.grantId), "invalid_grant", "grantId must be an opaque id", "grant.grantId");
    grant = { ...candidate };
  }
  const explicitGrantId = typeof input.grantId === "string" && isOpaque(input.grantId) ? input.grantId : null;
  if (grant !== null && explicitGrantId !== null && grant.grantId !== explicitGrantId) {
    invalid("grant_mismatch", "grantId does not match the supplied grant", "grantId");
  }
  const grantId = grant !== null ? grant.grantId : explicitGrantId;

  const core = normalizeCore({
    scopeId,
    actor: { host: from, principalId: actorId },
    recipient: { host: to, principalId: recipientId },
    direction: input.direction,
    taskKey,
    sessionId: stringField(input, ["sessionId", "session"]) ?? "handoff-session",
    turnId: stringField(input, ["turnId", "turn"]) ?? `turn-${sequence}`,
    sequence,
    priorSequence: input.priorSequence,
    createdAt,
    sourceRefs,
    unresolvedSettings,
  });
  const digest = sha256Hex(canonicalize(core));
  return { ...core, packetId: `xhandoff_${digest.slice(0, 24)}`, grant, grantId, digest };
}

function looksLikeGrant(value: unknown): value is RecipientGrant {
  if (!isRecord(value)) return false;
  if (value["schema"] === RECIPIENT_GRANT_SCHEMA) return true;
  return typeof value["grantId"] === "string" && typeof value["senderPrincipalId"] === "string" &&
    typeof value["recipientPrincipalId"] === "string" && typeof value["scopeId"] === "string" &&
    !("now" in value);
}

function firstContextString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (isRecord(value) && typeof value["principalId"] === "string" && value["principalId"].trim().length > 0) {
      return value["principalId"].trim();
    }
  }
  return undefined;
}

/** Verify a reloaded packet fail-closed against its persisted grant and explicit clock. */
export function verifyCrossHostHandoffPacket(
  packetInput: unknown,
  contextInput?: CrossHostHandoffVerifyContext | RecipientGrant | number,
  third?: CrossHostHandoffVerifyContext | number,
): CrossHostHandoffVerification {
  try {
    let rawContext: unknown = contextInput;
    let grantFromArg: unknown;
    let grantArgPresent = false;
    if (typeof contextInput === "number") {
      rawContext = { now: contextInput };
    } else if (looksLikeGrant(contextInput)) {
      grantFromArg = contextInput;
      grantArgPresent = true;
      rawContext = typeof third === "number" ? { now: third } : third;
    } else if (isRecord(contextInput) && third !== undefined && typeof third === "number") {
      rawContext = { ...contextInput, now: third };
    }
    assert(isRecord(rawContext), "invalid_context", "verification requires a context with explicit UTC ms now", "now");
    const raw = rawContext;
    const now = raw.now;
    assert(isSafeInt(now, 0), "invalid_context", "verification requires a context with explicit UTC ms now", "now");
    const packet = packetInput;
    assert(isRecord(packet), "invalid_packet", "handoff packet must be an object", "packet");
    const unknownKey = Object.keys(packet).find((key) => !(PACKET_KEYS as readonly string[]).includes(key));
    assert(unknownKey === undefined, "invalid_packet", `unknown handoff packet field: ${unknownKey}`, unknownKey);
    const core = normalizeCore(packet);
    assert(packet.direction === core.direction, "invalid_direction", "packet direction must match actor and recipient hosts", "direction");

    const context: CrossHostHandoffVerifyContext = { now, ...raw } as CrossHostHandoffVerifyContext;
    const expectedScope = firstContextString(raw, ["expectedScopeId", "scopeId", "scope"]);
    assert(expectedScope === undefined || expectedScope === core.scopeId, "scope_mismatch", "packet scope does not match the expected scope", "scopeId");
    const expectedTask = firstContextString(raw, ["taskKey", "expectedTaskKey"]);
    assert(expectedTask === undefined || expectedTask === core.taskKey, "task_mismatch", "packet task does not match the expected task", "taskKey");
    const expectedActor = firstContextString(raw, [
      "expectedActorPrincipalId", "senderPrincipalId", "actorPrincipalId", "sender", "actor",
    ]);
    assert(expectedActor === undefined || expectedActor === core.actor.principalId, "sender_mismatch", "packet actor does not match the expected actor", "actor.principalId");
    const expectedRecipient = firstContextString(raw, [
      "expectedRecipientPrincipalId", "recipientPrincipalId", "targetPrincipalId", "callerPrincipalId", "recipient", "caller",
    ]);
    assert(expectedRecipient === undefined || expectedRecipient === core.recipient.principalId, "wrong_recipient", "packet recipient does not match the expected recipient", "recipient.principalId");

    const digest = sha256Hex(canonicalize(core)), packetId = `xhandoff_${digest.slice(0, 24)}`;
    assert(packet.digest === digest, "digest_mismatch", "packet digest does not match its canonical content", "digest");
    assert(packet.packetId === packetId, "digest_mismatch", "packetId does not match its canonical content", "packetId");

    let grantRaw: unknown;
    let explicitGrantKey = false;
    if (grantArgPresent) {
      grantRaw = grantFromArg;
      explicitGrantKey = true;
    } else if (Object.prototype.hasOwnProperty.call(raw, "grant")) {
      grantRaw = raw.grant;
      explicitGrantKey = true;
    } else if (Object.prototype.hasOwnProperty.call(raw, "recipientGrant")) {
      grantRaw = raw.recipientGrant;
      explicitGrantKey = true;
    } else if (Object.prototype.hasOwnProperty.call(raw, "grants")) {
      const grants = raw.grants;
      grantRaw = Array.isArray(grants) ? grants[0] : undefined;
      explicitGrantKey = true;
    }
    if (!explicitGrantKey) {
      grantRaw = isRecord(packet.grant) ? packet.grant : null;
    }
    assert(grantRaw !== null && grantRaw !== undefined, "missing_grant", "explicit recipient grant is required; host installation is not a grant", "grant");
    assert(isRecord(grantRaw), "invalid_grant", "grant must be an object", "grant");

    const grantCheck = validateRecipientGrant(grantRaw, {
      now,
      scopeId: core.scopeId,
      taskKey: core.taskKey,
      recipientPrincipalId: core.recipient.principalId,
      callerPrincipalId: core.recipient.principalId,
      ...(context.revoked !== undefined ? { revoked: context.revoked } : {}),
      ...(context.revokedAt !== undefined ? { revokedAt: context.revokedAt } : {}),
      ...(context.revokedGrantIds !== undefined ? { revokedGrantIds: context.revokedGrantIds } : {}),
      ...(context.revokedPrincipalIds !== undefined ? { revokedPrincipalIds: context.revokedPrincipalIds } : {}),
    });
    if (!grantCheck.ok) {
      return {
        ok: false, allowed: false, reason: grantCheck.reason as CrossHostHandoffRejectionReason,
        message: grantCheck.message, ...(grantCheck.field !== undefined ? { field: grantCheck.field } : {}),
      };
    }
    assert(grantCheck.senderPrincipalId === core.actor.principalId, "sender_mismatch", "grant sender must equal the handoff actor", "grant.senderPrincipalId");
    assert(grantCheck.recipientPrincipalId === core.recipient.principalId, "wrong_recipient", "grant recipient must equal the handoff recipient", "grant.recipientPrincipalId");
    if (isRecord(packet.grant)) {
      assert(packet.grant["grantId"] === grantCheck.grant.grantId, "grant_mismatch", "packet grant does not match the verified grant", "grant.grantId");
    }
    const grantId = grantCheck.grant.grantId;
    assert(packet.grantId === grantId, "grant_mismatch", "packet grantId does not match its grant", "grantId");
    return {
      ok: true, allowed: true, reason: "ok", message: "cross-host handoff grant verified", packetId, digest,
      direction: core.direction, scopeId: core.scopeId, actorPrincipalId: core.actor.principalId,
      recipientPrincipalId: core.recipient.principalId, grantId,
    };
  } catch (error) {
    if (error instanceof CrossHostHandoffError) {
      return { ok: false, allowed: false, reason: error.reason, message: error.message, ...(error.field !== undefined ? { field: error.field } : {}) };
    }
    return { ok: false, allowed: false, reason: "invalid_packet", message: "handoff packet could not be verified" };
  }
}
