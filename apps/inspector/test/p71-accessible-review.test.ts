/**
 * Wave 71 — accessible plain-language EN/DE subject-review, model-consent and
 * deletion-scope renderers. Pure string/DOM-contract tests: dictionary parity,
 * landmarks and ARIA references, native controls, technical-ID disclosure and
 * escaping.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  P71_DE_MESSAGES,
  P71_EN_MESSAGES,
  P71_LOCALES,
  P71_MESSAGES,
  escapeP71Html,
  normalizeP71Locale,
  p71Message,
  renderDeletionScopeNotice,
  renderModelConsentPanel,
  renderSubjectKnowledgeView,
  type P71MessageKey,
} from "../src/p71-accessible-review.ts";

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

function placeholders(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "").sort();
}

function hasMalformedBraces(value: string): boolean {
  return /[{}]/u.test(value.replace(PLACEHOLDER, ""));
}

function idsOf(html: string): string[] {
  return [...html.matchAll(/\sid="([^"]+)"/gu)].map((match) => match[1] ?? "");
}

function assertUniqueIds(html: string): void {
  const ids = idsOf(html);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  expect(duplicates).toEqual([]);
}

function assertAriaReferences(html: string): void {
  const ids = new Set(idsOf(html));
  expect(ids.size).toBeGreaterThan(0);
  for (const match of html.matchAll(/\saria-(?:labelledby|describedby)="([^"]+)"/gu)) {
    for (const ref of (match[1] ?? "").split(/\s+/u).filter(Boolean)) {
      expect(ids.has(ref)).toBe(true);
    }
  }
}

function primaryText(html: string): string {
  return html
    .replace(/<details\b[\s\S]*?<\/details>/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ")
    .trim();
}

describe("EN/DE dictionary parity and plain-language hygiene", () => {
  test("complete key set, matching placeholders, no empty or untranslated entries", () => {
    const en = P71_EN_MESSAGES as Record<string, string>;
    const de = P71_DE_MESSAGES as Record<string, string>;
    const enKeys = Object.keys(en).sort();
    const deKeys = Object.keys(de).sort();
    expect(enKeys).toEqual(deKeys);
    for (const key of enKeys) {
      const enValue = en[key] ?? "";
      const deValue = de[key] ?? "";
      expect(enValue.trim().length).toBeGreaterThan(0);
      expect(deValue.trim().length).toBeGreaterThan(0);
      expect(hasMalformedBraces(enValue)).toBe(false);
      expect(hasMalformedBraces(deValue)).toBe(false);
      expect(placeholders(enValue)).toEqual(placeholders(deValue));
      if (enValue === deValue) {
        const literal = enValue.replace(PLACEHOLDER, "");
        expect(/[A-Za-zÀ-ÿ]/u.test(literal)).toBe(false);
      }
    }
    expect(P71_LOCALES).toEqual(["en", "de"]);
    expect(P71_MESSAGES.en).toBe(P71_EN_MESSAGES);
    expect(P71_MESSAGES.de).toBe(P71_DE_MESSAGES);
  });

  test("primary labels contain zero internal hash/bucket jargon", () => {
    const jargon = /\b(?:hash|bucket|shard|embedder|embedding|vector|bm25|scope id|record id)\b|scope:/iu;
    for (const [key, value] of Object.entries(P71_EN_MESSAGES)) {
      if (key.includes(".technical.")) continue;
      expect(jargon.test(value)).toBe(false);
    }
    for (const [key, value] of Object.entries(P71_DE_MESSAGES)) {
      if (key.includes(".technical.")) continue;
      expect(/\b(?:hash|bucket|shard|embedder|embedding|vektor|bm25|bereichs-id|datensatz-id)\b|scope:/iu.test(value)).toBe(false);
    }
  });

  test("locale normalization, interpolation and escaping are pure", () => {
    expect(normalizeP71Locale("de-DE")).toBe("de");
    expect(normalizeP71Locale("de_AT")).toBe("de");
    expect(normalizeP71Locale("fr")).toBe("en");
    expect(normalizeP71Locale(undefined)).toBe("en");
    expect(p71Message("en", "subject.countMany", { count: 3 })).toBe("3 entries");
    expect(p71Message("de", "subject.countMany", { count: 3 })).toBe("3 Einträge");
    expect(escapeP71Html('<a href="x">&\'`</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&#96;&lt;/a&gt;");
  });

  test("display-only module uses no environment variables", () => {
    const source = readFileSync(new URL("../src/p71-accessible-review.ts", import.meta.url), "utf8");
    expect(source).not.toContain(["process", "env"].join("."));
  });
});

describe("renderSubjectKnowledgeView", () => {
  test("plain-language subject view with landmarks, live status and collapsible technical IDs", () => {
    const html = renderSubjectKnowledgeView({
      locale: "en",
      subjectName: "Ada Lovelace",
      scopeName: "Team notes",
      items: [
        {
          id: "rec_0123456789abcdef",
          label: "Prefers morning reminders",
          summary: "Reminders arrive before 9am.",
          status: "confirmed",
          updatedAt: "2026-12-25",
          source: "Email",
          technical: {
            hash: "sha256:deadbeef",
            bucket: "bucket-7",
            scopeId: "scope:private",
          },
        },
      ],
      technical: { recordId: "ent_42" },
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).toContain('role="region"');
    expect(html).toContain('lang="en"');
    expect(html).toContain('aria-labelledby="p71-subject-review-title"');
    expect(html).toContain('aria-describedby="p71-subject-review-intro"');
    expect(html).toContain('<h2 id="p71-subject-review-title">What is known about you</h2>');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).toContain("<details");
    expect(html).toContain("<summary>Technical details</summary>");
    expect(html).not.toContain("<details open");

    const primary = primaryText(html);
    expect(primary).toContain("Ada Lovelace");
    expect(primary).toContain("Team notes");
    expect(primary).toContain("1 entry");
    expect(primary).toContain("Prefers morning reminders");
    expect(primary).toContain("Reminders arrive before 9am.");
    expect(primary).toContain("Confirmed");
    expect(primary).toContain("Last updated 2026-12-25");
    expect(primary).toContain("Source: Email");
    expect(primary).not.toContain("rec_0123456789abcdef");
    expect(primary).not.toContain("sha256:deadbeef");
    expect(primary).not.toContain("bucket-7");
    expect(primary).not.toContain("scope:private");
    expect(primary).not.toContain("ent_42");
    expect(primary).not.toMatch(/\b(?:hash|bucket|shard)\b/iu);

    expect(html).toContain("<dt>Entry ID</dt><dd><code>rec_0123456789abcdef</code></dd>");
    expect(html).toContain("<dt>Storage bucket</dt><dd><code>bucket-7</code></dd>");
    expect(html).toContain("<dt>Record ID</dt><dd><code>ent_42</code></dd>");
  });

  test("empty view and German localization stay accessible and plain", () => {
    const html = renderSubjectKnowledgeView({ locale: "de", subjectName: "", items: [] });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).toContain('lang="de"');
    expect(html).toContain('<h2 id="p71-subject-review-title">Was über Sie bekannt ist</h2>');
    expect(html).toContain("Derzeit sind keine Angaben zu dieser Person gespeichert.");
    expect(html).toContain('role="status"');
    expect(primaryText(html)).toContain("Diese Person");
    expect(html).toContain("<details");
    expect(html).toContain("<summary>Technische Details</summary>");
  });

  test("escapes dynamic subject, label, status and technical identifiers", () => {
    const html = renderSubjectKnowledgeView({
      subjectName: '<script>alert("x")</script>',
      items: [
        {
          id: 'rec_1"><svg onload=1>',
          label: "<img src=x onerror=1>",
          status: "unexpected-status",
          technical: { hash: '"><script>h()</script>' },
        },
      ],
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<svg onload");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("Status unknown");
    expect(primaryText(html)).not.toContain("unexpected-status");
  });
});

describe("renderModelConsentPanel", () => {
  test("explicit Grant / Keep local / Withdraw controls with status and facts", () => {
    const html = renderModelConsentPanel({
      locale: "en",
      modelName: "Local English and German embedder",
      modelId: "org/model@384:q8",
      provider: "Local runtime",
      endpoint: "http://127.0.0.1:4000/embeddings",
      consentId: "consent_123",
      status: "pending",
      dataSent: ["Meeting notes", "Follow-up task"],
      storage: "On this device only",
      cost: "Free",
      undo: "Choose Withdraw or Keep local",
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-labelledby="p71-model-consent-title"');
    expect(html).toContain('<h2 id="p71-model-consent-title">Model consent</h2>');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Waiting for your choice");
    expect(html).toContain("<fieldset");
    expect(html).toContain("<legend");
    expect(html).toContain('role="group"');
    expect(html).toContain('name="consent" value="grant"');
    expect(html).toContain('name="consent" value="keep_local"');
    expect(html).toContain('name="consent" value="withdraw"');
    expect(html).toContain(">Grant</button>");
    expect(html).toContain(">Keep local</button>");
    expect(html).toContain(">Withdraw</button>");
    expect(html).toContain('type="submit"');
    expect(html).toContain('aria-label="Grant consent for external processing with Local English and German embedder"');
    expect(html).toContain('aria-label="Keep information local for Local English and German embedder"');
    expect(html).toContain('aria-label="Withdraw consent for external processing with Local English and German embedder"');

    const primary = primaryText(html);
    expect(primary).toContain("Meeting notes");
    expect(primary).toContain("Follow-up task");
    expect(primary).toContain("On this device only");
    expect(primary).toContain("Free");
    expect(primary).toContain("Choose Withdraw or Keep local");
    expect(primary).not.toContain("org/model@384:q8");
    expect(primary).not.toContain("http://127.0.0.1:4000/embeddings");
    expect(primary).not.toContain("consent_123");
    expect(primary).not.toContain("Local runtime");

    expect(html).toContain("<dt>Model ID</dt><dd><code>org/model@384:q8</code></dd>");
    expect(html).toContain("<summary>Technical details</summary>");
  });

  test("current status marks the matching explicit control and announces state", () => {
    const cases = [
      ["granted", "Granted", "grant"],
      ["local_only", "Kept local", "keep_local"],
      ["withdrawn", "Withdrawn", "withdraw"],
    ] as const;
    for (const [status, label, action] of cases) {
      const html = renderModelConsentPanel({ modelName: "Model", status });
      assertAriaReferences(html);
      assertUniqueIds(html);
      expect(html).toContain(label);
      const button = html.match(new RegExp(`<button[^>]*value="${action}"[^>]*>`, "u"))?.[0] ?? "";
      expect(button).toContain('aria-pressed="true"');
      const otherActions = ["grant", "keep_local", "withdraw"].filter((item) => item !== action);
      for (const other of otherActions) {
        const otherButton =
          html.match(new RegExp(`<button[^>]*value="${other}"[^>]*>`, "u"))?.[0] ?? "";
        expect(otherButton).toContain('aria-pressed="false"');
      }
    }
    const emptyData = renderModelConsentPanel({
      modelName: "Model",
      status: "local_only",
      dataSent: [],
    });
    expect(emptyData).toContain("Nothing is sent");
  });

  test("German consent panel localizes all explicit controls", () => {
    const html = renderModelConsentPanel({
      locale: "de",
      modelName: "Lokales Modell",
      modelId: "org/modell",
      status: "local_only",
      dataSent: ["Gesprächsnotizen"],
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).toContain('lang="de"');
    expect(html).toContain("Zustimmung für Modelle");
    expect(html).toContain(">Erlauben</button>");
    expect(html).toContain(">Nur lokal</button>");
    expect(html).toContain(">Widerrufen</button>");
    expect(html).toContain("Lokal geblieben");
    expect(html).toContain("Gesendete Daten");
    expect(html).toContain("Gesprächsnotizen");
    expect(html).not.toContain(">Grant</button>");
    expect(html).not.toContain(">Keep local</button>");
    expect(html).not.toContain(">Withdraw</button>");
    expect(primaryText(html)).not.toContain("org/modell");
  });

  test("escapes model name, data and technical IDs", () => {
    const html = renderModelConsentPanel({
      modelName: '<script>m()</script>',
      dataSent: ["<b>bold</b>"],
      storage: '"><img src=x onerror=1>',
      modelId: '"><script>id</script>',
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>bold</b>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;m()&lt;/script&gt;");
  });
});

describe("renderDeletionScopeNotice", () => {
  test("states local-only deletion scope and offline replica/backup limits", () => {
    const html = renderDeletionScopeNotice({
      locale: "en",
      localStatus: "deleted",
      offlineReplicas: 2,
      offlineBackups: null,
      knownCopies: ["Laptop backup <old>"],
      scopeId: "scope:private",
      requestId: "del_123",
      certificateId: "dcert_abc",
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-labelledby="p71-deletion-scope-title"');
    expect(html).toContain('<h2 id="p71-deletion-scope-title">What deletion covers</h2>');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('lang="en"');
    expect(html).toContain('aria-labelledby="p71-deletion-scope-local-title"');
    expect(html).toContain('aria-labelledby="p71-deletion-scope-offline-title"');

    const primary = primaryText(html);
    expect(primary).toContain("Local only");
    expect(primary).toContain("This device");
    expect(primary).toContain("Your information was deleted from this local copy.");
    expect(primary).toContain("Offline replicas and backups");
    expect(primary).toContain(
      "Offline replicas and backups may still contain a copy. Deletion here does not reach them until they reconnect, synchronise or are restored; they must be deleted separately.",
    );
    expect(primary).toContain(
      "Cortex cannot prove erasure on an offline replica or backup that has not been connected.",
    );
    expect(primary).toContain("Known offline copies");
    expect(primary).toContain("Laptop backup <old>");
    expect(primary).not.toContain("scope:private");
    expect(primary).not.toContain("del_123");
    expect(primary).not.toContain("dcert_abc");
    expect(html).toContain("Laptop backup &lt;old&gt;");
    expect(html).toContain("<dd>2</dd>");
    expect(html).toContain("<dd>Number unknown</dd>");
    expect(html).toContain("<dt>Scope ID</dt><dd><code>scope:private</code></dd>");
    expect(html).toContain("<summary>Technical details</summary>");
  });

  test("German deletion notice and pending/requested framing", () => {
    const html = renderDeletionScopeNotice({
      locale: "de",
      localStatus: "pending",
      offlineReplicas: 1,
      offlineBackups: 3,
      knownCopies: ["Alte Sicherung"],
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).toContain('lang="de"');
    expect(html).toContain("Was eine Löschung umfasst");
    expect(html).toContain("Nur lokal");
    expect(html).toContain("Offline-Replikate und Sicherungen");
    expect(html).toContain(
      "Offline-Replikate und Sicherungen können noch eine Kopie enthalten. Die Löschung hier erreicht sie erst, wenn sie sich wieder verbinden, abgleichen oder wiederhergestellt werden; sie müssen separat gelöscht werden.",
    );
    expect(html).toContain(
      "Cortex kann die Löschung auf einem Offline-Replikat oder einer Sicherung nicht nachweisen, solange es nicht verbunden war.",
    );
    expect(html).toContain("Die Löschung aus dieser lokalen Kopie steht noch aus.");
    expect(html).toContain("Bekannte Offline-Kopien");
    expect(html).toContain("Alte Sicherung");
    expect(html).not.toContain("What deletion covers");
    expect(html).not.toContain("Local only");

    const requested = renderDeletionScopeNotice({ locale: "en", localStatus: "requested" });
    expect(primaryText(requested)).toContain("Deletion from this local copy has been requested.");
    expect(requested).toContain("Number unknown");
  });

  test("escapes known copy names and technical fields", () => {
    const html = renderDeletionScopeNotice({
      knownCopies: ["<script>copy()</script>"],
      scopeId: '"><svg onload=1>',
    });
    assertAriaReferences(html);
    assertUniqueIds(html);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<svg onload");
    expect(html).toContain("&lt;script&gt;copy()&lt;/script&gt;");
  });
});

// Keep the exported message key union exercised so a renamed key is caught.
const EXERCISED_KEY: P71MessageKey = "consent.grant";
expect(p71Message("en", EXERCISED_KEY)).toBe("Grant");
