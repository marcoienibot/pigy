import { describe, expect, it } from "vitest";
import { selectDrafts } from "@/lib/drafts";
import { inboxWords, selectInbox } from "@/lib/inbox";
import { type PartImage, selectPartImages } from "@/lib/media";
import { attachedName, nameOf, textsOf } from "@/lib/post-name";
import { selectCalendar, selectQueue } from "@/lib/queue";
import {
  channel,
  id,
  media,
  part,
  partMedia,
  post,
  tablesOf,
  target,
} from "@/lib/rows.test-support";
import { selectSent } from "@/lib/sent";

const attached = (
  alt = "",
  fields: Parameters<typeof media>[0] = {},
): PartImage => ({ id: id(), alt, media: media(fields) });
const video = { kind: "video", type: "video/mp4", duration: 4000 } as const;

describe("attachedName", () => {
  it("says what there is, how long a video plays, and the first description", () => {
    const names = [
      [],
      [attached()],
      [attached("The red line")],
      // The first image that has a description, in one line of it.
      [attached(" "), attached(" \nThe red line \nand below it")],
      [attached("The ferry", video)],
      [attached("", { ...video, duration: null })],
      // A thread can have a video in each part, and images in others.
      [attached("", video), attached("The ferry", video)],
      [attached("", video), attached("The red line"), attached()],
      // Attached to a file whose row is gone.
      [{ id: id(), alt: "The red line", media: undefined }],
      // Words from right to left, kept apart from the ones before them.
      [attached("!הקו האדום")],
    ].map(attachedName);
    expect(names).toEqual([
      "",
      "Image",
      "Image · The red line",
      "2 images · The red line",
      "Video · 0:04 · The ferry",
      "Video",
      "2 videos · The ferry",
      "2 images and 1 video · The red line",
      "Image · The red line",
      "Image · \u2068!הקו האדום\u2069",
    ]);
  });
});

describe("nameOf", () => {
  it("goes by words before images, and by the post's own text before those of accounts", () => {
    const draft = post();
    const to = target(draft.id, id());
    const own = [part(draft.id, { text: " " })];
    const forAccount = [
      part(draft.id, { targetId: to.id, text: "For\nAda", position: 1 }),
      part(draft.id, { targetId: to.id, text: "" }),
    ];
    const file = media();
    const name = (
      parts: ReturnType<typeof part>[],
      ...images: ReturnType<typeof partMedia>[]
    ) =>
      nameOf(
        textsOf(
          parts,
          selectPartImages(tablesOf({ media: [file], part_media: images })),
        ),
      );
    const [first] = own;
    const [, second] = forAccount;
    if (!first || !second) throw new Error("Both texts have parts");
    const image = partMedia(first.id, file.id);

    expect(name(own)).toEqual({ title: "", inWords: false });
    expect(name([...forAccount, ...own], image)).toEqual({
      title: "For\nAda",
      inWords: true,
    });
    // Not counted twice for an account that got a copy of the post's.
    expect(
      name([first, second], image, partMedia(second.id, file.id)).title,
    ).toBe("Image");
  });
});

it("tells posts apart by their images on every screen, also once a description has changed", () => {
  const ada = channel();
  const file = media();
  const rowsOf = (fields: Parameters<typeof post>[0]) => {
    const row = post(fields);
    return { post: row, part: part(row.id, { text: "" }) };
  };
  const draft = rowsOf({});
  const queued = rowsOf({
    status: "scheduled",
    mode: "queue",
    queuePosition: 0,
    dueAt: 1000,
  });
  const failed = rowsOf({ status: "error" });
  const all = [draft, queued, failed];
  const tables = (alt: string) =>
    tablesOf({
      channel: [ada],
      media: [file],
      post: all.map((one) => one.post),
      post_part: all.map((one) => one.part),
      part_media: all.map((one) => partMedia(one.part.id, file.id, { alt })),
      post_target: [
        target(queued.post.id, ada.id),
        target(failed.post.id, ada.id, { status: "error", queuedAt: 500 }),
      ],
      notification: [
        {
          id: failed.post.id,
          kind: "post_failed",
          postId: failed.post.id,
          channelId: null,
          createdAt: 1000,
          readAt: null,
        },
      ],
    });
  // The rows of the posts are the same objects in both: the drafts and the
  // Sent screen hand out what they made of a post before by its row.
  for (const alt of ["The red line", "The blue line"]) {
    const name = `Image · ${alt}`;
    const now = tables(alt);
    expect(selectDrafts(now)[0]).toMatchObject({ title: name, snippet: "" });
    expect(selectQueue(now)[0]).toMatchObject({ title: name, snippet: "" });
    expect(
      selectCalendar(now, { year: 1970, month: 1 }).map(({ title }) => title),
    ).toEqual([name, name]);
    expect(selectSent(now)[0]).toMatchObject({ title: name, inWords: false });
    expect(
      selectInbox(now).map((item) => inboxWords(item, 2000).detail),
    ).toEqual([name]);
  }
});
