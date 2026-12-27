import { settingsId } from "@pigy/core";
import { expect, it, vi } from "vitest";
import { findPosts, postLabel, selectPostTexts } from "./find-posts.ts";
import { selectSchedule } from "./queue.ts";
import {
  id,
  part,
  partMedia,
  post,
  tablesOf,
  target,
} from "./rows.test-support.ts";
import { dayOf } from "./time.ts";

function draftWith(text: string) {
  const draft = post();
  return selectPostTexts(
    tablesOf({ post: [draft], post_part: [part(draft.id, { text })] }),
  );
}

function matches(text: string, search: string) {
  return findPosts(draftWith(text), search)
    .posts[0]?.snippet.filter((piece) => piece.match)
    .map((piece) => piece.text);
}

it.each([
  ["दिल", "दल"],
  ["ที่", "ท"],
  ["ガラス", "カラス"],
  ["мой", "мои"],
  ["мои", "мой"],
  ["≠", "="],
  ["=", "≠"],
])("keeps the letters and marks that distinguish %s from %s", (word, other) => {
  expect(matches(other, word)).toBeUndefined();
  expect(matches(word, word)).toEqual([word]);
});

it.each([
  ["κόσμος", "ΚΌΣ", "κόσ"],
  ["Straße", "STRASSE", "Straße"],
  ["Işık", "isik", "Işık"],
  ["don’t", "don't", "don’t"],
  ["Łódź", "lodz", "Łódź"],
  ["Tromsø", "tromso", "Tromsø"],
  ["Đà", "da", "Đà"],
  ["Cœur", "coeur", "Cœur"],
  ["Æble", "aeble", "Æble"],
])("finds %s by %s", (text, search, expected) => {
  expect(matches(text, search)).toEqual([expected]);
});

it.each([
  ["가🙂❤️", "가", "가"],
  ["カ\u3099ラス", "ガ", "カ\u3099"],
  ["커피 ferry ❤️❤️", "ferry", "ferry"],
  ["ß❤️", "s", "ß"],
  // As long as its folded text, and yet not letter for letter.
  ["ß a ❤️", "a", "a"],
  ["A 👩🏽‍🚀 waves", "👩", "👩🏽‍🚀"],
  ["가🙂❤️", "❤", "❤️"],
  ["cœur ❤️ et æble", "ae", "æ"],
  ["❤️\tææ\n\nはœß", "es", "œß"],
])("shows the whole letter in %s for %s", (text, search, expected) => {
  expect(matches(text, search)).toEqual([expected]);
});

it("keeps the emoji at both ends of a snippet whole", () => {
  const side = "a".repeat(23);
  const text = `longword🙂${side}ferry${side}👩🏽‍🚀longword`;
  const [found] = findPosts(draftWith(text), "ferry").posts;
  expect(found?.snippet.map(({ text }) => text).join("")).toBe(
    `…🙂${side}ferry${side}👩🏽‍🚀…`,
  );
});

it("does not fold a long post letter by letter to show a match at the end", () => {
  // No spaces, and an emoji that changes length before the match.
  const text = `❤️${"桟橋まで歩いた".repeat(200)}ferry`;
  const texts = draftWith(text);
  const normalize = vi.spyOn(String.prototype, "normalize");
  try {
    for (const word of ["ferr", "ferry"]) {
      const [found] = findPosts(texts, word).posts;
      expect(found?.snippet.find((piece) => piece.match)?.text).toBe(word);
    }
    expect(normalize.mock.calls.length).toBeLessThan(text.length);
  } finally {
    normalize.mockRestore();
  }
});

it("finds all the words, in any order, across parts, account texts and image descriptions", () => {
  const draft = post();
  const other = post();
  const first = part(draft.id, { text: "The ferry" });
  const reply = part(draft.id, { position: 1, text: "At dawn" });
  const own = part(draft.id, { targetId: id(), text: "Next to the Café" });
  const texts = selectPostTexts(
    tablesOf({
      post: [draft, other],
      post_part: [
        own,
        reply,
        first,
        part(other.id, { text: "The ferry at dawn" }),
      ],
      part_media: [partMedia(own.id, id(), { alt: "The blue boat" })],
    }),
  );
  const { posts } = findPosts(texts, " BLUE  cafe\nDAWN ferr ");
  expect(posts.map(({ post }) => post.id)).toEqual([draft.id]);
  expect(posts[0]?.snippet.map(({ text }) => text).join("")).toMatch(
    /ferry.*dawn.*Café.*blue boat/,
  );
  expect(findPosts(texts, "ferry dawn").posts).toHaveLength(2);
  expect(findPosts(texts, "café night").posts).toHaveLength(0);
  expect(findPosts(texts, "   ").posts).toHaveLength(0);
});

it("shows the words where they were written, also well past the title and after a combining accent", () => {
  const draft = post();
  const long = "Out on the water ".repeat(120);
  const texts = selectPostTexts(
    tablesOf({
      post: [draft],
      post_part: [
        part(draft.id, {
          text: `Title\n${long}Cafe\u0301 by the ferry. ${long}A harbour light.`,
        }),
      ],
    }),
  );
  const [found] = findPosts(texts, "light FÉRRY café").posts;
  const snippet = found?.snippet ?? [];
  expect(
    snippet.filter((piece) => piece.match).map((piece) => piece.text),
  ).toEqual(["Cafe\u0301", "ferry", "light"]);
  const shown = snippet.map((piece) => piece.text).join("");
  expect(shown).toContain("Cafe\u0301 by the ferry.");
  expect(shown).toContain("A harbour light.");
  expect(shown.length).toBeLessThan(140);
});

it("leaves out a post that was put aside, even while the device has all its parts", () => {
  const gone = post({
    status: "scheduled",
    mode: "custom",
    dueAt: 10,
    trashedAt: 5,
  });
  const texts = selectPostTexts(
    tablesOf({
      post: [gone],
      post_part: [part(gone.id, { text: "Last ferry" })],
    }),
  );
  expect(findPosts(texts, "ferry")).toEqual({ posts: [], more: false });
});

it("keeps the words with their local copy, even for the same ID in two workspaces", () => {
  const draft = post();
  const copy = (text: string) =>
    selectPostTexts(
      tablesOf({ post: [draft], post_part: [part(draft.id, { text })] }),
    );
  const sandbox = copy("The ferry");
  const live = copy("The train");
  expect(findPosts(sandbox, "ferry").posts).toHaveLength(1);
  expect(findPosts(live, "ferry").posts).toHaveLength(0);
  expect(findPosts(sandbox, "train").posts).toHaveLength(0);
});

it("lists the eight most recently changed posts once each, and says when there are more", () => {
  const rows = Array.from({ length: 9 }, (_, i) => post({ updatedAt: i + 1 }));
  const texts = selectPostTexts(
    tablesOf({
      post: rows,
      post_part: rows.map(({ id }, i) =>
        part(id, { text: i ? "Ferry to the island" : "Ferry home" }),
      ),
    }),
  );
  const { posts, more } = findPosts(texts, "ferry");
  expect(posts.map(({ post }) => post.updatedAt)).toEqual([
    9, 8, 7, 6, 5, 4, 3, 2,
  ]);
  expect(more).toBe(true);
  expect(findPosts(texts, "ferry island").more).toBe(false);
  expect(findPosts(texts, "home").posts[0]?.post).toBe(rows[0]);
});

it("names a slot and a chosen time on the clocks of the workspace, and the day of Sent on the device", () => {
  const schedule = selectSchedule(
    tablesOf({
      settings: [
        { id: settingsId, timeZone: "Europe/Rome", queuePaused: false },
      ],
    }),
  );
  const now = Date.parse("2030-12-31T12:00Z");
  // Still December on the device, already January in Rome.
  const time = Date.parse("2030-12-31T23:30Z");
  const label = (fields: Parameters<typeof post>[0]) =>
    postLabel(
      { post: post(fields), targets: [] },
      schedule,
      now,
      "UTC",
      "en-GB",
    );
  const due = { status: "scheduled", dueAt: time } as const;
  expect(label({ ...due, mode: "custom" })).toBe(
    "Scheduled · tomorrow, 00:30 (Europe/Rome)",
  );
  expect(label({ ...due, mode: "queue" })).toBe(
    "Queued · tomorrow, 00:30 (Europe/Rome)",
  );
  expect(label({ ...due, mode: "queue", dueAt: null })).toBe(
    "Queued · No posting time",
  );
  expect(label({ status: "sent", updatedAt: now })).toBe(
    `Sent · ${dayOf(now, now)}`,
  );
});

it.each([
  ["sent", "sent", "Sent"],
  ["error", "error", "Failed"],
  ["sent", "error", "Partly sent"],
  ["uncertain", "sent", "Unknown"],
] as const)(
  "uses the status and the first request date on Sent for %s and %s",
  (first, retry, label) => {
    const time = new Date(2030, 11, 31, 12).getTime();
    const later = time + 86_400_000;
    const sent = post({
      status: label === "Sent" ? "sent" : "error",
      updatedAt: later,
    });
    const tables = tablesOf({
      post: [sent],
      post_part: [part(sent.id)],
      post_target: [
        target(sent.id, id(), { status: retry, queuedAt: later }),
        target(sent.id, id(), { status: first, queuedAt: time }),
      ],
    });
    const [found] = findPosts(selectPostTexts(tables), "Hello").posts;
    if (!found) throw new Error("Missing post");
    expect(postLabel(found, selectSchedule(tables), later)).toBe(
      `${label} · ${dayOf(time, later)}`,
    );
  },
);
