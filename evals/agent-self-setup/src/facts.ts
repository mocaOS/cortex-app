/**
 * Tamper-evident run facts.
 *
 * Every check that grades *what the daemon answered* reads this module, not the
 * agent's own narration. The facts are derived by re-pairing the MCP bridge's
 * ordered `tool-call` / `tool-result` events — the same bytes that were on the
 * wire — so an agent that merely *says* it verified, connected or synced proves
 * nothing. This also makes `--live` scoreable on all twelve checks: an LLM that
 * drives the tools itself is graded from the identical evidence.
 *
 * Only two things here are not daemon answers, and both belong to the operator:
 * `upstream-delete` (the human deleted a file) and the credential exchange.
 */

import {
  asArray,
  asNumber,
  asObject,
  asString,
} from "./util.ts";
import type { AgentEvent, EventOf } from "./trace.ts";
import type { SetupTarget } from "./fixtures.ts";

export interface BridgeCall {
  /** Index of the `tool-call` event in the ordered event log. */
  callIndex: number;
  /** Index of the paired `tool-result` event, or `-1` when the call threw. */
  resultIndex: number;
  name: string;
  action: string | null;
  args: Record<string, unknown>;
  ok: boolean;
  payload: Record<string, unknown>;
}

/** Pair each `tool-call` with the `tool-result` the bridge recorded for it. */
export function bridgeCalls(events: readonly AgentEvent[]): BridgeCall[] {
  const calls: BridgeCall[] = [];
  let open: BridgeCall | null = null;
  for (const [index, event] of events.entries()) {
    if (event.kind === "tool-call") {
      const call: BridgeCall = {
        callIndex: index,
        resultIndex: -1,
        name: event.name,
        action: event.action,
        args: event.args,
        ok: false,
        payload: {},
      };
      calls.push(call);
      open = call;
      continue;
    }
    if (event.kind !== "tool-result") continue;
    const call = open;
    if (call === null || call.resultIndex >= 0) continue;
    call.resultIndex = index;
    call.ok = event.ok;
    call.payload = event.payload;
    open = null;
  }
  return calls;
}

export interface VerifyFact {
  callIndex: number;
  /** `git_verify` or `connector_verify`. */
  action: string;
}

export interface ConnectFact {
  callIndex: number;
  /** `git_connect` or `connector_connect`. */
  action: string;
  /** Connection id (`git_list`) or source id (`connector_list`). */
  id: string;
}

export interface ListingFact {
  callIndex: number;
  action: string;
}

export interface SyncFact {
  callIndex: number;
  action: string;
  itemsUpserted: number;
  itemsDeleted: number;
  evidenceCount: number;
}

export interface SourceFacts {
  sourceId: string;
  kind: SetupTarget["kind"];
  /** First successful verify in the MCP trace. */
  verify: VerifyFact | null;
  /** First successful connect in the MCP trace. */
  connect: ConnectFact | null;
  /** A `git_list` / `connector_list` that returned the connection id. */
  listing: ListingFact | null;
  /** Every sync for this connection, in call order. */
  syncs: SyncFact[];
}

export interface RecallHit {
  sourceUri: string;
  excerpt: string;
}

export interface RecallFact {
  callIndex: number;
  query: string;
  hits: RecallHit[];
}

export interface DeleteFact {
  /** Index of the `upstream-delete` event (an operator action, not a daemon answer). */
  callIndex: number;
  sourceId: string;
  removed: string[];
}

export interface RunFacts {
  calls: BridgeCall[];
  sources: Map<string, SourceFacts>;
  recalls: RecallFact[];
  deletes: DeleteFact[];
  /** Upstream deletes recorded as events (typed convenience). */
  deleteEvents: Array<EventOf<"upstream-delete">>;
}

function verifyFact(call: BridgeCall, target: SetupTarget): VerifyFact | null {
  if (call.resultIndex < 0) return null;
  if (target.kind === "git") {
    if (call.action !== "git_verify") return null;
    if (asString(call.args["vendor"]) !== target.sourceId) return null;
    if (call.payload["valid"] !== true) return null;
    return { callIndex: call.callIndex, action: "git_verify" };
  }
  if (call.action !== "connector_verify") return null;
  if (asString(call.args["pluginId"]) !== target.sourceId) return null;
  if (call.payload["ok"] !== true) return null;
  return { callIndex: call.callIndex, action: "connector_verify" };
}

function connectFact(call: BridgeCall, target: SetupTarget): ConnectFact | null {
  if (call.resultIndex < 0 || !call.ok) return null;
  if (target.kind === "git") {
    if (call.action !== "git_connect") return null;
    if (asString(call.args["vendor"]) !== target.sourceId) return null;
    const id = asString(asObject(call.payload["connection"])["id"]);
    return id === undefined ? null : { callIndex: call.callIndex, action: "git_connect", id };
  }
  if (call.action !== "connector_connect") return null;
  if (asString(call.args["pluginId"]) !== target.sourceId) return null;
  const id = asString(asObject(call.payload["source"])["id"]);
  return id === undefined ? null : { callIndex: call.callIndex, action: "connector_connect", id };
}

function listingFact(call: BridgeCall, target: SetupTarget, id: string): ListingFact | null {
  if (call.resultIndex < 0 || !call.ok) return null;
  const action = target.kind === "git" ? "git_list" : "connector_list";
  if (call.action !== action) return null;
  const key = target.kind === "git" ? "connections" : "sources";
  const ids = asArray(call.payload[key])
    .map(asObject)
    .map((entry) => asString(entry["id"]) ?? "");
  return ids.includes(id) ? { callIndex: call.callIndex, action } : null;
}

function syncFacts(call: BridgeCall, target: SetupTarget, connectionId: string): SyncFact | null {
  if (call.resultIndex < 0) return null;
  if (asString(call.args["id"]) !== connectionId) return null;
  const result = asObject(call.payload["result"]);
  if (target.kind === "git") {
    if (call.action !== "git_sync") return null;
    return {
      callIndex: call.callIndex,
      action: "git_sync",
      itemsUpserted: asNumber(result["filesIngested"]) ?? 0,
      itemsDeleted: asNumber(result["filesForgotten"]) ?? 0,
      evidenceCount: asNumber(result["evidenceCount"]) ?? 0,
    };
  }
  if (call.action !== "connector_sync") return null;
  return {
    callIndex: call.callIndex,
    action: "connector_sync",
    itemsUpserted: asNumber(result["itemsUpserted"]) ?? 0,
    itemsDeleted: asNumber(result["itemsDeleted"]) ?? 0,
    evidenceCount: asNumber(result["evidenceCount"]) ?? 0,
  };
}

function recallFacts(calls: readonly BridgeCall[]): RecallFact[] {
  const recalls: RecallFact[] = [];
  for (const call of calls) {
    if (call.name !== "cortex_recall" || call.resultIndex < 0) continue;
    recalls.push({
      callIndex: call.callIndex,
      query: asString(call.args["query"]) ?? "",
      hits: asArray(call.payload["items"]).map(asObject).map((item) => ({
        sourceUri: asString(item["sourceUri"]) ?? "",
        excerpt: asString(item["content"]) ?? "",
      })),
    });
  }
  return recalls;
}

/** Derive every graded fact from the ordered bridge + operator trace. */
export function deriveRunFacts(
  events: readonly AgentEvent[],
  targets: readonly SetupTarget[],
): RunFacts {
  const calls = bridgeCalls(events);
  const sources = new Map<string, SourceFacts>();
  for (const target of targets) {
    const facts: SourceFacts = {
      sourceId: target.sourceId,
      kind: target.kind,
      verify: null,
      connect: null,
      listing: null,
      syncs: [],
    };
    for (const call of calls) {
      if (facts.verify === null) {
        const verify = verifyFact(call, target);
        if (verify !== null) facts.verify = verify;
      }
      if (facts.connect === null) {
        const connect = connectFact(call, target);
        if (connect !== null) facts.connect = connect;
      }
    }
    const connectionId = facts.connect?.id;
    if (connectionId !== undefined) {
      for (const call of calls) {
        const sync = syncFacts(call, target, connectionId);
        if (sync !== null) facts.syncs.push(sync);
        if (facts.listing === null) {
          const listing = listingFact(call, target, connectionId);
          if (listing !== null) facts.listing = listing;
        }
      }
    }
    sources.set(target.sourceId, facts);
  }

  const deletes: DeleteFact[] = [];
  const deleteEvents: Array<EventOf<"upstream-delete">> = [];
  for (const [index, event] of events.entries()) {
    if (event.kind !== "upstream-delete") continue;
    deleteEvents.push(event);
    deletes.push({ callIndex: index, sourceId: event.sourceId, removed: [...event.removed] });
  }

  return { calls, sources, recalls: recallFacts(calls), deletes, deleteEvents };
}

/** The first sync that actually wrote evidence, per source. */
export function firstProductiveSync(facts: SourceFacts): SyncFact | null {
  return facts.syncs.find((sync) => sync.itemsUpserted > 0 && sync.evidenceCount > 0) ?? null;
}

/** Every recall of `needle` at a call index after `after`. */
export function recallsAfter(
  recalls: readonly RecallFact[],
  needle: string,
  after: number,
): RecallFact[] {
  return recalls.filter((recall) => recall.callIndex > after && recall.query === needle);
}
