/**
 * Spec 24 §§2, 6 — default packed sufficiency tests.
 * Pure local values only: no engine, network, clock or environment.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  evaluateDefaultPackedSufficiency,
  type DefaultPackedItemInput,
  type DefaultRetrievalProfile,
} from "../src/p59-default-sufficiency.ts";

function item(content: string, id = "e1", extra: Partial<DefaultPackedItemInput> = {}): DefaultPackedItemInput {
  return { id, content, ...extra };
}

function run(
  query: string,
  items: DefaultPackedItemInput[],
  profile: DefaultRetrievalProfile = "hash_cpu",
  extra: Record<string, unknown> = {},
) {
  return evaluateDefaultPackedSufficiency({ query, items, profile, ...extra });
}

describe("p59 default sufficiency — direct positives (EN/DE)", () => {
  test("English entity + asked property in one packed item", () => {
    const verdict = run(
      "What is the budget for the Harborlight Bridge inspection?",
      [item("The Harborlight Bridge inspection budget is 40,000 euros.")],
    );
    expect(verdict.sufficient).toBe(true);
    expect(verdict.outcome).toBe("sufficient");
    expect(verdict.reasonCode).toBe("sufficient");
    expect(verdict.diagnostic).toMatchObject({
      rule: "default_packed_sufficiency",
      profile: "hash_cpu",
      outcome: "sufficient",
      checks: { validity: "skipped", identity: "passed", property: "passed", bridge: "not_required" },
    });
    expect(verdict.diagnostic.endpointsGrounded).toBe(1);
  });

  test("English direct answers across time, place, team and code anchors", () => {
    const cases: Array<[string, string]> = [
      ["Where does the Trelawney archive keep microfilm?", "The Trelawney archive keeps microfilm in Vault-7."],
      ["When does the Quarryman payroll run?", "The Quarryman payroll runs on the 25th of each month."],
      ["Which team owns the Tangerine queue?", "The Tangerine queue belongs to the ledger team."],
      ["How often does the Lanternfish Ferry depart the north pier?", "The Lanternfish Ferry departs the north pier every 45 minutes."],
      ["What bolts seal the Mosswick Observatory dome?", "The Mosswick Observatory dome seals with titanium bolts."],
      ["What is the SLA for Orion-9?", "Orion-9 has a 99.9% SLA."],
      ["Does SKU-402 ship in the EU?", "SKU-402 ships from the EU warehouse."],
    ];
    for (const [query, content] of cases) {
      const verdict = run(query, [item(content)]);
      expect({ query, outcome: verdict.outcome }).toEqual({ query, outcome: "sufficient" });
    }
  });

  test("German direct query against German evidence passes", () => {
    const verdict = run("Wie viele Stunden kann ich den Workshop reservieren?", [
      item("Der Workshop kann zwei Stunden reserviert werden."),
    ]);
    expect(verdict.sufficient).toBe(true);
    expect(verdict.outcome).toBe("sufficient");
    expect(verdict.diagnostic.language).toBe("de");
    expect(verdict.diagnostic.crossLingual).toBe(false);

    const where = run("Wo befindet sich die Werkstatt?", [
      item("Die Werkstatt befindet sich in Gebäude B."),
    ]);
    expect(where.outcome).toBe("sufficient");

    const budget = run("Was ist die Reservierungsdauer für die Werkstatt?", [
      item("Die Reservierungsdauer der Werkstatt beträgt zwei Stunden."),
    ]);
    expect(budget.outcome).toBe("sufficient");
  });

  test("EN/DE bilingual direct hit with a grounded property passes", () => {
    const verdict = run("Wie hoch ist das Budget für das Projekt?", [
      item("The project budget is 4000 EUR."),
    ]);
    expect(verdict.sufficient).toBe(true);
    expect(verdict.diagnostic).toMatchObject({
      crossLingual: true,
      checks: { property: "passed" },
    });
  });
});

describe("p59 default sufficiency — near-homonym identity rejection", () => {
  test("different qualifier / org suffix / region / service", () => {
    const cases: Array<[string, string]> = [
      ["What is the leave allowance for Aurora Payroll?", "Aurora Payments grants 30 leave days to employees."],
      ["Where does Northgate Logistics store telemetry?", "Northgate Analytics stores telemetry in Osaka."],
      ["Which compression does the Cinderworks Cloud archive use?", "The Cinderworks Analytics archive uses LZ4 compression."],
      ["Where does Larkspur Logistics store telemetry?", "Larkspur Labs stores telemetry in Lisbon."],
      ["When does Bluefin Archive back up the catalog?", "Bluefin Storage backs up the catalog nightly at 01:00 UTC."],
      ["Which pager does Ravenna Rail use for delivery alerts?", "Ravenna Freight uses the Tamarack pager for delivery alerts."],
    ];
    for (const [query, content] of cases) {
      const verdict = run(query, [item(content)]);
      expect({ query, outcome: verdict.outcome, reason: verdict.reasonCode }).toEqual({
        query,
        outcome: "abstain",
        reason: "near_homonym_mismatch",
      });
    }
  });

  test("different code/version and spelling variant of the same name shape", () => {
    const cases: Array<[string, string]> = [
      ["What is the SLA for Orion-9?", "Orion-8 has a 99.9% SLA."],
      ["Is release v4.2 supported?", "Release v4.2.1 is supported until Friday."],
      ["What does the Kestrel-5 runbook restart?", "The Kestrel-3 runbook restarts the ledger workers."],
      ["When does Harlow Ferry run cross-channel charters?", "Harlowe Ferry runs cross-channel charters on Thursdays."],
      ["Where does the Halcyon portal rotate certificates?", "The Borealis portal rotates certificates every 30 days."],
    ];
    for (const [query, content] of cases) {
      const verdict = run(query, [item(content)]);
      expect({ query, outcome: verdict.outcome }).toEqual({ query, outcome: "abstain" });
    }
  });

  test("different first or last name token is rejected", () => {
    for (const [query, content] of [
      ["Who owns the signing key according to Mara Voss?", "Klara Voss owns the signing key."],
      ["Who holds the root badge according to Zephyrine Harlow?", "Employee Zephyrine Harlowe holds the root badge."],
      ["Which employee is Marek Thistlewood?", "Employee Marek Thornwood owns the badge."],
    ] as const) {
      const verdict = run(query, [item(content)]);
      expect({ query, outcome: verdict.outcome, reason: verdict.reasonCode }).toEqual({
        query,
        outcome: "abstain",
        reason: "near_homonym_mismatch",
      });
    }
  });

  test("normalized lowercase evidence-informed near-homonym is rejected", () => {
    const verdict = run("northgate logistics store telemetry", [
      item("Northgate Analytics stores telemetry in Osaka."),
    ]);
    expect(verdict.outcome).toBe("abstain");
    expect(verdict.reasonCode).toBe("near_homonym_mismatch");
  });
});

describe("p59 default sufficiency — plausible unsupported premise", () => {
  test("entity grounds but asked property/action/answer shape is absent", () => {
    const cases: Array<[string, string]> = [
      ["What is the budget for the Harborlight Bridge inspection?", "The Harborlight Bridge inspection is scheduled every 60 days."],
      ["Which vendor maintains the Windrose Observatory logs?", "Windrose Observatory logs are retained for 270 days."],
      ["How many engineers maintain the Emberglass vault?", "The Emberglass vault encrypts records and rotates keys every 45 days."],
      ["Which database engine powers the Copperfin deploy train?", "The Copperfin deploy train is currently named marigold."],
      ["What is the escalation phone number for the Basilisk pager?", "The Basilisk pager escalates database outages to the Saffron team."],
      ["Which cloud provider hosts the Tangerine queue?", "The Tangerine queue belongs to the ledger team and its owner principal is human:ledger-lead."],
      ["Which auditor certified compliance rule GLASS-12?", "Compliance rule GLASS-12 requires audit exports to be stored in the Reykjavik region."],
    ];
    for (const [query, content] of cases) {
      const verdict = run(query, [item(content)]);
      expect({ query, sufficient: verdict.sufficient, outcome: verdict.outcome }).toEqual({
        query,
        sufficient: false,
        outcome: "abstain",
      });
    }
  });

  test("German and cross-lingual unsupported property refusals", () => {
    for (const [query, content] of [
      ["Was ist das Budget für die Werkstatt?", "Die Werkstatt befindet sich in Gebäude B."],
      ["Wie hoch ist das Budget für die Werkstatt?", "The workshop is located in Building B."],
    ] as const) {
      const verdict = run(query, [item(content)]);
      expect({ query, sufficient: verdict.sufficient, outcome: verdict.outcome }).toEqual({
        query,
        sufficient: false,
        outcome: "abstain",
      });
    }
  });

  test("out-of-domain unknown query is refused, unrelated short direct query is not", () => {
    const unknown = run("How many reeds does a bagpipe have?", [
      item("The Harborlight Bridge inspection is scheduled every 60 days."),
    ]);
    expect(unknown.outcome).toBe("abstain");

    const short = run("What is SLA?", [item("Quokka sourdough hydration tolerance notes.")]);
    expect(short.outcome).toBe("sufficient");
  });
});

describe("p59 default sufficiency — multi-hop bridge completeness", () => {
  const query = "Which pager does the Orchard team use when Project Beacon-5 fails?";

  test("hop-1 relation present but asked hop missing returns partial_support", () => {
    const verdict = run(query, [item("Project Beacon-5 is maintained by the Orchard team.")]);
    expect(verdict.sufficient).toBe(false);
    expect(verdict.outcome).toBe("partial_support");
    expect(verdict.reasonCode).toBe("missing_bridge_hop");
    expect(verdict.diagnostic.checks.bridge).toBe("partial");
    // Same outcome on every profile, including graph_enriched.
    for (const profile of ["hash_neural_rerank", "dense_neural", "graph_enriched"] as const) {
      const profileVerdict = run(query, [item("Project Beacon-5 is maintained by the Orchard team.")], profile);
      expect({ profile, outcome: profileVerdict.outcome }).toEqual({ profile, outcome: "partial_support" });
    }
  });

  test("one surviving endpoint with the other missing is partial/abstain, never sufficient", () => {
    for (const content of [
      "The Orchard team uses the Piper pager.",
      "Project Beacon-5 is maintained by an unnamed team.",
    ]) {
      const verdict = run(query, [item(content)]);
      expect(verdict.sufficient).toBe(false);
      expect(["partial_support", "abstain"]).toContain(verdict.outcome);
    }
  });

  test("complete chain with both endpoints and asked property is sufficient", () => {
    const verdict = run(query, [
      item("Project Beacon-5 is maintained by the Orchard team; the Orchard team uses the Piper pager when Project Beacon-5 fails."),
    ]);
    expect(verdict.outcome).toBe("sufficient");
  });
});

describe("p59 default sufficiency — conflicts and temporal validity", () => {
  test("contested metadata, visible flag and conflicting pair preserve conflicts", () => {
    const query = "Which conflicting value applies to Orion-9?";
    const content = "Orion-9 has two hours or four hours.";

    expect(run(query, [item(content)]).outcome).toBe("abstain");
    expect(run(query, [item(content, "e1", { contestedAlternatives: [{ beliefId: "b2" }] })]).outcome).toBe("sufficient");
    expect(run(query, [item(content)], "hash_cpu", { conflictVisible: true }).outcome).toBe("sufficient");
    expect(
      run("What is the quarterly team dinner budget?", [
        item("The quarterly team dinner budget is 1200 EUR.", "a", { type: "belief", standing: "contested" }),
        item("The quarterly team dinner budget is 2500 EUR.", "b", { type: "belief", standing: "contested" }),
      ]).outcome,
    ).toBe("sufficient");
  });

  test("historical year and asOf validity windows stay answerable", () => {
    const year = run("What was the SLA for Orion-9 in 2024?", [item("In 2024 the Orion-9 SLA was 99.9%.")]);
    expect(year.outcome).toBe("sufficient");

    const oldEvidence = item("The deployment region for Depot Beacon is Port Valen.", "old", {
      validAt: Date.UTC(2025, 0, 1),
      invalidAt: Date.UTC(2026, 5, 1),
    });
    const asOf = run("What is the deployment region for Depot Beacon?", [oldEvidence], "hash_cpu", {
      asOfValid: Date.UTC(2025, 0, 2),
    });
    expect(asOf.outcome).toBe("sufficient");
    expect(asOf.diagnostic.asOfApplied).toBe(true);

    const outside = run("What is the deployment region for Depot Beacon?", [oldEvidence], "hash_cpu", {
      asOfValid: Date.UTC(2027, 0, 1),
    });
    expect(outside.outcome).toBe("abstain");
    expect(outside.reasonCode).toBe("invalid_temporal_window");
  });
});

describe("p59 default sufficiency — short queries, paraphrases and purity", () => {
  test("paraphrase and short direct queries are not over-refused", () => {
    const cases: Array<[string, string]> = [
      [
        "Which signature algorithm does Marlin authentication use for session tokens?",
        "The Marlin authentication service signs session tokens with Ed25519.",
      ],
      ["Which deploy train is currently active for Copperfin?", "The Copperfin deploy train is currently named marigold."],
      ["What is the reservation duration for the workshop?", "The workshop reservation duration is two hours."],
      ["What is the retention period?", "Relay Elm logs are retained for 222 days."],
      ["Which pager does the Basilisk pager escalate database outages to?", "The Basilisk pager escalates database outages to the Saffron team."],
    ];
    for (const [query, content] of cases) {
      const verdict = run(query, [item(content)]);
      expect({ query, outcome: verdict.outcome }).toEqual({ query, outcome: "sufficient" });
    }
  });

  test("profile conditions paraphrase tolerance without weakening structural refusals", () => {
    const query = "Which signature algorithm does Marlin authentication employ for session tokens?";
    const items = [item("The Marlin authentication service signs session tokens with Ed25519.")];
    expect(run(query, items, "hash_cpu").outcome).toBe("abstain");
    expect(run(query, items, "hash_neural_rerank").outcome).toBe("sufficient");
    expect(run(query, items, "dense_neural").outcome).toBe("sufficient");
    expect(run(query, items, "graph_enriched").outcome).toBe("sufficient");
  });

  test("profile is recorded and result is deterministic, pure and content-free", () => {
    const items = [item("Orion-9 has a 99.9% SLA.", "e1")];
    const before = JSON.stringify(items);
    for (const profile of ["hash_cpu", "hash_neural_rerank", "dense_neural", "graph_enriched"] as const) {
      const first = evaluateDefaultPackedSufficiency({ query: "What is the SLA for Orion-9?", items, profile });
      const second = evaluateDefaultPackedSufficiency({ query: "What is the SLA for Orion-9?", items, profile });
      expect(second).toEqual(first);
      expect(first.diagnostic.profile).toBe(profile);
      expect(JSON.stringify(first.diagnostic)).not.toContain("Orion");
      expect(JSON.stringify(first.diagnostic)).not.toContain("99.9");
    }
    expect(JSON.stringify(items)).toBe(before);

    const source = readFileSync(
      fileURLToPath(new URL("../src/p59-default-sufficiency.ts", import.meta.url)),
      "utf8",
    );
    for (const pattern of [/process\.env/u, /Date\.now/u, /Math\.random/u, /performance\.now/u, /\bfetch\(/u]) {
      expect(pattern.test(source)).toBe(false);
    }
  });
});
