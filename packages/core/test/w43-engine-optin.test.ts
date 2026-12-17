import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  applyCoverageConstrainedSynthesis,
  expandMultiHopBridgeCandidates,
  generateKeypair,
  type RecallAblationFlags,
} from "../src/index.ts";

describe("Wave 43 engine opt-in ablation wiring", () => {
  it("exports Wave 43 bridge & coverage adapters from core barrel", () => {
    expect(typeof expandMultiHopBridgeCandidates).toBe("function");
    expect(typeof applyCoverageConstrainedSynthesis).toBe("function");
  });

  it("handles Wave 43 opt-in flags cleanly on CortexEngine.recall without errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w43-optin-"));
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.sqlite") });
    try {
      const human = generateKeypair("w43-human", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope({ name: "Wave 43 Opt-in" }, human);
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "Coastal seawall maintenance schedule sets 2026 dredging budget at $14M.",
          sourceUri: "doc://coastal/maintenance#chunk1",
          sourceClass: "upload",
          assertedBy: human.principalId,
          cryptoShred: false,
        },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "Barrier gate telemetry alerts dispatch engineering crews during storm surges.",
          sourceUri: "doc://coastal/barriers#chunk1",
          sourceClass: "upload",
          assertedBy: human.principalId,
          cryptoShred: false,
        },
        human,
      );

      const defaultRes = await engine.recall({
        scopeId: scope.id,
        query: "coastal seawall maintenance and barrier gate storm surge",
        k: 4,
      });
      expect(defaultRes.status).toBe("ok");
      expect(defaultRes.items.length).toBeGreaterThan(0);

      const optInFlags: RecallAblationFlags = {
        multiHopChains: true,
        coverageSelector: true,
        graphFastPass: true,
        ftsStrictSkip: true,
      };
      const optInRes = await engine.recall({
        scopeId: scope.id,
        query: "coastal seawall maintenance and barrier gate storm surge",
        k: 4,
        ablation: optInFlags,
      });
      expect(optInRes.status).toBe("ok");
      expect(optInRes.items.length).toBeGreaterThan(0);

      const optOutRes = await engine.recall({
        scopeId: scope.id,
        query: "coastal seawall maintenance and barrier gate storm surge",
        k: 4,
        ablation: { multiHopChains: false, coverageSelector: false },
      });
      expect(optOutRes.status).toBe("ok");
      expect(optOutRes.items.map((i) => i.id)).toEqual(defaultRes.items.map((i) => i.id));
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
