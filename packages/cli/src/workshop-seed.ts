/**
 * Wave 53 §5 — disposable workshop seed module.
 *
 * Seeds a small, deterministic "How long can I reserve the workshop?" scenario
 * into the governed Cortex engine:
 *
 *   - three distinct, real Ed25519 principals (author, authorized reviewer,
 *     read-only reader), all registered in the engine and audited;
 *   - one versioned handbook rule (`handbook@1`: 2 hours) in a shared policy
 *     scope, approved by the authorized reviewer;
 *   - two project scopes (`project-a`, `project-b`) with the same subject and
 *     setting. Project A has a six-hour request plus an approved four-hour
 *     grant; project B has a six-hour request and a complete register with no
 *     exception;
 *   - a complete revisioned register in each project scope (signed evidence)
 *     and an explicit versioned authority policy naming the reviewer.
 *
 * The module also owns isolation: a store is a directory carrying an
 * ownership marker, and `removeWorkshopStore()` deletes only a marked
 * directory whose recorded canonical path matches. Foreign, unmarked or
 * symlinked paths are refused and never partially removed.
 *
 * The CLI entry point and `showcase` command are intentionally untouched; the
 * W53 showcase handler composes this module. Default behaviour uses the
 * deterministic local embedder with no provider calls.
 */

import {
  canonicalize,
  CortexEngine,
  generateKeypair,
  sha256Hex,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type PrincipalKind,
  type ScopeRecord,
} from "@mocaos/cortex-core";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// Pinned coordinates and timeline (UTC milliseconds, half-open intervals)
// ---------------------------------------------------------------------------

export const WORKSHOP_SCENARIO_ID = "workshop-reservation@1" as const;
export const WORKSHOP_SUBJECT = "workshop" as const;
export const WORKSHOP_SETTING = "reservation" as const;

export const WORKSHOP_SCOPES = {
  policy: "scope:workshop-policy",
  projectA: "scope:workshop-project-a",
  projectB: "scope:workshop-project-b",
} as const;

export const WORKSHOP_PROJECT_IDS = {
  projectA: "project-a",
  projectB: "project-b",
} as const;

export type WorkshopProjectId =
  | typeof WORKSHOP_PROJECT_IDS.projectA
  | typeof WORKSHOP_PROJECT_IDS.projectB;

export const WORKSHOP_PRINCIPAL_IDS = {
  author: "human:workshop-author",
  reviewer: "human:workshop-reviewer",
  reader: "human:workshop-reader",
} as const;

export type WorkshopDecisionRole = "default" | "request" | "grant" | "deny" | "revoke";

export interface WorkshopTimeline {
  handbookEffectiveAt: number;
  handbookRecordedAt: number;
  projectWeekStart: number;
  requestRecordedAt: number;
  grantValidFrom: number;
  grantRecordedAt: number;
  approvalRecordedAt: number;
  grantValidUntil: number;
  registerRecordedAt: number;
  demoReadAt: number;
  fridayCorrectionAt: number;
}

/** Fixed UTC instants. Grant validity is half-open: [Dec 21 00:00, Dec 26 00:00). */
export const WORKSHOP_TIMELINE: WorkshopTimeline = {
  handbookEffectiveAt: Date.UTC(2026, 11, 1, 0, 0, 0),
  handbookRecordedAt: Date.UTC(2026, 11, 1, 0, 0, 0),
  projectWeekStart: Date.UTC(2026, 11, 21, 0, 0, 0),
  requestRecordedAt: Date.UTC(2026, 11, 21, 9, 0, 0),
  grantValidFrom: Date.UTC(2026, 11, 21, 0, 0, 0),
  grantRecordedAt: Date.UTC(2026, 11, 22, 9, 30, 0),
  approvalRecordedAt: Date.UTC(2026, 11, 22, 10, 0, 0),
  grantValidUntil: Date.UTC(2026, 11, 26, 0, 0, 0), // through Friday Dec 25
  registerRecordedAt: Date.UTC(2026, 11, 22, 10, 5, 0),
  demoReadAt: Date.UTC(2026, 11, 23, 12, 0, 0), // Wednesday Dec 23
  fridayCorrectionAt: Date.UTC(2026, 11, 25, 12, 0, 0),
};

export const WORKSHOP_HANDBOOK_REVISION = "handbook@1" as const;
export const WORKSHOP_AUTHORITY_POLICY_REVISION = "workshop-authority@1" as const;
export const WORKSHOP_REGISTER_REVISIONS = {
  projectA: "register-project-a@1",
  projectB: "register-project-b@1",
} as const;

export const WORKSHOP_DEFAULT_ALLOWANCE = { value: "2", unit: "hours" } as const;
export const WORKSHOP_REQUEST_ALLOWANCE = { value: "6", unit: "hours" } as const;
export const WORKSHOP_GRANT_ALLOWANCE = { value: "4", unit: "hours" } as const;

export const WORKSHOP_STORE_SCHEMA = "cortex/workshop-store@1" as const;
export const WORKSHOP_STORE_OWNER = "cortex-workshop-seed" as const;
export const WORKSHOP_STORE_MARKER = ".cortex-workshop-store.json" as const;

// ---------------------------------------------------------------------------
// Errors and public types
// ---------------------------------------------------------------------------

export class WorkshopError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "WorkshopError";
    this.code = code;
  }
}

export interface WorkshopClock {
  now(): number;
  set(ms: number): void;
}

export function createWorkshopClock(
  start: number = WORKSHOP_TIMELINE.demoReadAt,
): WorkshopClock {
  if (typeof start !== "number" || !Number.isFinite(start)) {
    throw new WorkshopError("workshop.invalid_argument", "clock start must be a finite number");
  }
  let current = Math.trunc(start);
  return {
    now: () => current,
    set(ms: number): void {
      if (typeof ms !== "number" || !Number.isFinite(ms)) {
        throw new WorkshopError("workshop.invalid_argument", "clock value must be a finite number");
      }
      current = Math.trunc(ms);
    },
  };
}

export interface WorkshopActors {
  author: PrincipalKeypair;
  reviewer: PrincipalKeypair;
  reader: PrincipalKeypair;
}

export interface WorkshopDecisionStatement {
  schema: "cortex/decision@1";
  revision: string;
  role: WorkshopDecisionRole;
  subject: string;
  setting: string;
  ref: string;
  value?: string;
  unit?: string;
  target?: string;
  validAt: number;
  invalidAt?: number;
}

export interface WorkshopDecisionDocSpec {
  ref: string;
  revision: string;
  statement: WorkshopDecisionStatement;
  text: string;
  quote: string;
  sourceUri: string;
  recordedAt: number;
  approver?: string;
  approvedAt?: number;
}

export interface WorkshopHandbookSpec extends WorkshopDecisionDocSpec {
  version: number;
}

export interface WorkshopRegisterEntrySpec {
  ref: string;
  role: "request" | "grant";
  key: "requestA" | "requestB" | "grantA";
}

export interface WorkshopRegisterSpec {
  registerId: string;
  revision: string;
  complete: true;
  coveredValidFrom: number;
  coveredValidUntil: number;
  entries: WorkshopRegisterEntrySpec[];
  sourceUri: string;
  recordedAt: number;
}

export interface WorkshopExpectedOutcome {
  state: "supported";
  value: string;
  unit: string;
  basisRoles: Array<"default" | "grant">;
  approvalRequired: boolean;
  action: "answer";
}

export interface WorkshopProjectSpec {
  id: WorkshopProjectId;
  name: string;
  scopeId: string;
  setting: string;
  request: WorkshopDecisionDocSpec;
  grant?: WorkshopDecisionDocSpec;
  register: WorkshopRegisterSpec;
  expected: WorkshopExpectedOutcome;
}

export interface WorkshopScenario {
  schema: "cortex/workshop-seed@1";
  scenarioId: typeof WORKSHOP_SCENARIO_ID;
  subject: typeof WORKSHOP_SUBJECT;
  setting: typeof WORKSHOP_SETTING;
  providerCalls: "none";
  requiresExternalConsent: false;
  principals: {
    author: { principalId: string; role: "author"; kind: "human" };
    reviewer: { principalId: string; role: "reviewer"; kind: "human" };
    reader: { principalId: string; role: "reader"; kind: "human" };
  };
  scopes: typeof WORKSHOP_SCOPES;
  timeline: WorkshopTimeline;
  authorityPolicy: {
    revision: typeof WORKSHOP_AUTHORITY_POLICY_REVISION;
    text: string;
    sourceUri: string;
    recordedAt: number;
    authorizedReviewers: string[];
    authorizedSources: string[];
    authorizedScopes: string[];
  };
  handbook: WorkshopHandbookSpec;
  projects: {
    projectA: WorkshopProjectSpec;
    projectB: WorkshopProjectSpec;
  };
}

/** Pure, JSON-serializable scenario description (no engine or keys). */
export function workshopScenario(): WorkshopScenario {
  const t = WORKSHOP_TIMELINE;
  const reviewerId = WORKSHOP_PRINCIPAL_IDS.reviewer;
  const handbookQuote = `The standard workshop reservation allowance is ${WORKSHOP_DEFAULT_ALLOWANCE.value} ${WORKSHOP_DEFAULT_ALLOWANCE.unit}.`;
  const handbookText = `Workshop handbook revision ${WORKSHOP_HANDBOOK_REVISION}. ${handbookQuote}`;
  const handbookStatement: WorkshopDecisionStatement = {
    schema: "cortex/decision@1",
    revision: WORKSHOP_HANDBOOK_REVISION,
    role: "default",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: WORKSHOP_HANDBOOK_REVISION,
    value: WORKSHOP_DEFAULT_ALLOWANCE.value,
    unit: WORKSHOP_DEFAULT_ALLOWANCE.unit,
    validAt: t.handbookEffectiveAt,
  };

  const requestQuoteA = "Project A requests a workshop reservation allowance of 6 hours";
  const requestQuoteB = "Project B requests a workshop reservation allowance of 6 hours";
  const requestStatementA: WorkshopDecisionStatement = {
    schema: "cortex/decision@1",
    revision: "request-project-a-1",
    role: "request",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "request-project-a-1",
    value: WORKSHOP_REQUEST_ALLOWANCE.value,
    unit: WORKSHOP_REQUEST_ALLOWANCE.unit,
    validAt: t.projectWeekStart,
  };
  const requestStatementB: WorkshopDecisionStatement = {
    schema: "cortex/decision@1",
    revision: "request-project-b-1",
    role: "request",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "request-project-b-1",
    value: WORKSHOP_REQUEST_ALLOWANCE.value,
    unit: WORKSHOP_REQUEST_ALLOWANCE.unit,
    validAt: t.projectWeekStart,
  };
  const grantQuote = "the workshop reservation allowance is 4 hours";
  const grantStatement: WorkshopDecisionStatement = {
    schema: "cortex/decision@1",
    revision: "grant-project-a-1",
    role: "grant",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "grant-project-a-1",
    value: WORKSHOP_GRANT_ALLOWANCE.value,
    unit: WORKSHOP_GRANT_ALLOWANCE.unit,
    validAt: t.grantValidFrom,
    invalidAt: t.grantValidUntil,
  };
  const policyText =
    `Workshop authority policy ${WORKSHOP_AUTHORITY_POLICY_REVISION}. ` +
    `Subject: ${WORKSHOP_SUBJECT}. Setting: ${WORKSHOP_SETTING}. ` +
    `Authorized policy source: ${WORKSHOP_HANDBOOK_REVISION}. ` +
    `Authorized reviewer: ${reviewerId}. ` +
    `Authorized project scopes: ${WORKSHOP_SCOPES.projectA}, ${WORKSHOP_SCOPES.projectB}.`;

  const commonRegister = {
    complete: true as const,
    coveredValidFrom: t.grantValidFrom,
    coveredValidUntil: t.grantValidUntil,
    recordedAt: t.registerRecordedAt,
  };

  return {
    schema: "cortex/workshop-seed@1",
    scenarioId: WORKSHOP_SCENARIO_ID,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    providerCalls: "none",
    requiresExternalConsent: false,
    principals: {
      author: {
        principalId: WORKSHOP_PRINCIPAL_IDS.author,
        role: "author",
        kind: "human",
      },
      reviewer: {
        principalId: reviewerId,
        role: "reviewer",
        kind: "human",
      },
      reader: {
        principalId: WORKSHOP_PRINCIPAL_IDS.reader,
        role: "reader",
        kind: "human",
      },
    },
    scopes: { ...WORKSHOP_SCOPES },
    timeline: { ...t },
    authorityPolicy: {
      revision: WORKSHOP_AUTHORITY_POLICY_REVISION,
      text: policyText,
      sourceUri: "workshop://policy/authority-v1.md",
      recordedAt: t.handbookRecordedAt,
      authorizedReviewers: [reviewerId],
      authorizedSources: [WORKSHOP_HANDBOOK_REVISION],
      authorizedScopes: [WORKSHOP_SCOPES.projectA, WORKSHOP_SCOPES.projectB],
    },
    handbook: {
      version: 1,
      ref: WORKSHOP_HANDBOOK_REVISION,
      revision: WORKSHOP_HANDBOOK_REVISION,
      statement: handbookStatement,
      text: handbookText,
      quote: handbookQuote,
      sourceUri: "workshop://handbook/handbook@1.md",
      recordedAt: t.handbookRecordedAt,
    },
    projects: {
      projectA: {
        id: WORKSHOP_PROJECT_IDS.projectA,
        name: "Project A",
        scopeId: WORKSHOP_SCOPES.projectA,
        setting: WORKSHOP_SETTING,
        request: {
          ref: "request-project-a-1",
          revision: "request-project-a-1",
          statement: requestStatementA,
          text:
            "Project A request request-project-a-1. " +
            "Project A requests a workshop reservation allowance of 6 hours for the week starting 2026-12-21.",
          quote: requestQuoteA,
          sourceUri: "workshop://projects/project-a/request-1.md",
          recordedAt: t.requestRecordedAt,
        },
        grant: {
          ref: "grant-project-a-1",
          revision: "grant-project-a-1",
          statement: grantStatement,
          text:
            "Project A grant grant-project-a-1, approved by " +
            `${reviewerId}. For Project A, ${grantQuote} from 2026-12-21 through 2026-12-25.`,
          quote: grantQuote,
          sourceUri: "workshop://projects/project-a/grant-1.md",
          recordedAt: t.grantRecordedAt,
          approver: reviewerId,
          approvedAt: t.approvalRecordedAt,
        },
        register: {
          registerId: WORKSHOP_REGISTER_REVISIONS.projectA,
          revision: WORKSHOP_REGISTER_REVISIONS.projectA,
          entries: [
            { ref: "request-project-a-1", role: "request", key: "requestA" },
            { ref: "grant-project-a-1", role: "grant", key: "grantA" },
          ],
          sourceUri: "workshop://projects/project-a/register-v1.json",
          ...commonRegister,
        },
        expected: {
          state: "supported",
          value: WORKSHOP_GRANT_ALLOWANCE.value,
          unit: WORKSHOP_GRANT_ALLOWANCE.unit,
          basisRoles: ["default", "grant"],
          approvalRequired: true,
          action: "answer",
        },
      },
      projectB: {
        id: WORKSHOP_PROJECT_IDS.projectB,
        name: "Project B",
        scopeId: WORKSHOP_SCOPES.projectB,
        setting: WORKSHOP_SETTING,
        request: {
          ref: "request-project-b-1",
          revision: "request-project-b-1",
          statement: requestStatementB,
          text:
            "Project B request request-project-b-1. " +
            "Project B requests a workshop reservation allowance of 6 hours for the week starting 2026-12-21.",
          quote: requestQuoteB,
          sourceUri: "workshop://projects/project-b/request-1.md",
          recordedAt: t.requestRecordedAt,
        },
        register: {
          registerId: WORKSHOP_REGISTER_REVISIONS.projectB,
          revision: WORKSHOP_REGISTER_REVISIONS.projectB,
          entries: [{ ref: "request-project-b-1", role: "request", key: "requestB" }],
          sourceUri: "workshop://projects/project-b/register-v1.json",
          ...commonRegister,
        },
        expected: {
          state: "supported",
          value: WORKSHOP_DEFAULT_ALLOWANCE.value,
          unit: WORKSHOP_DEFAULT_ALLOWANCE.unit,
          basisRoles: ["default"],
          approvalRequired: false,
          action: "answer",
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Stable IDs shared by seed, lookup helpers and tests
// ---------------------------------------------------------------------------

function stableId(prefix: "ev" | "bl", key: string): string {
  return `${prefix}_${sha256Hex(`${WORKSHOP_SCENARIO_ID}:${prefix}:${key}`).slice(0, 24)}`;
}

export interface WorkshopEvidenceIds {
  authorityPolicy: string;
  handbookV1: string;
  requestA: string;
  grantA: string;
  registerA: string;
  requestB: string;
  registerB: string;
}

export function workshopEvidenceIds(): WorkshopEvidenceIds {
  return {
    authorityPolicy: stableId("ev", "authority-policy"),
    handbookV1: stableId("ev", "handbook-v1"),
    requestA: stableId("ev", "request-a"),
    grantA: stableId("ev", "grant-a"),
    registerA: stableId("ev", "register-a"),
    requestB: stableId("ev", "request-b"),
    registerB: stableId("ev", "register-b"),
  };
}

export interface WorkshopBeliefIds {
  handbookV1: string;
  requestA: string;
  grantA: string;
  requestB: string;
}

export function workshopBeliefIds(): WorkshopBeliefIds {
  return {
    handbookV1: stableId("bl", "handbook-v1-default"),
    requestA: stableId("bl", "request-a"),
    grantA: stableId("bl", "grant-a"),
    requestB: stableId("bl", "request-b"),
  };
}

// ---------------------------------------------------------------------------
// Disposable owned store + marker-safe cleanup
// ---------------------------------------------------------------------------

export interface WorkshopStoreMarker {
  schema: typeof WORKSHOP_STORE_SCHEMA;
  owner: typeof WORKSHOP_STORE_OWNER;
  scenarioId: typeof WORKSHOP_SCENARIO_ID;
  dataDir: string;
  createdAt: number;
}

export interface WorkshopStorePaths {
  dataDir: string;
  dbPath: string;
  markerPath: string;
}

export interface WorkshopStore extends WorkshopStorePaths {
  marker: WorkshopStoreMarker;
  created: boolean;
}

export interface CreateWorkshopStoreOptions {
  /** Explicit directory to initialise or reuse; defaults to a fresh mkdtemp. */
  dir?: string;
  /** Parent for the default fresh mkdtemp directory. */
  parentDir?: string;
  now?: () => number;
}

export interface WorkshopCleanupResult {
  dataDir: string;
  markerPath: string;
  removed: boolean;
  alreadyAbsent: boolean;
}

function workshopStorePaths(dir: string): WorkshopStorePaths {
  const dataDir = resolve(dir);
  return {
    dataDir,
    dbPath: join(dataDir, "cortex.db"),
    markerPath: join(dataDir, WORKSHOP_STORE_MARKER),
  };
}

function readWorkshopMarker(markerPath: string): WorkshopStoreMarker | undefined {
  let markerStat;
  try {
    markerStat = lstatSync(markerPath);
  } catch {
    return undefined;
  }
  if (markerStat.isSymbolicLink() || !markerStat.isFile()) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const row = parsed as Record<string, unknown>;
    if (row.schema !== WORKSHOP_STORE_SCHEMA) return undefined;
    if (row.owner !== WORKSHOP_STORE_OWNER) return undefined;
    if (row.scenarioId !== WORKSHOP_SCENARIO_ID) return undefined;
    if (typeof row.dataDir !== "string" || typeof row.createdAt !== "number") return undefined;
    return {
      schema: WORKSHOP_STORE_SCHEMA,
      owner: WORKSHOP_STORE_OWNER,
      scenarioId: WORKSHOP_SCENARIO_ID,
      dataDir: row.dataDir,
      createdAt: row.createdAt,
    };
  } catch {
    return undefined;
  }
}

function writeWorkshopMarker(paths: WorkshopStorePaths, createdAt: number): WorkshopStoreMarker {
  const marker: WorkshopStoreMarker = {
    schema: WORKSHOP_STORE_SCHEMA,
    owner: WORKSHOP_STORE_OWNER,
    scenarioId: WORKSHOP_SCENARIO_ID,
    dataDir: realpathSync(paths.dataDir),
    createdAt,
  };
  writeFileSync(paths.markerPath, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(paths.markerPath, 0o600);
  } catch {
    /* best effort on exotic filesystems */
  }
  return marker;
}

/**
 * Create or reuse a disposable workshop store. A fresh directory gets an
 * ownership marker; an existing explicit directory is accepted only when it
 * is empty or already carries a valid matching marker. Foreign non-empty
 * directories are refused without touching their contents.
 */
export function createWorkshopStore(options: CreateWorkshopStoreOptions = {}): WorkshopStore {
  const now = options.now ?? (() => Date.now());
  const explicitDir = options.dir?.trim();
  if (explicitDir) {
    const dir = resolve(explicitDir);
    if (existsSync(dir)) {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new WorkshopError(
          "workshop.store_not_directory",
          `workshop store path is not a plain directory: ${dir}`,
        );
      }
      const canonical = realpathSync(dir);
      const paths = workshopStorePaths(canonical);
      if (existsSync(paths.markerPath)) {
        const marker = readWorkshopMarker(paths.markerPath);
        if (!marker || resolve(marker.dataDir) !== canonical) {
          throw new WorkshopError(
            "workshop.store_not_owned",
            `workshop store marker does not own ${canonical}`,
          );
        }
        return { ...paths, marker, created: false };
      }
      const entries = readdirSync(canonical);
      if (entries.length > 0) {
        throw new WorkshopError(
          "workshop.store_not_owned",
          `refusing to initialise non-empty unowned directory: ${canonical}`,
        );
      }
      try {
        chmodSync(canonical, 0o700);
      } catch {
        /* best effort */
      }
      const marker = writeWorkshopMarker(paths, now());
      return { ...paths, marker, created: true };
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    const canonical = realpathSync(dir);
    const paths = workshopStorePaths(canonical);
    const marker = writeWorkshopMarker(paths, now());
    return { ...paths, marker, created: true };
  }

  const parent = resolve(options.parentDir ?? tmpdir());
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "cortex-workshop-"));
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  const canonical = realpathSync(dir);
  const paths = workshopStorePaths(canonical);
  const marker = writeWorkshopMarker(paths, now());
  return { ...paths, marker, created: true };
}

/**
 * Remove only a directory proven to be an owned workshop store. Refuses
 * unmarked, foreign, symlinked or relocated directories and leaves siblings
 * and parents untouched. Removing an already-absent path is idempotent.
 */
export function removeWorkshopStore(target: WorkshopStore | string): WorkshopCleanupResult {
  const raw = typeof target === "string" ? target : target.dataDir;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new WorkshopError("workshop.invalid_argument", "workshop store path is required");
  }
  const dir = resolve(raw);
  const paths = workshopStorePaths(dir);
  if (!existsSync(dir)) {
    return { dataDir: dir, markerPath: paths.markerPath, removed: false, alreadyAbsent: true };
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkshopError(
      "workshop.store_not_owned",
      `refusing to remove non-directory or symlinked path: ${dir}`,
    );
  }
  const canonical = realpathSync(dir);
  if (canonical === resolve(canonical, "..")) {
    throw new WorkshopError("workshop.store_not_owned", "refusing to remove filesystem root");
  }
  const markerPath = join(canonical, WORKSHOP_STORE_MARKER);
  const marker = readWorkshopMarker(markerPath);
  if (!marker || resolve(marker.dataDir) !== canonical) {
    throw new WorkshopError(
      "workshop.store_not_owned",
      `refusing to remove unowned directory: ${canonical}`,
    );
  }
  rmSync(canonical, { recursive: true, force: true });
  return { dataDir: canonical, markerPath, removed: true, alreadyAbsent: false };
}

// ---------------------------------------------------------------------------
// Real principals and governed seeding
// ---------------------------------------------------------------------------

const PRINCIPAL_KINDS: readonly PrincipalKind[] = ["human", "agent", "curator", "service"];

function keypairFromExisting(record: PrincipalKeypair): PrincipalKeypair {
  return {
    principalId: record.principalId,
    kind: record.kind,
    publicKeyPem: record.publicKeyPem,
    privateKeyPem: record.privateKeyPem,
    keyId: record.keyId,
    ...(record.machineId !== undefined ? { machineId: record.machineId } : {}),
    ...(record.ownerPrincipalId !== undefined
      ? { ownerPrincipalId: record.ownerPrincipalId }
      : {}),
  };
}

function validateWorkshopActors(actors: WorkshopActors): WorkshopActors {
  const rows: Array<[keyof WorkshopActors, string]> = [
    ["author", WORKSHOP_PRINCIPAL_IDS.author],
    ["reviewer", WORKSHOP_PRINCIPAL_IDS.reviewer],
    ["reader", WORKSHOP_PRINCIPAL_IDS.reader],
  ];
  for (const [role, expectedId] of rows) {
    const actor = actors[role];
    if (!actor || actor.principalId !== expectedId) {
      throw new WorkshopError(
        "workshop.invalid_argument",
        `workshop ${role} must use principal ${expectedId}`,
      );
    }
    if (!PRINCIPAL_KINDS.includes(actor.kind)) {
      throw new WorkshopError(
        "workshop.invalid_argument",
        `workshop ${role} has unsupported principal kind`,
      );
    }
    if (!actor.publicKeyPem || !actor.privateKeyPem || !actor.keyId) {
      throw new WorkshopError("workshop.invalid_argument", `workshop ${role} is not a real keypair`);
    }
  }
  if (actors.reviewer.kind !== "human" && actors.reviewer.kind !== "curator") {
    throw new WorkshopError(
      "workshop.reviewer_not_authorized",
      "workshop reviewer must be a human or curator principal",
    );
  }
  const ids = new Set([actors.author.principalId, actors.reviewer.principalId, actors.reader.principalId]);
  const publicKeys = new Set([
    actors.author.publicKeyPem,
    actors.reviewer.publicKeyPem,
    actors.reader.publicKeyPem,
  ]);
  const privateKeys = new Set([
    actors.author.privateKeyPem,
    actors.reviewer.privateKeyPem,
    actors.reader.privateKeyPem,
  ]);
  const keyIds = new Set([actors.author.keyId, actors.reviewer.keyId, actors.reader.keyId]);
  if (ids.size !== 3 || publicKeys.size !== 3 || privateKeys.size !== 3 || keyIds.size !== 3) {
    throw new WorkshopError(
      "workshop.principal_not_distinct",
      "author, reviewer and reader must be three distinct principals and keys",
    );
  }
  return actors;
}

/** Generate three fresh, distinct Ed25519 workshop principals. */
export function generateWorkshopActors(): WorkshopActors {
  return validateWorkshopActors({
    author: generateKeypair(WORKSHOP_PRINCIPAL_IDS.author, "human", "workshop-demo"),
    reviewer: generateKeypair(WORKSHOP_PRINCIPAL_IDS.reviewer, "human", "workshop-demo"),
    reader: generateKeypair(WORKSHOP_PRINCIPAL_IDS.reader, "human", "workshop-demo"),
  });
}

function resolveWorkshopActors(
  engine: CortexEngine,
  supplied?: WorkshopActors,
): WorkshopActors {
  if (supplied) return validateWorkshopActors(supplied);
  const actorFor = (
    role: keyof WorkshopActors,
    principalId: string,
    kind: PrincipalKind,
  ): PrincipalKeypair => {
    const existing = engine.getPrincipal(principalId);
    return existing
      ? keypairFromExisting(existing)
      : generateKeypair(principalId, kind, "workshop-demo");
  };
  const actors = validateWorkshopActors({
    author: actorFor("author", WORKSHOP_PRINCIPAL_IDS.author, "human"),
    reviewer: actorFor("reviewer", WORKSHOP_PRINCIPAL_IDS.reviewer, "human"),
    reader: actorFor("reader", WORKSHOP_PRINCIPAL_IDS.reader, "human"),
  });
  for (const actor of [actors.author, actors.reviewer, actors.reader]) {
    const stored = engine.getPrincipal(actor.principalId);
    if (
      !stored ||
      stored.publicKeyPem !== actor.publicKeyPem ||
      stored.privateKeyPem !== actor.privateKeyPem ||
      stored.kind !== actor.kind ||
      stored.keyId !== actor.keyId
    ) {
      engine.registerPrincipal(actor);
    }
  }
  return actors;
}

interface EnsureScopeResult {
  scope: ScopeRecord;
  created: boolean;
}

function ensureScope(
  engine: CortexEngine,
  input: { id: string; name: string; kind: "org" | "team"; requireHumanApproval?: boolean },
  signer: PrincipalKeypair,
): EnsureScopeResult {
  const existing = engine.getScope(input.id);
  if (existing) return { scope: existing, created: false };
  return { scope: engine.createScope(input, signer), created: true };
}

interface EvidenceSpec {
  id: string;
  scopeId: string;
  content: string;
  sourceUri: string;
  sourceClass: string;
  validAt?: number;
  recordedAt: number;
  metadata: Record<string, unknown>;
}

async function ensureEvidence(
  engine: CortexEngine,
  spec: EvidenceSpec,
  signer: PrincipalKeypair,
): Promise<{ record: EvidenceRecord; created: boolean }> {
  const existing = engine.getEvidence(spec.id);
  if (existing) return { record: existing, created: false };
  const record = await engine.recordEvidence(
    {
      evidenceId: spec.id,
      scopeId: spec.scopeId,
      content: spec.content,
      sourceUri: spec.sourceUri,
      sourceClass: spec.sourceClass,
      assertedBy: signer.principalId,
      ...(spec.validAt !== undefined ? { validAt: spec.validAt } : {}),
      recordedAt: spec.recordedAt,
      metadata: spec.metadata,
    },
    signer,
  );
  return { record, created: true };
}

interface BeliefSpec {
  id: string;
  scopeId: string;
  claimKey: string;
  content: string;
  derivedFrom: string[];
  quotes: string[];
  validAt?: number;
  invalidAt?: number;
  metadata: Record<string, unknown>;
}

async function ensureBelief(
  engine: CortexEngine,
  spec: BeliefSpec,
  signer: PrincipalKeypair,
): Promise<{ record: BeliefRecord; created: boolean }> {
  const existing = engine.getBelief(spec.id);
  if (existing) return { record: existing, created: false };
  const record = await engine.assertBelief(
    {
      beliefId: spec.id,
      scopeId: spec.scopeId,
      kind: "fact",
      claimKey: spec.claimKey,
      content: spec.content,
      derivedFrom: spec.derivedFrom,
      quotes: spec.quotes,
      ...(spec.validAt !== undefined ? { validAt: spec.validAt } : {}),
      ...(spec.invalidAt !== undefined ? { invalidAt: spec.invalidAt } : {}),
      metadata: spec.metadata,
    },
    signer,
  );
  return { record, created: true };
}

interface ApprovalOutcome {
  belief: BeliefRecord;
  approvalAuditHash: string;
  approvedAt: number;
  approvedNow: boolean;
}

function ensureApproval(
  engine: CortexEngine,
  belief: BeliefRecord,
  reviewer: PrincipalKeypair,
): ApprovalOutcome {
  const audits = engine.writeGateway
    .auditEntries(belief.scopeId)
    .filter(
      (entry) =>
        entry.entryType === "belief.approve" &&
        entry.targetId === belief.id &&
        entry.signedBy === reviewer.principalId &&
        entry.payloadHash === belief.payloadHash,
    );
  const existing = audits[audits.length - 1];
  if (existing && belief.standing === "accepted") {
    return {
      belief,
      approvalAuditHash: existing.entryHash,
      approvedAt: existing.createdAt,
      approvedNow: false,
    };
  }
  const result = engine.approveBelief(belief.id, belief.payloadHash, reviewer);
  const audit = engine.writeGateway
    .auditEntries(belief.scopeId)
    .find((entry) => entry.entryHash === result.auditHash);
  return {
    belief: result.belief,
    approvalAuditHash: result.auditHash,
    approvedAt: audit?.createdAt ?? engine.now(),
    approvedNow: true,
  };
}

function decisionMetadata(
  statement: WorkshopDecisionStatement,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: statement.schema,
    revision: statement.revision,
    role: statement.role,
    subject: statement.subject,
    setting: statement.setting,
    ref: statement.ref,
    ...(statement.value !== undefined ? { value: statement.value } : {}),
    ...(statement.unit !== undefined ? { unit: statement.unit } : {}),
    ...(statement.target !== undefined ? { target: statement.target } : {}),
    validAt: statement.validAt,
    ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
    ...extra,
  };
}

export interface WorkshopSeededDecision {
  role: WorkshopDecisionRole;
  ref: string;
  revision: string;
  statement: WorkshopDecisionStatement;
  statementJson: string;
  scopeId: string;
  projectId?: WorkshopProjectId;
  evidenceId: string;
  beliefId: string;
  text: string;
  quote: string;
  validAt: number;
  invalidAt?: number;
  recordedAt: number;
  evidenceRecordedAt: number;
  standing: string;
  approver?: string;
  approvedAt?: number;
  approvalAuditHash?: string;
}

export interface WorkshopSeededPolicy {
  revision: string;
  scopeId: string;
  evidenceId: string;
  text: string;
  authorizedReviewers: string[];
  authorizedSources: string[];
  authorizedScopes: string[];
  metadata: Record<string, unknown>;
}

export interface WorkshopSeededRegisterEntry {
  ref: string;
  role: "request" | "grant";
  evidenceId: string;
  beliefId: string;
}

export interface WorkshopSeededRegister {
  projectId: WorkshopProjectId;
  scopeId: string;
  evidenceId: string;
  registerId: string;
  revision: string;
  complete: true;
  coveredValidFrom: number;
  coveredValidUntil: number;
  entries: WorkshopSeededRegisterEntry[];
  content: string;
  metadata: Record<string, unknown>;
  status: string;
}

export interface WorkshopSeededProject {
  id: WorkshopProjectId;
  name: string;
  scopeId: string;
  setting: string;
  request: WorkshopSeededDecision;
  grant?: WorkshopSeededDecision;
  register: WorkshopSeededRegister;
  expected: WorkshopExpectedOutcome;
}

export interface WorkshopSeedResult {
  schema: "cortex/workshop-seed@1";
  scenarioId: typeof WORKSHOP_SCENARIO_ID;
  seeded: boolean;
  actors: WorkshopActors;
  principalIds: { author: string; reviewer: string; reader: string };
  scopes: { policy: string; projectA: string; projectB: string };
  activeScopeId: typeof WORKSHOP_SCOPES.projectA;
  providerCalls: "none";
  handbook: WorkshopSeededDecision;
  authorityPolicy: WorkshopSeededPolicy;
  projects: { projectA: WorkshopSeededProject; projectB: WorkshopSeededProject };
  registerAvailable: { projectA: boolean; projectB: boolean };
  audit: { ok: boolean; entries: number; headHash: string; failures: string[] };
  dataDir?: string;
  dbPath?: string;
}

export interface SeedWorkshopInput {
  engine: CortexEngine;
  actors?: WorkshopActors;
  /** Optional controllable clock used to stamp each timeline phase exactly. */
  clock?: WorkshopClock;
}

function decisionFrom(
  doc: WorkshopDecisionDocSpec,
  statement: WorkshopDecisionStatement,
  scopeId: string,
  evidence: EvidenceRecord,
  belief: BeliefRecord,
  projectId: WorkshopProjectId | undefined,
  approval?: ApprovalOutcome,
): WorkshopSeededDecision {
  const current = approval?.belief ?? belief;
  return {
    role: statement.role,
    ref: statement.ref,
    revision: statement.revision,
    statement,
    statementJson: canonicalize(statement),
    scopeId,
    ...(projectId !== undefined ? { projectId } : {}),
    evidenceId: evidence.id,
    beliefId: current.id,
    text: doc.text,
    quote: doc.quote,
    validAt: statement.validAt,
    ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
    recordedAt: current.recordedAt,
    evidenceRecordedAt: evidence.recordedAt,
    standing: current.standing,
    ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
    ...(approval ? { approvedAt: approval.approvedAt, approvalAuditHash: approval.approvalAuditHash } : {}),
  };
}

function seedRegisterEntries(
  spec: WorkshopRegisterSpec,
  ids: WorkshopEvidenceIds,
  bids: WorkshopBeliefIds,
): WorkshopSeededRegisterEntry[] {
  const evidenceByKey: Record<WorkshopRegisterEntrySpec["key"], string> = {
    requestA: ids.requestA,
    requestB: ids.requestB,
    grantA: ids.grantA,
  };
  const beliefByKey: Record<WorkshopRegisterEntrySpec["key"], string> = {
    requestA: bids.requestA,
    requestB: bids.requestB,
    grantA: bids.grantA,
  };
  return spec.entries.map((entry) => ({
    ref: entry.ref,
    role: entry.role,
    evidenceId: evidenceByKey[entry.key],
    beliefId: beliefByKey[entry.key],
  }));
}

/** Seed (idempotently) the workshop scenario into a governed engine. */
export async function seedWorkshop(input: SeedWorkshopInput): Promise<WorkshopSeedResult> {
  const { engine } = input;
  const actors = resolveWorkshopActors(engine, input.actors);
  const scenario = workshopScenario();
  const ids = workshopEvidenceIds();
  const bids = workshopBeliefIds();
  const t = WORKSHOP_TIMELINE;
  const clock = input.clock;
  const at = async <T>(ms: number, fn: () => Promise<T> | T): Promise<T> => {
    clock?.set(ms);
    return await fn();
  };
  let wrote = false;

  clock?.set(t.handbookRecordedAt);
  const policyScope = ensureScope(
    engine,
    {
      id: WORKSHOP_SCOPES.policy,
      name: "Workshop Handbook Policy",
      kind: "org",
      requireHumanApproval: true,
    },
    actors.author,
  );
  wrote ||= policyScope.created;
  const projectAScope = ensureScope(
    engine,
    {
      id: WORKSHOP_SCOPES.projectA,
      name: "Workshop Project A",
      kind: "team",
      requireHumanApproval: true,
    },
    actors.author,
  );
  wrote ||= projectAScope.created;
  const projectBScope = ensureScope(
    engine,
    {
      id: WORKSHOP_SCOPES.projectB,
      name: "Workshop Project B",
      kind: "team",
      requireHumanApproval: true,
    },
    actors.author,
  );
  wrote ||= projectBScope.created;

  // Policy scope: authority policy + versioned handbook rule.
  const policySpec = scenario.authorityPolicy;
  const policyMetadata: Record<string, unknown> = {
    schema: "cortex/workshop-authority@1",
    revision: policySpec.revision,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    authorizedReviewers: [actors.reviewer.principalId],
    authorizedSources: [WORKSHOP_HANDBOOK_REVISION],
    authorizedScopes: [WORKSHOP_SCOPES.projectA, WORKSHOP_SCOPES.projectB],
    providerCalls: "none",
  };
  const authorityEvidence = await ensureEvidence(
    engine,
    {
      id: ids.authorityPolicy,
      scopeId: WORKSHOP_SCOPES.policy,
      content: policySpec.text,
      sourceUri: policySpec.sourceUri,
      sourceClass: "policy",
      validAt: t.handbookEffectiveAt,
      recordedAt: policySpec.recordedAt,
      metadata: policyMetadata,
    },
    actors.reviewer,
  );
  wrote ||= authorityEvidence.created;

  const handbook = scenario.handbook;
  const handbookMetadata = decisionMetadata(handbook.statement, {
    quote: handbook.quote,
    version: handbook.version,
    source: "handbook",
  });
  const handbookEvidence = await ensureEvidence(
    engine,
    {
      id: ids.handbookV1,
      scopeId: WORKSHOP_SCOPES.policy,
      content: handbook.text,
      sourceUri: handbook.sourceUri,
      sourceClass: "handbook",
      validAt: handbook.statement.validAt,
      recordedAt: handbook.recordedAt,
      metadata: handbookMetadata,
    },
    actors.author,
  );
  wrote ||= handbookEvidence.created;
  const handbookBeliefResult = await ensureBelief(
    engine,
    {
      id: bids.handbookV1,
      scopeId: WORKSHOP_SCOPES.policy,
      claimKey: "workshop.reservation.default",
      content: canonicalize(handbook.statement),
      derivedFrom: [handbookEvidence.record.id],
      quotes: [handbook.quote],
      validAt: handbook.statement.validAt,
      metadata: handbookMetadata,
    },
    actors.author,
  );
  wrote ||= handbookBeliefResult.created;
  const handbookApproval = await at(t.handbookRecordedAt, () =>
    ensureApproval(engine, handbookBeliefResult.record, actors.reviewer),
  );
  wrote ||= handbookApproval.approvedNow;

  // Project A: six-hour request + approved four-hour grant.
  const projectA = scenario.projects.projectA;
  const requestAMetadata = decisionMetadata(projectA.request.statement, {
    quote: projectA.request.quote,
    projectId: projectA.id,
  });
  const requestAEvidence = await at(t.requestRecordedAt, () =>
    ensureEvidence(
      engine,
      {
        id: ids.requestA,
        scopeId: WORKSHOP_SCOPES.projectA,
        content: projectA.request.text,
        sourceUri: projectA.request.sourceUri,
        sourceClass: "request",
        validAt: projectA.request.statement.validAt,
        recordedAt: projectA.request.recordedAt,
        metadata: requestAMetadata,
      },
      actors.author,
    ),
  );
  wrote ||= requestAEvidence.created;
  const requestABeliefResult = await at(t.requestRecordedAt, () =>
    ensureBelief(
      engine,
      {
        id: bids.requestA,
        scopeId: WORKSHOP_SCOPES.projectA,
        claimKey: "workshop.reservation.request.project-a",
        content: canonicalize(projectA.request.statement),
        derivedFrom: [requestAEvidence.record.id],
        quotes: [projectA.request.quote],
        validAt: projectA.request.statement.validAt,
        metadata: requestAMetadata,
      },
      actors.author,
    ),
  );
  wrote ||= requestABeliefResult.created;

  const grantA = projectA.grant;
  if (!grantA) {
    throw new WorkshopError("workshop.invalid_argument", "project A grant is missing");
  }
  const grantAMetadata = decisionMetadata(grantA.statement, {
    quote: grantA.quote,
    projectId: projectA.id,
    requestRef: projectA.request.ref,
    approver: actors.reviewer.principalId,
    approvedAt: t.approvalRecordedAt,
  });
  const grantAEvidenceResult = await at(t.grantRecordedAt, () =>
    ensureEvidence(
      engine,
      {
        id: ids.grantA,
        scopeId: WORKSHOP_SCOPES.projectA,
        content: grantA.text,
        sourceUri: grantA.sourceUri,
        sourceClass: "grant",
        validAt: grantA.statement.validAt,
        recordedAt: grantA.recordedAt,
        metadata: grantAMetadata,
      },
      actors.author,
    ),
  );
  wrote ||= grantAEvidenceResult.created;
  const grantABeliefResult = await at(t.grantRecordedAt, () =>
    ensureBelief(
      engine,
      {
        id: bids.grantA,
        scopeId: WORKSHOP_SCOPES.projectA,
        claimKey: "workshop.reservation.grant.project-a",
        content: canonicalize(grantA.statement),
        derivedFrom: [grantAEvidenceResult.record.id],
        quotes: [grantA.quote],
        validAt: grantA.statement.validAt,
        ...(grantA.statement.invalidAt !== undefined
          ? { invalidAt: grantA.statement.invalidAt }
          : {}),
        metadata: grantAMetadata,
      },
      actors.author,
    ),
  );
  wrote ||= grantABeliefResult.created;
  const grantAApproval = await at(t.approvalRecordedAt, () =>
    ensureApproval(engine, grantABeliefResult.record, actors.reviewer),
  );
  wrote ||= grantAApproval.approvedNow;

  // Project B: six-hour request, no grant.
  const projectB = scenario.projects.projectB;
  const requestBMetadata = decisionMetadata(projectB.request.statement, {
    quote: projectB.request.quote,
    projectId: projectB.id,
  });
  const requestBEvidence = await at(t.requestRecordedAt, () =>
    ensureEvidence(
      engine,
      {
        id: ids.requestB,
        scopeId: WORKSHOP_SCOPES.projectB,
        content: projectB.request.text,
        sourceUri: projectB.request.sourceUri,
        sourceClass: "request",
        validAt: projectB.request.statement.validAt,
        recordedAt: projectB.request.recordedAt,
        metadata: requestBMetadata,
      },
      actors.author,
    ),
  );
  wrote ||= requestBEvidence.created;
  const requestBBeliefResult = await at(t.requestRecordedAt, () =>
    ensureBelief(
      engine,
      {
        id: bids.requestB,
        scopeId: WORKSHOP_SCOPES.projectB,
        claimKey: "workshop.reservation.request.project-b",
        content: canonicalize(projectB.request.statement),
        derivedFrom: [requestBEvidence.record.id],
        quotes: [projectB.request.quote],
        validAt: projectB.request.statement.validAt,
        metadata: requestBMetadata,
      },
      actors.author,
    ),
  );
  wrote ||= requestBBeliefResult.created;

  // Complete revisioned registers in each project scope.
  const seedRegister = async (
    project: WorkshopProjectSpec,
  ): Promise<WorkshopSeededRegister> => {
    const spec = project.register;
    const entries = seedRegisterEntries(spec, ids, bids);
    const registerIdEvidence =
      project.id === WORKSHOP_PROJECT_IDS.projectA ? ids.registerA : ids.registerB;
    const contentObject = {
      schema: "cortex/workshop-register@1",
      registerId: spec.registerId,
      revision: spec.revision,
      projectId: project.id,
      scopeId: project.scopeId,
      subject: WORKSHOP_SUBJECT,
      setting: project.setting,
      complete: spec.complete,
      coveredValidFrom: spec.coveredValidFrom,
      coveredValidUntil: spec.coveredValidUntil,
      entries,
      recordedAt: spec.recordedAt,
    };
    const evidenceResult = await at(t.registerRecordedAt, () =>
      ensureEvidence(
        engine,
        {
          id: registerIdEvidence,
          scopeId: project.scopeId,
          content: canonicalize(contentObject),
          sourceUri: spec.sourceUri,
          sourceClass: "register",
          validAt: spec.coveredValidFrom,
          recordedAt: spec.recordedAt,
          metadata: contentObject,
        },
        actors.author,
      ),
    );
    wrote ||= evidenceResult.created;
    return {
      projectId: project.id,
      scopeId: project.scopeId,
      evidenceId: evidenceResult.record.id,
      registerId: spec.registerId,
      revision: spec.revision,
      complete: spec.complete,
      coveredValidFrom: spec.coveredValidFrom,
      coveredValidUntil: spec.coveredValidUntil,
      entries,
      content: evidenceResult.record.content ?? canonicalize(contentObject),
      metadata: evidenceResult.record.metadata ?? contentObject,
      status: evidenceResult.record.status,
    };
  };
  const registerA = await seedRegister(projectA);
  const registerB = await seedRegister(projectB);

  // Leave the controllable demo clock at the pinned read instant.
  clock?.set(t.demoReadAt);

  const handbookDecision = decisionFrom(
    handbook,
    handbook.statement,
    WORKSHOP_SCOPES.policy,
    handbookEvidence.record,
    handbookBeliefResult.record,
    undefined,
    handbookApproval,
  );
  // The default rule has no approver field on its doc; record the actual approver.
  handbookDecision.approver = actors.reviewer.principalId;
  const requestADecision = decisionFrom(
    projectA.request,
    projectA.request.statement,
    WORKSHOP_SCOPES.projectA,
    requestAEvidence.record,
    requestABeliefResult.record,
    projectA.id,
  );
  const grantADecision = decisionFrom(
    grantA,
    grantA.statement,
    WORKSHOP_SCOPES.projectA,
    grantAEvidenceResult.record,
    grantABeliefResult.record,
    projectA.id,
    grantAApproval,
  );
  const requestBDecision = decisionFrom(
    projectB.request,
    projectB.request.statement,
    WORKSHOP_SCOPES.projectB,
    requestBEvidence.record,
    requestBBeliefResult.record,
    projectB.id,
  );

  const audit = engine.verifyAuditChain();
  return {
    schema: "cortex/workshop-seed@1",
    scenarioId: WORKSHOP_SCENARIO_ID,
    seeded: wrote,
    actors,
    principalIds: {
      author: actors.author.principalId,
      reviewer: actors.reviewer.principalId,
      reader: actors.reader.principalId,
    },
    scopes: { ...WORKSHOP_SCOPES },
    activeScopeId: WORKSHOP_SCOPES.projectA,
    providerCalls: "none",
    handbook: handbookDecision,
    authorityPolicy: {
      revision: policySpec.revision,
      scopeId: WORKSHOP_SCOPES.policy,
      evidenceId: authorityEvidence.record.id,
      text: policySpec.text,
      authorizedReviewers: [actors.reviewer.principalId],
      authorizedSources: [WORKSHOP_HANDBOOK_REVISION],
      authorizedScopes: [WORKSHOP_SCOPES.projectA, WORKSHOP_SCOPES.projectB],
      metadata: authorityEvidence.record.metadata ?? policyMetadata,
    },
    projects: {
      projectA: {
        id: projectA.id,
        name: projectA.name,
        scopeId: projectA.scopeId,
        setting: projectA.setting,
        request: requestADecision,
        grant: grantADecision,
        register: registerA,
        expected: projectA.expected,
      },
      projectB: {
        id: projectB.id,
        name: projectB.name,
        scopeId: projectB.scopeId,
        setting: projectB.setting,
        request: requestBDecision,
        register: registerB,
        expected: projectB.expected,
      },
    },
    registerAvailable: {
      projectA: registerA.status === "active",
      projectB: registerB.status === "active",
    },
    audit: {
      ok: audit.ok,
      entries: audit.auditEntries,
      headHash: audit.headHash,
      failures: audit.failures,
    },
  };
}

// ---------------------------------------------------------------------------
// Register availability + disposable demo handle
// ---------------------------------------------------------------------------

export interface WorkshopRegisterAvailability {
  projectId: WorkshopProjectId;
  scopeId: string;
  evidenceId: string;
  revision: string;
  available: boolean;
  status: string;
  changed: boolean;
}

function registerCoordinates(projectId: WorkshopProjectId): {
  scopeId: string;
  evidenceId: string;
  revision: string;
} {
  const ids = workshopEvidenceIds();
  if (projectId === WORKSHOP_PROJECT_IDS.projectA) {
    return {
      scopeId: WORKSHOP_SCOPES.projectA,
      evidenceId: ids.registerA,
      revision: WORKSHOP_REGISTER_REVISIONS.projectA,
    };
  }
  if (projectId === WORKSHOP_PROJECT_IDS.projectB) {
    return {
      scopeId: WORKSHOP_SCOPES.projectB,
      evidenceId: ids.registerB,
      revision: WORKSHOP_REGISTER_REVISIONS.projectB,
    };
  }
  throw new WorkshopError("workshop.invalid_argument", `unknown workshop project: ${String(projectId)}`);
}

export function isWorkshopRegisterAvailable(
  engine: CortexEngine,
  projectId: WorkshopProjectId,
): boolean {
  const { evidenceId } = registerCoordinates(projectId);
  return engine.getEvidence(evidenceId)?.status === "active";
}

/**
 * Archive or restore a project's complete register through the governed
 * evidence path. Archiving makes the register unavailable to active reads
 * while preserving the signed bytes for restore; no implicit fallback exists.
 */
export async function setWorkshopRegisterAvailable(
  engine: CortexEngine,
  projectId: WorkshopProjectId,
  available: boolean,
  signer: PrincipalKeypair,
): Promise<WorkshopRegisterAvailability> {
  const { scopeId, evidenceId, revision } = registerCoordinates(projectId);
  const before = engine.getEvidence(evidenceId);
  if (!before) {
    throw new WorkshopError(
      "workshop.register_missing",
      `workshop register evidence is missing for ${projectId}`,
    );
  }
  const beforeStatus: string = before.status;
  let changed = false;
  if (available && beforeStatus === "archived") {
    await engine.unarchiveEvidence({ scopeId, evidenceId }, signer);
    changed = true;
  } else if (!available && beforeStatus === "active") {
    engine.archiveEvidence(
      { scopeId, evidenceId, reason: "workshop register unavailable" },
      signer,
    );
    changed = true;
  } else if (beforeStatus === "retracted") {
    if (available) {
      throw new WorkshopError(
        "workshop.register_missing",
        `workshop register evidence is retracted for ${projectId}`,
      );
    }
  }
  const after = engine.getEvidence(evidenceId);
  const status: string = after?.status ?? "missing";
  const metadataRevision = before.metadata?.revision;
  return {
    projectId,
    scopeId,
    evidenceId,
    revision: typeof metadataRevision === "string" ? metadataRevision : revision,
    available: status === "active",
    status,
    changed,
  };
}

export interface WorkshopDemoOptions {
  /** Explicit store directory (created or reused); otherwise a fresh temp dir. */
  dir?: string;
  /** Parent for the default fresh temp directory. */
  parentDir?: string;
  clock?: WorkshopClock;
  actors?: WorkshopActors;
  /** Convenience fixed clock start when `clock` is omitted. */
  now?: number;
}

export interface WorkshopDemo {
  store: WorkshopStore;
  paths: WorkshopStorePaths;
  clock: WorkshopClock;
  engine: CortexEngine;
  seed: WorkshopSeedResult;
  activeScopeId: typeof WORKSHOP_SCOPES.projectA;
  setTime(ms: number): void;
  cleanup(): Promise<WorkshopCleanupResult>;
}

/**
 * Create an isolated, marked store, open a zero-provider engine on it, seed
 * the workshop scenario, and return a handle whose cleanup closes the engine
 * and removes only the owned directory.
 */
export async function createDisposableWorkshop(
  options: WorkshopDemoOptions = {},
): Promise<WorkshopDemo> {
  const clock =
    options.clock ??
    createWorkshopClock(
      options.now !== undefined ? options.now : WORKSHOP_TIMELINE.demoReadAt,
    );
  const store = createWorkshopStore({
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    ...(options.parentDir !== undefined ? { parentDir: options.parentDir } : {}),
    now: () => clock.now(),
  });
  const engine = new CortexEngine({ dbPath: store.dbPath, now: () => clock.now() });
  let seed: WorkshopSeedResult;
  try {
    seed = await seedWorkshop({
      engine,
      clock,
      ...(options.actors !== undefined ? { actors: options.actors } : {}),
    });
  } catch (error) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
    if (store.created) removeWorkshopStore(store);
    throw error;
  }
  const paths: WorkshopStorePaths = {
    dataDir: store.dataDir,
    dbPath: store.dbPath,
    markerPath: store.markerPath,
  };
  const enrichedSeed: WorkshopSeedResult = {
    ...seed,
    dataDir: store.dataDir,
    dbPath: store.dbPath,
  };
  let closed = false;
  return {
    store,
    paths,
    clock,
    engine,
    seed: enrichedSeed,
    activeScopeId: WORKSHOP_SCOPES.projectA,
    setTime(ms: number): void {
      clock.set(ms);
    },
    async cleanup(): Promise<WorkshopCleanupResult> {
      if (!closed) {
        try {
          engine.close();
        } catch {
          /* already closed */
        }
        closed = true;
      }
      return removeWorkshopStore(store);
    },
  };
}
