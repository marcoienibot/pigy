import { z } from "zod";
import { idSchema } from "../id.ts";
import { inReadingOrder, partsFor } from "./tables.ts";
import type { Transaction } from "./transaction.ts";

/**
 * What of a post goes out, as somebody had it on screen when they asked for
 * that: a digest of what each account gets, by the ID of its channel. A
 * device can be behind, and without a connection for hours. The mutators
 * that send a post, now or later, are told what the person saw and refuse
 * to send anything else: `asSeen` in mutators.ts.
 */
export const seenSchema = z.record(idSchema, z.string().max(16));

export type Seen = z.infer<typeof seenSchema>;

/**
 * What each account gets of the post `postId`: its parts in their order,
 * with their texts and what is attached to them, which file and with which
 * description. No IDs of rows, which are not what anybody sees, and nothing
 * that changes by itself, such as a time or how far an upload is.
 *
 * A device computes this, and the server again when the mutation arrives,
 * hours later and perhaps after a deploy. So the digest of a content never
 * changes: another way to make one needs another argument in the mutators,
 * or the server refuses posts that nobody has changed.
 */
export function seenOf(tx: Pick<Transaction, "find">, postId: string): Seen {
  const parts = tx.find("post_part", "postId", postId);
  // Once for each part: most accounts get the same ones.
  const digests = new Map(
    parts.map(({ id, text }) => {
      const attached = inReadingOrder(tx.find("part_media", "partId", id));
      const files = attached.flatMap(({ mediaId, alt }) => [mediaId, alt]);
      return [id, digestOf([text, ...files])];
    }),
  );
  return Object.fromEntries(
    tx
      .find("post_target", "postId", postId)
      .map((target) => [
        target.channelId,
        digestOf(
          partsFor(parts, target.id).map(({ id }) => digests.get(id) ?? ""),
        ),
      ]),
  );
}

/**
 * Whether the post `postId` still is what somebody saw, `seen`.
 *
 * An account that was disconnected since is no change: nothing can go there
 * any more, and the others get what was seen. That is how a disconnect
 * leaves the scheduled posts too.
 */
export function isAsSeen(
  tx: Pick<Transaction, "find" | "get">,
  postId: string,
  seen: Seen,
): boolean {
  const now = seenOf(tx, postId);
  return Object.keys({ ...seen, ...now }).every(
    (channelId) =>
      seen[channelId] === now[channelId] || !tx.get("channel", channelId),
  );
}

/**
 * A short digest of `values`, FNV-1a with 32 bits: against accidents, and
 * no defence against anybody. A mutator is synchronous, and `crypto.subtle`
 * is not.
 */
function digestOf(values: readonly string[]): string {
  let hash = 0x811c9dc5;
  const take = (number: number) => {
    hash = Math.imul(hash ^ number, 0x01000193);
  };
  for (const value of values) {
    // The database of the server makes several replacement characters of
    // half a character, which a text that was cut can end with, and nobody
    // has changed that text. So however many there are count as one.
    for (const character of value.replace(/[\p{Cs}\ufffd]+/gu, "\ufffd")) {
      take(character.codePointAt(0) ?? 0);
    }
    // The end of a value, which is the number of no character.
    take(0x110000);
  }
  return (hash >>> 0).toString(36);
}
