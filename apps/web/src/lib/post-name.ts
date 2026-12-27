import { formatDuration, ownParts, partsFor, type Row } from "@pigy/core";
import {
  imagesOf,
  isVideo,
  type PartImage,
  type PartImages,
} from "@/lib/media";

/**
 * What a post is called: in a list, in the name of a button, in the
 * inbox. By its words, and one without words by its images and videos.
 */

/** What a post with nothing in it is called. */
export const emptyPost = "Empty post";

/** A part of a post, with its images or its video. */
export type NamedPart = {
  readonly id: string;
  readonly text: string;
  readonly attached: readonly PartImage[];
};

/** The lines of `parts` that have something in them. */
export const linesOf = (parts: readonly { text: string }[]) =>
  parts
    .flatMap((part) => part.text.split("\n"))
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** A letter of a script that is written from right to left. */
const rightToLeft =
  /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/**
 * `words`, which somebody wrote, for a string of the app that has other
 * words around them: what `<bdi>` is where there can be an element. Without
 * it the end of a sentence in Hebrew stands before its beginning. Words that
 * need nothing are left as they are, to be compared and copied.
 */
export const isolated = (words: string) =>
  rightToLeft.test(words) ? `\u2068${words}\u2069` : words;

/**
 * What `attached` is called where there are no words: what it is, how long
 * a video plays, and the first description, as in "Image · The red line"
 * and "Video · 0:04 · The ferry". Empty for nothing.
 */
export function attachedName(attached: readonly PartImage[]): string {
  if (attached.length === 0) return "";
  const videos = attached.filter(isVideo);
  const images = attached.length - videos.length;
  const count = (of: number, one: string) => `${of} ${one}${of > 1 ? "s" : ""}`;
  const names: string[] = [];
  if (images > 0 && videos.length > 0) {
    names.push(
      `${count(images, "image")} and ${count(videos.length, "video")}`,
    );
  } else if (images > 0) {
    names.push(images === 1 ? "Image" : count(images, "image"));
  } else {
    names.push(videos.length === 1 ? "Video" : count(videos.length, "video"));
    const duration = videos[0]?.media?.duration;
    if (videos.length === 1 && duration) names.push(formatDuration(duration));
  }
  const [described] = linesOf(attached.map(({ alt }) => ({ text: alt })));
  if (described) names.push(isolated(described));
  return names.join(" · ");
}

/** The name of what the first of `texts` that has any has attached. */
function attachedTo(texts: readonly (readonly NamedPart[])[]): string {
  for (const parts of texts) {
    const name = attachedName(parts.flatMap(({ attached }) => attached));
    if (name) return name;
  }
  return "";
}

/**
 * What a post is called where there is room for more than a line: by the
 * first part of `texts` that has words, whole, or by what is attached,
 * which `inWords` tells apart. Empty for a post with nothing in it,
 * `emptyPost`.
 */
export function nameOf(texts: readonly (readonly NamedPart[])[]): {
  title: string;
  inWords: boolean;
} {
  const written = texts.flat().find(({ text }) => text.trim() !== "");
  return written
    ? { title: written.text, inWords: true }
    : { title: attachedTo(texts), inWords: false };
}

/**
 * The lines that a post is shown by in a list: the first is what it is
 * called, and the others follow it. They are those of the first of `texts`
 * that has words, or the name of what the first that has any has attached.
 * None for a post with nothing in it, `emptyPost`.
 */
export function namingLines(
  texts: readonly (readonly NamedPart[])[],
): string[] {
  for (const parts of texts) {
    const lines = linesOf(parts);
    if (lines.length > 0) return lines;
  }
  const name = attachedTo(texts);
  return name ? [name] : [];
}

/** `parts`, which are one text in its order, with what each has attached. */
export const withAttached = (
  parts: readonly { id: string; text: string }[],
  images: PartImages,
): NamedPart[] =>
  parts.map(({ id, text }) => ({ id, text, attached: imagesOf(images, id) }));

/**
 * The texts of a post among its `parts`: its own first, and then those that
 * are written for single accounts, each in the order it is read in.
 */
export function textsOf(
  parts: readonly Row<"post_part">[],
  images: PartImages,
): NamedPart[][] {
  const forAccounts = [...new Set(parts.map(({ targetId }) => targetId))]
    .filter((targetId) => targetId !== null)
    .sort();
  return [
    ownParts(parts),
    ...forAccounts.map((targetId) => partsFor(parts, targetId)),
  ].map((text) => withAttached(text, images));
}
