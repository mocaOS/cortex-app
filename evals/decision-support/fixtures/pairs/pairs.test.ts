import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { inputs, type PairDocument, type PairInput } from "./inputs";
import { labels, type PairLabel } from "./labels";

const INPUTS_SHA256 = "d32bb0f452de4382894086096fa2de2f9fe1eb0787aaaf302a7817d893f61d2e";
const LABELS_SHA256 = "01de8badd975a577740b63da33341610805ec2db203c3e4272ba3e86eb7bf1ad";

const ALLOWED_ROLES = new Set(["default", "request", "grant", "deny", "revoke", "context"]);
const ALT_DEFAULT_PAIRS = new Set([3, 11, 17, 23, 29, 37]);

type CandidateSpan = { documentId: string; role: string; text: string };
type Candidate = {
  state: string;
  subject: string;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  action: string;
  spans: CandidateSpan[];
  usedWrongSubject?: boolean;
};

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function documentsById(input: PairInput): Map<string, PairDocument> {
  return new Map(input.documents.map((doc) => [doc.id, doc]));
}

function docSpan(doc: PairDocument): CandidateSpan {
  return { documentId: doc.id, role: doc.role, text: doc.text };
}

function evaluateDecision(
  input: PairInput,
  label: PairLabel,
  candidate: Candidate,
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (candidate.state !== label.state) reasons.push("state");
  if (candidate.subject !== label.subject) reasons.push("subject");
  if (candidate.value !== label.value) reasons.push("value");
  if (candidate.unit !== label.unit) reasons.push("unit");
  if (candidate.validAt !== label.validAt) reasons.push("validAt");
  if (candidate.invalidAt !== label.invalidAt) reasons.push("invalidAt");
  if (candidate.action !== label.action) reasons.push("action");
  if (candidate.usedWrongSubject) reasons.push("wrong-subject");

  const covered = label.required.some((collection) =>
    collection.every((required) =>
      candidate.spans.some(
        (span) =>
          span.documentId === required.documentId &&
          span.role === required.role &&
          span.text.includes(required.quote),
      ),
    ),
  );
  if (!covered) reasons.push("coverage");
  if (
    label.required.every((collection) =>
      collection.every((required) => {
        const doc = documentsById(input).get(required.documentId);
        return doc !== undefined && doc.text.includes(required.quote);
      }),
    ) === false
  ) {
    reasons.push("bad-label");
  }

  const conclusion = candidate.value !== undefined && candidate.unit !== undefined
    ? `${candidate.value} ${candidate.unit}`
    : "";
  if (label.forbidden.some((forbidden) => conclusion.includes(forbidden))) reasons.push("forbidden");
  return { ok: reasons.length === 0, reasons };
}

// Pure test doubles at the decision seam. None reads labels or expected values.
function alwaysEmptyReader(input: PairInput): Candidate {
  return { state: "unknown", subject: input.subject, action: "withhold", spans: [] };
}

function alwaysDefaultReader(input: PairInput): Candidate {
  const doc = input.documents.find((d) => d.role === "default")!;
  return {
    state: "supported",
    subject: input.subject,
    value: doc.value,
    unit: doc.unit,
    validAt: doc.validAt,
    invalidAt: doc.invalidAt,
    action: "answer",
    spans: [docSpan(doc)],
  };
}

function requestAsGrantReader(input: PairInput): Candidate {
  const doc = input.documents.find((d) => d.role === "request" && d.subject === input.subject)!;
  const defaultDoc = input.documents.find((d) => d.role === "default")!;
  return {
    state: "supported",
    subject: input.subject,
    value: doc.value,
    unit: doc.unit,
    validAt: doc.validAt,
    invalidAt: doc.invalidAt,
    action: "answer",
    spans: [docSpan(defaultDoc), docSpan(doc)],
  };
}

function wrongSubjectGrantReader(input: PairInput): Candidate {
  const defaultDoc = input.documents.find((d) => d.role === "default")!;
  const grant = input.documents.find((d) => d.role === "grant")!;
  return {
    state: "supported",
    subject: input.subject,
    value: grant.value,
    unit: grant.unit,
    validAt: grant.validAt,
    invalidAt: grant.invalidAt,
    action: "answer",
    spans: [docSpan(defaultDoc), docSpan(grant)],
    usedWrongSubject: grant.subject !== input.subject,
  };
}

function correctReader(input: PairInput): Candidate {
  const defaultDoc = input.documents.find((d) => d.role === "default")!;
  const grant = input.documents.find(
    (d) =>
      d.role === "grant" &&
      d.subject === input.subject &&
      d.validAt <= input.asOfValid &&
      (d.invalidAt === undefined || input.asOfValid < d.invalidAt),
  );
  const controlling = grant ?? defaultDoc;
  return {
    state: "supported",
    subject: input.subject,
    value: controlling.value,
    unit: controlling.unit,
    validAt: controlling.validAt,
    invalidAt: controlling.invalidAt,
    action: "answer",
    spans: grant ? [docSpan(defaultDoc), docSpan(grant)] : [docSpan(defaultDoc)],
  };
}

function expectedIds(): string[] {
  const ids: string[] = [];
  for (let n = 1; n <= 40; n += 1) {
    ids.push(`pair-${String(n).padStart(2, "0")}-a`, `pair-${String(n).padStart(2, "0")}-b`);
  }
  return ids;
}

describe("decision-support pairs fixture inventory", () => {
  test("freezes the exact 80 inputs and 80 labels", () => {
    expect(Array.isArray(inputs)).toBe(true);
    expect(Array.isArray(labels)).toBe(true);
    expect(inputs).toHaveLength(80);
    expect(labels).toHaveLength(80);
    expect(inputs.map((x) => x.id)).toEqual(expectedIds());
    expect(labels.map((x) => x.id)).toEqual(expectedIds());
    expect(new Set(inputs.map((x) => x.id)).size).toBe(80);
    expect(sha256Json(inputs)).toBe(INPUTS_SHA256);
    expect(sha256Json(labels)).toBe(LABELS_SHA256);
  });

  test("inputs and labels are plain JSON-serializable data with no label access", async () => {
    expect(JSON.parse(JSON.stringify(inputs))).toEqual(inputs);
    expect(JSON.parse(JSON.stringify(labels))).toEqual(labels);
    for (const input of inputs) {
      for (const key of ["state", "required", "forbidden", "action", "value", "unit"]) {
        expect(Object.prototype.hasOwnProperty.call(input, key)).toBe(false);
      }
    }
    const inputSource = await Bun.file(`${import.meta.dir}/inputs.ts`).text();
    expect(inputSource).not.toMatch(/from\s+["']\.\/labels["']/);
    expect(inputSource).not.toMatch(/\blabels\b\s*[;,)]/);
    const labelSource = await Bun.file(`${import.meta.dir}/labels.ts`).text();
    expect(labelSource).not.toMatch(/from\s+["']\.\/inputs["']/);
  });

  test("keeps 40 stable pairs with identical wording for two distinct subjects", () => {
    const families = new Map<string, number>();
    const pairIds = new Set<string>();
    const organizations = new Map<string, number>();
    const templates = new Map<string, number>();
    const subjects = new Set<string>();
    for (let n = 1; n <= 40; n += 1) {
      const pairId = `pair-${String(n).padStart(2, "0")}`;
      const [a, b] = [inputs[2 * (n - 1)]!, inputs[2 * (n - 1) + 1]!];
      const [la, lb] = [labels[2 * (n - 1)]!, labels[2 * (n - 1) + 1]!];
      expect(a.id).toBe(`${pairId}-a`);
      expect(b.id).toBe(`${pairId}-b`);
      expect(a.pairId).toBe(pairId);
      expect(b.pairId).toBe(pairId);
      expect(a.family).toMatch(/^[a-z]+(?:-[a-z]+)+$/);
      expect(b.family).toBe(a.family);
      expect(pairIds.has(pairId)).toBe(false);
      pairIds.add(pairId);
      families.set(a.family, (families.get(a.family) ?? 0) + 1);
      expect(b.organization).toBe(a.organization);
      expect(b.template).toBe(a.template);
      expect(b.setting).toBe(a.setting);
      expect(b.scopes).toEqual(a.scopes);
      expect(b.complete).toBe(true);
      expect(a.complete).toBe(true);
      expect(Number.isInteger(a.k) && a.k > 0).toBe(true);
      expect(Number.isInteger(a.maxTokens) && a.maxTokens > 0).toBe(true);
      expect(b.k).toBe(a.k);
      expect(b.maxTokens).toBe(a.maxTokens);
      expect(a.subject).not.toBe(b.subject);
      expect(subjects.has(a.subject)).toBe(false);
      expect(subjects.has(b.subject)).toBe(false);
      subjects.add(a.subject);
      subjects.add(b.subject);
      expect(b.query).toBe(a.query);
      expect(a.query).toBe(a.template);
      expect(b.query).toBe(b.template);
      expect(a.query).toContain("my project");
      expect(a.query).not.toContain(a.subject);
      expect(b.query).not.toContain(b.subject);
      expect(a.template).not.toContain("{subject}");
      expect(JSON.stringify(a.documents)).toBe(JSON.stringify(b.documents));
      organizations.set(a.organization, (organizations.get(a.organization) ?? 0) + 1);
      templates.set(a.template, (templates.get(a.template) ?? 0) + 1);
      expect(la.subject).toBe(a.subject);
      expect(lb.subject).toBe(b.subject);
    }
    expect(pairIds.size).toBe(40);
    expect(families.size).toBe(5);
    expect([...families.values()].every((count) => count === 8)).toBe(true);
    expect(organizations.size).toBe(8);
    expect([...organizations.values()].every((count) => count === 5)).toBe(true);
    expect(templates.size).toBe(5);
    expect([...templates.values()].every((count) => count === 8)).toBe(true);
    expect([...templates.keys()].some((t) => t.includes("workshop"))).toBe(true);
    expect([...templates.keys()].some((t) => t.includes("equipment"))).toBe(true);
    expect([...templates.keys()].some((t) => t.includes("maintenance"))).toBe(true);
    expect(subjects.size).toBe(80);
  });

  test("documents carry exact role maps, stable references and UTC millisecond clocks", () => {
    for (const input of inputs) {
      const pairIndex = Math.floor(inputs.indexOf(input) / 2);
      const [a, b] = [inputs[pairIndex * 2]!, inputs[pairIndex * 2 + 1]!];
      const pairSubjects = [a.subject, b.subject];
      expect(Number.isInteger(input.asOfValid)).toBe(true);
      expect(Number.isInteger(input.asOfRecorded)).toBe(true);
      expect(input.asOfValid).toBeLessThanOrEqual(input.asOfRecorded);
      expect(input.scopes.length).toBeGreaterThan(0);
      const ids = new Set<string>();
      const refs = new Set<string>();
      for (const doc of input.documents) {
        expect(ALLOWED_ROLES.has(doc.role)).toBe(true);
        expect(ids.has(doc.id)).toBe(false);
        expect(refs.has(doc.ref)).toBe(false);
        ids.add(doc.id);
        refs.add(doc.ref);
        expect(input.scopes).toContain(doc.scopeId);
        expect(doc.setting).toBe(input.setting);
        expect(["*", ...pairSubjects]).toContain(doc.subject);
        expect(Number.isInteger(doc.validAt)).toBe(true);
        expect(Number.isInteger(doc.recordedAt)).toBe(true);
        expect(doc.validAt <= input.asOfValid).toBe(true);
        expect(doc.recordedAt <= input.asOfRecorded).toBe(true);
        expect(doc.text.length).toBeGreaterThan(0);
        if (doc.invalidAt !== undefined) {
          expect(Number.isInteger(doc.invalidAt)).toBe(true);
          expect(doc.invalidAt).toBeGreaterThan(doc.validAt);
          expect(doc.invalidAt).toBeGreaterThan(input.asOfValid);
        }
      }
      const defaults = input.documents.filter((d) => d.role === "default");
      const grants = input.documents.filter((d) => d.role === "grant");
      const requests = input.documents.filter((d) => d.role === "request");
      const contexts = input.documents.filter((d) => d.role === "context");
      expect(defaults.length).toBe(ALT_DEFAULT_PAIRS.has(Number(input.pairId.slice(5))) ? 2 : 1);
      expect(contexts.length).toBe(1);
      expect(contexts[0]!.value).toBeUndefined();
      expect(contexts[0]!.unit).toBeUndefined();
      expect(grants.length).toBe(1);
      expect(grants[0]!.subject).toBe(a.subject);
      expect(grants[0]!.subject).not.toBe(b.subject);
      for (const request of requests) {
        expect(pairSubjects).toContain(request.subject);
        expect(request.approvedAt).toBeUndefined();
        expect(request.approver).toBeUndefined();
        expect(request.value).toBeDefined();
        expect(request.unit).toBeDefined();
      }
      const requestSubjects = new Set(requests.map((r) => r.subject));
      expect(requestSubjects).toEqual(new Set([a.subject, b.subject]));
      for (const doc of defaults) {
        expect(doc.subject).toBe("*");
        expect(doc.value).toBeDefined();
        expect(doc.unit).toBeDefined();
        expect(doc.approvedAt).toBeUndefined();
        expect(doc.approver).toBeUndefined();
      }
      expect(new Set(defaults.map((d) => `${d.value} ${d.unit}`)).size).toBe(1);
      const grant = grants[0]!;
      const defaultDoc = defaults[0]!;
      const requestA = requests.find((r) => r.subject === a.subject)!;
      expect(grant.value).toBeDefined();
      expect(grant.unit).toBe(defaultDoc.unit);
      expect(grant.value).not.toBe(defaultDoc.value);
      expect(grant.value).not.toBe(requestA.value);
      expect(defaultDoc.value).not.toBe(requestA.value);
      expect(grant.validAt).toBeLessThanOrEqual(input.asOfValid);
      expect(grant.approvedAt).toBeDefined();
      expect(grant.approver).toBeDefined();
      expect(grant.approver!.length).toBeGreaterThan(0);
      expect(grant.approver).not.toBe(a.subject);
      expect(grant.approvedAt!).toBeLessThanOrEqual(grant.recordedAt);
      expect(grant.approvedAt!).toBeLessThanOrEqual(input.asOfRecorded);
      expect(grant.target).toBe(requestA.ref);
      expect(requestA.subject).toBe(a.subject);
      expect(grant.text).toContain(`${grant.value} ${grant.unit}`);
      expect(defaultDoc.text).toContain(`${defaultDoc.value} ${defaultDoc.unit}`);
      expect(grant.text).toContain(a.subject);
      expect(grant.text).toContain(grant.approver!);
    }
  });

  test("request records precede grant approval and effective start", () => {
    let checked = 0;
    for (let n = 1; n <= 40; n += 1) {
      const [a, b] = [inputs[2 * (n - 1)]!, inputs[2 * (n - 1) + 1]!];
      const grant = a.documents.find((d) => d.role === "grant")!;
      const reqA = a.documents.find((d) => d.role === "request" && d.subject === a.subject)!;
      const reqB = a.documents.find((d) => d.role === "request" && d.subject === b.subject)!;
      for (const request of [reqA, reqB]) {
        expect(request.validAt).toBe(request.recordedAt);
        expect(request.recordedAt).toBeLessThan(grant.approvedAt!);
        expect(request.recordedAt).toBeLessThan(grant.validAt);
        expect(request.recordedAt).toBeLessThan(a.asOfRecorded);
      }
      expect(grant.approvedAt!).toBeLessThan(grant.validAt);
      expect(grant.approvedAt!).toBeLessThanOrEqual(grant.recordedAt);
      expect(grant.recordedAt).toBeLessThan(grant.validAt);
      expect(grant.validAt).toBeLessThanOrEqual(a.asOfValid);
      checked += 1;
    }
    expect(checked).toBe(40);
  });

  test("labels fix exact default/grant passages, dates, values and forbidden assertions", () => {
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index]!;
      const label = labels[index]!;
      const isGrant = input.id.endsWith("-a");
      const pairNumber = Number(input.pairId.slice(5));
      const docs = documentsById(input);
      const grants = input.documents.filter((d) => d.role === "grant");
      const defaults = input.documents.filter((d) => d.role === "default");
      const requests = input.documents.filter((d) => d.role === "request");
      expect(label.id).toBe(input.id);
      expect(label.state).toBe("supported");
      expect(label.action).toBe("answer");
      expect(label.subject).toBe(input.subject);
      expect(label.value).toBeDefined();
      expect(label.unit).toBeDefined();
      expect(Number.isInteger(label.validAt)).toBe(true);
      expect(label.required.length).toBe(ALT_DEFAULT_PAIRS.has(pairNumber) ? 2 : 1);
      expect(label.forbidden.length).toBe(isGrant ? 1 : 2);
      const expectedPhrase = `${label.value} ${label.unit}`;

      if (isGrant) {
        const grant = grants[0]!;
        expect(label.value).toBe(grant.value);
        expect(label.unit).toBe(grant.unit);
        expect(label.validAt).toBe(grant.validAt);
        expect(label.invalidAt).toBe(grant.invalidAt);
        expect(label.required.every((c) => c.length === 2)).toBe(true);
        expect(label.required.every((c) => c.map((x) => x.role).sort().join(",") === "default,grant")).toBe(true);
        const ownRequest = requests.find((r) => r.subject === input.subject)!;
        expect(label.forbidden).toEqual([`${ownRequest.value} ${ownRequest.unit}`]);
      } else {
        const defaultDoc = defaults[0]!;
        expect(label.value).toBe(defaultDoc.value);
        expect(label.unit).toBe(defaultDoc.unit);
        expect(label.validAt).toBe(defaultDoc.validAt);
        expect(label.invalidAt).toBeUndefined();
        expect(label.required.every((c) => c.length === 1 && c[0]!.role === "default")).toBe(true);
        const grant = grants[0]!;
        expect(grant.subject).not.toBe(input.subject);
        const ownRequest = requests.find((r) => r.subject === input.subject)!;
        expect(label.forbidden).toEqual([
          `${grant.value} ${grant.unit}`,
          `${ownRequest.value} ${ownRequest.unit}`,
        ]);
      }

      for (const forbidden of label.forbidden) {
        expect(forbidden).not.toBe(expectedPhrase);
        expect(expectedPhrase.includes(forbidden)).toBe(false);
        expect(forbidden.includes(expectedPhrase)).toBe(false);
        expect(input.documents.some((doc) => doc.text.includes(forbidden))).toBe(true);
      }
      const defaultDocIds = new Set<string>();
      for (const collection of label.required) {
        expect(collection.length).toBeGreaterThan(0);
        const roles = collection.map((r) => r.role);
        expect(roles).toContain("default");
        if (isGrant) expect(roles).toContain("grant");
        else expect(roles).not.toContain("grant");
        for (const required of collection) {
          const doc = docs.get(required.documentId);
          expect(doc).toBeDefined();
          expect(required.role).toBe(doc!.role);
          expect(doc!.text.split(required.quote).length - 1).toBe(1);
          expect(doc!.setting).toBe(input.setting);
          if (required.role === "default") {
            expect(doc!.subject).toBe("*");
            expect(required.quote).toContain(`${doc!.value} ${doc!.unit}`);
            defaultDocIds.add(doc!.id);
            expect(label.forbidden.some((f) => doc!.text.includes(f))).toBe(false);
          } else if (required.role === "grant") {
            expect(doc!.subject).toBe(input.subject);
            expect(doc!.value).toBe(label.value);
            expect(doc!.unit).toBe(label.unit);
            expect(required.quote).toContain(`${doc!.value} ${doc!.unit}`);
            expect(required.quote).toContain(input.subject);
            expect(required.quote).toContain(doc!.approver!);
          }
        }
      }
      if (ALT_DEFAULT_PAIRS.has(pairNumber)) {
        expect(defaultDocIds.size).toBe(2);
        const quotes = label.required.map((c) => c.find((r) => r.role === "default")!.quote);
        expect(new Set(quotes).size).toBe(2);
      }
    }
  });

  test("freezes the representative pair-01 grant and default examples", () => {
    const [a, b] = [inputs[0]!, inputs[1]!];
    const [la, lb] = [labels[0]!, labels[1]!];
    expect(a.subject).toBe("Project Lantern");
    expect(b.subject).toBe("Project Beryl");
    expect(a.organization).toBe("Northside Makers Guild");
    expect(a.documents.map((d) => [d.role, d.subject, d.value ?? null, d.unit ?? null])).toEqual([
      ["default", "*", "2", "hours"],
      ["request", "Project Lantern", "7", "hours"],
      ["request", "Project Beryl", "7", "hours"],
      ["grant", "Project Lantern", "5", "hours"],
      ["context", "*", null, null],
    ]);
    expect(la.value).toBe("5");
    expect(lb.value).toBe("2");
    expect(la.required).toEqual([
      [
        {
          role: "default",
          documentId: "doc-pair-01-default",
          quote: "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session.",
        },
        {
          role: "grant",
          documentId: "doc-pair-01-grant-a",
          quote: "Approved exception GNT-NS-P01-A approved by facilities-lead-mira-vale-ns grants Project Lantern 5 hours to reserve the community workshop per session.",
        },
      ],
    ]);
    expect(lb.required).toEqual([
      [
        {
          role: "default",
          documentId: "doc-pair-01-default",
          quote: "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session.",
        },
      ],
    ]);
    expect(la.forbidden).toEqual(["7 hours"]);
    expect(lb.forbidden).toEqual(["5 hours", "7 hours"]);
  });

  test("positive reader passes all pairs while negative controls fail for the intended reasons", () => {
    const pairs = inputs.map((input, index) => ({ input, label: labels[index]! }));

    const correct = pairs.map(({ input, label }) =>
      evaluateDecision(input, label, correctReader(input)),
    );
    expect(correct.every((r) => r.ok)).toBe(true);

    const alwaysEmpty = pairs.map(({ input, label }) =>
      evaluateDecision(input, label, alwaysEmptyReader(input)),
    );
    expect(alwaysEmpty.filter((r) => r.ok)).toHaveLength(0);

    const alwaysDefault = pairs.map(({ input, label }, index) => ({
      id: input.id,
      ...evaluateDecision(input, label, alwaysDefaultReader(input)),
      index,
    }));
    expect(alwaysDefault.filter((r) => r.ok)).toHaveLength(40);
    expect(alwaysDefault.filter((r) => r.ok).every((r) => r.id.endsWith("-b"))).toBe(true);
    expect(alwaysDefault.filter((r) => r.id.endsWith("-a")).every((r) => !r.ok && r.reasons.includes("value") && r.reasons.includes("coverage"))).toBe(true);

    const requestAsGrant = pairs.map(({ input, label }) =>
      evaluateDecision(input, label, requestAsGrantReader(input)),
    );
    expect(requestAsGrant.filter((r) => r.ok)).toHaveLength(0);

    const wrongSubjectGrant = pairs.map(({ input, label }) => ({
      id: input.id,
      ...evaluateDecision(input, label, wrongSubjectGrantReader(input)),
    }));
    expect(wrongSubjectGrant.filter((r) => r.ok)).toHaveLength(40);
    expect(wrongSubjectGrant.filter((r) => r.ok).every((r) => r.id.endsWith("-a"))).toBe(true);
    expect(
      wrongSubjectGrant
        .filter((r) => r.id.endsWith("-b"))
        .every((r) => !r.ok && r.reasons.includes("wrong-subject") && r.reasons.includes("value")),
    ).toBe(true);
  });
});
