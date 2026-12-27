import { applyMutation, maxScheduled, settingsId, slotTimes } from "@pigy/core";
import { expect, it } from "vitest";
import {
  addMonths,
  claimTimeZone,
  deleteForGood,
  elsewhere,
  entriesByDay,
  fieldZone,
  lastTimeInput,
  meantFor,
  minuteFromInput,
  minuteLabel,
  monthFromSearch,
  monthName,
  monthToSearch,
  movedNote,
  movesIn,
  noRoom,
  offeredTimes,
  putAside,
  restore,
  selectCalendar,
  selectQueue,
  selectSchedule,
  slotsByDay,
  suggestedTime,
  timeFromInput,
  timeProblem,
  timeToInput,
  timeWhenPressed,
  undoNotice,
  weekdayName,
  weeksOf,
  whenDue,
  whenInNotice,
  zoneNote,
} from "./queue.ts";
import {
  channel,
  id,
  part,
  post,
  tablesOf,
  target,
} from "./rows.test-support.ts";

const at = (iso: string) => Date.parse(iso);
const iso = (time: number | null) =>
  time === null ? null : new Date(time).toISOString();

const rome = "Europe/Rome";

/** A scheduled post with one part and a target to `channelId`. */
function scheduledPost(
  text: string,
  channelId: string,
  fields: Parameters<typeof post>[0] = {},
) {
  const row = post({ status: "scheduled", mode: "custom", ...fields });
  return {
    post: row,
    part: part(row.id, { text }),
    target: target(row.id, channelId),
  };
}

function tablesWith(...made: ReturnType<typeof scheduledPost>[]) {
  return {
    post: made.map((one) => one.post),
    post_part: made.map((one) => one.part),
    post_target: made.map((one) => one.target),
  };
}

it("reads the schedule of a workspace that has set nothing: the zone of the device, not paused, no slots", () => {
  expect(selectSchedule(tablesOf({}), "Asia/Tokyo")).toEqual({
    timeZone: "Asia/Tokyo",
    zone: "device",
    zoneName: null,
    paused: false,
    slots: [],
  });
});

it("reads and shows times in UTC, and says so, where this device does not know the zone of the workspace", () => {
  // Stand in for a browser with older time zone data than the server.
  const unknown = "America/Example_City";
  const tables = tablesOf({
    settings: [{ id: settingsId, timeZone: unknown, queuePaused: false }],
  });
  expect(selectSchedule(tables, "Asia/Tokyo").zone).toBe("unknown");

  // A local change to the queue computes slots before the screen reads
  // the schedule again. The UTC fallback must still be labelled as UTC.
  slotTimes(
    unknown,
    [{ weekday: 1, minute: 540 }],
    at("2026-05-31T12:00Z"),
  ).next();
  const schedule = selectSchedule(tables, "Asia/Tokyo");
  expect(schedule).toMatchObject({
    timeZone: "UTC",
    zone: "unknown",
    zoneName: unknown,
  });
  expect(fieldZone(schedule)).toBe(
    "In UTC: this device does not know America/Example City, the time zone of this workspace.",
  );
  expect(zoneNote(schedule, "Asia/Tokyo")).toBe(
    "Times are in UTC: this device does not know America/Example City, the time zone of this workspace.",
  );
  // What the dialog reads is the moment that it names: 09:00 in UTC.
  expect(iso(timeFromInput("2026-06-01T09:00", schedule.timeZone))).toBe(
    "2026-06-01T09:00:00.000Z",
  );
});

it("shows UTC, and claims no zone again, for a workspace that has slots and no zone: the server refused the one of the device", () => {
  const made: unknown[] = [];
  const mutate = (name: string, args: unknown) => made.push([name, args]);
  const tables = tablesOf({
    schedule_slot: [{ id: id(), weekday: 1, minute: 540 }],
  });

  const schedule = selectSchedule(tables, "Asia/Tokyo");
  claimTimeZone(mutate, tables, "Asia/Tokyo");

  // The server computes the slots of such a workspace in UTC, so that is
  // what the screens show, and not the zone of the device.
  expect(schedule).toMatchObject({
    timeZone: "UTC",
    zone: "none",
    zoneName: null,
  });
  expect(zoneNote(schedule, "Asia/Tokyo")).toBe(
    "Times are in UTC until this workspace has a time zone.",
  );
  expect(fieldZone(schedule)).toBe(
    "In UTC: this workspace has no time zone yet.",
  );
  // The claim was refused once. Made again with everything that is
  // scheduled, it would be refused every time, with a notice each.
  expect(made).toEqual([]);
  // A scheduled post says the same as a slot.
  const ada = channel();
  expect(
    selectSchedule(
      tablesOf({
        channel: [ada],
        ...tablesWith(scheduledPost("Scheduled", ada.id, { dueAt: 5 })),
      }),
      "Asia/Tokyo",
    ).zone,
  ).toBe("none");
});

it("names the zone of the workspace where it is not the zone of the device, and nothing where it is", () => {
  const schedule = selectSchedule(
    tablesOf({
      settings: [{ id: settingsId, timeZone: rome, queuePaused: false }],
    }),
    "Asia/Tokyo",
  );

  expect(zoneNote(schedule, "Asia/Tokyo")).toBe(
    "Times are in Europe/Rome, the time zone of this workspace.",
  );
  expect(zoneNote(schedule, rome)).toBeNull();
  // Also where the device has another name for the same zone: browsers
  // do not agree on which name of a zone to report.
  const india = selectSchedule(
    tablesOf({
      settings: [
        { id: settingsId, timeZone: "Asia/Calcutta", queuePaused: false },
      ],
    }),
    "Asia/Kolkata",
  );
  expect(zoneNote(india, "Asia/Kolkata")).toBeNull();
  expect(fieldZone(schedule)).toBe(
    "In the time zone of this workspace, Europe/Rome.",
  );
  // A workspace that takes the zone of the device has nothing to add.
  const fresh = selectSchedule(tablesOf({}), "America/New_York");
  expect(zoneNote(fresh, "America/New_York")).toBeNull();
  expect(fieldZone(fresh)).toBe(
    "In the time zone of this device, America/New York, which this workspace takes as its own.",
  );
});

it("gives a workspace the zone of the device before the first thing that goes by it, and only a workspace that has none", () => {
  const made: unknown[] = [];
  const mutate = (name: string, args: unknown) => made.push([name, args]);

  claimTimeZone(mutate, tablesOf({}), "Asia/Tokyo");
  claimTimeZone(
    mutate,
    tablesOf({
      settings: [{ id: settingsId, timeZone: rome, queuePaused: false }],
    }),
    "Asia/Tokyo",
  );

  expect(made).toEqual([
    ["settings.setTimeZone", { timeZone: "Asia/Tokyo", onlyIfUnset: true }],
  ]);
});

it("lists the slots Monday first, each day in the order of its times", () => {
  const slot = (weekday: number, minute: number) => ({
    id: id(),
    weekday,
    minute,
  });
  const sunday = slot(0, 600);
  const mondayLate = slot(1, 1020);
  const mondayEarly = slot(1, 540);
  const schedule = selectSchedule(
    tablesOf({
      schedule_slot: [sunday, mondayLate, mondayEarly],
      settings: [{ id: settingsId, timeZone: rome, queuePaused: true }],
    }),
  );

  expect(schedule).toMatchObject({
    timeZone: rome,
    zone: "set",
    zoneName: rome,
    paused: true,
  });
  expect(schedule.slots).toEqual([mondayEarly, mondayLate, sunday]);
  // A day without a slot is not listed.
  expect(slotsByDay(schedule.slots)).toEqual([
    { weekday: 1, slots: [mondayEarly, mondayLate] },
    { weekday: 0, slots: [sunday] },
  ]);
});

it("lists the scheduled posts soonest first, the queue and the chosen times together, and those without a time last", () => {
  const ada = channel();
  const chosen = scheduledPost("Chosen", ada.id, { dueAt: 2000 });
  const queuedFirst = scheduledPost("Queued first", ada.id, {
    mode: "queue",
    dueAt: 1000,
    queuePosition: 0,
  });
  const queuedLater = scheduledPost("Queued later", ada.id, {
    mode: "queue",
    dueAt: 3000,
    queuePosition: 1,
  });
  // A draft and a post that went out are not the Queue screen's.
  const draft = scheduledPost("Draft", ada.id, { status: "draft", mode: null });
  const sent = scheduledPost("Sent", ada.id, { status: "sent", dueAt: 500 });
  const tables = tablesOf({
    channel: [ada],
    ...tablesWith(queuedLater, chosen, draft, sent, queuedFirst),
  });

  expect(
    selectQueue(tables).map(({ title, mode, dueAt }) => [title, mode, dueAt]),
  ).toEqual([
    ["Queued first", "queue", 1000],
    ["Chosen", "custom", 2000],
    ["Queued later", "queue", 3000],
  ]);
});

it("lists the posts of a paused queue in its order, after a post that has a time", () => {
  const ada = channel();
  const second = scheduledPost("Second", ada.id, {
    mode: "queue",
    queuePosition: 1,
  });
  const first = scheduledPost("First", ada.id, {
    mode: "queue",
    queuePosition: 0,
  });
  const chosen = scheduledPost("Chosen", ada.id, { dueAt: 9000 });
  const tables = tablesOf({
    channel: [ada],
    ...tablesWith(second, chosen, first),
  });

  expect(selectQueue(tables).map(({ title }) => title)).toEqual([
    "Chosen",
    "First",
    "Second",
  ]);
});

it("says of a scheduled post where it goes, what it begins with and whether it is held", () => {
  const ada = channel();
  const grace = channel({ handle: "@grace@mastodon.example", accountId: "2" });
  const made = scheduledPost("\n  A title \nand more\nlines", ada.id, {
    dueAt: 1000,
    heldAt: 5000,
    trashedAt: null,
  });
  const tables = tablesOf({
    channel: [grace, ada],
    post: [made.post],
    post_part: [made.part, part(made.post.id, { position: 1, text: "Two" })],
    post_target: [made.target, target(made.post.id, grace.id)],
  });

  expect(selectQueue(tables)).toEqual([
    {
      id: made.post.id,
      mode: "custom",
      dueAt: 1000,
      held: true,
      position: null,
      title: "A title",
      snippet: "and more lines Two",
      versions: [
        {
          parts: [
            expect.objectContaining({ id: made.part.id }),
            expect.objectContaining({ text: "Two" }),
          ],
          to: [
            { id: made.target.id, channel: ada },
            { id: expect.any(String), channel: grace },
          ],
        },
      ],
      channels: [ada, grace],
    },
  ]);
});

it("names the post to go after for each way that a post of the queue can move", () => {
  const ada = channel();
  // The rows say the order, and leave numbers out: a post has left the
  // queue, and one came to the front.
  const [a, b, c] = [-1, 3, 7].map((queuePosition) =>
    scheduledPost(`Post ${queuePosition}`, ada.id, {
      mode: "queue",
      dueAt: 1000 + queuePosition,
      queuePosition,
    }),
  );
  if (!a || !b || !c) throw new Error("Three posts");
  const chosen = scheduledPost("Chosen", ada.id, { dueAt: 5 });
  const items = selectQueue(
    tablesOf({ channel: [ada], ...tablesWith(a, b, c, chosen) }),
  );
  const moves = movesIn(items);

  // The places are counted, whatever the rows have.
  expect(
    [a, b, c].map(
      (one) => items.find(({ id }) => id === one.post.id)?.position,
    ),
  ).toEqual([0, 1, 2]);
  // The first cannot go up, the last cannot go down.
  expect(moves.get(a.post.id)).toEqual({ down: b.post.id });
  // Up from the second place is to the front.
  expect(moves.get(b.post.id)).toEqual({
    up: null,
    top: null,
    down: c.post.id,
  });
  // Up from the third is to after the first.
  expect(moves.get(c.post.id)).toEqual({ up: a.post.id, top: null });
  // A post with a time of its own is not in the queue.
  expect(moves.has(chosen.post.id)).toBe(false);
});

/** Collects the mutations that a function makes. */
function recorded() {
  const made: [string, unknown][] = [];
  return {
    made,
    mutate: (name: string, args: unknown) => {
      made.push([name, args]);
    },
  };
}

it("shows a post that was put aside on no screen, and does not take it for something that goes by the zone", () => {
  const ada = channel();
  const aside = scheduledPost("Aside", ada.id, { dueAt: 5000, trashedAt: 10 });
  const queued = scheduledPost("Queued aside", ada.id, {
    mode: "queue",
    queuePosition: 0,
    trashedAt: 10,
  });
  const stays = scheduledPost("Stays", ada.id, {
    mode: "queue",
    dueAt: 2000,
    queuePosition: 1,
  });
  const tables = tablesOf({
    channel: [ada],
    ...tablesWith(aside, queued, stays),
  });

  expect(selectQueue(tables)).toMatchObject([
    // The first of the queue: the one before it does not count.
    { title: "Stays", position: 0 },
  ]);
  expect(
    selectCalendar(tables, { year: 1970, month: 1 }).map(({ title }) => title),
  ).toEqual(["Stays"]);
  // A workspace whose only scheduled post was put aside has nothing
  // that goes by a zone: it takes the zone of the device with the next.
  expect(
    selectSchedule(tablesOf({ channel: [ada], ...tablesWith(aside) }), rome)
      .zone,
  ).toBe("device");
});

it("deletes a scheduled post in two steps, each of which is about that post alone", () => {
  const { made, mutate } = recorded();

  putAside(mutate, "post-1");
  deleteForGood(mutate, "post-1");

  // The second deletes only what the first has put aside: a device can
  // make both hours before the server hears of them, and the post can
  // have gone out by then.
  expect(made).toEqual([
    ["post.trash", { id: "post-1" }],
    ["post.delete", { id: "post-1", ifTrashed: true }],
  ]);
});

it("takes a deletion back as the same post, and says what the post is then", () => {
  const ada = channel();
  const one = scheduledPost("Scheduled", ada.id, { dueAt: 5000 });
  const aside = { ...one, post: { ...one.post, trashedAt: 10 } };
  /** The copy with the post as `status`, as it is after the mutation. */
  const after = (status: "scheduled" | "sending" | "draft") => {
    const { made, mutate } = recorded();
    const tables = () =>
      tablesOf({
        channel: [ada],
        ...tablesWith(
          made.length === 0
            ? aside
            : { ...one, post: { ...one.post, status, trashedAt: null } },
        ),
      });
    return { back: restore(mutate, tables, one.post.id), made };
  };

  const scheduled = after("scheduled");
  expect(scheduled.back).toEqual({ as: "scheduled" });
  // No copy: one mutation, about the post that was put aside.
  expect(scheduled.made).toEqual([["post.restore", { id: one.post.id }]]);
  // Its time had come, or no account of it was left.
  expect(after("sending").back).toEqual({ as: "sending" });
  expect(after("draft").back).toEqual({ as: "draft" });
});

it("takes nothing back where the post was not deleted, or is gone, and says which", () => {
  const ada = channel();
  const one = scheduledPost("Scheduled", ada.id, { dueAt: 5000 });
  const { made, mutate } = recorded();
  const as = (status: "sent" | "draft") => () =>
    tablesOf({
      channel: [ada],
      ...tablesWith({ ...one, post: { ...one.post, status } }),
    });

  // The server refused to put it aside: it had gone out, or was back in
  // the drafts, and the copy shows it so again.
  expect(restore(mutate, as("sent"), one.post.id)).toEqual({
    as: "there",
    status: "sent",
  });
  expect(restore(mutate, as("draft"), one.post.id)).toEqual({
    as: "there",
    status: "draft",
  });
  expect(restore(mutate, () => tablesOf({}), one.post.id)).toEqual({
    as: "gone",
  });
  expect(made).toEqual([]);
});

it("says after an Undo where the post is, and leads there: to the drafts for one that was taken back, to Sent for one that went out", () => {
  // The post is in the list again: nothing to say.
  expect(undoNotice({ as: "scheduled" })).toBeNull();
  expect(undoNotice({ as: "there", status: "draft" })).toMatchObject({
    title: "Nothing to undo: the post was not deleted",
    description:
      "Somebody had taken it back to the drafts before the delete reached pigy.",
    leadsTo: "drafts",
  });
  for (const status of ["sending", "sent", "error"] as const) {
    expect(undoNotice({ as: "there", status })).toMatchObject({
      description: "It had gone out before the delete reached pigy.",
      leadsTo: "sent",
    });
  }
  expect(undoNotice({ as: "draft" })?.leadsTo).toBe("drafts");
  expect(undoNotice({ as: "sending" })?.leadsTo).toBe("sent");
  // Nowhere to lead to.
  expect(undoNotice({ as: "gone" })?.leadsTo).toBeUndefined();
});

it("names the zone of a time in a notice wherever it is not the zone of the device", () => {
  const now = at("2026-01-05T08:00:00Z");
  const time = at("2026-01-06T08:00:00Z");
  const settings = (timeZone: string | null) =>
    tablesOf({ settings: [{ id: settingsId, timeZone, queuePaused: false }] });
  const say = (tables: ReturnType<typeof tablesOf>, device: string) =>
    whenInNotice(time, now, selectSchedule(tables, device), device, "en-GB");

  // The zone of the workspace is the device's, or will be: a time as
  // the device has it needs no name.
  expect(say(settings(rome), rome)).toBe("tomorrow, 09:00");
  expect(say(tablesOf({}), "Asia/Tokyo")).toBe("tomorrow, 17:00");
  // The workspace is elsewhere.
  expect(say(settings(rome), "Asia/Tokyo")).toBe(
    "tomorrow, 09:00 (Europe/Rome)",
  );
  expect(say(settings("America/New_York"), rome)).toBe(
    "tomorrow, 03:00 (America/New York)",
  );
  // This device does not know the zone of the workspace, or the
  // workspace has slots and no zone: the time is in UTC, by name.
  expect(say(settings("Mars/Olympus"), rome)).toBe("tomorrow, 08:00 (UTC)");
  expect(
    say(
      tablesOf({
        schedule_slot: [{ id: id(), weekday: 1, minute: 540 }],
      }),
      rome,
    ),
  ).toBe("tomorrow, 08:00 (UTC)");
  // Unless UTC is where the device is.
  expect(say(settings("Mars/Olympus"), "UTC")).toBe("tomorrow, 08:00");
});

it("says when a post is due on the clocks of the zone, as somebody there would", () => {
  const now = at("2026-01-05T22:30:00Z");
  const say = (time: string, zone = rome) =>
    whenDue(at(time), now, zone, "en-GB");

  // 23:30 in Rome: half an hour later is tomorrow there, and today in UTC.
  expect(say("2026-01-05T22:45:00Z")).toBe("Today, 23:45");
  expect(say("2026-01-05T23:00:00Z")).toBe("Tomorrow, 00:00");
  expect(say("2026-01-05T23:00:00Z", "UTC")).toBe("Today, 23:00");
  expect(say("2026-01-04T12:00:00Z")).toBe("Yesterday, 13:00");
  expect(say("2026-01-12T08:00:00Z")).toBe("Mon 12 Jan, 09:00");
  // With the year where it is another one.
  expect(say("2027-01-12T08:00:00Z")).toBe("Tue, 12 Jan 2027, 09:00");
});

it("says a time in the middle of a sentence without making its names and its AM small", () => {
  const now = at("2026-11-22T10:00:00Z");
  const say = (time: string) => whenDue(at(time), now, "UTC", "en-US", true);

  // Only the word for the day begins small.
  expect(say("2026-11-22T17:00:00Z")).toBe("today, 05:00 PM");
  expect(say("2026-11-23T05:00:00Z")).toBe("tomorrow, 05:00 AM");
  // A name stays a name: this is what the Queue screen shows.
  expect(say("2026-11-24T09:00:00Z")).toBe("Tue, Nov 24, 09:00 AM");
});

it("names weekdays, times of day and months", () => {
  expect(weekdayName(1, "long", "en-GB")).toBe("Monday");
  expect(weekdayName(0, "short", "en-GB")).toBe("Sun");
  expect(minuteLabel(9 * 60 + 5, "en-GB")).toBe("09:05");
  expect(minuteLabel(17 * 60, "en-US")).toBe("05:00 PM");
  expect(monthName({ year: 2026, month: 11 }, "en-GB")).toBe("November 2026");
});

it("reads the time of a field on the clocks of the zone, and writes one back", () => {
  const time = timeFromInput("2026-07-15T09:30", rome);
  expect(iso(time)).toBe("2026-07-15T07:30:00.000Z");
  expect(timeToInput(time ?? 0, rome)).toBe("2026-07-15T09:30");
  // Another zone, another moment.
  expect(iso(timeFromInput("2026-07-15T09:30", "America/New_York"))).toBe(
    "2026-07-15T13:30:00.000Z",
  );
});

it("says what keeps a time of the field from being the time of a post", () => {
  const now = Date.UTC(2026, 5, 1);
  expect(timeProblem(null, now)).toBe("Enter a date and a time.");
  expect(timeProblem(now, now)).toContain("has passed");
  expect(timeProblem(now + 1, now)).toBeNull();
  // The field takes a year of six digits, and a slip makes one of 2026.
  // The server would take the time, and the API could not say it.
  const slip = timeFromInput("20266-07-15T09:30", rome);
  expect(iso(slip)).toBe("+020266-07-15T07:30:00.000Z");
  expect(timeProblem(slip, now)).toContain("before the year 10000");
  // The last value of the field is the last minute of the year 9999 on
  // the clocks of the zone, which is in the year after where the zone is
  // behind UTC.
  expect(timeProblem(timeFromInput(lastTimeInput, rome), now)).toBeNull();
  expect(
    timeProblem(timeFromInput(lastTimeInput, "America/New_York"), now),
  ).toContain("before the year 10000");
});

it("refuses what is no date and time", () => {
  expect(timeFromInput("", rome)).toBeNull();
  expect(timeFromInput("2026-07-15", rome)).toBeNull();
  expect(timeFromInput("2026-02-31T09:30", rome)).toBeNull();
  expect(timeFromInput("2026-07-15T24:00", rome)).toBeNull();
  expect(minuteFromInput("09:60")).toBeNull();
  expect(minuteFromInput("23:59")).toBe(1439);
});

it("suggests the next full hour that is a quarter of an hour away or more", () => {
  const suggest = (now: string) =>
    timeToInput(suggestedTime(at(now), rome), rome);

  expect(suggest("2026-01-05T07:10:00Z")).toBe("2026-01-05T09:00");
  expect(suggest("2026-01-05T07:45:00Z")).toBe("2026-01-05T09:00");
  expect(suggest("2026-01-05T07:45:00.001Z")).toBe("2026-01-05T10:00");
  // Ten minutes before the hour is too soon for that hour.
  expect(suggest("2026-01-05T07:50:00Z")).toBe("2026-01-05T10:00");
  expect(suggest("2026-01-05T22:50:00Z")).toBe("2026-01-06T01:00");
});

it("suggests a time the dialog can still schedule when the clocks go back", () => {
  // It is the first 02:10 in Rome. The field reads 02:00 as the first
  // one, which has passed, even though the clocks will show it again.
  const now = at("2026-10-25T00:10:00Z");
  const value = timeToInput(suggestedTime(now, rome), rome);
  expect(value).toBe("2026-10-25T03:00");
  expect(iso(timeFromInput(value, rome))).toBe("2026-10-25T02:00:00.000Z");
});

it("suggests a whole hour when the clocks skip half an hour", () => {
  // At 01:10 on Lord Howe Island, the next whole hour is 03:00.
  // The clocks go from 01:59 to 02:30.
  const zone = "Australia/Lord_Howe";
  const now = at("2026-10-03T14:40:00Z");
  expect(timeToInput(suggestedTime(now, zone), zone)).toBe("2026-10-04T03:00");
});

/** The times offered at `now`: their labels, and what the field shows. */
const offered = (now: string, zone: string) =>
  offeredTimes(at(now), zone, "en-GB").map(({ label, time }) => {
    const value = timeToInput(time, zone);
    // The field has to read the time as the one that was offered.
    expect(timeFromInput(value, zone)).toBe(time);
    return [label, value];
  });

it("offers a time in an hour, tomorrow morning and next Monday morning, on the clocks of the zone", () => {
  // A Wednesday, in the middle of a minute.
  expect(offered("2026-01-07T13:37:42.5Z", rome)).toEqual([
    ["In an hour", "2026-01-07T15:37"],
    ["Tomorrow, 09:00", "2026-01-08T09:00"],
    ["Mon 12 Jan, 09:00", "2026-01-12T09:00"],
  ]);
  // The same moment, where it is Thursday already.
  expect(offered("2026-01-07T13:37:42.5Z", "Pacific/Auckland")).toEqual([
    ["In an hour", "2026-01-08T03:37"],
    ["Tomorrow, 09:00", "2026-01-09T09:00"],
    ["Mon 12 Jan, 09:00", "2026-01-12T09:00"],
  ]);
});

it("offers the next day of the calendar as tomorrow in the middle of the night", () => {
  // 23:30 and 00:30 of one night, between a Wednesday and a Thursday.
  expect(offered("2026-01-07T22:30:00Z", rome).slice(0, 2)).toEqual([
    ["In an hour", "2026-01-08T00:30"],
    ["Tomorrow, 09:00", "2026-01-08T09:00"],
  ]);
  expect(offered("2026-01-07T23:30:00Z", rome).slice(0, 2)).toEqual([
    ["In an hour", "2026-01-08T01:30"],
    ["Tomorrow, 09:00", "2026-01-09T09:00"],
  ]);
});

it("offers the Monday of next week on a Monday, and Monday once on a Sunday", () => {
  // Before nine on a Monday: that morning is not next Monday.
  expect(offered("2026-01-05T06:00:00Z", rome)).toEqual([
    ["In an hour", "2026-01-05T08:00"],
    ["Tomorrow, 09:00", "2026-01-06T09:00"],
    ["Mon 12 Jan, 09:00", "2026-01-12T09:00"],
  ]);
  expect(offered("2026-01-11T12:00:00Z", rome)).toEqual([
    ["In an hour", "2026-01-11T14:00"],
    ["Tomorrow, 09:00", "2026-01-12T09:00"],
  ]);
});

it("offers 9:00 on the clocks when they are changed before it, and no hour that the field cannot say", () => {
  // The clocks of Rome go forward on Sunday 29 March: tomorrow at nine is
  // 23 hours after today at nine, and an hour from 01:30 is 03:30.
  const [, tomorrow, monday] = offeredTimes(at("2026-03-28T08:00:00Z"), rome);
  expect(iso(tomorrow?.time ?? null)).toBe("2026-03-29T07:00:00.000Z");
  expect(iso(monday?.time ?? null)).toBe("2026-03-30T07:00:00.000Z");
  expect(offered("2026-03-29T00:30:00Z", rome)[0]).toEqual([
    "In an hour",
    "2026-03-29T03:30",
  ]);
  // They go back on Sunday 25 October. An hour from the first 02:30 is the
  // second, which the field reads as the first. From the second on, the
  // hour can be said again.
  expect(offered("2026-10-25T00:30:00Z", rome)).toEqual([
    ["Tomorrow, 09:00", "2026-10-26T09:00"],
  ]);
  expect(offered("2026-10-25T01:30:00Z", rome)[0]).toEqual([
    "In an hour",
    "2026-10-25T03:30",
  ]);
  // Half an hour is shown twice on Lord Howe Island: an hour from 01:15 is
  // the second 01:45.
  expect(offered("2026-04-04T14:15:00Z", "Australia/Lord_Howe")[0]).toEqual([
    "Tomorrow, 09:00",
    "2026-04-06T09:00",
  ]);
});

it("begins to schedule a draft for a day with the first posting time of the weekday that is still to come, or else 9:00", () => {
  // Wednesday 14 January 2026.
  const wednesdays = [7 * 60 + 30, 18 * 60].map((minute) => ({
    id: id(),
    weekday: 3,
    minute,
  }));
  const meant = (day: string, now: string, slots = wednesdays, zone = rome) => {
    const said = meantFor(day, at(now), { timeZone: zone, slots }, "en-GB");
    const time = said?.time ?? null;
    return said && [said.name, time === null ? null : timeToInput(time, zone)];
  };
  const day = "Wednesday 14 January";
  expect(meant("2026-01-14", "2026-01-07T12:00Z")).toEqual([
    day,
    "2026-01-14T07:30",
  ]);
  // On the day itself: 9:00 is still to come, and does not take the place
  // of the posting time in the evening, which is over as well at last.
  expect(meant("2026-01-14", "2026-01-14T07:00Z")).toEqual([
    day,
    "2026-01-14T18:00",
  ]);
  expect(meant("2026-01-14", "2026-01-14T17:00Z")).toEqual([day, null]);
  // Another weekday, and a workspace without posting times.
  for (const slots of [wednesdays, []]) {
    expect(meant("2026-01-15", "2026-01-07T12:00Z", slots)).toEqual([
      "Thursday 15 January",
      "2026-01-15T09:00",
    ]);
  }
  // The clocks are put forward at 2:00 on 29 March, and show no 2:30.
  const skipped = [{ id: id(), weekday: 0, minute: 150 }];
  const then = "2026-03-01T12:00Z";
  expect(meant("2026-03-29", then, skipped)).toEqual([
    "Sunday 29 March",
    "2026-03-29T03:30",
  ]);
  // So a slot that is later in the list is the first.
  const both = [...skipped, { id: id(), weekday: 0, minute: 180 }];
  expect(meant("2026-03-29", then, both)?.[1]).toBe("2026-03-29T03:00");
  // The year is said where it is not this one.
  expect(meant("2027-01-14", then)?.[0]).toBe("Thursday, 14 January 2027");
  // Over in Auckland, where it is the 15th, and not in Rome.
  expect(meant("2026-01-14", "2026-01-14T12:00Z")?.[0]).toBe(day);
  expect(
    meant("2026-01-14", "2026-01-14T12:00Z", [], "Pacific/Auckland"),
  ).toBeNull();
});

it("fills in what an offered time means when it is pressed, not when it was shown", () => {
  /** What the field shows for each time offered at `shown`, pressed later. */
  const pressed = (shown: string, now: string) =>
    offeredTimes(at(shown), rome, "en-GB").map((offer) => [
      offer.label,
      timeToInput(timeWhenPressed(offer, at(now), rome, "en-GB"), rome),
    ]);

  // 23:59:50 of a Wednesday, and 15 seconds later.
  expect(pressed("2026-01-07T22:59:50Z", "2026-01-07T23:00:05Z")).toEqual([
    ["In an hour", "2026-01-08T01:00"],
    ["Tomorrow, 09:00", "2026-01-09T09:00"],
    ["Mon 12 Jan, 09:00", "2026-01-12T09:00"],
  ]);
  // From a Saturday to a Sunday, on which Monday is offered as tomorrow
  // alone: the button that is still there has a date, and keeps to it.
  expect(pressed("2026-01-10T22:59:50Z", "2026-01-10T23:00:05Z")).toEqual([
    ["In an hour", "2026-01-11T01:00"],
    ["Tomorrow, 09:00", "2026-01-12T09:00"],
    ["Mon 12 Jan, 09:00", "2026-01-12T09:00"],
  ]);
});

it("lays a month out in whole weeks, Monday first", () => {
  // November 2026 begins on a Sunday and ends on a Monday: six weeks.
  const weeks = weeksOf({ year: 2026, month: 11 });

  expect(weeks).toHaveLength(6);
  expect(weeks[0]?.map(({ key }) => key)).toEqual([
    "2026-10-26",
    "2026-10-27",
    "2026-10-28",
    "2026-10-29",
    "2026-10-30",
    "2026-10-31",
    "2026-11-01",
  ]);
  expect(weeks[0]?.map(({ inMonth }) => inMonth)).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
    true,
  ]);
  expect(weeks.at(-1)?.[0]).toMatchObject({ key: "2026-11-30", inMonth: true });
  // February 2027 begins on a Monday and has four weeks exactly.
  expect(weeksOf({ year: 2027, month: 2 })).toHaveLength(4);
});

it("turns the year when it moves through the months", () => {
  expect(addMonths({ year: 2026, month: 12 }, 1)).toEqual({
    year: 2027,
    month: 1,
  });
  expect(addMonths({ year: 2026, month: 1 }, -1)).toEqual({
    year: 2025,
    month: 12,
  });
});

it("reads the month that an address says, and none from anything else", () => {
  const march = { year: 2027, month: 3 };
  expect(monthToSearch(march)).toBe("2027-03");
  expect(monthFromSearch("2027-03")).toEqual(march);
  for (const other of [undefined, "", "2027-13", "2027-3", "0027-03", 2027]) {
    expect(monthFromSearch(other)).toBeUndefined();
  }
});

it("says where a post is that an address names and the queue does not have", () => {
  expect(elsewhere(post()).leadsTo).toBe("drafts");
  for (const status of ["sending", "sent", "error"] as const) {
    expect(elsewhere(post({ status })).leadsTo).toBe("sent");
  }
  // Deleted, and deleted but for its Undo: there is nowhere to go.
  const aside = post({ status: "scheduled", trashedAt: 1 });
  for (const gone of [undefined, aside]) {
    expect(elsewhere(gone)).toEqual({
      words: expect.stringContaining("is gone"),
    });
  }
});

it("gives a post of the calendar its day and what it is: scheduled, queued, held, or what became of it", () => {
  const ada = channel();
  const chosen = scheduledPost("Chosen", ada.id, { dueAt: 3000 });
  const queued = scheduledPost("Queued", ada.id, {
    mode: "queue",
    dueAt: 2000,
    queuePosition: 0,
  });
  const held = scheduledPost("Held", ada.id, { dueAt: 1000, heldAt: 1500 });
  // A post of a paused queue has no day.
  const waiting = scheduledPost("Waiting", ada.id, {
    mode: "queue",
    queuePosition: 1,
  });
  const draft = scheduledPost("Draft", ada.id, { status: "draft", mode: null });
  const sent = scheduledPost("Sent", ada.id, { status: "sent" });
  sent.target = { ...sent.target, status: "sent", queuedAt: 400, sentAt: 500 };
  const failed = scheduledPost("Failed", ada.id, { status: "error" });
  failed.target = { ...failed.target, status: "error", queuedAt: 600 };
  const tables = tablesOf({
    channel: [ada],
    ...tablesWith(chosen, queued, held, waiting, draft, sent, failed),
  });

  expect(
    selectCalendar(tables, { year: 1970, month: 1 }).map(
      ({ title, kind, time }) => [title, kind, time],
    ),
  ).toEqual([
    // At the time it was sent, and not asked for.
    ["Sent", "sent", 500],
    ["Failed", "failed", 600],
    ["Held", "held", 1000],
    ["Queued", "queued", 2000],
    ["Chosen", "scheduled", 3000],
  ]);
});

it("has the posts of every day that the month is shown with, in the first zone to begin a day and the last", () => {
  const ada = channel();
  // Begins on a Sunday: no month is shown with more days before it.
  const month = { year: 2026, month: 11 };
  const days = weeksOf(month).flat();
  expect([days[0]?.key, days.at(-1)?.key]).toEqual([
    "2026-10-26",
    "2026-12-06",
  ]);
  for (const [zone, hours] of [
    ["Pacific/Kiritimati", 14],
    ["Pacific/Pago_Pago", -11],
  ] as const) {
    const midnight = (month: number, day: number) =>
      Date.UTC(2026, month - 1, day) - hours * 60 * 60_000;
    const tables = tablesOf({
      channel: [ada],
      ...tablesWith(
        scheduledPost("First", ada.id, { dueAt: midnight(10, 26) }),
        scheduledPost("Last", ada.id, { dueAt: midnight(12, 7) - 1 }),
        scheduledPost("Months before", ada.id, { dueAt: midnight(7, 1) }),
      ),
    });
    const shown = entriesByDay(selectCalendar(tables, month), zone);
    expect([...shown].map(([day, of]) => [day, of[0]?.title])).toEqual([
      ["2026-10-26", "First"],
      ["2026-12-06", "Last"],
    ]);
  }
});

it("puts a post of the calendar on its day in the zone of the workspace", () => {
  const entry = {
    id: id(),
    // Half past midnight on 6 January in Rome, still the 5th in UTC.
    time: at("2026-01-05T23:30:00Z"),
    kind: "scheduled" as const,
    title: "Late",
    versions: 1,
  };

  expect([...entriesByDay([entry], rome).keys()]).toEqual(["2026-01-06"]);
  expect([...entriesByDay([entry], "UTC").keys()]).toEqual(["2026-01-05"]);
});

it("says that no other post can be scheduled in the words of the server, and does not count one that was put aside", () => {
  const rows = Array.from({ length: maxScheduled }, () =>
    post({ status: "scheduled", mode: "custom", dueAt: 5000 }),
  );
  const [first, ...rest] = rows;
  if (!first) throw new Error("No posts");
  expect(
    noRoom(tablesOf({ post: [{ ...first, trashedAt: 10 }, ...rest] })),
  ).toBeNull();

  const draft = post();
  const full = tablesOf({ post: [...rows, draft] });
  const refusal = () =>
    applyMutation(
      {
        now: 10,
        get: (table, id) => full[table].get(id),
        find: (table, column, value) =>
          [...full[table].values()].filter((row) => row[column] === value),
        put: () => {},
        delete: () => {},
      },
      "post.schedule",
      { id: draft.id, dueAt: 5000 },
      "client",
    );
  const words = noRoom(full);
  expect(words).not.toBeNull();
  // The words of a refusal have no full stop, which its notice adds.
  expect(refusal).toThrow(words?.slice(0, -1));
});

it("says how many posts of the queue have another time once a posting time is gone", () => {
  const to = channel();
  const queued = (dueAt: number | null) =>
    scheduledPost("Queued", to.id, { mode: "queue", dueAt });
  const slot = { id: id(), weekday: 1, minute: 540 };
  const [first, second] = [queued(1000), queued(2000)];
  // A post with a time of its own is none of the queue's.
  const custom = scheduledPost("Custom", to.id, { dueAt: 5 });
  const before = tablesOf({
    ...tablesWith(first, second, custom),
    schedule_slot: [slot],
  });
  /** The tables after a change that gave the two these times. */
  const after = (times: (number | null)[], slots = [slot]) => {
    const [one = null, two = null] = times;
    return tablesOf({
      ...tablesWith(
        { ...first, post: { ...first.post, dueAt: one } },
        { ...second, post: { ...second.post, dueAt: two } },
        custom,
      ),
      schedule_slot: slots,
    });
  };
  expect(movedNote(before, after([1000, 2000]))).toBeUndefined();
  expect(movedNote(before, after([1000, 3000]))).toBe(
    "1 post in the queue has another time now.",
  );
  expect(movedNote(before, after([2000, 3000]))).toBe(
    "2 posts in the queue have another time now.",
  );
  expect(movedNote(before, after([null, null], []))).toBe(
    "The queue has no posting times now, so 2 posts in it have no time.",
  );
});
