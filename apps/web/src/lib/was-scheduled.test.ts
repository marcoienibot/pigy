import {
  applyMutation,
  emptyTables,
  type MutationSource,
  type Row,
  seenIn,
  type TableName,
} from "@pigy/core";
import { expect, it, vi } from "vitest";
import { inQueueOrder, selectQueue, selectSchedule } from "./queue.ts";
import { channel, id, post, storage, tablesOf } from "./rows.test-support.ts";
import {
  dayMeantFor,
  forgetWasScheduled,
  keepWasScheduled,
  moveWasScheduled,
  noteMeantFor,
  noteWasScheduled,
  putBackInQueue,
  wasScheduled,
  wasWords,
  watchWasScheduled,
} from "./was-scheduled.ts";

const scheduled = (fields: Partial<Row<"post">> = {}) =>
  post({ status: "scheduled", mode: "custom", dueAt: 5000, ...fields });

/**
 * A workspace whose queue has a post for each letter of `letters`, with
 * the real mutators and what the device notes. The queue sends a post at
 * midnight of each of `weekdays`.
 */
function workspace(letters: string, weekdays: number[] = []) {
  const store = storage();
  const account = channel();
  const midnights = weekdays.map((weekday) => ({
    id: id(),
    weekday,
    minute: 0,
  }));
  const tables = tablesOf({ channel: [account], schedule_slot: midnights });
  const rowsOf = (table: TableName) => tables[table] as Map<string, never>;
  let now = 1000;
  const run = (name: string, args: unknown, source: MutationSource) => {
    now += 1;
    applyMutation(
      {
        now,
        get: (table, id) => rowsOf(table).get(id),
        find: (table, column, value) =>
          [...rowsOf(table).values()].filter((row) => row[column] === value),
        put: (table, row) => void rowsOf(table).set(row.id, row as never),
        delete: (table, id) => void rowsOf(table).delete(id),
      },
      name,
      args,
      source,
    );
  };
  const idOf = new Map<string, string>();
  const of = (letter: string) => idOf.get(letter) ?? "";
  const it = {
    tables,
    /** The queue, as its letters. */
    queue: () =>
      inQueueOrder(selectQueue(tables))
        .map((item) => [...idOf].find(([, id]) => id === item.id)?.[0])
        .join(""),
    /** Adds a post, with `first` as "Share next" does. */
    add(letter: string, first = false) {
      const row = post();
      idOf.set(letter, row.id);
      run("post.create", { id: row.id, partId: id(), text: letter }, "client");
      const target = { id: id(), postId: row.id, channelId: account.id };
      run("target.add", target, "client");
      run("post.enqueue", { id: row.id, first }, "client");
    },
    shareNext: (letter: string) =>
      run("post.enqueue", { id: of(letter), first: true }, "client"),
    toFront: (letter: string) =>
      run("post.move", { id: of(letter), afterId: null }, "client"),
    remove: (letter: string) =>
      run("post.delete", { id: of(letter) }, "client"),
    edit(letter: string) {
      noteWasScheduled("w", of(letter), tables, store);
      run("post.unschedule", { id: of(letter) }, "client");
    },
    /** `heard` is how the server gets to hear what the device asks for. */
    putBack(letter: string, heard = (ask: () => void) => ask()) {
      const was = wasScheduled("w", of(letter), store);
      if (!was) throw new Error("Nothing was noted");
      const asked: (() => void)[] = [];
      putBackInQueue(
        (name, args) => {
          // The compiler does not ask for it: what the person saw.
          expect(args).toHaveProperty("seen", seenIn(tables, of(letter)));
          asked.push(() => run(name, args, "client"));
        },
        of(letter),
        was,
        tables,
      );
      // One change: after each the server sends what is due, and the post
      // would be at the front between two.
      expect(asked).toHaveLength(1);
      heard(() => asked[0]?.());
    },
    /** The first of the queue goes out, as its time has come. */
    goOut() {
      const [first] = inQueueOrder(selectQueue(tables));
      now = Math.max(now, first?.dueAt ?? 0);
      run("post.due", { id: first?.id }, "server");
    },
  };
  for (const letter of letters) it.add(letter);
  return it;
}

/** Every order of `items`. */
const orders = <T>(items: readonly T[]): T[][] =>
  items.length === 0
    ? [[]]
    : items.flatMap((item, index) =>
        orders(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
      );

it("puts posts back where they were, however many are out and in whichever order they come back", () => {
  for (const some of "a b d ab bc cd ad abc bcd abcd".split(" ")) {
    for (const out of orders([...some])) {
      for (const back of orders([...some])) {
        const of = workspace("abcd");
        for (const letter of out) of.edit(letter);
        for (const letter of back) of.putBack(letter);
        expect(of.queue(), `${out} taken out and ${back} put back`).toBe(
          "abcd",
        );
      }
    }
  }
  // Hundreds of queues: more than the 5 seconds that a test has by itself
  // on a busy machine.
}, 30_000);

it("puts a post back next to what is left around it when the queue has changed", () => {
  /** The queue `letters` after `steps`. */
  const after = (
    letters: string,
    steps: (of: ReturnType<typeof workspace>) => void,
  ) => {
    const of = workspace(letters);
    steps(of);
    return of.queue();
  };
  const back = (letter: string, change: Parameters<typeof after>[1]) =>
    after("abcd", (of) => {
      of.edit(letter);
      change(of);
      of.putBack(letter);
    });
  // The one before it has gone out, as the first of a queue does.
  expect(back("b", (of) => of.remove("a"))).toBe("bcd");
  // "Share next" has put another post to the front, which stays there.
  expect(back("a", (of) => of.add("x", true))).toBe("xabcd");
  // The one after it has gone, or one was added at the end.
  expect(back("b", (of) => of.remove("c"))).toBe("abd");
  expect(back("d", (of) => of.add("x"))).toBe("abcdx");
  // One that came after it was moved to the front since.
  expect(
    after("abcde", (of) => {
      of.edit("c");
      of.toFront("d");
      of.putBack("c");
    }),
  ).toBe("dabce");
  // One that was next to it was out as well, and went back elsewhere.
  expect(
    after("abcd", (of) => {
      of.edit("b");
      of.edit("c");
      of.shareNext("c");
      of.putBack("b");
    }),
  ).toBe("cabd");
  // Nothing of what was around it is left: soon, and not at the end.
  expect(
    after("a", (of) => {
      of.edit("a");
      of.add("x");
      of.add("y");
      of.putBack("a");
    }),
  ).toBe("axy");
  for (const order of ["ab", "ba"]) {
    expect(
      after("ab", (of) => {
        of.edit("a");
        of.edit("b");
        of.add("x");
        for (const letter of order) of.putBack(letter);
      }),
    ).toBe("abx");
  }
});

it("puts a post at the front when the one that it followed has gone out before the server hears of it", () => {
  const of = workspace("abcd", [1, 3, 5]);
  of.edit("b");
  of.putBack("b", (ask) => {
    of.goOut();
    ask();
  });
  expect(of.queue()).toBe("bcd");
});

it("remembers what each post was by itself, and hands it to the draft that an Undo makes", () => {
  const store = storage();
  const [one, two] = [scheduled(), scheduled({ dueAt: 6000 })];
  const tables = tablesOf({ post: [one, two] });
  noteWasScheduled("live", one.id, tables, store);
  noteWasScheduled("live", two.id, tables, store);
  expect(wasScheduled("sandbox", one.id, store)).toBeNull();
  moveWasScheduled("live", one.id, "again", store);
  expect(wasScheduled("live", one.id, store)).toBeNull();
  expect(wasScheduled("live", "again", store)).toMatchObject({
    mode: "custom",
    dueAt: 5000,
  });
  forgetWasScheduled("live", "again", store);
  expect(wasScheduled("live", two.id, store)?.dueAt).toBe(6000);
});

it("remembers the day that a draft was begun for, which is nothing that it was, until it has been scheduled or is begun anew", () => {
  const store = storage();
  const one = scheduled();
  let heard = 0;
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  const stop = watchWasScheduled(() => {
    heard += 1;
  });
  noteMeantFor("w", one.id, "2027-01-14", store);
  expect(heard).toBe(1);
  // Another tab has noted something, of a draft and of something else.
  const wrote = (key: string | null) =>
    page.dispatchEvent(Object.assign(new Event("storage"), { key }));
  wrote(store.key(0));
  expect(heard).toBe(2);
  wrote("pigy-theme");
  expect(heard).toBe(2);
  // The editor offers to put back what was scheduled, and this was not.
  expect(wasScheduled("w", one.id, store)).toBeNull();
  // Deleted, and brought back by an Undo.
  moveWasScheduled("w", one.id, "again", store);
  expect(dayMeantFor("w", one.id, store)).toBeNull();
  expect(dayMeantFor("w", "again", store)).toBe("2027-01-14");
  stop();
  heard = 0;
  wrote(store.key(0));
  forgetWasScheduled("w", "again", store);
  expect(heard).toBe(0);
  vi.unstubAllGlobals();
  expect(dayMeantFor("w", "again", store)).toBeNull();

  // Taken out of the queue later: the time that it had is what counts.
  noteMeantFor("w", one.id, "2027-01-14", store);
  noteWasScheduled("w", one.id, tablesOf({ post: [one] }), store);
  expect(dayMeantFor("w", one.id, store)).toBeNull();
  expect(wasScheduled("w", one.id, store)?.dueAt).toBe(5000);
});

it("drops what it knows of posts that have gone out with the next edit, and nothing else", () => {
  const store = storage();
  const [one, sent, unknown, again, sending] = [1, 2, 3, 4, 5].map(() =>
    scheduled(),
  );
  if (!one || !sent || !unknown || !again || !sending) {
    throw new Error("No posts");
  }
  const before = tablesOf({ post: [one, sent, unknown, again, sending] });
  for (const { id } of [sent, unknown, again, sending]) {
    noteWasScheduled("w", id, before, store);
  }
  noteWasScheduled("other", sent.id, before, store);
  // A tab that has yet to hear of a post does not have it.
  const now = tablesOf({
    post: [
      one,
      { ...sent, status: "sent" },
      { ...again, status: "draft" },
      // Perhaps on this device alone: a draft again if the server refuses.
      { ...sending, status: "sending" },
    ],
  });
  noteWasScheduled("w", one.id, now, store);
  const known = (of: string, { id }: { id: string }) =>
    wasScheduled(of, id, store) !== null;
  expect(
    [one, sent, unknown, again, sending].map((of) => known("w", of)),
  ).toEqual([true, false, true, true, true]);
  // Of the other workspace, whose posts these are not.
  expect(known("other", sent)).toBe(true);
});

it("keeps what is of the workspaces of whoever signs in, and nothing after a sign-out", () => {
  const store = storage();
  store.setItem("pigy-theme", "dark");
  const one = scheduled();
  const tables = tablesOf({ post: [one] });
  for (const of of ["mine", "theirs"]) {
    noteWasScheduled(of, one.id, tables, store);
  }
  keepWasScheduled(["mine"], store);
  expect(wasScheduled("mine", one.id, store)).not.toBeNull();
  expect(wasScheduled("theirs", one.id, store)).toBeNull();
  keepWasScheduled([], store);
  expect(store.length).toBe(1);
});

it("knows nothing where the device holds something else", () => {
  const store = storage();
  const one = scheduled();
  noteWasScheduled("w", one.id, tablesOf({ post: [one] }), store);
  const key = store.key(0) ?? "";
  const good = JSON.parse(store.getItem(key) ?? "");
  // A number that is no time would throw where it is put into words.
  const bad = [{ dueAt: 1e40 }, { mode: "x" }, { after: [1] }, { before: 1 }];
  for (const kept of ["{", "[1]", ...bad.map((of) => ({ ...good, ...of }))]) {
    store.setItem(key, typeof kept === "string" ? kept : JSON.stringify(kept));
    expect(wasScheduled("w", one.id, store)).toBeNull();
  }
  for (const day of ["2027-02-30", "x", 5]) {
    store.setItem(key, JSON.stringify({ day }));
    expect(dayMeantFor("w", one.id, store)).toBeNull();
  }
});

it("says what a draft was, with the zone where it is not the one of the device", () => {
  const now = Date.parse("2027-01-04T12:00Z");
  const dueAt = Date.parse("2027-01-05T08:00Z");
  const schedule = {
    ...selectSchedule(emptyTables(), "Europe/Rome"),
    zone: "set" as const,
  };
  const say = (
    mode: "queue" | "custom",
    dueAt: number | null,
    device = "Europe/Rome",
  ) => wasWords({ mode, dueAt }, now, schedule, device, "en-GB");
  expect(say("custom", dueAt)).toBe("Was scheduled for tomorrow, 09:00.");
  expect(say("queue", dueAt, "Asia/Tokyo")).toBe(
    "Was queued for tomorrow, 09:00 (Europe/Rome).",
  );
  // Of a queue that is paused or has no posting times.
  expect(say("queue", null)).toBe("Was in the queue.");
});
