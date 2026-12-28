import { describe, expect, test } from "bun:test";
import { createInspectorHandler } from "../src/index.ts";

const SCOPE = "scope:p96-handler";
const QUOTE = "The park opens at dawn.";
function snapshot(revision = 4) {
  const item = {
    id: "ev-1", evidenceId: "ev-1", kind: "evidence", quote: QUOTE, sourceQuote: QUOTE,
    revision, changeReason: "Corrected gate time", affectedSection: "hours", jobState: "ready",
  };
  return {
    scopeId: SCOPE, scope: SCOPE, grant: true, grantState: "granted", authorized: true,
    evidence: [item], items: [item], selectedId: "ev-1",
  };
}

describe("p96 mounted HTTP review handler", () => {
  test("forwards view, selection, format and Accept into the mounted router", async () => {
    const handler = createInspectorHandler({
      review: { scopeId: SCOPE, subjectLabel: "Dispatch review", snapshot: snapshot() },
    });
    const response = await handler(
      new Request("http://localhost/ui/review?view=open_evidence&selected=ev-1&format=json"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("application/json");
    const payload = JSON.parse(await response.text()) as Record<string, any>;
    expect(payload.view).toBe("open_evidence");
    expect(payload.selectedId).toBe("ev-1");
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].id).toBe("ev-1");
    expect(payload.items[0].quote).toBe(QUOTE);

    const byAccept = await handler(
      new Request("http://localhost/ui/review?view=open_evidence&selected=ev-1", {
        headers: { accept: "application/json" },
      }),
    );
    expect(byAccept.headers.get("content-type") ?? "").toContain("application/json");
    expect(JSON.parse(await byAccept.text()).view).toBe("open_evidence");
  });

  test("routes refresh_preview and evidence helper paths through the selected view", async () => {
    const handler = createInspectorHandler({
      review: { scopeId: SCOPE, subjectLabel: "Dispatch review", snapshot: snapshot() },
    });
    const refresh = await handler(
      new Request("http://localhost/ui/review?view=refresh_preview&selected=ev-1&format=json"),
    );
    expect(refresh.status).toBe(200);
    expect(refresh.headers.get("content-type") ?? "").toContain("application/json");
    const refreshed = JSON.parse(await refresh.text()) as Record<string, any>;
    expect(refreshed.view).toBe("refresh_preview");
    expect(refreshed.selectedId).toBe("ev-1");
    expect(refreshed.selectionPreserved).toBe(true);
    expect(refreshed.items[0].quote).toBe(QUOTE);

    const refreshHtml = await handler(
      new Request("http://localhost/ui/review/refresh-preview?selected=ev-1"),
    );
    expect(refreshHtml.status).toBe(200);
    expect(refreshHtml.headers.get("content-type") ?? "").toContain("text/html");
    expect(await refreshHtml.text()).toContain("ev-1");

    const evidence = await handler(
      new Request("http://localhost/ui/review/evidence/ev-1?format=json"),
    );
    expect(evidence.status).toBe(200);
    expect(evidence.headers.get("content-type") ?? "").toContain("application/json");
    const selected = JSON.parse(await evidence.text()) as Record<string, any>;
    expect(selected.view).toBe("open_evidence");
    expect(selected.selectedId).toBe("ev-1");
    expect(selected.items[0].quote).toBe(QUOTE);
  });
});
