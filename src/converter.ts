import type { MacroInspection } from "./types.ts";

const DYNAMIC_TRANSCLUSION_MACROS = new Set([
  "include",
  "excerpt-include",
  "detailssummary",
  "children",
  "contentbylabel",
  "jira",
  "pagetree",
  "recently-updated",
  "livesearch",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  bull: "•",
  middot: "·",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  rarr: "→",
  larr: "←",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  times: "×",
  divide: "÷",
  plusmn: "±",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

export function escapeXml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeCdata(input: string): string {
  return input.replace(/]]>/g, "]]]]><![CDATA[>");
}

export function detectMacros(storageXhtml: string): MacroInspection {
  const macroNames: string[] = [];
  const seen = new Set<string>();
  const macroRegex = /<ac:structured-macro\b[^>]*\bac:name\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = macroRegex.exec(storageXhtml)) !== null) {
    const name = match[1]!.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      macroNames.push(name);
    }
  }

  const hasLayouts = /<ac:layout\b/i.test(storageXhtml);
  const hasResourceLinks = /<ri:[a-z0-9_-]+\b/i.test(storageXhtml);

  // Code, info, note, warning, tip macros CAN round-trip reasonably, whereas arbitrary macros/layouts/ri: links cannot
  const simpleRoundTripMacros = new Set(["code", "info", "note", "warning", "tip"]);
  const hasNonTrivialMacros = macroNames.some((n) => !simpleRoundTripMacros.has(n.toLowerCase()));

  return {
    macroNames,
    hasLayouts,
    hasResourceLinks,
    hasProtectedContent: hasNonTrivialMacros || hasLayouts || hasResourceLinks,
    hasDynamicTransclusion: macroNames.some((n) => DYNAMIC_TRANSCLUSION_MACROS.has(n.toLowerCase())),
  };
}

function getAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = attrs.match(re);
  if (!m) return undefined;
  return decodeHtmlEntities(m[1] ?? m[2] ?? "");
}

interface Token {
  type: "tagOpen" | "tagClose" | "selfClose" | "text" | "cdata";
  tag?: string;
  attrs?: string;
  text: string;
}

function tokenizeHtml(html: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      tokens.push({ type: "text", text: html.slice(i) });
      break;
    }
    if (lt > i) {
      tokens.push({ type: "text", text: html.slice(i, lt) });
    }

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      if (end === -1) {
        tokens.push({ type: "cdata", text: html.slice(lt + 9) });
        break;
      }
      tokens.push({ type: "cdata", text: html.slice(lt + 9, end) });
      i = end + 3;
      continue;
    }

    // Find tag end respecting quoted attributes
    let j = lt + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
      }
      j++;
    }
    if (j >= len) {
      tokens.push({ type: "text", text: html.slice(lt) });
      break;
    }

    const rawTag = html.slice(lt + 1, j).trim();
    i = j + 1;

    if (!rawTag || rawTag.startsWith("!") || rawTag.startsWith("?")) {
      continue;
    }

    if (rawTag.startsWith("/")) {
      const tagName = rawTag.slice(1).trim().toLowerCase();
      tokens.push({ type: "tagClose", tag: tagName, text: `</${tagName}>` });
      continue;
    }

    const isSelfClosing = rawTag.endsWith("/");
    const inner = isSelfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = inner.search(/\s/);
    const tagName = (spaceIdx === -1 ? inner : inner.slice(0, spaceIdx)).toLowerCase();
    const attrs = spaceIdx === -1 ? "" : inner.slice(spaceIdx + 1);

    const voidTags = new Set(["br", "hr", "img", "input", "meta", "link"]);
    tokens.push({
      type: isSelfClosing || voidTags.has(tagName) ? "selfClose" : "tagOpen",
      tag: tagName,
      attrs,
      text: `<${rawTag}>`,
    });
  }

  return tokens;
}

interface HtmlNode {
  type: "element" | "text";
  tag?: string;
  attrs?: string;
  text?: string;
  children: HtmlNode[];
}

function parseHtmlTree(html: string): HtmlNode {
  const root: HtmlNode = { type: "element", tag: "root", children: [] };
  const stack: HtmlNode[] = [root];
  const tokens = tokenizeHtml(html);

  for (const tok of tokens) {
    const parent = stack[stack.length - 1]!;
    if (tok.type === "text") {
      parent.children.push({ type: "text", text: decodeHtmlEntities(tok.text), children: [] });
    } else if (tok.type === "cdata") {
      parent.children.push({ type: "text", text: tok.text, children: [] });
    } else if (tok.type === "selfClose") {
      parent.children.push({ type: "element", tag: tok.tag, attrs: tok.attrs, children: [] });
    } else if (tok.type === "tagOpen") {
      const node: HtmlNode = { type: "element", tag: tok.tag, attrs: tok.attrs, children: [] };
      parent.children.push(node);
      stack.push(node);
    } else if (tok.type === "tagClose") {
      // Unwind back to matching tag if present on stack
      for (let idx = stack.length - 1; idx >= 1; idx--) {
        if (stack[idx]!.tag === tok.tag) {
          stack.length = idx;
          break;
        }
      }
    }
  }

  return root;
}

function getPlainText(node: HtmlNode): string {
  if (node.type === "text") return node.text ?? "";
  if (node.tag === "br") return "\n";
  return node.children.map(getPlainText).join("");
}

function findChild(node: HtmlNode, tag: string): HtmlNode | undefined {
  return node.children.find((c) => c.type === "element" && c.tag === tag);
}

function findChildren(node: HtmlNode, tag: string): HtmlNode[] {
  return node.children.filter((c) => c.type === "element" && c.tag === tag);
}

function collectDescendantElements(node: HtmlNode, predicate: (n: HtmlNode) => boolean): HtmlNode[] {
  const out: HtmlNode[] = [];
  for (const child of node.children) {
    if (child.type === "element") {
      if (predicate(child)) out.push(child);
      out.push(...collectDescendantElements(child, predicate));
    }
  }
  return out;
}

function cleanInlineWhitespace(text: string): string {
  return text.replace(/[ \t\r\n]+/g, " ");
}

function renderInline(nodes: HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += cleanInlineWhitespace(node.text ?? "");
      continue;
    }
    const tag = node.tag ?? "";
    const attrs = node.attrs ?? "";

    if (tag === "script" || tag === "style") continue;
    if (tag === "br") {
      out += "  \n";
      continue;
    }
    if (tag === "strong" || tag === "b") {
      const inner = renderInline(node.children).trim();
      if (inner) out += `**${inner}**`;
      continue;
    }
    if (tag === "em" || tag === "i") {
      const inner = renderInline(node.children).trim();
      if (inner) out += `*${inner}*`;
      continue;
    }
    if (tag === "del" || tag === "s" || tag === "strike") {
      const inner = renderInline(node.children).trim();
      if (inner) out += `~~${inner}~~`;
      continue;
    }
    if (tag === "code" || tag === "tt") {
      const codeText = getPlainText(node).replace(/\r?\n/g, " ");
      const fence = codeText.includes("`") ? "``" : "`";
      out += `${fence}${codeText}${fence}`;
      continue;
    }
    if (tag === "a") {
      const href = getAttr(attrs, "href") ?? "";
      const inner = renderInline(node.children).trim() || href;
      if (!href) out += inner;
      else out += `[${inner}](${href})`;
      continue;
    }
    if (tag === "img") {
      const src = getAttr(attrs, "src") ?? "";
      const alt = getAttr(attrs, "alt") ?? getAttr(attrs, "title") ?? "image";
      if (src) out += `![${alt}](${src})`;
      else out += `[image: ${alt}]`;
      continue;
    }
    if (tag === "ac:link") {
      const pageRef = findChild(node, "ri:page");
      const attRef = findChild(node, "ri:attachment");
      const userRef = findChild(node, "ri:user");
      const bodyNode =
        findChild(node, "ac:plain-text-link-body") ?? findChild(node, "ac:link-body");
      const label = bodyNode ? getPlainText(bodyNode).trim() : "";

      if (pageRef) {
        const title = getAttr(pageRef.attrs ?? "", "ri:content-title") ?? "";
        const space = getAttr(pageRef.attrs ?? "", "ri:space-key");
        const display = label || title || "Confluence page";
        const target = space
          ? `confluence://${encodeURIComponent(space)}/${encodeURIComponent(title)}`
          : `confluence:///${encodeURIComponent(title)}`;
        out += `[${display}](${target})`;
      } else if (attRef) {
        const filename = getAttr(attRef.attrs ?? "", "ri:filename") ?? "attachment";
        out += `[${label || filename}](attachment:${filename})`;
      } else if (userRef) {
        const uname = getAttr(userRef.attrs ?? "", "ri:username") ?? getAttr(userRef.attrs ?? "", "ri:userkey") ?? "user";
        out += `@${uname}`;
      } else {
        out += label || renderInline(node.children);
      }
      continue;
    }
    if (tag === "ac:image") {
      const attRef = findChild(node, "ri:attachment");
      const urlRef = findChild(node, "ri:url");
      const alt = getAttr(attrs, "ac:alt") ?? getAttr(attrs, "ac:title") ?? "";
      if (attRef) {
        const filename = getAttr(attRef.attrs ?? "", "ri:filename") ?? "image";
        out += `![${alt || filename}](attachment:${filename})`;
      } else if (urlRef) {
        const val = getAttr(urlRef.attrs ?? "", "ri:value") ?? "";
        out += `![${alt || "image"}](${val})`;
      }
      continue;
    }

    // Fallback: inline span/time/etc.
    out += renderInline(node.children);
  }
  return out;
}

function renderTable(tableNode: HtmlNode): string {
  const rows = collectDescendantElements(tableNode, (n) => n.tag === "tr");
  if (rows.length === 0) return "";

  const matrix: string[][] = [];
  let maxCols = 0;

  for (const row of rows) {
    const cells = row.children.filter(
      (c) => c.type === "element" && (c.tag === "th" || c.tag === "td"),
    );
    if (cells.length === 0) continue;
    const rendered = cells.map((cell) => {
      const text = renderBlocks(cell.children, 0)
        .trim()
        .replace(/\n+/g, "<br>")
        .replace(/\|/g, "\\|");
      return text;
    });
    maxCols = Math.max(maxCols, rendered.length);
    matrix.push(rendered);
  }

  if (matrix.length === 0 || maxCols === 0) return "";

  const normalized = matrix.map((r) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push("");
    return padded;
  });

  const header = normalized[0]!;
  const sep = header.map(() => "---");
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...normalized.slice(1).map((r) => `| ${r.join(" | ")} |`),
  ];
  return lines.join("\n") + "\n\n";
}

function renderList(listNode: HtmlNode, ordered: boolean, indentLevel: number): string {
  const items = findChildren(listNode, "li");
  const indent = "  ".repeat(indentLevel);
  const lines: string[] = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    const prefix = ordered ? `${idx + 1}. ` : "- ";

    // Separate inline content from nested lists inside <li>
    const inlineParts: HtmlNode[] = [];
    const nestedParts: HtmlNode[] = [];
    for (const child of item.children) {
      if (child.type === "element" && (child.tag === "ul" || child.tag === "ol" || child.tag === "ac:task-list")) {
        nestedParts.push(child);
      } else {
        inlineParts.push(child);
      }
    }

    const text = renderBlocks(inlineParts, indentLevel)
      .replace(/\n+/g, " ")
      .trim();
    lines.push(`${indent}${prefix}${text}`);

    for (const nested of nestedParts) {
      if (nested.tag === "ul") {
        lines.push(renderList(nested, false, indentLevel + 1).trimEnd());
      } else if (nested.tag === "ol") {
        lines.push(renderList(nested, true, indentLevel + 1).trimEnd());
      } else if (nested.tag === "ac:task-list") {
        lines.push(renderTaskList(nested, indentLevel + 1).trimEnd());
      }
    }
  }

  return lines.join("\n") + (indentLevel === 0 ? "\n\n" : "\n");
}

function renderTaskList(taskListNode: HtmlNode, indentLevel: number): string {
  const tasks = findChildren(taskListNode, "ac:task");
  const indent = "  ".repeat(indentLevel);
  const lines: string[] = [];

  for (const task of tasks) {
    const statusNode = findChild(task, "ac:task-status");
    const bodyNode = findChild(task, "ac:task-body");
    const status = statusNode ? getPlainText(statusNode).trim().toLowerCase() : "incomplete";
    const mark = status === "complete" ? "x" : " ";
    const bodyText = bodyNode ? renderInline(bodyNode.children).trim() : "";
    lines.push(`${indent}- [${mark}] ${bodyText}`);
  }

  return lines.join("\n") + (indentLevel === 0 ? "\n\n" : "\n");
}

function renderCallout(label: string, title: string | undefined, bodyMd: string): string {
  const header = title ? `> **${label}: ${title}**` : `> **${label}**`;
  const bodyLines = bodyMd
    .trim()
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`));
  return [header, ...bodyLines].join("\n") + "\n\n";
}

function renderStructuredMacro(node: HtmlNode): string {
  const name = (getAttr(node.attrs ?? "", "ac:name") ?? "macro").toLowerCase();
  const params = findChildren(node, "ac:parameter");
  const paramMap = new Map<string, string>();
  for (const p of params) {
    const pname = (getAttr(p.attrs ?? "", "ac:name") ?? "").toLowerCase();
    if (pname) paramMap.set(pname, getPlainText(p).trim());
  }

  const plainBody = findChild(node, "ac:plain-text-body");
  const richBody = findChild(node, "ac:rich-text-body");

  if (name === "code" || name === "noformat") {
    const lang = name === "code" ? (paramMap.get("language") ?? "") : "";
    const code = plainBody ? getPlainText(plainBody) : richBody ? getPlainText(richBody) : "";
    const cleanCode = code.replace(/^\n+|\n+$/g, "");
    const title = paramMap.get("title");
    const titleLine = title ? `*${title}*\n` : "";
    return `${titleLine}\`\`\`${lang}\n${cleanCode}\n\`\`\`\n\n`;
  }

  if (name === "info" || name === "note" || name === "warning" || name === "tip" || name === "panel" || name === "expand") {
    const label = name.charAt(0).toUpperCase() + name.slice(1);
    const title = paramMap.get("title");
    const innerMd = richBody
      ? renderBlocks(richBody.children, 0)
      : plainBody
        ? getPlainText(plainBody)
        : "";
    return renderCallout(label, title, innerMd);
  }

  if (name === "toc") {
    return "";
  }

  const innerMd = richBody ? renderBlocks(richBody.children, 0).trim() : "";
  if (innerMd) {
    return `[Confluence macro: ${name}]\n\n${innerMd}\n\n`;
  }
  return `[Confluence macro: ${name}]\n\n`;
}

function detectExportViewCallout(className: string): string | null {
  if (className.includes("confluence-information-macro-information")) return "Info";
  if (className.includes("confluence-information-macro-note")) return "Note";
  if (className.includes("confluence-information-macro-warning")) return "Warning";
  if (className.includes("confluence-information-macro-tip")) return "Tip";
  return null;
}

function renderBlocks(nodes: HtmlNode[], listDepth: number): string {
  let out = "";
  let inlineBuffer: HtmlNode[] = [];

  const flushInline = () => {
    if (inlineBuffer.length === 0) return;
    const text = renderInline(inlineBuffer).trim();
    inlineBuffer = [];
    if (text) out += `${text}\n\n`;
  };

  const blockTags = new Set([
    "h1", "h2", "h3", "h4", "h5", "h6",
    "p", "div", "section", "article", "header", "footer",
    "blockquote", "pre", "ul", "ol", "table", "hr",
    "ac:structured-macro", "ac:task-list", "ac:layout", "ac:layout-section", "ac:layout-cell",
  ]);

  for (const node of nodes) {
    if (node.type === "text") {
      if ((node.text ?? "").trim() !== "" || inlineBuffer.length > 0) {
        inlineBuffer.push(node);
      }
      continue;
    }

    const tag = node.tag ?? "";
    const attrs = node.attrs ?? "";
    if (tag === "script" || tag === "style") continue;

    if (!blockTags.has(tag)) {
      inlineBuffer.push(node);
      continue;
    }

    flushInline();

    if (/^h[1-6]$/.test(tag)) {
      const level = Number.parseInt(tag.slice(1), 10);
      const text = renderInline(node.children).trim();
      if (text) out += `${"#".repeat(level)} ${text}\n\n`;
      continue;
    }

    if (tag === "p") {
      const text = renderInline(node.children).trim();
      if (text) out += `${text}\n\n`;
      continue;
    }

    if (tag === "hr") {
      out += "---\n\n";
      continue;
    }

    if (tag === "pre") {
      const shParams = getAttr(attrs, "data-syntaxhighlighter-params") ?? "";
      const brushMatch = shParams.match(/brush:\s*([a-zA-Z0-9_-]+)/i);
      const lang = brushMatch ? brushMatch[1]! : "";
      const codeText = getPlainText(node).replace(/^\n+|\n+$/g, "");
      out += `\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
      continue;
    }

    if (tag === "blockquote") {
      const inner = renderBlocks(node.children, 0).trim();
      if (inner) {
        const quoted = inner
          .split("\n")
          .map((l) => (l.trim() === "" ? ">" : `> ${l}`))
          .join("\n");
        out += `${quoted}\n\n`;
      }
      continue;
    }

    if (tag === "ul") {
      out += renderList(node, false, listDepth);
      continue;
    }

    if (tag === "ol") {
      out += renderList(node, true, listDepth);
      continue;
    }

    if (tag === "ac:task-list") {
      out += renderTaskList(node, listDepth);
      continue;
    }

    if (tag === "table") {
      out += renderTable(node);
      continue;
    }

    if (tag === "ac:structured-macro") {
      out += renderStructuredMacro(node);
      continue;
    }

    if (tag === "div") {
      const cls = (getAttr(attrs, "class") ?? "").toLowerCase();
      if (cls.includes("toc-macro")) {
        continue;
      }
      const calloutType = detectExportViewCallout(cls);
      if (calloutType) {
        const titleNode = collectDescendantElements(
          node,
          (n) => n.tag === "p" && (getAttr(n.attrs ?? "", "class") ?? "").includes("title"),
        )[0];
        const bodyNode = collectDescendantElements(
          node,
          (n) => n.tag === "div" && (getAttr(n.attrs ?? "", "class") ?? "").includes("confluence-information-macro-body"),
        )[0];
        const title = titleNode ? getPlainText(titleNode).trim() : undefined;
        const bodyMd = bodyNode ? renderBlocks(bodyNode.children, 0) : renderBlocks(node.children, 0);
        out += renderCallout(calloutType, title, bodyMd);
        continue;
      }
      out += renderBlocks(node.children, listDepth);
      continue;
    }

    // Generic containers (section, ac:layout, etc.)
    out += renderBlocks(node.children, listDepth);
  }

  flushInline();
  return out;
}

export function htmlToMarkdown(html: string): string {
  if (!html || !html.trim()) return "";
  const tree = parseHtmlTree(html);
  const rendered = renderBlocks(tree.children, 0);
  return rendered.replace(/\n{3,}/g, "\n\n").trim();
}

// =============================================================================
// Markdown -> Confluence Storage XHTML
// =============================================================================

function renderInlineMarkdownToStorage(text: string): string {
  // Tokenize inline code spans first so formatting inside `...` is not parsed
  const parts: string[] = [];
  const codeSpanRe = /(`+)([^`]*?)\1/g;
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  const formatProseSegment = (seg: string): string => {
    // Process links & images via placeholder tokens so URLs aren't mangled by * or _
    const placeholders: string[] = [];
    const stash = (xhtml: string) => {
      const idx = placeholders.length;
      placeholders.push(xhtml);
      return `\u0000PH${idx}\u0000`;
    };

    let work = seg;

    // Images ![alt](url)
    work = work.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_f, alt: string, url: string) => {
      if (url.startsWith("attachment:")) {
        const filename = url.slice("attachment:".length);
        return stash(
          `<ac:image ac:alt="${escapeXml(alt)}"><ri:attachment ri:filename="${escapeXml(filename)}" /></ac:image>`,
        );
      }
      return stash(
        `<ac:image ac:alt="${escapeXml(alt)}"><ri:url ri:value="${escapeXml(url)}" /></ac:image>`,
      );
    });

    // Links [text](url)
    work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_f, label: string, url: string) => {
      return stash(`<a href="${escapeXml(url)}">${escapeXml(label)}</a>`);
    });

    // Escape remaining raw XML characters in prose
    work = escapeXml(work);

    // Bold **...** or __...__
    work = work.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    work = work.replace(/__(.+?)__/g, "<strong>$1</strong>");

    // Strikethrough ~~...~~
    work = work.replace(/~~(.+?)~~/g, "<del>$1</del>");

    // Italic *...* or _..._ (avoid matching mid-word underscores)
    work = work.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
    work = work.replace(/(^|[\s(>])_([^_\n]+?)_(?=[\s.,;:!?)]|$)/g, "$1<em>$2</em>");

    // Restore placeholders
    work = work.replace(/\u0000PH(\d+)\u0000/g, (_f, idxStr: string) => placeholders[Number.parseInt(idxStr, 10)] ?? "");
    return work;
  };

  while ((m = codeSpanRe.exec(text)) !== null) {
    if (m.index > lastIndex) {
      parts.push(formatProseSegment(text.slice(lastIndex, m.index)));
    }
    parts.push(`<code>${escapeXml(m[2]!)}</code>`);
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < text.length) {
    parts.push(formatProseSegment(text.slice(lastIndex)));
  }

  return parts.join("");
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function markdownToStorage(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  let taskIdCounter = 1;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed === "") {
      i++;
      continue;
    }

    // 1. Fenced code block ```lang
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] ?? "";
      i++;
      const codeLines: string[] = [];
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence

      const langParam = lang
        ? `<ac:parameter ac:name="language">${escapeXml(lang)}</ac:parameter>`
        : "";
      blocks.push(
        `<ac:structured-macro ac:name="code">${langParam}<ac:plain-text-body><![CDATA[${escapeCdata(codeLines.join("\n"))}]]></ac:plain-text-body></ac:structured-macro>`,
      );
      continue;
    }

    // 2. ATX Heading # ... ######
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = renderInlineMarkdownToStorage(headingMatch[2]!.trim());
      blocks.push(`<h${level}>${content}</h${level}>`);
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^([-*_])(\s*\1){2,}\s*$/.test(trimmed)) {
      blocks.push("<hr />");
      i++;
      continue;
    }

    // 4. GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2; // skip header and separator
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
        bodyRows.push(splitTableRow(lines[i]!));
        i++;
      }
      const ths = headers.map((h) => `<th>${renderInlineMarkdownToStorage(h)}</th>`).join("");
      const trs = bodyRows
        .map((r) => {
          const padded = [...r];
          while (padded.length < headers.length) padded.push("");
          const tds = padded
            .slice(0, headers.length)
            .map((c) => `<td>${renderInlineMarkdownToStorage(c)}</td>`)
            .join("");
          return `<tr>${tds}</tr>`;
        })
        .join("");
      blocks.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      continue;
    }

    // 5. Blockquote / Callout
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i++;
      }
      const firstLine = quoteLines[0] ?? "";
      const calloutMatch = firstLine.match(/^\[!(NOTE|INFO|WARNING|TIP)\]\s*(.*)$/i);
      if (calloutMatch) {
        const macroName = calloutMatch[1]!.toLowerCase();
        const restFirst = calloutMatch[2]?.trim();
        const innerLines = restFirst ? [restFirst, ...quoteLines.slice(1)] : quoteLines.slice(1);
        const innerXhtml = innerLines.length > 0 ? markdownToStorage(innerLines.join("\n")) : "<p></p>";
        blocks.push(
          `<ac:structured-macro ac:name="${macroName}"><ac:rich-text-body>${innerXhtml}</ac:rich-text-body></ac:structured-macro>`,
        );
      } else {
        const innerXhtml = markdownToStorage(quoteLines.join("\n"));
        blocks.push(`<blockquote>${innerXhtml}</blockquote>`);
      }
      continue;
    }

    // 6. Task list (- [ ] or - [x])
    if (/^\s*[-*+]\s+\[([ xX])\]\s+/.test(line)) {
      const tasks: string[] = [];
      while (i < lines.length) {
        const tm = lines[i]!.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
        if (!tm) break;
        const status = tm[1]!.toLowerCase() === "x" ? "complete" : "incomplete";
        const body = renderInlineMarkdownToStorage(tm[2]!.trim());
        tasks.push(
          `<ac:task><ac:task-id>${taskIdCounter++}</ac:task-id><ac:task-status>${status}</ac:task-status><ac:task-body>${body}</ac:task-body></ac:task>`,
        );
        i++;
      }
      blocks.push(`<ac:task-list>${tasks.join("")}</ac:task-list>`);
      continue;
    }

    // 7. Unordered or ordered list
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const listStartOrdered = /^\s*\d+\.\s+/.test(line);
      const listLines: string[] = [];
      while (i < lines.length && (/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!) || /^\s{2,}\S/.test(lines[i]!))) {
        listLines.push(lines[i]!);
        i++;
      }
      blocks.push(renderMarkdownListToStorage(listLines, listStartOrdered));
      continue;
    }

    // 8. Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (
        curTrim === "" ||
        /^(#{1,6})\s+/.test(cur) ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        curTrim.startsWith(">") ||
        /^([-*_])(\s*\1){2,}\s*$/.test(curTrim) ||
        /^\s*(?:[-*+]|\d+\.)\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(curTrim);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${renderInlineMarkdownToStorage(paraLines.join(" "))}</p>`);
    }
  }

  return blocks.join("\n");
}

function renderMarkdownListToStorage(lines: string[], ordered: boolean): string {
  const tag = ordered ? "ol" : "ul";
  const itemRegex = /^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/;
  const rootIndent = (lines[0]?.match(/^(\s*)/)?.[1] ?? "").length;

  const items: Array<{ text: string; subLines: string[]; subOrdered: boolean }> = [];
  for (const line of lines) {
    const m = line.match(itemRegex);
    if (m && m[1]!.length <= rootIndent + 1) {
      items.push({ text: m[2]!.trim(), subLines: [], subOrdered: false });
    } else if (items.length > 0) {
      const last = items[items.length - 1]!;
      if (last.subLines.length === 0) {
        last.subOrdered = /^\s*\d+\.\s+/.test(line);
      }
      last.subLines.push(line);
    }
  }

  const renderedItems = items
    .map((item) => {
      const textXhtml = renderInlineMarkdownToStorage(item.text);
      const nested =
        item.subLines.length > 0
          ? renderMarkdownListToStorage(item.subLines, item.subOrdered)
          : "";
      return `<li>${textXhtml}${nested}</li>`;
    })
    .join("");

  return `<${tag}>${renderedItems}</${tag}>`;
}

// =============================================================================
// Heading Outline & Section Slicing
// =============================================================================

export interface HeadingEntry {
  level: number;
  text: string;
  line: number;
}

export function extractHeadingOutline(markdown: string): HeadingEntry[] {
  const lines = markdown.split("\n");
  const headings: HeadingEntry[] = [];
  let inCode = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (m) {
      headings.push({
        level: m[1]!.length,
        text: m[2]!.trim(),
        line: i + 1,
      });
    }
  }
  return headings;
}

export function formatHeadingOutline(headings: HeadingEntry[]): string {
  if (headings.length === 0) return "(no headings detected)";
  return headings
    .map((h) => `${"  ".repeat(Math.max(0, h.level - 1))}- ${"#".repeat(h.level)} ${h.text} (line ${h.line})`)
    .join("\n");
}

export function extractSection(
  markdown: string,
  sectionQuery: string,
): { found: boolean; heading?: string; content?: string; availableHeadings: string[] } {
  const headings = extractHeadingOutline(markdown);
  const availableHeadings = headings.map((h) => `${"#".repeat(h.level)} ${h.text}`);
  const needle = sectionQuery.trim().replace(/^#+\s*/, "").toLowerCase();

  if (!needle) {
    return { found: false, availableHeadings };
  }

  // Prefer exact case-insensitive match, then substring match
  let matchIdx = headings.findIndex((h) => h.text.toLowerCase() === needle);
  if (matchIdx === -1) {
    matchIdx = headings.findIndex((h) => h.text.toLowerCase().includes(needle));
  }
  if (matchIdx === -1) {
    return { found: false, availableHeadings };
  }

  const target = headings[matchIdx]!;
  const lines = markdown.split("\n");
  const startLineIdx = target.line - 1;

  let endLineIdx = lines.length;
  for (let i = matchIdx + 1; i < headings.length; i++) {
    if (headings[i]!.level <= target.level) {
      endLineIdx = headings[i]!.line - 1;
      break;
    }
  }

  return {
    found: true,
    heading: `${"#".repeat(target.level)} ${target.text}`,
    content: lines.slice(startLineIdx, endLineIdx).join("\n").trim(),
    availableHeadings,
  };
}
