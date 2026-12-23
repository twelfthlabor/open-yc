import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { MAX_FILE_BYTES, parseFile, pdfPagesToParagraphs } from "../src/core/ingest/file.ts";
import { importLink, parseStoryUrl, siteFor } from "../src/core/ingest/link.ts";
import { InputError } from "../src/core/ingest/text.ts";
import { htmlToParagraphs } from "../src/core/ingest/html.ts";

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
const story = `<p>"Hello," said Anna.</p><p>${words(60)}</p>`;

function epub(chapters: Record<string, string>): Uint8Array {
  const items = Object.keys(chapters).map((n, i) => `<item id="c${i}" href="${n}" media-type="application/xhtml+xml"/>`).join("");
  const spine = Object.keys(chapters).map((_, i) => `<itemref idref="c${i}"/>`).join("");
  return zipSync({
    "META-INF/container.xml": strToU8(`<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>`),
    "OEBPS/book.opf": strToU8(`<package><metadata><title>My Book</title><creator>A. Writer</creator></metadata><manifest>${items}</manifest><spine>${spine}</spine></package>`),
    ...Object.fromEntries(Object.entries(chapters).map(([n, html]) => [`OEBPS/${n}`, strToU8(`<html><head><title>x</title><style>p{}</style></head><body>${html}</body></html>`)])),
  });
}

/** A minimal, valid single-page PDF that draws each string on its own line. */
function pdf(lines: string[]): Uint8Array {
  const content = `BT /F1 12 Tf 72 720 Td 16 TL ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return strToU8(out);
}

describe("epub", () => {
  it("reads chapters in spine order with the book's title and author", async () => {
    const book = await parseFile("x.epub", epub({ "one.xhtml": `<h1>The Start</h1>${story}`, "two.xhtml": `<h1>The End</h1>${story}` }));
    expect(book.title).toBe("My Book");
    expect(book.author).toBe("A. Writer");
    expect(book.chapters.map((c) => c.title)).toEqual(["The Start", "The End"]);
    expect(book.chapters[0].paragraphs[1]).toBe('"Hello," said Anna.');
  });

  it("skips covers and other near-empty pages", async () => {
    const book = await parseFile("x.epub", epub({ "cover.xhtml": "<p>Cover</p>", "one.xhtml": story }));
    expect(book.chapters).toHaveLength(1);
    expect(book.chapters[0].title).toBe("Chapter 1");
  });

  it("reads a chapter whose file name has a bare percent sign", async () => {
    const book = await parseFile("x.epub", epub({ "100% true.xhtml": story }));
    expect(book.chapters).toHaveLength(1);
  });

  it("does not read scripts or styles as story text", async () => {
    const book = await parseFile("x.epub", epub({ "one.xhtml": `<script>alert("no")</script>${story}` }));
    expect(book.chapters[0].paragraphs.join(" ")).not.toContain("alert");
  });

  it("explains a damaged file", async () => {
    await expect(parseFile("x.epub", strToU8("nope"))).rejects.toThrow(/damaged/);
    await expect(parseFile("x.epub", zipSync({ "a.txt": strToU8("a") }))).rejects.toThrow(/container/);
  });
});

describe("docx", () => {
  const docx = (paragraphs: string) => zipSync({
    "word/document.xml": strToU8(`<w:document><w:body>${paragraphs}</w:body></w:document>`),
    "docProps/core.xml": strToU8("<cp><dc:title>Doc &amp; Title</dc:title><dc:creator>Me</dc:creator></cp>"),
  });
  const p = (text: string, style = "") => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;

  it("splits chapters at heading styles and unescapes text", async () => {
    const body = words(60);
    const book = await parseFile("x.docx", docx(`${p("One", "Heading1")}${p(body)}${p("Two", "Heading1")}${p(`R&amp;D ${body}`)}`));
    expect(book.title).toBe("Doc & Title");
    expect(book.chapters.map((c) => c.title)).toEqual(["One", "Two"]);
    expect(book.chapters[1].paragraphs[1].startsWith("R&D")).toBe(true);
  });

  it("finds written chapter headings when there are no styles", async () => {
    const body = words(60);
    const book = await parseFile("x.docx", docx(`${p("Chapter 1")}${p(body)}${p("Chapter 2")}${p(body)}`));
    expect(book.chapters).toHaveLength(2);
  });
});

describe("pdf", () => {
  it("reads a real PDF", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `This is line number ${i} of a story that has real words in it.`);
    const book = await parseFile("my-story.pdf", pdf(lines));
    const text = book.chapters.flatMap((c) => c.paragraphs).join(" ");
    expect(text).toContain("line number 11");
    expect(book.title).toBe("my story");
  });

  it("says when a PDF has no text", async () => {
    await expect(parseFile("x.pdf", pdf(["short"]))).rejects.toThrow(/scanned/);
  });

  it("reports a damaged PDF rather than crashing", async () => {
    await expect(parseFile("x.pdf", strToU8("%PDF-1.4 garbage"))).rejects.toThrow(InputError);
  });

  const item = (str: string, x: number, y: number) => ({ str, transform: [12, 0, 0, 12, x, y] });

  it("removes repeated headers and page numbers", () => {
    const page = (n: number) => [item("My Novel", 72, 760), item("Body text on this page goes on.", 72, 700), item(String(n), 300, 40)];
    const out = pdfPagesToParagraphs([page(1), page(2), page(3), page(4)]);
    expect(out.join(" ")).not.toContain("My Novel");
    expect(out.join(" ")).not.toMatch(/\b[1-4]\b/);
  });

  it("joins hyphenated words and wrapped lines, and splits at indents", () => {
    const out = pdfPagesToParagraphs([[item("The begin-", 72, 700), item("ning of it all.", 72, 686), item("A new paragraph.", 90, 672)]]);
    expect(out).toEqual(["The beginning of it all.", "A new paragraph."]);
  });
});

describe("other files", () => {
  it("reads txt, including older encodings", async () => {
    const latin = new Uint8Array([...strToU8(`Caf`), 0xe9, ...strToU8(` ${words(60)}`)]);
    const book = await parseFile("notes.txt", latin);
    expect(book.chapters[0].paragraphs[0].startsWith("Café")).toBe(true);
  });

  it("refuses other types and oversized files", async () => {
    await expect(parseFile("x.exe", strToU8("hi"))).rejects.toThrow(/epub, pdf, docx or txt/);
    await expect(parseFile("x.txt", new Uint8Array(MAX_FILE_BYTES + 1))).rejects.toThrow(/15 MB/);
    await expect(parseFile("x.txt", new Uint8Array())).rejects.toThrow(/empty/);
  });
});

describe("html", () => {
  it("keeps paragraphs, honors line breaks and skips page furniture", () => {
    expect(htmlToParagraphs("<nav>Menu</nav><p>One <b>two</b></p><p>Three<br>Four</p><script>x()</script>")).toEqual(["One two", "Three", "Four"]);
  });
});

describe("which links are allowed", () => {
  it.each(["https://www.wattpad.com/123-x", "https://archiveofourown.org/works/1", "https://old.reddit.com/r/a/comments/b/c/", "https://medium.com/@a/b", "https://writer.medium.com/b", "https://writer.substack.com/p/x"])("accepts %s", (u) => {
    expect(siteFor(new URL(u))).toBeTruthy();
  });

  it.each(["http://169.254.169.254/latest", "http://localhost:8080/", "https://evilwattpad.com/", "https://wattpad.com.evil.com/", "https://reddit.com:8443/x", "https://user:pw@reddit.com/x", "file:///etc/passwd", "ftp://reddit.com/x"])("refuses %s", (u) => {
    expect(siteFor(new URL(u))).toBeNull();
  });

  it("explains what to do with an unsupported or malformed link", () => {
    expect(() => parseStoryUrl("https://example.com/story")).toThrow(/paste the text/);
    expect(() => parseStoryUrl("not a link")).toThrow(/does not look like a link/);
  });
});

const respond = (body: string, status = 200, headers: Record<string, string> = {}) => new Response(body, { status, headers });
const body = words(80);

describe("importing links", () => {
  it("reads a Reddit post through its JSON", async () => {
    let asked = "";
    const book = await importLink("https://www.reddit.com/r/stories/comments/abc/my_story/", (async (u: string) => {
      asked = u;
      return respond(JSON.stringify([{ data: { children: [{ data: { title: "My Story", author: "bob", selftext: `"Hi," said Anna.\n\n${body}` } }] } }]));
    }) as typeof fetch);
    expect(asked).toContain(".json");
    expect(book.title).toBe("My Story");
    expect(book.author).toBe("u/bob");
  });

  it("reads every chapter of an AO3 work", async () => {
    const html = `<html><body><h2 class="title">Great Fic</h2><a rel="author">writer</a><div id="chapters">
      <div class="chapter"><h3 class="title">Chapter 1: Start</h3><div class="userstuff"><h3>Chapter Text</h3><p>${body}</p></div></div>
      <div class="chapter"><h3 class="title">Chapter 2: End</h3><div class="userstuff"><p>${body}</p></div></div></div></body></html>`;
    let asked = "";
    const book = await importLink("https://archiveofourown.org/works/123/chapters/9", (async (u: string) => {
      asked = u;
      return respond(html);
    }) as typeof fetch);
    expect(asked).toBe("https://archiveofourown.org/works/123?view_full_work=true");
    expect(book.title).toBe("Great Fic");
    expect(book.chapters.map((c) => c.title)).toEqual(["Chapter 1: Start", "Chapter 2: End"]);
    expect(book.chapters[0].paragraphs).not.toContain("Chapter Text");
  });

  it("does not click through AO3's adult content warning", async () => {
    await expect(importLink("https://archiveofourown.org/works/1", (async () => respond(`<p class="caution">This work could have adult content.</p>`)) as unknown as typeof fetch)).rejects.toThrow(/confirm/);
  });

  it("reports a locked AO3 work", async () => {
    const f = (async (u: string) => (u.includes("/works/") ? respond("", 302, { location: "https://archiveofourown.org/users/login" }) : respond("login"))) as typeof fetch;
    await expect(importLink("https://archiveofourown.org/works/1", f)).rejects.toThrow(/signed-in/);
  });

  const wattpadFetch = (asked: string[]) => (async (u: string) => {
    asked.push(u);
    if (u.includes("/api/v3/story_parts/")) return respond(JSON.stringify({ groupId: 42 }));
    if (u.includes("/api/v3/stories/42")) return respond(JSON.stringify({ title: "Wattpad Tale", user: { name: "writer" }, parts: [{ id: 1, title: "Part One" }, { id: 2, title: "Part Two" }] }));
    return respond(`<p data-p-id="a">"Part ${u.match(/id=(\d+)/)?.[1]} speaks," she said.</p><p>${body}</p>`);
  }) as unknown as typeof fetch;

  it("reads every part of a Wattpad story, in order", async () => {
    const book = await importLink("https://www.wattpad.com/story/42-my-tale", wattpadFetch([]));
    expect(book.title).toBe("Wattpad Tale");
    expect(book.author).toBe("writer");
    expect(book.chapters.map((c) => c.title)).toEqual(["Part One", "Part Two"]);
    expect(book.chapters[1].paragraphs[1]).toBe('"Part 2 speaks," she said.');
  });

  it("finds the whole Wattpad story from a link to one chapter", async () => {
    const asked: string[] = [];
    const book = await importLink("https://www.wattpad.com/123-my-tale-part-one", wattpadFetch(asked));
    expect(asked[0]).toContain("/story_parts/123");
    expect(book.chapters).toHaveLength(2);
  });

  it("points AO3 readers to the download button when AO3 refuses", async () => {
    await expect(importLink("https://archiveofourown.org/works/1", (async () => respond("no", 418)) as unknown as typeof fetch)).rejects.toThrow(/Download, then EPUB/);
  });

  it("reads an article on Substack", async () => {
    const paragraphs = Array.from({ length: 8 }, () => `<p>${body}</p>`).join("");
    const book = await importLink("https://x.substack.com/p/tale", (async () => respond(`<html><head><title>Tale</title></head><body><article>${paragraphs}</article></body></html>`)) as unknown as typeof fetch);
    expect(book.title).toBe("Tale");
    expect(book.chapters[0].paragraphs.length).toBeGreaterThan(3);
  });

  it("stops a redirect to another host", async () => {
    const f = (async () => respond("", 302, { location: "http://169.254.169.254/" })) as unknown as typeof fetch;
    await expect(importLink("https://www.wattpad.com/1-x", f)).rejects.toThrow(/redirects to a site/);
  });

  it("says plainly when a site refuses", async () => {
    await expect(importLink("https://www.wattpad.com/story/1-x", (async () => respond("no", 403)) as unknown as typeof fetch)).rejects.toThrow(/refused this request \(status 403\)/);
    await expect(importLink("https://medium.com/@a/b", (async () => respond("no", 404)) as unknown as typeof fetch)).rejects.toThrow(/does not exist/);
  });

  it("says when a paywall leaves too little text", async () => {
    await expect(importLink("https://www.reddit.com/r/a/comments/b/c", (async () => respond(JSON.stringify([{ data: { children: [{ data: { title: "x", selftext: "short" } }] } }]))) as unknown as typeof fetch)).rejects.toThrow(/Too little/);
  });

  it("reports a network failure", async () => {
    await expect(importLink("https://www.wattpad.com/1-x", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).rejects.toThrow(/did not respond/);
  });
});
