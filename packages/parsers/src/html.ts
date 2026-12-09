/**
 * HTML → Markdown.
 *
 * A dependency-free tree parser: it drops navigation chrome and scripts, keeps
 * the document's heading hierarchy, lists, code, links and tables, and turns
 * them into GFM. Entity decoding covers the HTML4 named set plus German
 * umlauts and sharp-s, which matters for institutional German documents.
 */

import type { HtmlParseResult } from "./types.ts";

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "details",
  "dialog",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "html",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
  shy: "\u00ad",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  bdquo: "„",
  ldquo: "“",
  rdquo: "”",
  sbquo: "‚",
  lsquo: "‘",
  rsquo: "’",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  deg: "°",
  plusmn: "±",
  times: "×",
  divide: "÷",
  middot: "·",
  bull: "•",
  dagger: "†",
  Dagger: "‡",
  permil: "‰",
  prime: "′",
  Prime: "″",
  larr: "←",
  uarr: "↑",
  rarr: "→",
  darr: "↓",
  harr: "↔",
  hearts: "♥",
  spades: "♠",
  clubs: "♣",
  diams: "♦",
  // German
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
  // Common Western European accents
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  aring: "å",
  aelig: "æ",
  ccedil: "ç",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  euml: "ë",
  igrave: "ì",
  iacute: "í",
  icirc: "î",
  iuml: "ï",
  ntilde: "ñ",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  oslash: "ø",
  ugrave: "ù",
  uacute: "ú",
  ucirc: "û",
  udiaeresis: "ü",
  yacute: "ý",
  yuml: "ÿ",
};

/** Decode named and numeric HTML entities, including German umlauts. */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

interface TextNode {
  type: "text";
  value: string;
}

interface ElementNode {
  type: "element";
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
}

type HtmlNode = TextNode | ElementNode;

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    const name = (match[1] as string).toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeHtmlEntities(value);
    match = re.exec(raw);
  }
  return attrs;
}

function tokenize(html: string): string[] {
  const tokens: string[] = [];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/?[a-zA-Z][^>]*>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = re.exec(html);
  while (match !== null) {
    if (match.index > lastIndex) tokens.push(html.slice(lastIndex, match.index));
    tokens.push(match[0]);
    lastIndex = re.lastIndex;
    match = re.exec(html);
  }
  if (lastIndex < html.length) tokens.push(html.slice(lastIndex));
  return tokens;
}

function buildTree(html: string): ElementNode {
  const root: ElementNode = { type: "element", tag: "#root", attrs: {}, children: [] };
  const stack: ElementNode[] = [root];
  for (const token of tokenize(html)) {
    if (!token.startsWith("<")) {
      if (token.length > 0) {
        (stack[stack.length - 1] as ElementNode).children.push({ type: "text", value: decodeHtmlEntities(token) });
      }
      continue;
    }
    if (token.startsWith("<!") || token.startsWith("<?")) continue;
    if (token.startsWith("</")) {
      const name = /^<\/\s*([a-zA-Z][\w:-]*)/.exec(token)?.[1]?.toLowerCase();
      if (name === undefined) continue;
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if ((stack[index] as ElementNode).tag === name) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const open = /^<\s*([a-zA-Z][\w:-]*)([\s\S]*?)(\/?)>$/.exec(token);
    if (open === null) continue;
    const tag = (open[1] as string).toLowerCase();
    const selfClosing = open[3] === "/" || VOID_TAGS.has(tag);
    const node: ElementNode = { type: "element", tag, attrs: parseAttributes(open[2] as string), children: [] };
    (stack[stack.length - 1] as ElementNode).children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function textContent(node: HtmlNode): string {
  if (node.type === "text") return node.value;
  if (node.tag === "br") return "\n";
  return node.children.map((child) => textContent(child)).join("");
}

function wrap(marker: string, inner: string): string {
  const trimmed = inner.trim();
  if (trimmed.length === 0) return "";
  return `${marker}${trimmed}${marker}`;
}

function escapeInline(text: string): string {
  return text.replace(/([\\`*])/g, "\\$1");
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** Render inline-level children (text, emphasis, links, code) as Markdown. */
function renderInline(nodes: HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += escapeInline(node.value);
      continue;
    }
    const tag = node.tag;
    const children = node.children;
    switch (tag) {
      case "strong":
      case "b":
        out += wrap("**", renderInline(children));
        break;
      case "em":
      case "i":
        out += wrap("*", renderInline(children));
        break;
      case "del":
      case "s":
      case "strike":
        out += wrap("~~", renderInline(children));
        break;
      case "code": {
        const code = collapse(textContent(node)).trim();
        if (code.length > 0) out += code.includes("`") ? `\`\` ${code} \`\`` : `\`${code}\``;
        break;
      }
      case "a": {
        const href = node.attrs.href;
        const label = renderInline(children).trim() || href || "";
        if (href !== undefined && href.length > 0 && !href.startsWith("javascript:")) {
          out += label.length > 0 ? `[${label}](${href})` : href;
        } else {
          out += label;
        }
        break;
      }
      case "img": {
        const alt = (node.attrs.alt ?? "").trim();
        const src = (node.attrs.src ?? "").trim();
        if (src.length > 0) out += `![${alt}](${src})`;
        break;
      }
      case "br":
        out += " ";
        break;
      case "wbr":
        break;
      case "sup":
      case "sub":
        out += renderInline(children);
        break;
      default:
        out += renderInline(children);
        break;
    }
  }
  return out;
}

function cleanInline(nodes: HtmlNode[]): string {
  return collapse(renderInline(nodes)).trim();
}

function renderTable(table: ElementNode): string {
  const rows: Array<{ cells: string[]; header: boolean }> = [];
  const visit = (node: HtmlNode): void => {
    if (node.type !== "element") return;
    if (node.tag === "table" && node !== table) return;
    if (node.tag === "tr") {
      const cells: string[] = [];
      let header = false;
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tag === "td" || child.tag === "th") {
          if (child.tag === "th") header = true;
          const text = collapse(renderInline(child.children)).trim();
          cells.push(text.replace(/\|/g, "\\|"));
        }
      }
      rows.push({ cells, header });
      return;
    }
    for (const child of node.children) visit(child);
  };
  visit(table);
  const nonEmpty = rows.filter((row) => row.cells.some((cell) => cell.length > 0));
  if (nonEmpty.length === 0) return "";
  const width = Math.max(...nonEmpty.map((row) => row.cells.length));
  const pad = (cells: string[]): string => {
    const copy = cells.slice();
    while (copy.length < width) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };
  const headerRow = nonEmpty[0] as { cells: string[]; header: boolean };
  const bodyRows = nonEmpty.slice(1);
  const lines = [pad(headerRow.cells), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`];
  for (const row of bodyRows) lines.push(pad(row.cells));
  return lines.join("\n");
}

function renderList(list: ElementNode, ordered: boolean): string {
  const items = list.children.filter(
    (child): child is ElementNode => child.type === "element" && child.tag === "li",
  );
  const lines: string[] = [];
  let counter = 1;
  for (const item of items) {
    const inlineParts: HtmlNode[] = [];
    const nestedBlocks: string[] = [];
    for (const child of item.children) {
      if (child.type === "element" && (child.tag === "ul" || child.tag === "ol")) {
        nestedBlocks.push(renderList(child, child.tag === "ol"));
      } else if (child.type === "element" && child.tag === "table") {
        nestedBlocks.push(renderTable(child));
      } else if (child.type === "element" && child.tag === "pre") {
        nestedBlocks.push(renderPre(child));
      } else {
        inlineParts.push(child);
      }
    }
    const marker = ordered ? `${counter}. ` : "- ";
    counter += 1;
    const body = cleanInline(inlineParts);
    lines.push(`${marker}${body}`.trimEnd());
    for (const block of nestedBlocks) {
      if (block.trim().length === 0) continue;
      for (const blockLine of block.split("\n")) lines.push(`  ${blockLine}`);
    }
  }
  return lines.join("\n");
}

function renderPre(pre: ElementNode): string {
  let language = "";
  const codeChild = pre.children.find(
    (child): child is ElementNode => child.type === "element" && child.tag === "code",
  );
  const classAttr = codeChild?.attrs.class ?? pre.attrs.class ?? "";
  const langMatch = /(?:language|lang)-([\w+-]+)/.exec(classAttr);
  if (langMatch !== null) language = langMatch[1] as string;
  const raw = textContent(pre).replace(/^\n+/, "").replace(/\n+$/, "");
  const fence = raw.includes("```") ? "````" : "```";
  return `${fence}${language}\n${raw}\n${fence}`;
}

function renderBlocks(nodes: HtmlNode[]): string[] {
  const blocks: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length > 0) blocks.push(trimmed);
  };

  for (const node of nodes) {
    if (node.type === "text") {
      const text = collapse(escapeInline(node.value)).trim();
      if (text.length > 0) push(text);
      continue;
    }
    const tag = node.tag;
    if (/^h[1-6]$/.test(tag)) {
      const level = Number.parseInt(tag.slice(1), 10);
      const text = cleanInline(node.children);
      if (text.length > 0) push(`${"#".repeat(level)} ${text}`);
      continue;
    }
    switch (tag) {
      case "p":
        push(cleanInline(node.children));
        break;
      case "ul":
        push(renderList(node, false));
        break;
      case "ol":
        push(renderList(node, true));
        break;
      case "blockquote": {
        const inner = renderBlocks(node.children).join("\n\n");
        if (inner.length > 0) {
          push(
            inner
              .split("\n")
              .map((line) => (line.length > 0 ? `> ${line}` : ">"))
              .join("\n"),
          );
        }
        break;
      }
      case "pre":
        push(renderPre(node));
        break;
      case "table":
        push(renderTable(node));
        break;
      case "hr":
        push("---");
        break;
      case "dl": {
        const parts: string[] = [];
        for (const child of node.children) {
          if (child.type !== "element") continue;
          if (child.tag === "dt") parts.push(`**${cleanInline(child.children)}**`);
          else if (child.tag === "dd") parts.push(cleanInline(child.children));
        }
        push(parts.join("\n"));
        break;
      }
      case "br":
        break;
      case "img": {
        const alt = (node.attrs.alt ?? "").trim();
        const src = (node.attrs.src ?? "").trim();
        if (src.length > 0) push(`![${alt}](${src})`);
        break;
      }
      default:
        if (BLOCK_TAGS.has(tag)) {
          for (const block of renderBlocks(node.children)) push(block);
        } else {
          push(cleanInline([node]));
        }
        break;
    }
  }
  return blocks;
}

/** Convert an HTML document (or fragment) into clean structured Markdown. */
export function htmlToMarkdown(html: string): HtmlParseResult {
  const warnings: string[] = [];
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const documentTitle = titleMatch !== null ? collapse(decodeHtmlEntities(titleMatch[1] as string)).trim() : "";

  const body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|nav|footer|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(script|style|noscript)\b[^>]*\/?>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "");

  const tree = buildTree(body);
  const blocks = renderBlocks(tree.children);
  let markdown = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();

  let title = documentTitle;
  const firstHeading = /^#{1,6}\s+(.+)$/m.exec(markdown);
  if (firstHeading !== null) title = (firstHeading[1] as string).trim();
  if (title.length === 0) title = "Untitled HTML document";
  if (markdown.length === 0) {
    warnings.push("HTML document contained no extractable text");
    markdown = `# ${title}`;
  }
  return { title, markdown, warnings };
}
