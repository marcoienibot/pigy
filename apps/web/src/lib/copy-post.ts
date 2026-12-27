import {
  inReadingOrder,
  type MutatorArgs,
  type MutatorName,
  type Row,
  type Tables,
  uuidv7,
} from "@pigy/core";
import { channelOrder, inChannelOrder } from "@/lib/channels";
import { restoreOwnText } from "@/lib/drafts";
import {
  attachAgain,
  imagesOf,
  isKept,
  isVideo,
  type PartImage,
  type PartImages,
  selectPartImages,
} from "@/lib/media";
import { isolated } from "@/lib/post-name";
import { versionsOf } from "@/lib/versions";

/**
 * A new draft out of what another post had: for the Undo of a deleted draft
 * and for "Use as new draft" on the Sent screen. Mutations and nothing
 * else, so it works without a connection. The images are not copied: the
 * new parts have the same files, which the workspace keeps for as long as
 * a part has them.
 */

type Text = readonly { readonly id: string; readonly text: string }[];

/** What a new draft is made of. */
export type Content = {
  /** The parts of its own text, in their order. */
  parts: Text;
  /** Where it goes, each with the text that is written for it, if any. */
  accounts: readonly { channelId: string; own: Text | null }[];
  /** The images of the parts of all these texts, by the IDs of the parts. */
  images: PartImages;
};

type Mutate = <Name extends MutatorName>(
  name: Name,
  args: MutatorArgs<Name>,
) => void;

/**
 * Makes a draft of `content` and returns its ID. An account that is not
 * among the channels `connected` is left out, with its text: the server
 * would refuse the choice, and take it back with a notice.
 */
export function makeDraft(
  mutate: Mutate,
  { parts, accounts, images }: Content,
  connected: Tables["channel"],
): string {
  const postId = uuidv7(new Date());
  const [first, ...more] = parts;
  let last = uuidv7(new Date());
  mutate("post.create", { id: postId, partId: last, text: first?.text ?? "" });
  if (first) attachAgain(mutate, last, imagesOf(images, first.id));
  for (const { id, text } of more) {
    const partId = uuidv7(new Date());
    mutate("part.add", {
      id: partId,
      postId,
      channelId: null,
      afterId: last,
      text,
    });
    attachAgain(mutate, partId, imagesOf(images, id));
    last = partId;
  }
  for (const { channelId, own } of accounts) {
    if (!connected.has(channelId)) continue;
    mutate("target.add", { id: uuidv7(new Date()), postId, channelId });
    // All of it, also where it has grown longer than one step carries.
    if (own) restoreOwnText(mutate, postId, channelId, own, images);
  }
  return postId;
}

/**
 * What of the post `postId`, which has gone out, a new draft gets, and in
 * words what it cannot get, or null: images whose original pigy no longer
 * has, and accounts that are no longer connected. Not when it went out, nor
 * what came of it.
 */
export function contentToReuse(
  tables: Tables,
  postId: string,
): { content: Content; missing: string | null } {
  const all: Row<"post_part">[] = [];
  for (const part of tables.post_part.values()) {
    if (part.postId === postId) all.push(part);
  }
  const targets: Row<"post_target">[] = [];
  for (const target of tables.post_target.values()) {
    if (target.postId === postId) targets.push(target);
  }
  const attached = selectPartImages(tables);
  const to = inChannelOrder(targets, channelOrder(tables));
  const textFor = (targetId: string | null) => {
    const own = all.filter((part) => part.targetId === targetId);
    return own.length > 0 ? inReadingOrder(own) : null;
  };
  const accounts = to.map(({ id, channelId }) => ({
    channelId,
    own: textFor(id),
  }));
  const connected = accounts.filter(({ channelId }) =>
    tables.channel.has(channelId),
  );
  const gone = accounts.filter((account) => !connected.includes(account));

  // The post's own text is the draft's, also where no account got it, as in
  // the draft that the post was. But what went out must not be lost with
  // the accounts that it was written for: when none of them is left, the
  // draft begins with what the Sent screen shows.
  const [shown] = versionsOf(all, to, attached);
  const keepsOwn =
    connected.length > 0 || accounts.some(({ own }) => own === null);
  const parts = keepsOwn ? (textFor(null) ?? []) : shown.parts;

  const images = new Map<string, PartImage[]>();
  const lost = new Map<string, PartImage>();
  for (const { id } of [
    parts,
    ...connected.map(({ own }) => own ?? []),
  ].flat()) {
    const kept: PartImage[] = [];
    for (const image of imagesOf(attached, id)) {
      if (isKept(image)) kept.push(image);
      else {
        // Once, also where several texts have it, by a description of it.
        const file = image.media?.id ?? image.id;
        if (!lost.get(file)?.alt.trim()) lost.set(file, image);
      }
    }
    images.set(id, kept);
  }

  const missing = [lostWords([...lost.values()]), leftOutWords(gone, keepsOwn)]
    .filter((words) => words !== null)
    .join(" ");
  return {
    content: { parts, accounts: connected, images },
    missing: missing || null,
  };
}

/** Says which files are gone, by their descriptions. */
function lostWords(lost: readonly PartImage[]): string | null {
  if (lost.length === 0) return null;
  const videos = lost.filter(isVideo).length;
  const one = videos === 1 ? "video" : "image";
  const many =
    videos === 0 ? "images" : videos === lost.length ? "videos" : "files";
  const named = lost.flatMap(({ alt }) => {
    const words = alt.trim().replace(/\s+/g, " ");
    if (words === "") return [];
    // Enough to know it by.
    const said = words.length > 60 ? `${words.slice(0, 60).trimEnd()}…` : words;
    return [`“${isolated(said)}”`];
  });
  const names = named.slice(0, 3).join(", ");
  const what =
    lost.length === 1
      ? named.length === 1
        ? `The ${one} ${names} is`
        : `The ${one} is`
      : `${lost.length} ${many}${names && ` (${names}${named.length > 3 ? "…" : ""})`} are`;
  return `${what} gone: pigy keeps a file for 30 days after its post went out.`;
}

/**
 * Says that accounts were left out, and what of their texts: all, where the
 * draft `keepsOwn` text of the post. Their names went with their channels.
 */
function leftOutWords(
  gone: Content["accounts"],
  keepsOwn: boolean,
): string | null {
  if (gone.length === 0) return null;
  const texts = gone.filter(({ own }) => own !== null).length;
  const what =
    gone.length === 1
      ? "An account that is no longer connected was left out"
      : `${gone.length} accounts that are no longer connected were left out`;
  // The one that the post is listed by, whether it arrived or not.
  if (!keepsOwn) return `${what}. The draft has the text that Sent shows.`;
  if (texts === 0) return `${what}.`;
  return gone.length === 1
    ? `${what}, with the text that was written for it.`
    : `${what}, with what was written for ${texts === gone.length ? "them" : `${texts} of them`}.`;
}
