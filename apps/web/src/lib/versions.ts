import { ownParts, partsFor, type Row } from "@pigy/core";
import type { PartImages } from "@/lib/media";
import { type NamedPart, withAttached } from "@/lib/post-name";

/**
 * What of a post goes out, or went. An account can have a text of its own,
 * and then it does not get the post's: a post whose every account has one
 * keeps a text that nobody gets. The Queue, the calendar, Sent and the
 * inbox show a post by what an account gets.
 */

/** One text of a post, with its images, and the accounts that get it. */
export type Version<To> = {
  /** In the order they are read in. There is at least one in every post. */
  parts: readonly NamedPart[];
  /** Empty only for a post that goes to no account. */
  to: readonly To[];
};

/** What makes two versions the same: the words, the files and what they show. */
const contentOf = (parts: readonly NamedPart[]) =>
  JSON.stringify(
    parts.map(({ text, attached }) => [
      text,
      ...attached.map(({ id, alt, media }) => [media?.id ?? id, alt]),
    ]),
  );

/**
 * The versions of a post with the parts `all`, for `targets`, the ones that
 * it goes to in the order that they are shown in. The post's own comes
 * first if an account gets it. Accounts that get the same share a version,
 * also where the same was written for each of them.
 *
 * The first is the one that a list shows the post by. A post that goes
 * nowhere has its own text for that.
 */
export function versionsOf<To extends { id: string }>(
  all: readonly Row<"post_part">[],
  targets: readonly To[],
  images: PartImages,
): [Version<To>, ...Version<To>[]] {
  const written = new Set(all.map(({ targetId }) => targetId));
  const own = (to: readonly To[]) => ({
    parts: withAttached(ownParts(all), images),
    to,
  });
  const follow = targets.filter(({ id }) => !written.has(id));
  // Most posts: one text for all, and nothing to compare.
  if (follow.length === targets.length) return [own(targets)];

  const versions = new Map<string, { parts: readonly NamedPart[]; to: To[] }>();
  const add = (parts: readonly NamedPart[], to: To[]) => {
    const content = contentOf(parts);
    const same = versions.get(content);
    if (same) same.to.push(...to);
    else versions.set(content, { parts, to });
  };
  // The accounts that get the post's own first, whatever their place.
  if (follow.length > 0) add(own(follow).parts, follow);
  for (const target of targets) {
    if (!written.has(target.id)) continue;
    add(withAttached(partsFor(all, target.id), images), [target]);
  }
  const [first, ...others] = versions.values();
  return first ? [first, ...others] : [own(targets)];
}

/** What a list says of a post whose accounts get different versions. */
export const versionsLabel = (versions: number) =>
  versions > 1 ? `${versions} versions` : null;
