/**
 * Wave 30 Slice I — living Knowledge Pages over Cortex's derivation DAG.
 *
 * The contracts pinned here are the ones Hindsight's observation model does
 * not hold:
 *
 *  - a page reloads from active beliefs with exact sections, quotes and a
 *    sybil-resistant `proofCount` (two agents under one human count as **one**
 *    principal; two humans count as two);
 *  - "pages never read pages" is a structural write invariant
 *    (`page.cyclic_or_nested_page`), not a default flag;
 *  - `applyPageDelta` touches only the named section — untouched sections keep
 *    their exact `beliefId` and bytes (zero drift);
 *  - forgetting one evidence record flags exactly the section that cited it and
 *    leaves independent sections fresh (surgical repair, not a whole-page wipe);
 *  - `remove_section` retracts only that section, with an explicit reason, and
 *    Markdown rendering is deterministic.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  applyPageDelta,
  createKnowledgePage,
  inspectPageFreshness,
  loadKnowledgePage,
  pageClaimKey,
  REMOVE_SECTION_REASON_PREFIX,
  renderKnowledgePageMarkdown,
  sectionClaimKey,
  type KnowledgePage,
} from "../src/knowledge-pages.ts";
import { CortexError, type PrincipalKeypair } from "../src/types.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  engine: CortexEngine;
  alice: PrincipalKeypair;
  bob: PrincipalKeypair;
  agentA1: PrincipalKeypair;
  agentA2: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const alice = generateKeypair("human:wave30-page-alice", "human");
  const bob = generateKeypair("human:wave30-page-bob", "human");
  const agentA1 = generateKeypair(
    "agent:wave30-page-alice-1",
    "agent",
    "machine-alice-1",
    alice.principalId,
  );
  const agentA2 = generateKeypair(
    "agent:wave30-page-alice-2",
    "agent",
    "machine-alice-2",
    alice.principalId,
  );
  for (const principal of [alice, bob, agentA1, agentA2]) {
    engine.registerPrincipal(principal);
  }
  const scope = engine.createScope({ name: "wave30 knowledge pages", kind: "private" }, alice);
  return { engine, alice, bob, agentA1, agentA2, scopeId: scope.id };
}

async function expectErrorCode(
  run: () => Promise<unknown> | unknown,
  code: string,
): Promise<CortexError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    const cortexError = error as CortexError;
    expect(cortexError.code).toBe(code);
    return cortexError;
  }
  throw new Error(`expected CortexError ${code}, but the call succeeded`);
}

function sectionKeys(page: KnowledgePage): string[] {
  return page.sections.map((section) => section.sectionKey);
}

function sectionOf(page: KnowledgePage, sectionKey: string) {
  const section = page.sections.find((entry) => entry.sectionKey === sectionKey);
  if (!section) throw new Error(`section '${sectionKey}' is not on the page`);
  return section;
}

describe("knowledge page creation and reload", () => {
  test("reloads exact sections, quotes and a sybil-resistant proof count", async () => {
    const { engine, alice, bob, agentA1, agentA2, scopeId } = setup();

    // Two agents owned by Alice, one evidence record each on distinct hosts.
    const archA = await engine.recordEvidence(
      {
        scopeId,
        content: "The engine is a layered core: gateway, engine, index.",
        sourceUri: "https://docs.example.com/architecture",
      },
      agentA1,
    );
    const archB = await engine.recordEvidence(
      {
        scopeId,
        content: "The engine is a layered core with a single write gateway.",
        sourceUri: "https://wiki.example.org/architecture",
      },
      agentA2,
    );
    const sla = await engine.recordEvidence(
      {
        scopeId,
        content: "The vendor SLA is 99.9% availability per calendar month.",
        sourceUri: "https://sla.example.net/sla",
      },
      alice,
    );
    const pricing = await engine.recordEvidence(
      {
        scopeId,
        content: "Pricing is CHF 12 per seat per month.",
        sourceUri: "https://pricing.example.com/pricing",
      },
      bob,
    );

    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "payments-platform",
      title: "Payments Platform",
      sections: [
        {
          sectionKey: "architecture",
          heading: "Architecture",
          body: "A layered engine behind one write gateway.",
          derivedFromIds: [archA.id, archB.id],
          quotes: [{ evidenceId: archA.id, quote: "layered core" }],
          order: 0,
        },
        {
          sectionKey: "sla",
          heading: "SLA",
          body: "Availability is 99.9% per calendar month.",
          derivedFromIds: [sla.id],
          order: 1,
        },
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "Seats cost CHF 12 per month.",
          derivedFromIds: [pricing.id],
          order: 2,
        },
        {
          sectionKey: "escalation",
          heading: "Escalation",
          body: "SLA breaches escalate to the vendor and finance.",
          derivedFromIds: [sla.id, pricing.id],
          order: 3,
        },
      ],
    });

    expect(created.pageId).toStartWith("pg_");
    expect(created.version).toBe(1);
    expect(created.title).toBe("Payments Platform");
    expect(sectionKeys(created)).toEqual(["architecture", "sla", "pricing", "escalation"]);

    // Two agents under one human are one principal, never two.
    expect(sectionOf(created, "architecture").proofCount).toEqual({
      distinctPrincipals: 1,
      distinctEvidenceRoots: 2,
      distinctSources: 2,
    });
    // Two independent humans are genuinely two principals.
    expect(sectionOf(created, "escalation").proofCount).toEqual({
      distinctPrincipals: 2,
      distinctEvidenceRoots: 2,
      distinctSources: 2,
    });

    // Each section is persisted as an accountable, quote-verified summary.
    const architecture = sectionOf(created, "architecture");
    const architectureBelief = engine.getBelief(architecture.beliefId);
    expect(architectureBelief?.kind).toBe("summary");
    expect(architectureBelief?.claimKey).toBe(sectionClaimKey("payments-platform", "architecture"));
    expect(architectureBelief?.metadata).toMatchObject({
      pageSlug: "payments-platform",
      sectionKey: "architecture",
      pageTitle: "Payments Platform",
      pageOrder: 0,
    });
    expect(architecture.quotes).toEqual([{ evidenceId: archA.id, quote: "layered core" }]);

    // Reload is a pure function of the live graph.
    const reloaded = loadKnowledgePage(engine, scopeId, "payments-platform");
    expect(reloaded).toEqual(created);
    expect(sectionOf(reloaded, "architecture").proofCount.distinctPrincipals).toBe(1);
  });

  test("refuses to create the same page twice", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "One fact for the page.", sourceUri: "https://docs.example.com/a" },
      alice,
    );
    const input = {
      scopeId,
      slug: "duplicate-page",
      title: "Duplicate Page",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "The fact.",
          derivedFromIds: [evidence.id],
        },
      ],
    };
    await createKnowledgePage(engine, alice, input);
    await expectErrorCode(() => createKnowledgePage(engine, alice, input), "page.already_exists");
  });
});

describe("pages never read pages", () => {
  test("citing a page section as a parent throws page.cyclic_or_nested_page", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "The widget service owns billing state.",
        sourceUri: "https://docs.example.com/widget",
      },
      alice,
    );
    const first = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "widget",
      title: "Widget",
      sections: [
        {
          sectionKey: "billing",
          heading: "Billing",
          body: "The widget service owns billing state.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const pageSectionBeliefId = sectionOf(first, "billing").beliefId;

    const error = await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "widget-ops",
          title: "Widget Ops",
          sections: [
            {
              sectionKey: "summary",
              heading: "Summary",
              body: "Widget ops summarises the widget page.",
              derivedFromIds: [pageSectionBeliefId],
            },
          ],
        }),
      "page.cyclic_or_nested_page",
    );
    expect(error.details).toMatchObject({ parentId: pageSectionBeliefId });

    // The rejected page was never persisted (whole delta validated first).
    await expectErrorCode(
      () => Promise.resolve(loadKnowledgePage(engine, scopeId, "widget-ops")),
      "page.not_found",
    );

    // The same invariant guards a delta on an existing page.
    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "widget", [
          {
            op: "upsert_section",
            sectionKey: "billing",
            heading: "Billing",
            body: "Billing state moved elsewhere.",
            derivedFromIds: [pageSectionBeliefId],
            quotes: [],
          },
        ]),
      "page.cyclic_or_nested_page",
    );
    const unchanged = loadKnowledgePage(engine, scopeId, "widget");
    expect(unchanged.version).toBe(1);
    expect(sectionOf(unchanged, "billing").beliefId).toBe(pageSectionBeliefId);
  });

  test("the page manifest is also not a legal parent", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "Manifest guard evidence.", sourceUri: "https://docs.example.com/m" },
      alice,
    );
    await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "manifest-guard",
      title: "Manifest Guard",
      sections: [
        { sectionKey: "one", heading: "One", body: "First.", derivedFromIds: [evidence.id] },
      ],
    });
    const manifest = engine
      .listBeliefs(scopeId)
      .find((belief) => belief.claimKey === pageClaimKey("manifest-guard"));
    if (!manifest) throw new Error("manifest belief missing");
    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "manifest-reader",
          title: "Manifest Reader",
          sections: [
            {
              sectionKey: "one",
              heading: "One",
              body: "Reads the other page's manifest.",
              derivedFromIds: [manifest.id],
            },
          ],
        }),
      "page.cyclic_or_nested_page",
    );
  });
});

describe("structured deltas never drift untouched sections", () => {
  test("upserting section B leaves section A byte-identical and supersedes B cleanly", async () => {
    const { engine, alice, scopeId } = setup();
    const overviewEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Overview: the platform runs two regions.",
        sourceUri: "https://docs.example.com/overview",
      },
      alice,
    );
    const pricingEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Pricing: seats cost CHF 10 per month.",
        sourceUri: "https://docs.example.com/pricing",
      },
      alice,
    );

    const before = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "ops",
      title: "Ops Handbook",
      sections: [
        {
          sectionKey: "overview",
          heading: "Overview",
          body: "Two regions, one control plane.",
          derivedFromIds: [overviewEvidence.id],
          quotes: [{ evidenceId: overviewEvidence.id, quote: "two regions" }],
          order: 0,
        },
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "Seats cost CHF 10 per month.",
          derivedFromIds: [pricingEvidence.id],
          order: 1,
        },
      ],
    });
    const overviewBefore = sectionOf(before, "overview");
    const pricingBefore = sectionOf(before, "pricing");

    // Re-applying the identical upsert is a zero-churn no-op.
    const idempotent = await applyPageDelta(engine, alice, scopeId, "ops", [
      {
        op: "upsert_section",
        sectionKey: "pricing",
        heading: "Pricing",
        body: "Seats cost CHF 10 per month.",
        derivedFromIds: [pricingEvidence.id],
        quotes: [],
        order: 1,
      },
    ]);
    expect(idempotent.version).toBe(before.version);
    expect(sectionOf(idempotent, "pricing").beliefId).toBe(pricingBefore.beliefId);

    const after = await applyPageDelta(engine, alice, scopeId, "ops", [
      {
        op: "upsert_section",
        sectionKey: "pricing",
        heading: "Pricing (2027)",
        body: "Seats cost CHF 12 per month from 2027.",
        derivedFromIds: [pricingEvidence.id],
        quotes: [],
        order: 1,
      },
    ]);

    const overviewAfter = sectionOf(after, "overview");
    expect(overviewAfter.beliefId).toBe(overviewBefore.beliefId);
    expect(overviewAfter.body).toBe(overviewBefore.body);
    expect(overviewAfter.derivedFromIds).toEqual(overviewBefore.derivedFromIds);
    expect(overviewAfter.quotes).toEqual(overviewBefore.quotes);
    expect(overviewAfter.proofCount).toEqual(overviewBefore.proofCount);
    expect(engine.getBelief(overviewBefore.beliefId)?.standing).not.toBe("superseded");

    const pricingAfter = sectionOf(after, "pricing");
    expect(pricingAfter.beliefId).not.toBe(pricingBefore.beliefId);
    expect(pricingAfter.heading).toBe("Pricing (2027)");
    expect(pricingAfter.body).toBe("Seats cost CHF 12 per month from 2027.");

    const superseded = engine.getBelief(pricingBefore.beliefId);
    expect(superseded?.standing).toBe("superseded");
    expect(superseded?.supersededBy).toBe(pricingAfter.beliefId);
    expect(after.version).toBeGreaterThan(before.version);
  });
});

describe("surgical per-section freshness", () => {
  test("forgetting one evidence record flags only the section that cited it", async () => {
    const { engine, alice, scopeId } = setup();
    const archEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Architecture: one write gateway, one audit chain.",
        sourceUri: "https://docs.example.com/arch",
      },
      alice,
    );
    const slaEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "SLA: 99.9% availability per month.",
        sourceUri: "https://docs.example.com/sla",
      },
      alice,
    );

    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "service",
      title: "Service",
      sections: [
        {
          sectionKey: "architecture",
          heading: "Architecture",
          body: "One write gateway, one audit chain.",
          derivedFromIds: [archEvidence.id],
          order: 0,
        },
        {
          sectionKey: "sla",
          heading: "SLA",
          body: "99.9% availability per month.",
          derivedFromIds: [slaEvidence.id],
          order: 1,
        },
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "One flat rate.",
          derivedFromIds: [archEvidence.id],
          order: 2,
        },
      ],
    });
    const slaBeliefId = sectionOf(created, "sla").beliefId;

    // Forget the evidence behind "sla" only.
    engine.forget(
      {
        scopeId,
        evidenceId: slaEvidence.id,
        reason: "vendor removed the SLA page",
        cryptoShred: false,
      },
      alice,
    );

    const freshness = inspectPageFreshness(engine, scopeId, "service");
    expect(freshness.fresh).toBe(false);
    expect(freshness.staleSections.map((entry) => entry.sectionKey)).toEqual(["sla"]);
    expect(freshness.freshSections).toEqual(["architecture", "pricing"]);
    const stale = freshness.staleSections[0];
    if (!stale) throw new Error("stale section missing");
    expect(stale.reason).toContain(slaEvidence.id);
    expect(stale.affectedIds).toContain(slaEvidence.id);
    expect(stale.affectedIds).toContain(slaBeliefId);

    // The untracked sections kept their exact beliefs and bodies.
    const reloaded = loadKnowledgePage(engine, scopeId, "service");
    expect(sectionKeys(reloaded)).toEqual(["architecture", "pricing"]);
    expect(sectionOf(reloaded, "architecture").beliefId).toBe(
      sectionOf(created, "architecture").beliefId,
    );
    expect(sectionOf(reloaded, "architecture").body).toBe("One write gateway, one audit chain.");
    expect(engine.getBelief(slaBeliefId)?.standing).toBe("retracted");

    // A delta repairs the stale section; the rest still does not drift.
    const repaired = await applyPageDelta(engine, alice, scopeId, "service", [
      {
        op: "upsert_section",
        sectionKey: "sla",
        heading: "SLA",
        body: "99.9% availability, tracked by the status page.",
        derivedFromIds: [archEvidence.id],
        quotes: [],
        order: 1,
      },
    ]);
    expect(sectionKeys(repaired)).toEqual(["architecture", "sla", "pricing"]);
    expect(sectionOf(repaired, "architecture").beliefId).toBe(
      sectionOf(created, "architecture").beliefId,
    );
    const repairedFreshness = inspectPageFreshness(engine, scopeId, "service");
    expect(repairedFreshness.fresh).toBe(true);
    expect(repairedFreshness.freshSections).toEqual(["architecture", "pricing", "sla"]);
  });
});

describe("remove_section and deterministic Markdown", () => {
  test("retracts only the removed section with an explicit reason", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Handbook evidence: regions, seats and escalation.",
        sourceUri: "https://docs.example.com/handbook",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "handbook",
      title: "Handbook",
      sections: [
        {
          sectionKey: "regions",
          heading: "Regions",
          body: "Two regions: EU and US.",
          derivedFromIds: [evidence.id],
          order: 0,
        },
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "Seats cost CHF 10.",
          derivedFromIds: [evidence.id],
          order: 1,
        },
        {
          sectionKey: "escalation",
          heading: "Escalation",
          body: "Page the vendor on-call.",
          derivedFromIds: [evidence.id],
          order: 2,
        },
      ],
    });
    const pricingBeliefId = sectionOf(created, "pricing").beliefId;

    const after = await applyPageDelta(engine, alice, scopeId, "handbook", [
      { op: "remove_section", sectionKey: "pricing", reason: "pricing moved to finance" },
    ]);
    expect(sectionKeys(after)).toEqual(["regions", "escalation"]);
    expect(engine.getBelief(pricingBeliefId)?.standing).toBe("retracted");
    // The retraction is accountable: the explicit reason is the tombstone reason.
    expect(
      engine.writeGateway.tombstoneForValue(scopeId, "Seats cost CHF 10.")?.reason,
    ).toBe(`${REMOVE_SECTION_REASON_PREFIX} pricing moved to finance`);

    const markdown = renderKnowledgePageMarkdown(after);
    expect(markdown).toBe(renderKnowledgePageMarkdown(after));
    expect(markdown).toBe(renderKnowledgePageMarkdown(loadKnowledgePage(engine, scopeId, "handbook")));
    expect(markdown).toContain("# Handbook");
    expect(markdown).toContain("## Regions");
    expect(markdown).toContain("## Escalation");
    expect(markdown).not.toContain("## Pricing");
    expect(markdown).toContain("[proof: 1 principals · 1 evidence roots]");
    expect(markdown).toContain("`handbook` · v2 ·");

    // Removing a section that is not live is an explicit error.
    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "handbook", [
          { op: "remove_section", sectionKey: "pricing", reason: "again" },
        ]),
      "page.section_not_found",
    );
  });

  test("rename_title bumps only the page version, never section beliefs", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Rename guard evidence.",
        sourceUri: "https://docs.example.com/rename",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "renamable",
      title: "Old Title",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Stable body.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const before = sectionOf(created, "one");

    const renamed = await applyPageDelta(engine, alice, scopeId, "renamable", [
      { op: "rename_title", title: "New Title" },
    ]);
    expect(renamed.title).toBe("New Title");
    expect(renamed.version).toBe(created.version + 1);
    expect(sectionOf(renamed, "one").beliefId).toBe(before.beliefId);
    expect(engine.getBelief(before.beliefId)?.standing).not.toBe("superseded");
    expect(renderKnowledgePageMarkdown(renamed)).toContain("# New Title");
  });
});

describe("transitive pages-never-read-pages closure", () => {
  test("a page reached through a non-page bridge belief is rejected", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Page one core evidence: the gateway signs every write.",
        sourceUri: "https://docs.example.com/page-one",
      },
      alice,
    );
    const pageOne = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "page-one",
      title: "Page One",
      sections: [
        {
          sectionKey: "core",
          heading: "Core",
          body: "The gateway signs every write.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const pageSectionBeliefId = sectionOf(pageOne, "core").beliefId;

    // A perfectly ordinary, non-page belief derived from the page section.
    const bridge = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.core-summary",
        content: "Bridge summary of page one.",
        derivedFrom: [pageSectionBeliefId],
      },
      alice,
    );

    const before = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => (belief.metadata?.["pageSlug"] as string | undefined) === "page-two")
      .length;
    expect(before).toBe(0);

    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "page-two",
          title: "Page Two",
          sections: [
            {
              sectionKey: "core",
              heading: "Core",
              body: "Page two core cites the bridge.",
              derivedFromIds: [bridge.id],
            },
          ],
        }),
      "page.cyclic_or_nested_page",
    );
    expect(
      engine
        .listBeliefs(scopeId, true)
        .filter((belief) => (belief.metadata?.["pageSlug"] as string | undefined) === "page-two"),
    ).toHaveLength(0);
  });

  test("a delta that reaches a page through a bridge is rejected and leaves no trace", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Base evidence for bridge-guarded delta.",
        sourceUri: "https://docs.example.com/bridge-delta",
      },
      alice,
    );
    const pageOne = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "bridge-source",
      title: "Bridge Source",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Source section.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const bridge = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.delta-summary",
        content: "Bridge for the delta.",
        derivedFrom: [sectionOf(pageOne, "one").beliefId],
      },
      alice,
    );
    const target = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "bridge-target",
      title: "Bridge Target",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Target original body.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const targetBeliefId = sectionOf(target, "one").beliefId;

    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "bridge-target", [
          {
            op: "upsert_section",
            sectionKey: "one",
            heading: "One",
            body: "Target rewritten through the bridge.",
            derivedFromIds: [bridge.id],
            quotes: [],
          },
        ]),
      "page.cyclic_or_nested_page",
    );
    const after = loadKnowledgePage(engine, scopeId, "bridge-target");
    expect(after.version).toBe(target.version);
    expect(sectionOf(after, "one").beliefId).toBe(targetBeliefId);
    expect(sectionOf(after, "one").body).toBe("Target original body.");
  });
});

describe("remove_section after a metadata-only upsert", () => {
  test("retracts every live belief for the section and reads as absent, not stale", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Flat rate evidence for metadata refresh.",
        sourceUri: "https://docs.example.com/metadata-refresh",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "metadata-refresh",
      title: "Metadata Refresh",
      sections: [
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "Flat rate for every seat.",
          derivedFromIds: [evidence.id],
        },
      ],
    });

    // Heading-only change: same body, so the module mints a second live row.
    const refreshed = await applyPageDelta(engine, alice, scopeId, "metadata-refresh", [
      {
        op: "upsert_section",
        sectionKey: "pricing",
        heading: "Pricing (2027)",
        body: "Flat rate for every seat.",
        derivedFromIds: [evidence.id],
        quotes: [],
      },
    ]);
    expect(sectionOf(refreshed, "pricing").heading).toBe("Pricing (2027)");
    expect(sectionOf(refreshed, "pricing").beliefId).not.toBe(
      sectionOf(created, "pricing").beliefId,
    );
    const claimKey = sectionClaimKey("metadata-refresh", "pricing");
    expect(
      engine.listBeliefs(scopeId).filter((belief) => belief.claimKey === claimKey).length,
    ).toBeGreaterThan(1);

    const removed = await applyPageDelta(engine, alice, scopeId, "metadata-refresh", [
      { op: "remove_section", sectionKey: "pricing", reason: "pricing retired" },
    ]);
    expect(removed.sections).toHaveLength(0);
    expect(engine.listBeliefs(scopeId).filter((belief) => belief.claimKey === claimKey)).toHaveLength(
      0,
    );
    expect(loadKnowledgePage(engine, scopeId, "metadata-refresh").sections).toHaveLength(0);

    // An intentional removal is absent, never stale.
    const freshness = inspectPageFreshness(engine, scopeId, "metadata-refresh");
    expect(freshness.fresh).toBe(true);
    expect(freshness.staleSections).toEqual([]);
    expect(freshness.freshSections).toEqual([]);
  });

  test("surviving sections stay fresh after a sibling is intentionally removed", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Shared evidence for removal freshness.",
        sourceUri: "https://docs.example.com/removal-freshness",
      },
      alice,
    );
    await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "removal-freshness",
      title: "Removal Freshness",
      sections: [
        {
          sectionKey: "regions",
          heading: "Regions",
          body: "Two regions.",
          derivedFromIds: [evidence.id],
          order: 0,
        },
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "One flat rate.",
          derivedFromIds: [evidence.id],
          order: 1,
        },
      ],
    });
    await applyPageDelta(engine, alice, scopeId, "removal-freshness", [
      { op: "remove_section", sectionKey: "pricing", reason: "moved to finance" },
    ]);
    const freshness = inspectPageFreshness(engine, scopeId, "removal-freshness");
    expect(freshness.fresh).toBe(true);
    expect(freshness.staleSections).toEqual([]);
    expect(freshness.freshSections).toEqual(["regions"]);
  });
});

describe("atomic pre-write validation", () => {
  test("a create with one cross-scope section writes zero rows", async () => {
    const { engine, alice, scopeId } = setup();
    const otherScope = engine.createScope({ name: "other scope", kind: "private" }, alice);
    const ownEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Own-scope evidence for the atomic create.",
        sourceUri: "https://docs.example.com/atomic-own",
      },
      alice,
    );
    const foreignEvidence = await engine.recordEvidence(
      {
        scopeId: otherScope.id,
        content: "Foreign-scope evidence for the atomic create.",
        sourceUri: "https://other.example.com/atomic-foreign",
      },
      alice,
    );
    const before = engine.listBeliefs(scopeId, true).length;

    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "atomic-create",
          title: "Atomic Create",
          sections: [
            {
              sectionKey: "a",
              heading: "A",
              body: "Valid section A.",
              derivedFromIds: [ownEvidence.id],
            },
            {
              sectionKey: "b",
              heading: "B",
              body: "Invalid section B.",
              derivedFromIds: [foreignEvidence.id],
            },
          ],
        }),
      "page.parent_cross_scope",
    );
    expect(engine.listBeliefs(scopeId, true).length).toBe(before);
    expect(
      engine
        .listBeliefs(scopeId, true)
        .filter((belief) => (belief.metadata?.["pageSlug"] as string | undefined) === "atomic-create"),
    ).toHaveLength(0);
    await expectErrorCode(
      () => Promise.resolve(loadKnowledgePage(engine, scopeId, "atomic-create")),
      "page.not_found",
    );
  });

  test("a delta with a valid upsert and a missing removal changes nothing", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Atomic delta evidence.",
        sourceUri: "https://docs.example.com/atomic-delta",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "atomic-delta",
      title: "Atomic Delta",
      sections: [
        {
          sectionKey: "a",
          heading: "A",
          body: "Original section A.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const original = sectionOf(created, "a");
    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "atomic-delta", [
          {
            op: "upsert_section",
            sectionKey: "a",
            heading: "A",
            body: "Rewritten section A.",
            derivedFromIds: [evidence.id],
            quotes: [],
          },
          { op: "remove_section", sectionKey: "missing", reason: "does not exist" },
        ]),
      "page.section_not_found",
    );
    const after = loadKnowledgePage(engine, scopeId, "atomic-delta");
    expect(after.version).toBe(created.version);
    expect(sectionOf(after, "a").beliefId).toBe(original.beliefId);
    expect(sectionOf(after, "a").body).toBe("Original section A.");
  });

  test("duplicate section keys in a delta are rejected before any write", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Duplicate delta evidence.",
        sourceUri: "https://docs.example.com/duplicate-delta",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "duplicate-delta",
      title: "Duplicate Delta",
      sections: [
        {
          sectionKey: "a",
          heading: "A",
          body: "Original section A.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const original = sectionOf(created, "a");
    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "duplicate-delta", [
          {
            op: "upsert_section",
            sectionKey: "a",
            heading: "A",
            body: "First rewrite.",
            derivedFromIds: [evidence.id],
            quotes: [],
          },
          {
            op: "upsert_section",
            sectionKey: "a",
            heading: "A",
            body: "Second rewrite.",
            derivedFromIds: [evidence.id],
            quotes: [],
          },
        ]),
      "page.duplicate_section",
    );
    const after = loadKnowledgePage(engine, scopeId, "duplicate-delta");
    expect(after.version).toBe(created.version);
    expect(sectionOf(after, "a").beliefId).toBe(original.beliefId);
  });

  test("duplicate normalized section keys in a create are rejected with zero writes", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Duplicate create evidence.",
        sourceUri: "https://docs.example.com/duplicate-create",
      },
      alice,
    );
    const before = engine.listBeliefs(scopeId, true).length;
    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "duplicate-create",
          title: "Duplicate Create",
          sections: [
            {
              sectionKey: "a",
              heading: "A",
              body: "First A.",
              derivedFromIds: [evidence.id],
            },
            {
              sectionKey: "a",
              heading: "A again",
              body: "Second A.",
              derivedFromIds: [evidence.id],
            },
          ],
        }),
      "page.duplicate_section",
    );
    expect(engine.listBeliefs(scopeId, true).length).toBe(before);
  });
});

describe("recursive proof count for belief parents", () => {
  test("citing a corroborated belief reports the evidence roots behind it", async () => {
    const { engine, alice, scopeId } = setup();
    const first = await engine.recordEvidence(
      {
        scopeId,
        content: "Corroborating record one: vendor SLA is 99.9%.",
        sourceUri: "https://docs.example.com/sla-one",
      },
      alice,
    );
    const second = await engine.recordEvidence(
      {
        scopeId,
        content: "Corroborating record two: vendor SLA is 99.9%.",
        sourceUri: "https://wiki.example.org/sla-two",
      },
      alice,
    );
    const corroborated = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "vendor.sla.value",
        content: "The vendor SLA is 99.9%.",
        derivedFrom: [first.id, second.id],
      },
      alice,
    );
    const page = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "recursive-proof",
      title: "Recursive Proof",
      sections: [
        {
          sectionKey: "sla",
          heading: "SLA",
          body: "The vendor SLA is 99.9%.",
          derivedFromIds: [corroborated.id],
        },
      ],
    });
    const section = sectionOf(page, "sla");
    expect(section.derivedFromIds).toEqual([corroborated.id]);
    expect(section.proofCount.distinctEvidenceRoots).toBe(2);
    expect(section.proofCount.distinctSources).toBe(2);
    expect(section.proofCount.distinctPrincipals).toBe(1);
  });
});

describe("edge cases", () => {
  test("rejects an empty sections list and an empty slug", async () => {
    const { engine, alice, scopeId } = setup();
    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "empty-page",
          title: "Empty Page",
          sections: [],
        }),
      "page.no_sections",
    );
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Edge-case evidence.",
        sourceUri: "https://docs.example.com/edge",
      },
      alice,
    );
    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "",
          title: "No Slug",
          sections: [
            { sectionKey: "a", heading: "A", body: "A body.", derivedFromIds: [evidence.id] },
          ],
        }),
      "page.invalid_slug",
    );
  });

  test("rejects an unverified quote with zero partial writes", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "The actual sentence in the evidence.",
        sourceUri: "https://docs.example.com/quote",
      },
      alice,
    );
    const before = engine.listBeliefs(scopeId, true).length;
    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "quote-page",
          title: "Quote Page",
          sections: [
            {
              sectionKey: "a",
              heading: "A",
              body: "A quoted body.",
              derivedFromIds: [evidence.id],
              quotes: [{ evidenceId: evidence.id, quote: "a sentence that is not there" }],
            },
          ],
        }),
      "page.quote_unverified",
    );
    expect(engine.listBeliefs(scopeId, true).length).toBe(before);

    // And the same check on a delta leaves the section untouched.
    const page = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "quote-page",
      title: "Quote Page",
      sections: [
        {
          sectionKey: "a",
          heading: "A",
          body: "A quoted body.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const original = sectionOf(page, "a");
    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "quote-page", [
          {
            op: "upsert_section",
            sectionKey: "a",
            heading: "A",
            body: "A rewritten body.",
            derivedFromIds: [evidence.id],
            quotes: [{ evidenceId: evidence.id, quote: "a sentence that is not there" }],
          },
        ]),
      "page.quote_unverified",
    );
    const after = loadKnowledgePage(engine, scopeId, "quote-page");
    expect(after.version).toBe(page.version);
    expect(sectionOf(after, "a").beliefId).toBe(original.beliefId);
  });

  test("rejects a quote pinned to evidence that is not a parent", async () => {
    const { engine, alice, scopeId } = setup();
    const parent = await engine.recordEvidence(
      {
        scopeId,
        content: "Parent evidence with a quoteable sentence.",
        sourceUri: "https://docs.example.com/parent",
      },
      alice,
    );
    const other = await engine.recordEvidence(
      {
        scopeId,
        content: "Another record, also quoteable.",
        sourceUri: "https://docs.example.com/other",
      },
      alice,
    );
    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "quote-parent-page",
          title: "Quote Parent Page",
          sections: [
            {
              sectionKey: "a",
              heading: "A",
              body: "A body.",
              derivedFromIds: [parent.id],
              quotes: [{ evidenceId: other.id, quote: "also quoteable" }],
            },
          ],
        }),
      "page.quote_not_a_parent",
    );
  });
});

describe("canonical evidence roots", () => {
  test("same-host URLs and same-URI retry records count as one root", async () => {
    const { engine, alice, bob, scopeId } = setup();
    const first = await engine.recordEvidence(
      {
        scopeId,
        content: "Vendor SLA page A: 99.9% availability.",
        sourceUri: "https://docs.example.com/a",
      },
      alice,
    );
    const second = await engine.recordEvidence(
      {
        scopeId,
        content: "Vendor SLA page B: monthly measurement window.",
        sourceUri: "https://docs.example.com/b",
      },
      alice,
    );
    // A retry of the same URI by a second principal is a new evidence row but
    // still the same canonical root.
    const retry = await engine.recordEvidence(
      {
        scopeId,
        content: "Vendor SLA page A: 99.9% availability.",
        sourceUri: "https://docs.example.com/a",
      },
      bob,
    );
    expect(new Set([first.id, second.id, retry.id]).size).toBe(3);

    const page = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "canonical-roots",
      title: "Canonical Roots",
      sections: [
        {
          sectionKey: "sla",
          heading: "SLA",
          body: "The vendor SLA is 99.9%.",
          derivedFromIds: [first.id, second.id, retry.id],
        },
      ],
    });
    const section = sectionOf(page, "sla");
    expect(section.proofCount.distinctEvidenceRoots).toBe(1);
    expect(section.proofCount.distinctSources).toBe(2);
    expect(section.proofCount.distinctPrincipals).toBe(2);
  });

  test("github repos collapse to owner/repo and uploads stay their own root", async () => {
    const { engine, alice, scopeId } = setup();
    const repoA = await engine.recordEvidence(
      {
        scopeId,
        content: "Repo file A.",
        sourceUri: "github://acme/docs/a.md",
      },
      alice,
    );
    const repoB = await engine.recordEvidence(
      {
        scopeId,
        content: "Repo file B.",
        sourceUri: "github://acme/docs/b.md",
      },
      alice,
    );
    const uploadOne = await engine.recordEvidence(
      {
        scopeId,
        content: "Uploaded contract one.",
        sourceUri: "upload://contract-one.pdf",
      },
      alice,
    );
    const uploadTwo = await engine.recordEvidence(
      {
        scopeId,
        content: "Uploaded contract two.",
        sourceUri: "upload://contract-two.pdf",
      },
      alice,
    );
    const page = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "scheme-roots",
      title: "Scheme Roots",
      sections: [
        {
          sectionKey: "repo",
          heading: "Repo",
          body: "Two files in one repo.",
          derivedFromIds: [repoA.id, repoB.id],
        },
        {
          sectionKey: "uploads",
          heading: "Uploads",
          body: "Two distinct uploads.",
          derivedFromIds: [uploadOne.id, uploadTwo.id],
        },
      ],
    });
    expect(sectionOf(page, "repo").proofCount.distinctEvidenceRoots).toBe(1);
    expect(sectionOf(page, "uploads").proofCount.distinctEvidenceRoots).toBe(2);
    expect(sectionOf(page, "uploads").proofCount.distinctSources).toBe(2);
  });
});

describe("pre-write tombstone validation", () => {
  test("a create with a tombstoned section body writes zero rows", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Tombstone pre-write evidence.",
        sourceUri: "https://docs.example.com/tombstone-create",
      },
      alice,
    );
    const blockedBody = "Poisoned section body.";
    engine.forget({ scopeId, value: blockedBody, reason: "poisoned value" }, alice);
    const before = engine.listBeliefs(scopeId, true).length;

    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "tombstone-create",
          title: "Tombstone Create",
          sections: [
            {
              sectionKey: "a",
              heading: "A",
              body: "A perfectly clean body.",
              derivedFromIds: [evidence.id],
            },
            {
              sectionKey: "b",
              heading: "B",
              body: blockedBody,
              derivedFromIds: [evidence.id],
            },
          ],
        }),
      "tombstone_blocked",
    );
    expect(engine.listBeliefs(scopeId, true).length).toBe(before);
    expect(
      engine
        .listBeliefs(scopeId, true)
        .filter((belief) => (belief.metadata?.["pageSlug"] as string | undefined) === "tombstone-create"),
    ).toHaveLength(0);
  });

  test("a delta with a tombstoned upsert leaves the earlier upsert unwritten", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Tombstone delta evidence.",
        sourceUri: "https://docs.example.com/tombstone-delta",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "tombstone-delta",
      title: "Tombstone Delta",
      sections: [
        {
          sectionKey: "a",
          heading: "A",
          body: "Original A body.",
          derivedFromIds: [evidence.id],
          order: 0,
        },
        {
          sectionKey: "b",
          heading: "B",
          body: "Original B body.",
          derivedFromIds: [evidence.id],
          order: 1,
        },
      ],
    });
    engine.forget({ scopeId, value: "Poisoned B body.", reason: "poisoned value" }, alice);
    const originalA = sectionOf(created, "a");

    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "tombstone-delta", [
          {
            op: "upsert_section",
            sectionKey: "a",
            heading: "A",
            body: "Rewritten A body.",
            derivedFromIds: [evidence.id],
            quotes: [],
          },
          {
            op: "upsert_section",
            sectionKey: "b",
            heading: "B",
            body: "Poisoned B body.",
            derivedFromIds: [evidence.id],
            quotes: [],
          },
        ]),
      "tombstone_blocked",
    );
    const after = loadKnowledgePage(engine, scopeId, "tombstone-delta");
    expect(after.version).toBe(created.version);
    expect(sectionOf(after, "a").beliefId).toBe(originalA.beliefId);
    expect(sectionOf(after, "a").body).toBe("Original A body.");
  });
});

describe("live freshness catches deep ancestry changes", () => {
  test("a transitively superseded ancestor flags the section stale", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Transitive supersede evidence.",
        sourceUri: "https://docs.example.com/transitive-supersede",
      },
      alice,
    );
    const inner = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.inner",
        content: "Inner bridge v1.",
        derivedFrom: [evidence.id],
      },
      alice,
    );
    const outer = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.outer",
        content: "Outer bridge v1.",
        derivedFrom: [inner.id],
      },
      alice,
    );
    const page = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "transitive-supersede",
      title: "Transitive Supersede",
      sections: [
        {
          sectionKey: "sla",
          heading: "SLA",
          body: "SLA derived through two bridges.",
          derivedFromIds: [outer.id],
        },
      ],
    });
    expect(inspectPageFreshness(engine, scopeId, "transitive-supersede").fresh).toBe(true);

    await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.inner",
        content: "Inner bridge v2.",
        derivedFrom: [evidence.id],
        operation: "supersede",
        validAt: NOW + 1,
      },
      alice,
    );
    expect(engine.getBelief(inner.id)?.standing).toBe("superseded");

    const freshness = inspectPageFreshness(engine, scopeId, "transitive-supersede");
    expect(freshness.fresh).toBe(false);
    const stale = freshness.staleSections.find((entry) => entry.sectionKey === "sla");
    if (!stale) throw new Error("stale section missing");
    expect(stale.reason).toContain(inner.id);
    expect(stale.reason).toContain("superseded");
    expect(stale.affectedIds).toContain(inner.id);
    expect(sectionOf(page, "sla").beliefId).toBeDefined();
  });

  test("a post-hoc bridge that adds a page ancestor flags nested_page_ancestor", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Post-hoc bridge evidence.",
        sourceUri: "https://docs.example.com/posthoc",
      },
      alice,
    );
    const sourcePage = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "posthoc-source",
      title: "Posthoc Source",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Source page section.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const pageSectionBeliefId = sectionOf(sourcePage, "one").beliefId;
    const bridge = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.posthoc",
        content: "Post-hoc bridge.",
        derivedFrom: [evidence.id],
      },
      alice,
    );
    await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "posthoc-target",
      title: "Posthoc Target",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Target section through the bridge.",
          derivedFromIds: [bridge.id],
        },
      ],
    });
    expect(inspectPageFreshness(engine, scopeId, "posthoc-target").fresh).toBe(true);

    // Re-asserting the bridge with the page section as a parent is an
    // idempotent support merge: the live why() closure now reaches a page.
    await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "bridge.posthoc",
        content: "Post-hoc bridge.",
        derivedFrom: [pageSectionBeliefId],
      },
      alice,
    );

    const freshness = inspectPageFreshness(engine, scopeId, "posthoc-target");
    expect(freshness.fresh).toBe(false);
    const stale = freshness.staleSections.find((entry) => entry.sectionKey === "one");
    if (!stale) throw new Error("stale section missing");
    expect(stale.reason).toContain("nested_page_ancestor");
    expect(stale.affectedIds).toContain(pageSectionBeliefId);
  });
});

describe("URI-less evidence roots", () => {
  test("sibling agents in the same sourceClass share one root", async () => {
    const { engine, alice, agentA1, agentA2, scopeId } = setup();
    const first = await engine.recordEvidence(
      { scopeId, content: "URI-less note one.", sourceClass: "chat" },
      agentA1,
    );
    const second = await engine.recordEvidence(
      { scopeId, content: "URI-less note two.", sourceClass: "chat" },
      agentA2,
    );
    expect(first.id).not.toBe(second.id);
    expect(first.sourceUri).toBeUndefined();
    expect(second.sourceUri).toBeUndefined();

    const page = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "uri-less",
      title: "URI-less",
      sections: [
        {
          sectionKey: "notes",
          heading: "Notes",
          body: "Both notes come from the same URI-less class.",
          derivedFromIds: [first.id, second.id],
        },
      ],
    });
    const section = sectionOf(page, "notes");
    expect(section.proofCount.distinctEvidenceRoots).toBe(1);
    expect(section.proofCount.distinctSources).toBe(0);
    expect(section.proofCount.distinctPrincipals).toBe(1);
  });
});

describe("manifest tombstone pre-write validation", () => {
  test("a tombstoned manifest content blocks create before any section is written", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Manifest poison evidence.",
        sourceUri: "https://docs.example.com/manifest-poison",
      },
      alice,
    );
    const title = "Manifest Poisoned";
    engine.forget(
      {
        scopeId,
        value: `page manifest-poisoned — v1: ${title}`,
        reason: "poisoned manifest",
      },
      alice,
    );
    const before = engine.listBeliefs(scopeId, true).length;

    await expectErrorCode(
      () =>
        createKnowledgePage(engine, alice, {
          scopeId,
          slug: "manifest-poisoned",
          title,
          sections: [
            {
              sectionKey: "one",
              heading: "One",
              body: "A perfectly clean section body.",
              derivedFromIds: [evidence.id],
            },
          ],
        }),
      "tombstone_blocked",
    );
    expect(engine.listBeliefs(scopeId, true).length).toBe(before);
    expect(
      engine
        .listBeliefs(scopeId, true)
        .filter((belief) => (belief.metadata?.["pageSlug"] as string | undefined) === "manifest-poisoned"),
    ).toHaveLength(0);
  });

  test("a tombstoned planned manifest blocks a delta before any section write", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Manifest delta poison evidence.",
        sourceUri: "https://docs.example.com/manifest-delta-poison",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "manifest-delta-poison",
      title: "Manifest Delta Poison",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Original section body.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    const original = sectionOf(created, "one");
    // The next delta would write manifest v2 with this exact content.
    engine.forget(
      {
        scopeId,
        value: "page manifest-delta-poison — v2: Manifest Delta Poison",
        reason: "poisoned manifest revision",
      },
      alice,
    );

    await expectErrorCode(
      () =>
        applyPageDelta(engine, alice, scopeId, "manifest-delta-poison", [
          {
            op: "upsert_section",
            sectionKey: "one",
            heading: "One",
            body: "A genuinely rewritten body.",
            derivedFromIds: [evidence.id],
            quotes: [],
          },
        ]),
      "tombstone_blocked",
    );
    const after = loadKnowledgePage(engine, scopeId, "manifest-delta-poison");
    expect(after.version).toBe(created.version);
    expect(sectionOf(after, "one").beliefId).toBe(original.beliefId);
    expect(sectionOf(after, "one").body).toBe("Original section body.");
  });

  test("an identical no-op upsert succeeds even when the live body is tombstoned", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "No-op tombstone evidence.",
        sourceUri: "https://docs.example.com/noop-tombstone",
      },
      alice,
    );
    const created = await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "noop-tombstone",
      title: "No-op Tombstone",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Stable section body.",
          derivedFromIds: [evidence.id],
          order: 0,
        },
      ],
    });
    const original = sectionOf(created, "one");
    // A post-hoc value tombstone on the *live* body: no write is needed, so
    // the no-op upsert must not be rejected.
    engine.forget({ scopeId, value: "Stable section body.", reason: "post-hoc tombstone" }, alice);

    const after = await applyPageDelta(engine, alice, scopeId, "noop-tombstone", [
      {
        op: "upsert_section",
        sectionKey: "one",
        heading: "One",
        body: "Stable section body.",
        derivedFromIds: [evidence.id],
        quotes: [],
        order: 0,
      },
    ]);
    expect(after.version).toBe(created.version);
    expect(sectionOf(after, "one").beliefId).toBe(original.beliefId);
    expect(sectionOf(after, "one").body).toBe("Stable section body.");
  });
});

describe("deep ancestry beyond buildWhy depth", () => {
  test("a superseded ancestor at depth 10 still flags the section stale", async () => {
    const { engine, alice, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Deep chain evidence.",
        sourceUri: "https://docs.example.com/deep-chain",
      },
      alice,
    );
    const chain: Array<{ id: string }> = [];
    let previousId: string | undefined;
    for (let level = 0; level <= 10; level += 1) {
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "summary",
          claimKey: `chain.level-${level}`,
          content: `Chain level ${level}.`,
          derivedFrom: [previousId ?? evidence.id],
        },
        alice,
      );
      chain.push({ id: belief.id });
      previousId = belief.id;
    }
    const deepest = chain[0];
    if (!deepest) throw new Error("chain is empty");
    const outermost = chain[10];
    if (!outermost) throw new Error("chain is short");

    await createKnowledgePage(engine, alice, {
      scopeId,
      slug: "deep-chain",
      title: "Deep Chain",
      sections: [
        {
          sectionKey: "one",
          heading: "One",
          body: "Section behind an eleven-belief chain.",
          derivedFromIds: [outermost.id],
        },
      ],
    });
    expect(inspectPageFreshness(engine, scopeId, "deep-chain").fresh).toBe(true);

    await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "chain.level-0",
        content: "Chain level 0 v2.",
        derivedFrom: [evidence.id],
        operation: "supersede",
        validAt: NOW + 1,
      },
      alice,
    );
    expect(engine.getBelief(deepest.id)?.standing).toBe("superseded");

    const freshness = inspectPageFreshness(engine, scopeId, "deep-chain");
    expect(freshness.fresh).toBe(false);
    const stale = freshness.staleSections.find((entry) => entry.sectionKey === "one");
    if (!stale) throw new Error("stale section missing");
    expect(stale.reason).toContain(deepest.id);
    expect(stale.reason).toContain("superseded");
    expect(stale.affectedIds).toContain(deepest.id);
  });
});
