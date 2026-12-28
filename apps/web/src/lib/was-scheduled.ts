import { seenIn, type Tables } from "@pigy/core";
import {
  inQueueOrder,
  isDay,
  type Mutate,
  type Schedule,
  selectQueue,
  whenInNotice,
} from "@/lib/queue";

/**
 * What the device knows of when a draft is to go out: what it was before
 * "Edit" on the Queue screen took it out of the queue, or the day of the
 * calendar that it was begun for, `noteMeantFor`. The first is cleared from
 * the row by `post.unschedule`, and the editor of the draft says it and
 * offers to put the post back.
 *
 * It is a memory of this device alone, in `localStorage`, so that it is
 * there when somebody fixes a typo, closes the app and comes back: the
 * case in which a post would otherwise never go out. It holds IDs and
 * times and nothing of the text, one entry for each post, so that two
 * tabs never write over each other's.
 *
 * The next "Edit" of the post writes it anew. "Back to drafts" drops it,
 * and so does deleting the draft, once an Undo is no longer offered.
 * Otherwise it is just there: it is read for a draft alone. "Edit" also
 * drops those of posts that have gone out, and all of them go with
 * what else the device holds of a person, `keepWasScheduled`.
 */
export type WasScheduled = {
  /** In the queue, or at a time that somebody chose. */
  mode: "queue" | "custom";
  /** Null where the queue had no time for it. */
  dueAt: number | null;
  /** The posts before it in the queue, the nearest first. */
  before: string[];
  /** The posts after it in the queue, the nearest first. */
  after: string[];
};

const prefix = "pigy-was-scheduled/";
const keyOf = (workspaceId: string, id: string) =>
  `${prefix}${workspaceId}/${id}`;

/** How many posts on each side of a post are noted. */
const neighbours = 10;

/** Where it is kept: `localStorage`, or what a test puts in its place. */
export type Store = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

const isTime = (value: unknown) =>
  typeof value === "number" && !Number.isNaN(new Date(value).getTime());
const areIds = (value: unknown) =>
  Array.isArray(value) && value.every((id) => typeof id === "string");

/** What is noted of the draft `id`, as it was written, or null. */
function notedOf(workspaceId: string, id: string, store: Store) {
  try {
    return JSON.parse(store.getItem(keyOf(workspaceId, id)) ?? "null");
  } catch {
    return null;
  }
}

/** What the draft `id` was, or null for one that nothing is known of. */
export function wasScheduled(
  workspaceId: string,
  id: string,
  store: Store = localStorage,
): WasScheduled | null {
  const was = notedOf(workspaceId, id, store);
  return (was?.mode === "queue" || was?.mode === "custom") &&
    (was.dueAt === null || isTime(was.dueAt)) &&
    areIds(was.before) &&
    areIds(was.after)
    ? was
    : null;
}

/**
 * The day of the calendar that the draft `id` was begun for, "2026-01-31"
 * on the clocks of the workspace, or null for every other.
 */
export function dayMeantFor(
  workspaceId: string,
  id: string,
  store: Store = localStorage,
): string | null {
  const day = notedOf(workspaceId, id, store)?.day;
  return isDay(day) ? day : null;
}

function keep(
  workspaceId: string,
  id: string,
  what: WasScheduled | { day: string },
  store: Store,
): void {
  try {
    store.setItem(keyOf(workspaceId, id), JSON.stringify(what));
  } catch {
    // A device that cannot keep it has an editor that says nothing.
  }
  for (const heard of watching) heard();
}

const watching = new Set<() => void>();

/** Calls `heard` when a tab notes or forgets something of a draft. */
export function watchWasScheduled(heard: () => void): () => void {
  // The browser tells the other tabs, and not the one that wrote.
  const elsewhere = ({ key }: StorageEvent) => {
    if (key?.startsWith(prefix)) heard();
  };
  watching.add(heard);
  window.addEventListener("storage", elsewhere);
  return () => {
    watching.delete(heard);
    window.removeEventListener("storage", elsewhere);
  };
}

/**
 * Notes that the draft `id` was begun for the day `day` of the calendar.
 * Nothing is scheduled by it: the editor says it, and "Schedule…" there
 * begins with it. What the draft was before is forgotten.
 */
export function noteMeantFor(
  workspaceId: string,
  id: string,
  day: string,
  store: Store = localStorage,
): void {
  keep(workspaceId, id, { day }, store);
}

export function forgetWasScheduled(
  workspaceId: string,
  id: string,
  store: Store = localStorage,
): void {
  store.removeItem(keyOf(workspaceId, id));
  for (const heard of watching) heard();
}

/** Hands what is noted of the draft `from` to `to`, which an Undo made of it. */
export function moveWasScheduled(
  workspaceId: string,
  from: string,
  to: string,
  store: Store = localStorage,
): void {
  const noted = notedOf(workspaceId, from, store);
  if (noted) keep(workspaceId, to, noted, store);
  forgetWasScheduled(workspaceId, from, store);
}

export const keysOf = (store: Store) =>
  Array.from({ length: store.length }, (_, index) => store.key(index) ?? "");

/**
 * Notes what the scheduled post `id` is, right before it is taken back to
 * the drafts to be edited, and drops the notes of posts that have gone
 * out. One of a post that this tab does not have stays: the tab can be
 * behind the one that noted it.
 */
export function noteWasScheduled(
  workspaceId: string,
  id: string,
  tables: Tables,
  store: Store = localStorage,
): void {
  const row = tables.post.get(id);
  if (!row) return;
  const order = inQueueOrder(selectQueue(tables)).map((item) => item.id);
  const start = keyOf(workspaceId, "");
  for (const key of keysOf(store)) {
    if (!key.startsWith(start)) continue;
    const other = key.slice(start.length);
    const status = tables.post.get(other)?.status;
    if (status === "scheduled") continue;
    if (status !== "draft") {
      // Not one that is being sent: the server may not have heard of that,
      // and the post is a draft again if it refuses.
      if (status === "sent" || status === "error") store.removeItem(key);
      continue;
    }
    // One that is out to be edited as well counts where it was, or two
    // posts that were next to each other would come back in the order in
    // which they are put back.
    const was = wasScheduled(workspaceId, other, store);
    if (was?.mode !== "queue") continue;
    const after = placeAgain(was, order);
    order.splice(after === undefined ? 0 : order.indexOf(after) + 1, 0, other);
  }
  const queued = row.mode === "queue";
  const place = order.indexOf(id);
  const was: WasScheduled = {
    mode: queued ? "queue" : "custom",
    dueAt: row.dueAt,
    before: queued ? order.slice(0, place).reverse().slice(0, neighbours) : [],
    after: queued ? order.slice(place + 1).slice(0, neighbours) : [],
  };
  keep(workspaceId, id, was, store);
}

/**
 * Where a post that goes into the queue `queue` again, the IDs of its
 * posts in their order, has to go to be where it was: the post to go
 * after, or nothing for the front. It is the place with the fewest of its
 * neighbours on the wrong side. Of several, the one next to those that
 * came after it, or next to those before it where none of the others is
 * left.
 */
function placeAgain(
  { before, after }: WasScheduled,
  queue: readonly string[],
): string | undefined {
  const ahead = after.some((id) => queue.includes(id));
  let best = 0;
  // Against the front, and one pass for all places: a queue has hundreds.
  let wrong = 0;
  let least = 0;
  queue.forEach((id, index) => {
    if (after.includes(id)) wrong += 1;
    if (before.includes(id)) wrong -= 1;
    if (wrong < least || (ahead && wrong === least)) {
      best = index + 1;
      least = wrong;
    }
  });
  return queue[best - 1];
}

/**
 * Puts the draft `id`, which was in the queue, back to its place there.
 * In one change: between two, the server can take up what is due.
 */
export function putBackInQueue(
  mutate: Mutate,
  id: string,
  was: WasScheduled,
  tables: Tables,
): void {
  const queue = inQueueOrder(selectQueue(tables)).map((item) => item.id);
  const afterId = placeAgain(was, queue);
  mutate("post.enqueue", {
    id,
    first: true,
    afterId,
    seen: seenIn(tables, id),
  });
}

/**
 * Keeps what was noted in the workspaces `workspaceIds` and forgets the
 * rest: with those of whoever signs in, what somebody else left on the
 * device, and with none everything, when the local copies are deleted.
 */
export function keepWasScheduled(
  workspaceIds: readonly string[],
  store: Store = localStorage,
): void {
  for (const key of keysOf(store)) {
    if (!key.startsWith(prefix)) continue;
    if (!workspaceIds.some((id) => key.startsWith(keyOf(id, "")))) {
      store.removeItem(key);
    }
  }
}

/** What the editor of a draft says of what it was. */
export function wasWords(
  was: Pick<WasScheduled, "mode" | "dueAt">,
  now: number,
  schedule: Schedule,
  device?: string,
  locale?: string,
): string {
  if (was.dueAt === null) return "Was in the queue.";
  const when = whenInNotice(was.dueAt, now, schedule, device, locale);
  return `Was ${was.mode === "queue" ? "queued" : "scheduled"} for ${when}.`;
}
