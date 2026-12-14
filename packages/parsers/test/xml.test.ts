/**
 * XML ingestion — ERP/JATS/config exports keep their tag names and attributes.
 *
 * The urgent regression these tests lock in: `.xml` files used to be routed
 * through the HTML parser, which stripped every tag and attribute. Fixtures
 * below are written to be attribute-heavy, namespace-prefixed, entity-laden and
 * hostile (billion laughs, malformed, oversized nesting) on purpose.
 */

import { describe, expect, test } from "bun:test";

import { looksLikeXml, xmlToMarkdown } from "../src/xml.ts";

// ---------------------------------------------------------------------------
// 1. Attribute-heavy ERP form-config export (self-closing elements, no text)
// ---------------------------------------------------------------------------

const ERP_FORM_CONFIG = `<?xml version="1.0" encoding="UTF-8"?>
<FormConfig name="InvoiceForm" version="2.1">
  <Section key="header" label="Kopfbereich">
    <Field id="F01" name="InvoiceDate" type="date" required="true" label="Rechnungsdatum" />
    <Field id="F02" name="CustomerName" type="string" required="true" label="Kundenname" maxLength="80" />
    <Column key="vat_rate" label="MwSt" width="12" align="right" />
  </Section>
</FormConfig>`;

describe("xmlToMarkdown — attribute-heavy ERP form config", () => {
  test("preserves every attribute name and value of self-closing elements", () => {
    const result = xmlToMarkdown(ERP_FORM_CONFIG, "invoice-form.xml");

    const expectedPairs = [
      'id="F01"',
      'name="InvoiceDate"',
      'type="date"',
      'required="true"',
      'label="Rechnungsdatum"',
      'id="F02"',
      'name="CustomerName"',
      'type="string"',
      'label="Kundenname"',
      'maxLength="80"',
      'key="vat_rate"',
      'label="MwSt"',
      'width="12"',
      'align="right"',
      'key="header"',
      'label="Kopfbereich"',
      'version="2.1"',
    ];
    for (const pair of expectedPairs) {
      expect(result.markdown).toContain(pair);
    }

    // Attribute-only elements survive as their own bullet lines.
    expect(result.markdown).toContain("- **Column** (key=\"vat_rate\", label=\"MwSt\", width=\"12\", align=\"right\")");
    expect(result.markdown).toContain('## Section (key="header", label="Kopfbereich")');
    expect(result.markdown.startsWith("# FormConfig: InvoiceForm")).toBe(true);

    expect(result.metadata).toEqual({ rootTag: "FormConfig", elements: 5, attributes: 19, truncated: false });
    expect(result.warnings).toEqual([]);
  });

  test("keeps the hierarchy: root bullet, H2 sections, nested bullets", () => {
    const result = xmlToMarkdown(ERP_FORM_CONFIG, "invoice-form.xml");
    const lines = result.markdown.split("\n");
    expect(lines[0]).toBe("# FormConfig: InvoiceForm");
    expect(lines[2]).toBe('- **FormConfig** (name="InvoiceForm", version="2.1")');
    const fields = lines.filter((line) => line.startsWith("  - **Field**"));
    expect(fields).toHaveLength(2);
    expect(fields[0]).toContain('id="F01"');
  });

  test("decodes entities inside attribute values", () => {
    const result = xmlToMarkdown('<Config label="Rechnung &amp; Gutschrift" owner="M&#xFC;ller" />');
    expect(result.markdown).toContain('label="Rechnung & Gutschrift"');
    expect(result.markdown).toContain('owner="Müller"');
  });

  test("quotes attribute values that contain double quotes", () => {
    const result = xmlToMarkdown(`<Config note='He said "hi"' />`);
    expect(result.markdown).toContain(`note='He said "hi"'`);
  });
});

// ---------------------------------------------------------------------------
// 2. Nested hierarchy, umlauts, entities, CDATA and namespace prefixes
// ---------------------------------------------------------------------------

const NESTED_INVOICE = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:example:erp" xmlns:erp="urn:example:erp-ext">
  <title>Rechnung &amp; Gutschrift</title>
  <customer id="C-42">M&#xFC;ller &amp; S&#246;hne GmbH</customer>
  <erp:Field id="F01" name="Betrag" currency="EUR">1.234,56 &#8364;</erp:Field>
  <notes><![CDATA[<b>Wichtig:</b> Zahlung & Fälligkeit -> 30 Tage]]></notes>
  <lines>
    <line no="1">Beratung</line>
    <line no="2">Umsatzsteuer 19&#37;</line>
  </lines>
</Invoice>`;

describe("xmlToMarkdown — nested, umlauts, entities, CDATA", () => {
  test("derives the title from a <title> child", () => {
    const result = xmlToMarkdown(NESTED_INVOICE, "rechnung.xml");
    expect(result.title).toBe("Rechnung & Gutschrift");
    expect(result.markdown.startsWith("# Rechnung & Gutschrift")).toBe(true);
  });

  test("falls back to the root element name plus a distinct filename", () => {
    const viaRoot = xmlToMarkdown("<Invoice><line>1</line></Invoice>", "rechnung-maerz-2024.xml");
    expect(viaRoot.title).toBe("Invoice — rechnung maerz 2024");

    const contained = xmlToMarkdown(
      '<configuration><add key="a" value="b" /></configuration>',
      "config.xml",
    );
    expect(contained.title).toBe("configuration");
  });

  test("keeps namespace declarations and qualified tag names readable", () => {
    const result = xmlToMarkdown(NESTED_INVOICE, "rechnung.xml");
    expect(result.markdown).toContain('- **Invoice** (xmlns="urn:example:erp", xmlns:erp="urn:example:erp-ext")');
    expect(result.markdown).toContain('## erp:Field (id="F01", name="Betrag", currency="EUR")');
    expect(result.markdown).not.toContain("erp%3AField");
  });

  test("decodes umlauts and standard/numeric XML entities in text", () => {
    const result = xmlToMarkdown(NESTED_INVOICE, "rechnung.xml");
    expect(result.markdown).toContain("Müller & Söhne GmbH");
    expect(result.markdown).toContain("1.234,56 €");
    expect(result.markdown).toContain("Umsatzsteuer 19%");
    expect(result.markdown).not.toContain("&#xFC;");
    expect(result.markdown).not.toContain("&amp;");
  });

  test("preserves CDATA content verbatim", () => {
    const result = xmlToMarkdown(NESTED_INVOICE, "rechnung.xml");
    expect(result.markdown).toContain("<b>Wichtig:</b> Zahlung & Fälligkeit -> 30 Tage");
    expect(result.markdown).toContain('## notes');
  });

  test("a DOCTYPE-looking sequence inside CDATA survives verbatim", () => {
    const xml = `<Config><notes><![CDATA[<!DOCTYPE inner [<!ENTITY x "y">]>]]></notes></Config>`;
    const result = xmlToMarkdown(xml, "cdata.xml");
    expect(result.markdown).toContain('<!DOCTYPE inner [<!ENTITY x "y">]>');
    expect(result.warnings.some((warning) => /entit/i.test(warning))).toBe(false);
  });

  test("renders one H2 per direct section and nested bullets below it", () => {
    const result = xmlToMarkdown(NESTED_INVOICE, "rechnung.xml");
    const sections = result.markdown.split("\n").filter((line) => line.startsWith("## "));
    expect(sections).toEqual([
      "## title",
      "## customer (id=\"C-42\")",
      "## erp:Field (id=\"F01\", name=\"Betrag\", currency=\"EUR\")",
      "## notes",
      "## lines",
    ]);
    expect(result.markdown).toContain("- **line** (no=\"1\"): Beratung");
    expect(result.markdown).toContain("- **line** (no=\"2\"): Umsatzsteuer 19%");
    expect(result.warnings).toEqual([]);
    expect(result.metadata.truncated).toBe(false);
  });

  test("keeps indentation bounded for pathological nesting", () => {
    let deep = "";
    for (let index = 0; index < 20; index += 1) deep += `<n${index}>`;
    for (let index = 19; index >= 0; index -= 1) deep += `</n${index}>`;
    const result = xmlToMarkdown(deep, "deep.xml");
    const deepest = result.markdown.split("\n").at(-1) as string;
    expect(deepest.length).toBeLessThan(80);
    expect(deepest).toContain("**n19**");
  });
});

// ---------------------------------------------------------------------------
// 3. Billion laughs / custom DTD entities must never expand
// ---------------------------------------------------------------------------

describe("xmlToMarkdown — entities from a custom DTD", () => {
  test("does not expand <!ENTITY ...> declarations and warns", () => {
    let declarations = '  <!ENTITY lol "lol">\n';
    for (let level = 1; level <= 9; level += 1) {
      const reference = level === 1 ? "&lol;" : `&lol${level - 1};`;
      declarations += `  <!ENTITY lol${level} "${reference.repeat(10)}">\n`;
    }
    const payload = `<?xml version="1.0"?>\n<!DOCTYPE lolz [\n${declarations}]>\n<lolz>&lol9;</lolz>`;

    const startedAt = performance.now();
    const result = xmlToMarkdown(payload, "lolz.xml");
    const elapsed = performance.now() - startedAt;

    expect(elapsed).toBeLessThan(250);
    expect(result.warnings.some((warning) => /entit/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /DOCTYPE/.test(warning))).toBe(true);
    expect(result.metadata.rootTag).toBe("lolz");
    expect(result.metadata.elements).toBe(1);
    // Custom entities stay literal — 10^9 copies were never produced.
    expect(result.markdown).toContain("&lol9;");
    expect(result.markdown).not.toContain("lollollol");
    expect(result.markdown.length).toBeLessThan(1_000);
  });

  test("strips DOCTYPE with an internal subset containing '>' characters", () => {
    const xml = `<!DOCTYPE Invoice [
      <!ENTITY xxe SYSTEM "file:///etc/passwd">
      <!ELEMENT Invoice (#PCDATA)>
    ]>
    <Invoice id="I-1">&xxe;</Invoice>`;
    const result = xmlToMarkdown(xml, "xxe.xml");
    expect(result.metadata.rootTag).toBe("Invoice");
    expect(result.markdown).not.toContain("file:///etc/passwd");
    expect(result.markdown).not.toContain("<!ENTITY");
    // The reference is not expanded to file contents.
    expect(result.markdown).toContain("&xxe;");
  });

  test("ignores processing instructions", () => {
    const result = xmlToMarkdown(`<?xml version="1.0"?>\n<?xml-stylesheet href="x.xsl"?>\n<Config mode="fast" />`);
    expect(result.markdown).not.toContain("xml-stylesheet");
    expect(result.markdown).toContain('mode="fast"');
  });
});

// ---------------------------------------------------------------------------
// 4. Bounds: maxDepth / maxNodes stop cleanly with truncated: true
// ---------------------------------------------------------------------------

describe("xmlToMarkdown — bounds", () => {
  test("stops at maxDepth without a stack overflow", () => {
    const depth = 300;
    let xml = "";
    for (let index = 0; index < depth; index += 1) xml += `<n${index}>`;
    for (let index = depth - 1; index >= 0; index -= 1) xml += `</n${index}>`;

    const result = xmlToMarkdown(xml, "deep.xml", { maxDepth: 8 });

    expect(result.metadata.truncated).toBe(true);
    expect(result.warnings.some((warning) => /maxDepth/.test(warning))).toBe(true);
    expect(result.metadata.elements).toBe(9);
    expect(result.markdown.length).toBeGreaterThan(0);
  });

  test("clamps maxDepth so an extreme caller value cannot overflow the stack", () => {
    const depth = 5_000;
    let xml = "";
    for (let index = 0; index < depth; index += 1) xml += `<n${index}>`;
    for (let index = depth - 1; index >= 0; index -= 1) xml += `</n${index}>`;

    const result = xmlToMarkdown(xml, "deep.xml", { maxDepth: 20_000 });

    expect(result.metadata.truncated).toBe(true);
    expect(result.metadata.elements).toBe(4_097);
    expect(result.warnings.some((warning) => /Stopped at nesting depth 4096/.test(warning))).toBe(true);
  });

  test("a huge maxDepth above the document depth still parses everything", () => {
    const depth = 300;
    let xml = "";
    for (let index = 0; index < depth; index += 1) xml += `<n${index}>`;
    for (let index = depth - 1; index >= 0; index -= 1) xml += `</n${index}>`;

    const result = xmlToMarkdown(xml, "deep.xml", { maxDepth: 20_000 });

    expect(result.metadata.truncated).toBe(false);
    expect(result.metadata.elements).toBe(300);
  });

  test("stops at maxNodes and reports the count it kept", () => {
    const items = Array.from({ length: 100 }, (_, index) => `<item id="i${index}" />`).join("");
    const result = xmlToMarkdown(`<root>${items}</root>`, "wide.xml", { maxNodes: 10 });

    expect(result.metadata.truncated).toBe(true);
    expect(result.metadata.elements).toBe(10);
    expect(result.warnings.some((warning) => /maxNodes/.test(warning))).toBe(true);
    expect(result.markdown).toContain('id="i7"');
    expect(result.markdown).not.toContain('id="i99"');
  });

  test("parses a large document under the default limits", () => {
    const items = Array.from({ length: 2_000 }, (_, index) => `<item id="i${index}" />`).join("");
    const result = xmlToMarkdown(`<root>${items}</root>`, "large.xml");
    expect(result.metadata.truncated).toBe(false);
    expect(result.metadata.elements).toBe(2_001);
    expect(result.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. looksLikeXml(): XML vs HTML
// ---------------------------------------------------------------------------

describe("looksLikeXml", () => {
  const positives = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Invoice xmlns="urn:example:erp">',
    "<!-- generated --><Config/>",
    "\uFEFF   <?xml version='1.0'?><erp:FormConfig/>",
    '<FormConfig name="InvoiceForm" version="2.1">',
    "<ns:Invoice><ns:Line/></ns:Invoice>",
    "<?xml-stylesheet href=\"a.xsl\"?><Invoice>",
    "<!DOCTYPE Invoice SYSTEM \"invoice.dtd\"><Invoice>",
  ];

  const negatives = [
    "<!DOCTYPE html><html><body><p>x</p></body></html>",
    '<!doctype html>\n<html lang="de">',
    '<html xmlns="http://www.w3.org/1999/xhtml">',
    "<div>hello</div>",
    "<p>hi</p>",
    "<head><meta charset=\"utf-8\"></head>",
    "<body>text</body>",
    "<article><h1>t</h1></article>",
    "<main><section><table><tr><td>x</td></tr></table></section></main>",
    "<ul><li>a</li></ul>",
    "<ol><li>a</li></ol>",
    "<span>x</span>",
    "<script>var x = 1;</script>",
    "<style>p { color: red }</style>",
    "<h1>headline</h1>",
    "<font color=\"red\">legacy</font>",
    "<center>legacy</center>",
    "<strike>legacy</strike>",
    "<frameset><frame src=\"a.html\"></frameset>",
    "<marquee>scroll</marquee>",
    "<tt>mono</tt>",
    "<big>big</big>",
    "<title>page title</title>",
    "<datalist id=\"options\"><option value=\"a\"></option></datalist>",
    "<search><input></search>",
    "plain text without markup",
    "{\"json\": true}",
    "",
    "   \n\t ",
  ];

  test("accepts XML prologs, non-HTML roots and comment-prefixed roots", () => {
    for (const head of positives) {
      expect(looksLikeXml(head)).toBe(true);
    }
  });

  test("rejects HTML documents and plain text", () => {
    for (const head of negatives) {
      expect(looksLikeXml(head)).toBe(false);
    }
  });

  test("rejects truncated heads whose root tag name is unterminated", () => {
    expect(looksLikeXml("<spa")).toBe(false);
    expect(looksLikeXml("<html")).toBe(false);
    expect(looksLikeXml("<!-- c --><Invo")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. Malformed and empty input degrades to warnings
// ---------------------------------------------------------------------------

describe("xmlToMarkdown — malformed and empty input", () => {
  test("empty input yields a title-only document", () => {
    const result = xmlToMarkdown("", "empty.xml");
    expect(result.title).toBe("empty");
    expect(result.markdown).toBe("# empty");
    expect(result.metadata).toEqual({ rootTag: "", elements: 0, attributes: 0, truncated: false });
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  test("whitespace-only input does not crash", () => {
    const result = xmlToMarkdown("   \n\t\n  ", "blank.xml");
    expect(result.markdown).toBe("# blank");
    expect(result.warnings.some((warning) => /no elements/i.test(warning))).toBe(true);
  });

  test("plain text without elements is reported", () => {
    const result = xmlToMarkdown("just some text", "notes.xml");
    expect(result.markdown).toBe("# notes");
    expect(result.warnings.some((warning) => /no elements/i.test(warning))).toBe(true);
  });

  test("unterminated start tag keeps its attributes and warns", () => {
    const result = xmlToMarkdown('<Field id="x"', "broken.xml");
    expect(result.metadata.elements).toBe(1);
    expect(result.markdown).toContain('id="x"');
    expect(result.warnings.some((warning) => /Unterminated start tag/.test(warning))).toBe(true);
  });

  test("unclosed elements keep their text and warn", () => {
    const result = xmlToMarkdown("<a><b>text", "broken.xml");
    expect(result.markdown).toContain("text");
    expect(result.warnings.some((warning) => /unclosed/.test(warning))).toBe(true);
  });

  test("unmatched closing tags are ignored with a warning", () => {
    const result = xmlToMarkdown("</oops><root att=\"1\">ok</root>", "broken.xml");
    expect(result.metadata.rootTag).toBe("root");
    expect(result.markdown).toContain('att="1"');
    expect(result.markdown).toContain("ok");
    expect(result.warnings.some((warning) => /unmatched closing tag/.test(warning))).toBe(true);
  });

  test("an unterminated comment is reported instead of silently swallowed", () => {
    const result = xmlToMarkdown("<root><!-- comment tail", "broken.xml");
    expect(result.metadata.rootTag).toBe("root");
    expect(result.warnings.some((warning) => /Unterminated comment/.test(warning))).toBe(true);
  });

  test("an unterminated CDATA section is reported and its text kept", () => {
    const result = xmlToMarkdown("<root><notes><![CDATA[tail & text", "broken.xml");
    expect(result.warnings.some((warning) => /Unterminated CDATA/.test(warning))).toBe(true);
    expect(result.markdown).toContain("tail & text");
  });

  test("malformed markup does not throw", () => {
    const samples = ["<", "<>", "< root>", "<a><<b>>x</b></a>", "<!-- unclosed", "<![CDATA[raw", "<a b=c d='e'>t</a>"];
    for (const sample of samples) {
      const result = xmlToMarkdown(sample, "garbage.xml");
      expect(typeof result.markdown).toBe("string");
      expect(result.markdown.length).toBeGreaterThan(0);
      expect(Array.isArray(result.warnings)).toBe(true);
    }
  });

  test("a UTF-8 BOM is tolerated", () => {
    const result = xmlToMarkdown('\uFEFF<?xml version="1.0"?>\n<Config mode="safe" />', "bom.xml");
    expect(result.metadata.rootTag).toBe("Config");
    expect(result.markdown).toContain('mode="safe"');
    expect(result.warnings).toEqual([]);
  });
});
