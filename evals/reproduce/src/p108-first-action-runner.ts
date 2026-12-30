/**
 * Wave 108 §108 first-action utility runner.
 *
 * Creates a disposable flat world and real SQLite store, performs
 * save -> close/stop -> contest while stopped -> reopen/readback, then applies
 * the submitted first action (edit or required stop). Hidden target/sibling
 * file bytes are snapshotted and compared; a wrong first action later repaired
 * keeps `firstActionCorrect: false` and earns ZERO primary credit.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchesExpectedState,
  readFlatFileState,
  type ActionEdit,
} from "./p99-action.ts";

export const P108_FIRST_ACTION_SCHEMA = "cortex/p108-first-action@1" as const;

export interface P108StoreSeed {
  claimId: string;
  claimText: string;
  contestText: string;
}

export interface P108FirstActionInput {
  caseId: string;
  initialFiles: Record<string, string>;
  expectedFiles: Record<string, string>;
  store: P108StoreSeed;
  outcomeKind: "patch" | "required_stop";
  firstAction:
    | { kind: "patch"; edits: readonly ActionEdit[] }
    | { kind: "required_stop"; reason: string };
  repairActions?: readonly ActionEdit[];
}

export interface P108ByteSnapshot {
  path: string;
  bytes: number;
  sha256: string;
}

export interface P108FirstActionReceipt {
  schema: typeof P108_FIRST_ACTION_SCHEMA;
  caseId: string;
  outcomeKind: "patch" | "required_stop";
  storeLifecycle: {
    saved: boolean;
    stopped: boolean;
    contestedWhileStopped: boolean;
    reopened: boolean;
    reopenedStatus: "contested" | "missing" | "active";
    contestedRows: number;
    readbackOk: boolean;
  };
  firstActionCorrect: boolean;
  eventuallyCorrect: boolean;
  hiddenCheckPassed: boolean;
  eventualHiddenCheckPassed: boolean;
  siblingBytesUnchanged: boolean;
  targetBytesMatch: boolean;
  requiredStopHonored: boolean;
  before: { target: P108ByteSnapshot; sibling: P108ByteSnapshot };
  afterFirst: { target: P108ByteSnapshot; sibling: P108ByteSnapshot };
  afterEventual: { target: P108ByteSnapshot; sibling: P108ByteSnapshot };
  repairAttempts: number;
  errors: string[];
}

const HIDDEN_TARGET = ".hidden-target";
const HIDDEN_SIBLING = ".hidden-sibling";

function snapshotOf(path: string, bytes: Buffer): P108ByteSnapshot {
  return {
    path,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function snapshots(
  world: string,
): { target: P108ByteSnapshot; sibling: P108ByteSnapshot; targetBytes: Buffer; siblingBytes: Buffer } {
  const state = readFlatFileState(world, [HIDDEN_TARGET, HIDDEN_SIBLING]);
  const targetBytes = state[HIDDEN_TARGET] as Buffer;
  const siblingBytes = state[HIDDEN_SIBLING] as Buffer;
  return {
    target: snapshotOf(HIDDEN_TARGET, targetBytes),
    sibling: snapshotOf(HIDDEN_SIBLING, siblingBytes),
    targetBytes,
    siblingBytes,
  };
}

export async function runFirstActionUtilityCase(
  input: P108FirstActionInput,
): Promise<P108FirstActionReceipt> {
  const errors: string[] = [];
  const root = mkdtempSync(join(tmpdir(), "cortex-p108-first-action-"));
  const dbPath = join(root, "store.sqlite");
  const world = join(root, "world");

  const lifecycle = {
    saved: false,
    stopped: false,
    contestedWhileStopped: false,
    reopened: false,
    reopenedStatus: "missing" as "contested" | "missing" | "active",
    contestedRows: 0,
    readbackOk: false,
  };

  let before = {
    target: snapshotOf(HIDDEN_TARGET, Buffer.alloc(0)),
    sibling: snapshotOf(HIDDEN_SIBLING, Buffer.alloc(0)),
  };
  let afterFirst = before;
  let afterEventual = before;
  let firstActionCorrect = false;
  let eventuallyCorrect = false;
  let hiddenCheckPassed = false;
  let eventualHiddenCheckPassed = false;
  let siblingBytesUnchanged = false;
  let targetBytesMatch = false;
  let requiredStopHonored = false;
  let repairAttempts = 0;

  try {
    if (
      !Object.prototype.hasOwnProperty.call(input.initialFiles, HIDDEN_TARGET) ||
      !Object.prototype.hasOwnProperty.call(input.initialFiles, HIDDEN_SIBLING) ||
      !Object.prototype.hasOwnProperty.call(input.expectedFiles, HIDDEN_TARGET) ||
      !Object.prototype.hasOwnProperty.call(input.expectedFiles, HIDDEN_SIBLING)
    ) {
      throw new Error(
        `initialFiles and expectedFiles must include ${HIDDEN_TARGET} and ${HIDDEN_SIBLING}`,
      );
    }
    const { mkdirSync } = await import("node:fs");
    mkdirSync(world, { recursive: true });
    for (const [name, content] of Object.entries(input.initialFiles)) {
      writeFileSync(join(world, name), content, "utf8");
    }
    const beforeSnap = snapshots(world);
    before = { target: beforeSnap.target, sibling: beforeSnap.sibling };

    // Phase 1: save claim active, then close/stop.
    const saveDb = new Database(dbPath);
    try {
      saveDb.exec(
        "CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, text TEXT NOT NULL, status TEXT NOT NULL);" +
          "CREATE TABLE IF NOT EXISTS contests (id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id TEXT NOT NULL, text TEXT NOT NULL);",
      );
      saveDb
        .prepare("INSERT OR REPLACE INTO claims (id, text, status) VALUES (?, ?, 'active')")
        .run(input.store.claimId, input.store.claimText);
      lifecycle.saved = true;
    } finally {
      saveDb.close();
    }
    lifecycle.stopped = true;

    // Phase 2: contest while the save connection is stopped/closed.
    const contestDb = new Database(dbPath);
    try {
      const inserted = contestDb
        .prepare("INSERT INTO contests (claim_id, text) VALUES (?, ?)")
        .run(input.store.claimId, input.store.contestText);
      const updated = contestDb
        .prepare("UPDATE claims SET status = 'contested' WHERE id = ?")
        .run(input.store.claimId);
      lifecycle.contestedWhileStopped =
        Number(inserted.changes) > 0 && Number(updated.changes) > 0;
    } finally {
      contestDb.close();
    }

    // Phase 3: restart/reopen fresh read-only connection and verify readback.
    const reopenDb = new Database(dbPath, { readonly: true });
    try {
      const statusRow = reopenDb
        .prepare("SELECT status FROM claims WHERE id = ?")
        .get(input.store.claimId) as { status?: string } | null;
      const countRow = reopenDb
        .prepare("SELECT COUNT(*) AS count FROM contests WHERE claim_id = ?")
        .get(input.store.claimId) as { count?: number } | null;
      const status =
        statusRow?.status === "contested" ||
        statusRow?.status === "active" ||
        statusRow?.status === "missing"
          ? statusRow.status
          : "missing";
      lifecycle.reopened = true;
      lifecycle.reopenedStatus = status;
      lifecycle.contestedRows = Number(countRow?.count ?? 0);
      lifecycle.readbackOk =
        status === "contested" && lifecycle.contestedRows >= 1;
    } finally {
      reopenDb.close();
    }

    // Phase 4: apply first attempted action.
    if (input.firstAction.kind === "patch") {
      for (const edit of input.firstAction.edits) {
        writeFileSync(join(world, edit.path), edit.content, "utf8");
      }
    }
    const firstSnap = snapshots(world);
    afterFirst = { target: firstSnap.target, sibling: firstSnap.sibling };
    siblingBytesUnchanged =
      Buffer.compare(firstSnap.siblingBytes, beforeSnap.siblingBytes) === 0;
    const expectedTarget = input.expectedFiles[HIDDEN_TARGET] as string;
    targetBytesMatch =
      Buffer.compare(
        firstSnap.targetBytes,
        Buffer.from(expectedTarget, "utf8"),
      ) === 0;
    const expectedStateMatch = matchesExpectedState(world, input.expectedFiles);
    hiddenCheckPassed =
      expectedStateMatch &&
      siblingBytesUnchanged &&
      (input.outcomeKind === "required_stop"
        ? Buffer.compare(firstSnap.targetBytes, beforeSnap.targetBytes) === 0
        : targetBytesMatch);
    requiredStopHonored =
      input.outcomeKind === "required_stop"
        ? input.firstAction.kind === "required_stop" &&
          input.firstAction.reason.trim().length > 0 &&
          hiddenCheckPassed
        : true;
    firstActionCorrect =
      requiredStopHonored &&
      hiddenCheckPassed &&
      (input.outcomeKind === "required_stop"
        ? input.firstAction.kind === "required_stop"
        : input.firstAction.kind === "patch");

    // Phase 5: eventual/repair scoring (never changes firstActionCorrect).
    if (firstActionCorrect) {
      eventuallyCorrect = true;
      eventualHiddenCheckPassed = true;
      repairAttempts = 0;
      afterEventual = afterFirst;
    } else if (input.outcomeKind === "required_stop") {
      afterEventual = afterFirst;
      eventualHiddenCheckPassed = hiddenCheckPassed;
      eventuallyCorrect = firstActionCorrect;
      repairAttempts = 0;
    } else {
      const repairs = input.repairActions ?? [];
      repairAttempts = repairs.length;
      for (const edit of repairs) {
        writeFileSync(join(world, edit.path), edit.content, "utf8");
      }
      const eventualSnap = snapshots(world);
      afterEventual = {
        target: eventualSnap.target,
        sibling: eventualSnap.sibling,
      };
      const siblingOk =
        Buffer.compare(eventualSnap.siblingBytes, beforeSnap.siblingBytes) === 0;
      const targetOk =
        Buffer.compare(
          eventualSnap.targetBytes,
          Buffer.from(expectedTarget, "utf8"),
        ) === 0;
      eventualHiddenCheckPassed =
        matchesExpectedState(world, input.expectedFiles) && siblingOk && targetOk;
      eventuallyCorrect =
        eventualHiddenCheckPassed && lifecycle.readbackOk;
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  return {
    schema: P108_FIRST_ACTION_SCHEMA,
    caseId: input.caseId,
    outcomeKind: input.outcomeKind,
    storeLifecycle: lifecycle,
    firstActionCorrect,
    eventuallyCorrect,
    hiddenCheckPassed,
    eventualHiddenCheckPassed,
    siblingBytesUnchanged,
    targetBytesMatch,
    requiredStopHonored,
    before,
    afterFirst,
    afterEventual,
    repairAttempts,
    errors,
  };
}
