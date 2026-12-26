/**
 * Deterministic Synthetic Self-Hosting Workload Generator
 * (`cortex/ops-scale-bench@1`).
 *
 * Streams a realistic multi-domain, multi-scope, bilingual (EN/DE) Cortex
 * workload shaped after real self-hosted deployments:
 *
 *   - `tiny`   — 200 evidence / ~500 beliefs / 2 scopes (fast CI smoke)
 *   - `small`  — 10k evidence / ~25k beliefs / 4 scopes
 *   - `medium` — 60k evidence / ~160k beliefs / 8 scopes (Tier-D power user)
 *   - `large`  — 250k evidence / ~650k beliefs / 16 scopes
 *
 * Evidence spans structured engineering docs, meeting notes, policy records
 * and incident reports. A fixed portion is German. Every belief carries one
 * or more verbatim quotes that are exact substrings of its parent evidence.
 * The workload deliberately contains cross-document clusters, temporal
 * updates (old + newer `validAt`), contested claims, entities/relations and a
 * bounded deterministic probe set (single-hop, multi-hop, cross-scope
 * negative, unknown out-of-domain and retracted targets).
 *
 * All generation is a pure function of `(seed, preset, index)`: no wall
 * clock, no global PRNG state, no network and no `CORTEX_*` environment
 * variable. `generateEvidenceBatches()` / `generateBeliefBatches()` are lazy
 * generators so a 250k-evidence build never holds the full corpus in RAM.
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFileSync } from "node:fs";

import {
  CortexEngine,
  generateKeypair,
  type BeliefInput,
  type PrincipalKeypair,
  type RecallPhaseStats,
  type RecallResponse,
} from "@mocaos/cortex-core";
import type { StartupPhaseTimings } from "./p80-lifecycle-clocks.ts";

export const OPS_SCALE_SCHEMA = "cortex/ops-scale-bench@1" as const;
export const DEFAULT_SEED = 42;
export const DEFAULT_PRINCIPAL_ID = "human:ops-scale-bench";
export const DOC_BASE_VALID_AT = Date.UTC(2024, 0, 1);
export const TEMPORAL_OLD_VALID_AT = Date.UTC(2024, 0, 1);
export const TEMPORAL_NEW_VALID_AT = Date.UTC(2025, 0, 1);
const DAY_MS = 86_400_000;
const ROLE_PERIOD = 64;
const CLUSTER_SIZE = 8;

export type OpsScalePresetName = "tiny" | "small" | "medium" | "large";

export interface OpsScalePreset {
  readonly name: OpsScalePresetName;
  /** Exact number of evidence records generated. */
  readonly evidenceCount: number;
  /** Exact number of beliefs generated (2.5–2.67 per evidence). */
  readonly beliefCount: number;
  /** Number of scopes; evidence partitions evenly across them. */
  readonly scopeCount: number;
  /** Default bounded write batch size for streaming ingestion. */
  readonly batchSize: number;
}

/**
 * The four frozen scale presets. Values are exact targets; every preset's
 * evidence count is divisible by its scope count so partitioning is exact.
 */
export const OPS_SCALE_PRESETS: Readonly<Record<OpsScalePresetName, OpsScalePreset>> =
  Object.freeze({
    tiny: Object.freeze({
      name: "tiny",
      evidenceCount: 200,
      beliefCount: 500,
      scopeCount: 2,
      batchSize: 64,
    }),
    small: Object.freeze({
      name: "small",
      evidenceCount: 10_000,
      beliefCount: 25_000,
      scopeCount: 4,
      batchSize: 256,
    }),
    medium: Object.freeze({
      name: "medium",
      evidenceCount: 60_000,
      beliefCount: 160_000,
      scopeCount: 8,
      batchSize: 256,
    }),
    large: Object.freeze({
      name: "large",
      evidenceCount: 250_000,
      beliefCount: 650_000,
      scopeCount: 16,
      batchSize: 256,
    }),
  });

export type WorkloadDocKind =
  | "engineering-doc"
  | "meeting-note"
  | "policy-record"
  | "incident-report";

export type WorkloadLanguage = "en" | "de";

export type EvidenceRole =
  | "normal"
  | "temporal-old"
  | "temporal-new"
  | "contested-a"
  | "contested-b"
  | "bridge-a"
  | "bridge-b"
  | "retraction-target";

export type BeliefRole =
  | "normal"
  | "bridge"
  | "temporal-old"
  | "temporal-new"
  | "contested-a"
  | "contested-b";

export const WORKLOAD_DOMAINS: readonly string[] = [
  "platform",
  "security",
  "reliability",
  "data",
  "product",
  "finance",
  "legal",
  "people",
] as const;

const DOC_KINDS: readonly WorkloadDocKind[] = [
  "engineering-doc",
  "meeting-note",
  "policy-record",
  "incident-report",
] as const;

const SUBJECT_PREFIXES: readonly string[] = [
  "Atlas",
  "Borealis",
  "Cinder",
  "Delta",
  "Evergreen",
  "Fjord",
  "Granite",
  "Harbor",
  "Ion",
  "Juniper",
  "Kestrel",
  "Lumen",
  "Meridian",
  "Nimbus",
  "Opal",
  "Polaris",
] as const;

const SUBJECT_NOUNS: readonly string[] = [
  "Gateway",
  "Scheduler",
  "Vault",
  "Pipeline",
  "Ledger",
  "Identity",
  "Search",
  "Queue",
  "Notebook",
  "Stream",
  "Registry",
  "Index",
  "Router",
  "Consensus",
  "Archive",
  "Console",
] as const;

const TEAMS: readonly string[] = [
  "Platform Guild",
  "Security Guild",
  "Reliability Guild",
  "Data Guild",
  "Product Guild",
  "Finance Guild",
  "Legal Guild",
  "People Guild",
  "Core Services",
  "Growth Ops",
] as const;

const REGIONS: readonly string[] = [
  "eu-central",
  "eu-west",
  "us-east",
  "us-west",
  "ap-south",
  "ca-central",
] as const;

const ONCALL_ROTATIONS: readonly string[] = [
  "primary-oncall",
  "secondary-oncall",
  "database-oncall",
  "network-oncall",
  "security-oncall",
  "release-oncall",
] as const;

const CADENCE_DAYS: readonly number[] = [7, 14, 30, 45, 60, 90, 120, 180] as const;
const LATENCY_MS: readonly number[] = [120, 150, 180, 200, 250, 300, 400, 500] as const;
const RETENTION_DAYS: readonly number[] = [30, 60, 90, 180, 270, 365, 540, 730] as const;
const CLAIM_TOPICS: readonly string[] = ["ownership", "review_cadence", "escalation"] as const;

// ---------------------------------------------------------------------------
// Seeded deterministic PRNG
// ---------------------------------------------------------------------------

export interface SeededPrng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Inclusive integer in [min, max]. */
  int(min: number, max: number): number;
  /** Pick one element from a non-empty list. */
  pick<T>(items: readonly T[]): T;
  /** True with probability `p`. */
  chance(p: number): boolean;
}

/** Mulberry32 PRNG. Deterministic, fast and independent of host state. */
export function createSeededPrng(seed: number): SeededPrng {
  let state = (seed >>> 0) || 0x9e3779b9;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(next() * (hi - lo + 1));
  };
  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) throw new Error("cannot pick from an empty list");
    const value = items[int(0, items.length - 1)];
    if (value === undefined) throw new Error("pick index out of range");
    return value;
  };
  const chance = (p: number): boolean => next() < p;
  return { next, int, pick, chance };
}

function mixSeed(a: number, b: number): number {
  let x = ((a >>> 0) ^ Math.imul(b >>> 0, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

function pickAt<T>(items: readonly T[], index: number): T {
  if (items.length === 0) throw new Error("cannot index an empty list");
  const normalized = ((index % items.length) + items.length) % items.length;
  const value = items[normalized];
  if (value === undefined) throw new Error("list index out of range");
  return value;
}

// ---------------------------------------------------------------------------
// Preset & deterministic identity helpers
// ---------------------------------------------------------------------------

export function resolveOpsScalePreset(
  preset: OpsScalePresetName | OpsScalePreset,
): OpsScalePreset {
  if (typeof preset === "string") {
    const resolved = OPS_SCALE_PRESETS[preset];
    if (!resolved) throw new Error(`unknown ops-scale preset: ${String(preset)}`);
    return resolved;
  }
  return preset;
}

export function scopeIdForScopeIndex(scopeIndex: number, scopeCount: number): string {
  const domain = pickAt(WORKLOAD_DOMAINS, scopeIndex);
  const ordinal = Math.floor(scopeIndex / WORKLOAD_DOMAINS.length);
  // Keep the scope id stable for a given scope count by only spelling the
  // ordinal when the domain repeats (scopeCount > WORKLOAD_DOMAINS.length).
  return scopeCount > WORKLOAD_DOMAINS.length
    ? `scope:${domain}-${ordinal}`
    : `scope:${domain}`;
}

export function evidenceIdFor(seed: number, evidenceIndex: number): string {
  return `ev_s${seed >>> 0}_${evidenceIndex}`;
}

export function beliefIdFor(seed: number, beliefIndex: number): string {
  return `bl_s${seed >>> 0}_${beliefIndex}`;
}

export function beliefsBeforeEvidence(
  evidenceIndex: number,
  evidenceCount: number,
  beliefCount: number,
): number {
  return Math.floor((evidenceIndex * beliefCount) / evidenceCount);
}

export function beliefCountForEvidence(
  evidenceIndex: number,
  evidenceCount: number,
  beliefCount: number,
): number {
  const before = Math.floor((evidenceIndex * beliefCount) / evidenceCount);
  const after = Math.floor(((evidenceIndex + 1) * beliefCount) / evidenceCount);
  return after - before;
}

function evidenceIndexForLocal(
  localIndex: number,
  scopeIndex: number,
  scopeEvidenceCount: number,
): number {
  return scopeIndex * scopeEvidenceCount + localIndex;
}

function retractionLocalIndex(scopeEvidenceCount: number): number {
  return Math.max(0, scopeEvidenceCount - 2);
}

function roleForLocalIndex(localIndex: number, scopeEvidenceCount: number): EvidenceRole {
  if (localIndex === retractionLocalIndex(scopeEvidenceCount)) return "retraction-target";
  switch (localIndex % ROLE_PERIOD) {
    case 15:
      return "temporal-old";
    case 47:
      return "temporal-new";
    case 20:
      return "contested-a";
    case 24:
      return "contested-b";
    case 30:
      return "bridge-a";
    case 31:
      return "bridge-b";
    default:
      return "normal";
  }
}

// ---------------------------------------------------------------------------
// Slot & document construction
// ---------------------------------------------------------------------------

interface EvidenceSlots {
  docKind: WorkloadDocKind;
  language: WorkloadLanguage;
  subject: string;
  team: string;
  region: string;
  cadenceDays: number;
  latencyMs: number;
  retentionDays: number;
  oncall: string;
  runbook: string;
  policyId: string;
  incidentId: string;
  meetingTitle: string;
}

function docKindFor(scopeIndex: number, localIndex: number): WorkloadDocKind {
  return pickAt(DOC_KINDS, localIndex + scopeIndex);
}

function languageFor(scopeIndex: number, localIndex: number): WorkloadLanguage {
  return (localIndex + scopeIndex) % 5 === 0 ? "de" : "en";
}

function slugWords(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function subjectFrom(prng: SeededPrng): string {
  const prefix = prng.pick(SUBJECT_PREFIXES);
  const noun = prng.pick(SUBJECT_NOUNS);
  return `${prefix} ${noun}`;
}

function drawSlots(
  prng: SeededPrng,
  docKind: WorkloadDocKind,
  language: WorkloadLanguage,
  domain: string,
  scopeIndex: number,
  localIndex: number,
  sideOffset: number,
): EvidenceSlots {
  const subject = subjectFrom(prng);
  const team = prng.pick(TEAMS);
  const region = prng.pick(REGIONS);
  const cadenceBase = prng.int(0, CADENCE_DAYS.length - 1);
  const latencyBase = prng.int(0, LATENCY_MS.length - 1);
  const retentionBase = prng.int(0, RETENTION_DAYS.length - 1);
  const oncall = prng.pick(ONCALL_ROTATIONS);
  const runbook = `RB-${100 + prng.int(0, 899)}`;
  const policyId = `POL-${1000 + prng.int(0, 8999)}`;
  const incidentId = `INC-${2000 + prng.int(0, 8999)}`;
  const meetingTitle = `${domain} sync ${scopeIndex}-${localIndex}`;
  return {
    docKind,
    language,
    subject,
    team,
    region,
    cadenceDays: pickAt(CADENCE_DAYS, cadenceBase + sideOffset),
    latencyMs: pickAt(LATENCY_MS, latencyBase + sideOffset),
    retentionDays: pickAt(RETENTION_DAYS, retentionBase + sideOffset),
    oncall,
    runbook,
    policyId,
    incidentId,
    meetingTitle,
  };
}

function pairSlots(
  seed: number,
  scopeIndex: number,
  pairBlock: number,
  pairBaseLocal: number,
  role: EvidenceRole,
): EvidenceSlots {
  const docKind = docKindFor(scopeIndex, pairBaseLocal);
  const language = languageFor(scopeIndex, pairBaseLocal);
  const prng = createSeededPrng(
    mixSeed(seed ^ 0x51ed270b, scopeIndex * 8192 + pairBlock * ROLE_PERIOD + pairBaseLocal),
  );
  const domain = pickAt(WORKLOAD_DOMAINS, scopeIndex);
  const sideOffset = role === "temporal-old" || role === "contested-a" ? 0 : 2;
  return drawSlots(
    prng,
    docKind,
    language,
    domain,
    scopeIndex,
    pairBaseLocal,
    sideOffset,
  );
}

function normalSlots(
  seed: number,
  evidenceIndex: number,
  scopeIndex: number,
  localIndex: number,
): EvidenceSlots {
  const docKind = docKindFor(scopeIndex, localIndex);
  const language = languageFor(scopeIndex, localIndex);
  const domain = pickAt(WORKLOAD_DOMAINS, scopeIndex);
  const prng = createSeededPrng(mixSeed(seed, evidenceIndex));
  return drawSlots(prng, docKind, language, domain, scopeIndex, localIndex, 0);
}

function buildSentences(slots: EvidenceSlots): [string, string, string] {
  const { subject, team, region, cadenceDays, latencyMs, retentionDays, oncall, runbook } =
    slots;
  const policyId = slots.policyId;
  const incidentId = slots.incidentId;
  if (slots.language === "de") {
    switch (slots.docKind) {
      case "engineering-doc":
        return [
          `Der Dienst ${subject} wird vom Team ${team} betrieben und in der Region ${region} eingesetzt.`,
          `Der Überprüfungsrhythmus für ${subject} beträgt alle ${cadenceDays} Tage mit einem p95-Latenzziel von ${latencyMs} Millisekunden.`,
          `Eskalationen für ${subject} gehen an die Bereitschaft ${oncall} und werden im Runbook ${runbook} dokumentiert.`,
        ];
      case "meeting-note":
        return [
          `Das Meetingprotokoll zu ${subject} hält fest, dass das Team ${team} den Dienst in ${region} betreibt.`,
          `Im Meeting wurde ein Überprüfungsrhythmus für ${subject} von alle ${cadenceDays} Tage und ein p95-Latenzziel von ${latencyMs} Millisekunden beschlossen.`,
          `Aufgabe: Die Bereitschaft ${oncall} muss das Runbook ${runbook} für ${subject} aktualisieren.`,
        ];
      case "policy-record":
        return [
          `Richtlinie ${policyId} ordnet ${subject} dem Team ${team} in der Region ${region} zu.`,
          `Richtlinie ${policyId} fordert einen Überprüfungsrhythmus für ${subject} von alle ${cadenceDays} Tage und ein p95-Latenzziel von ${latencyMs} Millisekunden.`,
          `Richtlinie ${policyId} bewahrt ${subject}-Daten ${retentionDays} Tage auf und leitet Eskalationen an ${oncall} mit Runbook ${runbook} weiter.`,
        ];
      case "incident-report":
        return [
          `Vorfallbericht ${incidentId} betrifft den Dienst ${subject}, der vom Team ${team} in ${region} betrieben wird.`,
          `Vorfallbericht ${incidentId} stellte fest, dass der Überprüfungsrhythmus für ${subject} alle ${cadenceDays} Tage betrug bei einem p95-Latenzziel von ${latencyMs} Millisekunden.`,
          `Maßnahme für ${subject}: Die Bereitschaft ${oncall} aktualisierte Runbook ${runbook} und bewahrte Protokolle ${retentionDays} Tage auf.`,
        ];
    }
  }
  switch (slots.docKind) {
    case "engineering-doc":
      return [
        `The ${subject} service is owned by the ${team} team and deployed in the ${region} region.`,
        `The ${subject} review cadence is every ${cadenceDays} days with a p95 latency target of ${latencyMs} milliseconds.`,
        `Escalation for ${subject} goes to the ${oncall} rotation and is recorded in runbook ${runbook}.`,
      ];
    case "meeting-note":
      return [
        `Meeting note for ${subject} records that the ${team} team owns the service in ${region}.`,
        `The meeting agreed the ${subject} review cadence is every ${cadenceDays} days and the p95 latency target is ${latencyMs} milliseconds.`,
        `Action item: the ${oncall} rotation must update runbook ${runbook} for ${subject}.`,
      ];
    case "policy-record":
      return [
        `Policy ${policyId} assigns ownership of ${subject} to the ${team} team in the ${region} region.`,
        `Policy ${policyId} requires a ${subject} review cadence of every ${cadenceDays} days and a p95 latency target of ${latencyMs} milliseconds.`,
        `Policy ${policyId} retains ${subject} records for ${retentionDays} days and routes escalations to ${oncall} with runbook ${runbook}.`,
      ];
    case "incident-report":
      return [
        `Incident report ${incidentId} concerns the ${subject} service owned by the ${team} team in ${region}.`,
        `Incident report ${incidentId} found the ${subject} review cadence was every ${cadenceDays} days against a p95 latency target of ${latencyMs} milliseconds.`,
        `Remediation for ${subject}: the ${oncall} rotation updated runbook ${runbook} and retained logs for ${retentionDays} days.`,
      ];
  }
}

function buildHeader(slots: EvidenceSlots, domain: string): string {
  if (slots.language === "de") {
    switch (slots.docKind) {
      case "engineering-doc":
        return `Engineering-Design-Dokument — ${slots.subject} (${domain})`;
      case "meeting-note":
        return `Meetingnotizen — ${slots.meetingTitle}`;
      case "policy-record":
        return `Richtlinienprotokoll ${slots.policyId} — ${slots.subject} (${domain})`;
      case "incident-report":
        return `Vorfallbericht ${slots.incidentId} — ${slots.subject}`;
    }
  }
  switch (slots.docKind) {
    case "engineering-doc":
      return `Engineering Design Document — ${slots.subject} (${domain})`;
    case "meeting-note":
      return `Meeting Notes — ${slots.meetingTitle}`;
    case "policy-record":
      return `Policy Record ${slots.policyId} — ${slots.subject} (${domain})`;
    case "incident-report":
      return `Incident Report ${slots.incidentId} — ${slots.subject}`;
  }
}

interface DescribedEvidence {
  index: number;
  scopeIndex: number;
  localIndex: number;
  scopeId: string;
  domain: string;
  evidenceId: string;
  clusterId: string;
  role: EvidenceRole;
  roleBlock: number;
  slots: EvidenceSlots;
  anchors: [string, string, string];
  content: string;
  validAt: number;
  quoteAnchors: [string, string, string];
  temporalGroup?: string;
  contestGroup?: string;
  bridgePartnerIndex?: number;
}

function resolveRoleSlots(
  seed: number,
  preset: OpsScalePreset,
  evidenceIndex: number,
  scopeIndex: number,
  localIndex: number,
  role: EvidenceRole,
): EvidenceSlots {
  switch (role) {
    case "temporal-old":
    case "temporal-new": {
      const block = Math.floor(localIndex / ROLE_PERIOD);
      return pairSlots(seed, scopeIndex, block, block * ROLE_PERIOD + 15, role);
    }
    case "contested-a":
    case "contested-b": {
      const block = Math.floor(localIndex / ROLE_PERIOD);
      return pairSlots(seed, scopeIndex, block, block * ROLE_PERIOD + 20, role);
    }
    case "normal":
    case "bridge-a":
    case "bridge-b":
    case "retraction-target":
      return normalSlots(seed, evidenceIndex, scopeIndex, localIndex);
  }
}

function describeEvidence(
  seed: number,
  preset: OpsScalePreset,
  evidenceIndex: number,
): DescribedEvidence {
  const scopeCount = preset.scopeCount;
  const scopeEvidenceCount = preset.evidenceCount / scopeCount;
  const scopeIndex = Math.floor(evidenceIndex / scopeEvidenceCount);
  const localIndex = evidenceIndex % scopeEvidenceCount;
  const scopeId = scopeIdForScopeIndex(scopeIndex, scopeCount);
  const domain = pickAt(WORKLOAD_DOMAINS, scopeIndex);
  const role = roleForLocalIndex(localIndex, scopeEvidenceCount);
  const slots = resolveRoleSlots(seed, preset, evidenceIndex, scopeIndex, localIndex, role);
  const anchors = buildSentences(slots);
  const header = buildHeader(slots, domain);
  const content = `${header} ${anchors[0]} ${anchors[1]} ${anchors[2]}`;
  const roleBlock = Math.floor(localIndex / ROLE_PERIOD);
  const clusterId = `cluster:${scopeId}:${Math.floor(localIndex / CLUSTER_SIZE)}`;
  const isTemporal = role === "temporal-old" || role === "temporal-new";
  const isContested = role === "contested-a" || role === "contested-b";
  const validAt = isTemporal
    ? role === "temporal-old"
      ? TEMPORAL_OLD_VALID_AT
      : TEMPORAL_NEW_VALID_AT
    : DOC_BASE_VALID_AT + ((scopeIndex * 17 + localIndex + (isContested ? 7 : 0)) % 365) * DAY_MS;
  const described: DescribedEvidence = {
    index: evidenceIndex,
    scopeIndex,
    localIndex,
    scopeId,
    domain,
    evidenceId: evidenceIdFor(seed, evidenceIndex),
    clusterId,
    role,
    roleBlock,
    slots,
    anchors,
    content,
    validAt,
    quoteAnchors: anchors,
  };
  if (isTemporal) {
    described.temporalGroup = `temporal:${scopeId}:${roleBlock}`;
  } else if (isContested) {
    described.contestGroup = `contested:${scopeId}:${roleBlock}`;
  }
  if (role === "bridge-a") {
    described.bridgePartnerIndex = evidenceIndexForLocal(
      localIndex + 1,
      scopeIndex,
      scopeEvidenceCount,
    );
  }
  return described;
}

// ---------------------------------------------------------------------------
// Streaming evidence batches
// ---------------------------------------------------------------------------

export interface ScaleGeneratorOptions {
  /** PRNG seed (default `42`). */
  seed?: number;
  /** Override the preset's bounded batch size. */
  batchSize?: number;
  /** Principal credited for generated records (default `human:ops-scale-bench`). */
  principalId?: string;
}

export interface GeneratedEvidence {
  index: number;
  evidenceId: string;
  scopeId: string;
  scopeIndex: number;
  localIndex: number;
  docKind: WorkloadDocKind;
  language: WorkloadLanguage;
  domain: string;
  clusterId: string;
  role: EvidenceRole;
  validAt: number;
  /** Exact substrings of `input.content` used as belief quotes. */
  quoteAnchors: [string, string, string];
  temporalGroup?: string;
  contestGroup?: string;
  input: import("@mocaos/cortex-core").EvidenceInput;
}

export type GeneratedEvidenceBatch = GeneratedEvidence[];

function resolveBatchSize(
  preset: OpsScalePreset,
  options: ScaleGeneratorOptions,
): number {
  const raw = options.batchSize ?? preset.batchSize;
  if (!Number.isFinite(raw) || raw < 1) {
    throw new Error(`invalid batch size: ${String(raw)}`);
  }
  return Math.floor(raw);
}

/**
 * Lazily yields deterministic evidence batches (`EvidenceInput[]` inside
 * `GeneratedEvidence`) without materialising the whole corpus.
 */
export function* generateEvidenceBatches(
  presetInput: OpsScalePresetName | OpsScalePreset,
  options: ScaleGeneratorOptions = {},
): Generator<GeneratedEvidenceBatch, void, void> {
  const preset = resolveOpsScalePreset(presetInput);
  const seed = options.seed ?? DEFAULT_SEED;
  const principalId = options.principalId ?? DEFAULT_PRINCIPAL_ID;
  const batchSize = resolveBatchSize(preset, options);
  let batch: GeneratedEvidenceBatch = [];
  for (let index = 0; index < preset.evidenceCount; index += 1) {
    const described = describeEvidence(seed, preset, index);
    const generated: GeneratedEvidence = {
      index,
      evidenceId: described.evidenceId,
      scopeId: described.scopeId,
      scopeIndex: described.scopeIndex,
      localIndex: described.localIndex,
      docKind: described.slots.docKind,
      language: described.slots.language,
      domain: described.domain,
      clusterId: described.clusterId,
      role: described.role,
      validAt: described.validAt,
      quoteAnchors: described.quoteAnchors,
      ...(described.temporalGroup ? { temporalGroup: described.temporalGroup } : {}),
      ...(described.contestGroup ? { contestGroup: described.contestGroup } : {}),
      input: {
        scopeId: described.scopeId,
        content: described.content,
        sourceUri: `scale://${described.domain}/${described.slots.docKind}/${index}`,
        sourceClass: described.slots.docKind,
        assertedBy: principalId,
        validAt: described.validAt,
        integrity: "verified_internal",
        evidenceId: described.evidenceId,
        metadata: {
          schema: OPS_SCALE_SCHEMA,
          docKind: described.slots.docKind,
          domain: described.domain,
          language: described.slots.language,
          clusterId: described.clusterId,
          role: described.role,
          scopeIndex: described.scopeIndex,
          localIndex: described.localIndex,
          ...(described.temporalGroup ? { temporalGroup: described.temporalGroup } : {}),
          ...(described.contestGroup ? { contestGroup: described.contestGroup } : {}),
        },
      },
    };
    batch.push(generated);
    if (batch.length >= batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

// ---------------------------------------------------------------------------
// Streaming belief batches
// ---------------------------------------------------------------------------

export interface GeneratedBelief {
  index: number;
  beliefId: string;
  evidenceIndex: number;
  scopeId: string;
  scopeIndex: number;
  localIndex: number;
  clusterId: string;
  language: WorkloadLanguage;
  docKind: WorkloadDocKind;
  role: BeliefRole;
  claimKey: string;
  content: string;
  quotes: string[];
  validAt?: number;
  invalidAt?: number;
  input: BeliefInput;
}

export type GeneratedBeliefBatch = GeneratedBelief[];

function buildBeliefForEvidence(
  seed: number,
  preset: OpsScalePreset,
  evidenceIndex: number,
  beliefOrdinal: number,
  beliefIndex: number,
  described: DescribedEvidence,
): GeneratedBelief {
  const { slots, anchors } = described;
  const subjectSlug = slugWords(slots.subject);
  const baseClaim = (topic: string): string =>
    `ops.${described.domain}.${subjectSlug}.${topic}.${described.localIndex}`;
  const scopeId = described.scopeId;
  const evidenceId = described.evidenceId;
  const entities = (): Array<{ name: string; kind: string }> => [
    { name: slots.subject, kind: "service" },
    { name: slots.team, kind: "team" },
  ];

  // Bridge multi-hop belief: one per bridge-a evidence at beliefOrdinal 1.
  if (described.role === "bridge-a" && beliefOrdinal === 1) {
    const partnerIndex =
      described.bridgePartnerIndex ??
      evidenceIndexForLocal(
        described.localIndex + 1,
        described.scopeIndex,
        preset.evidenceCount / preset.scopeCount,
      );
    const partner = describeEvidence(seed, preset, partnerIndex);
    const quoteA = anchors[0];
    const quoteB = partner.anchors[0];
    const content = `${quoteA} ${quoteB}`;
    const claimKey = `ops.${described.domain}.${subjectSlug}.${slugWords(
      partner.slots.subject,
    )}.bridge.${described.localIndex}`;
    const input: BeliefInput = {
      scopeId,
      operation: "add",
      kind: "relation",
      claimKey,
      content,
      derivedFrom: [evidenceId, partner.evidenceId],
      quotes: [quoteA, quoteB],
      entities: [
        { name: slots.subject, kind: "service" },
        { name: partner.slots.subject, kind: "service" },
        { name: slots.team, kind: "team" },
      ],
      relations: [
        { from: slots.subject, predicate: "depends_on", to: partner.slots.subject, weight: 0.8 },
      ],
      validAt: described.validAt,
      beliefId: beliefIdFor(seed, beliefIndex),
      metadata: {
        schema: OPS_SCALE_SCHEMA,
        role: "bridge",
        clusterId: described.clusterId,
        language: slots.language,
        docKind: slots.docKind,
        evidenceIndex,
        partnerEvidenceIndex: partnerIndex,
      },
    };
    return {
      index: beliefIndex,
      beliefId: beliefIdFor(seed, beliefIndex),
      evidenceIndex,
      scopeId,
      scopeIndex: described.scopeIndex,
      localIndex: described.localIndex,
      clusterId: described.clusterId,
      language: slots.language,
      docKind: slots.docKind,
      role: "bridge",
      claimKey,
      content,
      quotes: [quoteA, quoteB],
      validAt: described.validAt,
      input,
    };
  }

  // Temporal old belief: shared claim key with the newer revision at local +32.
  if (described.role === "temporal-old" && beliefOrdinal === 0) {
    const quote = anchors[1];
    const claimKey = `ops.${described.domain}.${subjectSlug}.temporal_review_cadence.${described.roleBlock}`;
    const beliefIndexId = beliefIdFor(seed, beliefIndex);
    const input: BeliefInput = {
      scopeId,
      operation: "add",
      kind: "fact",
      claimKey,
      content: quote,
      derivedFrom: [evidenceId],
      quotes: [quote],
      entities: entities(),
      validAt: TEMPORAL_OLD_VALID_AT,
      beliefId: beliefIndexId,
      metadata: {
        schema: OPS_SCALE_SCHEMA,
        role: "temporal-old",
        temporalGroup: described.temporalGroup ?? `temporal:${scopeId}:${described.roleBlock}`,
        clusterId: described.clusterId,
        language: slots.language,
        docKind: slots.docKind,
        evidenceIndex,
      },
    };
    return {
      index: beliefIndex,
      beliefId: beliefIndexId,
      evidenceIndex,
      scopeId,
      scopeIndex: described.scopeIndex,
      localIndex: described.localIndex,
      clusterId: described.clusterId,
      language: slots.language,
      docKind: slots.docKind,
      role: "temporal-old",
      claimKey,
      content: quote,
      quotes: [quote],
      validAt: TEMPORAL_OLD_VALID_AT,
      input,
    };
  }

  // Temporal new belief: supersedes the old row with a later validAt.
  if (described.role === "temporal-new" && beliefOrdinal === 0) {
    const quote = anchors[1];
    const claimKey = `ops.${described.domain}.${subjectSlug}.temporal_review_cadence.${described.roleBlock}`;
    const beliefIndexId = beliefIdFor(seed, beliefIndex);
    const input: BeliefInput = {
      scopeId,
      operation: "supersede",
      kind: "fact",
      claimKey,
      content: quote,
      derivedFrom: [evidenceId],
      quotes: [quote],
      entities: entities(),
      validAt: TEMPORAL_NEW_VALID_AT,
      beliefId: beliefIndexId,
      metadata: {
        schema: OPS_SCALE_SCHEMA,
        role: "temporal-new",
        temporalGroup: described.temporalGroup ?? `temporal:${scopeId}:${described.roleBlock}`,
        clusterId: described.clusterId,
        language: slots.language,
        docKind: slots.docKind,
        evidenceIndex,
      },
    };
    return {
      index: beliefIndex,
      beliefId: beliefIndexId,
      evidenceIndex,
      scopeId,
      scopeIndex: described.scopeIndex,
      localIndex: described.localIndex,
      clusterId: described.clusterId,
      language: slots.language,
      docKind: slots.docKind,
      role: "temporal-new",
      claimKey,
      content: quote,
      quotes: [quote],
      validAt: TEMPORAL_NEW_VALID_AT,
      input,
    };
  }

  // Contested pair: a add + b contest share one claim key with different values.
  if (described.role === "contested-a" && beliefOrdinal === 0) {
    const quote = anchors[1];
    const claimKey = `ops.${described.domain}.${subjectSlug}.contested_review_cadence.${described.roleBlock}`;
    const beliefIndexId = beliefIdFor(seed, beliefIndex);
    const input: BeliefInput = {
      scopeId,
      operation: "add",
      kind: "fact",
      claimKey,
      content: quote,
      derivedFrom: [evidenceId],
      quotes: [quote],
      entities: entities(),
      validAt: described.validAt,
      beliefId: beliefIndexId,
      metadata: {
        schema: OPS_SCALE_SCHEMA,
        role: "contested-a",
        contestGroup: described.contestGroup ?? `contested:${scopeId}:${described.roleBlock}`,
        clusterId: described.clusterId,
        language: slots.language,
        docKind: slots.docKind,
        evidenceIndex,
      },
    };
    return {
      index: beliefIndex,
      beliefId: beliefIndexId,
      evidenceIndex,
      scopeId,
      scopeIndex: described.scopeIndex,
      localIndex: described.localIndex,
      clusterId: described.clusterId,
      language: slots.language,
      docKind: slots.docKind,
      role: "contested-a",
      claimKey,
      content: quote,
      quotes: [quote],
      validAt: described.validAt,
      input,
    };
  }

  if (described.role === "contested-b" && beliefOrdinal === 0) {
    const quote = anchors[1];
    const claimKey = `ops.${described.domain}.${subjectSlug}.contested_review_cadence.${described.roleBlock}`;
    const beliefIndexId = beliefIdFor(seed, beliefIndex);
    const input: BeliefInput = {
      scopeId,
      operation: "contest",
      kind: "fact",
      claimKey,
      content: quote,
      derivedFrom: [evidenceId],
      quotes: [quote],
      entities: entities(),
      validAt: described.validAt,
      beliefId: beliefIndexId,
      metadata: {
        schema: OPS_SCALE_SCHEMA,
        role: "contested-b",
        contestGroup: described.contestGroup ?? `contested:${scopeId}:${described.roleBlock}`,
        clusterId: described.clusterId,
        language: slots.language,
        docKind: slots.docKind,
        evidenceIndex,
      },
    };
    return {
      index: beliefIndex,
      beliefId: beliefIndexId,
      evidenceIndex,
      scopeId,
      scopeIndex: described.scopeIndex,
      localIndex: described.localIndex,
      clusterId: described.clusterId,
      language: slots.language,
      docKind: slots.docKind,
      role: "contested-b",
      claimKey,
      content: quote,
      quotes: [quote],
      validAt: described.validAt,
      input,
    };
  }

  // Normal belief attached to one evidence document with an exact verbatim quote.
  const anchorIndex = Math.min(beliefOrdinal, anchors.length - 1);
  const quote = anchors[anchorIndex] ?? anchors[0];
  const topic = pickAt(CLAIM_TOPICS, beliefOrdinal + described.localIndex);
  const claimKey = baseClaim(topic);
  const beliefIndexId = beliefIdFor(seed, beliefIndex);
  const kind = beliefOrdinal % 3 === 1 ? "procedure" : "fact";
  const includeEntities = beliefOrdinal === 0;
  const normalEntities = includeEntities ? entities() : undefined;
  const input: BeliefInput = {
    scopeId,
    operation: "add",
    kind,
    claimKey,
    content: quote,
    derivedFrom: [evidenceId],
    quotes: [quote],
    ...(normalEntities ? { entities: normalEntities } : {}),
    validAt: described.validAt,
    beliefId: beliefIndexId,
    metadata: {
      schema: OPS_SCALE_SCHEMA,
      role: "normal",
      clusterId: described.clusterId,
      language: slots.language,
      docKind: slots.docKind,
      evidenceIndex,
      ...(described.temporalGroup ? { temporalGroup: described.temporalGroup } : {}),
      ...(described.contestGroup ? { contestGroup: described.contestGroup } : {}),
    },
  };
  return {
    index: beliefIndex,
    beliefId: beliefIndexId,
    evidenceIndex,
    scopeId,
    scopeIndex: described.scopeIndex,
    localIndex: described.localIndex,
    clusterId: described.clusterId,
    language: slots.language,
    docKind: slots.docKind,
    role: "normal",
    claimKey,
    content: quote,
    quotes: [quote],
    validAt: described.validAt,
    input,
  };
}

/**
 * Lazily yields deterministic belief batches. The batch stream flushes before
 * any non-`add` operation (`supersede` / `contest`) so its prerequisite row is
 * committed in an earlier batch and batch preparation sees it.
 */
export function* generateBeliefBatches(
  presetInput: OpsScalePresetName | OpsScalePreset,
  options: ScaleGeneratorOptions = {},
): Generator<GeneratedBeliefBatch, void, void> {
  const preset = resolveOpsScalePreset(presetInput);
  const seed = options.seed ?? DEFAULT_SEED;
  const batchSize = resolveBatchSize(preset, options);
  const evidenceCount = preset.evidenceCount;
  const beliefCount = preset.beliefCount;
  let batch: GeneratedBeliefBatch = [];
  for (let evidenceIndex = 0; evidenceIndex < evidenceCount; evidenceIndex += 1) {
    const count = beliefCountForEvidence(evidenceIndex, evidenceCount, beliefCount);
    if (count === 0) continue;
    const described = describeEvidence(seed, preset, evidenceIndex);
    const start = beliefsBeforeEvidence(evidenceIndex, evidenceCount, beliefCount);
    for (let ordinal = 0; ordinal < count; ordinal += 1) {
      const beliefIndex = start + ordinal;
      const generated = buildBeliefForEvidence(
        seed,
        preset,
        evidenceIndex,
        ordinal,
        beliefIndex,
        described,
      );
      if (generated.input.operation !== undefined && generated.input.operation !== "add") {
        if (batch.length > 0) {
          yield batch;
          batch = [];
        }
      }
      batch.push(generated);
      if (batch.length >= batchSize) {
        yield batch;
        batch = [];
      }
    }
  }
  if (batch.length > 0) yield batch;
}

// ---------------------------------------------------------------------------
// Probe queries
// ---------------------------------------------------------------------------

export type ProbeQueryKind =
  | "single_hop"
  | "multi_hop"
  | "cross_scope_negative"
  | "unknown_ood"
  | "retracted";

export interface ProbeQuery {
  id: string;
  kind: ProbeQueryKind;
  query: string;
  /** Scope pinned for measurement (the wrong scope on cross-scope negatives). */
  scopeId: string;
  /** Scope where the gold answer actually lives, when applicable. */
  expectedScopeId?: string;
  expectedAbstain: boolean;
  expectedIds: string[];
  forbiddenIds: string[];
  targetEvidenceIds: string[];
  targetBeliefIds: string[];
  language: WorkloadLanguage;
}

const OOD_QUERIES: ReadonlyArray<{ text: string; language: WorkloadLanguage }> = [
  { text: "How many tentacles does a giant Pacific octopus have?", language: "en" },
  { text: "What is the boiling point of liquid nitrogen at sea level?", language: "en" },
  { text: "Which composer wrote the Brandenburg Concertos?", language: "en" },
  { text: "Wie viele Beine hat eine erwachsene Gottesanbeterin?", language: "de" },
];

function singleHopQueryText(described: DescribedEvidence): string {
  const { subject, team } = described.slots;
  if (described.slots.language === "de") {
    return `Welcher Überprüfungsrhythmus und welches p95-Latenzziel gilt für ${subject} im Team ${team}?`;
  }
  return `What is the review cadence and p95 latency target for ${subject} owned by the ${team} team?`;
}

function multiHopQueryText(
  described: DescribedEvidence,
  partner: DescribedEvidence,
): string {
  const subjectA = described.slots.subject;
  const subjectB = partner.slots.subject;
  if (described.slots.language === "de") {
    return `Wie hängen ${subjectA} und ${subjectB} im Bereich ${described.domain} zusammen?`;
  }
  return `How does ${subjectA} relate to ${subjectB} in the ${described.domain} domain?`;
}

function targetBeliefIdsForEvidence(
  evidenceIndex: number,
  preset: OpsScalePreset,
  seed: number,
): string[] {
  const start = beliefsBeforeEvidence(evidenceIndex, preset.evidenceCount, preset.beliefCount);
  const count = beliefCountForEvidence(evidenceIndex, preset.evidenceCount, preset.beliefCount);
  const ids: string[] = [];
  for (let ordinal = 0; ordinal < count; ordinal += 1) {
    ids.push(beliefIdFor(seed, start + ordinal));
  }
  return ids;
}

/**
 * Deterministic bounded probe set covering known single-hop, multi-hop,
 * cross-scope negatives, unknown out-of-domain and retracted targets.
 */
export function generateProbeQueries(
  presetInput: OpsScalePresetName | OpsScalePreset,
  options: ScaleGeneratorOptions = {},
): ProbeQuery[] {
  const preset = resolveOpsScalePreset(presetInput);
  const seed = options.seed ?? DEFAULT_SEED;
  const scopeCount = preset.scopeCount;
  const scopeEvidenceCount = preset.evidenceCount / scopeCount;
  const queries: ProbeQuery[] = [];
  let sequence = 0;
  const nextId = (kind: ProbeQueryKind): string => {
    const id = `probe_${kind}_${String(sequence).padStart(3, "0")}`;
    sequence += 1;
    return id;
  };

  // Known single-hop: 8 normal records spread across scopes.
  for (let q = 0; q < 8; q += 1) {
    const scopeIndex = q % scopeCount;
    const localIndex = 1 + Math.floor(q / scopeCount);
    const evidenceIndex = evidenceIndexForLocal(localIndex, scopeIndex, scopeEvidenceCount);
    const described = describeEvidence(seed, preset, evidenceIndex);
    const start = beliefsBeforeEvidence(
      evidenceIndex,
      preset.evidenceCount,
      preset.beliefCount,
    );
    const beliefId = beliefIdFor(seed, start);
    queries.push({
      id: nextId("single_hop"),
      kind: "single_hop",
      query: singleHopQueryText(described),
      scopeId: described.scopeId,
      expectedScopeId: described.scopeId,
      expectedAbstain: false,
      expectedIds: [described.evidenceId, beliefId],
      forbiddenIds: [],
      targetEvidenceIds: [described.evidenceId],
      targetBeliefIds: [beliefId],
      language: described.slots.language,
    });
  }

  // Multi-hop: bridge pairs at local 30/31 (and 94/95 in the next 64 block).
  for (let q = 0; q < 4; q += 1) {
    const scopeIndex = q % scopeCount;
    const block = Math.floor(q / scopeCount);
    const localBase = block * ROLE_PERIOD + 30;
    if (localBase + 1 >= scopeEvidenceCount) continue;
    const evidenceA = evidenceIndexForLocal(localBase, scopeIndex, scopeEvidenceCount);
    const evidenceB = evidenceIndexForLocal(localBase + 1, scopeIndex, scopeEvidenceCount);
    const describedA = describeEvidence(seed, preset, evidenceA);
    const describedB = describeEvidence(seed, preset, evidenceB);
    const startA = beliefsBeforeEvidence(
      evidenceA,
      preset.evidenceCount,
      preset.beliefCount,
    );
    const bridgeBeliefId = beliefIdFor(seed, startA + 1);
    queries.push({
      id: nextId("multi_hop"),
      kind: "multi_hop",
      query: multiHopQueryText(describedA, describedB),
      scopeId: describedA.scopeId,
      expectedScopeId: describedA.scopeId,
      expectedAbstain: false,
      expectedIds: [bridgeBeliefId, describedA.evidenceId, describedB.evidenceId],
      forbiddenIds: [],
      targetEvidenceIds: [describedA.evidenceId, describedB.evidenceId],
      targetBeliefIds: [bridgeBeliefId],
      language: describedA.slots.language,
    });
  }

  // Cross-scope negatives: answer lives in source scope, query runs pinned in another.
  for (let q = 0; q < 4; q += 1) {
    const sourceScopeIndex = q % scopeCount;
    const guessedScopeIndex = (sourceScopeIndex + 1) % scopeCount;
    const localIndex = 1 + (q % 3);
    const evidenceIndex = evidenceIndexForLocal(
      localIndex,
      sourceScopeIndex,
      scopeEvidenceCount,
    );
    const described = describeEvidence(seed, preset, evidenceIndex);
    const start = beliefsBeforeEvidence(
      evidenceIndex,
      preset.evidenceCount,
      preset.beliefCount,
    );
    const beliefId = beliefIdFor(seed, start);
    const wrongScopeId = scopeIdForScopeIndex(guessedScopeIndex, scopeCount);
    queries.push({
      id: nextId("cross_scope_negative"),
      kind: "cross_scope_negative",
      query: singleHopQueryText(described),
      scopeId: wrongScopeId,
      expectedScopeId: described.scopeId,
      expectedAbstain: true,
      expectedIds: [],
      forbiddenIds: [described.evidenceId, beliefId],
      targetEvidenceIds: [described.evidenceId],
      targetBeliefIds: [beliefId],
      language: described.slots.language,
    });
  }

  // Unknown out-of-domain negatives.
  const firstScopeId = scopeIdForScopeIndex(0, scopeCount);
  for (const ood of OOD_QUERIES) {
    queries.push({
      id: nextId("unknown_ood"),
      kind: "unknown_ood",
      query: ood.text,
      scopeId: firstScopeId,
      expectedAbstain: true,
      expectedIds: [],
      forbiddenIds: [],
      targetEvidenceIds: [],
      targetBeliefIds: [],
      language: ood.language,
    });
  }

  // Retracted targets: population forgets these evidence rows (and cascades beliefs).
  const retractedCount = Math.min(4, scopeCount);
  for (let q = 0; q < retractedCount; q += 1) {
    const scopeIndex = q % scopeCount;
    const localIndex = retractionLocalIndex(scopeEvidenceCount);
    const evidenceIndex = evidenceIndexForLocal(localIndex, scopeIndex, scopeEvidenceCount);
    const described = describeEvidence(seed, preset, evidenceIndex);
    const beliefIds = targetBeliefIdsForEvidence(evidenceIndex, preset, seed);
    queries.push({
      id: nextId("retracted"),
      kind: "retracted",
      query: singleHopQueryText(described),
      scopeId: described.scopeId,
      expectedScopeId: described.scopeId,
      expectedAbstain: true,
      expectedIds: [],
      forbiddenIds: [described.evidenceId, ...beliefIds],
      targetEvidenceIds: [described.evidenceId],
      targetBeliefIds: beliefIds,
      language: described.slots.language,
    });
  }

  return queries;
}

// ---------------------------------------------------------------------------
// Store population & build metrics
// ---------------------------------------------------------------------------

export interface PopulateScaleOptions extends ScaleGeneratorOptions {
  /** Signer used for writes; defaults to a fresh human principal and registers it. */
  signer?: PrincipalKeypair;
  /** Create all preset scopes before writing (default true). */
  createScopes?: boolean;
  /** Retract the budgeted retraction targets after ingestion (default true). */
  retract?: boolean;
  /** Progress callback fired after each batch (bounded, no per-record events). */
  onProgress?: (progress: { phase: "evidence" | "beliefs" | "retract"; done: number; total: number }) => void;
}

export interface ScaleBuildMetrics {
  preset: OpsScalePresetName;
  seed: number;
  scopeCount: number;
  evidenceCount: number;
  beliefCount: number;
  ingestMs: number;
  beliefAssertMs: number;
  dbBytes: number;
  walBytes: number;
  peakRssMb: number;
  contentSha256: string;
}

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function rssBytes(): number {
  return process.memoryUsage().rss;
}

function fileSizeBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function ensureSigner(
  engine: CortexEngine,
  options: PopulateScaleOptions,
): PrincipalKeypair {
  const principalId = options.principalId ?? options.signer?.principalId ?? DEFAULT_PRINCIPAL_ID;
  let signer = options.signer;
  if (!signer) {
    const existing = engine.getPrincipal(principalId);
    if (existing) {
      signer = {
        principalId: existing.principalId,
        kind: existing.kind,
        publicKeyPem: existing.publicKeyPem,
        privateKeyPem: existing.privateKeyPem,
        keyId: existing.keyId,
        ...(existing.machineId ? { machineId: existing.machineId } : {}),
        ...(existing.ownerPrincipalId
          ? { ownerPrincipalId: existing.ownerPrincipalId }
          : {}),
      };
    } else {
      signer = generateKeypair(principalId, "human");
    }
  }
  if (!engine.getPrincipal(signer.principalId)) {
    engine.registerPrincipal(signer);
  }
  return signer;
}

function prepareScopes(engine: CortexEngine, preset: OpsScalePreset, signer: PrincipalKeypair): void {
  for (let scopeIndex = 0; scopeIndex < preset.scopeCount; scopeIndex += 1) {
    const id = scopeIdForScopeIndex(scopeIndex, preset.scopeCount);
    const domain = pickAt(WORKLOAD_DOMAINS, scopeIndex);
    engine.createScope(
      {
        id,
        name: `Ops Scale ${domain}${preset.scopeCount > WORKLOAD_DOMAINS.length ? ` ${Math.floor(scopeIndex / WORKLOAD_DOMAINS.length)}` : ""}`,
        kind: "team",
      },
      signer,
    );
  }
}

function dbByteCounts(engine: CortexEngine): { dbBytes: number; walBytes: number } {
  const dbPath = engine.db.path;
  if (dbPath === ":memory:" || dbPath.startsWith("file::memory:")) {
    try {
      const pageCount = engine.db.prepare("PRAGMA page_count").get<{ page_count?: number }>();
      const pageSize = engine.db.prepare("PRAGMA page_size").get<{ page_size?: number }>();
      const pages = pageCount?.page_count ?? 0;
      const size = pageSize?.page_size ?? 0;
      return { dbBytes: Math.max(0, pages * size), walBytes: 0 };
    } catch {
      return { dbBytes: 0, walBytes: 0 };
    }
  }
  return {
    dbBytes: fileSizeBytes(dbPath),
    walBytes: fileSizeBytes(`${dbPath}-wal`),
  };
}

/**
 * Streams the preset workload into `engine` using the engine's batched write
 * funnel (`recordEvidenceBatch` / `assertBeliefBatch`, both backed by
 * `WriteGateway`) and returns exact build metrics.
 */
export async function populateScaleStore(
  engine: CortexEngine,
  presetInput: OpsScalePresetName | OpsScalePreset,
  options: PopulateScaleOptions = {},
): Promise<ScaleBuildMetrics> {
  const preset = resolveOpsScalePreset(presetInput);
  const seed = options.seed ?? DEFAULT_SEED;
  const principalId = options.principalId ?? options.signer?.principalId ?? DEFAULT_PRINCIPAL_ID;
  const signer = ensureSigner(engine, options);
  if (options.createScopes !== false) {
    prepareScopes(engine, preset, signer);
  }

  const hasher = createHash("sha256");
  hasher.update(`${OPS_SCALE_SCHEMA}\u0000${preset.name}\u0000${seed >>> 0}\n`);
  let peakRss = rssBytes();
  const sampleRss = (): void => {
    const current = rssBytes();
    if (current > peakRss) peakRss = current;
  };

  let evidenceCount = 0;
  const ingestStartedAt = performance.now();
  for (const batch of generateEvidenceBatches(preset, {
    seed,
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    principalId,
  })) {
    for (const record of batch) {
      hasher.update(
        `E\u0000${record.evidenceId}\u0000${record.scopeId}\u0000${record.input.content ?? ""}\u0000${record.validAt}\n`,
      );
    }
    const result = await engine.recordEvidenceBatch(
      batch.map((record) => record.input),
      signer,
    );
    if (result.blocked.length > 0) {
      throw new Error(
        `ops-scale-bench: ${result.blocked.length} evidence records blocked by tombstones`,
      );
    }
    if (result.duplicates.length > 0) {
      throw new Error(
        `ops-scale-bench: ${result.duplicates.length} duplicate evidence records (store not fresh)`,
      );
    }
    if (result.records.length !== batch.length) {
      throw new Error(
        `ops-scale-bench: evidence batch committed ${result.records.length}/${batch.length} records`,
      );
    }
    evidenceCount += result.records.length;
    sampleRss();
    options.onProgress?.({ phase: "evidence", done: evidenceCount, total: preset.evidenceCount });
  }
  const ingestMs = round(performance.now() - ingestStartedAt);

  let beliefCount = 0;
  const beliefStartedAt = performance.now();
  for (const batch of generateBeliefBatches(preset, {
    seed,
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    principalId,
  })) {
    for (const belief of batch) {
      hasher.update(
        `B\u0000${belief.beliefId}\u0000${belief.scopeId}\u0000${belief.content}\u0000${belief.quotes.join("\u001f")}\u0000${belief.validAt ?? ""}\n`,
      );
    }
    const result = await engine.assertBeliefBatch(
      batch.map((belief) => belief.input),
      signer,
    );
    if (result.failed.length > 0) {
      const first = result.failed[0];
      throw new Error(
        `ops-scale-bench: ${result.failed.length} belief assertions failed` +
          (first ? ` (index ${first.index}, claim ${first.claimKey}: ${first.error})` : ""),
      );
    }
    if (result.beliefs.length !== batch.length) {
      throw new Error(
        `ops-scale-bench: belief batch committed ${result.beliefs.length}/${batch.length} beliefs`,
      );
    }
    beliefCount += result.beliefs.length;
    sampleRss();
    options.onProgress?.({ phase: "beliefs", done: beliefCount, total: preset.beliefCount });
  }
  const beliefAssertMs = round(performance.now() - beliefStartedAt);

  if (options.retract !== false) {
    const scopeEvidenceCount = preset.evidenceCount / preset.scopeCount;
    const localIndex = retractionLocalIndex(scopeEvidenceCount);
    let retracted = 0;
    for (let scopeIndex = 0; scopeIndex < preset.scopeCount; scopeIndex += 1) {
      const evidenceIndex = evidenceIndexForLocal(localIndex, scopeIndex, scopeEvidenceCount);
      const scopeId = scopeIdForScopeIndex(scopeIndex, preset.scopeCount);
      engine.forget(
        {
          scopeId,
          evidenceId: evidenceIdFor(seed, evidenceIndex),
          reason: "ops-scale-bench retracted target",
          cryptoShred: true,
        },
        signer,
      );
      retracted += 1;
      sampleRss();
      options.onProgress?.({
        phase: "retract",
        done: retracted,
        total: preset.scopeCount,
      });
    }
  }

  sampleRss();
  const { dbBytes, walBytes } = dbByteCounts(engine);
  return {
    preset: preset.name,
    seed,
    scopeCount: preset.scopeCount,
    evidenceCount,
    beliefCount,
    ingestMs,
    beliefAssertMs,
    dbBytes,
    walBytes,
    peakRssMb: round(peakRss / (1024 * 1024), 2),
    contentSha256: hasher.digest("hex"),
  };
}

// ---------------------------------------------------------------------------
// Recall scale measurement
// ---------------------------------------------------------------------------

export interface RecallScaleQuery {
  id?: string;
  query: string;
  scopeId: string;
  k?: number;
}

export interface MeasureRecallScaleOptions {
  /** Requested result depth (default 8). */
  k?: number;
  /**
   * Close `engine` and reopen its SQLite file for the cold first recall
   * (default true when the engine is file-backed).
   */
  coldReopen?: boolean;
  /** Factory used to reopen the cold engine; defaults to `new CortexEngine({ dbPath })`. */
  reopenEngine?: (dbPath: string) => CortexEngine;
  /** Close the reopened cold engine before returning (default true). */
  closeReopened?: boolean;
}

export interface ColdRecallMetrics {
  queryId: string;
  query: string;
  scopeId: string;
  /** True when the SQLite file was reopened for this pass. */
  reopened: boolean;
  /** End-to-end cold wall time from before store open through first recall. */
  wallMs: number;
  /** Store open/schema/hydration phase measured inside the constructor. */
  storeOpenMs: number;
  /** Constructor prewarm phase measured inside the constructor. */
  constructorPrewarmMs: number;
  /** First recall after the cold clock started. */
  firstReadMs: number;
  /** Entire cold window (store open + constructor prewarm + first recall). */
  endToEndColdMs: number;
  /** Phase timings ready for `auditColdStartHonesty`. */
  startupPhaseTimings: StartupPhaseTimings;
  elapsedMs: number;
  returned: number;
  abstained: boolean;
  status: RecallResponse["status"];
  phases: RecallPhaseStats;
}

export interface WarmRecallMetrics {
  queries: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
}

export const RECALL_PHASE_NUMERIC_FIELDS = [
  "visibilityMs",
  "embedMs",
  "ftsMs",
  "vectorMs",
  "contextMs",
  "tripleMs",
  "pprMs",
  "propositionLiftMs",
  "fusionMs",
  "rerankHttpMs",
  "chainScoringMs",
  "excerptMs",
  "decryptMs",
  "dbMs",
] as const;

export type RecallPhaseNumericField = (typeof RECALL_PHASE_NUMERIC_FIELDS)[number];

export interface AggregatedRecallPhases {
  queries: number;
  /** Sum of each numeric phase field over the warm queries (ms). */
  totals: Record<RecallPhaseNumericField, number>;
  /** Mean of each numeric phase field per warm query (ms). */
  means: Record<RecallPhaseNumericField, number>;
  embedCacheHitCount: number;
  rerankCacheHits: number;
}

export interface RecallScaleMetrics {
  queryCount: number;
  k: number;
  cold: ColdRecallMetrics;
  warm: WarmRecallMetrics;
  phases: AggregatedRecallPhases;
  rssMb: number;
  /** Delta of `/proc/self/io` `rchar` over the measurement on Linux, else `null`. */
  logicalRcharBytes: number | null;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

function zeroPhaseRecord(): Record<RecallPhaseNumericField, number> {
  const record = {} as Record<RecallPhaseNumericField, number>;
  for (const field of RECALL_PHASE_NUMERIC_FIELDS) record[field] = 0;
  return record;
}

function readProcRchar(): number | null {
  if (process.platform !== "linux") return null;
  try {
    const text = readFileSync("/proc/self/io", "utf8");
    const match = /^rchar:\s*(\d+)\s*$/mu.exec(text);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Pure read-measurement helper. Closes the supplied engine (when file-backed),
 * reopens the same SQLite file, times the very first recall as the cold pass,
 * then runs the full query set warm and returns p50/p95/p99, aggregated
 * `RecallStats.phases`, RSS and logical I/O (`rchar`) when on Linux.
 */
export async function measureRecallScale(
  engine: CortexEngine,
  queries: readonly RecallScaleQuery[],
  options: MeasureRecallScaleOptions = {},
): Promise<RecallScaleMetrics> {
  if (queries.length === 0) {
    throw new Error("measureRecallScale requires at least one query");
  }
  const k = options.k ?? 8;
  const dbPath = engine.db.path;
  const inMemory = dbPath === ":memory:" || dbPath.startsWith("file::memory:");
  const shouldReopen = options.coldReopen !== false && !inMemory;
  const rcharBefore = readProcRchar();

  let working = engine;
  let reopened = false;
  // The cold clock starts BEFORE `new CortexEngine({ dbPath })` so store open
  // and constructor prewarm are part of the honest end-to-end cold window.
  const coldStartedAt = performance.now();
  if (shouldReopen) {
    engine.close();
    working = options.reopenEngine
      ? options.reopenEngine(dbPath)
      : new CortexEngine({ dbPath });
    reopened = true;
  }
  const rawStartupTimings =
    reopened && typeof working.getStartupPhaseTimings === "function"
      ? working.getStartupPhaseTimings()
      : { storeOpenMs: 0, constructorPrewarmMs: 0 };
  const storeOpenMs = round(Math.max(0, rawStartupTimings.storeOpenMs));
  const constructorPrewarmMs = round(
    Math.max(0, rawStartupTimings.constructorPrewarmMs),
  );

  try {
    const first = queries[0];
    if (!first) throw new Error("measureRecallScale requires at least one query");
    const firstReadStartedAt = performance.now();
    const coldResponse = await working.recall({
      scopeId: first.scopeId,
      query: first.query,
      k: first.k ?? k,
    });
    const firstReadMs = round(Math.max(0, performance.now() - firstReadStartedAt));
    const endToEndColdMs = round(Math.max(0, performance.now() - coldStartedAt));
    const startupPhaseTimings: StartupPhaseTimings = {
      processStartMs: 0,
      storeOpenMs,
      constructorPrewarmMs,
      explicitPrewarmMs: 0,
      firstReadMs,
      endToEndColdMs,
    };
    const coldPhases: RecallPhaseStats = { ...(coldResponse.stats.phases ?? {}) };
    const cold: ColdRecallMetrics = {
      queryId: first.id ?? "cold_0",
      query: first.query,
      scopeId: first.scopeId,
      reopened,
      wallMs: endToEndColdMs,
      storeOpenMs,
      constructorPrewarmMs,
      firstReadMs,
      endToEndColdMs,
      startupPhaseTimings,
      elapsedMs: round(coldResponse.stats.elapsedMs),
      returned: coldResponse.items.length,
      abstained: coldResponse.status === "nothing_known" || coldResponse.stats.abstained,
      status: coldResponse.status,
      phases: coldPhases,
    };

    const latencies: number[] = [];
    const totals = zeroPhaseRecord();
    let embedCacheHitCount = 0;
    let rerankCacheHits = 0;
    for (const query of queries) {
      const startedAt = performance.now();
      const response = await working.recall({
        scopeId: query.scopeId,
        query: query.query,
        k: query.k ?? k,
      });
      const wallMs = Math.max(0, performance.now() - startedAt);
      latencies.push(wallMs);
      const phases = response.stats.phases;
      if (!phases) continue;
      for (const field of RECALL_PHASE_NUMERIC_FIELDS) {
        const value = phases[field];
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          totals[field] = (totals[field] ?? 0) + value;
        }
      }
      if (phases.embedCacheHit === true) embedCacheHitCount += 1;
      if (typeof phases.rerankCacheHits === "number" && phases.rerankCacheHits > 0) {
        rerankCacheHits += phases.rerankCacheHits;
      }
    }

    const sorted = [...latencies].sort((a, b) => a - b);
    const queryCount = latencies.length;
    const sumMs = latencies.reduce((sum, value) => sum + value, 0);
    const means = zeroPhaseRecord();
    for (const field of RECALL_PHASE_NUMERIC_FIELDS) {
      const total = totals[field] ?? 0;
      means[field] = round(total / Math.max(1, queryCount));
      totals[field] = round(total);
    }
    const rcharAfter = readProcRchar();
    const logicalRcharBytes =
      rcharBefore !== null && rcharAfter !== null
        ? Math.max(0, rcharAfter - rcharBefore)
        : null;

    return {
      queryCount,
      k,
      cold,
      warm: {
        queries: queryCount,
        p50Ms: round(percentile(sorted, 50)),
        p95Ms: round(percentile(sorted, 95)),
        p99Ms: round(percentile(sorted, 99)),
        meanMs: round(queryCount > 0 ? sumMs / queryCount : 0),
        minMs: round(sorted[0] ?? 0),
        maxMs: round(sorted[sorted.length - 1] ?? 0),
      },
      phases: {
        queries: queryCount,
        totals,
        means,
        embedCacheHitCount,
        rerankCacheHits,
      },
      rssMb: round(rssBytes() / (1024 * 1024), 2),
      logicalRcharBytes,
    };
  } finally {
    if (reopened && options.closeReopened !== false) {
      working.close();
    }
  }
}
