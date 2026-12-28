/** Two-process disposable world substrate probe over public Core interfaces. */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  P89_CHILD_TIMEOUT_MS,
  isNonEmptyString,
  makeTempDir,
  privateEnv,
  removeTempDir,
  runChild,
} from "./p89-support.ts";

const CHILD_FLAG = "--p89-world-child";
const CHILD_RESULT_PREFIX = "P89_WORLD_RESULT:";

interface WorldChildConfig {
  role: "write" | "recall";
  dbPath: string;
  scopeId: string;
  principalId: string;
  content: string;
  query: string;
}

interface WriteChildResult {
  pid: number;
  principalId: string;
  cwd: string;
  sourceId: string;
}

interface RecallChildResult {
  pid: number;
  principalId: string;
  cwd: string;
  recalledIds: string[];
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`p89-world child missing ${name}`);
  }
  return value;
}

function readChildConfig(): WorldChildConfig {
  const role = requireEnv("P89_WORLD_ROLE");
  if (role !== "write" && role !== "recall") {
    throw new Error(`p89-world child has unknown role ${JSON.stringify(role)}`);
  }
  return {
    role,
    dbPath: requireEnv("P89_WORLD_DB"),
    scopeId: requireEnv("P89_WORLD_SCOPE"),
    principalId: requireEnv("P89_WORLD_PRINCIPAL"),
    content: requireEnv("P89_WORLD_CONTENT"),
    query: requireEnv("P89_WORLD_QUERY"),
  };
}

const makePrincipal = (principalId: string) =>
  generateKeypair(principalId, "agent", `machine:${principalId}`);

async function runWriteChild(config: WorldChildConfig): Promise<WriteChildResult> {
  const engine = new CortexEngine({ dbPath: config.dbPath });
  try {
    const signer = makePrincipal(config.principalId);
    engine.registerPrincipal(signer);
    engine.createScope(
      { id: config.scopeId, name: "p89-world disposable scope", kind: "team" },
      signer,
    );
    const evidence = await engine.recordEvidence(
      {
        scopeId: config.scopeId,
        content: config.content,
        sourceClass: "note",
        sourceUri: `p89-world://${config.scopeId}/dispatch-route`,
      },
      signer,
    );
    return {
      pid: process.pid,
      principalId: signer.principalId,
      cwd: process.cwd(),
      sourceId: evidence.id,
    };
  } finally {
    engine.close();
  }
}

async function runRecallChild(config: WorldChildConfig): Promise<RecallChildResult> {
  const engine = new CortexEngine({ dbPath: config.dbPath });
  try {
    const signer = makePrincipal(config.principalId);
    engine.registerPrincipal(signer);
    const response = await engine.recall({
      scopeId: config.scopeId,
      query: config.query,
      k: 5,
      maxTokens: 1024,
      fullContent: true,
    });
    return {
      pid: process.pid,
      principalId: signer.principalId,
      cwd: process.cwd(),
      recalledIds: [...new Set(response.items.map((item) => item.id))],
    };
  } finally {
    engine.close();
  }
}

async function runChildMain(): Promise<void> {
  const config = readChildConfig();
  const result =
    config.role === "write" ? await runWriteChild(config) : await runRecallChild(config);
  console.log(`${CHILD_RESULT_PREFIX}${JSON.stringify(result)}`);
}

function parseChildResult<T>(stdout: string, role: WorldChildConfig["role"]): T {
  const line = stdout.split(/\r?\n/u).find((entry) => entry.startsWith(CHILD_RESULT_PREFIX));
  if (line === undefined) throw new Error(`p89-world ${role} child returned no result line`);
  return JSON.parse(line.slice(CHILD_RESULT_PREFIX.length)) as T;
}

async function runSubprocess<T>(
  config: WorldChildConfig,
  cwd: string,
): Promise<T> {
  const stdout = await runChild(
    [process.execPath, "--no-env-file", import.meta.path, CHILD_FLAG],
    {
      cwd,
      env: privateEnv(cwd, {
        P89_WORLD_ROLE: config.role,
        P89_WORLD_DB: config.dbPath,
        P89_WORLD_SCOPE: config.scopeId,
        P89_WORLD_PRINCIPAL: config.principalId,
        P89_WORLD_CONTENT: config.content,
        P89_WORLD_QUERY: config.query,
      }),
      label: `p89-world ${config.role} child`,
      timeoutMs: P89_CHILD_TIMEOUT_MS,
    },
  );
  return parseChildResult<T>(stdout, config.role);
}

function requireStringField(value: unknown, label: string): string {
  if (!isNonEmptyString(value)) throw new Error(`p89-world child returned invalid ${label}`);
  return value;
}

function requirePidField(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`p89-world child returned invalid ${label}`);
  }
  return value;
}

export interface WorldObservation {
  firstPid: number;
  secondPid: number;
  firstPrincipal: string;
  secondPrincipal: string;
  firstCwd: string;
  secondCwd: string;
  sourceId: string;
  recalledIds: string[];
}

export async function probeWorld(): Promise<WorldObservation> {
  const runRoot = makeTempDir("cortex-p89-world-");
  try {
    const dbPath = join(runRoot, "world.db");
    const firstCwd = join(runRoot, "first");
    const secondCwd = join(runRoot, "second");
    mkdirSync(firstCwd, { recursive: true });
    mkdirSync(secondCwd, { recursive: true });
    const nonce = randomUUID().replace(/-/gu, "");
    const scopeId = `scope:p89-world-${nonce}`;
    const content = `World probe ${nonce}: the dispatch route for ordinary parcels is Blue.`;
    const query = `World probe ${nonce} dispatch route ordinary parcels Blue`;

    const rawWrite = await runSubprocess<Record<string, unknown>>(
      {
        role: "write",
        dbPath,
        scopeId,
        principalId: `agent:p89-world-first:${nonce}`,
        content,
        query,
      },
      firstCwd,
    );
    const first: WriteChildResult = {
      pid: requirePidField(rawWrite.pid, "first pid"),
      principalId: requireStringField(rawWrite.principalId, "first principal"),
      cwd: requireStringField(rawWrite.cwd, "first cwd"),
      sourceId: requireStringField(rawWrite.sourceId, "source id"),
    };

    const rawRecall = await runSubprocess<Record<string, unknown>>(
      {
        role: "recall",
        dbPath,
        scopeId,
        principalId: `agent:p89-world-second:${nonce}`,
        content,
        query,
      },
      secondCwd,
    );
    if (
      !Array.isArray(rawRecall.recalledIds) ||
      !rawRecall.recalledIds.every((id): id is string => typeof id === "string")
    ) {
      throw new Error("p89-world recall child returned invalid recalledIds");
    }
    const second: RecallChildResult = {
      pid: requirePidField(rawRecall.pid, "second pid"),
      principalId: requireStringField(rawRecall.principalId, "second principal"),
      cwd: requireStringField(rawRecall.cwd, "second cwd"),
      recalledIds: rawRecall.recalledIds,
    };

    return {
      firstPid: first.pid,
      secondPid: second.pid,
      firstPrincipal: first.principalId,
      secondPrincipal: second.principalId,
      firstCwd: first.cwd,
      secondCwd: second.cwd,
      sourceId: first.sourceId,
      recalledIds: second.recalledIds,
    };
  } finally {
    removeTempDir(runRoot);
  }
}

export function worldSeparated(x: WorldObservation): boolean {
  if (typeof x !== "object" || x === null) return false;
  const validPid = (pid: unknown): pid is number =>
    typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
  const validCwd = (value: unknown): value is string =>
    isNonEmptyString(value) && isAbsolute(value);
  if (!validPid(x.firstPid) || !validPid(x.secondPid) || x.firstPid === x.secondPid) {
    return false;
  }
  if (
    !isNonEmptyString(x.firstPrincipal) ||
    !isNonEmptyString(x.secondPrincipal) ||
    x.firstPrincipal === x.secondPrincipal
  ) {
    return false;
  }
  if (!validCwd(x.firstCwd) || !validCwd(x.secondCwd) || resolve(x.firstCwd) === resolve(x.secondCwd)) {
    return false;
  }
  if (!isNonEmptyString(x.sourceId)) return false;
  if (!Array.isArray(x.recalledIds) || !x.recalledIds.every((id) => typeof id === "string")) {
    return false;
  }
  return x.recalledIds.includes(x.sourceId);
}

if (import.meta.main && process.argv.includes(CHILD_FLAG)) {
  await runChildMain();
}
