import { describe, expect, it } from "vitest";
import { listStep, nextOnPage, type OnPage } from "@/lib/long-list";

/** Items with the IDs from `from` on, `count` of them. */
const items = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => ({ id: `${from + index}` }));

const list = items(1000);
const begun: OnPage = { start: 0, end: listStep, total: 0 };

/** `list` with the item at `from` taken to `to`. */
const withMoved = (from: number, to: number) => {
  const moved = [...list];
  moved.splice(to, 0, ...moved.splice(from, 1));
  return moved;
};

describe("nextOnPage", () => {
  it("begins with the first items, also when all of them arrive after the screen", () => {
    const empty = nextOnPage(begun, []);
    expect(nextOnPage(empty, list)).toMatchObject({ start: 0, end: listStep });
  });

  it("keeps the last item on the page when others are added above it", () => {
    const before = nextOnPage(begun, list);
    const after = nextOnPage(before, [...items(3, 5000), ...list]);
    expect(after).toMatchObject({ start: 0, end: listStep + 3, last: "39" });
  });

  it("keeps as many when one is deleted, and does not follow one that moves away", () => {
    const before = nextOnPage(begun, list);
    const without = list.filter(({ id }) => id !== "39");
    expect(nextOnPage(before, without)).toMatchObject({ end: 40, last: "40" });
    // As a post of the queue does that is given another time: a page that
    // went after it would have the whole list on it.
    expect(nextOnPage(before, withMoved(39, 900))).toMatchObject({ end: 40 });
    expect(nextOnPage(before, withMoved(39, 0))).toMatchObject({ end: 40 });
  });

  it("begins around the item that the address names, and answers it once", () => {
    const wanted = nextOnPage(begun, list, "700");
    expect(wanted).toMatchObject({ start: 695, end: 740 });
    // The person has gone on to the top: the address does not pull back.
    const top = { ...wanted, start: 0, end: 40, kept: "0" };
    expect(nextOnPage(top, list, "700")).toMatchObject({ start: 0, end: 40 });
    // One that is not far is not worth another piece of the list.
    expect(nextOnPage(begun, list, "60")).toMatchObject({ start: 0, end: 100 });
  });

  it("answers the address when its item arrives, and again when it is back", () => {
    const without = list.filter(({ id }) => id !== "700");
    const waiting = nextOnPage(begun, without, "700");
    expect(waiting).toMatchObject({ start: 0, end: listStep });
    expect(nextOnPage(waiting, list, "700")).toMatchObject({ start: 695 });
  });

  it("stays at its items when others come and go above them", () => {
    const wanted = nextOnPage(begun, list, "700");
    expect(
      nextOnPage(wanted, [...items(3, 5000), ...list], "700"),
    ).toMatchObject({ start: 698, end: 743, first: "695", last: "739" });
    expect(nextOnPage(wanted, list.slice(2), "700")).toMatchObject({
      start: 693,
      first: "695",
    });
    // Nor does it go after its first one, which leaves the others behind.
    expect(nextOnPage(wanted, withMoved(695, 990), "700")).toMatchObject({
      start: 695,
    });
  });

  it("goes after the item that has the keyboard, and not with all in between", () => {
    const before = { ...nextOnPage(begun, list), kept: "3" };
    expect(nextOnPage(before, withMoved(3, 900))).toMatchObject({
      start: 895,
      end: 940,
    });
  });

  it("has something on the page when most of the list is gone", () => {
    const wanted = nextOnPage(begun, list, "700");
    expect(nextOnPage(wanted, items(50), "700")).toMatchObject({ start: 10 });
    expect(nextOnPage(wanted, items(5), "700")).toMatchObject({ start: 0 });
  });

  it("is the same object while nothing changes, which ends the rendering", () => {
    const before = nextOnPage(begun, list, "700");
    expect(nextOnPage(before, items(1000), "700")).toBe(before);
  });
});
