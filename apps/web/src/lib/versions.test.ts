import type { Tables } from "@pigy/core";
import { describe, expect, it } from "vitest";
import { inboxWords, selectInbox } from "@/lib/inbox";
import { selectPartImages } from "@/lib/media";
import { selectCalendar, selectQueue } from "@/lib/queue";
import {
  channel,
  media,
  part,
  partMedia,
  post,
  tablesOf,
  target,
} from "@/lib/rows.test-support";
import { selectSent } from "@/lib/sent";
import { versionsOf } from "@/lib/versions";

const ada = channel({ handle: "@ada@mastodon.example" });
const bluesky = channel({ network: "bluesky", handle: "@ada.bsky.test" });
const linkedin = channel({ network: "linkedin", handle: "Ada Lovelace" });
const channels = [ada, bluesky, linkedin];

/** A post to three accounts, in this order. */
function postTo() {
  const row = post({ status: "scheduled", mode: "custom", dueAt: 1000 });
  const targets = channels.map(({ id }) => target(row.id, id));
  const [toAda, toBluesky, toLinkedIn] = targets;
  if (!toAda || !toBluesky || !toLinkedIn) throw new Error("Three accounts");
  return { row, targets, toAda, toBluesky, toLinkedIn };
}

type Made = ReturnType<typeof part>;

/** The versions as the words of their parts and the targets that get them. */
const said = (
  parts: Made[],
  targets: { id: string }[],
  images = selectPartImages(tablesOf({})),
) =>
  versionsOf(parts, targets, images).map(({ parts, to }) => ({
    text: parts.map(({ text }) => text),
    to,
  }));

describe("versionsOf", () => {
  it("has the post's own first when an account gets it, and leaves it out when none does", () => {
    const { row, targets, toAda, toBluesky, toLinkedIn } = postTo();
    const own = part(row.id, { text: "Hold until Tuesday" });
    const forAda = [
      part(row.id, { targetId: toAda.id, text: "Two", position: 1 }),
      part(row.id, { targetId: toAda.id, text: "One" }),
    ];
    const forBluesky = part(row.id, { targetId: toBluesky.id, text: "Out" });
    const forLinkedIn = part(row.id, { targetId: toLinkedIn.id, text: "New" });

    expect(said([own], targets)).toEqual([{ text: [own.text], to: targets }]);
    // Ada comes first among the accounts, and the post's own before that.
    expect(said([...forAda, own], targets)).toEqual([
      { text: [own.text], to: [toBluesky, toLinkedIn] },
      { text: ["One", "Two"], to: [toAda] },
    ]);
    expect(said([own, forLinkedIn, forBluesky, ...forAda], targets)).toEqual([
      { text: ["One", "Two"], to: [toAda] },
      { text: ["Out"], to: [toBluesky] },
      { text: ["New"], to: [toLinkedIn] },
    ]);
    // It goes nowhere: there is only its own text to call it by.
    expect(said([own], [])).toEqual([{ text: [own.text], to: [] }]);
  });

  it("puts accounts together that get the same words, pictures and descriptions, and no others", () => {
    const { row, targets, toAda, toBluesky, toLinkedIn } = postTo();
    // "Customize" begins with the post's text and images: one that nobody
    // has changed is no other version.
    const own = part(row.id);
    const copy = part(row.id, { targetId: toAda.id });
    const other = part(row.id, { targetId: toBluesky.id });
    const [red, blue] = [media(), media()];
    const versions = (...attached: ReturnType<typeof partMedia>[]) =>
      said(
        [own, copy, other],
        targets,
        selectPartImages(
          tablesOf({ media: [red, blue], part_media: attached }),
        ),
      ).map(({ to }) => to);

    expect(versions()).toEqual([[toLinkedIn, toAda, toBluesky]]);
    const attached = [own, copy].map(({ id }) => partMedia(id, red.id));
    expect(versions(...attached, partMedia(other.id, red.id))).toHaveLength(1);
    for (const different of [
      partMedia(other.id, blue.id),
      partMedia(other.id, red.id, { alt: "The red line" }),
    ]) {
      expect(versions(...attached, different)).toEqual([
        [toLinkedIn, toAda],
        [toBluesky],
      ]);
    }
  });
});

it("shows a post on every screen by what goes out, and not by a text that no account gets", () => {
  const { row, targets, toAda, toBluesky, toLinkedIn } = postTo();
  const failed = post({ status: "error" });
  const parts = (postId: string, [a, b, c]: (string | undefined)[]) => [
    part(postId, { text: "Hold until Tuesday, embargo" }),
    part(postId, { targetId: a ?? "", text: "Announcement\nfor Mastodon" }),
    part(postId, { targetId: b ?? "", text: "Announcement for Bluesky" }),
    part(postId, { targetId: c ?? "", text: "Announcement for Bluesky" }),
  ];
  const went = channels.map(({ id }) =>
    target(failed.id, id, { status: "error", queuedAt: 500 }),
  );
  const file = media();
  const post_part = [
    ...parts(row.id, [toAda.id, toBluesky.id, toLinkedIn.id]),
    ...parts(
      failed.id,
      went.map(({ id }) => id),
    ),
  ];
  const tables = tablesOf({
    channel: channels,
    post: [row, failed],
    post_part,
    post_target: [...targets, ...went],
    media: [file],
    // An image in the text that nobody gets, and one that went to Ada.
    part_media: [
      partMedia(post_part[4]?.id ?? "", file.id, { alt: "Of nobody" }),
      partMedia(post_part[5]?.id ?? "", file.id, { alt: "Of Ada" }),
    ],
    notification: [
      {
        id: failed.id,
        kind: "post_failed",
        postId: failed.id,
        channelId: null,
        createdAt: 1000,
        readAt: null,
      },
    ],
  });

  const [queued] = selectQueue(tables);
  expect(queued).toMatchObject({
    title: "Announcement",
    snippet: "for Mastodon",
  });
  expect(
    queued?.versions.map(({ to }) => to.map(({ channel }) => channel)),
  ).toEqual([[ada], [bluesky, linkedin]]);
  expect(selectCalendar(tables, { year: 1970, month: 1 })).toMatchObject([
    { title: "Announcement", versions: 2 },
    { title: "Announcement", versions: 2 },
  ]);
  const [sent] = selectSent(tables);
  expect(sent).toMatchObject({
    title: "Announcement\nfor Mastodon",
    versions: 2,
  });
  expect(sent?.parts[0]?.attached.map(({ alt }) => alt)).toEqual(["Of Ada"]);
  // At each delivery, what differs from what the post is shown by.
  expect(
    sent?.targets.map(({ ownText }) => ownText?.map(({ text }) => text)),
  ).toEqual([
    undefined,
    ["Announcement for Bluesky"],
    ["Announcement for Bluesky"],
  ]);
  const told = (shown: Tables) =>
    selectInbox(shown).map((item) => inboxWords(item, 2000).detail);
  expect(told(tables)).toEqual(["Announcement\nfor Mastodon"]);
  // Where it went to Ada, the inbox tells of what did not go out.
  const [toMastodon] = went;
  if (!toMastodon) throw new Error("Three deliveries");
  const post_target = new Map(tables.post_target).set(toMastodon.id, {
    ...toMastodon,
    status: "sent",
  });
  expect(told({ ...tables, post_target })).toEqual([
    "Announcement for Bluesky",
  ]);
});
