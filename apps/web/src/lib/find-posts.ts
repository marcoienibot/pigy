import type { Row, Tables } from "@pigy/core";
import { type Schedule, whenInNotice } from "./queue.ts";
import { postStatusWords, publishedAt } from "./sent.ts";
import { dayOf } from "./time.ts";

type Entry = {
  post: Row<"post">;
  targets: Row<"post_target">[];
};
type PostText = Entry & {
  text: string;
  folded?: string;
};

// Differences of case or keyboard that taking off accents leaves.
const spellings: Record<string, string> = {
  ς: "σ",
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ı: "i",
  "’": "'",
  ł: "l",
  ø: "o",
  đ: "d",
};

function fold(text: string): string {
  const lower = text.toLowerCase();
  if (!/\P{ASCII}/u.test(lower)) return lower;
  // Keep vowel signs and voicing marks, as in दिल and ガラス, the
  // breve of й and the stroke of ≠. Put Korean syllables back together
  // after the accents and the emoji presentation selector have gone.
  return lower
    .normalize("NFD")
    .replace(
      /[\u0300-\u0305\u0307-\u0337\u0339-\u036f\ufe0f]|(?<!и)\u0306/gu,
      "",
    )
    .normalize("NFC")
    .replace(/[ςßæœı’łøđ]/gu, (letter) => spellings[letter] ?? letter);
}

/**
 * The words of the workspace on screen, newest edit first. The palette
 * asks for them with the first word and keeps them while it is open.
 * A part of one account and its images belong to the same post as the
 * parts of the post's own text.
 */
export function selectPostTexts(tables: Tables): PostText[] {
  const parts = new Map<string, Row<"post_part">[]>();
  for (const part of tables.post_part.values()) {
    const of = parts.get(part.postId);
    if (of) of.push(part);
    else parts.set(part.postId, [part]);
  }
  const descriptions = new Map<string, string[]>();
  for (const { partId, alt } of tables.part_media.values()) {
    if (!alt) continue;
    const of = descriptions.get(partId);
    if (of) of.push(alt);
    else descriptions.set(partId, [alt]);
  }
  const targets = new Map<string, Row<"post_target">[]>();
  for (const target of tables.post_target.values()) {
    const of = targets.get(target.postId);
    if (of) of.push(target);
    else targets.set(target.postId, [target]);
  }
  const posts: PostText[] = [];
  for (const post of tables.post.values()) {
    if (post.trashedAt !== null) continue;
    const of = parts.get(post.id);
    if (!of) continue;
    // The post's own parts first, then each account's in reading order.
    of.sort(
      (a, b) =>
        (a.targetId ?? "").localeCompare(b.targetId ?? "") ||
        a.position - b.position ||
        (a.id < b.id ? -1 : 1),
    );
    const text = of
      .map(({ id, text }) => {
        const alt = descriptions.get(id);
        return alt ? [text, ...alt].join("\n") : text;
      })
      .join("\n");
    if (text) posts.push({ post, text, targets: targets.get(post.id) ?? [] });
  }
  return posts.sort(
    (a, b) =>
      b.post.updatedAt - a.post.updatedAt || (a.post.id < b.post.id ? 1 : -1),
  );
}

type Piece = { start: number; text: string; match: boolean };
type FoundPost = Entry & { snippet: Piece[] };

const limit = 8;

/** Every word has to occur, in any order, anywhere in the post. */
export function findPosts(texts: readonly PostText[], typed: string) {
  const words = [...new Set(fold(typed).split(/\s+/).filter(Boolean))];
  const posts: FoundPost[] = [];
  if (words.length) {
    for (const entry of texts) {
      // Take the accents off once per text, and only as far down the
      // list as the search gets. A common letter takes just a few posts.
      entry.folded ??= fold(entry.text);
      const { post, targets, folded } = entry;
      if (!words.every((word) => folded.includes(word))) continue;
      if (posts.length === limit) return { posts, more: true };
      posts.push({
        post,
        targets,
        snippet: snippet(entry.text, folded, words),
      });
    }
  }
  return { posts, more: false };
}

const graphemes = new Intl.Segmenter();

/**
 * Where a folded character came from. Even when the lengths agree, an
 * expansion (ß to ss) can cancel a contraction (❤️ to ❤). Halve the
 * stretch to look through on whole letters, so that even a long post
 * without spaces need not be folded letter by letter.
 */
function original(text: string, letters: Intl.Segments, index: number) {
  let from = 0;
  let to = text.length;
  while (from < to) {
    const middle = Math.min(from + index, Math.floor((from + to) / 2));
    const letter = letters.containing(middle);
    if (!letter) break;
    const before = fold(text.slice(from, letter.index)).length;
    if (index < before) {
      to = letter.index;
      continue;
    }
    const after = before + fold(letter.segment).length;
    if (index < after) return letter.index;
    index -= after;
    from = letter.index + letter.segment.length;
  }
  return from;
}

/**
 * The first occurrence of each word, with a little of what comes before
 * and after it. Two distant words each get their own stretch of text.
 */
function snippet(text: string, folded: string, words: string[]): Piece[] {
  // Both the highlight and its surroundings end on whole letters.
  const letters = /\P{ASCII}/u.test(text) ? graphemes.segment(text) : undefined;
  const startOf = (index: number) => letters?.containing(index)?.index ?? index;
  const endOf = (index: number) => {
    const letter = letters?.containing(index - 1);
    return letter ? letter.index + letter.segment.length : index;
  };
  const at = (index: number) =>
    letters && text !== folded ? original(text, letters, index) : index;
  const hits = words
    .map((word) => {
      const start = folded.indexOf(word);
      const end = start + word.length;
      return { start: startOf(at(start)), end: endOf(at(end - 1) + 1) };
    })
    .sort((a, b) => a.start - b.start);
  const pieces: Piece[] = [];
  const context = Math.max(12, Math.floor(24 / hits.length));
  let from = 0;
  const between = (to: number) => {
    if (to <= from) return;
    const left = from === 0 ? from : endOf(from + context);
    const right = to === text.length ? to : startOf(to - context);
    const shown =
      right - left <= 5
        ? text.slice(from, to)
        : text.slice(from, left).replace(/\s+\S*$/u, "") +
          "…" +
          text.slice(right, to).replace(/^\S*\s+/u, "");
    pieces.push({
      start: from,
      text: shown.replace(/\s+/gu, " "),
      match: false,
    });
  };
  for (const { start, end } of hits) {
    if (end <= from) continue;
    between(start);
    const at = Math.max(from, start);
    pieces.push({ start: at, text: text.slice(at, end), match: true });
    from = end;
  }
  between(text.length);
  return pieces;
}

/** The time on Queue's clocks, or the day that Sent shows on this device. */
export function postLabel(
  { post, targets }: Entry,
  schedule: Schedule,
  now: number,
  device?: string,
  locale?: string,
): string {
  if (post.status === "draft") return "Draft";
  if (post.status === "scheduled") {
    if (post.dueAt === null) {
      return schedule.paused ? "Queued · Paused" : "Queued · No posting time";
    }
    const kind =
      post.heldAt !== null
        ? "Missed"
        : post.mode === "queue"
          ? "Queued"
          : "Scheduled";
    return `${kind} · ${whenInNotice(post.dueAt, now, schedule, device, locale)}`;
  }
  const { label } = postStatusWords({ status: post.status, targets });
  return `${label} · ${dayOf(publishedAt(post, targets), now)}`;
}
