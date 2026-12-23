// HTML to paragraphs, used by the epub reader and the link importer. linkedom works in Node and in
// browsers, so both deployments parse the same way, and nothing here runs a page's scripts.
import { parseHTML } from "linkedom";

const BLOCK = new Set(["P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "BLOCKQUOTE", "PRE", "SECTION", "ARTICLE", "TR", "HR", "DD", "DT", "FIGCAPTION"]);
const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "NAV", "ASIDE", "FOOTER", "HEADER", "FORM", "BUTTON", "SVG", "IFRAME", "TEMPLATE", "HEAD"]);

export function parseDocument(html: string): Document {
  return parseHTML(html).document as unknown as Document;
}

export function elementToParagraphs(root: Element): string[] {
  const out: string[] = [];
  let buf = "";
  const flush = () => {
    const text = buf.replace(/\s+/g, " ").trim();
    if (text) out.push(text);
    buf = "";
  };
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      buf += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    if (tag === "BR") {
      flush();
      return;
    }
    const block = BLOCK.has(tag);
    if (block) flush();
    for (const child of Array.from(el.childNodes)) walk(child);
    if (block) flush();
  };
  walk(root);
  flush();
  return out;
}

export function htmlToParagraphs(html: string): string[] {
  const doc = parseDocument(/<html|<body/i.test(html) ? html : `<html><body>${html}</body></html>`);
  const root = doc.querySelector("body") ?? doc.documentElement;
  return root ? elementToParagraphs(root) : [];
}

export function firstHeading(html: string): string {
  const doc = parseDocument(html);
  for (const sel of ["h1", "h2", "h3", "title"]) {
    const text = doc.querySelector(sel)?.textContent?.replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return "";
}
