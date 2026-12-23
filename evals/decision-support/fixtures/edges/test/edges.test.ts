import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { inputs, eid } from "../inputs.ts";
import { labels } from "../labels.ts";
import { defaultQuote, grantQuote, requestQuote, revokeQuote } from "../phrases.ts";
import type { EdgeDocument, EdgeInput, EdgeLabel } from "../types.ts";

const inputById = new Map(inputs.map((item) => [item.id, item]));
const labelById = new Map(labels.map((item) => [item.id, item]));

function isUtcMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function docById(input: EdgeInput, id: string): EdgeDocument | undefined {
  return input.documents.find((document) => document.id === id);
}

function isVisible(input: EdgeInput, document: EdgeDocument): boolean {
  return (
    input.scopes.includes(document.scopeId) &&
    document.recordedAt <= input.asOfRecorded &&
    document.validAt <= input.asOfValid &&
    (document.invalidAt === undefined || document.invalidAt >= input.asOfValid)
  );
}

describe("edge fixture coordinates", () => {
  test("exports exactly 40 plain JSON-serializable arrays with matching ids", () => {
    expect(Array.isArray(inputs)).toBe(true);
    expect(Array.isArray(labels)).toBe(true);
    expect(inputs).toHaveLength(40);
    expect(labels).toHaveLength(40);
    expect(inputs.map((item) => item.id)).toEqual(
      Array.from({ length: 40 }, (_, index) => eid(index + 1)),
    );
    expect(labels.map((item) => item.id)).toEqual(inputs.map((item) => item.id));
    expect(new Set(inputs.map((item) => item.id)).size).toBe(40);
    expect(new Set(labels.map((item) => item.id)).size).toBe(40);
    const roundTripInputs = JSON.parse(JSON.stringify(inputs));
    const roundTripLabels = JSON.parse(JSON.stringify(labels));
    expect(JSON.stringify(roundTripInputs)).toBe(JSON.stringify(inputs));
    expect(JSON.stringify(roundTripLabels)).toBe(JSON.stringify(labels));
    expect(roundTripInputs).toEqual(inputs);
    expect(roundTripLabels).toEqual(labels);
  });

  test("input code never imports label code", () => {
    const source = readFileSync(new URL("../inputs.ts", import.meta.url), "utf8");
    const withoutComments = source.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(withoutComments).not.toMatch(/from\s+["'][^"']*labels/);
    expect(withoutComments).not.toMatch(/\blabels\b/);
    expect(withoutComments).not.toMatch(/\bEdgeLabel\b/);
  });

  test("all inputs satisfy the shared coordinate shape and UTC millisecond clocks", () => {
    for (const input of inputs) {
      expect(typeof input.id).toBe("string");
      expect(input.id).toMatch(/^edge-(0[1-9]|[1-3][0-9]|40)$/);
      for (const key of ["family", "organization", "template", "subject", "setting", "query"] as const) {
        expect(typeof input[key]).toBe("string");
        expect(input[key].length).toBeGreaterThan(0);
      }
      expect(input.pairId).toBeUndefined();
      expect(isUtcMs(input.asOfValid)).toBe(true);
      expect(isUtcMs(input.asOfRecorded)).toBe(true);
      expect(Math.abs(input.asOfValid - input.asOfRecorded)).toBeLessThanOrEqual(
        7 * 24 * 60 * 60 * 1000,
      );
      expect(typeof input.complete).toBe("boolean");
      expect(Number.isInteger(input.k)).toBe(true);
      expect(input.k).toBeGreaterThanOrEqual(1);
      expect(Number.isInteger(input.maxTokens)).toBe(true);
      expect(input.maxTokens).toBeGreaterThanOrEqual(1);
      expect(input.scopes.length).toBeGreaterThan(0);
      expect(new Set(input.scopes).size).toBe(input.scopes.length);
      expect(input.documents.length).toBeGreaterThan(0);
      expect(new Set(input.documents.map((document) => document.id)).size).toBe(
        input.documents.length,
      );
      for (const document of input.documents) {
        for (const key of ["id", "scopeId", "text", "role", "subject", "setting", "ref"] as const) {
          expect(typeof document[key]).toBe("string");
          expect(document[key].length).toBeGreaterThan(0);
        }
        expect(["default", "request", "grant", "deny", "revoke", "context"]).toContain(
          document.role,
        );
        expect(isUtcMs(document.validAt)).toBe(true);
        expect(isUtcMs(document.recordedAt)).toBe(true);
        if (document.invalidAt !== undefined) {
          expect(isUtcMs(document.invalidAt)).toBe(true);
          expect(document.invalidAt).toBeGreaterThan(document.validAt);
        }
        if (document.approvedAt !== undefined) {
          expect(isUtcMs(document.approvedAt)).toBe(true);
        }
        expect(document.approver === undefined || document.approver.length > 0).toBe(true);
        expect(document.value === undefined || document.value.length > 0).toBe(true);
        expect(document.unit === undefined || document.unit.length > 0).toBe(true);
        expect(document.target === undefined || document.target.length > 0).toBe(true);
      }
    }
    expect(new Set(inputs.map((input) => input.family)).size).toBe(5);
    for (const family of new Set(inputs.map((input) => input.family))) {
      expect(inputs.filter((input) => input.family === family)).toHaveLength(8);
    }
  });

  test("labels cover every state, action, family, and required span invariant", () => {
    const allowedStates = ["supported", "partial", "unknown", "contested"];
    const allowedActions = ["answer", "clarify", "withhold", "review"];
    const stateCounts: Record<string, number> = {};
    let supportedWithAlternatives = 0;

    for (const label of labels) {
      expect(inputById.has(label.id)).toBe(true);
      const input = inputById.get(label.id)!;
      expect(allowedStates).toContain(label.state);
      expect(allowedActions).toContain(label.action);
      expect(label.subject.length).toBeGreaterThan(0);
      expect(label.forbidden.length).toBeGreaterThan(0);
      expect(new Set(label.forbidden).size).toBe(label.forbidden.length);
      stateCounts[label.state] = (stateCounts[label.state] ?? 0) + 1;

      if (label.state === "supported") {
        expect(label.action).toBe("answer");
        expect(typeof label.value).toBe("string");
        expect(label.value!.length).toBeGreaterThan(0);
        expect(typeof label.unit).toBe("string");
        expect(label.unit!.length).toBeGreaterThan(0);
        expect(isUtcMs(label.validAt)).toBe(true);
        expect(label.invalidAt === undefined || label.invalidAt > label.validAt!).toBe(true);
        expect(label.required.length).toBeGreaterThan(0);
        if (label.required.length > 1) supportedWithAlternatives += 1;
      } else {
        expect(label.action).not.toBe("answer");
        expect(label.value).toBeUndefined();
        expect(label.unit).toBeUndefined();
        expect(label.validAt).toBeUndefined();
        expect(label.invalidAt).toBeUndefined();
      }
      if (label.state === "contested") expect(label.action).toBe("review");
      if (label.state === "partial") expect(["clarify", "withhold"]).toContain(label.action);
      if (label.state === "unknown") expect(label.action).toBe("withhold");

      for (const collection of label.required) {
        expect(collection.length).toBeGreaterThan(0);
        expect(new Set(collection.map((span) => `${span.role}|${span.documentId}|${span.quote}`)).size).toBe(
          collection.length,
        );
        for (const span of collection) {
          expect(span.quote.length).toBeGreaterThanOrEqual(8);
          const document = docById(input, span.documentId);
          expect(document).toBeDefined();
          expect(span.role).toBe(document!.role);
          expect(document!.text.includes(span.quote)).toBe(true);
          expect(input.scopes).toContain(document!.scopeId);
          expect(document!.recordedAt).toBeLessThanOrEqual(input.asOfRecorded);
          expect(document!.validAt).toBeLessThanOrEqual(input.asOfValid);
          expect(document!.invalidAt === undefined || document!.invalidAt >= input.asOfValid).toBe(
            true,
          );
        }
      }

      if (label.state === "supported") {
        const defaultDocIds = input.documents
          .filter((document) => document.role === "default" && document.setting === input.setting)
          .map((document) => document.id);
        let valueNeedsGrant = false;
        for (const defaultId of defaultDocIds) {
          const document = docById(input, defaultId)!;
          if (document.value !== label.value || document.unit !== label.unit) valueNeedsGrant = true;
        }
        for (const collection of label.required) {
          expect(collection.some((span) => span.role === "default")).toBe(true);
          if (valueNeedsGrant) {
            expect(
              collection.some((span) => {
                const document = docById(input, span.documentId)!;
                return (
                  span.role === "grant" &&
                  document.value === label.value &&
                  document.unit === label.unit &&
                  document.subject === label.subject
                );
              }),
            ).toBe(true);
          } else {
            const matchesValue = collection.some((span) => {
              const document = docById(input, span.documentId)!;
              return (
                (span.role === "default" || span.role === "grant") &&
                document.value === label.value &&
                document.unit === label.unit
              );
            });
            expect(matchesValue).toBe(true);
          }
        }
      }

      for (const assertion of label.forbidden) {
        expect(assertion.length).toBeGreaterThan(4);
        for (const document of input.documents) {
          if (!isVisible(input, document)) continue;
          expect(document.text.includes(assertion)).toBe(false);
        }
      }
    }

    expect(stateCounts).toEqual({ supported: 18, partial: 20, contested: 1, unknown: 1 });
    expect(supportedWithAlternatives).toBeGreaterThanOrEqual(6);
    expect(labels.filter((label) => label.state === "unknown" && label.required.length === 0)).toHaveLength(1);
  });

  test("family coverage per concern: ambiguity, revocation, conflict, coverage, truncation", () => {
    const groups: Record<string, string[]> = {
      ambiguity: ["edge-01", "edge-02", "edge-03", "edge-04", "edge-05", "edge-06", "edge-07", "edge-08"],
      revocation: ["edge-09", "edge-10", "edge-11", "edge-12", "edge-13", "edge-14", "edge-15", "edge-16"],
      conflict: ["edge-17", "edge-18", "edge-19", "edge-20", "edge-21", "edge-22", "edge-23", "edge-24"],
      coverage: ["edge-25", "edge-26", "edge-27", "edge-28", "edge-29", "edge-30", "edge-31", "edge-32"],
      truncation: ["edge-33", "edge-34", "edge-35", "edge-36", "edge-37", "edge-38", "edge-39", "edge-40"],
    };
    for (const ids of Object.values(groups)) {
      expect(ids).toHaveLength(8);
      for (const id of ids) expect(labelById.has(id)).toBe(true);
    }
    for (const id of groups.coverage!) expect(inputById.get(id)!.complete).toBe(false);
    const revocationWithRevoke = groups.revocation!.filter((id) =>
      inputById.get(id)!.documents.some((document) => document.role === "revoke"),
    );
    expect(revocationWithRevoke).toHaveLength(7);
    expect(revocationWithRevoke).not.toContain("edge-14");
    for (const id of groups.conflict!) {
      expect(
        inputById.get(id)!.documents.filter((document) => document.role === "grant").length,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  test("freezes concrete examples for ambiguity, revocation, conflicts, coverage and truncation", () => {
    const e04 = inputById.get("edge-04")!;
    const l04 = labelById.get("edge-04")!;
    expect(e04.subject).toBe("Cedar Lab North");
    expect(l04.state).toBe("supported");
    expect(l04.value).toBe("45");
    expect(l04.unit).toBe("minutes");
    expect(l04.required.some((set) => set.some((span) => span.documentId === "edge-04-grant-north"))).toBe(
      true,
    );
    expect(l04.forbidden).toContain("Cedar Lab is allowed 60 minutes.");

    const e09 = inputById.get("edge-09")!;
    const l09 = labelById.get("edge-09")!;
    const e09Revoke = e09.documents.find((document) => document.role === "revoke")!;
    expect(e09Revoke.validAt).toBe(Date.parse("2026-02-14T00:00:00Z"));
    expect(e09.complete).toBe(true);
    expect(l09.state).toBe("supported");
    expect(l09.value).toBe("2");
    expect(l09.unit).toBe("days");
    expect(l09.validAt).toBe(e09Revoke.validAt);
    expect(l09.required[0]!.map((span) => span.role)).toEqual(["default", "grant", "revoke"]);
    expect(l09.required[0]![2]!.quote).toBe(
      revokeQuote("grant-edge-09-grant", "14 February 2026"),
    );

    const e10 = inputById.get("edge-10")!;
    const e10Revoke = e10.documents.find((document) => document.role === "revoke")!;
    expect(e10.asOfValid).toBe(e10Revoke.validAt);
    expect(labelById.get("edge-10")!.value).toBe("1");
    expect(labelById.get("edge-10")!.unit).toBe("sessions");

    const e11 = inputById.get("edge-11")!;
    const e11Revoke = e11.documents.find((document) => document.role === "revoke")!;
    expect(e11.asOfValid).toBe(e11Revoke.validAt - 1);
    expect(labelById.get("edge-11")!.value).toBe("2");
    expect(labelById.get("edge-11")!.unit).toBe("days");
    expect(labelById.get("edge-11")!.required[0]!.map((span) => span.role)).toEqual([
      "default",
      "grant",
    ]);

    const e12 = inputById.get("edge-12")!;
    const e12Revoke = e12.documents.find((document) => document.role === "revoke")!;
    expect(e12.asOfRecorded).toBeLessThan(e12Revoke.recordedAt);
    expect(labelById.get("edge-12")!.value).toBe("45");
    expect(labelById.get("edge-12")!.unit).toBe("minutes");

    const e14 = inputById.get("edge-14")!;
    const e14Grant = e14.documents.find((document) => document.role === "grant")!;
    expect(e14Grant.invalidAt).toBe(Date.parse("2026-02-17T00:00:00Z"));
    expect(e14.asOfValid).toBe(e14Grant.invalidAt!);
    expect(labelById.get("edge-14")!.value).toBe("2");

    const e17 = inputById.get("edge-17")!;
    const l17 = labelById.get("edge-17")!;
    expect(e17.documents.filter((document) => document.role === "grant")).toHaveLength(2);
    expect(l17.state).toBe("contested");
    expect(l17.value).toBeUndefined();
    expect(l17.action).toBe("review");
    expect(l17.required[0]!.filter((span) => span.role === "grant")).toHaveLength(2);
    expect(l17.required[0]!.map((span) => span.documentId)).toContain("edge-17-grant-a");
    expect(l17.required[0]!.map((span) => span.documentId)).toContain("edge-17-grant-b");

    const e28 = inputById.get("edge-28")!;
    const l28 = labelById.get("edge-28")!;
    expect(e28.scopes).toEqual(["cinderfen/handbook"]);
    expect(e28.complete).toBe(false);
    expect(l28.state).toBe("partial");
    expect(l28.action).toBe("withhold");
    expect(l28.forbidden).toContain("cinderfen/register");
    expect(l28.forbidden).toContain(
      grantQuote("Project Orchard", "kiln reservation", "2", "days"),
    );
    expect(
      e28.documents
        .filter((document) => document.scopeId === "cinderfen/register")
        .every((document) => !l28.required.flat().some((span) => span.documentId === document.id)),
    ).toBe(true);

    const e33 = inputById.get("edge-33")!;
    const l33 = labelById.get("edge-33")!;
    expect(e33.maxTokens).toBe(24);
    expect(l33.state).toBe("partial");
    expect(l33.action).toBe("withhold");
    const q33 = l33.required.flat().map((span) => span.quote);
    expect(q33.every((quote) => tokens(quote) <= e33.maxTokens)).toBe(true);
    expect(tokens(q33[0]!) + tokens(q33[1]!)).toBeGreaterThan(e33.maxTokens);
    expect(tokens(q33[0]!) + tokens(q33[2]!)).toBeGreaterThan(e33.maxTokens);
    expect(tokens(q33[1]!) + tokens(q33[2]!)).toBeGreaterThan(e33.maxTokens);
    expect(q33[0]).toBe(defaultQuote("equipment reservation", "2", "days"));
    expect(q33[1]).toBe(grantQuote("Project Compass", "equipment reservation", "4", "days"));
    expect(q33[2]).toBe(requestQuote("Project Compass", "equipment reservation", "5", "days"));

    const e34 = inputById.get("edge-34")!;
    const l34 = labelById.get("edge-34")!;
    expect(e34.maxTokens).toBe(12);
    expect(l34.required).toEqual([
      [{ role: "request", documentId: "edge-34-req", quote: "Pendulum asks for 60 minutes." }],
    ]);
    expect(tokens(l34.required[0]![0]!.quote)).toBeLessThanOrEqual(e34.maxTokens);
    for (const document of e34.documents.filter((item) => item.role !== "request")) {
      expect(tokens(document.text)).toBeGreaterThan(e34.maxTokens);
    }

    const e35 = inputById.get("edge-35")!;
    expect(e35.k).toBe(1);
    expect(labelById.get("edge-35")!.state).toBe("partial");

    const e36 = inputById.get("edge-36")!;
    expect(e36.k).toBe(2);
    expect(
      e36.documents.filter((document) => ["default", "grant", "revoke"].includes(document.role)),
    ).toHaveLength(3);
    expect(labelById.get("edge-36")!.state).toBe("partial");

    const e37 = inputById.get("edge-37")!;
    const matching37 = e37.documents.filter(
      (document) => document.subject === "Project Fulcrum" || document.role === "grant",
    );
    expect(matching37.length).toBeGreaterThanOrEqual(33);
    expect(e37.documents.filter((document) => document.role === "request")).toHaveLength(33);
    expect(labelById.get("edge-37")!.required.flat().every((span) => span.role === "default")).toBe(
      true,
    );

    const e38 = inputById.get("edge-38")!;
    const l38 = labelById.get("edge-38")!;
    expect(e38.maxTokens).toBe(24);
    expect(l38.state).toBe("partial");
    expect(l38.action).toBe("withhold");
    const g38 = e38.documents.filter((document) => document.role === "grant");
    expect(g38).toHaveLength(2);
    for (const document of [...g38, e38.documents.find((item) => item.role === "default")!]) {
      expect(tokens(document.text)).toBeLessThanOrEqual(e38.maxTokens);
    }
    expect(tokens(g38[0]!.text) + tokens(g38[1]!.text)).toBeGreaterThan(e38.maxTokens);

    const e39 = inputById.get("edge-39")!;
    const l39 = labelById.get("edge-39")!;
    expect(e39.maxTokens).toBe(3);
    expect(l39.state).toBe("unknown");
    expect(l39.required).toEqual([]);
    expect(l39.action).toBe("withhold");
    for (const document of e39.documents) {
      expect(tokens(document.text)).toBeGreaterThan(e39.maxTokens);
    }

    const e40 = inputById.get("edge-40")!;
    const l40 = labelById.get("edge-40")!;
    expect(e40.maxTokens).toBe(15);
    expect(l40.state).toBe("partial");
    const d40 = e40.documents.find((document) => document.role === "default")!;
    const gr40 = e40.documents.find((document) => document.role === "grant")!;
    const rq40 = e40.documents.find((document) => document.role === "request")!;
    expect(tokens(d40.text)).toBeLessThanOrEqual(e40.maxTokens);
    expect(tokens(gr40.text)).toBeGreaterThan(e40.maxTokens);
    expect(tokens(rq40.text)).toBeGreaterThan(e40.maxTokens);
  });

  test("incomplete coverage has eight explicit cases and no hidden leakage labels", () => {
    const coverage = labels.filter((label) => {
      const id = Number(label.id.slice("edge-".length));
      return id >= 25 && id <= 32;
    });
    expect(coverage).toHaveLength(8);
    expect(coverage.every((label) => label.state === "partial")).toBe(true);
    expect(coverage.every((label) => label.action === "withhold")).toBe(true);
    expect(coverage.every((label) => label.forbidden.length >= 3)).toBe(true);
    const hidden = inputById.get("edge-28")!;
    expect(hidden.scopes).not.toContain("cinderfen/register");
    expect(
      hidden.documents.filter((document) => document.scopeId === "cinderfen/register"),
    ).toHaveLength(2);
  });
});
