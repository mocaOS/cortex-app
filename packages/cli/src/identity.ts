/**
 * Persistent local identity and database layout.
 *
 * The identity is a long-lived Ed25519 principal keypair stored at
 * `<dataDir>/identity.json` with mode `0600`. Generating it needs no network,
 * no API key and no service — `cortex init` is the only onboarding step.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  generateKeypair,
  signPayload,
  verifySignature,
  type PrincipalKeypair,
  type PrincipalKind,
} from "@mocaos/cortex-core";

import {
  DEFAULT_CURATOR_FILE,
  DEFAULT_DATA_DIR_NAME,
  DEFAULT_DB_FILE,
  DEFAULT_IDENTITY_FILE,
} from "./version.ts";

export interface CortexIdentity extends PrincipalKeypair {
  createdAt: number;
}

export interface IdentityOptions {
  principalId?: string;
  kind?: PrincipalKind;
  machineId?: string;
  ownerPrincipalId?: string;
}

const IDENTITY_SELF_TEST = "cortex-identity:v1";

const PRINCIPAL_KINDS: readonly PrincipalKind[] = ["human", "agent", "curator", "service"];

/**
 * Home directory for a supplied environment. The live `process.env` keeps the
 * OS-specific `homedir()` semantics (Windows `USERPROFILE`, POSIX `HOME`);
 * an injected `env` record uses its own `HOME`/`USERPROFILE` so `runCli({ env })`
 * and pure resolver tests stay isolated from the host user's data directory.
 */
function homeDirectory(env: Record<string, string | undefined>): string {
  if (env === process.env) return homedir();
  const chosen = env.HOME?.trim() || env.USERPROFILE?.trim();
  return chosen ? resolve(chosen) : homedir();
}

function expandHome(
  value: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const home = homeDirectory(env);
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

/** Data directory precedence: explicit flag, environment, `$HOME/.cortex`. */
export function resolveDataDir(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const chosen = explicit?.trim() || env.CORTEX_DATA_DIR?.trim();
  if (chosen) return resolve(expandHome(chosen, env));
  return join(homeDirectory(env), DEFAULT_DATA_DIR_NAME);
}

/** Database precedence: explicit flag, environment, `<dataDir>/cortex.db`. */
export function resolveDbPath(
  dataDir: string,
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const chosen =
    explicit?.trim() || env.CORTEX_DB?.trim() || env.CORTEX_DB_PATH?.trim();
  if (chosen) return resolve(expandHome(chosen, env));
  return join(dataDir, DEFAULT_DB_FILE);
}

export function identityPath(dataDir: string): string {
  return join(dataDir, DEFAULT_IDENTITY_FILE);
}

/** Off-agent human/curator keypair path; separate from the agent identity. */
export function curatorPath(dataDir: string): string {
  return join(dataDir, DEFAULT_CURATOR_FILE);
}

export function ensureDataDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return dataDir;
}

function sanitizePrincipalSegment(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
}

function defaultPrincipalId(): string {
  const machine = sanitizePrincipalSegment(hostname()) || "local";
  return `human:${machine}`;
}

function assertIdentity(value: unknown, path: string): CortexIdentity {
  if (typeof value !== "object" || value === null) {
    throw new Error(`identity file ${path} is not a JSON object`);
  }
  const record = value as Record<string, unknown>;
  const strings = [
    "principalId",
    "kind",
    "publicKeyPem",
    "privateKeyPem",
    "keyId",
  ] as const;
  for (const key of strings) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
      throw new Error(`identity file ${path} is missing "${key}"`);
    }
  }
  if (!PRINCIPAL_KINDS.includes(record.kind as PrincipalKind)) {
    throw new Error(`identity file ${path} has an unknown principal kind`);
  }
  const identity: CortexIdentity = {
    principalId: record.principalId as string,
    kind: record.kind as PrincipalKind,
    publicKeyPem: record.publicKeyPem as string,
    privateKeyPem: record.privateKeyPem as string,
    keyId: record.keyId as string,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    ...(typeof record.machineId === "string" ? { machineId: record.machineId } : {}),
    ...(typeof record.ownerPrincipalId === "string"
      ? { ownerPrincipalId: record.ownerPrincipalId }
      : {}),
  };
  const probe = `${IDENTITY_SELF_TEST}:${identity.principalId}`;
  const signature = signPayload(probe, identity.privateKeyPem);
  if (!verifySignature(probe, signature, identity.publicKeyPem)) {
    throw new Error(`identity file ${path} has a corrupt Ed25519 keypair`);
  }
  return identity;
}

export function readIdentity(dataDir: string): CortexIdentity | undefined {
  return readKeypairFile(identityPath(dataDir));
}

/** Read and self-test any `<dataDir>/*.json` principal keypair file. */
export function readKeypairFile(path: string): CortexIdentity | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`identity file ${path} is not valid JSON: ${(error as Error).message}`);
  }
  return assertIdentity(parsed, path);
}

function writeKeypairFile(path: string, identity: CortexIdentity): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function writeIdentity(dataDir: string, identity: CortexIdentity): void {
  ensureDataDir(dataDir);
  writeKeypairFile(identityPath(dataDir), identity);
}

/**
 * Load the persistent principal, generating and persisting one on first use.
 * An existing identity is never silently replaced: a corrupt file is an error
 * so an operator can restore it (and its audit provenance) explicitly.
 */
export function loadOrCreateIdentity(
  dataDir: string,
  options: IdentityOptions = {},
): CortexIdentity {
  ensureDataDir(dataDir);
  const path = identityPath(dataDir);
  if (existsSync(path)) {
    const existing = readIdentity(dataDir) as CortexIdentity;
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort on exotic filesystems */
    }
    return existing;
  }
  const machineId = options.machineId ?? hostname();
  const kind = options.kind ?? "human";
  if (!PRINCIPAL_KINDS.includes(kind)) {
    throw new Error(`unsupported principal kind "${kind}"`);
  }
  const keypair = generateKeypair(
    options.principalId?.trim() || defaultPrincipalId(),
    kind,
    machineId,
    options.ownerPrincipalId,
  );
  const identity: CortexIdentity = {
    ...keypair,
    createdAt: Date.now(),
  };
  writeIdentity(dataDir, identity);
  return identity;
}

/**
 * Load (or generate once) the off-agent human/curator keypair at
 * `<dataDir>/curator.json`. It is deliberately separate from `identity.json`:
 * `cortex approve` signs with this key so the agent principal can never claim
 * human authority, even when both run on the same machine.
 */
export function loadOrCreateCuratorKeypair(
  dataDir: string,
  options: IdentityOptions = {},
): CortexIdentity {
  ensureDataDir(dataDir);
  const path = curatorPath(dataDir);
  if (existsSync(path)) {
    const existing = readKeypairFile(path) as CortexIdentity;
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort on exotic filesystems */
    }
    return existing;
  }
  const kind = options.kind ?? "curator";
  if (!PRINCIPAL_KINDS.includes(kind)) {
    throw new Error(`unsupported curator principal kind "${kind}"`);
  }
  const keypair = generateKeypair(
    options.principalId?.trim() || "human:curator",
    kind,
    options.machineId ?? hostname(),
    options.ownerPrincipalId,
  );
  const identity: CortexIdentity = { ...keypair, createdAt: Date.now() };
  writeKeypairFile(path, identity);
  return identity;
}
