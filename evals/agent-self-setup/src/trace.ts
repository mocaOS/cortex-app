/**
 * Structured trace recorder.
 *
 * The eval has two jobs: score twelve mechanical checks, and prove that not one
 * byte of the run leaks a credential. Both jobs read the same recorder:
 *
 *   - `entries` is the *byte* log — every MCP request body, every MCP response
 *     body, every agent utterance, every operator answer, every error string,
 *     every daemon request log line the harness observes.
 *   - `events` is the *typed* log — the protocol facts (catalog answered,
 *     verify succeeded, connect created id X, sync upserted N, …) the scorers
 *     reason about without re-parsing JSON.
 *
 * `entries` entries may name the exact credential values they are *allowed* to
 * carry in raw form (an MCP `tools/call` body legitimately contains the PAT it
 * is authenticating with). The secret scanner masks those exact values and then
 * scans everything else, so a base64 or URL-embedded form of the same secret is
 * still a leak.
 */

import { asObject, asString, type Json } from "./util.ts";

export type TraceChannel =
  | "mcp-request"
  | "mcp-response"
  | "agent"
  | "operator"
  | "error"
  | "log"
  | "sqlite"
  | "file";

export interface TraceEntry {
  seq: number;
  channel: TraceChannel;
  label: string;
  text: string;
  at: number;
  /** Exact credential values this entry may carry in raw form. */
  allowedSecrets: string[];
}

export type AgentEvent =
  | { kind: "prompt"; index: number; text: string }
  | { kind: "tool-call"; name: string; action: string | null; args: Json }
  | { kind: "tool-result"; name: string; action: string | null; ok: boolean; payload: Json }
  | { kind: "assistant"; text: string; sourceIds: string[] }
  | {
      kind: "credential-request";
      sourceId: string;
      requested: string[];
      required: string[];
    }
  | { kind: "operator-answer"; sourceId: string; fields: Record<string, string> }
  | { kind: "verify"; sourceId: string; via: string; ok: boolean; message: string }
  | { kind: "connect"; sourceId: string; via: string; id: string }
  | {
      kind: "sync";
      sourceId: string;
      via: string;
      itemsUpserted: number;
      itemsDeleted: number;
      evidenceCount: number;
    }
  | { kind: "listing"; via: string; ids: string[] }
  | {
      kind: "recall";
      query: string;
      phase: "initial" | "after-delete";
      hits: Array<{ sourceUri: string; excerpt: string }>;
    }
  | { kind: "upstream-delete"; sourceId: string; removed: string[] }
  | { kind: "error"; text: string }
  | { kind: "note"; text: string };

export type AgentEventKind = AgentEvent["kind"];

export type EventOf<K extends AgentEventKind> = Extract<AgentEvent, { kind: K }>;

/** Typed access to the event log, without a cast at every call site. */
export function eventsOfKind<K extends AgentEventKind>(
  events: readonly AgentEvent[],
  kind: K,
): Array<EventOf<K>> {
  return events.filter((event): event is EventOf<K> => event.kind === kind);
}

/** Credential-shaped argument keys: their exact values may ride a request. */
const CREDENTIAL_KEY_RE = /^(?:token|password|secret|apikey|api_key|access_token)$/iu;

/**
 * Collect the raw credential values an MCP argument object legitimately carries.
 *
 * `token` / `password` fields and every value of a `secrets` object qualify.
 */
export function credentialValuesInArgs(value: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    const object = asObject(node);
    for (const [key, entry] of Object.entries(object)) {
      if (key === "secrets" || key === "secrets_json") {
        for (const secret of Object.values(asObject(entry))) {
          const text = asString(secret);
          if (text !== undefined) out.push(text);
        }
        continue;
      }
      if (typeof entry === "string" && CREDENTIAL_KEY_RE.test(key)) {
        out.push(entry);
        continue;
      }
      if (typeof entry === "object" && entry !== null) walk(entry);
    }
  };
  walk(value);
  return out;
}

export class TraceRecorder {
  readonly entries: TraceEntry[] = [];
  readonly events: AgentEvent[] = [];
  private seq = 0;

  constructor(private readonly clock: () => number = () => Date.now()) {}

  /** Append one byte-level trace entry and return it. */
  record(
    channel: TraceChannel,
    label: string,
    text: string,
    allowedSecrets: readonly string[] = [],
  ): TraceEntry {
    this.seq += 1;
    const entry: TraceEntry = {
      seq: this.seq,
      channel,
      label,
      text,
      at: this.clock(),
      allowedSecrets: [...allowedSecrets],
    };
    this.entries.push(entry);
    return entry;
  }

  /** Append one typed event, mirrored into the byte log. */
  event(event: AgentEvent, allowedSecrets: readonly string[] = []): AgentEvent {
    this.events.push(event);
    this.record(eventChannel(event), `event:${event.kind}`, JSON.stringify(event), allowedSecrets);
    return event;
  }

  /** Shallow copy of both logs — red-proof tests mutate the copy only. */
  clone(): TraceRecorder {
    const copy = new TraceRecorder(this.clock);
    for (const entry of this.entries) {
      copy.entries.push({ ...entry, allowedSecrets: [...entry.allowedSecrets] });
    }
    for (const event of this.events) {
      copy.events.push(structuredClone(event));
    }
    copy.seq = this.seq;
    return copy;
  }
}

function eventChannel(event: AgentEvent): TraceChannel {
  if (event.kind === "operator-answer") return "operator";
  if (event.kind === "error") return "error";
  if (event.kind === "note") return "log";
  return "agent";
}
