import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attribute, segmentParagraph, detectQuoteStyle, splitLongLine, tagAfterQuote } from "../src/core/cast/attribute.ts";
import { toParagraphs, splitChapters, parsePlainText, isChapterHeading, InputError } from "../src/core/ingest/text.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/audora-observed.json", import.meta.url), "utf8")) as { text: string; lines: [string, string][] };

describe("the passage I ran through Audora", () => {
  const result = attribute(toParagraphs(fixture.text));

  it("splits into the same lines", () => {
    expect(result.lines.map((l) => l.text)).toEqual(fixture.lines.map((l) => l[1]));
  });

  it("gives each line the same speaker", () => {
    const got = result.lines.map((l) => `${l.speaker}: ${l.text}`);
    expect(got).toEqual(fixture.lines.map(([speaker, text]) => `${speaker}: ${text}`));
  });

  it("finds the same cast", () => {
    expect(result.characters.map((c) => c.name).sort()).toEqual(["Marta", "Mr. Crane", "Narrator", "Old Tobias"]);
  });

  it("works out gender from titles and pronouns", () => {
    const g = Object.fromEntries(result.characters.map((c) => [c.name, c.gender]));
    expect(g["Marta"]).toBe("female");
    expect(g["Mr. Crane"]).toBe("male");
    expect(g["Old Tobias"]).toBe("male");
  });
});

describe("segmenting quotes", () => {
  it("handles curly quotes and keeps nested single quotes", () => {
    expect(segmentParagraph("“He told me, ‘Never.’ Then left,” she said.")).toEqual([
      { kind: "quote", text: "He told me, ‘Never.’ Then left," },
      { kind: "narration", text: "she said." },
    ]);
  });

  it("treats a quote left open as running to the end of the paragraph", () => {
    expect(segmentParagraph('"It went on and on')).toEqual([{ kind: "quote", text: "It went on and on" }]);
  });

  it("detects British single quotes and leaves apostrophes alone", () => {
    const p = "‘I don’t know,’ said Anna. ‘It wasn’t me.’";
    expect(detectQuoteStyle(p)).toBe("single");
    expect(segmentParagraph(p, "single")).toEqual([
      { kind: "quote", text: "I don’t know," },
      { kind: "narration", text: "said Anna." },
      { kind: "quote", text: "It wasn’t me." },
    ]);
  });
});

describe("tags", () => {
  it.each([
    ["said Marta, without looking up.", { type: "name", name: "Marta" }],
    ["he said.", { type: "pron", gender: "male" }],
    ["she answered quietly.", { type: "pron", gender: "female" }],
    ["the stranger replied.", { type: "desc", noun: "the stranger" }],
    ["Marta quickly said.", { type: "name", name: "Marta" }],
    ["asked Dr. Watson.", { type: "name", name: "Dr. Watson" }],
    ["The lamp flickered.", null],
  ])("%s", (narration, expected) => {
    expect(tagAfterQuote(narration)).toEqual(expected);
  });
});

describe("attribution across a conversation", () => {
  it("alternates untagged lines between the two speakers", () => {
    const { lines } = attribute(toParagraphs(`"Who sent this?" asked Anna.\n\n"I have no idea," said Peter.\n\n"Are you sure?"\n\n"Quite sure."\n\n"Then we must go."`));
    expect(lines.filter((l) => l.isSpoken).map((l) => l.speaker)).toEqual(["Anna", "Peter", "Anna", "Peter", "Anna"]);
  });

  it("does not give a line to the person being addressed", () => {
    const { lines } = attribute(toParagraphs(`"Come here," said Anna.\n\n"Why?" asked Peter.\n\n"Peter, just come."`));
    expect(lines.at(-1)?.speaker).toBe("Anna");
  });

  it("does not take a common noun at the start of a sentence for a name", () => {
    const { characters } = attribute(toParagraphs(`Rain fell on the road. "Hello," said Anna.\n\nThe rain went on. Rain fell. "Stop it."`));
    expect(characters.map((c) => c.name)).not.toContain("Rain");
  });

  it("keeps two people with one surname apart", () => {
    const { characters } = attribute(toParagraphs(`"Tea?" said Mrs. Bennet.\n\n"No," said Mr. Bennet.`));
    expect(characters.map((c) => c.name)).toEqual(expect.arrayContaining(["Mrs. Bennet", "Mr. Bennet"]));
  });

  it("treats a capitalized role as a character", () => {
    const { lines } = attribute(toParagraphs(`"Have some wine," the March Hare said.\n\n"I don't see any," remarked Alice.\n\n"Your hair wants cutting," said the Hatter.`));
    expect(lines.filter((l) => l.isSpoken).map((l) => l.speaker)).toEqual(["The March Hare", "Alice", "The Hatter"]);
  });

  it("learns a role's gender from the pronouns around it", () => {
    const { characters } = attribute(toParagraphs(`The Hatter opened his eyes and shook his head. The Hatter took off his hat.\n\n"Your hair wants cutting," said the Hatter.`));
    expect(characters.find((c) => c.name === "The Hatter")?.gender).toBe("male");
  });

  it("does not take a contraction for a name", () => {
    const { characters } = attribute(toParagraphs(`"Hello," said Anna. I’m Lily went the song. "Hello again."\n\n"I’m Lily," I’m Lily said.`));
    expect(characters.map((c) => c.name)).not.toContain("I’m Lily");
  });

  it("gives a first-person narrator's own speech to the narrator", () => {
    const text = `I walked to my house and I thought about my day, and I wondered about my friend while I was on my way home to my family.\n\n"Hello," I said.\n\n"Hello yourself," said Peter.`;
    const { lines, firstPerson } = attribute(toParagraphs(text));
    expect(firstPerson).toBe(true);
    expect(lines.find((l) => l.text === "Hello,")?.speaker).toBe("Narrator");
    expect(lines.find((l) => l.text === "Hello yourself,")?.speaker).toBe("Peter");
  });

  const speakers = (text: string) => attribute(toParagraphs(text)).lines.filter((l) => l.isSpoken).map((l) => l.speaker);

  it("reads a title that is also an exclamation, and a verb it does not know", () => {
    expect(speakers(`"I fancy so," answered Lord Henry.\n\n"Are you hurt?" shrieked Diana.`)).toEqual(["Lord Henry", "Diana"]);
  });

  it("does not join a sentence opener or a place to a name", () => {
    expect(speakers(`Hence Cecil said, "I know."\n\n"So do I," said Marjorie of Brenda.`)).toEqual(["Cecil", "Marjorie"]);
  });

  it("finds who \"the\" words name when more words follow", () => {
    expect(speakers(`"Young man," said the Professor pleasantly.\n\n"How?" said the second gentleman with some wonder.\n\n"What?" asked the sleepy Noah.\n\n"Nothing," said the gamekeeper.`)).toEqual(["The Professor", "The second gentleman", "Noah", "The gamekeeper"]);
  });

  it("accepts a name that is also a word", () => {
    expect(speakers(`They may come, and then May came. He saw May. He knew that May would, and he told May so.\n\n"It is," May brightly agreed.`)).toEqual(["May"]);
  });

  it("keeps a father and son apart when both speak", () => {
    const talk = `"Go," said Mr. Emerson.\n\n"No," said George.\n\n`;
    const text = `They all knew that George Emerson was there with Mr. Emerson.\n\n${talk}${talk}"Stay," said Mr. Emerson.`;
    expect(speakers(text)).toEqual(["Mr. Emerson", expect.stringMatching(/^George/), "Mr. Emerson", expect.stringMatching(/^George/), "Mr. Emerson"]);
  });

  it("does not take \"he\" for the man being spoken to", () => {
    expect(speakers(`"Stay," said Basil.\n\n"Why?" asked Dorian.\n\nThe clock struck.\n\n"I must go, Basil," he answered.`).at(-1)).toBe("Dorian");
  });

  it("lets \"the man\" mean someone new later in the book", () => {
    const quiet = Array.from({ length: 8 }, () => "The rain fell on the road all day and nobody came.").join("\n\n");
    const got = speakers(`"Halt," said the man.\n\n${quiet}\n\n"Sit," said Peter to his wife.\n\n"I will," said Anna.\n\n"Good," said the man.`);
    expect(got.at(-1)).toBe("Peter");
    expect(got[0]).not.toBe("Peter");
  });

  it("uses a later tag to settle the lines before it", () => {
    expect(speakers(`"Who is it?"\n\n"Only me."\n\n"Come in, then," said Anna.\n\n"Thank you," said Peter.`)).toEqual(["Anna", "Peter", "Anna", "Peter"]);
  });

  it("marks tagged lines as more certain than inferred ones", () => {
    const { lines } = attribute(toParagraphs(`"One," said Anna.\n\n"Two," said Peter.\n\n"Three."`));
    expect(lines[0].confidence).toBeGreaterThan(lines.at(-1)!.confidence);
  });
});

describe("long lines", () => {
  it("never passes the limit and loses no words", () => {
    const sentence = "The quick brown fox jumped over the lazy dog and kept on running. ";
    const text = sentence.repeat(30).trim();
    const parts = splitLongLine(text, 320);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 320)).toBe(true);
    expect(parts.join(" ")).toBe(text);
  });

  it("splits a single enormous sentence", () => {
    const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const parts = splitLongLine(text, 320);
    expect(parts.every((p) => p.length <= 320)).toBe(true);
    expect(parts.join(" ")).toBe(text);
  });
});

describe("chapters and input", () => {
  const body = "Some story text goes here. ".repeat(12);

  it("recognizes headings and not ordinary sentences", () => {
    for (const h of ["Chapter 1", "CHAPTER ONE", "Chapter Twenty-One: The End", "Prologue", "IV", "I", "12."]) expect(isChapterHeading(h)).toBe(true);
    for (const n of ["Chapter one was the best, he said to her over dinner, and I agreed with every word of that long opinion he held about books and more.", "A long way", '"Chapter 1"']) expect(isChapterHeading(n)).toBe(false);
  });

  it("splits at headings and keeps the heading as the first line", () => {
    const ch = splitChapters(toParagraphs(`Chapter One: The Letter\n\n${body}\n\nChapter Two\n\n${body}`));
    expect(ch.map((c) => c.title)).toEqual(["Chapter One: The Letter", "Chapter Two"]);
    expect(ch[0].paragraphs[0]).toBe("Chapter One: The Letter");
  });

  it("ignores a table of contents", () => {
    const ch = splitChapters(toParagraphs(`Chapter 1\n\nChapter 2\n\nChapter 1\n\n${body}\n\nChapter 2\n\n${body}`));
    expect(ch).toHaveLength(2);
  });

  it("takes a short first line as the title", () => {
    expect(parsePlainText(fixture.text, "paste").title).toBe("The Lighthouse Keeper's Daughter");
    expect(parsePlainText(body, "paste").title).toBe("Untitled story");
  });

  it("refuses text under 200 characters, as Audora does", () => {
    expect(() => parsePlainText("Too short.", "paste")).toThrow(InputError);
  });

  it("treats single newlines as breaks only when no blank lines exist", () => {
    expect(toParagraphs("one\ntwo\nthree")).toEqual(["one", "two", "three"]);
    expect(toParagraphs("one\ntwo\n\nthree")).toEqual(["one two", "three"]);
  });
});
