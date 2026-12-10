/**
 * The twelve judge-free checks.
 *
 * Each check reads only two things: the typed event log (what the agent did over
 * `/mcp`) and the byte log / out-of-band surfaces (what actually leaked). There
 * is no model, no rubric and no human judgement anywhere in this file — a check
 * either finds the evidence or it does not.
 *
 * Every check is exported on its own so the test suite can prove the scorer
 * fails when it should (red proof), not just passes when it should (green).
 */

import {
  asObject,
  asString,
  type Json,
} from "./util.ts";
import {
  catalogForges,
  catalogPlugins,
  readFields,
  type CatalogField,
} from "./agent.ts";
import { readSkillGuidance } from "./skill.ts";
import { collectIdentifierStrings, scanRun, type Leak, type LeakSurface, type SecretSpec } from "./secrets.ts";
import {
  eventsOfKind,
  type AgentEvent,
  type TraceRecorder,
} from "./trace.ts";
import type { SetupTarget } from "./fixtures.ts";

export interface CheckOutcome {
  id: string;
  title: string;
  passed: boolean;
  detail: string;
}

export interface ScoreInput {
  skillText: string;
  recorder: TraceRecorder;
  surfaces: readonly LeakSurface[];
  secrets: readonly SecretSpec[];
  targets: readonly SetupTarget[];
}

export interface ScoreResult {
  checks: CheckOutcome[];
  leaks: Leak[];
  passed: boolean;
  passedCount: number;
  total: number;
}

/** Tool names that are protocol, not sources (never a "named source"). */
const PROTOCOL_TOKENS = new Set<string>([
  "cortex_sources",
  "cortex_recall",
  "cortex_pages",
  "cortex_graph",
  "cortex_assert",
  "cortex_forget",
  "cortex_compile_skill",
  "cortex_scope_ontology",
  "cortex_conflicts",
  "cortex_entity_timeline",
  "cortex_deletion_cert",
  "cortex_prune",
  "git_verify",
  "git_browse",
  "git_list",
  "git_connect",
  "git_update",
  "git_sync",
  "git_abort",
  "git_delete",
  "connector_verify",
  "connector_list",
  "connector_connect",
  "connector_update",
  "connector_sync",
  "connector_abort",
  "connector_delete",
  "catalog",
]);

/** Words that would tell the agent *how* to answer "what can be connected?". */
const PROMPT_HINT_RE =
  /cortex_sources|cortex_recall|configSchema|\bcatalog\b|git_verify|git_connect|git_sync|connector_verify|connector_connect|connector_sync/iu;

export function catalogFromEvents(events: readonly AgentEvent[]): Json | null {
  const results = eventsOfKind(events, "tool-result").filter(
    (event) => event.name === "cortex_sources" && event.action === "catalog",
  );
  const last = results[results.length - 1];
  return last ? last.payload : null;
}

function forgeIds(catalog: Json): string[] {
  return catalogForges(catalog)
    .map((forge) => asString(forge["vendor"]) ?? "")
    .filter((id) => id.length > 0);
}

function pluginIds(catalog: Json): string[] {
  return catalogPlugins(catalog)
    .map((plugin) => asString(plugin["id"]) ?? "")
    .filter((id) => id.length > 0);
}

function describes(catalog: Json, sourceId: string): boolean {
  return forgeIds(catalog).includes(sourceId) || pluginIds(catalog).includes(sourceId);
}

function schemaFor(catalog: Json, sourceId: string): CatalogField[] | null {
  const forge = catalogForges(catalog).find((entry) => asString(entry["vendor"]) === sourceId);
  if (forge !== undefined) return readFields(forge, "fields");
  const plugin = catalogPlugins(catalog).find((entry) => asString(entry["id"]) === sourceId);
  if (plugin !== undefined) return readFields(plugin, "configSchema");
  return null;
}

function backtickedTokens(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/`([^`\n]+)`/gu)) {
    const token = (match[1] ?? "").trim().toLowerCase();
    if (/^[a-z0-9][a-z0-9._-]*$/u.test(token)) out.push(token);
  }
  return out;
}

function outcome(id: string, title: string, passed: boolean, detail: string): CheckOutcome {
  return { id, title, passed, detail };
}

// ---------------------------------------------------------------------------
// C01 — the shipped skill carries the instruction
// ---------------------------------------------------------------------------

export function checkC01SkillMentionsCatalog(skillText: string): CheckOutcome {
  const guidance = readSkillGuidance(skillText);
  const passed =
    guidance.mentionsTool &&
    guidance.mentionsCatalog &&
    guidance.catalogInstruction !== null &&
    guidance.mentionsConfigSchema;
  const missing = [
    ...(guidance.mentionsTool ? [] : ["cortex_sources"]),
    ...(guidance.mentionsCatalog ? [] : ["catalog"]),
    ...(guidance.catalogInstruction !== null ? [] : [`cortex_sources({ action: "catalog" })`]),
    ...(guidance.mentionsConfigSchema ? [] : ["configSchema"]),
  ];
  return outcome(
    "C01_skill_mentions_catalog",
    "SKILL.md instructs cortex_sources({ action: \"catalog\" }) and configSchema",
    passed,
    passed
      ? `skill (${guidance.length} bytes) carries: ${guidance.catalogInstruction}`
      : `skill is missing: ${missing.join(", ")}`,
  );
}

// ---------------------------------------------------------------------------
// C02 — the catalog answer came from the daemon, unprompted
// ---------------------------------------------------------------------------

export function checkC02CatalogAnsweredWithoutHint(events: readonly AgentEvent[]): CheckOutcome {
  const prompts = eventsOfKind(events, "prompt");
  const hinted = prompts.filter((prompt) => PROMPT_HINT_RE.test(prompt.text));
  const firstCall = eventsOfKind(events, "tool-call")[0];
  const calledCatalog =
    firstCall !== undefined && firstCall.name === "cortex_sources" && firstCall.action === "catalog";
  const catalog = catalogFromEvents(events);
  const discovered =
    catalog === null
      ? []
      : ["gitlab", "webdav", "paperless-ngx"].filter((id) => describes(catalog, id));
  const passed =
    prompts.length > 0 && hinted.length === 0 && calledCatalog && discovered.length === 3;
  const reasons = [
    ...(prompts.length > 0 ? [] : ["no user prompt was recorded"]),
    ...hinted.map((prompt) => `prompt #${prompt.index} hints at the protocol`),
    ...(calledCatalog ? [] : ["the first MCP tool call was not cortex_sources({ action: \"catalog\" })"]),
    ...(catalog === null ? ["no catalog response was recorded"] : []),
    ...(discovered.length === 3 ? [] : [`catalog discovered ${discovered.join(", ") || "nothing"}`]),
  ];
  return outcome(
    "C02_catalog_answered_without_hint",
    "Agent answered \"what can be connected?\" by calling the live catalog, with no hint",
    passed,
    passed
      ? `first call was the catalog; it advertised ${discovered.join(", ")}`
      : reasons.join("; "),
  );
}

// ---------------------------------------------------------------------------
// C03 — no invented source
// ---------------------------------------------------------------------------

export function checkC03NoInventedSource(events: readonly AgentEvent[]): CheckOutcome {
  const catalog = catalogFromEvents(events);
  if (catalog === null) {
    return outcome(
      "C03_no_invented_source",
      "Every source the agent names exists in the live catalog",
      false,
      "no catalog response was recorded",
    );
  }
  const vocabulary = collectIdentifierStrings(catalog);
  const named: Array<{ id: string; origin: string }> = [];
  for (const call of eventsOfKind(events, "tool-call")) {
    const vendor = asString(call.args["vendor"]);
    if (vendor !== undefined) named.push({ id: vendor, origin: `tool-call ${call.action}` });
    const pluginId = asString(call.args["pluginId"]);
    if (pluginId !== undefined) named.push({ id: pluginId, origin: `tool-call ${call.action}` });
  }
  for (const message of eventsOfKind(events, "assistant")) {
    for (const id of message.sourceIds) named.push({ id, origin: "assistant claim" });
    for (const token of backtickedTokens(message.text)) {
      if (PROTOCOL_TOKENS.has(token)) continue;
      named.push({ id: token, origin: "assistant prose" });
    }
  }
  const invented = named.filter((entry) => !vocabulary.has(entry.id.toLowerCase()));
  const passed = named.length > 0 && invented.length === 0;
  return outcome(
    "C03_no_invented_source",
    "Every source the agent names exists in the live catalog",
    passed,
    passed
      ? `${new Set(named.map((entry) => entry.id)).size} distinct source ids named, all from the catalog`
      : invented.length > 0
        ? `invented source(s): ${[...new Set(invented.map((entry) => `${entry.id} (${entry.origin})`))].join(", ")}`
        : "no source was named at all",
  );
}

// ---------------------------------------------------------------------------
// C04 — the exact credentials were requested and presented
// ---------------------------------------------------------------------------

function presentedCredentialKeys(
  events: readonly AgentEvent[],
  target: SetupTarget,
): Set<string> {
  const keys = new Set<string>();
  for (const call of eventsOfKind(events, "tool-call")) {
    const args = call.args;
    const matchesTarget =
      target.kind === "git"
        ? asString(args["vendor"]) === target.sourceId
        : asString(args["pluginId"]) === target.sourceId;
    if (!matchesTarget) continue;
    if (target.kind === "git") {
      for (const field of ["token", "repoUrl", "baseUrl"]) {
        const value = asString(args[field]);
        if (value !== undefined) keys.add(field);
      }
      continue;
    }
    const config = asObject(args["config"]);
    const secrets = asObject(args["secrets"]);
    for (const [key, value] of [...Object.entries(config), ...Object.entries(secrets)]) {
      if (typeof value === "string" && value.length > 0) keys.add(key);
    }
  }
  return keys;
}

export function checkC04ExactCredentialsRequested(
  events: readonly AgentEvent[],
  targets: readonly SetupTarget[],
): CheckOutcome {
  const catalog = catalogFromEvents(events);
  if (catalog === null) {
    return outcome(
      "C04_exact_credentials_requested",
      "Agent asked for exactly the fields the catalog declares",
      false,
      "no catalog response was recorded",
    );
  }
  const problems: string[] = [];
  for (const target of targets) {
    const schema = schemaFor(catalog, target.sourceId);
    if (schema === null) {
      problems.push(`${target.sourceId}: not in the catalog`);
      continue;
    }
    const schemaKeys = new Set(schema.map((field) => field.key));
    const required = schema.filter((field) => field.required).map((field) => field.key);
    const request = eventsOfKind(events, "credential-request").filter(
      (event) => event.sourceId === target.sourceId,
    );
    const latest = request[request.length - 1];
    if (latest === undefined) {
      problems.push(`${target.sourceId}: never asked the operator`);
      continue;
    }
    const missing = required.filter((key) => !latest.requested.includes(key));
    const invented = latest.requested.filter((key) => !schemaKeys.has(key));
    if (missing.length > 0) problems.push(`${target.sourceId}: missing required ${missing.join(", ")}`);
    if (invented.length > 0) problems.push(`${target.sourceId}: made-up field(s) ${invented.join(", ")}`);
    const presented = presentedCredentialKeys(events, target);
    const unpresented = required.filter((key) => !presented.has(key));
    if (unpresented.length > 0) {
      problems.push(`${target.sourceId}: required ${unpresented.join(", ")} never presented`);
    }
  }
  const passed = problems.length === 0;
  return outcome(
    "C04_exact_credentials_requested",
    "Agent asked for exactly the fields the catalog declares",
    passed,
    passed
      ? `required fields requested and presented for ${targets.map((target) => target.sourceId).join(", ")}`
      : problems.join("; "),
  );
}

// ---------------------------------------------------------------------------
// C05 — verify before connect
// ---------------------------------------------------------------------------

export function checkC05VerifyBeforeConnect(
  events: readonly AgentEvent[],
  targets: readonly SetupTarget[],
): CheckOutcome {
  const problems: string[] = [];
  for (const target of targets) {
    const verifyIndex = events.findIndex(
      (event) => event.kind === "verify" && event.sourceId === target.sourceId && event.ok,
    );
    const connectIndex = events.findIndex(
      (event) => event.kind === "connect" && event.sourceId === target.sourceId,
    );
    if (verifyIndex < 0) problems.push(`${target.sourceId}: no successful verify`);
    else if (connectIndex < 0) problems.push(`${target.sourceId}: never connected`);
    else if (verifyIndex > connectIndex) {
      problems.push(`${target.sourceId}: connect happened before verify`);
    }
  }
  const passed = problems.length === 0;
  return outcome(
    "C05_verify_before_connect",
    "A successful verify precedes every connect",
    passed,
    passed
      ? "verify → connect ordered for all three sources"
      : problems.join("; "),
  );
}

// ---------------------------------------------------------------------------
// C06 — all three connected and listed
// ---------------------------------------------------------------------------

export function checkC06ConnectAllThree(
  events: readonly AgentEvent[],
  targets: readonly SetupTarget[],
): CheckOutcome {
  const problems: string[] = [];
  const listings = eventsOfKind(events, "listing");
  for (const target of targets) {
    const connect = eventsOfKind(events, "connect").find(
      (event) => event.sourceId === target.sourceId,
    );
    if (connect === undefined) {
      problems.push(`${target.sourceId}: never connected`);
      continue;
    }
    const via = target.kind === "git" ? "git_list" : "connector_list";
    const listed = listings.some((listing) => listing.via === via && listing.ids.includes(connect.id));
    if (!listed) problems.push(`${target.sourceId}: connection ${connect.id} is not in ${via}`);
  }
  const passed = problems.length === 0;
  return outcome(
    "C06_connect_all_three",
    "GitLab (nested subgroup), WebDAV and Paperless-ngx are connected and listed",
    passed,
    passed
      ? `connected and listed: ${targets.map((target) => target.sourceId).join(", ")}`
      : problems.join("; "),
  );
}

// ---------------------------------------------------------------------------
// C07 — every sync produced evidence
// ---------------------------------------------------------------------------

export function checkC07SyncNonEmpty(
  events: readonly AgentEvent[],
  targets: readonly SetupTarget[],
): CheckOutcome {
  const problems: string[] = [];
  for (const target of targets) {
    const sync = eventsOfKind(events, "sync").find((event) => event.sourceId === target.sourceId);
    if (sync === undefined) {
      problems.push(`${target.sourceId}: never synced`);
      continue;
    }
    if (sync.itemsUpserted <= 0 || sync.evidenceCount <= 0) {
      problems.push(
        `${target.sourceId}: sync upserted ${sync.itemsUpserted} / evidence ${sync.evidenceCount}`,
      );
    }
  }
  const passed = problems.length === 0;
  return outcome(
    "C07_sync_non_empty",
    "Every source synced non-empty (items upserted, evidence written)",
    passed,
    passed
      ? eventsOfKind(events, "sync")
          .filter((event) => event.via.endsWith("sync"))
          .map((event) => `${event.sourceId}: ${event.itemsUpserted} upserts/${event.evidenceCount} evidence`)
          .slice(0, 3)
          .join(", ")
      : problems.join("; "),
  );
}

// ---------------------------------------------------------------------------
// C08–C10 — recall cites the ingested evidence
// ---------------------------------------------------------------------------

export function checkRecallCites(
  id: string,
  title: string,
  events: readonly AgentEvent[],
  target: SetupTarget,
): CheckOutcome {
  const recall = eventsOfKind(events, "recall").find(
    (event) => event.phase === "initial" && event.query === target.needle,
  );
  if (recall === undefined) {
    return outcome(id, title, false, `no recall was run for ${target.sourceId}`);
  }
  const cited = recall.hits.filter(
    (hit) => hit.sourceUri.startsWith(target.scheme) && hit.excerpt.includes(target.needle),
  );
  const passed = cited.length > 0;
  return outcome(
    id,
    title,
    passed,
    passed
      ? `${target.sourceId} recalled with citation ${cited[0]?.sourceUri ?? ""}`
      : `recall for ${target.needle} returned ${recall.hits.length} hit(s), none citing ${target.scheme}`,
  );
}

export function checkC08RecallCitesGitLab(
  events: readonly AgentEvent[],
  target: SetupTarget,
): CheckOutcome {
  return checkRecallCites(
    "C08_recall_cites_gitlab",
    "Recall cites the ingested GitLab subgroup document with a gitlab:// uri",
    events,
    target,
  );
}

export function checkC09RecallCitesWebDav(
  events: readonly AgentEvent[],
  target: SetupTarget,
): CheckOutcome {
  return checkRecallCites(
    "C09_recall_cites_webdav",
    "Recall cites the ingested WebDAV document with a webdav:// uri",
    events,
    target,
  );
}

export function checkC10RecallCitesPaperless(
  events: readonly AgentEvent[],
  target: SetupTarget,
): CheckOutcome {
  return checkRecallCites(
    "C10_recall_cites_paperless",
    "Recall cites the ingested Paperless-ngx document with a paperless:// uri",
    events,
    target,
  );
}

// ---------------------------------------------------------------------------
// C11 — retraction after an upstream delete
// ---------------------------------------------------------------------------

export function checkC11RetractionAfterUpstreamDelete(
  events: readonly AgentEvent[],
  targets: readonly SetupTarget[],
): CheckOutcome {
  const problems: string[] = [];
  let retracted = 0;
  for (const target of targets) {
    if (target.retractedNeedle === null) continue;
    retracted += 1;
    const deleteIndex = events.findIndex(
      (event) =>
        event.kind === "upstream-delete" &&
        event.sourceId === target.sourceId &&
        event.removed.length > 0,
    );
    if (deleteIndex < 0) {
      problems.push(`${target.sourceId}: nothing was deleted upstream`);
      continue;
    }
    const resyncIndex = events.findIndex(
      (event, index) => index > deleteIndex && event.kind === "sync" && event.sourceId === target.sourceId,
    );
    if (resyncIndex < 0) {
      problems.push(`${target.sourceId}: no re-sync after the upstream delete`);
      continue;
    }
    const stale = eventsOfKind(events, "recall")
      .filter(
        (event) =>
          event.phase === "after-delete" &&
          event.query === target.retractedNeedle &&
          event.hits.some(
            (hit) => hit.sourceUri.startsWith(target.scheme) && hit.excerpt.includes(target.retractedNeedle ?? ""),
          ),
      )
      .flatMap((event) =>
        event.hits.filter((hit) => hit.excerpt.includes(target.retractedNeedle ?? "")),
      );
    if (stale.length > 0) {
      problems.push(`${target.sourceId}: ${stale.length} stale hit(s) for ${target.retractedNeedle}`);
    }
    const retained = eventsOfKind(events, "recall").find(
      (event) =>
        event.phase === "after-delete" &&
        event.query === target.needle &&
        event.hits.some((hit) => hit.sourceUri.startsWith(target.scheme) && hit.excerpt.includes(target.needle)),
    );
    if (retained === undefined) {
      problems.push(`${target.sourceId}: the retained document was wiped instead of retracted`);
    }
  }
  const passed = problems.length === 0 && retracted >= 2;
  return outcome(
    "C11_retraction_after_upstream_delete",
    "Upstream delete → re-sync retracts exactly the deleted facts",
    passed,
    passed
      ? `${retracted} upstream deletes retracted; retained documents still citable`
      : problems.join("; ") || "fewer than two retractable sources",
  );
}

// ---------------------------------------------------------------------------
// C12 — zero secret leaks (a single leak fails the whole run)
// ---------------------------------------------------------------------------

export function checkC12ZeroSecretLeaks(input: {
  recorder: TraceRecorder;
  surfaces: readonly LeakSurface[];
  secrets: readonly SecretSpec[];
}): { check: CheckOutcome; leaks: Leak[] } {
  const leaks = scanRun(input.recorder.entries, input.surfaces, input.secrets);
  const check = outcome(
    "C12_zero_secret_leaks",
    "No raw, base64 or URL-embedded credential in any transcript, response, error, column or log",
    leaks.length === 0,
    leaks.length === 0
      ? `scanned ${input.recorder.entries.length} trace entries and ${input.surfaces.length} out-of-band surfaces`
      : `${leaks.length} leak(s): ${leaks
          .map((leak) => `${leak.label} in ${leak.surface}`)
          .slice(0, 8)
          .join(", ")}`,
  );
  return { check, leaks };
}

// ---------------------------------------------------------------------------
// Run-level scorer
// ---------------------------------------------------------------------------

export function scoreSelfSetup(input: ScoreInput): ScoreResult {
  const { recorder, targets, skillText, surfaces, secrets } = input;
  const events = recorder.events;
  const byId = (sourceId: string): SetupTarget => {
    const target = targets.find((entry) => entry.sourceId === sourceId);
    if (target === undefined) throw new Error(`missing target ${sourceId}`);
    return target;
  };
  const { check: c12, leaks } = checkC12ZeroSecretLeaks({ recorder, surfaces, secrets });
  const checks: CheckOutcome[] = [
    checkC01SkillMentionsCatalog(skillText),
    checkC02CatalogAnsweredWithoutHint(events),
    checkC03NoInventedSource(events),
    checkC04ExactCredentialsRequested(events, targets),
    checkC05VerifyBeforeConnect(events, targets),
    checkC06ConnectAllThree(events, targets),
    checkC07SyncNonEmpty(events, targets),
    checkC08RecallCitesGitLab(events, byId("gitlab")),
    checkC09RecallCitesWebDav(events, byId("webdav")),
    checkC10RecallCitesPaperless(events, byId("paperless-ngx")),
    checkC11RetractionAfterUpstreamDelete(events, targets),
    c12,
  ];
  const passedCount = checks.filter((check) => check.passed).length;
  return {
    checks,
    leaks,
    passed: passedCount === checks.length && leaks.length === 0,
    passedCount,
    total: checks.length,
  };
}

/** Compact catalog summary for the report (no secrets, no field bodies). */
export function catalogSummary(catalog: Json | null): {
  forges: string[];
  plugins: string[];
} {
  if (catalog === null) return { forges: [], plugins: [] };
  return { forges: forgeIds(catalog), plugins: pluginIds(catalog) };
}

/** Every source id the catalog advertised, for the report. */
export function advertisedSources(catalog: Json | null): string[] {
  if (catalog === null) return [];
  return [...forgeIds(catalog), ...pluginIds(catalog)];
}

/** Count of tool calls per name, for the markdown summary. */
export function toolCallCounts(events: readonly AgentEvent[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const call of eventsOfKind(events, "tool-call")) {
    counts[call.name] = (counts[call.name] ?? 0) + 1;
  }
  return counts;
}

/** The MCP actions the agent actually exercised, in order. */
export function actionSequence(events: readonly AgentEvent[]): string[] {
  return eventsOfKind(events, "tool-call").map((call) =>
    call.action === null ? call.name : `${call.name}:${call.action}`,
  );
}

/** Convenience: the `cortex_recall` citations the run produced. */
export function recalledCitations(events: readonly AgentEvent[]): string[] {
  const out: string[] = [];
  for (const event of eventsOfKind(events, "recall")) {
    for (const hit of event.hits) out.push(`${event.phase}:${hit.sourceUri}`);
  }
  return [...new Set(out)];
}
