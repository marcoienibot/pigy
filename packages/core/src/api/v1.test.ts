import { expect, it } from "vitest";
import { maxSlots } from "../sync/tables.ts";
import { createApiKeyRequestSchema, maxApiTime } from "./keys.ts";
import {
  apiPostSchema,
  apiTime,
  createPostRequestSchema,
  putPostingScheduleRequestSchema,
} from "./v1.ts";

const timeSchema = apiPostSchema.shape.createdAt;

it("says every time that a row can hold in the form that its answers promise", () => {
  expect(apiTime(0)).toBe("1970-01-01T00:00:00.000Z");
  expect(apiTime(maxApiTime)).toBe("9999-12-31T23:59:59.999Z");
  // A date writes the year after with six digits, which the schema of an
  // answer refuses: this is why a later time is said as the last one.
  expect(timeSchema.safeParse(new Date(maxApiTime + 1).toISOString())).toEqual(
    expect.objectContaining({ success: false }),
  );
  for (const late of [maxApiTime + 1, Date.UTC(20266, 0, 1), 8.64e15]) {
    expect(apiTime(late)).toBe("9999-12-31T23:59:59.999Z");
    expect(timeSchema.parse(apiTime(late))).toBe(apiTime(late));
  }
});

it("takes no time that it could not say, and none before 1970", () => {
  const post = (dueAt: string) =>
    createPostRequestSchema.safeParse({
      text: "Later",
      mode: "customScheduled",
      dueAt,
    }).success;
  expect(post("9999-12-31T23:59:59.999Z")).toBe(true);
  // The year 9999 where it is written, and the year after in UTC.
  expect(post("9999-12-31T23:59:59-01:00")).toBe(false);
  expect(post("+010000-01-01T00:00:00Z")).toBe(false);
  expect(post("1970-01-01T00:00:00Z")).toBe(true);
  // The year 1970 where it is written, and the year before in UTC, and the
  // other way round.
  expect(post("1970-01-01T00:30:00+01:00")).toBe(false);
  expect(post("1969-12-31T23:59:59-01:00")).toBe(true);

  const key = (expiresAt: number) =>
    createApiKeyRequestSchema.safeParse({
      name: "A script",
      scopes: ["posts:read"],
      expiresAt,
    }).success;
  expect(key(maxApiTime)).toBe(true);
  expect(key(maxApiTime + 1)).toBe(false);
});

it("counts the posting times of all days together", () => {
  /** The first `count` minutes of a day. */
  const times = (count: number) =>
    Array.from(
      { length: count },
      (_, minute) =>
        `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`,
    );
  const put = (monday: string[], tuesday: string[]) =>
    putPostingScheduleRequestSchema.safeParse({
      schedule: [
        { day: "mon", times: monday },
        { day: "tue", times: tuesday },
      ],
    });
  expect(put(times(maxSlots - 1), times(1)).success).toBe(true);
  // The workspace takes a time that a day has twice for one.
  expect(put(times(maxSlots - 1), ["09:00", "09:00"]).success).toBe(true);

  // Named as the list that all of them are in, and not as one day.
  expect(put(times(maxSlots - 1), times(2)).error?.issues).toEqual([
    expect.objectContaining({
      path: ["schedule"],
      message: `A queue has at most ${maxSlots} posting times`,
    }),
  ]);
});
