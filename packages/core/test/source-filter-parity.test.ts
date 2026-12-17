/**
 * Wave 41 C1 — one authoritative source-filter item matcher across surfaces.
 *
 * Red-proof for the daemon leak: a belief has no own `sourceUri` and is only
 * attributable through its citations. Under an exclude-only filter
 * (`{ include: [], exclude: ["repo://secret"] }`) the old daemon matcher called
 * `matchesSourceFilter(undefined, filter)` first, which returned `true` before
 * ever looking at the citations, so a belief citing only excluded evidence
 * leaked. The matcher now lives once in `packages/core/src/source-filter.ts`
 * and both `createCortexHttpServer` (`/v1/recall`) and the embedded SDK client
 * import it.
 *
 * The integration test seeds the exact same corpus into a real daemon engine
 * and a real local SDK engine, runs the same exclude-only recall query through
 * both surfaces and asserts identical surviving item IDs, zero excluded-source
 * belief leaks and no excluded text in either `fencedContext`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCortexHttpServer, type CortexHttpServer } from "@mocaos/cortex";
import { createLocalCortex, type LocalCortexClient } from "@mocaos/cortex-client";

import {
  CortexEngine,
  generateKeypair,
  parseSourceFilter,
  recallItemMatchesSourceFilter,
  type EvidenceRecord,
  type PrincipalKeypair,
  type RecallItem,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

type Json = Record<string, any>;

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const clients: LocalCortexClient[] = [];

afterEach(async () => {
  while (clients.length > 0) clients.pop()?.close();
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-w41-parity-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function evidenceItem(sourceUri: string | undefined): Pick<RecallItem, "type" | "sourceUri"> {
  return { type: "evidence", ...(sourceUri !== undefined ? { sourceUri } : {}) };
}

function beliefItem(
  citationUris: readonly (string | undefined)[],
  sourceUri?: string,
): Pick<RecallItem, "type" | "sourceUri" | "citations"> {
  return {
    type: "belief",
    ...(sourceUri !== undefined ? { sourceUri } : {}),
    citations: citationUris.map((sourceUri, index) => ({
      evidenceId: `ev_${index}`,
      contentHash: "0".repeat(64),
      ...(sourceUri !== undefined ? { sourceUri } : {}),
    })),
  };
}

describe("recallItemMatchesSourceFilter — evidence", () => {
  const includeOnly = parseSourceFilter({ includeSourcePrefixes: ["repo://public"] });
  const excludeOnly = parseSourceFilter({ excludeSourcePrefixes: ["repo://secret"] });
  const includeAndExclude = parseSourceFilter({
    includeSourcePrefixes: ["repo://public"],
    excludeSourcePrefixes: ["repo://public/vault"],
  });

  test("include-only keeps matching evidence and drops everything else", () => {
    expect(recallItemMatchesSourceFilter(evidenceItem("repo://public/a.md"), includeOnly)).toBe(
      true,
    );
    expect(recallItemMatchesSourceFilter(evidenceItem("repo://secret/a.md"), includeOnly)).toBe(
      false,
    );
    expect(recallItemMatchesSourceFilter(evidenceItem(undefined), includeOnly)).toBe(false);
  });

  test("exclude-only keeps non-excluded evidence and drops excluded evidence", () => {
    expect(recallItemMatchesSourceFilter(evidenceItem("repo://public/a.md"), excludeOnly)).toBe(
      true,
    );
    expect(recallItemMatchesSourceFilter(evidenceItem("repo://secret/a.md"), excludeOnly)).toBe(
      false,
    );
    expect(
      recallItemMatchesSourceFilter(evidenceItem("repo://secret/nested/a.md"), excludeOnly),
    ).toBe(false);
    // No attributable source cannot be excluded and exclude-only requires no include.
    expect(recallItemMatchesSourceFilter(evidenceItem(undefined), excludeOnly)).toBe(true);
  });

  test("include+exclude lets exclude win over a broader include", () => {
    expect(
      recallItemMatchesSourceFilter(evidenceItem("repo://public/a.md"), includeAndExclude),
    ).toBe(true);
    expect(
      recallItemMatchesSourceFilter(evidenceItem("repo://public/vault/a.md"), includeAndExclude),
    ).toBe(false);
  });

  test("path-boundary non-collision: repo-a never matches repo-ab", () => {
    const repoA = parseSourceFilter({ includeSourcePrefixes: ["repo-a"] });
    const excludeA = parseSourceFilter({ excludeSourcePrefixes: ["repo-a"] });
    expect(recallItemMatchesSourceFilter(evidenceItem("repo-a/file.md"), repoA)).toBe(true);
    expect(recallItemMatchesSourceFilter(evidenceItem("repo-ab/file.md"), repoA)).toBe(false);
    expect(recallItemMatchesSourceFilter(evidenceItem("repo-a/file.md"), excludeA)).toBe(false);
    expect(recallItemMatchesSourceFilter(evidenceItem("repo-ab/file.md"), excludeA)).toBe(true);
  });
});

describe("recallItemMatchesSourceFilter — beliefs and citations", () => {
  const excludeSecret = parseSourceFilter({ excludeSourcePrefixes: ["repo://secret"] });
  const includePublic = parseSourceFilter({ includeSourcePrefixes: ["repo://public"] });

  test("red-proof: belief citing ONLY an excluded source is dropped under exclude-only", () => {
    // Exact daemon leak: sourceUri is undefined for beliefs, so the old
    // `matchesSourceFilter(undefined, filter)` short-circuit returned true
    // before checking citations.
    const belief = beliefItem(["repo://secret/file.md"]);
    expect(belief.sourceUri).toBeUndefined();
    expect(recallItemMatchesSourceFilter(belief, excludeSecret)).toBe(false);
  });

  test("positive control: belief citing a non-excluded source survives exclude-only", () => {
    const belief = beliefItem(["repo://public/file.md"]);
    expect(recallItemMatchesSourceFilter(belief, excludeSecret)).toBe(true);
  });

  test("belief survives include-only only when at least one citation matches", () => {
    expect(recallItemMatchesSourceFilter(beliefItem(["repo://public/file.md"]), includePublic)).toBe(
      true,
    );
    expect(recallItemMatchesSourceFilter(beliefItem(["repo://secret/file.md"]), includePublic)).toBe(
      false,
    );
    expect(recallItemMatchesSourceFilter(beliefItem([]), includePublic)).toBe(false);
    expect(recallItemMatchesSourceFilter(beliefItem([undefined]), includePublic)).toBe(false);
  });

  test("exclude is absolute across mixed citations: one excluded source taints the belief", () => {
    const mixed = beliefItem(["repo://secret/file.md", "repo://public/file.md"]);
    expect(recallItemMatchesSourceFilter(mixed, excludeSecret)).toBe(false);
    // Under include-only with no exclude, the allowed citation still matches.
    expect(recallItemMatchesSourceFilter(mixed, includePublic)).toBe(true);
  });

  test("uncited belief survives only an exclude-only filter", () => {
    expect(recallItemMatchesSourceFilter(beliefItem([]), excludeSecret)).toBe(true);
    expect(recallItemMatchesSourceFilter(beliefItem([]), includePublic)).toBe(false);
  });
});

describe("daemon /v1/recall and LocalCortexClient source-filter parity", () => {
  const scopeId = "scope:w41-parity";
  const query = "pelican w41 parity sentinel";
  const excludeSourcePrefixes = ["repo://secret"];

  async function seedDaemon(signer: PrincipalKeypair): Promise<{
    engine: CortexEngine;
    server: CortexHttpServer;
    ids: Record<string, string>;
  }> {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    engines.push(engine);
    engine.registerPrincipal(signer);
    engine.createScope({ id: scopeId, name: "w41 parity", kind: "team" }, signer);
    const dataDir = tempDir();
    const server = createCortexHttpServer(engine, signer, {
      host: "127.0.0.1",
      defaultScopeId: scopeId,
      dataDir,
    });
    servers.push(server);

    const ids: Record<string, string> = {};
    const record = async (key: string, content: string, sourceUri: string): Promise<string> => {
      const evidence = await engine.recordEvidence(
        { scopeId, content, sourceUri, sourceClass: "test", assertedBy: signer.principalId },
        signer,
      );
      ids[key] = evidence.id;
      return evidence.id;
    };
    const assertBelief = async (
      key: string,
      claimKey: string,
      content: string,
      derivedFrom: string[],
    ): Promise<string> => {
      const belief = await engine.assertBelief(
        { scopeId, kind: "fact", claimKey, content, derivedFrom },
        signer,
      );
      ids[key] = belief.id;
      return belief.id;
    };

    const publicEvidence = await record(
      "publicEvidence",
      "pelican w41 parity public evidence PUBLICW41 lives under repo public.",
      "repo://public/doc.md",
    );
    const secretEvidence = await record(
      "secretEvidence",
      "pelican w41 parity secret evidence SECRETW41 lives only under repo secret.",
      "repo://secret/doc.md",
    );
    const siblingEvidence = await record(
      "siblingEvidence",
      "pelican w41 parity sibling evidence SIBLINGW41 lives under repo public-sibling.",
      "repo://public-sibling/doc.md",
    );
    await assertBelief(
      "publicBelief",
      "w41.parity.public",
      "pelican w41 parity belief PUBLICCLAIMW41 cites public evidence.",
      [publicEvidence],
    );
    await assertBelief(
      "secretBelief",
      "w41.parity.secret",
      "pelican w41 parity belief SECRETCLAIMW41 cites only secret evidence.",
      [secretEvidence],
    );
    await assertBelief(
      "siblingBelief",
      "w41.parity.sibling",
      "pelican w41 parity belief SIBLINGCLAIMW41 cites sibling evidence.",
      [siblingEvidence],
    );
    return { engine, server, ids };
  }

  async function seedLocal(signer: PrincipalKeypair): Promise<{
    client: LocalCortexClient;
    ids: Record<string, string>;
  }> {
    const client = createLocalCortex({
      identity: signer,
      identityPath: false,
      dbPath: ":memory:",
      scopeId,
      now: () => NOW,
    });
    clients.push(client);
    await client.createScope({ id: scopeId, name: "w41 parity", kind: "team" }, signer);

    const ids: Record<string, string> = {};
    const record = async (key: string, content: string, sourceUri: string): Promise<string> => {
      const evidence: EvidenceRecord = await client.record(
        { scopeId, content, sourceUri, sourceClass: "test", assertedBy: signer.principalId },
        signer,
      );
      ids[key] = evidence.id;
      return evidence.id;
    };
    const assertBelief = async (
      key: string,
      claimKey: string,
      content: string,
      derivedFrom: string[],
    ): Promise<string> => {
      const belief = await client.assert(
        { scopeId, kind: "fact", claimKey, content, derivedFrom },
        signer,
      );
      ids[key] = belief.id;
      return belief.id;
    };

    const publicEvidence = await record(
      "publicEvidence",
      "pelican w41 parity public evidence PUBLICW41 lives under repo public.",
      "repo://public/doc.md",
    );
    const secretEvidence = await record(
      "secretEvidence",
      "pelican w41 parity secret evidence SECRETW41 lives only under repo secret.",
      "repo://secret/doc.md",
    );
    const siblingEvidence = await record(
      "siblingEvidence",
      "pelican w41 parity sibling evidence SIBLINGW41 lives under repo public-sibling.",
      "repo://public-sibling/doc.md",
    );
    await assertBelief(
      "publicBelief",
      "w41.parity.public",
      "pelican w41 parity belief PUBLICCLAIMW41 cites public evidence.",
      [publicEvidence],
    );
    await assertBelief(
      "secretBelief",
      "w41.parity.secret",
      "pelican w41 parity belief SECRETCLAIMW41 cites only secret evidence.",
      [secretEvidence],
    );
    await assertBelief(
      "siblingBelief",
      "w41.parity.sibling",
      "pelican w41 parity belief SIBLINGCLAIMW41 cites sibling evidence.",
      [siblingEvidence],
    );
    return { client, ids };
  }

  test("same corpus and excludeSourcePrefixes yields identical IDs and zero secret leaks", async () => {
    const signer = generateKeypair("human:w41-parity", "human");
    const daemon = await seedDaemon(signer);
    const local = await seedLocal(signer);

    // Deterministic evidence/belief IDs make cross-engine identity exact.
    expect(Object.keys(local.ids).sort()).toEqual(Object.keys(daemon.ids).sort());
    for (const key of Object.keys(daemon.ids)) {
      expect(local.ids[key]).toBe(daemon.ids[key]);
    }

    // Daemon `/v1/recall` with the exclude-only filter.
    const response = await daemon.server.handle(
      new Request("http://127.0.0.1/v1/recall", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: scopeId,
          query,
          k: 10,
          excludeSourcePrefixes,
        }),
      }),
    );
    expect(response.status).toBe(200);
    const daemonBody = (await response.json()) as Json;
    const daemonItems = daemonBody["items"] as Json[];
    const daemonIds = daemonItems.map((item) => String(item["id"])).sort();
    const daemonFence = String(daemonBody["fencedContext"] ?? "");

    // Embedded SDK with the exact same filter.
    const localResponse = await local.client.recall({
      query,
      k: 10,
      excludeSourcePrefixes,
    });
    const localIds = localResponse.items.map((item) => item.id).sort();
    const localFence = localResponse.fencedContext;

    // Surviving item IDs are identical across daemon and SDK.
    expect(localIds).toEqual(daemonIds);

    // Red-proof: the secret-only evidence AND its citation-only belief are gone
    // from both surfaces; public and sibling repo items survive.
    const id = (key: string): string => {
      const value = daemon.ids[key];
      if (value === undefined) throw new Error(`missing seeded id for ${key}`);
      return value;
    };
    expect(daemonIds).toContain(id("publicEvidence"));
    expect(daemonIds).toContain(id("publicBelief"));
    expect(daemonIds).toContain(id("siblingEvidence"));
    expect(daemonIds).toContain(id("siblingBelief"));
    expect(daemonIds).not.toContain(id("secretEvidence"));
    expect(daemonIds).not.toContain(id("secretBelief"));

    for (const item of daemonItems) {
      if (item["type"] === "evidence") {
        expect(String(item["sourceUri"]).startsWith("repo://secret")).toBe(false);
      }
      if (item["type"] === "belief") {
        const citations = (item["citations"] ?? []) as Json[];
        expect(
          citations.some((citation) =>
            String(citation["sourceUri"] ?? "").startsWith("repo://secret"),
          ),
        ).toBe(false);
      }
    }

    // Neither fence leaks excluded text or excluded source attribution.
    for (const fence of [daemonFence, localFence]) {
      expect(fence).not.toContain("SECRETW41");
      expect(fence).not.toContain("SECRETCLAIMW41");
      expect(fence).not.toContain("repo://secret");
      expect(fence).toContain("PUBLICW41");
      expect(fence).toContain("PUBLICCLAIMW41");
    }
  });
});
