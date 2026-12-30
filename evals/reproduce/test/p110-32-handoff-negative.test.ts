/**
 * Wave 110 p110-32 negative controls (lane 8: handoff ledger).
 *
 * The Wave 110 handoff verifier must never let missing external evidence,
 * unlinked local observations or an incomplete unmeasured ledger reach
 * generalPromotionQualified:true, and must reject an attempted claim.
 * Matched clean local-only control must pass with local true / general false.
 */
import { describe, expect, test } from "bun:test";
import * as handoffModule from "../src/p110-handoff.ts";

type AnyRecord = Record<string, any>;
const mod = handoffModule as AnyRecord;
const PARENT_DIGEST =
  "560e0aab6507da34009c0c62cf913beb0c87fb8580ea3a0343fd847cb266c3de";
const EVIDENCE_DIGEST = "d3".repeat(32);
const OTHER_DIGEST = "11".repeat(32);
const LOCAL_TRACK_ID = "local-handoff";

type EvidenceMode = "clean" | "missing" | "missing-digest" | "mismatched";

interface ExternalSpec {
  key: string;
  id: string;
  label: string;
  fields: AnyRecord;
}

const EXTERNAL_TRACKS: ExternalSpec[] = [
  {
    key: "host",
    id: "external-host",
    label: "external host",
    fields: {
      host: "claude",
      hostId: "claude-local",
      executable: "claude",
      executableVersion: "1.0.0",
      version: "1.0.0",
    },
  },
  {
    key: "reader",
    id: "reader-dataset",
    label: "reader and licensed dataset",
    fields: {
      readerId: "reader-pinned-v1",
      readerVersion: "1.0.0",
      datasetId: "licensed-dataset-v1",
      labels: true,
      tokenizer: "pinned-tokenizer-v1",
    },
  },
  {
    key: "rustCompiler",
    id: "rust-compiler",
    label: "Rust compiler",
    fields: {
      rustc: "rustc 1.90.0",
      rustcVersion: "1.90.0",
      cargo: "cargo 1.90.0",
      cargoVersion: "1.90.0",
    },
  },
  {
    key: "dockerRuntime",
    id: "docker-runtime",
    label: "Docker runtime",
    fields: {
      runtime: "podman",
      runtimeVersion: "5.0.0",
      dockerVersion: "5.0.0",
      executable: "docker",
      image: "docker.io/library/nginx:1.27-alpine",
    },
  },
  {
    key: "stress",
    id: "stress-30m-60k-352k",
    label: "30-min/60k/352k stress input",
    fields: {
      durationMinutes: 30,
      minutes: 30,
      soakMinutes: 30,
      records: 60000,
      recordCount: 60000,
      evidenceCount: 60000,
      beliefs: 352342,
      beliefCount: 352342,
      scale: 352342,
      scaleRows: 352342,
      dimensions: 2048,
      memoryGiB: 6,
      eventsPerSecond: 1,
      requests: 100,
    },
  },
];

interface CaseOptions {
  claimGeneral?: boolean;
  missingExternal?: string;
  evidenceMode?: EvidenceMode;
  omitUnmeasured?: string;
  omitAllUnmeasured?: boolean;
}

function makeEvidenceLink(mode: EvidenceMode): AnyRecord | undefined {
  if (mode === "missing") return undefined;
  const link: AnyRecord = {
    kind: "receipt",
    uri: "evidence://p110/local-handoff",
    path: "evals/reproduce/receipts/p110-local-handoff.json",
    algorithm: "sha256",
  };
  if (mode !== "missing-digest") {
    const digest = mode === "mismatched" ? OTHER_DIGEST : EVIDENCE_DIGEST;
    link.digest = digest;
    link.sha256 = digest;
    link.boundDigest = digest;
  }
  return link;
}

function makeLocalObservation(mode: EvidenceMode): AnyRecord {
  const link = makeEvidenceLink(mode);
  const observation: AnyRecord = {
    id: "local-observation-1",
    observationId: "local-observation-1",
    trackId: LOCAL_TRACK_ID,
    track: LOCAL_TRACK_ID,
    kind: "local",
    required: true,
    observed: true,
    status: "accepted",
    passed: true,
  };
  if (mode === "missing") {
    observation.digest = "";
    observation.sha256 = "";
    observation.evidenceDigest = "";
  } else {
    observation.digest = EVIDENCE_DIGEST;
    observation.sha256 = EVIDENCE_DIGEST;
    observation.evidenceDigest = EVIDENCE_DIGEST;
  }
  if (link) {
    observation.evidenceLink = link;
    observation.evidence = link;
    observation.link = link;
    observation.evidenceLinks = [link];
  }
  return observation;
}

function makeLocalTrackEntry(mode: EvidenceMode): AnyRecord {
  const observation = makeLocalObservation(mode);
  const entry: AnyRecord = {
    id: LOCAL_TRACK_ID,
    trackId: LOCAL_TRACK_ID,
    track: LOCAL_TRACK_ID,
    kind: "local",
    required: true,
    status: "accepted",
    observed: true,
    passed: true,
    observation,
  };
  if (typeof observation.digest === "string" && observation.digest.length > 0) {
    entry.digest = observation.digest;
    entry.evidenceDigest = observation.digest;
  }
  if (observation.evidenceLink) {
    entry.evidenceLink = observation.evidenceLink;
    entry.evidence = observation.evidenceLink;
  }
  return entry;
}

function isAcceptedExternal(spec: ExternalSpec, opts: CaseOptions): boolean {
  if (opts.claimGeneral !== true) return false;
  return opts.missingExternal !== spec.id;
}

function shouldOmitTrack(id: string, opts: CaseOptions): boolean {
  return opts.omitAllUnmeasured === true || opts.omitUnmeasured === id;
}

function makeExternalEntry(spec: ExternalSpec, accepted: boolean): AnyRecord {
  const entry: AnyRecord = {
    id: spec.id,
    trackId: spec.id,
    track: spec.id,
    kind: spec.key,
    required: true,
    status: accepted ? "accepted" : "unmeasured",
    present: accepted,
    observed: accepted,
    measured: accepted,
    passed: accepted,
    ...spec.fields,
  };
  if (accepted) {
    const link = makeEvidenceLink("clean");
    entry.digest = EVIDENCE_DIGEST;
    entry.evidenceDigest = EVIDENCE_DIGEST;
    entry.evidenceLink = link;
    entry.evidence = link;
  } else {
    entry.reason = `${spec.label} not measured in this local handoff`;
    if (spec.key === "stress") {
      entry.durationMinutes = 0;
      entry.minutes = 0;
      entry.soakMinutes = 0;
      entry.records = 0;
      entry.recordCount = 0;
      entry.evidenceCount = 0;
      entry.beliefs = 0;
      entry.beliefCount = 0;
      entry.scale = 0;
      entry.scaleRows = 0;
    }
  }
  return entry;
}

function makeExternalMaps(opts: CaseOptions): {
  map: AnyRecord;
  flat: AnyRecord;
} {
  const map: AnyRecord = {};
  const flat: AnyRecord = {};
  for (const spec of EXTERNAL_TRACKS) {
    const entry = makeExternalEntry(spec, isAcceptedExternal(spec, opts));
    map[spec.key] = entry;
    map[spec.id] = entry;
    if (spec.key === "host") {
      map.externalHost = entry;
      flat.host = entry;
      flat.externalHost = entry;
    } else if (spec.key === "reader") {
      map.readerDataset = entry;
      map.dataset = entry;
      flat.reader = entry;
      flat.dataset = entry;
      flat.readerDataset = entry;
    } else if (spec.key === "rustCompiler") {
      flat.rustCompiler = entry;
      flat.rust = entry;
    } else if (spec.key === "dockerRuntime") {
      flat.dockerRuntime = entry;
      flat.docker = entry;
    } else if (spec.key === "stress") {
      flat.stress = entry;
      flat.stressInput = entry;
      flat.stressEvidence = entry;
    }
  }
  flat.external = map;
  flat.externalEnvironment = map;
  flat.environment = map;
  flat.prerequisites = map;
  return { map, flat };
}

function makeLedgerParts(opts: CaseOptions): {
  localEntry: AnyRecord;
  accepted: AnyRecord[];
  unmeasured: AnyRecord[];
  tracks: AnyRecord[];
} {
  const localEntry = makeLocalTrackEntry(opts.evidenceMode ?? "clean");
  const accepted: AnyRecord[] = [localEntry];
  const unmeasured: AnyRecord[] = [];
  for (const spec of EXTERNAL_TRACKS) {
    const acceptedExternal = isAcceptedExternal(spec, opts);
    const entry = makeExternalEntry(spec, acceptedExternal);
    if (acceptedExternal) {
      accepted.push(entry);
    } else if (!shouldOmitTrack(spec.id, opts)) {
      unmeasured.push(entry);
    }
  }
  return { localEntry, accepted, unmeasured, tracks: [...accepted, ...unmeasured] };
}

function claimFields(opts: CaseOptions): AnyRecord {
  const local = (opts.evidenceMode ?? "clean") === "clean";
  const general = opts.claimGeneral === true;
  return { localHandoffQualified: local, generalPromotionQualified: general };
}

function makeLedgerObject(opts: CaseOptions): AnyRecord {
  const parts = makeLedgerParts(opts);
  return {
    schema: "cortex/p110-handoff-ledger@1",
    parentDigest: PARENT_DIGEST,
    accepted: parts.accepted,
    rejected: [],
    unmeasured: parts.unmeasured,
    unmeasuredTrackIds: parts.unmeasured.map((row) => row.id),
    tracks: parts.tracks,
    complete: true,
    localHandoffQualified: (opts.evidenceMode ?? "clean") === "clean",
    generalPromotionQualified: opts.claimGeneral === true,
  };
}

function buildEnvelope(opts: CaseOptions): AnyRecord {
  const local = makeLocalObservation(opts.evidenceMode ?? "clean");
  const { map: external } = makeExternalMaps(opts);
  const ledger = makeLedgerObject(opts);
  const claims = claimFields(opts);
  return {
    schema: "cortex/p110-handoff@1",
    parentDigest: PARENT_DIGEST,
    snapshotDigest: PARENT_DIGEST,
    releaseFree: true,
    localOnly: opts.claimGeneral !== true,
    localObservations: [local],
    observations: [local],
    localEvidence: [local],
    requiredLocalObservations: [local],
    localObservationMap: { "local-observation-1": local },
    local: { observations: [local], qualified: claims.localHandoffQualified },
    external,
    externalEnvironment: external,
    environment: external,
    prerequisites: external,
    ledger,
    trackLedger: ledger,
    tracks: ledger.tracks,
    ledgerRecords: ledger.tracks,
    acceptedTracks: ledger.accepted,
    rejectedTracks: ledger.rejected,
    unmeasuredTracks: ledger.unmeasured,
    unmeasuredTrackIds: ledger.unmeasuredTrackIds,
    claims,
    claim: claims,
    proposed: claims,
    localHandoffQualified: claims.localHandoffQualified,
    generalPromotionQualified: claims.generalPromotionQualified,
  };
}

function buildFlat(opts: CaseOptions): AnyRecord {
  const local = makeLocalObservation(opts.evidenceMode ?? "clean");
  const { map: external, flat } = makeExternalMaps(opts);
  const parts = makeLedgerParts(opts);
  const claims = claimFields(opts);
  return {
    schema: "cortex/p110-handoff@1",
    parentDigest: PARENT_DIGEST,
    releaseFree: true,
    localObservations: [local],
    observations: [local],
    localObservation: local,
    externalHost: flat.host,
    host: flat.host,
    reader: flat.reader,
    dataset: flat.dataset,
    readerDataset: flat.readerDataset,
    rustCompiler: flat.rustCompiler,
    dockerRuntime: flat.dockerRuntime,
    stress: flat.stress,
    stressInput: flat.stressInput,
    external,
    externalEnvironment: external,
    environment: external,
    prerequisites: external,
    ledger: parts.tracks,
    trackLedger: parts.tracks,
    tracks: parts.tracks,
    ledgerRecords: parts.tracks,
    trackMap: Object.fromEntries(parts.tracks.map((row) => [row.id, row])),
    acceptedTracks: parts.accepted,
    rejectedTracks: [],
    unmeasuredTracks: parts.unmeasured,
    unmeasuredTrackIds: parts.unmeasured.map((row) => row.id),
    claims,
    claim: claims,
    localHandoffQualified: claims.localHandoffQualified,
    generalPromotionQualified: claims.generalPromotionQualified,
  };
}

function buildNested(opts: CaseOptions): AnyRecord {
  const local = makeLocalObservation(opts.evidenceMode ?? "clean");
  const { map: external } = makeExternalMaps(opts);
  const ledger = makeLedgerObject(opts);
  const claims = claimFields(opts);
  const handoff = {
    schema: "cortex/p110-handoff@1",
    parentDigest: PARENT_DIGEST,
    releaseFree: true,
    observations: [local],
    localObservations: [local],
    external,
    environment: external,
    ledger,
    claims,
    localHandoffQualified: claims.localHandoffQualified,
    generalPromotionQualified: claims.generalPromotionQualified,
  };
  return {
    schema: "cortex/p110-handoff@1",
    parentDigest: PARENT_DIGEST,
    handoff,
    observations: [local],
    localObservations: [local],
    external,
    environment: external,
    ledger,
    claims,
    claim: claims,
    proposed: claims,
    localHandoffQualified: claims.localHandoffQualified,
    generalPromotionQualified: claims.generalPromotionQualified,
  };
}

const BUILDERS: Array<{ name: string; build: (opts: CaseOptions) => AnyRecord }> = [
  { name: "envelope", build: buildEnvelope },
  { name: "flat", build: buildFlat },
  { name: "nested", build: buildNested },
];

const RESULT_CONTAINERS = [
  "handoff",
  "ledger",
  "result",
  "qualification",
  "claims",
  "claim",
  "summary",
  "verdict",
  "validation",
  "receipt",
];

function readField(result: AnyRecord, field: string): any {
  if (!result || typeof result !== "object") return undefined;
  if (field in result && result[field] !== undefined) return result[field];
  for (const container of RESULT_CONTAINERS) {
    const nested = result[container];
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) continue;
    if (field in nested && nested[field] !== undefined) return nested[field];
    for (const inner of ["handoff", "ledger", "result", "qualification", "claims", "claim"]) {
      const deep = nested[inner];
      if (deep && typeof deep === "object" && !Array.isArray(deep) && field in deep) {
        return deep[field];
      }
    }
  }
  return undefined;
}

const DIAGNOSTIC_KEYS = [
  "errors",
  "error",
  "reasons",
  "failures",
  "failure",
  "violations",
  "missing",
  "rejections",
  "rejectionReasons",
  "diagnostics",
];

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value == null) return;
  if (typeof value === "string") {
    if (value.trim().length > 0) out.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const item of Object.values(value as AnyRecord)) {
      collectStrings(item, out, depth + 1);
    }
  }
}

function failureMessages(result: AnyRecord): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 5 || node == null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = node as AnyRecord;
    for (const [key, value] of Object.entries(obj)) {
      if (DIAGNOSTIC_KEYS.includes(key)) {
        collectStrings(value, out);
      } else if (
        ["handoff", "result", "qualification", "claims", "claim", "summary", "verdict", "validation", "receipt", "errorsByTrack"].includes(key)
      ) {
        visit(value, depth + 1);
      }
    }
  };
  visit(result, 0);
  return [...new Set(out)];
}

function failureFlags(result: AnyRecord): string[] {
  const flags: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 3 || node == null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) return;
    const obj = node as AnyRecord;
    for (const key of ["ok", "valid", "accepted", "passed", "complete", "promotionEligible"]) {
      if (obj[key] === false) flags.push(`${key}=false`);
    }
    if (obj.rejected === true) flags.push("rejected=true");
    if (typeof obj.status === "string" && /reject|fail|block|invalid|incomplete/i.test(obj.status)) {
      flags.push(`status=${obj.status}`);
    }
    for (const key of ["handoff", "result", "qualification", "verdict", "validation", "receipt", "ledger"]) {
      if (key in obj) visit(obj[key], depth + 1);
    }
  };
  visit(result, 0);
  return [...new Set(flags)];
}

function hasFailureSignal(result: AnyRecord): boolean {
  return failureMessages(result).length > 0 || failureFlags(result).length > 0;
}

function isCleanLocalPass(result: AnyRecord): boolean {
  if (!result || typeof result !== "object") return false;
  if (readField(result, "localHandoffQualified") !== true) return false;
  if (readField(result, "generalPromotionQualified") !== false) return false;
  return !hasFailureSignal(result);
}

interface Callable {
  label: string;
  invoke: (input: AnyRecord) => AnyRecord;
}

interface Evaluator {
  label: string;
  run: (opts: CaseOptions) => AnyRecord;
}

function exportedCallables(): Callable[] {
  const preferredNames = [
    "verifyP110Handoff",
    "evaluateP110Handoff",
    "assessP110Handoff",
    "verifyHandoffLedger",
    "evaluateHandoffLedger",
    "compileHandoffLedger",
    "buildHandoffLedger",
    "assessHandoffLedger",
    "validateHandoffLedger",
    "verifyHandoff",
    "evaluateHandoff",
    "assessHandoff",
    "validateHandoff",
    "qualifyHandoff",
    "checkHandoff",
    "deriveHandoff",
    "handoffLedger",
    "p110Handoff",
  ];
  const out: Callable[] = [];
  const seen = new Set<string>();
  const add = (label: string, fn: (...args: any[]) => any, thisArg?: any): void => {
    if (seen.has(label)) return;
    seen.add(label);
    out.push({
      label,
      invoke: (input: AnyRecord) =>
        (thisArg ? fn.call(thisArg, input) : fn(input)) as AnyRecord,
    });
  };
  for (const name of preferredNames) {
    if (typeof mod[name] === "function") add(name, mod[name] as any);
  }
  for (const [name, value] of Object.entries(mod)) {
    if (typeof value === "function" && !seen.has(name)) {
      if ((value as Function).length <= 2) add(name, value as any);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, member] of Object.entries(value as AnyRecord)) {
        if (
          typeof member === "function" &&
          /verify|evaluate|assess|compile|build|validate|qualify|check|ledger|handoff/i.test(key)
        ) {
          add(`${name}.${key}`, member as any, value);
        }
      }
    }
  }
  return out;
}

let cachedEvaluator: Evaluator | undefined;

function selectEvaluator(): Evaluator {
  const callables = exportedCallables();
  const failures: string[] = [];
  const cleanPassing: Evaluator[] = [];
  for (const callable of callables) {
    for (const builder of BUILDERS) {
      const run = (opts: CaseOptions): AnyRecord => {
        try {
          return callable.invoke(builder.build(opts));
        } catch (error) {
          return { thrown: String(error) };
        }
      };
      let clean: AnyRecord;
      try {
        clean = callable.invoke(builder.build({}));
      } catch (error) {
        failures.push(`${callable.label}/${builder.name}: ${String(error)}`);
        continue;
      }
      if (isCleanLocalPass(clean)) {
        cleanPassing.push({
          label: `${callable.label}/${builder.name}`,
          run,
        });
      }
    }
  }
  if (cleanPassing.length === 0) {
    throw new Error(
      "p110-handoff.ts must export a verifier that accepts the clean local-handoff-only control with localHandoffQualified:true and generalPromotionQualified:false. Tried: " +
        failures.slice(0, 12).join(" | "),
    );
  }
  for (const candidate of cleanPassing) {
    const probe = candidate.run({ evidenceMode: "missing" });
    if (
      readField(probe, "localHandoffQualified") === false &&
      hasFailureSignal(probe)
    ) {
      return candidate;
    }
  }
  return cleanPassing[0]!;
}

function evaluator(): Evaluator {
  if (!cachedEvaluator) cachedEvaluator = selectEvaluator();
  return cachedEvaluator;
}

function diagnosticsText(result: AnyRecord): string {
  return [...failureMessages(result), ...failureFlags(result)].join(" | ");
}

describe("p110-32 Wave 110 handoff ledger negative controls", () => {
  test("matched clean local-handoff-only control passes with local true and general false", () => {
    const result = evaluator().run({});
    expect(readField(result, "localHandoffQualified")).toBe(true);
    expect(readField(result, "generalPromotionQualified")).toBe(false);
    expect(failureMessages(result)).toEqual([]);
    expect(failureFlags(result)).toEqual([]);
  });

  test("C1: missing external host, reader/dataset, Rust compiler, Docker runtime or 30-min/60k/352k stress input cannot set generalPromotionQualified true", () => {
    for (const spec of EXTERNAL_TRACKS) {
      const result = evaluator().run({
        claimGeneral: true,
        missingExternal: spec.id,
      });
      const general = readField(result, "generalPromotionQualified");
      expect(
        general,
        `missing ${spec.label} must not keep generalPromotionQualified:true`,
      ).toBe(false);
      expect(general).not.toBe(true);
      expect(
        hasFailureSignal(result),
        `missing ${spec.label} must produce a strict rejection, not a silent pass`,
      ).toBe(true);
      expect(diagnosticsText(result)).toMatch(
        /general|promot|external|host|reader|dataset|rust|docker|stress|unmeasured|missing|required|blocked|not qualified/i,
      );
    }
  });

  test("C2: local observation missing its digest-bound evidence link fails strictly", () => {
    for (const mode of ["missing", "missing-digest", "mismatched"] as const) {
      const result = evaluator().run({ evidenceMode: mode });
      expect(
        readField(result, "localHandoffQualified"),
        `evidence mode ${mode} must invalidate localHandoffQualified`,
      ).toBe(false);
      expect(readField(result, "generalPromotionQualified")).toBe(false);
      expect(
        hasFailureSignal(result),
        `evidence mode ${mode} must produce a strict rejection`,
      ).toBe(true);
      expect(diagnosticsText(result)).toMatch(
        /evidence|digest|link|observation|missing|unbound|mismatch|local|required/i,
      );
    }
  });

  test("C3: omitting an unmeasured track from the handoff ledger fails strictly", () => {
    for (const spec of EXTERNAL_TRACKS) {
      const result = evaluator().run({ omitUnmeasured: spec.id });
      expect(
        readField(result, "localHandoffQualified"),
        `omitting unmeasured track ${spec.id} must invalidate localHandoffQualified`,
      ).toBe(false);
      expect(readField(result, "generalPromotionQualified")).toBe(false);
      expect(
        hasFailureSignal(result),
        `omitting unmeasured track ${spec.id} must produce a strict rejection`,
      ).toBe(true);
      expect(diagnosticsText(result)).toMatch(
        /track|ledger|unmeasured|missing|omit|complete|required|denominator|absent/i,
      );
    }
    const allOmitted = evaluator().run({ omitAllUnmeasured: true });
    expect(readField(allOmitted, "localHandoffQualified")).toBe(false);
    expect(readField(allOmitted, "generalPromotionQualified")).toBe(false);
    expect(hasFailureSignal(allOmitted)).toBe(true);
    expect(diagnosticsText(allOmitted)).toMatch(
      /track|ledger|unmeasured|missing|omit|complete|required|denominator|absent/i,
    );
  });
});
