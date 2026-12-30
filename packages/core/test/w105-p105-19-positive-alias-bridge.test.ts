import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type RecallResponse,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 29, 6, 0, 0);
const VALID_FROM = Date.UTC(2026, 11, 29, 7, 0, 0);
const NOW = Date.UTC(2026, 11, 29, 9, 0, 0);

const SCOPE_A = "scope:p105-19-atlas-ops";
const SCOPE_B = "scope:p105-19-other-ops";
const MODEL = "test:p105-19-positive";

const ORIGINAL_SPELLING = "Project Atlas";
const CANONICAL_NAME = "CHG-412";
const CANONICAL_DEPLOYMENT = "Atlas-Prod";

const BRIDGE_CONTENT =
  'Alias bridge: "Project Atlas" is tracked as change "CHG-412" in deployment "Atlas-Prod".';
const SECOND_HOP_CONTENT =
  "Change CHG-412 for Atlas-Prod was authorized by Priya Nandakumar, Head of Change Management.";
const OTHER_SCOPE_BRIDGE_CONTENT =
  'Alias bridge: "Project Atlas" is tracked as change "CHG-999" in deployment "Atlas-Staging".';
const OTHER_SCOPE_SECOND_HOP_CONTENT =
  "Change CHG-999 for Atlas-Staging was authorized by Omar Haddad.";
const QUERY = "Who signed off on Project Atlas?";

interface AliasBridgeEvidenceRef {
  bridgeId: string;
  bridgeScopeId: string;
  evidenceId: string;
  evidenceScopeId: string;
  evidenceRevision?: string;
}

interface AliasResolutionSummary {
  originalSpelling: string;
  aliasSurface?: string;
  canonicalId: string;
  canonicalName?: string;
  scopeId: string;
  bridgeEvidence: AliasBridgeEvidenceRef[];
}

type BridgeAwareRecall = RecallResponse & {
  aliasResolutions?: AliasResolutionSummary[];
  items: Array<
    RecallResponse["items"][number] & {
      aliasBridgeEvidence?: AliasBridgeEvidenceRef[];
    }
  >;
};

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed by the reopen phase
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function track(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

function closeTracked(engine: CortexEngine): void {
  const index = engines.indexOf(engine);
  if (index >= 0) engines.splice(index, 1);
  engine.close();
}

describe("w105 p105-19 alias bridge positive control", () => {
  test("reopened SQLite store expands the unique valid scoped alias bridge into a cited second-hop retrieval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w105-p105-19-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.sqlite");
    const human = generateKeypair("human:w105-p105-19", "human");

    // ---- write phase ----
    const writer = track(new CortexEngine({ dbPath, now: () => NOW }));
    writer.registerPrincipal(human);
    writer.createScope(
      { id: SCOPE_A, name: "Atlas operations", kind: "team" },
      human,
    );
    writer.createScope(
      { id: SCOPE_B, name: "Other atlas operations", kind: "team" },
      human,
    );

    const bridgeEvidence = await writer.recordEvidence(
      {
        scopeId: SCOPE_A,
        evidenceId: "ev-p105-19-bridge",
        content: BRIDGE_CONTENT,
        sourceUri: "cortex://p105-19/alias-bridge",
        sourceClass: "registry-alias",
        validAt: VALID_FROM,
        recordedAt: T0,
        retrievedAt: T0,
        cryptoShred: false,
      },
      human,
    );
    const secondHopEvidence = await writer.recordEvidence(
      {
        scopeId: SCOPE_A,
        evidenceId: "ev-p105-19-second-hop",
        content: SECOND_HOP_CONTENT,
        sourceUri: "cortex://p105-19/change-approval",
        sourceClass: "change-record",
        validAt: VALID_FROM,
        recordedAt: T0,
        retrievedAt: T0,
        cryptoShred: false,
      },
      human,
    );

    // One canonical change entity inside SCOPE_A, reachable from the query
    // spelling and the deployment spelling, rooted in the bridge evidence.
    const bridgedEntity = writer.enrichmentStore.upsertEnrichedEntity({
      scopeId: SCOPE_A,
      name: CANONICAL_NAME,
      kind: "change",
      description: `Change ${CANONICAL_NAME} for ${CANONICAL_DEPLOYMENT}.`,
      aliases: [ORIGINAL_SPELLING, CANONICAL_DEPLOYMENT],
      evidenceIds: [bridgeEvidence.id],
      modelId: MODEL,
      now: T0,
    });

    // Same surface in another scope: must never vote for SCOPE_A or leak in.
    const otherBridgeEvidence = await writer.recordEvidence(
      {
        scopeId: SCOPE_B,
        evidenceId: "ev-p105-19-other-bridge",
        content: OTHER_SCOPE_BRIDGE_CONTENT,
        sourceUri: "cortex://p105-19/other-alias-bridge",
        sourceClass: "registry-alias",
        validAt: VALID_FROM,
        recordedAt: T0,
        retrievedAt: T0,
        cryptoShred: false,
      },
      human,
    );
    const otherSecondHopEvidence = await writer.recordEvidence(
      {
        scopeId: SCOPE_B,
        evidenceId: "ev-p105-19-other-second-hop",
        content: OTHER_SCOPE_SECOND_HOP_CONTENT,
        sourceUri: "cortex://p105-19/other-change-approval",
        sourceClass: "change-record",
        validAt: VALID_FROM,
        recordedAt: T0,
        retrievedAt: T0,
        cryptoShred: false,
      },
      human,
    );
    writer.enrichmentStore.upsertEnrichedEntity({
      scopeId: SCOPE_B,
      name: "CHG-999",
      kind: "change",
      description: "Change CHG-999 for Atlas-Staging.",
      aliases: [ORIGINAL_SPELLING, "Atlas-Staging"],
      evidenceIds: [otherBridgeEvidence.id],
      modelId: MODEL,
      now: T0,
    });

    // The bridge row must have persisted before the restart.
    expect(writer.getEvidence(bridgeEvidence.id)?.content).toBe(BRIDGE_CONTENT);
    expect(writer.getEvidence(bridgeEvidence.id)?.validAt).toBe(VALID_FROM);
    closeTracked(writer);

    // ---- reopen phase: fresh engine over the same SQLite file ----
    const reader = track(new CortexEngine({ dbPath, now: () => NOW }));
    expect(reader.getEvidence(bridgeEvidence.id)?.content).toBe(BRIDGE_CONTENT);
    expect(reader.getEvidence(secondHopEvidence.id)?.content).toBe(
      SECOND_HOP_CONTENT,
    );
    expect(
      reader.listEvidence(SCOPE_A).map((record) => record.id).sort(),
    ).toEqual([bridgeEvidence.id, secondHopEvidence.id].sort());

    const response = (await reader.recall({
      scopeId: SCOPE_A,
      query: QUERY,
      k: 10,
      maxTokens: 4000,
      minRelevance: 0,
      asOfValid: NOW,
      asOfRecorded: NOW,
    })) as BridgeAwareRecall;

    expect(response.status).toBe("ok");
    expect(response.items.length).toBeGreaterThan(0);
    expect(response.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);

    // 1. The persisted alias bridge expanded uniquely, preserving the exact
    // query spelling and citing the bridge evidence root in the same scope.
    const resolutions = response.aliasResolutions ?? [];
    expect(resolutions).toHaveLength(1);
    const resolution = resolutions[0];
    if (!resolution) throw new Error("expected one alias resolution");
    expect(resolution.originalSpelling).toBe(ORIGINAL_SPELLING);
    expect(resolution.aliasSurface).toBe(ORIGINAL_SPELLING);
    expect(resolution.canonicalId).toBe(bridgedEntity.id);
    expect(resolution.canonicalName).toBe(CANONICAL_NAME);
    expect(resolution.scopeId).toBe(SCOPE_A);
    expect(Array.isArray(resolution.bridgeEvidence)).toBe(true);
    expect(resolution.bridgeEvidence.length).toBeGreaterThan(0);
    expect(
      resolution.bridgeEvidence.some(
        (ref) =>
          ref.evidenceId === bridgeEvidence.id &&
          ref.bridgeScopeId === SCOPE_A &&
          ref.evidenceScopeId === SCOPE_A &&
          typeof ref.bridgeId === "string" &&
          ref.bridgeId.trim().length > 0,
      ),
    ).toBe(true);

    // 2. The second-hop passage (which never spells "Project Atlas") is
    // retrieved only through the bridge target CHG-412 / Atlas-Prod.
    const byId = new Map(response.items.map((item) => [item.id, item]));
    const secondHopItem = byId.get(secondHopEvidence.id);
    expect(secondHopItem).toBeDefined();
    expect(secondHopItem?.scopeId).toBe(SCOPE_A);
    expect(secondHopItem?.content).toContain(SECOND_HOP_CONTENT);
    expect(secondHopItem?.content).toContain(CANONICAL_NAME);
    expect(secondHopItem?.content).toContain(CANONICAL_DEPLOYMENT);

    // 3. The bridge evidence itself is returned and cited verbatim.
    const bridgeItem = byId.get(bridgeEvidence.id);
    expect(bridgeItem).toBeDefined();
    expect(bridgeItem?.scopeId).toBe(SCOPE_A);
    expect(bridgeItem?.content).toContain(BRIDGE_CONTENT);
    expect(
      response.items.some(
        (item) =>
          item.id === bridgeEvidence.id &&
          typeof item.content === "string" &&
          item.content.includes(BRIDGE_CONTENT),
      ),
    ).toBe(true);
    expect(response.fencedContext).toContain(BRIDGE_CONTENT);

    // 4. Original spelling is preserved in the visible rendered context and
    // the canonical spelling is not substituted for it.
    expect(response.fencedContext).toContain(ORIGINAL_SPELLING);
    expect(response.fencedContext).toContain(CANONICAL_NAME);

    // 5. The same-name bridge in SCOPE_B never leaked into support or items.
    expect(byId.has(otherBridgeEvidence.id)).toBe(false);
    expect(byId.has(otherSecondHopEvidence.id)).toBe(false);
    for (const item of response.items) {
      expect(item.content).not.toContain("CHG-999");
      expect(item.content).not.toContain("Omar Haddad");
    }
  });
});
