import { utf8Length } from "./bluesky.ts";
import { detectEntities } from "./entities.ts";
import { countCharacters, type Limits } from "./limits.ts";

/**
 * Splits a text that is too long for a post into the parts of a thread. A
 * pure function, for the editor to offer it: what comes out is ordinary
 * parts, which a person then edits.
 */

/**
 * What a cut at a place of the text would divide, from what a reader
 * would least like to see divided to what they would not mind.
 */
const inWord = 1;
const betweenWords = 2;
const betweenSentences = 3;
const betweenParagraphs = 4;

/**
 * White space at which a text may be cut, and which then goes. Not the
 * spaces that say that their two sides belong together.
 */
const space = String.raw`[^\S\u00A0\u202F\uFEFF]`;
const spaces = new RegExp(`${space}+`, "g");

/** What ends a sentence in the scripts that write no space after one. */
const closing = /[。！？｡．…」』）】〉》、，；：]/;
const ending = /[。！？｡．」』）]/;

type Granularity = NonNullable<Intl.SegmenterOptions["granularity"]>;

// Made when each is first needed, so that a browser without it can still
// load the rest of this package.
const segmenters = new Map<Granularity, Intl.Segmenter>();

function segmentsOf(text: string, granularity: Granularity): Intl.Segments {
  let segmenter = segmenters.get(granularity);
  if (!segmenter) {
    segmenter = new Intl.Segmenter(undefined, { granularity });
    segmenters.set(granularity, segmenter);
  }
  return segmenter.segment(text);
}

/**
 * The best cut of each place of `text`, by its index, or 0 where the text
 * must not be cut: inside a character that a person sees as one, and
 * inside a link, a mention or a hashtag of any network. White space is
 * cut at its beginning, and stands between the pieces then: `gaps` has
 * where it ends.
 */
function cutsOf(text: string, networks: readonly Limits["network"][]) {
  const cuts = new Uint8Array(text.length + 1);
  const gaps = new Map<number, number>();
  const raise = (index: number, cut: number) => {
    // Only where a grapheme begins, which has at least the lowest cut.
    if ((cuts[index] ?? 0) !== 0) {
      cuts[index] = Math.max(cuts[index] ?? 0, cut);
    }
  };
  for (const { index } of segmentsOf(text, "grapheme")) cuts[index] = inWord;
  cuts[text.length] = inWord;

  // Where a word begins right after another, or after the punctuation of
  // a script without spaces: Chinese, Japanese, Thai. Between a word and
  // the full stop after it, and at a hyphen, nothing is cut.
  let wordBefore = false;
  for (const { index, isWordLike = false } of segmentsOf(text, "word")) {
    if (isWordLike && (wordBefore || closing.test(text.charAt(index - 1)))) {
      raise(index, betweenWords);
    }
    wordBefore = isWordLike;
  }
  const sentenceStarts = new Set<number>();
  for (const { index } of segmentsOf(text, "sentence")) {
    sentenceStarts.add(index);
    if (ending.test(text.charAt(index - 1))) raise(index, betweenSentences);
  }

  for (const { index, 0: gap } of text.matchAll(spaces)) {
    let end = index + gap.length;
    // The last space can carry an accent, and is a character with it.
    while (end > index && cuts[end] === 0) end -= 1;
    if (end === index) continue;
    gaps.set(index, end);
    const lines = gap.split(/\r\n?|[\n\u2028\u2029]/).length - 1;
    // In the middle of the white space there is nothing to cut. A line
    // that ends, as in a list, is as good a place as the end of a
    // sentence.
    cuts.fill(0, index + 1, end);
    raise(
      index,
      lines > 1
        ? betweenParagraphs
        : lines === 1 || sentenceStarts.has(end)
          ? betweenSentences
          : betweenWords,
    );
  }

  // Where nothing else speaks for a cut, not one that would make a mention
  // or a hashtag of what was none in the middle of a word.
  for (const { index } of text.matchAll(/[@#＃]/g)) {
    if (cuts[index] === inWord) cuts[index] = 0;
  }

  // As every network that gets the text reads it, and as any might.
  for (const network of [null, ...networks]) {
    for (const { start, end } of detectEntities(network, text)) {
      cuts.fill(0, start + 1, end);
    }
  }
  return { cuts, gaps };
}

/**
 * The pieces of `text` that each fit all of `limits`, in their order: one
 * if the text fits already. Each is as long as it can be, cut at the end
 * of a paragraph, else of a line or a sentence, else of a word, and
 * inside a word only where that word alone does not fit. The end of a
 * paragraph or a sentence is taken if at least half of what would fit
 * stands before it: a heading is no part of its own.
 *
 * The pieces have every character of the text in its order, apart from the
 * white space at the cuts. None of several is empty.
 *
 * Null if something that is not cut is longer by itself than a limit: a
 * link, on a network that counts it in full.
 *
 * Counting is what costs, and only stretches about as long as a piece are
 * counted, a few for each piece. So the work grows with the length of the
 * text, and not with its square.
 */
export function splitText(
  text: string,
  limits: readonly Limits[],
): string[] | null {
  const fits = (piece: string) =>
    limits.every(
      (limit) =>
        countCharacters(limit, piece) <= limit.maxCharacters &&
        (!("maxBytes" in limit) || utf8Length(piece) <= limit.maxBytes),
    );
  if (fits(text)) return [text];

  const { cuts, gaps } = cutsOf(text, [
    ...new Set(limits.map(({ network }) => network)),
  ]);
  const places: number[] = [];
  cuts.forEach((cut, index) => {
    if (cut > 0) places.push(index);
  });
  const shortest = Math.min(...limits.map((limit) => limit.maxCharacters));

  const pieces: string[] = [];
  let start = 0;
  // The first of `places` after `start`.
  let first = places.findIndex((place) => place > 0);
  while (text.slice(start).trim() !== "") {
    const fitsTo = (index: number) => fits(text.slice(start, places[index]));

    // The last place up to which the text fits, between one that does and
    // one that does not. Most characters count as one, so it is likely as
    // far on as the limit has characters: from there in growing steps,
    // then by halving. A link can count for far less than its length, so
    // no length bounds it.
    let likely = first;
    while ((places[likely + 1] ?? Infinity) <= start + shortest) likely += 1;
    let fitting = first - 1;
    let beyond = places.length;
    for (let next = likely, step = 1; fitting + 1 < beyond; step *= 2) {
      if (!fitsTo(next)) {
        beyond = next;
        break;
      }
      fitting = next;
      next = Math.min(next + step, places.length - 1);
    }
    while (beyond - fitting > 1) {
      const middle = (fitting + beyond) >> 1;
      if (fitsTo(middle)) fitting = middle;
      else beyond = middle;
    }
    if (fitting === places.length - 1) {
      pieces.push(text.slice(start));
      break;
    }

    // The best place up to there. What a text counts can, in rare cases,
    // grow when its end is taken off, so the piece is counted once more.
    let end = 0;
    let after = fitting;
    while (after >= first) {
      after = bestCut(places, cuts, start, first, after);
      const place = places[after] ?? 0;
      const piece = text.slice(start, place);
      if (piece.trim() !== "" && fits(piece)) {
        end = place;
        break;
      }
      after -= 1;
    }
    if (end === 0) {
      // Nothing fits but white space, which can stand before the text.
      const blank = gaps.get(start);
      if (blank === undefined) return null;
      start = blank;
    } else {
      pieces.push(text.slice(start, end));
      start = gaps.get(end) ?? end;
    }
    while (first < places.length && (places[first] ?? 0) <= start) first += 1;
  }
  return pieces;
}

/**
 * Which of `places` from `first` to `last` is the best to cut at, for a
 * piece that begins at `start`: the last one.
 */
function bestCut(
  places: readonly number[],
  cuts: Uint8Array,
  start: number,
  first: number,
  last: number,
): number {
  const half = start + ((places[last] ?? 0) - start) / 2;
  let sentence: number | undefined;
  let word: number | undefined;
  for (let index = last; index >= first; index -= 1) {
    const place = places[index] ?? 0;
    const cut = cuts[place] ?? 0;
    if (place >= half) {
      if (cut === betweenParagraphs) return index;
      if (cut === betweenSentences) sentence ??= index;
    } else if (sentence !== undefined) {
      return sentence;
    }
    if (cut >= betweenWords) word ??= index;
    if (place < half && word !== undefined) return word;
  }
  return sentence ?? word ?? last;
}
