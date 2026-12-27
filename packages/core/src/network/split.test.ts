import { describe, expect, it } from "vitest";
import { utf8Length } from "./bluesky.ts";
import { detectEntities } from "./entities.ts";
import { countCharacters, type Limits } from "./limits.ts";
import { splitText } from "./split.ts";

const bluesky = (maxCharacters = 300, maxBytes = 3000): Limits => ({
  network: "bluesky",
  maxCharacters,
  maxBytes,
});
const mastodon = (maxCharacters = 500): Limits => ({
  network: "mastodon",
  maxCharacters,
  charactersPerUrl: 23,
});
const threads = (maxCharacters = 500): Limits => ({
  network: "threads",
  maxCharacters,
});

const segmenter = new Intl.Segmenter();
const graphemesOf = (text: string) =>
  [...segmenter.segment(text)].map(({ index }) => index);

/** Holds `pieces` to all that `splitText` promises of those of `text`. */
function check(
  text: string,
  limits: readonly Limits[],
  pieces = splitText(text, limits),
): void {
  if (!pieces) throw new Error("The text was not split");
  const begins = new Set([...graphemesOf(text), text.length]);
  const entities = limits.flatMap(({ network }) =>
    detectEntities(network, text),
  );
  let position = 0;
  pieces.forEach((piece, index) => {
    if (pieces.length > 1) expect(piece.trim()).not.toBe("");
    for (const limit of limits) {
      expect(countCharacters(limit, piece)).toBeLessThanOrEqual(
        limit.maxCharacters,
      );
      if ("maxBytes" in limit) {
        expect(utf8Length(piece)).toBeLessThanOrEqual(limit.maxBytes);
      }
    }
    // Nothing but white space is between two pieces.
    const start = text.indexOf(piece, position);
    expect(start).toBeGreaterThanOrEqual(position);
    expect(text.slice(position, start).trim()).toBe("");
    const end = start + piece.length;
    for (const cut of index === 0 ? [end] : [start, end]) {
      expect(begins.has(cut)).toBe(true);
      expect(
        entities.filter(({ start, end }) => start < cut && cut < end),
      ).toEqual([]);
    }
    // No piece begins with a mention or a hashtag that the text has not.
    const beginsWithTag = limits.some(({ network }) =>
      detectEntities(network, piece).some(
        ({ kind, start }) => kind !== "link" && start === 0,
      ),
    );
    if (index > 0 && beginsWithTag && start === position) {
      expect(entities.some((entity) => entity.start === start)).toBe(true);
    }
    position = end;
  });
  expect(text.slice(position).trim()).toBe("");
}

/** Numbers that look random and are the same in every run. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
}

const bits = [
  ..."abc ABC .,!?- \n",
  "\n\n",
  "\r\n",
  "\u00a0",
  "   ",
  ". ",
  "word ",
  "A sentence of some length. ",
  "Donaudampfschifffahrtsgesellschaft",
  "x".repeat(60),
  "https://example.com/a/path/that/goes/on?and=on ",
  "example.com/page",
  "@ada@mastodon.example",
  "@ada.bsky.test ",
  "#hashtag",
  "＃hashtag",
  "#日本語 ",
  "👩‍👩‍👧‍👦",
  "🇮🇹🇫🇷",
  "👍🏽",
  "e\u0301\u0323",
  // The accent is on the space.
  " \u0301mark",
  "你好，世界。今天天气很好！",
  "สวัสดีชาวโลก",
  "مرحبا بالعالم ",
];

describe("splitText", () => {
  it("leaves a text that fits as it is", () => {
    expect(splitText("  Short.\n", [bluesky()])).toEqual(["  Short.\n"]);
  });

  it("cuts at the end of a paragraph before the end of a sentence, and there before a word", () => {
    expect(splitText("One two. Three\n\nfour five six", [bluesky(20)])).toEqual(
      ["One two. Three", "four five six"],
    );
    expect(splitText("One two. Three four five", [bluesky(14)])).toEqual([
      "One two.",
      "Three four",
      "five",
    ]);
    expect(splitText("one two three four", [bluesky(10)])).toEqual([
      "one two",
      "three four",
    ]);
  });

  it("cuts a list at the end of a line", () => {
    expect(
      splitText("- bread and milk\n- eggs and flour\n- tea", [bluesky(30)]),
    ).toEqual(["- bread and milk", "- eggs and flour\n- tea"]);
  });

  it("makes no part of a heading alone", () => {
    expect(
      splitText("News\n\nThe harbour opens again on Monday.", [bluesky(25)]),
    ).toEqual(["News\n\nThe harbour opens", "again on Monday."]);
  });

  it("cuts inside a word only where the word alone is too long", () => {
    // The long word does not begin in the room that is left before it.
    expect(splitText(`ab ${"x".repeat(25)} cd`, [bluesky(10)])).toEqual([
      "ab",
      "x".repeat(10),
      "x".repeat(10),
      "xxxxx cd",
    ]);
  });

  it("cuts inside a word before no @ and no #, which would be a mention or a hashtag then", () => {
    expect(splitText("xxxxxxxxxx@ada", [bluesky(10)])).toEqual([
      "xxxxxxxxx",
      "x@ada",
    ]);
    expect(splitText("xxxxxxxxxx#one two", [bluesky(10)])).toEqual([
      "xxxxxxxxx",
      "x#one two",
    ]);
    // As a Japanese keyboard writes it.
    expect(splitText("xxxxxxxxxx＃one two", [bluesky(10)])).toEqual([
      "xxxxxxxxx",
      "x＃one two",
    ]);
  });

  it("keeps an accent with the space that it is on", () => {
    expect(splitText(`${"x".repeat(10)} \u0301mark`, [bluesky(10)])).toEqual([
      "x".repeat(10),
      " \u0301mark",
    ]);
    expect(splitText("xxxxxx  \u0301mark", [bluesky(10)])).toEqual([
      "xxxxxx",
      " \u0301mark",
    ]);
  });

  it("cuts a script without spaces at a sentence or between words", () => {
    expect(splitText("你好世界。今天天气很好", [bluesky(9)])).toEqual([
      "你好世界。",
      "今天天气很好",
    ]);
  });

  it("keeps a link, a mention and a hashtag whole", () => {
    const link = "https://example.com/a?b=C";
    expect(splitText(`See this ${link}`, [bluesky(30)])).toEqual([
      "See this",
      link,
    ]);
    expect(splitText("Thank you @ada.bsky.test", [bluesky(20)])).toEqual([
      "Thank you",
      "@ada.bsky.test",
    ]);
  });

  it("counts a link as its network does, however long it is", () => {
    const link = `https://example.com/${"a".repeat(2000)}`;
    // 23 on Mastodon, whatever its length.
    expect(splitText(`${link} one two`, [mastodon(27)])).toEqual([
      `${link} one`,
      "two",
    ]);
    // In full on Bluesky, where no piece can hold it.
    expect(splitText(`${link} one two`, [bluesky()])).toBeNull();
  });

  it("keeps to the bytes of a network that limits both", () => {
    const family = "👩‍👩‍👧‍👦";
    // 25 bytes each: 4 of them, where 10 characters would be allowed.
    expect(splitText(family.repeat(6), [bluesky(10, 100)])).toEqual([
      family.repeat(4),
      family.repeat(2),
    ]);
  });

  it("keeps to every limit at once, each counted in its own way", () => {
    const emoji = "👍".repeat(12);
    // An emoji is one character on Bluesky and four on Threads.
    expect(splitText(emoji, [bluesky(8), threads(20)])).toEqual([
      "👍".repeat(5),
      "👍".repeat(5),
      "👍👍",
    ]);
  });

  it("begins with the text where white space alone fills the first piece", () => {
    expect(splitText(`${" ".repeat(30)}one two`, [bluesky(5)])).toEqual([
      "one",
      "two",
    ]);
  });

  it("holds for texts of every kind, and all networks", () => {
    let checked = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const next = numbers(seed);
      const text = Array.from(
        { length: 1 + next(120) },
        () => bits[next(bits.length)] ?? "",
      ).join("");
      // Above what the longest of the bits counts, or no piece holds it.
      const limit = 150 + next(150);
      const limits = [
        [bluesky(limit)],
        [bluesky(limit, 700)],
        [mastodon(limit)],
        [threads(limit)],
        [bluesky(limit), mastodon(limit + 40), threads(limit + 80)],
      ][next(5)];
      // Bits that follow each other can make a link that is longer than
      // any piece. Then there is nothing to check.
      const pieces = limits && splitText(text, limits);
      if (!pieces) continue;
      check(text, limits, pieces);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(30);
  });

  it.each([
    [
      "sentences",
      "The ferry leaves at noon, and comes back late. ".repeat(210),
    ],
    ["one word", "x".repeat(10_000)],
    ["emoji", "👩‍👩‍👧‍👦".repeat(900)],
    ["links", "https://example.com/a ".repeat(450)],
    ["a script without spaces", "你好世界。".repeat(2000)],
    ["white space", `${" ".repeat(9_999)}x`],
    ["paragraphs", "a\n\n".repeat(3300)],
  ])("holds for a text as long as a part can be: %s", (_, text) => {
    check(text, [bluesky(), mastodon(), threads()]);
  });
});
