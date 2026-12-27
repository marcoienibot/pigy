import { startTransition, useState } from "react";
import { flushSync } from "react-dom";

/**
 * A list that can be long: the screen puts some of its items on the page,
 * and more as the person comes near the end of those. An item costs the
 * browser its elements, its memory and its pictures whether anybody looks
 * at it or not, and a list of a thousand posts takes seconds to open and
 * to leave.
 *
 * What is on the page is one piece of the list. It begins at the top,
 * unless the address or a key leads to an item far from it: then it begins
 * a little above that item. `ShowMore` of components/show-more.tsx goes
 * before the list and after it.
 */

/** How many items a list begins with, and how many are added at a time. */
export const listStep = 40;

/** How many items stand above one that the list begins around. */
const above = 5;

/** Which items a list has on the page, and what it goes by to keep them. */
export type OnPage = {
  /** The place of the first of them. */
  start: number;
  /** The place after the last of them, which can be past the last item. */
  end: number;
  /** The IDs of the first and the last, and how long the whole list was. */
  first?: string | undefined;
  last?: string | undefined;
  total: number;
  /** The ID of the item that must not leave the page: it has the keyboard. */
  kept?: string | undefined;
  /** The ID that the address named and that was put on the page for it. */
  answered?: string | undefined;
};

type Item = { id: string };

const placeOf = (items: readonly Item[], id: string | undefined) =>
  id === undefined ? -1 : items.findIndex((item) => item.id === id);

/** The piece that is on the page, so that the item at the place `at` is. */
function around({ start, end }: OnPage, at: number) {
  if (at < 0 || (at >= start && at < end)) return { start, end };
  // From far away it is another piece, and not all that is in between.
  if (at < start - listStep || at >= end + listStep) {
    return { start: Math.max(0, at - above), end: at + listStep };
  }
  // With some more on that side, for the next press of the same key.
  return {
    start: at < start ? Math.max(0, at - listStep) : start,
    end: at < end ? end : at + listStep,
  };
}

/**
 * What a list that had `before` on the page has on it now that its items
 * are `items` and the address names `wanted`. What was there stays, also
 * when others are added above it. An item that has moved away by itself is
 * followed only if it is `kept`.
 */
export function nextOnPage(
  before: OnPage,
  items: readonly Item[],
  wanted?: string,
): OnPage {
  /** How far the item that was at `place` was pushed by others. */
  const pushed = (id: string | undefined, place: number) => {
    const at = placeOf(items, id);
    const by = at - place;
    // Further than what came or went can push it: it has moved by itself.
    const most = Math.abs(items.length - before.total);
    return at < 0 || Math.abs(by) > most ? 0 : by;
  };
  const moved = {
    ...before,
    // A list that shows its top goes on doing so.
    start:
      before.start &&
      Math.max(
        0,
        Math.min(
          before.start + pushed(before.first, before.start),
          items.length - listStep,
        ),
      ),
    end: before.end + Math.max(0, pushed(before.last, before.end - 1)),
  };

  // The address is answered once, and again when its item comes back.
  const found = placeOf(items, wanted) >= 0;
  const kept = found && before.answered !== wanted ? wanted : before.kept;
  const { start, end } = around(moved, placeOf(items, kept));
  const now: OnPage = {
    start,
    end,
    first: items[start]?.id,
    last: items[Math.min(end, items.length) - 1]?.id,
    total: items.length,
    kept,
    answered: found ? wanted : undefined,
  };
  const keys = Object.keys(now) as (keyof OnPage)[];
  return keys.every((key) => now[key] === before[key]) ? before : now;
}

/** A long list, for its screen and for `ShowMore`. */
export type LongList<Row extends Item> = {
  /** The items to put on the page. */
  shown: readonly Row[];
  /** The place in the whole list of the first of them. */
  start: number;
  /** How many items the list has, on the page or not. */
  total: number;
  /** The items next to those on the page, above and below. */
  previous: Row | undefined;
  next: Row | undefined;
  /** Adds some more above, and has them on the page when it returns. */
  growUp: () => void;
  /** Adds some more below, without holding up what the person does. */
  grow: () => void;
  /**
   * Has the item `id` on the page when it returns, for an event handler
   * that is about to give it the keyboard.
   */
  reveal: (id: string) => void;
  /**
   * For the element of the list, whose items say who they are with
   * `data-post` or `data-draft`: the one that the person is at stays on
   * the page wherever it moves in the list.
   */
  keeps: Record<
    "onFocus" | "onClickCapture",
    (event: { target: EventTarget }) => void
  >;
};

/**
 * What to put on the page of `items`, which can be many. `wanted` is the
 * ID of the item that the address names, if it names one.
 */
export function useLongList<Row extends Item>(
  items: readonly Row[],
  wanted?: string,
): LongList<Row> {
  const [before, setOnPage] = useState<OnPage>({
    start: 0,
    end: listStep,
    total: 0,
  });
  const onPage = nextOnPage(before, items, wanted);
  // Remembered while rendering, so that nothing leaves the page in between.
  if (onPage !== before) setOnPage(onPage);
  const { start, end } = onPage;

  const keep = ({ target }: { target: EventTarget }) => {
    const { post, draft } =
      (target as HTMLElement).closest<HTMLElement>("[data-post], [data-draft]")
        ?.dataset ?? {};
    const id = post ?? draft;
    if (id) {
      setOnPage((now) => (now.kept === id ? now : { ...now, kept: id }));
    }
  };

  return {
    shown: items.slice(start, end),
    start,
    total: items.length,
    previous: items[start - 1],
    next: items[end],
    growUp: () =>
      flushSync(() =>
        setOnPage({ ...onPage, start: Math.max(0, start - listStep) }),
      ),
    grow: () =>
      startTransition(() =>
        setOnPage((now) => ({ ...now, end: now.end + listStep })),
      ),
    reveal: (id) => {
      const at = placeOf(items, id);
      if (at >= start && at < end) return;
      flushSync(() =>
        setOnPage({ ...onPage, ...around(onPage, at), kept: id }),
      );
    },
    // A press counts as well: not every browser gives the keyboard to a
    // button that is clicked.
    keeps: { onFocus: keep, onClickCapture: keep },
  };
}
