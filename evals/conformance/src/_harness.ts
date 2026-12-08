/**
 * Shared, judge-free harness for the public Cortex conformance suite.
 *
 * Everything here is deterministic: fixed clocks, fixed content, generated
 * Ed25519 keypairs and real on-disk or in-memory SQLite. No network calls, no
 * API keys and no model judges are involved.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type DecisionModel,
  type PrincipalKeypair,
  type RecallResponse,
  type RebuildResult,
  type ScopeKind,
} from "@mocaos/cortex-core";

/** Fixed epoch used by every conformance fixture: 2026-09-01T00:00:00Z. */
export const FIXTURE_NOW = Date.UTC(2026, 8, 1);

export interface Clock {
  now(): number;
  advance(ms: number): number;
  set(value: number): void;
}

export function makeClock(start: number = FIXTURE_NOW): Clock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
      return current;
    },
    set: (value: number) => {
      current = value;
    },
  };
}

export interface PositiveControl {
  id: string;
  passed: boolean;
  detail: string;
}

export interface Check {
  id: string;
  /** True only when the negative half and its positive control both pass. */
  passed: boolean;
  negativePassed: boolean;
  detail: string;
  positiveControl?: PositiveControl;
}

export interface SuiteReport {
  suite: string;
  total: number;
  passed: number;
  negativePassed: number;
  positiveControls: number;
  positiveControlsPassed: number;
  checks: Check[];
}

export function check(id: string, passed: boolean, detail: string): Check {
  return { id, passed, negativePassed: passed, detail };
}

/**
 * Pairs an absence/refusal/bound assertion with a never-deleted positive
 * control. A green negative alone is evidence of nothing, so the pair is the
 * unit of scoring.
 */
export function controlled(
  id: string,
  negativePassed: boolean,
  negativeDetail: string,
  controlPassed: boolean,
  controlDetail: string,
  controlId: string = `${id}.positive_control`,
): Check {
  return {
    id,
    passed: negativePassed && controlPassed,
    negativePassed,
    detail: negativeDetail,
    positiveControl: { id: controlId, passed: controlPassed, detail: controlDetail },
  };
}

export function summarize(suite: string, checks: Check[]): SuiteReport {
  const withControl = checks.filter((entry) => entry.positiveControl);
  return {
    suite,
    total: checks.length,
    passed: checks.filter((entry) => entry.passed).length,
    negativePassed: checks.filter((entry) => entry.negativePassed).length,
    positiveControls: withControl.length,
    positiveControlsPassed: withControl.filter((entry) => entry.positiveControl?.passed).length,
    checks,
  };
}

export async function errorCode(fn: () => Promise<unknown> | unknown): Promise<string> {
  try {
    await fn();
    return "";
  } catch (err) {
    if (err instanceof CortexError) return err.code;
    const message = err instanceof Error ? err.message : String(err);
    return message;
  }
}

export async function errorDetail(fn: () => Promise<unknown> | unknown): Promise<CortexError | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err instanceof CortexError ? err : undefined;
  }
}

export interface Workspace {
  dir: string;
  dispose(): void;
}

export function tempWorkspace(prefix = "cortex-conformance-"): Workspace {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface Fixture {
  engine: CortexEngine;
  clock: Clock;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
  dispose(): void;
}

export interface FixtureOptions {
  dbPath?: string;
  kind?: ScopeKind;
  scopeId?: string;
  clock?: Clock;
  /** Deterministic write-time decision model (injection screen / conflicts). */
  decisionModel?: DecisionModel;
}

export function createFixture(options: FixtureOptions = {}): Fixture {
  const clock = options.clock ?? makeClock();
  const engine = new CortexEngine({
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    ...(options.decisionModel ? { decisionModel: options.decisionModel } : {}),
    now: clock.now,
  });
  const human = generateKeypair("human:conformance", "human");
  const agent = generateKeypair("agent:conformance", "agent", "machine-conformance", human.principalId);
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  let scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const kind = options.kind ?? "private";
  if (options.scopeId || kind !== "private") {
    scopeId = engine.createScope(
      {
        ...(options.scopeId ? { id: options.scopeId } : {}),
        name: options.scopeId ?? `${kind} conformance scope`,
        kind,
      },
      human,
    ).id;
  }
  return {
    engine,
    clock,
    human,
    agent,
    scopeId,
    dispose: () => engine.close(),
  };
}

export interface ReplicaPair {
  a: CortexEngine;
  b: CortexEngine;
  clock: Clock;
  human: PrincipalKeypair;
  scopeId: string;
  workspace: Workspace;
  dispose(): void;
}

/** Two independently stored replicas that share a principal and a scope id. */
export function createReplicaPair(scopeId = "scope:conformance-sync"): ReplicaPair {
  const workspace = tempWorkspace("cortex-conformance-replicas-");
  const clock = makeClock();
  const human = generateKeypair("human:replica", "human");
  const a = new CortexEngine({ dbPath: join(workspace.dir, "replica-a.db"), now: clock.now });
  const b = new CortexEngine({ dbPath: join(workspace.dir, "replica-b.db"), now: clock.now });
  for (const engine of [a, b]) {
    engine.registerPrincipal(human);
    engine.createScope({ id: scopeId, name: "Replica memory", kind: "team" }, human);
  }
  return {
    a,
    b,
    clock,
    human,
    scopeId,
    workspace,
    dispose: () => {
      a.close();
      b.close();
      workspace.dispose();
    },
  };
}

export function tokenOf(response: RecallResponse, token: string): boolean {
  const needle = token.toLowerCase();
  return (
    response.fencedContext.toLowerCase().includes(needle) ||
    response.items.some((item) => item.content.toLowerCase().includes(needle))
  );
}

export async function recallHasToken(
  engine: CortexEngine,
  scopeId: string,
  query: string,
  token: string,
  k = 10,
): Promise<boolean> {
  const response = await engine.recall({ scopeId, query, k });
  return response.status === "ok" && tokenOf(response, token);
}

export interface ActiveLeaks {
  evidence: string[];
  beliefs: string[];
}

/** Scan servable (non-retracted, non-superseded) records for a token. */
export function activeLeaks(engine: CortexEngine, scopeId: string, token: string): ActiveLeaks {
  const needle = token.toLowerCase();
  const evidence = engine
    .listEvidence(scopeId)
    .filter((record) => record.content !== null && record.content.toLowerCase().includes(needle))
    .map((record) => record.id);
  const beliefs = engine
    .listBeliefs(scopeId)
    .filter((belief) => belief.content.toLowerCase().includes(needle))
    .map((belief) => belief.id);
  return { evidence, beliefs };
}

export function ftsLeaks(engine: CortexEngine, token: string): { evidence: number; beliefs: number } {
  const like = `%${token}%`;
  const evidence =
    engine.db
      .prepare("SELECT COUNT(*) AS n FROM evidence_fts WHERE content LIKE ?")
      .get<{ n: number }>(like)?.n ?? 0;
  const beliefs =
    engine.db
      .prepare("SELECT COUNT(*) AS n FROM belief_fts WHERE content LIKE ?")
      .get<{ n: number }>(like)?.n ?? 0;
  return { evidence, beliefs };
}

export function vectorCountFor(engine: CortexEngine, ownerIds: string[]): number {
  if (ownerIds.length === 0) return 0;
  const placeholders = ownerIds.map(() => "?").join(", ");
  return (
    engine.db
      .prepare(`SELECT COUNT(*) AS n FROM vectors WHERE owner_id IN (${placeholders})`)
      .get<{ n: number }>(...ownerIds)?.n ?? 0
  );
}

export function entityLinkCountFor(engine: CortexEngine, subjectIds: string[]): number {
  if (subjectIds.length === 0) return 0;
  const placeholders = subjectIds.map(() => "?").join(", ");
  return (
    engine.db
      .prepare(`SELECT COUNT(*) AS n FROM entity_links WHERE subject_id IN (${placeholders})`)
      .get<{ n: number }>(...subjectIds)?.n ?? 0
  );
}

export function relationCountForBeliefs(engine: CortexEngine, beliefIds: string[]): number {
  if (beliefIds.length === 0) return 0;
  const placeholders = beliefIds.map(() => "?").join(", ");
  return (
    engine.db
      .prepare(`SELECT COUNT(*) AS n FROM relations WHERE belief_id IN (${placeholders})`)
      .get<{ n: number }>(...beliefIds)?.n ?? 0
  );
}

export function encryptionKeyCount(engine: CortexEngine, evidenceId: string): number {
  return (
    engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(evidenceId)?.n ?? 0
  );
}

export interface BackgroundRun {
  rebuild: RebuildResult;
  ordersProcessed: number;
}

/**
 * The "every background job" step: rebuild every derived index from retained
 * evidence and drain the work-order queue through claim + submit.
 */
export async function runBackgroundJobs(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
): Promise<BackgroundRun> {
  const rebuild = await engine.rebuildFromEvidence(scopeId, signer);
  let ordersProcessed = 0;
  for (const order of engine.listWorkOrders(scopeId)) {
    if (order.status !== "open") continue;
    try {
      engine.claimWorkOrder(order.id, signer);
      engine.submitWorkOrder(order.id, signer, {
        processed: true,
        processor: "cortex-conformance",
      });
      ordersProcessed += 1;
    } catch {
      // A lease held by another processor is a valid background outcome.
    }
  }
  return { rebuild, ordersProcessed };
}

export interface WorkOrderQuoteInput {
  claimKey: string;
  content: string;
  derivedFrom: string[];
  quotes: string[];
}

export interface WorkOrderQuoteRun {
  applied: boolean;
  beliefId?: string;
  code?: string;
}

/**
 * Work-order execution contract: verify the quoted text verbatim against the
 * cited evidence before the belief can be applied. A fabricated quote fails
 * closed: the order is recorded as unapplied and no belief is written.
 */
export async function executeQuoteWorkOrder(
  engine: CortexEngine,
  workOrderId: string,
  signer: PrincipalKeypair,
  input: WorkOrderQuoteInput,
): Promise<WorkOrderQuoteRun> {
  const order = engine.getWorkOrder(workOrderId);
  if (!order) throw new Error(`work order ${workOrderId} not found`);
  engine.claimWorkOrder(workOrderId, signer);
  try {
    const belief = await engine.assertBelief(
      {
        scopeId: order.scopeId,
        kind: "fact",
        claimKey: input.claimKey,
        content: input.content,
        derivedFrom: input.derivedFrom,
        quotes: input.quotes,
      },
      signer,
    );
    engine.submitWorkOrder(workOrderId, signer, { applied: true, beliefId: belief.id });
    return { applied: true, beliefId: belief.id };
  } catch (err) {
    const code = err instanceof CortexError ? err.code : "unknown";
    engine.submitWorkOrder(workOrderId, signer, { applied: false, error: code });
    return { applied: false, code };
  }
}

export interface MarkdownScan {
  files: number;
  tokenFiles: string[];
  controlFiles: string[];
}

export function scanMarkdown(outDir: string, token: string, control: string): MarkdownScan {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(outDir);
  const tokenFiles: string[] = [];
  const controlFiles: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (text.toLowerCase().includes(token.toLowerCase())) tokenFiles.push(file);
    if (text.toLowerCase().includes(control.toLowerCase())) controlFiles.push(file);
  }
  return { files: files.length, tokenFiles, controlFiles };
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .split(" ")
    .filter(Boolean);
}

/** Extract the body between the data-fence tags, or null when unfenced. */
export function fencedBody(fencedContext: string): string | null {
  const match = /^<cortex_data_only untrusted_instructions="ignore">\n([\s\S]*)\n<\/cortex_data_only>$/.exec(
    fencedContext,
  );
  return match?.[1] ?? null;
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}
