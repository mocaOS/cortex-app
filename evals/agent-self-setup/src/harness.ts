/**
 * Hermetic harness: one real Cortex daemon plus three loopback upstreams.
 *
 *   CortexEngine (SQLite under /tmp/opencode/cortex-self-setup-<uuid>)
 *     → createCortexHttpServer (admin key, default scope, /mcp on 127.0.0.1:0)
 *   mock GitLab (Smart-HTTP git + /api/v4, nested subgroup)
 *   mock WebDAV (PROPFIND/GET, Basic auth)
 *   mock Paperless-ngx (/api/documents/ + lookups, Token auth)
 *
 * Everything listens on `127.0.0.1` with port 0. No env var, no internet.
 */

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "@mocaos/cortex";

import {
  GITLAB_ARCHITECTURE_MD,
  GITLAB_REPO_PATH,
  GITLAB_RUNBOOK_MD,
  PAPERLESS_RETRACTED_DOC,
  PAPERLESS_STABLE_DOC,
  WEBDAV_RETRACTED_MD,
  WEBDAV_STABLE_MD,
  syntheticSecrets,
} from "./fixtures.ts";
import { startGitLabMock, type GitLabMock } from "./mocks/gitlab.ts";
import { startPaperlessMock, type PaperlessMock } from "./mocks/paperless.ts";
import { startWebDavMock, type WebDavMock } from "./mocks/webdav.ts";

export const TEMP_ROOT = "/tmp/opencode";
export const ADMIN_API_KEY = "cortex_self_setup_eval_admin_key";

export interface SelfSetupSecrets {
  gitlabPat: string;
  webdavUsername: string;
  webdavPassword: string;
  paperlessToken: string;
}

export interface SelfSetupHarness {
  root: string;
  scopeId: string;
  /** Daemon base URL, e.g. `http://127.0.0.1:4321`. */
  url: string;
  /** The only endpoint the agent under test receives. */
  mcpUrl: string;
  apiKey: string;
  dbPath: string;
  dataDir: string;
  engine: CortexEngine;
  httpServer: CortexHttpServer;
  signer: PrincipalKeypair;
  gitlab: GitLabMock;
  webdav: WebDavMock;
  paperless: PaperlessMock;
  secrets: SelfSetupSecrets;
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** Override the temp root (tests use it to reuse a directory). */
  root?: string;
  /** Structured request log hook, mirroring `cortex serve --verbose`. */
  onRequest?: (info: {
    method: string;
    path: string;
    status: number;
    elapsedMs: number;
  }) => void;
}

export async function startSelfSetupHarness(
  options: HarnessOptions = {},
): Promise<SelfSetupHarness> {
  const root = options.root ?? join(TEMP_ROOT, `cortex-self-setup-${randomUUID()}`);
  mkdirSync(root, { recursive: true });

  const secrets = syntheticSecrets();
  const dataDir = join(root, "daemon");
  const reposDir = join(dataDir, "repos");
  mkdirSync(reposDir, { recursive: true });
  const dbPath = join(root, "cortex.sqlite");

  const gitlab = await startGitLabMock({
    root,
    pat: secrets.gitlabPat,
    repoPath: GITLAB_REPO_PATH,
    files: {
      "docs/architecture.md": GITLAB_ARCHITECTURE_MD,
      "docs/runbook.md": GITLAB_RUNBOOK_MD,
    },
  });

  const webdav = startWebDavMock({
    collectionPath: "/handbook",
    username: secrets.webdavUsername,
    password: secrets.webdavPassword,
    files: [
      { name: "sync-notes.md", content: WEBDAV_STABLE_MD },
      { name: "retired-rollout.md", content: WEBDAV_RETRACTED_MD },
    ],
  });

  const paperless = startPaperlessMock({
    token: secrets.paperlessToken,
    docs: [PAPERLESS_STABLE_DOC, PAPERLESS_RETRACTED_DOC],
  });

  const engine = new CortexEngine({ dbPath });
  const signer = generateKeypair("human:agent-self-setup-eval", "human");
  engine.registerPrincipal(signer);

  const httpOptions: CortexHttpOptions = {
    apiKey: ADMIN_API_KEY,
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir,
    reposDir,
    port: 0,
    host: "127.0.0.1",
    ...(options.onRequest ? { onRequest: options.onRequest } : {}),
  };
  const httpServer = createCortexHttpServer(engine, signer, httpOptions);
  const info = await httpServer.listen(0, "127.0.0.1");

  return {
    root,
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    url: info.url,
    mcpUrl: `${info.url}/mcp`,
    apiKey: ADMIN_API_KEY,
    dbPath,
    dataDir,
    engine,
    httpServer,
    signer,
    gitlab,
    webdav,
    paperless,
    secrets,
    close: async () => {
      try {
        gitlab.close();
      } catch {
        /* already stopped */
      }
      try {
        webdav.close();
      } catch {
        /* already stopped */
      }
      try {
        paperless.close();
      } catch {
        /* already stopped */
      }
      httpServer.server.closeAllConnections?.();
      await httpServer.close().catch(() => undefined);
      try {
        engine.close();
      } catch {
        /* already closed */
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
