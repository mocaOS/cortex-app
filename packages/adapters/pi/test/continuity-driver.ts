/**
 * Offline Pi lifecycle test driver for Wave 54 (spec 23 §6.1).
 *
 * The driver sits at the `ExtensionAPI` seam: it binds real extension
 * factories (including the production `createCortexExtension()`), dispatches
 * Pi's real lifecycle callbacks in host order, and records the exact event
 * order. It adds the session replacement sequence Pi emits around `/new` and
 * `/resume` (`session_before_switch` -> `session_shutdown` -> rebind ->
 * `session_start`), the compaction result events, and a checkpoint callback
 * observed from the durable evidence the real Pi extension writes.
 *
 * `FakeContinuitySink` is a plain JSON, idempotent delivery double for the
 * W54 handoff/checkpoint fixture: same scope + session + turn + issuer with the
 * same payload returns the original acknowledgment, while a changed payload
 * under that key is rejected. Nothing here edits the extension.
 */

import {
  DEFAULT_PRIVATE_SCOPE_ID,
  canonicalize,
  sha256Hex,
  type CortexEngine,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import type {
  BeforeAgentStartResult,
  CortexPiEventMap,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  McpServerEntry,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolDefinition,
} from "../src/pi-types.ts";

export interface PiSessionBeforeSwitchEvent {
  type?: "session_before_switch";
  reason: "new" | "resume";
  targetSessionFile?: string;
}

export interface PiSessionBeforeSwitchResult {
  cancel?: boolean;
}

export interface PiSessionCompactEvent {
  type?: "session_compact";
  compactionEntry: {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    usage?: unknown;
  };
  fromExtension: boolean;
  reason: SessionBeforeCompactEvent["reason"];
  willRetry: boolean;
}

export interface PiSessionCompactFailedEvent {
  type?: "session_compact_failed";
  reason: SessionBeforeCompactEvent["reason"];
  errorMessage?: string;
  aborted: boolean;
  willRetry: boolean;
  fromExtension: boolean;
}

export interface DriverHostEventMap {
  session_before_switch: PiSessionBeforeSwitchEvent;
  session_compact: PiSessionCompactEvent;
  session_compact_failed: PiSessionCompactFailedEvent;
}

export type DriverEventMap = CortexPiEventMap & DriverHostEventMap;
export type PiLifecycleEventName = keyof DriverEventMap;
export type PiLifecycleTraceEvent = PiLifecycleEventName | "checkpoint";

export interface PiLifecycleTraceEntry {
  seq: number;
  event: PiLifecycleTraceEvent;
  generation: number;
  detail: Record<string, unknown>;
}

type AnyHandler = (event: unknown, ctx: ExtensionContext) => unknown;

/**
 * Extended Pi API accepted by factories in the driver. Produced by the real
 * Pi host as well; keeping it structural lets the production extension factory
 * bind unchanged while probe extensions can also observe switch/compact events.
 */
export interface DriverExtensionAPI extends Omit<ExtensionAPI, "on"> {
  on<K extends keyof CortexPiEventMap>(
    event: K,
    handler: (event: CortexPiEventMap[K], ctx: ExtensionContext) => unknown,
  ): () => void;
  on<K extends keyof DriverHostEventMap>(
    event: K,
    handler: (event: DriverHostEventMap[K], ctx: ExtensionContext) => unknown,
  ): () => void;
}

export type DriverExtensionFactory = (pi: DriverExtensionAPI) => void | Promise<void>;

export class PiDriverError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PiDriverError";
    this.code = code;
  }
}

/** Durable Pi compaction checkpoint observed from real evidence. */
export interface PiCheckpointObservation {
  scopeId: string;
  sessionId: string;
  sessionUri: string;
  evidenceId: string;
  contentHash: string;
  /** `transcriptDigest` when present, otherwise the content hash. */
  revision: string;
  transcriptDigest: string | null;
  sequence: number;
  reason: string | null;
  willRetry: boolean | null;
  entryCount: number | null;
  firstKeptEntryId: string | null;
  recordedAt: number;
  assertedBy: string;
  signature: string;
}

export type PiCheckpointCallback = (
  checkpoint: PiCheckpointObservation,
  event: SessionBeforeCompactEvent,
) => unknown | Promise<unknown>;

export interface PiLifecycleDriverOptions {
  /** Bound in order on startup and again on every replacement runtime. */
  factories: readonly (ExtensionFactory | DriverExtensionFactory)[];
  /** Read durable checkpoints written by the real extension. */
  engine?: CortexEngine;
  /** Concrete checkpoint scope; defaults to the Pi private scope. */
  scopeId?: string;
  checkpointSourceClass?: string;
  cwd?: string;
  /** Active session file before `start()`, passed as previousSessionFile on switch. */
  initialSessionFile?: string;
  /** Invoked in order after a successful compaction observes a checkpoint. */
  onCheckpoint?: PiCheckpointCallback;
}

export interface PiStartInput {
  reason?: SessionStartEvent["reason"];
  previousSessionFile?: string;
  sessionFile?: string;
}

export interface PiTurnInput {
  prompt: string;
  answer: string;
  systemPrompt?: string;
  turnIndex?: number;
  outcome?: string;
  toolResults?: readonly unknown[];
  entries?: readonly unknown[];
}

export interface PiCompactionInput {
  branchEntries?: readonly unknown[];
  reason?: SessionBeforeCompactEvent["reason"];
  willRetry?: boolean;
  preparation?: SessionBeforeCompactEvent["preparation"];
  customInstructions?: string;
  signal?: AbortSignal;
}

export interface PiCompactionOutcome {
  cancelled: boolean;
  result: SessionBeforeCompactResult | undefined;
  checkpoint?: PiCheckpointObservation;
}

export interface PiSwitchInput {
  reason: "new" | "resume";
  targetSessionFile?: string;
  newSessionFile?: string;
  targetBranchEntries?: readonly unknown[];
}

export interface PiSwitchOutcome {
  cancelled: boolean;
  previousSessionFile?: string;
  sessionFile?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCancelResult(value: unknown): boolean {
  return isRecord(value) && value.cancel === true;
}

function recordString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function recordNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Mirrors the extension's transcript serialization for duplicate lookup only. */
function branchTranscriptText(entries: readonly unknown[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const line = entryLine(entry);
    if (line !== undefined) lines.push(line);
  }
  if (lines.length === 0 && entries.length > 0) {
    try {
      return JSON.stringify(entries).slice(0, 4000);
    } catch {
      return "";
    }
  }
  return lines.join("\n");
}

function entryLine(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry.trim() ? entry.trim() : undefined;
  if (!isRecord(entry)) return undefined;
  const message = isRecord(entry.message) ? entry.message : entry;
  const role =
    typeof message.role === "string"
      ? message.role
      : typeof entry.type === "string" && entry.type !== "message"
        ? entry.type
        : "entry";
  const text = messageText(message).trim();
  if (text.length > 0) return `${role}: ${text}`;
  if (typeof entry.content === "string" && entry.content.trim().length > 0) {
    return `${role}: ${entry.content.trim()}`;
  }
  if (typeof entry.summary === "string" && entry.summary.trim().length > 0) {
    return `${role}: ${entry.summary.trim()}`;
  }
  return undefined;
}

function messageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!isRecord(message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
    } else if (isRecord(part) && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

/**
 * Drives real extension callbacks over Pi's lifecycle without a provider or
 * network. One instance models one Pi session runtime; session replacement
 * rebinds every factory to a fresh handler table.
 */
export class PiLifecycleDriver {
  private readonly factories: readonly (ExtensionFactory | DriverExtensionFactory)[];
  private readonly engine?: CortexEngine;
  private readonly scopeId: string;
  private readonly checkpointSourceClass: string;
  private readonly cwd: string;
  private readonly initialSessionFile?: string;
  private readonly onCheckpoint?: PiCheckpointCallback;
  private readonly handlers = new Map<PiLifecycleEventName, AnyHandler[]>();
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly mcpServers = new Map<string, McpServerEntry>();
  private readonly traceEntries: PiLifecycleTraceEntry[] = [];
  private branchEntries: unknown[] = [];
  private bound = false;
  private active = false;
  private generation = 0;
  private nextTurnIndex = 0;
  private currentSessionFile?: string;

  constructor(options: PiLifecycleDriverOptions) {
    this.factories = options.factories;
    this.engine = options.engine;
    this.scopeId = options.scopeId ?? DEFAULT_PRIVATE_SCOPE_ID;
    this.checkpointSourceClass = options.checkpointSourceClass ?? "pi_compaction_checkpoint";
    this.cwd = options.cwd ?? process.cwd();
    this.initialSessionFile = options.initialSessionFile;
    this.onCheckpoint = options.onCheckpoint;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get isActive(): boolean {
    return this.active;
  }

  get activeSessionFile(): string | undefined {
    return this.currentSessionFile;
  }

  /** Snapshot of the exact callback event order, including checkpoint callbacks. */
  trace(): PiLifecycleTraceEntry[] {
    return this.traceEntries.map((entry) => ({
      seq: entry.seq,
      event: entry.event,
      generation: entry.generation,
      detail: { ...entry.detail },
    }));
  }

  eventOrder(): PiLifecycleTraceEvent[] {
    return this.traceEntries.map((entry) => entry.event);
  }

  toolNames(): string[] {
    return [...this.tools.keys()];
  }

  mcpServerNames(): string[] {
    return [...this.mcpServers.keys()];
  }

  async start(input: PiStartInput = {}): Promise<void> {
    if (this.bound) {
      throw new PiDriverError("pi_driver_already_started", "driver was already started");
    }
    await this.bindRuntime();
    this.bound = true;
    this.active = true;
    this.currentSessionFile = input.sessionFile ?? this.initialSessionFile;
    const payload = {
      type: "session_start",
      reason: input.reason ?? "startup",
      ...(input.previousSessionFile !== undefined
        ? { previousSessionFile: input.previousSessionFile }
        : {}),
    } as DriverEventMap["session_start"];
    await this.dispatch("session_start", payload);
  }

  async runTurn(input: PiTurnInput): Promise<BeforeAgentStartResult | undefined> {
    this.requireActive("runTurn");
    const turnIndex = input.turnIndex ?? this.nextTurnIndex;
    this.nextTurnIndex = Math.max(this.nextTurnIndex, turnIndex + 1);
    const beforeEvent = {
      type: "before_agent_start",
      messageType: "user",
      prompt: input.prompt,
      systemPrompt: input.systemPrompt ?? "system",
    } as DriverEventMap["before_agent_start"];
    const started = await this.dispatch("before_agent_start", beforeEvent);
    const turnEvent = {
      type: "turn_end",
      turnIndex,
      message: {
        role: "assistant",
        content: [{ type: "text", text: input.answer }],
      },
      toolResults: input.toolResults ?? [],
      entries: input.entries ?? [],
      outcome: input.outcome ?? "completed",
    } as DriverEventMap["turn_end"];
    await this.dispatch("turn_end", turnEvent);
    this.branchEntries.push(
      { type: "message", message: { role: "user", content: [{ type: "text", text: input.prompt }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: input.answer }] } },
    );
    return started as BeforeAgentStartResult | undefined;
  }

  async compact(input: PiCompactionInput = {}): Promise<PiCompactionOutcome> {
    this.requireActive("compact");
    const branchEntries = [...(input.branchEntries ?? this.branchEntries)];
    const reason = input.reason ?? "threshold";
    const willRetry = input.willRetry ?? false;
    const preparation = input.preparation ?? {
      firstKeptEntryId: "",
      tokensBefore: Math.ceil(JSON.stringify(branchEntries).length / 4),
    };
    const compactEvent = {
      type: "session_before_compact",
      preparation,
      branchEntries,
      ...(input.customInstructions !== undefined
        ? { customInstructions: input.customInstructions }
        : {}),
      reason,
      willRetry,
      signal: input.signal ?? new AbortController().signal,
    } as DriverEventMap["session_before_compact"];

    const before = this.listCheckpointEvidence();
    const result = await this.dispatch("session_before_compact", compactEvent);
    if (isCancelResult(result)) {
      const failedEvent = {
        type: "session_compact_failed",
        reason,
        aborted: true,
        willRetry,
        fromExtension: false,
      } as DriverEventMap["session_compact_failed"];
      await this.dispatch("session_compact_failed", failedEvent);
      return { cancelled: true, result: result as SessionBeforeCompactResult };
    }

    let checkpoint: PiCheckpointObservation | undefined;
    if (this.engine) {
      checkpoint = this.findCheckpoint(before, branchEntries);
      if (checkpoint) {
        this.recordTrace("checkpoint", {
          scopeId: checkpoint.scopeId,
          sessionId: checkpoint.sessionId,
          evidenceId: checkpoint.evidenceId,
          revision: checkpoint.revision,
          reason: checkpoint.reason,
        });
        if (this.onCheckpoint) await this.onCheckpoint(checkpoint, compactEvent);
      }
    }

    const compactResult = result as SessionBeforeCompactResult | undefined;
    const compactionEntry = isRecord(result) && isRecord(result.compaction)
      ? {
          summary: String(result.compaction.summary ?? ""),
          firstKeptEntryId: String(result.compaction.firstKeptEntryId ?? ""),
          tokensBefore: Number(result.compaction.tokensBefore ?? preparation.tokensBefore ?? 0),
        }
      : {
          summary: `compaction:${reason}`,
          firstKeptEntryId: String(preparation.firstKeptEntryId ?? ""),
          tokensBefore: Number(preparation.tokensBefore ?? 0),
        };
    const succeededEvent = {
      type: "session_compact",
      compactionEntry,
      fromExtension: isRecord(result) && isRecord(result.compaction),
      reason,
      willRetry,
    } as DriverEventMap["session_compact"];
    await this.dispatch("session_compact", succeededEvent);
    return {
      cancelled: false,
      result: compactResult,
      ...(checkpoint ? { checkpoint } : {}),
    };
  }

  async switchSession(input: PiSwitchInput): Promise<PiSwitchOutcome> {
    this.requireActive("switchSession");
    const beforeEvent = {
      type: "session_before_switch",
      reason: input.reason,
      ...(input.targetSessionFile !== undefined
        ? { targetSessionFile: input.targetSessionFile }
        : {}),
    } as DriverEventMap["session_before_switch"];
    const beforeResult = await this.dispatch("session_before_switch", beforeEvent);
    if (isCancelResult(beforeResult)) return { cancelled: true };

    const previousSessionFile = this.currentSessionFile;
    const shutdownEvent = {
      type: "session_shutdown",
      reason: input.reason,
      ...(input.targetSessionFile !== undefined
        ? { targetSessionFile: input.targetSessionFile }
        : {}),
    } as DriverEventMap["session_shutdown"];
    await this.dispatch("session_shutdown", shutdownEvent);

    await this.bindRuntime();
    if (input.reason === "resume") {
      this.currentSessionFile = input.targetSessionFile;
    } else {
      this.currentSessionFile = input.newSessionFile;
    }
    this.branchEntries = [...(input.targetBranchEntries ?? [])];
    this.nextTurnIndex = 0;

    const startEvent = {
      type: "session_start",
      reason: input.reason,
      ...(previousSessionFile !== undefined ? { previousSessionFile } : {}),
    } as DriverEventMap["session_start"];
    await this.dispatch("session_start", startEvent);
    return {
      cancelled: false,
      ...(previousSessionFile !== undefined ? { previousSessionFile } : {}),
      ...(this.currentSessionFile !== undefined ? { sessionFile: this.currentSessionFile } : {}),
    };
  }

  async shutdown(
    reason: SessionShutdownEvent["reason"] = "quit",
    targetSessionFile?: string,
  ): Promise<void> {
    this.requireActive("shutdown");
    const event = {
      type: "session_shutdown",
      reason,
      ...(targetSessionFile !== undefined ? { targetSessionFile } : {}),
    } as DriverEventMap["session_shutdown"];
    await this.dispatch("session_shutdown", event);
    this.active = false;
  }

  private requireActive(operation: string): void {
    if (!this.bound) {
      throw new PiDriverError(
        "pi_driver_not_started",
        `${operation} requires start() before the Pi lifecycle begins`,
      );
    }
    if (!this.active) {
      throw new PiDriverError(
        "pi_driver_stopped",
        `${operation} called after the Pi lifecycle shut down`,
      );
    }
  }

  private async bindRuntime(): Promise<void> {
    this.generation += 1;
    this.handlers.clear();
    this.tools.clear();
    this.mcpServers.clear();
    const api: DriverExtensionAPI = {
      on: ((event: PiLifecycleEventName, handler: AnyHandler) =>
        this.onHandler(event, handler)) as DriverExtensionAPI["on"],
      registerTool: (definition: ToolDefinition) => {
        this.tools.set(definition.name, definition);
      },
      registerMcpServer: (name: string, config: McpServerEntry) => {
        this.mcpServers.set(name, config);
      },
    };
    for (const factory of this.factories) {
      await factory(api);
    }
  }

  private onHandler(event: PiLifecycleEventName, handler: AnyHandler): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {
      const current = this.handlers.get(event);
      if (!current) return;
      const index = current.indexOf(handler);
      if (index >= 0) current.splice(index, 1);
    };
  }

  private async dispatch(
    event: PiLifecycleEventName,
    payload: DriverEventMap[PiLifecycleEventName],
  ): Promise<unknown> {
    this.recordTrace(event, describeEvent(event, payload));
    const list = [...(this.handlers.get(event) ?? [])];
    let result: unknown;
    const messages: unknown[] = [];
    let systemPrompt: string | undefined;
    for (const handler of list) {
      const value = await handler(payload, { cwd: this.cwd });
      if (value === undefined) continue;
      result = value;
      if (event === "before_agent_start" && isRecord(value)) {
        if (value.message !== undefined) messages.push(value.message);
        if (typeof value.systemPrompt === "string") systemPrompt = value.systemPrompt;
      }
      if (
        (event === "session_before_switch" || event === "session_before_compact") &&
        isCancelResult(value)
      ) {
        break;
      }
    }
    if (event === "before_agent_start" && (messages.length > 0 || systemPrompt !== undefined)) {
      const combined: Record<string, unknown> = {};
      if (messages.length > 0) combined.message = messages[messages.length - 1];
      if (systemPrompt !== undefined) combined.systemPrompt = systemPrompt;
      return combined;
    }
    return result;
  }

  private recordTrace(event: PiLifecycleTraceEvent, detail: Record<string, unknown>): void {
    this.traceEntries.push({
      seq: this.traceEntries.length + 1,
      event,
      generation: this.generation,
      detail,
    });
  }

  private listCheckpointEvidence(): EvidenceRecord[] {
    if (!this.engine || !this.engine.getScope(this.scopeId)) return [];
    return this.engine
      .listEvidence(this.scopeId)
      .filter((record) => record.sourceClass === this.checkpointSourceClass)
      .sort((left, right) => left.seq - right.seq);
  }

  private findCheckpoint(
    before: readonly EvidenceRecord[],
    branchEntries: readonly unknown[],
  ): PiCheckpointObservation | undefined {
    const transcript = branchTranscriptText(branchEntries);
    if (transcript.length === 0) return undefined;
    const digest = sha256Hex(transcript);
    const after = this.listCheckpointEvidence();
    const beforeIds = new Set(before.map((record) => record.id));
    const created = after.filter((record) => !beforeIds.has(record.id));
    const matching = after.filter(
      (record) => record.metadata?.transcriptDigest === digest,
    );
    const record =
      matching[matching.length - 1] ?? created[created.length - 1];
    if (!record) return undefined;
    return observeCheckpoint(record);
  }
}

function describeEvent(
  event: PiLifecycleEventName,
  payload: DriverEventMap[PiLifecycleEventName],
): Record<string, unknown> {
  const record = payload as unknown as Record<string, unknown>;
  switch (event) {
    case "session_start":
      return {
        reason: record.reason ?? null,
        previousSessionFile: record.previousSessionFile ?? null,
      };
    case "session_before_switch":
      return {
        reason: record.reason ?? null,
        targetSessionFile: record.targetSessionFile ?? null,
      };
    case "before_agent_start":
      return {
        messageType: record.messageType ?? null,
        promptChars: typeof record.prompt === "string" ? record.prompt.length : 0,
      };
    case "turn_end":
      return {
        turnIndex: record.turnIndex ?? null,
        outcome: record.outcome ?? null,
      };
    case "session_before_compact":
      return {
        reason: record.reason ?? null,
        willRetry: record.willRetry ?? null,
        entryCount: Array.isArray(record.branchEntries) ? record.branchEntries.length : 0,
      };
    case "session_compact":
      return {
        reason: record.reason ?? null,
        willRetry: record.willRetry ?? null,
        fromExtension: record.fromExtension ?? false,
      };
    case "session_compact_failed":
      return {
        reason: record.reason ?? null,
        aborted: record.aborted ?? false,
        willRetry: record.willRetry ?? null,
      };
    case "session_shutdown":
      return {
        reason: record.reason ?? null,
        targetSessionFile: record.targetSessionFile ?? null,
      };
    default:
      return {};
  }
}

function observeCheckpoint(record: EvidenceRecord): PiCheckpointObservation {
  const metadata = isRecord(record.metadata) ? record.metadata : {};
  const sessionUri = record.sourceUri ?? "";
  const prefix = "pi:session:";
  const sessionId = sessionUri.startsWith(prefix)
    ? sessionUri.slice(prefix.length)
    : sessionUri || record.id;
  const transcriptDigest = recordString(metadata.transcriptDigest);
  return {
    scopeId: record.scopeId,
    sessionId,
    sessionUri,
    evidenceId: record.id,
    contentHash: record.contentHash,
    revision: transcriptDigest ?? record.contentHash,
    transcriptDigest,
    sequence: record.seq,
    reason: recordString(metadata.reason),
    willRetry: recordBoolean(metadata.willRetry),
    entryCount: recordNumber(metadata.entryCount),
    firstKeptEntryId: recordString(metadata.firstKeptEntryId),
    recordedAt: record.recordedAt,
    assertedBy: record.assertedBy,
    signature: record.signature,
  };
}

// ---------------------------------------------------------------------------
// W54 continuity fake sink (spec 23 §6.1, local plain-JSON fixture)
// ---------------------------------------------------------------------------

export interface ContinuitySourceRef {
  evidenceId: string;
  contentHash: string;
}

export interface ContinuityDelivery {
  scopeId: string;
  sessionId: string;
  turnId: string;
  /** Sender / actor that issued the checkpoint or handoff turn. */
  issuer: string;
  recipient: string;
  sequence: number;
  priorSequence?: number;
  /** Revision/digest used to deduplicate display per recipient. */
  revision: string;
  sourceRefs: ContinuitySourceRef[];
  unresolvedSettings?: string[];
  lastAcknowledgedRevision?: string | null;
  /** Optional plain referenced details; references, not copied conclusions. */
  payload?: Record<string, unknown>;
}

export interface CheckpointDeliveryRoute {
  turnId: string;
  issuer: string;
  recipient: string;
  sequence: number;
  priorSequence?: number;
  unresolvedSettings?: string[];
  lastAcknowledgedRevision?: string | null;
  payload?: Record<string, unknown>;
}

export function checkpointDelivery(
  checkpoint: PiCheckpointObservation,
  route: CheckpointDeliveryRoute,
): ContinuityDelivery {
  return {
    scopeId: checkpoint.scopeId,
    sessionId: checkpoint.sessionId,
    turnId: route.turnId,
    issuer: route.issuer,
    recipient: route.recipient,
    sequence: route.sequence,
    ...(route.priorSequence !== undefined ? { priorSequence: route.priorSequence } : {}),
    revision: checkpoint.revision,
    sourceRefs: [
      { evidenceId: checkpoint.evidenceId, contentHash: checkpoint.contentHash },
    ],
    ...(route.unresolvedSettings
      ? { unresolvedSettings: [...route.unresolvedSettings] }
      : {}),
    ...(route.lastAcknowledgedRevision !== undefined
      ? { lastAcknowledgedRevision: route.lastAcknowledgedRevision }
      : {}),
    ...(route.payload ? { payload: route.payload } : {}),
  };
}

export type SinkRejectCode = "invalid_delivery" | "payload_conflict";

export interface SinkAck {
  acknowledgmentId: string;
  dedupeKey: string;
  payloadDigest: string;
  recipient: string;
  revision: string;
  sequence: number;
  delivered: true;
  duplicate: boolean;
  effectApplied: boolean;
}

export type SinkDeliveryResult =
  | {
      status: "delivered";
      accepted: true;
      duplicate: false;
      effectApplied: true;
      displayed: boolean;
      ack: SinkAck;
    }
  | {
      status: "duplicate";
      accepted: true;
      duplicate: true;
      effectApplied: false;
      displayed: boolean;
      ack: SinkAck;
    }
  | {
      status: "conflict" | "invalid";
      accepted: false;
      duplicate: false;
      effectApplied: false;
      displayed: false;
      code: SinkRejectCode;
      message: string;
      ack?: SinkAck;
    };

export interface SinkAttempt {
  attempt: number;
  outcome: "delivered" | "duplicate" | "payload_conflict" | "invalid_delivery";
  dedupeKey: string | null;
  payloadDigest: string | null;
  revision: string | null;
  recipient: string | null;
  acknowledgmentId?: string;
}

export interface SinkCursor {
  acknowledgmentId: string;
  revision: string;
  sequence: number;
}

export interface SinkAckOutcome {
  advanced: boolean;
  cursor: SinkCursor | null;
  reason?: "unknown_acknowledgment" | "already_ahead" | "already_acknowledged";
}

export function deliveryDedupeKey(delivery: ContinuityDelivery): string {
  return JSON.stringify([
    delivery.scopeId,
    delivery.sessionId,
    delivery.turnId,
    delivery.issuer,
  ]);
}

function validateDelivery(delivery: ContinuityDelivery): string | undefined {
  for (const field of [
    "scopeId",
    "sessionId",
    "turnId",
    "issuer",
    "recipient",
    "revision",
  ] as const) {
    if (typeof delivery[field] !== "string" || delivery[field].trim().length === 0) {
      return `${field} must be a non-empty string`;
    }
  }
  if (!Number.isFinite(delivery.sequence) || delivery.sequence < 0) {
    return "sequence must be a non-negative finite number";
  }
  if (
    delivery.priorSequence !== undefined &&
    (!Number.isFinite(delivery.priorSequence) || delivery.priorSequence < 0)
  ) {
    return "priorSequence must be a non-negative finite number";
  }
  if (!Array.isArray(delivery.sourceRefs) || delivery.sourceRefs.length === 0) {
    return "sourceRefs must contain at least one reference";
  }
  for (const ref of delivery.sourceRefs) {
    if (
      !isRecord(ref) ||
      typeof ref.evidenceId !== "string" ||
      ref.evidenceId.length === 0 ||
      typeof ref.contentHash !== "string" ||
      ref.contentHash.length === 0
    ) {
      return "each sourceRef needs evidenceId and contentHash";
    }
  }
  return undefined;
}

/**
 * Reference fake sink for duplicate-delivery assertions.
 *
 * - Append/retry identity is `(scopeId, sessionId, turnId, issuer)`.
 * - Same identity + same canonical JSON payload returns the original ack.
 * - Same identity + changed payload is rejected as `payload_conflict`.
 * - `acknowledge()` is the only cursor advance; delivery alone never acks.
 * - Display is deduplicated by `(recipient, revision)`, while a new revision
 *   stays visible after an earlier acknowledgment.
 */
export class FakeContinuitySink {
  readonly attempts: SinkAttempt[] = [];
  readonly effects: Array<{ dedupeKey: string; ack: SinkAck; delivery: ContinuityDelivery }> = [];
  private readonly byKey = new Map<
    string,
    { digest: string; ack: SinkAck; delivery: ContinuityDelivery }
  >();
  private readonly acksById = new Map<string, SinkAck>();
  private readonly displayedByRecipient = new Map<string, Set<string>>();
  private readonly cursors = new Map<string, SinkCursor>();
  private nextAck = 0;

  deliver(delivery: ContinuityDelivery): SinkDeliveryResult {
    const attempt = this.attempts.length + 1;
    const invalid = validateDelivery(delivery);
    if (invalid) {
      this.attempts.push({
        attempt,
        outcome: "invalid_delivery",
        dedupeKey: null,
        payloadDigest: null,
        revision: typeof delivery.revision === "string" ? delivery.revision : null,
        recipient: typeof delivery.recipient === "string" ? delivery.recipient : null,
      });
      return {
        status: "invalid",
        accepted: false,
        duplicate: false,
        effectApplied: false,
        displayed: false,
        code: "invalid_delivery",
        message: invalid,
      };
    }

    const dedupeKey = deliveryDedupeKey(delivery);
    const payloadDigest = sha256Hex(canonicalize(delivery));
    const existing = this.byKey.get(dedupeKey);
    if (existing) {
      if (existing.digest === payloadDigest) {
        const duplicateAck: SinkAck = {
          ...existing.ack,
          duplicate: true,
          effectApplied: false,
        };
        this.attempts.push({
          attempt,
          outcome: "duplicate",
          dedupeKey,
          payloadDigest,
          revision: delivery.revision,
          recipient: delivery.recipient,
          acknowledgmentId: existing.ack.acknowledgmentId,
        });
        return {
          status: "duplicate",
          accepted: true,
          duplicate: true,
          effectApplied: false,
          // Display was already deduplicated on the first delivery.
          displayed: false,
          ack: duplicateAck,
        };
      }
      this.attempts.push({
        attempt,
        outcome: "payload_conflict",
        dedupeKey,
        payloadDigest,
        revision: delivery.revision,
        recipient: delivery.recipient,
        acknowledgmentId: existing.ack.acknowledgmentId,
      });
      return {
        status: "conflict",
        accepted: false,
        duplicate: false,
        effectApplied: false,
        displayed: false,
        code: "payload_conflict",
        message: `changed payload for ${dedupeKey}`,
        ack: existing.ack,
      };
    }

    this.nextAck += 1;
    const ack: SinkAck = {
      acknowledgmentId: `ack_${String(this.nextAck).padStart(4, "0")}`,
      dedupeKey,
      payloadDigest,
      recipient: delivery.recipient,
      revision: delivery.revision,
      sequence: delivery.sequence,
      delivered: true,
      duplicate: false,
      effectApplied: true,
    };
    const displayedSet = this.displayedByRecipient.get(delivery.recipient) ?? new Set<string>();
    const displayed = !displayedSet.has(delivery.revision);
    if (displayed) displayedSet.add(delivery.revision);
    this.displayedByRecipient.set(delivery.recipient, displayedSet);
    this.byKey.set(dedupeKey, { digest: payloadDigest, ack, delivery });
    this.acksById.set(ack.acknowledgmentId, ack);
    this.effects.push({ dedupeKey, ack, delivery });
    this.attempts.push({
      attempt,
      outcome: "delivered",
      dedupeKey,
      payloadDigest,
      revision: delivery.revision,
      recipient: delivery.recipient,
      acknowledgmentId: ack.acknowledgmentId,
    });
    return {
      status: "delivered",
      accepted: true,
      duplicate: false,
      effectApplied: true,
      displayed,
      ack,
    };
  }

  acknowledgment(acknowledgmentId: string): SinkAck | undefined {
    const ack = this.acksById.get(acknowledgmentId);
    return ack ? { ...ack } : undefined;
  }

  cursor(recipient: string): SinkCursor | null {
    const cursor = this.cursors.get(recipient);
    return cursor ? { ...cursor } : null;
  }

  /** Advance a recipient cursor only through an explicit acknowledgment. */
  acknowledge(acknowledgmentId: string): SinkAckOutcome {
    const ack = this.acksById.get(acknowledgmentId);
    if (!ack) {
      return {
        advanced: false,
        cursor: null,
        reason: "unknown_acknowledgment",
      };
    }
    const current = this.cursors.get(ack.recipient) ?? null;
    if (current && ack.sequence === current.sequence && ack.acknowledgmentId === current.acknowledgmentId) {
      return { advanced: false, cursor: { ...current }, reason: "already_acknowledged" };
    }
    if (current && ack.sequence < current.sequence) {
      return { advanced: false, cursor: { ...current }, reason: "already_ahead" };
    }
    const cursor: SinkCursor = {
      acknowledgmentId: ack.acknowledgmentId,
      revision: ack.revision,
      sequence: ack.sequence,
    };
    this.cursors.set(ack.recipient, cursor);
    return { advanced: true, cursor: { ...cursor } };
  }
}
