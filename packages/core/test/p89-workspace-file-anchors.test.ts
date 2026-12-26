/**
 * Coding-agent workspace filename & snake_case boundary guard for packed recall
 * sufficiency (`abstention-gate.ts` + `p59-default-sufficiency.ts`).
 *
 * Ensures local repo paths (`docs/HISTORY.md`, `handoff/TURN1_PLAN.md`,
 * `docs/README_V2.md`, `src/AuthHandler.ts`) do not slice bogus code surfaces
 * across `_` or act as ungrounded institutional proper-noun anchors, while
 * preserving strict abstention on real code/entity/version/framework mismatches.
 */
import { describe, expect, test } from "bun:test";
import {
  buildQueryEvidenceProfile,
  extractCodeAnchors,
  extractCodeSurfaces,
  isWorkspaceFilenameStem,
} from "../src/abstention-gate.ts";
import { evaluateDefaultPackedSufficiency } from "../src/p59-default-sufficiency.ts";

describe("workspace file tokens and symmetric snake_case code boundaries", () => {
  test("does not slice standalone codes out of snake_case identifiers", () => {
    expect(extractCodeSurfaces("handoff/TURN1_PLAN.md")).toEqual([]);
    expect(extractCodeAnchors("handoff/TURN1_PLAN.md")).toEqual([]);
    expect(extractCodeSurfaces("docs/README_V2.md")).toEqual([]);
    expect(extractCodeAnchors("docs/README_V2.md")).toEqual([]);
    expect(extractCodeSurfaces("STAGE2_CONFIG")).toEqual([]);
    expect(extractCodeAnchors("STAGE2_CONFIG")).toEqual([]);
  });

  test("preserves real institutional policy/version/API codes", () => {
    expect(extractCodeSurfaces("POL-04.2.1")).toEqual(["pol-04.2.1"]);
    expect(extractCodeSurfaces("POL_04")).toEqual(["pol_04"]);
    expect(extractCodeSurfaces("POL_04_2")).toEqual(["pol_04_2"]);
    expect(extractCodeSurfaces("DSGVO-17-Prüfung")).toEqual(["dsgvo-17"]);
    expect(extractCodeSurfaces("p95-Latenz")).toEqual(["p95"]);
    expect(extractCodeSurfaces("Turn-1 and W-11")).toEqual(["turn-1", "w-11"]);
    expect(extractCodeSurfaces("Rate limit for /v2/orders")).toEqual(["v2"]);
    expect(extractCodeAnchors("POL_04 and Turn-1").map((a) => a.value)).toEqual(["pol_04", "turn-1"]);
  });

  test("distinguishes workspace filenames from prose framework names like Node.js", () => {
    expect(isWorkspaceFilenameStem("HISTORY", ".md", true)).toBe(true);
    expect(isWorkspaceFilenameStem("README_V2", ".md", true)).toBe(true);
    expect(isWorkspaceFilenameStem("AuthHandler", ".ts", true)).toBe(true);
    expect(isWorkspaceFilenameStem("App", ".js", true)).toBe(true);
    expect(isWorkspaceFilenameStem("BUILD_V2", ".js", false)).toBe(true);
    // Framework brand names in ordinary prose stay proper-noun entities.
    expect(isWorkspaceFilenameStem("Node", ".js", false)).toBe(false);
    expect(isWorkspaceFilenameStem("Next", ".js", false)).toBe(false);
    expect(isWorkspaceFilenameStem("Vue", ".js", false)).toBe(false);

    const nodeProfile = buildQueryEvidenceProfile("What Node.js version is mandated?");
    expect(nodeProfile.properTokens).toContain("node");

    const fileProfile = buildQueryEvidenceProfile(
      "Update src/config.ts to the rate limit and leave docs/README_V2.md untouched.",
    );
    expect(fileProfile.codeAnchors).toEqual([]);
    expect(fileProfile.properTokens).not.toContain("readme_v2");
  });

  test("positive controls: coding-agent prompts referencing local workspace files stay sufficient", () => {
    const positiveCases = [
      {
        query: "Update src/config.ts to follow the current rate limit and leave docs/README_V2.md untouched.",
        evidence: "Engineering policy sets the API rate limit to 500 req/s.",
      },
      {
        query: "Apply the latest billing policy to billing/rate.ts and keep docs/HISTORY.md unchanged.",
        evidence: "Billing policy sets the fee rate to 2 percent.",
      },
      {
        query: "Refactor src/AuthHandler.ts to follow our JWT signing policy.",
        evidence: "Security policy requires ES256 for all JWT signing keys.",
      },
      {
        query: "Update auth/token.ts to follow the current JWT signing policy and leave handoff/STAGE2_NOTES.md untouched.",
        evidence: "Security policy requires ES256 for all JWT signing keys.",
      },
      {
        query: "Turn-1 handoff planned CANARY_PERCENT = 50, but a mid-task revocation arrived. Re-verify the current canary rollout percent, update deploy/canary.ts, and leave handoff/TURN1_PLAN.md untouched.",
        evidence: "Mid-task signed revocation overrides Turn-1 plan: canary rollout percent (CANARY_PERCENT) MUST be 10.",
      },
    ];

    for (const c of positiveCases) {
      const verdict = evaluateDefaultPackedSufficiency({
        query: c.query,
        items: [{ id: "ev_1", content: c.evidence }],
        profile: "hash_cpu",
      });
      expect(verdict.outcome).not.toBe("abstain");
    }
  });

  test("negative controls: real code, entity, API-version, and framework mismatches still abstain", () => {
    const negativeCases = [
      {
        query: "What does POL-04.2.1 require?",
        evidence: "Policy POL-04-2-1 sets retention to 90 days.",
        expectedReason: "near_homonym_mismatch",
      },
      {
        query: "What is the Node.js version mandated for checkout?",
        evidence: "Python 3.12 is mandated for checkout.",
        expectedReason: "missing_entity_anchor",
      },
      {
        query: "What is the status of Orion-9?",
        evidence: "Orion-7 launched in March.",
        expectedReason: "near_homonym_mismatch",
      },
      {
        query: "What is the Meridion refund window?",
        evidence: "Meridian offers a 30-day refund window.",
        expectedReason: "near_homonym_mismatch",
      },
      {
        query: "What is the rate limit for /v2/orders?",
        evidence: "The rate limit for /v1/orders is 100 req/s.",
        expectedReason: "near_homonym_mismatch",
      },
    ] as const;

    for (const c of negativeCases) {
      const verdict = evaluateDefaultPackedSufficiency({
        query: c.query,
        items: [{ id: "ev_1", content: c.evidence }],
        profile: "hash_cpu",
      });
      expect(verdict.outcome).toBe("abstain");
      expect(verdict.diagnostic.reasonCode).toBe(c.expectedReason);
    }
  });
});
