import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { limitUtf8 } from "./utf8.js";

type Node = DefaultTreeAdapterMap["childNode"];
type Element = DefaultTreeAdapterMap["element"];
const maxLinkUrlBytes = 2_048;
const maxRenderedLinkBytes = 65_536;
const maxLinkTableBytes = 16_384;
const maxLinkRows = 128;
const maxLinkCandidates = 512;
const ignored = new Set([
  "nav",
  "footer",
  "script",
  "style",
  "svg",
  "noscript",
  "template",
  "head",
  "title",
  "iframe"
]);
const block = new Set([
  "p",
  "li",
  "blockquote",
  "div",
  "section",
  "article",
  "main",
  "ul",
  "ol",
  "aside",
  "body",
  "html",
  "header",
  "dl",
  "dt",
  "dd"
]);
const tag = (node: Node): string => ("tagName" in node ? node.tagName : "");
function plain(node: Node, depth = 0): string {
  if (depth > 128 || ignored.has(tag(node))) return "";
  if ("value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map((n) => plain(n, depth + 1)).join("") : "";
}
function attr(node: Element, key: string) {
  return node.attrs.find((a) => a.name === key)?.value;
}
function fence(text: string, min = 1) {
  let size = min;
  for (const match of text.matchAll(/`+/gu)) size = Math.max(size, match[0].length + 1);
  return "`".repeat(size);
}

/** Section boundaries are determined from the heading tree, before Markdown rendering. */
export function htmlToMarkdown(html: string, baseUrl?: string, sectionQuery?: string, outputBudget = Number.POSITIVE_INFINITY) {
  const doc = parseFragment(html);
  const query = sectionQuery?.trim().toLocaleLowerCase();
  const links = new Map<string, string>();
  const linkTableBudget = Math.min(outputBudget, maxLinkTableBytes);
  let linkTableBytes = 2; // Enclosing JSON array brackets.
  let remainingLinkBytes = Math.min(outputBudget, maxRenderedLinkBytes);
  let candidates = 0;
  let truncated = false;
  let selectedLevel = query ? 0 : 7;
  let sectionFound = !query;
  let done = false;
  const parts: string[] = [];
  function inline(node: Node, depth: number): string {
    if (depth > 128 || ignored.has(tag(node))) return "";
    if ("value" in node) return node.value.replace(/\s+/gu, " ");
    if (!("tagName" in node)) return "";
    if (node.tagName === "br") return "\n";
    const children = node.childNodes.map((n) => inline(n, depth + 1)).join("");
    if (node.tagName === "code") {
      const delimiter = fence(children);
      return delimiter + children + delimiter;
    }
    if (node.tagName === "a") {
      try {
        const href = attr(node, "href");
        if (!href) return children;
        if (++candidates > maxLinkCandidates || Buffer.byteLength(href) > maxLinkUrlBytes || remainingLinkBytes <= 0) {
          truncated = true;
          return children;
        }
        const url = new URL(href, baseUrl);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return children;
        const absolute = url.href;
        if (Buffer.byteLength(absolute) > maxLinkUrlBytes) {
          truncated = true;
          return children;
        }
        const label = children.trim() || url.host;
        const rendered = "[" + label.replace(/([\[\]\\])/gu, "\\$1") + "](<" + absolute.replace(/>/gu, "%3E") + ">)";
        const renderedBytes = Buffer.byteLength(rendered);
        if (renderedBytes > remainingLinkBytes) {
          truncated = true;
          return children;
        }
        remainingLinkBytes -= renderedBytes;
        if (!links.has(absolute)) {
          const boundedLabel = limitUtf8(label, 256);
          const rowBytes = Buffer.byteLength(JSON.stringify({ url: absolute, text: boundedLabel.text })) + (links.size ? 1 : 0);
          if (links.size < maxLinkRows && linkTableBytes + rowBytes <= linkTableBudget) {
            links.set(absolute, boundedLabel.text);
            linkTableBytes += rowBytes;
            truncated ||= boundedLabel.truncated;
          } else {
            truncated = true;
          }
        }
        return rendered;
      } catch {
        return children;
      }
    }
    return children;
  }
  function visit(node: Node, depth = 0) {
    if (done || depth > 128 || ignored.has(tag(node))) return;
    if (!("tagName" in node)) {
      if (selectedLevel && "value" in node) parts.push(inline(node, depth));
      return;
    }
    const name = node.tagName;
    if (/^h[1-6]$/u.test(name)) {
      const level = Number(name[1]);
      const heading = plain(node).trim();
      if (query) {
        if (sectionFound && level <= selectedLevel) {
          done = true;
          return;
        }
        if (
          !sectionFound &&
          [heading, attr(node, "id") ?? ""].some((s) => s.toLocaleLowerCase().includes(query))
        ) {
          selectedLevel = level;
          sectionFound = true;
        }
      }
      if (selectedLevel) parts.push("\n\n" + "#".repeat(level) + " " + inline(node, depth).trim() + "\n\n");
    } else if (name === "pre") {
      if (!selectedLevel) return;
      const code = node.childNodes.find((n) => tag(n) === "code") as Element | undefined;
      const text = plain(code ?? node).replace(/\r\n/gu, "\n");
      const marker = fence(text, 3);
      const language = code && /(?:^|\s)(?:language|lang)-([\w+-]+)/u.exec(attr(code, "class") ?? "")?.[1];
      parts.push(
        "\n\n" + marker + (language || "") + "\n" + text + (text.endsWith("\n") ? "" : "\n") + marker + "\n\n"
      );
    } else if (name === "table") {
      if (!selectedLevel) return;
      const rows: string[][] = [];
      const row = (n: Node) => {
        if (!("tagName" in n)) return;
        if (n.tagName === "tr" && rows.length < 1024)
          rows.push(
            n.childNodes
              .filter((c) => ["td", "th"].includes(tag(c)))
              .slice(0, 64)
              .map((c) =>
                inline(c, depth + 1)
                  .trim()
                  .replace(/\|/gu, "\\|")
                  .replace(/\n/gu, "<br>")
              )
          );
        else if (["thead", "tbody", "tfoot"].includes(n.tagName)) n.childNodes.forEach(row);
      };
      node.childNodes.forEach(row);
      const width = rows.reduce((w, cells) => Math.max(w, cells.length), 0);
      if (width) {
        const format = (cells: string[]) =>
          "| " + Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ") + " |";
        parts.push(
          "\n\n",
          format(rows[0]!),
          "\n",
          format(Array<string>(width).fill("---")),
          "\n",
          ...rows.slice(1).map((cells) => format(cells) + "\n"),
          "\n"
        );
      }
    } else if (["a", "code", "br"].includes(name)) {
      if (selectedLevel) parts.push(inline(node, depth));
    } else {
      if (block.has(name) && selectedLevel) parts.push("\n");
      if (name === "li" && selectedLevel) parts.push("- ");
      node.childNodes.forEach((n) => visit(n, depth + 1));
      if (block.has(name) && selectedLevel) parts.push("\n");
    }
  }
  doc.childNodes.forEach((node) => visit(node));
  return {
    content: parts.join("").trim(),
    links: Array.from(links, ([url, text]) => ({ url, text })),
    sectionFound,
    ...(truncated ? { truncated: true as const } : {})
  };
}
