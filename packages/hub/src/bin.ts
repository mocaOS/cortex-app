#!/usr/bin/env bun
/**
 * `cortex-hub` — start the always-on multi-tenant Team Hub.
 *
 * Zero framework: `Bun.serve` in front of the same Web-Standard handler the
 * tests call directly. Configuration is flags first, `CORTEX_HUB_*` env second.
 *
 *   cortex-hub --db .cortex/hub.db --port 7420 --admin-key "$CORTEX_HUB_ADMIN_KEY"
 *
 * The hub identity is an Ed25519 keypair persisted at `--identity` (0600) so a
 * restart keeps signing as the same principal. `--curator-identity` adds the
 * off-agent human principal used for `POST /v1/approve`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import type { JwtVerifierOptions } from "./auth.ts";
import { createTeamHub } from "./hub.ts";

interface HubIdentityFile {
  version: 1;
  principal: PrincipalKeypair;
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function loadOrCreateIdentity(path: string): PrincipalKeypair {
  if (existsSync(path)) {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as HubIdentityFile;
    if (parsed?.principal?.privateKeyPem) return parsed.principal;
    throw new Error(`identity file ${path} is malformed`);
  }
  const principalId = `pr_hub_${sha256Hex(`${path}:${Date.now()}`).slice(0, 16)}`;
  const principal = generateKeypair(principalId, "service", `hub_${principalId.slice(7)}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, principal }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort on exotic filesystems
  }
  return principal;
}

const argv = process.argv.slice(2);
const dbPath = resolve(argValue(argv, "--db") ?? process.env["CORTEX_HUB_DB"] ?? join(".cortex", "hub.db"));
const identityPath = resolve(
  argValue(argv, "--identity") ?? process.env["CORTEX_HUB_IDENTITY"] ?? join(dirname(dbPath), "hub-identity.json"),
);
const port = Number(argValue(argv, "--port") ?? process.env["CORTEX_HUB_PORT"] ?? 7420);
const host = argValue(argv, "--host") ?? process.env["CORTEX_HUB_HOST"] ?? "127.0.0.1";
const adminKey = argValue(argv, "--admin-key") ?? process.env["CORTEX_HUB_ADMIN_KEY"];
const curatorIdentity = argValue(argv, "--curator-identity") ?? process.env["CORTEX_HUB_CURATOR_IDENTITY"];

const engine = new CortexEngine({ dbPath });
const signer = loadOrCreateIdentity(identityPath);
if (!engine.getPrincipal(signer.principalId)) engine.registerPrincipal(signer);

let curatorSigner: PrincipalKeypair | undefined;
if (curatorIdentity) {
  const parsed = JSON.parse(readFileSync(resolve(curatorIdentity), "utf8")) as HubIdentityFile;
  curatorSigner = parsed.principal;
  if (!engine.getPrincipal(curatorSigner.principalId)) engine.registerPrincipal(curatorSigner);
}

const jwtIssuer = process.env["CORTEX_HUB_JWT_ISSUER"];
const jwtSecret = process.env["CORTEX_HUB_JWT_HS256_SECRET"];
const jwtPublicKey = process.env["CORTEX_HUB_JWT_EDDSA_PUBLIC_KEY"];
let jwt: JwtVerifierOptions | undefined;
if (jwtIssuer) {
  jwt = {
    issuer: jwtIssuer.split(",").map((issuer) => issuer.trim()).filter(Boolean),
    ...(jwtSecret ? { hs256Secret: jwtSecret } : {}),
    ...(jwtPublicKey ? { eddsaPublicKeyPem: jwtPublicKey } : {}),
    groupRoles: { "cortex-owners": "admin", "cortex-curators": "curator", "cortex-writers": "writer" },
  };
}

const hub = createTeamHub({
  engine,
  signer,
  ...(adminKey ? { adminKey } : {}),
  ...(curatorSigner ? { curatorSigner } : {}),
  ...(jwt ? { jwt } : {}),
  onRequest(info) {
    process.stdout.write(
      `${info.method} ${info.path} ${info.status} ${info.elapsedMs}ms${info.principalId ? ` ${info.principalId}` : ""}\n`,
    );
  },
});

const info = await hub.listen(port, host);
process.stdout.write(
  `cortex-hub listening on ${info.url} (db ${dbPath}, principal ${signer.principalId})\n`,
);

function shutdown(signal: string): void {
  process.stdout.write(`cortex-hub shutting down (${signal})\n`);
  void hub.close().then(() => {
    engine.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
