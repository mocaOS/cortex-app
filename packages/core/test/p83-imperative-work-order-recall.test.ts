import { describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import {
  evaluateDefaultPackedSufficiency,
  isImperativeWorkOrderText,
} from "../src/p59-default-sufficiency.ts";
import { evaluatePackedSufficiency } from "../src/sufficiency.ts";

describe("Wave 83: imperative work-order recall and sentence-initial near-homonym fix", () => {
  test("recognizes multi-sentence imperative coding directives without matching interrogatives", () => {
    expect(
      isImperativeWorkOrderText(
        "Apply the latest approved refund limit from the policy documents to the limit module. Keep the document chain intact.",
      ),
    ).toBe(true);
    expect(
      isImperativeWorkOrderText(
        "The final decision in the retention document chain changed the retention window. Update the retention module to the current window and keep the earlier documents.",
      ),
    ).toBe(true);

    // Interrogatives and short factual probes must NOT match imperative mode
    expect(isImperativeWorkOrderText("What is the latest approved refund limit?")).toBe(false);
    expect(isImperativeWorkOrderText("Update billing tax")).toBe(false);
    expect(isImperativeWorkOrderText("Can you update the billing module to use integer cents?")).toBe(false);
  });

  test("does not falsely flag sentence-initial common nouns already grounded in query as near homonyms", () => {
    const verdict = evaluateDefaultPackedSufficiency({
      query:
        "The rate change takes effect on its published date, but the rate module currently applies the new value everywhere. Update the module so earlier dates keep the old rate and later dates use the new one.",
      items: [
        {
          id: "ev-1",
          content: "Base rate is 10 percent from 2026-01-01.",
          score: 0.85,
          kind: "evidence",
        },
        {
          id: "ev-2",
          content: "Rate rises to 12 percent from 2026-04-01.",
          score: 0.82,
          kind: "evidence",
        },
      ],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.reasonCode).not.toBe("near_homonym_mismatch");
  });

  test("packed sufficiency allows grounded imperative work orders while strictly abstaining on off-topic scopes", () => {
    const grounded = evaluatePackedSufficiency({
      query:
        "Apply the latest approved refund limit from the policy documents to the limit module. Keep the document chain intact.",
      items: [
        {
          id: "ev-1",
          content: "Decision sets refund limit to 25000 cents.",
          score: 0.8,
        },
      ],
      lexicalOnly: true,
    });
    expect(grounded.sufficient).toBe(true);

    const offTopic = evaluatePackedSufficiency({
      query:
        "Update the payroll overtime module to apply the statutory cap and preserve legacy shifts.",
      items: [
        {
          id: "ev-wh",
          content: "Warehouse badge printer uses thermal ribbon stock #44.",
          score: 0.3,
        },
      ],
      lexicalOnly: true,
    });
    expect(offTopic.sufficient).toBe(false);
    expect(offTopic.reason).toBe("insufficient_premise_support");

    const missingAnchor = evaluatePackedSufficiency({
      query:
        "Update the payroll overtime module to apply the Q3 statutory cap and preserve legacy shifts.",
      items: [
        {
          id: "ev-wh",
          content: "Warehouse badge printer uses thermal ribbon stock #44.",
          score: 0.3,
        },
      ],
      lexicalOnly: true,
    });
    expect(missingAnchor.sufficient).toBe(false);
    expect(missingAnchor.reason).toBe("missing_entity_anchor");
  });

  test("end-to-end CortexEngine.recall serves grounded imperative coding tasks and abstains on unrelated scopes", async () => {
    const cases = [
      {
        scope: "scope:refunds",
        docs: [
          "Refund limit starts at 10000 cents.",
          "Amendment raises refund limit to 15000 cents.",
          "Decision sets refund limit to 25000 cents.",
        ],
        query:
          "Apply the latest approved refund limit from the policy documents to the limit module. Keep the document chain intact.",
        expectNonEmpty: true,
      },
      {
        scope: "scope:retention",
        docs: [
          "Retention starts at 30 days.",
          "Amendment raises retention to 60 days.",
          "Decision sets retention to 90 days.",
        ],
        query:
          "The final decision in the retention document chain changed the retention window. Update the retention module to the current window and keep the earlier documents.",
        expectNonEmpty: true,
      },
      {
        scope: "scope:pricing",
        docs: [
          "Base rate is 10 percent from 2026-01-01.",
          "Rate rises to 12 percent from 2026-04-01.",
        ],
        query:
          "The rate change takes effect on its published date, but the rate module currently applies the new value everywhere. Update the module so earlier dates keep the old rate and later dates use the new one.",
        expectNonEmpty: true,
      },
      {
        scope: "scope:schedule",
        docs: ["Cutoff is 2026-05-01T00:00:00.000Z UTC."],
        query:
          "The published UTC cutoff is midnight on 1 May 2026, but the schedule module still uses a different boundary. Update the schedule cutoff.",
        expectNonEmpty: true,
      },
      {
        scope: "scope:warehouse",
        docs: ["Warehouse badge printer uses thermal ribbon stock #44."],
        query:
          "Update the payroll overtime module to apply the Q3 statutory cap and preserve legacy shifts.",
        expectNonEmpty: false,
      },
    ];

    for (const tc of cases) {
      const engine = new CortexEngine({ dbPath: ":memory:" });
      const signer = generateKeypair("human:w83-test", "human");
      engine.registerPrincipal(signer);
      engine.createScope({ id: tc.scope, name: tc.scope, kind: "team" }, signer);
      for (let i = 0; i < tc.docs.length; i++) {
        await engine.recordEvidence(
          {
            scopeId: tc.scope,
            content: tc.docs[i]!,
            sourceUri: `doc://${tc.scope}/${i + 1}`,
            sourceClass: "human_document",
            integrity: "trusted_human",
          },
          signer,
        );
      }
      const res = await engine.recall({
        scopeId: tc.scope,
        query: tc.query,
        k: 10,
        maxTokens: 4096,
      });
      engine.close();
      if (tc.expectNonEmpty) {
        expect(res.status).toBe("ok");
        expect(res.items.length).toBeGreaterThan(0);
      } else {
        expect(res.status).toBe("nothing_known");
        expect(res.items.length).toBe(0);
      }
    }
  });
});
