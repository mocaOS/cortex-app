import { describe, expect, test } from "bun:test";
import {
  isManagedPageSectionMetadata,
  isManagedPageSelectorRow,
  isManualPageSectionMetadata,
  managedSectionRefFromPageClaim,
  managedSectionRefOfBelief,
  projectLivePageSections,
  questionSectionIsActive,
  questionSectionStatusInView,
} from "../src/internal/page-projection-seam.ts";

describe("w109 lane 4 page projection seam", () => {
  test("classifies managed/manual origins and preserves manual isolation", () => {
    expect(isManagedPageSectionMetadata({ pageOrigin: "managed" })).toBe(true);
    expect(isManagedPageSectionMetadata({ pageManaged: true })).toBe(true);
    expect(isManagedPageSectionMetadata({ pageOrigin: "manual" })).toBe(false);
    expect(isManagedPageSectionMetadata(null)).toBe(false);
    expect(isManualPageSectionMetadata({ pageOrigin: "manual" })).toBe(true);
    expect(isManualPageSectionMetadata({ pageOrigin: "managed", pageManaged: true })).toBe(false);
  });

  test("parses canonical page claim refs and selector rows defensively", () => {
    expect(managedSectionRefFromPageClaim("page:routes#stops", {})).toEqual({
      slug: "routes",
      sectionKey: "stops",
    });
    expect(
      managedSectionRefFromPageClaim("page:routes#stops", { sectionKey: "override" }),
    ).toEqual({ slug: "routes", sectionKey: "override" });
    expect(managedSectionRefFromPageClaim("page:routes", {})).toBeUndefined();
    expect(managedSectionRefFromPageClaim("other:routes#stops", {})).toBeUndefined();
    expect(managedSectionRefFromPageClaim("page:#stops", {})).toBeUndefined();
    expect(
      managedSectionRefOfBelief({
        claimKey: "page:routes#stops",
        metadata: { pageOrigin: "manual" },
      }),
    ).toBeUndefined();
    expect(
      managedSectionRefOfBelief({
        claimKey: "page:routes#stops",
        metadata: { pageManaged: true },
      }),
    ).toEqual({ slug: "routes", sectionKey: "stops" });
    expect(isManagedPageSelectorRow("page:routes", null)).toBe(true);
    expect(isManagedPageSelectorRow("x", '{"pageManaged":true}')).toBe(true);
    expect(isManagedPageSelectorRow("x", "{malformed")).toBe(false);
    expect(isManagedPageSelectorRow("x", "null")).toBe(false);
    expect(isManagedPageSelectorRow("x", '{"pageOrigin":"manual"}')).toBe(false);
  });

  test("projects managed sections over active question text and passes manual sections through", () => {
    const manual = { beliefId: "b-manual", sectionKey: "note", body: "manual" };
    const unchanged = { beliefId: "b-same", sectionKey: "same", body: "same body" };
    const revised = { beliefId: "b-rev", sectionKey: "rev", body: "old body" };
    const withheld = { beliefId: "b-withheld", sectionKey: "cold", body: "stale" };
    const page = { sections: [manual, unchanged, revised, withheld] };
    const managed = new Set(["b-same", "b-rev", "b-withheld"]);
    const question = {
      sections: [
        { sectionKey: "note", status: "active", text: "question note must not override manual" },
        { sectionKey: "same", status: "active", text: "same body" },
        { sectionKey: "rev", status: "active", text: "new body" },
        { sectionKey: "cold", status: "contested", text: "ignored" },
      ],
    };
    expect(questionSectionStatusInView(question, "rev")).toBe("active");
    expect(questionSectionStatusInView(question, "cold")).toBe("contested");
    expect(questionSectionStatusInView(null, "rev")).toBeUndefined();
    expect(questionSectionIsActive(question, "rev")).toBe(true);
    expect(questionSectionIsActive(question, "cold")).toBe(false);
    const projected = projectLivePageSections(page, managed, question);
    expect(projected.map((section) => section.sectionKey)).toEqual(["note", "same", "rev"]);
    expect(projected[0]).toBe(manual);
    expect(projected[1]).toBe(unchanged);
    expect(projected[2]).not.toBe(revised);
    expect(projected[2]!.body).toBe("new body");
  });
});
