import { useEffect, useEffectEvent, useRef } from "react";
import { Button } from "@/components/ui/button";
import type { LongList } from "@/lib/long-list";

/** The element that scrolls `element`, or null for the page itself. */
function scrollerOf(element: Element | null): Element | null {
  for (let at = element?.parentElement; at; at = at.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  }
  return null;
}

/**
 * The end of what a long list has on the page: it adds more when it comes
 * near, so that a person who scrolls does not get to see it. Whoever does,
 * by scrolling faster than the browser draws or with a screen reader that
 * reads on without scrolling, finds a button and not what looks like the
 * end of the list. With `above` it is the other end, for before the list.
 * Nothing once the list is whole on that side.
 */
export function ShowMore({
  list,
  above = false,
  what,
  focus,
}: {
  list: LongList<{ id: string }>;
  above?: boolean;
  /** What the items are, as "posts". */
  what: string;
  /** Gives the keyboard to the item `id`, which is on the page. */
  focus: (id: string) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const nextId = (above ? list.previous : list.next)?.id;

  const add = () => {
    if (!above) return list.grow();
    // What the person looks at stays where it is on the screen: as far
    // from the end of the page as before. Not every browser does that.
    const scroller = scrollerOf(button.current);
    const { scrollHeight = 0, scrollTop = 0 } = scroller ?? {};
    list.growUp();
    if (scroller) {
      scroller.scrollTop = scrollTop + scroller.scrollHeight - scrollHeight;
    }
  };
  /** Adds more and goes on at the item next to them, from the button. */
  const goOn = () => {
    if (nextId === undefined) return;
    if (above) add();
    else list.reveal(nextId);
    focus(nextId);
  };
  const near = useEffectEvent(() => {
    // The button moves with the end of the list, or goes. The keyboard
    // must not skip what comes before it, nor go with it.
    if (document.activeElement === button.current) goOn();
    else add();
  });

  // Looked at anew after every step: the browser tells only of a change,
  // and the end can be as near as before.
  useEffect(() => {
    const element = button.current;
    if (nextId === undefined || !element) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) near();
      },
      // One and a half windows ahead.
      { root: scrollerOf(element), rootMargin: "150% 0px" },
    );
    watch.observe(element);
    return () => watch.disconnect();
  }, [nextId]);

  if (nextId === undefined) return null;
  return (
    <Button
      ref={button}
      variant="outline"
      size="sm"
      className="mx-auto my-2 flex w-fit"
      onClick={goOn}
    >
      {above
        ? `Show more of the ${list.start.toLocaleString()} ${what} above`
        : `Show more of the ${list.total.toLocaleString()} ${what}`}
    </Button>
  );
}
