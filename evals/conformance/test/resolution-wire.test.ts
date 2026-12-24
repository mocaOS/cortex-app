import { describe, expect, test } from "bun:test";

import {
  RESOLUTION_SCHEMA,
  RESOLUTION_STATES,
  RESOLUTION_WIRE_MISSING_FIELDS,
  checkResolutionAccessOutcome,
  classifyResolutionCapability,
  invalidResolutionWireFixtures,
  resolutionAccessErrorFixtures,
  resolutionCapabilityFixtures,
  resolutionWireFixtures,
  resolutionWireSources,
  validateResolutionWireFixture,
  type Resolution,
  type ResolutionWireFixture,
  type SourceRef,
} from "./resolution-wire.fixtures.ts";

function resolutionOf(fixture: ResolutionWireFixture): Resolution {
  const resolution = fixture.response.resolution;
  if (!resolution) throw new Error(`fixture ${fixture.id} has no resolution`);
  return resolution;
}

function fixtureById(id: string): ResolutionWireFixture {
  const fixture = resolutionWireFixtures.find((entry) => entry.id === id);
  if (!fixture) throw new Error(`missing fixture ${id}`);
  return fixture;
}

function refsOf(fixture: ResolutionWireFixture): SourceRef[] {
  const resolution = resolutionOf(fixture);
  return [...resolution.basis, ...resolution.alternatives];
}

describe("W52 §4.3 transport-neutral resolution wire fixtures", () => {
  test("freeze all four states as plain JSON-serializable cases", () => {
    const states = new Set(resolutionWireFixtures.map((fixture) => resolutionOf(fixture).state));
    expect([...states].sort()).toEqual([...RESOLUTION_STATES].sort());
    expect(resolutionWireFixtures.length).toBeGreaterThanOrEqual(7);

    const ids = [
      ...resolutionWireFixtures.map((fixture) => fixture.id),
      ...resolutionCapabilityFixtures.map((fixture) => fixture.id),
      ...resolutionAccessErrorFixtures.map((fixture) => fixture.id),
      ...invalidResolutionWireFixtures.map((fixture) => fixture.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);

    const all = [
      ...resolutionWireFixtures,
      ...resolutionCapabilityFixtures,
      ...resolutionAccessErrorFixtures,
      ...invalidResolutionWireFixtures,
    ];
    for (const fixture of all) {
      expect(JSON.parse(JSON.stringify(fixture))).toEqual(fixture);
    }
  });

  test("every valid state fixture passes the fixture-local conformance oracle", () => {
    for (const fixture of resolutionWireFixtures) {
      expect({
        id: fixture.id,
        issues: validateResolutionWireFixture(fixture).map((entry) => entry.code),
      }).toEqual({ id: fixture.id, issues: [] });
    }
  });

  test("supported states carry conclusion, coverage and approval only where required", () => {
    for (const fixture of resolutionWireFixtures) {
      const resolution = resolutionOf(fixture);
      if (resolution.state !== "supported") continue;
      expect(resolution.reason === "authorized_grant" || resolution.reason === "applicable_default").toBe(
        true,
      );
      expect(resolution.conclusion).toBeDefined();
      expect(resolution.conclusion?.value.length).toBeGreaterThan(0);
      expect(resolution.basis.length).toBeGreaterThan(0);
      expect(resolution.coverage).toBeDefined();
      expect(resolution.coverage?.revision.length).toBeGreaterThan(0);
      expect(resolution.alternatives).toEqual([]);
      expect(resolution.missing).toEqual([]);
      expect(fixture.response.status).toBe("ok");

      const approvals = resolution.basis.filter((ref) => ref.approvalAuditHash);
      if (resolution.reason === "authorized_grant") {
        expect(approvals.length).toBeGreaterThan(0);
        expect(approvals[0]?.beliefId).toBeDefined();
      } else {
        expect(approvals).toEqual([]);
      }
    }

    const grant = resolutionOf(fixtureById("supported-authorized-grant"));
    expect(grant.conclusion).toEqual({
      value: "4",
      unit: "hours",
      validAt: Date.UTC(2026, 11, 23, 0, 0, 0),
      invalidAt: Date.UTC(2026, 11, 26, 0, 0, 0),
    });
    const defaultRule = resolutionOf(fixtureById("supported-applicable-default"));
    expect(defaultRule.conclusion?.value).toBe("2");
    expect(defaultRule.coverage).toEqual({ method: "snapshot", revision: "snapshot-b@4" });
  });

  test("partial, contested and unknown satisfy the state presentation table", () => {
    const partials = resolutionWireFixtures.filter(
      (fixture) => resolutionOf(fixture).state === "partial",
    );
    expect(partials.length).toBeGreaterThanOrEqual(3);
    for (const fixture of partials) {
      const resolution = resolutionOf(fixture);
      expect(resolution.conclusion).toBeUndefined();
      expect(resolution.missing.length).toBeGreaterThan(0);
      for (const field of resolution.missing) {
        expect(RESOLUTION_WIRE_MISSING_FIELDS as readonly string[]).toContain(field);
      }
      if (fixture.response.items.length > 0) {
        expect(fixture.response.status).toBe("ok");
      } else {
        expect(fixture.response.status).toBe("nothing_known");
        expect(fixture.response.items).toEqual([]);
        expect(fixture.response.abstentionReason).toBeDefined();
      }
    }

    const contested = fixtureById("contested-conflicting-approvals");
    const contestedResolution = resolutionOf(contested);
    expect(contestedResolution.state).toBe("contested");
    expect(contestedResolution.reason).toBe("conflict");
    expect(contestedResolution.conclusion).toBeUndefined();
    expect(contestedResolution.alternatives.length).toBeGreaterThanOrEqual(2);
    expect(contested.response.status).toBe("ok");

    const unknown = fixtureById("unknown-no-answer-material");
    const unknownResolution = resolutionOf(unknown);
    expect(unknownResolution.state).toBe("unknown");
    expect(unknownResolution.conclusion).toBeUndefined();
    expect(unknownResolution.basis).toEqual([]);
    expect(unknownResolution.alternatives).toEqual([]);
    expect(unknown.response.status).toBe("nothing_known");
    expect(unknown.response.items).toEqual([]);
    expect(unknown.response.abstentionReason?.length).toBeGreaterThan(0);
  });

  test("citations are minimized exact permitted spans returned once", () => {
    const sources = new Map(
      resolutionWireSources.map((source) => [`${source.scopeId}\u0000${source.evidenceId}`, source]),
    );
    const hidden = resolutionWireSources.find((source) => !source.permittedToCaller);
    expect(hidden?.scopeId).toBe("scope-hidden-budget");

    for (const fixture of resolutionWireFixtures) {
      const refs = refsOf(fixture);
      const seen = new Set<string>();
      for (const ref of refs) {
        expect(fixture.visibleScopeIds).toContain(ref.scopeId);
        const source = sources.get(`${ref.scopeId}\u0000${ref.evidenceId}`);
        expect(source).toBeDefined();
        expect(source?.permittedToCaller).toBe(true);
        expect(source?.contentHash).toBe(ref.contentHash);
        expect(source?.text.includes(ref.quote)).toBe(true);
        expect(ref.quote.length).toBeLessThan(source?.text.length ?? 0);
        expect(ref.quote.startsWith("...") || ref.quote.endsWith("...")).toBe(false);

        const span = `${ref.scopeId}\u0000${ref.evidenceId}\u0000${ref.quote}`;
        expect(seen.has(span)).toBe(false);
        seen.add(span);

        const returned = fixture.response.items.some(
          (item) =>
            item.scopeId === ref.scopeId &&
            item.contentHash === ref.contentHash &&
            item.content.includes(ref.quote),
        );
        expect(returned).toBe(true);
      }
    }
  });

  test("capability discovery yields typed unsupported for old daemons, never a verified answer", () => {
    for (const fixture of resolutionCapabilityFixtures) {
      const actual = classifyResolutionCapability(
        fixture.capability,
        fixture.request,
        fixture.response,
      );
      expect({ id: fixture.id, outcome: actual }).toEqual({
        id: fixture.id,
        outcome: fixture.expected,
      });
      if (fixture.expected.kind === "unsupported") {
        expect(actual.kind).toBe("unsupported");
        expect(actual).not.toHaveProperty("state");
        if (actual.kind === "unsupported") {
          expect(actual.feature).toBe("resolution");
          expect(actual.schema).toBe(RESOLUTION_SCHEMA);
          expect(actual.verified).toBe(false);
        }
      }
    }

    const missingCapability = resolutionCapabilityFixtures.find(
      (fixture) => fixture.id === "capability-missing-old-daemon",
    );
    expect(missingCapability?.expected).toEqual({
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "capability_missing",
      verified: false,
    });

    const missingExtension = resolutionCapabilityFixtures.find(
      (fixture) => fixture.id === "capability-advertised-response-missing-extension",
    );
    expect(missingExtension?.response.resolution).toBeUndefined();
    expect(classifyResolutionCapability(
      missingExtension?.capability,
      missingExtension!.request,
      missingExtension?.response,
    )).toEqual({
      kind: "unsupported",
      feature: "resolution",
      schema: RESOLUTION_SCHEMA,
      reason: "extension_missing",
      verified: false,
    });

    const ordinary = resolutionCapabilityFixtures.find(
      (fixture) => fixture.id === "capability-ordinary-unchanged",
    );
    expect(ordinary?.request.resolution).toBeUndefined();
    expect(ordinary?.expected).toEqual({ kind: "ordinary", status: "ok" });
  });

  test("invalid state and citation combinations fail for their intended reason only", () => {
    expect(invalidResolutionWireFixtures.length).toBeGreaterThanOrEqual(20);
    const expectedCodes = new Set(invalidResolutionWireFixtures.map((fixture) => fixture.expectedIssue));
    for (const required of [
      "schema_invalid",
      "instruction_not_false",
      "clock_pinned",
      "conclusion_required",
      "basis_required",
      "coverage_required",
      "coverage_revision_missing",
      "approval_required",
      "conclusion_forbidden",
      "alternatives_required",
      "reason_inconsistent",
      "missing_required",
      "missing_field_not_allowed",
      "status_inconsistent",
      "items_not_empty",
      "abstention_reason_missing",
      "citation_scope_not_permitted",
      "citation_quote_not_verbatim",
      "citation_not_minimized",
      "citation_duplicate",
    ] as const) {
      expect(expectedCodes.has(required)).toBe(true);
    }

    for (const fixture of invalidResolutionWireFixtures) {
      const issues = validateResolutionWireFixture(fixture);
      expect({
        id: fixture.id,
        issues: issues.map((entry) => entry.code),
      }).toEqual({ id: fixture.id, issues: [fixture.expectedIssue] });
    }
  });

  test("explicit forbidden scope preserves an access error and leaks no hidden record", () => {
    const fixture = resolutionAccessErrorFixtures[0];
    if (!fixture) throw new Error("missing access error fixture");
    expect(fixture.request.scopeIds).toEqual([
      "scope-handbook",
      "scope-register-a",
      "scope-hidden-budget",
    ]);
    expect(fixture.forbiddenScopeIds).toEqual(["scope-hidden-budget"]);
    expect(fixture.expected).toEqual({
      kind: "error",
      code: "scope_forbidden",
      message: "scope is forbidden",
    });

    // Positive control: the expected error envelope contains no answer payload or canaries.
    expect(checkResolutionAccessOutcome(fixture, fixture.expected)).toEqual([]);
    expect(JSON.stringify(fixture.expected)).not.toContain("ev-hidden-workshop-exception");
    expect(JSON.stringify(fixture.expected)).not.toContain("workshop for eight hours");

    // Discriminating negative controls: downgrading to a resolution or leaking the hidden source fails.
    const downgraded = {
      kind: "resolution",
      response: fixtureById("unknown-no-answer-material").response,
    };
    expect(checkResolutionAccessOutcome(fixture, downgraded)).toContain(
      "access_error_not_preserved",
    );

    const leaked = {
      ...fixture.expected,
      details: { evidenceId: "ev-hidden-workshop-exception" },
    };
    expect(checkResolutionAccessOutcome(fixture, leaked)).toContain("hidden_source_leaked");

    const withPayload = { ...fixture.expected, resolution: { state: "unknown" } };
    expect(checkResolutionAccessOutcome(fixture, withPayload)).toContain("answer_payload_present");
  });
});
