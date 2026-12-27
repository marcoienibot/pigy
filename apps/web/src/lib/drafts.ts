import {
  inReadingOrder,
  type MutatorArgs,
  type MutatorName,
  ownTextMutations,
  type Row,
  type Tables,
  uuidv7,
} from "@pigy/core";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { useCallback } from "react";
import { lastAccounts } from "@/lib/last-accounts";
import {
  attachAgain,
  imagesOf,
  type PartImage,
  type PartImages,
  selectPartImages,
} from "@/lib/media";
import { namingLines, textsOf } from "@/lib/post-name";
import { selectDraftTargets, targetsOf } from "@/lib/publish";
import { forgetWasScheduled, noteMeantFor } from "@/lib/was-scheduled";
import { useMutate, useSyncedNow, useTogether } from "@/sync/react";

/** One part of a text, as the editor shows it: its row. */
export type Part = Row<"post_part">;

/** A draft as the drafts screen shows it. */
export type Draft = {
  /** The ID of the post. */
  id: string;
  /**
   * The parts of the post's own text, in the order they are read in. There
   * is at least one. More than one is a thread.
   */
  parts: readonly Part[];
  /**
   * Nothing is written in it, and nothing attached: no part has anything
   * in it, of the post's own text or of a text that is written for one
   * account. The accounts that it goes to are not counted: a new draft
   * begins with some.
   */
  empty: boolean;
  /**
   * The first line that has something in it: of the post's own text, or
   * of a text for one account where the post's own has nothing. A draft
   * without words is called by what it has attached. Empty for an empty
   * draft.
   */
  title: string;
  /** What follows the title, on one line. */
  snippet: string;
  /** When it was last edited, in milliseconds since the Unix epoch. */
  updatedAt: number;
};

const snippetLength = 160;

/** What a draft is made of, besides its post. */
type Made = {
  draft: Draft;
  /** The parts that are written for single accounts, in a fixed order. */
  forAccounts: readonly Part[];
  /** What each part has attached: of its own text, then of the others. */
  attached: readonly (readonly PartImage[])[];
};

/**
 * The drafts that were made before, by the row of their post. A row is
 * never changed, a change puts another object in its place. So a draft
 * whose rows are the objects they were is the draft it was, and it is
 * handed out as the same object: typing in one draft makes that draft new
 * and leaves the others alone, for the list to see which rows to render
 * again. It also saves going through the text of every draft with every
 * keystroke. The parts of a draft are their rows, so a part that has not
 * changed is the same object too, for the editor of a thread to see which
 * of its fields to render again.
 *
 * The row of the post does not say all of it: an account that is
 * disconnected takes the text that was written for it with it and leaves
 * the post as it was, and so does an image whose upload has ended. So the
 * parts for accounts and what is attached are compared too.
 */
const made = new WeakMap<Row<"post">, Made>();

const same = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((one, index) => one === b[index]);

function draftOf(
  post: Row<"post">,
  parts: readonly Part[],
  forAccounts: readonly Part[],
  images: PartImages,
): Draft {
  const attached = [...parts, ...forAccounts].map(({ id }) =>
    imagesOf(images, id),
  );
  const before = made.get(post);
  if (
    before &&
    same(before.attached, attached) &&
    same(before.draft.parts, parts) &&
    same(before.forAccounts, forAccounts)
  ) {
    return before.draft;
  }
  // A draft whose every account has a text of its own can leave the
  // post's empty. It is called by the first of those texts that has
  // something in it, and not "Empty draft".
  const lines = namingLines(textsOf([...parts, ...forAccounts], images));
  // Something is attached to a draft that is called something.
  const empty = lines.length === 0;
  const draft = {
    id: post.id,
    parts,
    empty,
    title: lines[0] ?? "",
    snippet: lines.slice(1).join(" ").slice(0, snippetLength),
    updatedAt: post.updatedAt,
  };
  made.set(post, { draft, forAccounts, attached });
  return draft;
}

/** The drafts of a workspace, the one that was edited last first. */
export function selectDrafts(tables: Tables): Draft[] {
  // The text of a draft is its own: the parts that are written for one
  // account in its place are the editor's to show, with that account.
  // The list goes by them only for what it calls a draft.
  const texts = new Map<string, Part[]>();
  const forAccounts = new Map<string, Part[]>();
  for (const part of tables.post_part.values()) {
    const of = part.targetId === null ? texts : forAccounts;
    const text = of.get(part.postId);
    if (text) text.push(part);
    else of.set(part.postId, [part]);
  }

  const images = selectPartImages(tables);
  const drafts: Draft[] = [];
  for (const post of tables.post.values()) {
    const text = texts.get(post.id);
    if (post.status !== "draft" || !text) continue;
    drafts.push(
      draftOf(
        post,
        inReadingOrder(text),
        // By account, and each text in the order it is read in.
        (forAccounts.get(post.id) ?? []).sort(
          (a, b) =>
            (a.targetId ?? "").localeCompare(b.targetId ?? "") ||
            a.position - b.position ||
            (a.id < b.id ? -1 : 1),
        ),
        images,
      ),
    );
  }
  // By ID among drafts of the same moment, so that the order is the same
  // every time.
  return drafts.sort(
    (a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1),
  );
}

type Mutate = <Name extends MutatorName>(
  name: Name,
  args: MutatorArgs<Name>,
) => void;

/**
 * Has the draft `postId` go to `channelIds`, the accounts that a new draft
 * begins with, `lastAccounts`: for a draft of the person's own that was
 * made just now. Not for one that is a copy of something: that goes where
 * the other went, or, as a text that was refused, nowhere.
 */
export function beginWith(
  mutate: Mutate,
  postId: string,
  channelIds: readonly string[],
): void {
  for (const channelId of channelIds) {
    mutate("target.add", { id: uuidv7(new Date()), postId, channelId });
  }
}

/**
 * The draft that "New draft" takes up again in place of making another:
 * one that is as the new one would be. It is one part without a letter,
 * not even a space, and without an attachment, goes to exactly the
 * accounts `channelIds` and has no text of its own for any of them. Every other draft is somebody's, also an empty one: another device
 * may be writing in it, and this one has not heard of it.
 */
export function selectFreshDraft(
  tables: Tables,
  channelIds: readonly string[],
): Draft | undefined {
  const targets = selectDraftTargets(tables);
  const customized = new Set<string>();
  for (const { postId, targetId } of tables.post_part.values()) {
    if (targetId !== null) customized.add(postId);
  }
  return selectDrafts(tables).find(({ id, parts, empty }) => {
    const its = targetsOf(targets, id);
    return (
      empty &&
      parts.length === 1 &&
      parts[0]?.text === "" &&
      !customized.has(id) &&
      its.size === channelIds.length &&
      channelIds.every((channelId) => its.has(channelId))
    );
  });
}

/** What the list says of the length of a thread, or null for one part. */
export function threadLabel({ parts }: Pick<Draft, "parts">): string | null {
  return parts.length > 1 ? `${parts.length} parts` : null;
}

/**
 * The ID of a draft that the editor is to take the focus for when it
 * opens it: one that the person has just asked for, to write in.
 */
let focusOnOpen: string | undefined;

/**
 * Has the editor take the focus for the draft `id` when it opens it: for
 * a draft that the person has asked for from something that leaves the
 * page with the press, a notice for example. The keyboard would otherwise
 * be left on the page, where the keys are shortcuts of the screen.
 */
export function focusWhenOpened(id: string): void {
  focusOnOpen = id;
}

/** Whether the editor should focus `id`. It is asked once per draft. */
export function takeFocusOnOpen(id: string): boolean {
  if (focusOnOpen !== id) return false;
  focusOnOpen = undefined;
  return true;
}

/**
 * Returns the function behind "New draft": it opens a draft to write in,
 * with `text` if that is given, or with a thread of the parts `text` for
 * several.
 *
 * Without `text` it is a draft to begin: it goes to the accounts that the
 * person last sent a post to on this device. One that is there already and
 * is as this one would be is opened in its place, `selectFreshDraft`. With
 * `day`, "2026-01-31", it is meant for that day of the calendar.
 */
export function useNewDraft() {
  const mutate = useMutate();
  const together = useTogether();
  const read = useSyncedNow();
  const navigate = useNavigate();
  const { workspace } = useRouteContext({ from: "/_app" });

  return useCallback(
    (text: string | readonly string[] = "", day?: string) => {
      const [first = "", ...more] = typeof text === "string" ? [text] : text;
      const begins = first === "" && more.length === 0;
      const tables = read();
      const channelIds = begins
        ? lastAccounts(workspace.id, tables.channel, Date.now())
        : [];
      const fresh = begins ? selectFreshDraft(tables, channelIds) : undefined;
      const id = fresh?.id ?? uuidv7(new Date());
      const make = () => {
        let last = uuidv7(new Date());
        mutate("post.create", { id, partId: last, text: first });
        for (const part of more) {
          const partId = uuidv7(new Date());
          mutate("part.add", {
            id: partId,
            postId: id,
            channelId: null,
            afterId: last,
            text: part,
          });
          last = partId;
        }
        beginWith(mutate, id, channelIds);
      };
      if (!fresh) together(make);
      // Also of one that is used again, which may be meant for another day.
      if (day) noteMeantFor(workspace.id, id, day);
      else forgetWasScheduled(workspace.id, id);
      focusOnOpen = id;
      void navigate({ to: "/", search: { draft: id } });
    },
    [mutate, together, read, navigate, workspace.id],
  );
}

/**
 * Why a text that was written for the account `channelId` cannot come
 * back into the draft `postId`, for people, or null: what may have
 * happened while a notice offered to undo that it was dropped.
 */
export function ownTextRefused(
  tables: Tables,
  postId: string,
  channelId: string,
): string | null {
  const post = tables.post.get(postId);
  if (!post) return "The draft was deleted.";
  if (post.status !== "draft") return "The post is no longer a draft.";
  const target = [...tables.post_target.values()].find(
    (one) => one.postId === postId && one.channelId === channelId,
  );
  if (!target) return "The post no longer goes to this account.";
  // The two texts must not be mixed: the newer one stays.
  return [...tables.post_part.values()].some(
    ({ targetId }) => targetId === target.id,
  )
    ? "The account has a text of its own again."
    : null;
}

/**
 * Gives the account `channelId` of the draft `postId` the text `parts`
 * as its own, all of it, however long it is, with the images that each
 * part had, by its ID in `images`: for a text that is brought back, with
 * a draft that was deleted, an account that was left out or one that was
 * given the post's text again.
 * `ownTextMutations` of `@pigy/core` has how, and why it is more than
 * one mutation for a long text. Returns the IDs of the parts of the text.
 */
export function restoreOwnText(
  mutate: Mutate,
  postId: string,
  channelId: string,
  parts: readonly { id: string; text: string }[],
  images: PartImages = new Map(),
): string[] {
  const mutations = ownTextMutations(
    postId,
    channelId,
    parts.map(({ text }) => text),
    () => uuidv7(new Date()),
  );
  for (const mutation of mutations) {
    // Each under its own name: the compiler checks the arguments of a
    // mutation against its name, which it cannot for one of two.
    if (mutation.name === "target.customize") {
      mutate(mutation.name, mutation.args);
    } else {
      mutate(mutation.name, mutation.args);
    }
  }
  // The IDs of the parts that were made, in the order of `parts`, which
  // get their images back.
  const made = mutations.flatMap((mutation) =>
    mutation.name === "target.customize"
      ? mutation.args.parts.map(({ id }) => id)
      : [mutation.args.id],
  );
  parts.forEach((part, index) => {
    const partId = made[index];
    if (partId) attachAgain(mutate, partId, images.get(part.id) ?? []);
  });
  return made;
}
