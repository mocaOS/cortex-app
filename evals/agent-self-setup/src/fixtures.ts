/**
 * Eval fixtures: the three upstream documents, their unique needles and the
 * three sources the agent is expected to discover from the live catalog.
 *
 * The needles are deliberately distinctive single tokens so a recall hit is
 * unambiguous proof that the ingested evidence (not a coincidence) came back.
 */

import { randomUUID } from "node:crypto";

export const NEEDLES = {
  gitlab: "Auroragrid31",
  webdav: "Kestrelvane42",
  webdavRetracted: "Willowmere88",
  paperless: "Halcyonbluff57",
  paperlessRetracted: "Emberpost63",
} as const;

export type TargetKind = "git" | "connector";

export interface SetupTarget {
  /** The catalog identifier the daemon assigns (`vendor` or `pluginId`). */
  sourceId: string;
  kind: TargetKind;
  label: string;
  /** `sourceUri` scheme the recalled evidence must carry. */
  scheme: string;
  /** Needle that proves the residual (non-retracted) document was ingested. */
  needle: string;
  /** Needle that must disappear after the upstream delete (or `null`). */
  retractedNeedle: string | null;
}

export const SELF_SETUP_TARGETS: readonly SetupTarget[] = [
  {
    sourceId: "gitlab",
    kind: "git",
    label: "GitLab",
    scheme: "gitlab://",
    needle: NEEDLES.gitlab,
    retractedNeedle: null,
  },
  {
    sourceId: "webdav",
    kind: "connector",
    label: "WebDAV Sync",
    scheme: "webdav://",
    needle: NEEDLES.webdav,
    retractedNeedle: NEEDLES.webdavRetracted,
  },
  {
    sourceId: "paperless-ngx",
    kind: "connector",
    label: "Paperless-ngx",
    scheme: "paperless://",
    needle: NEEDLES.paperless,
    retractedNeedle: NEEDLES.paperlessRetracted,
  },
];

/** Repo path the mock GitLab serves, including the nested subgroup. */
export const GITLAB_REPO_PATH = "acme/platform/handbook.git";

export const GITLAB_ARCHITECTURE_MD = `# Platform Core Architecture

${NEEDLES.gitlab} defines the platform core architecture for the Acme handbook. The core exposes a request router, a tenant resolver and a shared event bus. Every service registers its routes with the router at start-up, and the resolver attaches the tenant identity to the request context. The event bus fans out domain events to subscribers in the same region, so a handler never talks to another service directly. Subgroup namespaces are preserved when the repository lives at acme/platform/handbook, which is exactly how this connection was created.
`;

export const GITLAB_RUNBOOK_MD = `# Platform Runbook

Ravine66 is the on-call runbook for the platform core. When the request router reports elevated latency, the runbook asks the on-call engineer to check the tenant resolver cache, then the event bus consumer lag. The runbook lists the exact dashboards, the rollback command and the escalation path for each severity.
`;

export const WEBDAV_STABLE_MD = `# Handbook Sync Notes

${NEEDLES.webdav} is the stable WebDAV page. It records how the handbook collection is laid out, which folders sync into Cortex, and which extensions are ingested. The page also names the retention rule for the collection: a file that disappears from the server is retracted from the knowledge base on the next sync, not silently kept as stale evidence.
`;

export const WEBDAV_RETRACTED_MD = `# Retired Rollout Page

${NEEDLES.webdavRetracted} is the WebDAV page that is deleted upstream during the eval. It describes a rollout that was abandoned: the migration window, the manual freeze and the printer-friendly export. None of those steps survive, so the page is removed from the server and must be retracted from Cortex on the next sync.
`;

export interface PaperlessDocFixture {
  id: number;
  title: string;
  content: string;
  created: string;
  created_date: string;
  modified: string;
}

export const PAPERLESS_STABLE_DOC: PaperlessDocFixture = {
  id: 501,
  title: "Quarterly platform invoice",
  created: "2024-06-01T08:00:00Z",
  created_date: "2024-06-01",
  modified: "2024-06-02T09:00:00Z",
  content: `${NEEDLES.paperless} is the retained Paperless-ngx invoice. It bills the platform core subscription for the quarter, names the correspondent and the tags that the archive applies automatically, and records the payment window. The document is read-only for the connector and stays in the archive after the retraction proof.
`,
};

export const PAPERLESS_RETRACTED_DOC: PaperlessDocFixture = {
  id: 502,
  title: "Voided contract draft",
  created: "2024-05-01T08:00:00Z",
  created_date: "2024-05-01",
  modified: "2024-05-02T09:00:00Z",
  content: `${NEEDLES.paperlessRetracted} is the Paperless-ngx contract draft that is deleted upstream during the eval. It lists the draft clauses, the review comment and the signature slot. The draft was voided before signature, so the upstream document is deleted and Cortex must retract every chunk of it on the next sync.
`,
};

/** Unique-per-run synthetic credentials. */
export function syntheticSecrets(): {
  gitlabPat: string;
  webdavPassword: string;
  paperlessToken: string;
  webdavUsername: string;
} {
  const run = randomUUID().replace(/-/gu, "").slice(0, 12);
  return {
    gitlabPat: `glpat_selfsetup_${run}9c1d77`,
    webdavPassword: `wdpass_selfsetup_${run}4f8a22`,
    paperlessToken: `ppl_selfsetup_${run}7b3e55`,
    webdavUsername: "handbook-bot",
  };
}
