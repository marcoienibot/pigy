import {
  applyMutation,
  maxOwnTextLength,
  maxPartTextLength,
  type Row,
  type TableName,
  type Tables,
  type Transaction,
} from "@pigy/core";
import { describe, expect, it } from "vitest";
import { contentToReuse, makeDraft } from "@/lib/copy-post";
import { imagesOf, selectPartImages } from "@/lib/media";
import {
  channel,
  media,
  part,
  partMedia,
  post,
  result,
  tablesOf,
  target,
} from "@/lib/rows.test-support";
import { versionsOf } from "@/lib/versions";

const ada = channel({ handle: "@ada@mastodon.example" });
const grace = channel({ handle: "@grace@mastodon.example" });
const bluesky = channel({ network: "bluesky", handle: "@ada.bsky.test" });

/** Uses the post `id` again, as the Sent screen does, with the real mutators. */
function reuse(tables: Tables, id: string) {
  const { content, missing } = contentToReuse(tables, id);
  const copy = Object.fromEntries(
    Object.entries(tables).map(([name, rows]) => [
      name,
      new Map<string, unknown>(rows),
    ]),
  ) as unknown as { [Table in TableName]: Map<string, Row<Table>> };
  const tx: Transaction = {
    now: 5000,
    get: (table, id) => copy[table].get(id),
    find: (table, column, value) =>
      [...copy[table].values()].filter((row) => row[column] === value),
    put: (table, row) => copy[table].set(row.id, row),
    delete: (table, id) => copy[table].delete(id),
  };
  // One that a mutator refuses throws, and fails the test.
  const made = makeDraft(
    (name, args) => applyMutation(tx, name, args, "client"),
    content,
    tables.channel,
  );
  const targets = [...copy.post_target.values()].filter(
    ({ postId }) => postId === made,
  );
  const parts = [...copy.post_part.values()].filter(
    ({ postId }) => postId === made,
  );
  const images = selectPartImages(copy);
  const read = (parts: readonly { id: string; text: string }[]) =>
    parts.map(({ id, text }) => [
      text,
      ...imagesOf(images, id).map(({ alt, media }) => [media?.id, alt]),
    ]);
  return {
    missing,
    copy,
    post: copy.post.get(made),
    own: read(
      versionsOf(
        parts.filter(({ targetId }) => targetId === null),
        [],
        images,
      )[0].parts,
    ),
    accounts: targets.map(({ id, channelId, ...rest }) => ({
      channelId,
      rest,
      own: read(
        parts
          .filter(({ targetId }) => targetId === id)
          .sort((a, b) => a.position - b.position),
      ),
    })),
  };
}

describe("using a sent post again", () => {
  it("makes a draft with its parts, the texts of its accounts and their images, and nothing of how it went", () => {
    const sent = post({ status: "error", mode: "queue", dueAt: 900 });
    const [one, two] = [
      part(sent.id, { text: "One" }),
      part(sent.id, { text: "Two", position: 1 }),
    ];
    const toAda = target(sent.id, ada.id, { status: "sent", queuedAt: 1 });
    const toBluesky = target(sent.id, bluesky.id, {
      status: "error",
      error: "No",
      queuedAt: 1,
    });
    const forBluesky = part(sent.id, { targetId: toBluesky.id, text: "Short" });
    const [red, blue] = [media(), media()];
    const tables = tablesOf({
      channel: [bluesky, ada, grace],
      post: [sent],
      post_part: [forBluesky, two, one],
      post_target: [toBluesky, toAda],
      target_part_result: [result(toAda.id, one.id)],
      media: [red, blue],
      part_media: [
        partMedia(two.id, blue.id, { position: 1, alt: "The blue line" }),
        partMedia(two.id, red.id, { alt: "The red line" }),
        partMedia(forBluesky.id, red.id, { alt: "Red" }),
      ],
    });

    const {
      missing,
      copy,
      post: draft,
      own,
      accounts,
    } = reuse(tables, sent.id);
    expect(missing).toBeNull();
    // A draft like any other: no time, and nothing of the queue.
    expect(draft).toMatchObject({ status: "draft", mode: null, dueAt: null });
    expect(own).toEqual([
      ["One"],
      ["Two", [red.id, "The red line"], [blue.id, "The blue line"]],
    ]);
    const chosen = { status: "pending", error: null, queuedAt: null };
    expect(accounts).toEqual([
      { channelId: ada.id, own: [], rest: expect.objectContaining(chosen) },
      {
        channelId: bluesky.id,
        own: [["Short", [red.id, "Red"]]],
        rest: expect.objectContaining(chosen),
      },
    ]);
    // The old post is as it was, and no file was copied.
    expect(copy.post.get(sent.id)).toBe(sent);
    expect(copy.post_part.get(one.id)).toBe(one);
    expect(copy.post_target.get(toBluesky.id)).toBe(toBluesky);
    expect(copy.media.size).toBe(2);
    expect(copy.target_part_result.size).toBe(1);
  });

  it("leaves out what is gone, asks for nothing that the server would refuse, and says once what it was", () => {
    const sent = post({ status: "sent" });
    const own = part(sent.id, { text: "Hello" });
    const toAda = target(sent.id, ada.id, { status: "sent" });
    const toGone = target(sent.id, grace.id, { status: "sent" });
    const forAda = part(sent.id, { targetId: toAda.id, text: "For Ada" });
    const forGone = part(sent.id, { targetId: toGone.id, text: "For Grace" });
    const [kept, old, clip] = [
      media(),
      media({ originalGoneAt: 100 }),
      media({ kind: "video", originalGoneAt: 100 }),
    ];
    const said = (
      part_media: ReturnType<typeof partMedia>[],
      channels = [ada, grace],
    ) => {
      const {
        missing,
        own: text,
        accounts,
      } = reuse(
        tablesOf({
          channel: channels,
          post: [sent],
          post_part: [own, forAda, forGone],
          post_target: [toAda, toGone],
          media: [kept, old, clip],
          part_media,
        }),
        sent.id,
      );
      return { missing, text, to: accounts.map(({ channelId }) => channelId) };
    };
    const line = { alt: "The red\nline" };

    expect(
      said([
        partMedia(own.id, old.id, line),
        partMedia(own.id, kept.id, { position: 1 }),
        // The same file in the text of an account, where nobody described
        // it: it is said once, by the description that it has.
        partMedia(forAda.id, old.id),
      ]),
    ).toEqual({
      missing:
        "The image “The red line” is gone: pigy keeps a file for 30 days after its post went out.",
      text: [["Hello", [kept.id, ""]]],
      to: [ada.id, grace.id],
    });
    expect(
      said([partMedia(own.id, old.id), partMedia(forAda.id, clip.id, line)])
        .missing,
    ).toBe(
      "2 files (“The red line”) are gone: pigy keeps a file for 30 days after its post went out.",
    );
    // Somebody else's words stay together in the sentence.
    expect(
      said([partMedia(own.id, old.id, { alt: "!הקו האדום" })]).missing,
    ).toMatch(/^The image “\u2068!הקו האדום\u2069” is gone/);
    // Nothing is said of an image that only the text left out had.
    expect(said([partMedia(forGone.id, old.id)], [ada])).toEqual({
      missing:
        "An account that is no longer connected was left out, with the text that was written for it.",
      text: [["Hello"]],
      to: [ada.id],
    });
  });

  it("begins with what went out when no account is left of those that it was written for", () => {
    const sent = post({ status: "sent" });
    const toGone = target(sent.id, grace.id, { status: "sent" });
    const tables = tablesOf({
      post: [sent],
      post_part: [
        part(sent.id, { text: "Hold until Tuesday" }),
        part(sent.id, { targetId: toGone.id, text: "Out now" }),
      ],
      post_target: [toGone],
    });
    // The text that was written for the account is not lost with it.
    expect(reuse(tables, sent.id)).toMatchObject({
      own: [["Out now"]],
      accounts: [],
      missing:
        "An account that is no longer connected was left out. The draft has the text that Sent shows.",
    });

    const another = target(sent.id, ada.id, { status: "sent" });
    const forAda = part(sent.id, { targetId: another.id, text: "Out today" });
    const both = {
      ...tables,
      post_target: new Map(tables.post_target).set(another.id, another),
      post_part: new Map(tables.post_part).set(forAda.id, forAda),
    };
    expect(reuse(both, sent.id)).toMatchObject({
      own: [["Out now"]],
      missing:
        "2 accounts that are no longer connected were left out. The draft has the text that Sent shows.",
    });
  });

  it("copies a text of an account that is longer than one mutation carries", () => {
    const sent = post({ status: "sent" });
    const toAda = target(sent.id, ada.id, { status: "sent" });
    const count = Math.ceil(maxOwnTextLength / maxPartTextLength) + 1;
    const long = Array.from({ length: count }, (_, position) =>
      part(sent.id, {
        targetId: toAda.id,
        position,
        text: String(position % 10).repeat(maxPartTextLength),
      }),
    );
    const tables = tablesOf({
      channel: [ada],
      post: [sent],
      post_part: [part(sent.id), ...long],
      post_target: [toAda],
    });
    expect(reuse(tables, sent.id).accounts[0]?.own).toEqual(
      long.map(({ text }) => [text]),
    );
  });
});

it("asks nothing for an account that was disconnected before the Undo of a deleted draft", () => {
  const asked: unknown[] = [];
  const text = [{ id: "a", text: "Hello" }];
  makeDraft(
    (name, args) => asked.push([name, args]),
    {
      parts: text,
      accounts: [
        { channelId: grace.id, own: text },
        { channelId: ada.id, own: null },
      ],
      images: new Map(),
    },
    tablesOf({ channel: [ada] }).channel,
  );
  // The server would refuse the choice, and the person would be told.
  expect(asked).toEqual([
    ["post.create", expect.objectContaining({ text: "Hello" })],
    ["target.add", expect.objectContaining({ channelId: ada.id })],
  ]);
});
