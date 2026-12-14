/**
 * XML → structured Markdown.
 *
 * Institutional corpora are full of XML whose facts live in **tag names and
 * element attributes** — ERP form-config exports (`<Field id="F01" ... />`),
 * JATS, XBRL, SOAP envelopes and framework configs. Treating those files as
 * HTML strips every tag and attribute, so this module keeps the element
 * hierarchy, qualified tag names and ordered attribute pairs verbatim and
 * renders them as headings plus nested bullet lists the structural chunker can
 * split cleanly.
 *
 * Security: no DTD is ever processed. `<!DOCTYPE ...>` declarations (including
 * an internal `[...]` subset) and processing instructions are discarded, so
 * custom `<!ENTITY ...>` expansions cannot run — the parser is immune to
 * billion-laughs and XXE. Only the five predefined XML entities plus numeric
 * character references are decoded; unknown named entities stay literal and a
 * warning is emitted when a DTD declared custom entities. `<![CDATA[...]]>`
 * content is preserved verbatim.
 *
 * Bounds: parsing is a single linear scan with `maxDepth` (default 64) and
 * `maxNodes` (default 50_000) limits. Exceeding a limit stops the scan cleanly
 * and reports `truncated: true`; malformed markup degrades to warnings instead
 * of throwing.
 */

export interface XmlParseOptions {
  /** Maximum element nesting depth before parsing stops (default 64, clamped to 4096). */
  maxDepth?: number;
  /** Maximum number of parsed elements before parsing stops (default 50_000). */
  maxNodes?: number;
}

export interface XmlParseResult {
  title: string;
  markdown: string;
  warnings: string[];
  metadata: {
    rootTag: string;
    elements: number;
    attributes: number;
    truncated: boolean;
  };
}

interface XmlTextNode {
  kind: "text";
  text: string;
  /** CDATA text is kept verbatim — never entity-decoded. */
  cdata: boolean;
}

interface XmlElementNode {
  kind: "element";
  /** Qualified tag name exactly as written, e.g. `erp:Field`. */
  tag: string;
  /** Attribute name/value pairs in document order. */
  attrs: Array<[string, string]>;
  children: XmlNode[];
}

type XmlNode = XmlTextNode | XmlElementNode;

const DEFAULT_MAX_DEPTH = 64;
const DEFAULT_MAX_NODES = 50_000;
/** Hard ceiling for `maxDepth`: the renderer recurses per level. */
const MAX_DEPTH_CEILING = 4_096;
const MAX_WARNINGS = 20;

/** Clamp a caller-supplied numeric option into `[1, ceiling]`. */
function clampOption(value: number | undefined, fallback: number, ceiling: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(ceiling, Math.max(1, Math.floor(value)));
}

/**
 * Element names that mark a document as HTML rather than XML. Matched against
 * the local (namespace-stripped) name, case-insensitively.
 */
const HTML_ROOT_TAGS = new Set([
  "a",
  "abbr",
  "acronym",
  "address",
  "area",
  "article",
  "aside",
  "audio",
  "b",
  "base",
  "bdi",
  "bdo",
  "big",
  "blockquote",
  "body",
  "br",
  "button",
  "canvas",
  "caption",
  "center",
  "cite",
  "code",
  "col",
  "colgroup",
  "datalist",
  "dd",
  "del",
  "details",
  "dfn",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
  "font",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "html",
  "i",
  "iframe",
  "img",
  "input",
  "ins",
  "kbd",
  "label",
  "legend",
  "li",
  "link",
  "main",
  "mark",
  "marquee",
  "menu",
  "meta",
  "meter",
  "nav",
  "noscript",
  "object",
  "ol",
  "optgroup",
  "option",
  "output",
  "p",
  "param",
  "picture",
  "pre",
  "progress",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "script",
  "search",
  "section",
  "select",
  "slot",
  "small",
  "span",
  "strike",
  "strong",
  "style",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "tt",
  "u",
  "ul",
  "var",
  "video",
  "wbr",
]);

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * Decode the five predefined XML entities and numeric character references.
 *
 * Unknown named entities are left untouched — that is what keeps custom DTD
 * entities unexpanded and therefore safe.
 */
export function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][\w.-]*);/g, (match, body: string) => {
    if (body.startsWith("#x")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return XML_ENTITIES[body] ?? match;
  });
}

/** Return the local part of a qualified name (`erp:Field` → `Field`). */
function localName(tag: string): string {
  const colon = tag.lastIndexOf(":");
  return colon < 0 ? tag : tag.slice(colon + 1);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function heading(level: number, text: string): string {
  return `${"#".repeat(Math.min(6, Math.max(1, level)))} ${collapse(text)}`;
}

/**
 * Skip a `<!...>` declaration starting at `index`, honouring quoted strings and
 * a bracketed internal subset. Returns the index just past the declaration.
 */
function skipDeclaration(text: string, index: number): number {
  let cursor = index + 2;
  let depth = 0;
  let quote: string | undefined;
  while (cursor < text.length) {
    const char = text[cursor] as string;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      cursor += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      cursor += 1;
      continue;
    }
    if (char === "[") depth += 1;
    else if (char === "]") depth = Math.max(0, depth - 1);
    else if (char === ">" && depth === 0) return cursor + 1;
    cursor += 1;
  }
  return text.length;
}

/**
 * Decide whether a document head looks like XML rather than HTML.
 *
 * An XML prolog (`<?xml ...?>`) is decisive. Otherwise leading whitespace,
 * comments and processing instructions are skipped and the root element name
 * is inspected: known HTML tags (and `<!doctype html>`) answer `false`, any
 * other element — including namespace-prefixed ones such as `<erp:Invoice>` —
 * answers `true`.
 */
export function looksLikeXml(head: string): boolean {
  const text = head.charCodeAt(0) === 0xfeff ? head.slice(1) : head;
  if (/^\s*<!doctype\s+html\b/i.test(text)) return false;
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index] as string)) index += 1;
    if (index >= text.length) return false;
    if (/^<\?xml[\s?]/i.test(text.slice(index, index + 6))) return true;
    if (text.startsWith("<!--", index)) {
      const end = text.indexOf("-->", index + 4);
      if (end < 0) return false;
      index = end + 3;
      continue;
    }
    if (text.startsWith("<?", index)) {
      const end = text.indexOf("?>", index + 2);
      if (end < 0) return false;
      index = end + 2;
      continue;
    }
    if (text.startsWith("<!", index)) {
      index = skipDeclaration(text, index);
      continue;
    }
    if (text[index] !== "<") return false;
    // A truncated head such as "<spa" must not be classified as XML: the root
    // tag name has to be terminated by whitespace, "/" or ">".
    const match = /^<\s*([A-Za-z_][\w.:-]*)(?=[\s/>])/.exec(text.slice(index));
    if (match === null) return false;
    const root = localName(match[1] as string).toLowerCase();
    return !HTML_ROOT_TAGS.has(root);
  }
  return false;
}

/**
 * Remove `<!DOCTYPE ...>` declarations from the prolog (internal subsets
 * included) and warn once when one of them declared custom entities.
 *
 * Only the prolog is inspected, so a `<!DOCTYPE` sequence quoted inside a
 * later `<![CDATA[...]]>` block survives verbatim.
 */
function stripDoctypes(source: string, warn: (message: string) => void): string {
  let result = "";
  let index = 0;
  let declaredEntities = false;

  while (index < source.length) {
    while (index < source.length && /\s/.test(source[index] as string)) {
      result += source[index] as string;
      index += 1;
    }
    if (source.startsWith("<!--", index)) {
      const end = source.indexOf("-->", index + 4);
      const stop = end < 0 ? source.length : end + 3;
      result += source.slice(index, stop);
      index = stop;
      continue;
    }
    if (source.startsWith("<?", index)) {
      const end = source.indexOf("?>", index + 2);
      const stop = end < 0 ? source.length : end + 2;
      result += source.slice(index, stop);
      index = stop;
      continue;
    }
    if (/^<!doctype/i.test(source.slice(index, index + 9))) {
      const end = skipDeclaration(source, index);
      if (/<!entity\b/i.test(source.slice(index, end))) declaredEntities = true;
      index = end;
      continue;
    }
    break;
  }

  result += source.slice(index);
  if (declaredEntities) {
    warn("DOCTYPE declares custom entities; they were not expanded (XXE / billion-laughs safe)");
  }
  return result;
}

interface OpenTagScan {
  tag: string;
  attrs: Array<[string, string]>;
  selfClosing: boolean;
  /** Index just past the tag (or the end of input when unterminated). */
  end: number;
  /** False when the tag ran into end of input without a closing `>`. */
  complete: boolean;
}

/** Scan a start tag's name and attributes starting at its `<`. */
function scanOpenTag(source: string, start: number): OpenTagScan | undefined {
  let index = start + 1;
  const nameMatch = /^[^\s/>]+/.exec(source.slice(index));
  if (nameMatch === null) return undefined;
  const tag = nameMatch[0];
  index += tag.length;
  const attrs: Array<[string, string]> = [];
  let selfClosing = false;
  let complete = false;

  while (index < source.length) {
    while (index < source.length && /\s/.test(source[index] as string)) index += 1;
    if (index >= source.length) break;
    const char = source[index] as string;
    if (char === "/") {
      if (source[index + 1] === ">") {
        selfClosing = true;
        index += 2;
        complete = true;
        break;
      }
      index += 1;
      continue;
    }
    if (char === ">") {
      index += 1;
      complete = true;
      break;
    }
    const nameStart = index;
    while (index < source.length) {
      const current = source[index] as string;
      if (/\s/.test(current) || current === "=" || current === "/" || current === ">") break;
      index += 1;
    }
    const name = source.slice(nameStart, index);
    if (name.length === 0) {
      index += 1;
      continue;
    }
    while (index < source.length && /\s/.test(source[index] as string)) index += 1;
    let value = "";
    if (source[index] === "=") {
      index += 1;
      while (index < source.length && /\s/.test(source[index] as string)) index += 1;
      const quote = source[index];
      if (quote === '"' || quote === "'") {
        const endQuote = source.indexOf(quote, index + 1);
        if (endQuote < 0) {
          value = source.slice(index + 1);
          index = source.length;
        } else {
          value = source.slice(index + 1, endQuote);
          index = endQuote + 1;
        }
      } else {
        const valueStart = index;
        while (index < source.length) {
          const current = source[index] as string;
          if (/\s/.test(current) || current === ">") break;
          index += 1;
        }
        value = source.slice(valueStart, index);
      }
    }
    attrs.push([name, decodeXmlEntities(value)]);
  }

  return { tag, attrs, selfClosing, end: index, complete };
}

interface ParseLimits {
  maxDepth: number;
  maxNodes: number;
}

interface ParseStats {
  elements: number;
  attributes: number;
  truncated: boolean;
}

/**
 * Parse XML into a lightweight element tree with strict bounds.
 *
 * Whitespace-only text between elements is dropped; every element (including
 * attribute-only self-closing elements) is retained.
 */
function parseXmlTree(
  source: string,
  limits: ParseLimits,
  warn: (message: string) => void,
): { document: XmlElementNode; stats: ParseStats } {
  const document: XmlElementNode = { kind: "element", tag: "#document", attrs: [], children: [] };
  const stack: XmlElementNode[] = [document];
  let index = 0;
  let elements = 0;
  let attributes = 0;
  let truncated = false;

  const pushText = (text: string, cdata: boolean): void => {
    if (!cdata && text.trim().length === 0) return;
    const parent = stack[stack.length - 1] as XmlElementNode;
    parent.children.push({ kind: "text", text: cdata ? text : decodeXmlEntities(text), cdata });
  };

  while (index < source.length) {
    const nextTag = source.indexOf("<", index);
    if (nextTag < 0) {
      pushText(source.slice(index), false);
      index = source.length;
      break;
    }
    if (nextTag > index) pushText(source.slice(index, nextTag), false);
    index = nextTag;

    if (source.startsWith("<!--", index)) {
      const end = source.indexOf("-->", index + 4);
      if (end < 0) warn("Unterminated comment (<!-- without -->) was dropped");
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", index)) {
      const end = source.indexOf("]]>", index + 9);
      if (end < 0) {
        warn("Unterminated CDATA section (<![CDATA[ without ]]>) was kept to the end of the document");
      }
      pushText(source.slice(index + 9, end < 0 ? source.length : end), true);
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith("<!", index)) {
      index = skipDeclaration(source, index);
      continue;
    }
    if (source.startsWith("<?", index)) {
      const end = source.indexOf("?>", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (source.startsWith("</", index)) {
      const end = source.indexOf(">", index + 2);
      const rawName = source.slice(index + 2, end < 0 ? source.length : end);
      const name = rawName.replace(/[\s/]+$/, "").trim();
      index = end < 0 ? source.length : end + 1;
      if (name.length === 0) {
        warn("Ignored an empty closing tag </>");
        continue;
      }
      let found = -1;
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if ((stack[depth] as XmlElementNode).tag === name) {
          found = depth;
          break;
        }
      }
      if (found < 0) {
        warn(`Ignored unmatched closing tag </${name}>`);
        continue;
      }
      if (found !== stack.length - 1) {
        const closed = stack.length - 1 - found;
        warn(`Closing tag </${name}> implicitly closed ${closed} element(s) that were still open`);
      }
      stack.length = found;
      continue;
    }

    const scan = scanOpenTag(source, index);
    if (scan === undefined) {
      warn(`Ignored malformed markup near character ${index + 1}`);
      index += 1;
      continue;
    }
    index = scan.end;

    if (elements >= limits.maxNodes) {
      truncated = true;
      warn(`Stopped after ${limits.maxNodes} elements (maxNodes)`);
      break;
    }

    const node: XmlElementNode = { kind: "element", tag: scan.tag, attrs: scan.attrs, children: [] };
    (stack[stack.length - 1] as XmlElementNode).children.push(node);
    elements += 1;
    attributes += scan.attrs.length;

    if (!scan.complete) {
      warn(`Unterminated start tag <${scan.tag}> was cut at the end of the document`);
      continue;
    }
    if (!scan.selfClosing) {
      // `stack.length` is the depth this element would occupy.
      if (stack.length > limits.maxDepth) {
        truncated = true;
        warn(`Stopped at nesting depth ${limits.maxDepth} (maxDepth)`);
        break;
      }
      stack.push(node);
    }
  }

  if (!truncated && index >= source.length && stack.length > 1) {
    const unclosed = stack.map((node) => node.tag).slice(1).join(", ");
    warn(`${stack.length - 1} element(s) were left unclosed at the end of the document: ${unclosed}`);
  }

  return { document, stats: { elements, attributes, truncated } };
}

/** Render an element as a nested bullet line plus its indented subtree. */
function renderNestedElement(element: XmlElementNode, depth: number, lines: string[]): void {
  const indent = " ".repeat(Math.min(depth, 10) * 2);
  const multiline = element.children.some(
    (child) => child.kind === "text" && child.text.includes("\n"),
  );
  const inline = multiline ? "" : collapse(textContent(element));
  const suffix = element.attrs.length > 0 ? ` (${formatAttributes(element.attrs)})` : "";
  lines.push(`${indent}- **${element.tag}**${suffix}${inline.length > 0 ? `: ${inline}` : ""}`);

  for (const child of element.children) {
    if (child.kind === "element") {
      renderNestedElement(child, depth + 1, lines);
      continue;
    }
    if (!multiline || child.text.trim().length === 0) continue;
    for (const line of child.text.split("\n")) {
      lines.push(line.length > 0 ? `${indent}  ${line}` : "");
    }
  }
}

/** Concatenate an element's direct text children (text and CDATA). */
function textContent(element: XmlElementNode): string {
  return element.children
    .filter((child): child is XmlTextNode => child.kind === "text")
    .map((child) => child.text)
    .join(" ")
    .trim();
}

/** Format ordered attribute pairs as `name="value"` (single quotes if needed). */
function formatAttributes(attrs: ReadonlyArray<readonly [string, string]>): string {
  return attrs
    .map(([name, value]) => {
      const clean = collapse(value);
      return clean.includes('"') ? `${name}='${clean}'` : `${name}="${clean}"`;
    })
    .join(", ");
}

/** Render one direct child of the root element as an H2 section. */
function renderSection(element: XmlElementNode, blocks: string[]): void {
  const suffix = element.attrs.length > 0 ? ` (${formatAttributes(element.attrs)})` : "";
  const lines: string[] = [heading(2, `${element.tag}${suffix}`)];
  const multiline = element.children.some(
    (child) => child.kind === "text" && child.text.includes("\n"),
  );

  if (multiline) {
    for (const child of element.children) {
      if (child.kind !== "text" || child.text.trim().length === 0) continue;
      for (const line of child.text.split("\n")) lines.push(line);
    }
  } else {
    const text = collapse(textContent(element));
    if (text.length > 0) lines.push(text);
  }

  for (const child of element.children) {
    if (child.kind === "element") renderNestedElement(child, 1, lines);
  }
  blocks.push(lines.join("\n"));
}

const IDENTIFYING_ATTRIBUTES = ["name", "title", "id"];

/**
 * Derive a document title from the root element, its children or the filename.
 *
 * A root element usually names the document type, so its qualified tag is the
 * title basis; the filename is appended only when it adds distinct information
 * (for example `Invoice — rechnung maerz 2024`) and is used alone when the
 * document has no elements at all.
 */
function deriveTitle(root: XmlElementNode | undefined, filename: string | undefined): string {
  const base = (filename ?? "")
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (root === undefined) return base.length > 0 ? base : "XML document";

  for (const candidate of IDENTIFYING_ATTRIBUTES) {
    const pair = root.attrs.find(([name]) => name.toLowerCase() === candidate);
    const value = pair === undefined ? "" : collapse(pair[1]);
    if (value.length > 0) return `${root.tag}: ${value}`;
  }
  for (const wanted of ["title", "name"]) {
    for (const child of root.children) {
      if (child.kind !== "element") continue;
      if (localName(child.tag).toLowerCase() !== wanted) continue;
      const text = collapse(textContent(child));
      if (text.length > 0) return text;
    }
  }
  if (base.length > 0 && !root.tag.toLowerCase().includes(base.toLowerCase())) {
    return `${root.tag} — ${base}`;
  }
  return root.tag;
}

/**
 * Convert an XML document into structured Markdown.
 *
 * The root element becomes the title, its direct children become `##` sections
 * carrying their own attributes, and deeper elements become indented bullets
 * (`- **Field** (id="F01", required="true"): value`). Self-closing elements are
 * never dropped, qualified names are kept readable, and CDATA blocks are
 * reproduced verbatim.
 */
export function xmlToMarkdown(
  xml: string,
  filename?: string,
  options: XmlParseOptions = {},
): XmlParseResult {
  const warnings: string[] = [];
  let suppressed = 0;
  const warn = (message: string): void => {
    if (warnings.length < MAX_WARNINGS) warnings.push(message);
    else suppressed += 1;
  };

  const source = (xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml).replace(/\r\n?/g, "\n");
  const limits: ParseLimits = {
    maxDepth: clampOption(options.maxDepth, DEFAULT_MAX_DEPTH, MAX_DEPTH_CEILING),
    maxNodes: clampOption(options.maxNodes, DEFAULT_MAX_NODES, Number.MAX_SAFE_INTEGER),
  };
  const body = stripDoctypes(source, warn);
  const { document, stats } = parseXmlTree(body, limits, warn);
  if (suppressed > 0) warnings.push(`${suppressed} additional parsing warning(s) were suppressed`);

  const root = document.children.find(
    (child): child is XmlElementNode => child.kind === "element",
  );
  const title = deriveTitle(root, filename);

  if (root === undefined) {
    warn("XML document contained no elements");
    return {
      title,
      markdown: heading(1, title),
      warnings,
      metadata: { rootTag: "", elements: stats.elements, attributes: stats.attributes, truncated: stats.truncated },
    };
  }

  const blocks: string[] = [heading(1, title)];
  const suffix = root.attrs.length > 0 ? ` (${formatAttributes(root.attrs)})` : "";
  blocks.push(`- **${root.tag}**${suffix}`);

  const rootText = textContent(root);
  if (root.children.some((child) => child.kind === "element")) {
    if (rootText.length > 0) blocks.push(collapse(rootText));
    for (const child of root.children) {
      if (child.kind === "element") renderSection(child, blocks);
    }
  } else if (rootText.length > 0) {
    blocks.push(collapse(rootText));
  }

  return {
    title,
    markdown: blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim(),
    warnings,
    metadata: {
      rootTag: root.tag,
      elements: stats.elements,
      attributes: stats.attributes,
      truncated: stats.truncated,
    },
  };
}
