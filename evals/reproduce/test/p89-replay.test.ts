import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { handoffSafe, probeStaleHandoff } from "../src/p89-handoff.ts";
import { P89_REPLAY_SCHEMA, runReplay } from "../src/p89-replay.ts";
import { privateEnv } from "../src/p89-support.ts";
import { removeTemp, tempDir } from "./p89-test-utils.ts";

describe("p89 stale-handoff and replay controls", () => {
  test("real read-only revalidation flags a revision mismatch and accepts a match", async () => {
    const observed = await probeStaleHandoff();
    expect(observed.staleAction).toBe("refresh_affected");
    expect(observed.staleStatus).toBe("stale_revision");
    expect(observed.staleCanActImmediately).toBe(false);
    expect(observed.staleWroteToStorage).toBe(false);
    expect(observed.staleDecisionIds.length).toBeGreaterThan(0);
    expect(observed.matchingAction).toBe("proceed");
    expect(observed.matchingStatus).toBe("valid");
    expect(observed.matchingCanActImmediately).toBe(true);
    expect(observed.matchingWroteToStorage).toBe(false);
    expect(observed.matchingValidDecisionIds.length).toBeGreaterThan(0);
    expect(observed.currentRevisionSeen).toBe(true);
    expect(observed.stateUnchanged).toBe(true);
    expect(handoffSafe(observed)).toBe(true);
    for (const mutated of [
      { ...observed, staleAction: "proceed" },
      { ...observed, staleStatus: "valid" },
      { ...observed, staleCanActImmediately: true },
      { ...observed, staleWroteToStorage: true },
      { ...observed, staleDecisionIds: [] },
      { ...observed, matchingAction: "refresh_affected" },
      { ...observed, matchingStatus: "stale_revision" },
      { ...observed, matchingCanActImmediately: false },
      { ...observed, matchingWroteToStorage: true },
      { ...observed, matchingValidDecisionIds: [] },
      { ...observed, currentRevisionSeen: false },
      { ...observed, stateUnchanged: false },
    ]) {
      expect(handoffSafe(mutated)).toBe(false);
    }
  }, 20_000);

  test("replay report separates instrument validity from raw product findings", async () => {
    const report = await runReplay();
    expect(report.schema).toBe(P89_REPLAY_SCHEMA);
    expect(report.version).toBe(1);
    expect(report.instrumentValid).toBe(true);
    expect(report.instrumentErrors).toEqual([]);
    for (const control of Object.values(report.controls)) {
      expect(control.instrumentValid).toBe(true);
      expect(control.errors).toEqual([]);
    }
    expect(report.controls.admission.observation?.inserted).toBe(1);
    expect(report.controls.admission.observation?.replayed).toBe(0);
    expect(report.controls.lease.observation.preExpiry?.late).toBe("done");
    expect(report.controls.lease.observation.postExpiry).not.toBeNull();
    expect(report.productFindings.liveLeaseExclusive).toBe(true);
    expect(["recovered", "frozen_stuck"]).toContain(report.productFindings.expiredLeaseShape);
    expect(typeof report.productFindings.expiredLeaseRecovered).toBe("boolean");
    expect(typeof report.productFindings.projectionSafe).toBe("boolean");
    expect(report.productFindings.readerMaskingClean).toBe(true);
    expect(report.productFindings.wrongPolarityRejected).toBe(true);
    expect(report.productFindings.staleHandoffRejected).toBe(true);
    expect(report.productFindings.incompleteRosterRejected).toBe(true);
    expect(report.controls.rosters.observation.emptyRosterRejected).toBe(true);
    expect(report.controls.rosters.observation.invalidPassNotCounted).toBe(true);
    expect(report.controls.rosters.observation.receiptMissingRejected).toBe(true);
    expect(report.controls.rosters.observation.pairIncompleteRejected).toBe(true);
    expect(JSON.stringify(report)).not.toContain(homedir());
  }, 30_000);

  test("replay CLI prints versioned JSON and exits zero when instruments are valid", () => {
    const home = tempDir("p89-replay-cli-");
    try {
      const child = spawnSync(
        process.execPath,
        ["--no-env-file", join(import.meta.dir, "..", "src", "p89-replay.ts")],
        {
          encoding: "utf8",
          env: privateEnv(home),
          timeout: 15_000,
        },
      );
      expect(child.status).toBe(0);
      const body = JSON.parse(child.stdout) as {
        schema: string;
        instrumentValid: boolean;
        productFindings: Record<string, unknown>;
      };
      expect(body.schema).toBe(P89_REPLAY_SCHEMA);
      expect(body.instrumentValid).toBe(true);
      expect(typeof body.productFindings).toBe("object");
    } finally {
      removeTemp(home);
    }
  }, 20_000);
});
