import type { Row } from "@pigy/core";
import { describe, expect, it } from "vitest";
import {
  channel,
  media,
  metric,
  part,
  partMedia,
  post,
  result,
  tablesOf,
  target,
} from "@/lib/rows.test-support";
import {
  canDelete,
  compactCount,
  ownTextHeading,
  partsJoined,
  postStatusWords,
  postTimeWord,
  publishedPosts,
  type SentTarget,
  selectSent,
  serverHas,
  statsOf,
  takesLong,
  targetExplanation,
  totalOf,
} from "@/lib/sent";

const ada = channel({ handle: "@ada@mastodon.example" });
const grace = channel({ handle: "@grace@mastodon.example" });
const bluesky = channel({ network: "bluesky", handle: "@ada.bsky.test" });

describe("selectSent", () => {
  it("lists what was published, the one published last first, and no draft", () => {
    const draft = post();
    const older = post({ status: "sent", updatedAt: 900 });
    const newer = post({ status: "sending", updatedAt: 100 });
    const sent = selectSent(
      tablesOf({
        post: [draft, older, newer],
        post_part: [part(draft.id), part(older.id), part(newer.id)],
        channel: [ada],
        post_target: [
          target(draft.id, ada.id),
          target(older.id, ada.id, { status: "sent", queuedAt: 10 }),
          target(newer.id, ada.id, { status: "queued", queuedAt: 20 }),
        ],
      }),
    );
    // By when they were published, not by when they last changed: a
    // delivery that ends changes its post, which would move it up.
    expect(sent.map(({ id }) => id)).toEqual([newer.id, older.id]);
  });

  it("counts a post from the first of its targets, which a retry of another does not move", () => {
    const first = post({ status: "sending" });
    const second = post({ status: "sent" });
    const sent = selectSent(
      tablesOf({
        post: [first, second],
        post_part: [part(first.id), part(second.id)],
        channel: [ada, grace],
        post_target: [
          target(first.id, ada.id, { status: "sent", queuedAt: 10 }),
          // Tried again later than the second post was published.
          target(first.id, grace.id, { status: "queued", queuedAt: 50 }),
          target(second.id, ada.id, { status: "sent", queuedAt: 20 }),
        ],
      }),
    );
    expect(sent.map(({ id, publishedAt }) => [id, publishedAt])).toEqual([
      [second.id, 20],
      [first.id, 10],
    ]);
  });

  it("lists the targets in the order of their channels, a disconnected one last and not to be tried again", () => {
    const published = post({ status: "error" });
    const gone = target(published.id, "01900000-0000-7000-8000-0000000fffff", {
      status: "error",
      error: "The account was disconnected before the post was sent.",
      queuedAt: 1,
    });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [grace, bluesky, ada],
        post_target: [
          gone,
          target(published.id, grace.id, { status: "error", queuedAt: 1 }),
          target(published.id, ada.id, { status: "sent", queuedAt: 1 }),
          target(published.id, bluesky.id, {
            status: "uncertain",
            queuedAt: 1,
          }),
        ],
      }),
    );
    // By network as the Channels screen lists them, Mastodon first, and by
    // handle within a network. A delivery that was sent has nothing to try
    // again.
    expect(
      item?.targets.map((one) => [one.channel?.handle ?? null, one.canRetry]),
    ).toEqual([
      ["@ada@mastodon.example", false],
      ["@grace@mastodon.example", true],
      ["@ada.bsky.test", true],
      [null, false],
    ]);
  });

  it("does not offer to try again for an account that needs connecting again", () => {
    const broken = channel({ status: "needs_reconnect" });
    const published = post({ status: "error" });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [broken],
        post_target: [
          target(published.id, broken.id, { status: "error", queuedAt: 1 }),
        ],
      }),
    );
    // It would fail at once, without asking the network: what is offered
    // is to connect the account again.
    expect(item?.targets[0]).toMatchObject({
      canRetry: false,
      reconnect: true,
    });
  });

  it("asks to connect an account again only for a delivery that failed", () => {
    const broken = channel({ status: "needs_reconnect" });
    const published = post({ status: "error" });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [broken, grace],
        post_target: [
          // Sent before the account broke: nothing is left to try.
          target(published.id, broken.id, { status: "sent", queuedAt: 1 }),
          // Failed for another reason, at an account that works.
          target(published.id, grace.id, { status: "error", queuedAt: 1 }),
        ],
      }),
    );
    expect(item?.targets.map((one) => one.reconnect)).toEqual([false, false]);
  });

  it("hands out the same post for the same rows, and another when anything that it shows has changed", () => {
    const sent = post({ status: "sent" });
    const text = part(sent.id);
    const image = media();
    const delivery = target(sent.id, ada.id, { status: "sent", queuedAt: 1 });
    const rows = {
      post: [sent],
      post_part: [text],
      channel: [ada],
      post_target: [delivery],
      target_part_result: [result(delivery.id, text.id)],
      metric: [metric(delivery.id)],
      media: [image],
      part_media: [partMedia(text.id, image.id)],
    };
    const select = (changed: Parameters<typeof tablesOf>[0] = {}) =>
      selectSent(tablesOf({ ...rows, ...changed })).find(
        ({ id }) => id === sent.id,
      );
    const before = select();
    // A draft that is typed in elsewhere: the list goes by this to render
    // no item for it.
    const draft = post();
    expect(
      select({ post: [draft, sent], post_part: [part(draft.id), text] }),
    ).toBe(before);
    // Another account, which comes before the one that the post went to.
    const other = channel({ handle: "@aaa@mastodon.example" });
    expect(select({ channel: [other, ada] })).toBe(before);
    // Each of these leaves the row of the post as it was.
    const changes: Parameters<typeof tablesOf>[0][] = [
      { post_part: [{ ...text, text: "Hello!" }] },
      { channel: [{ ...ada, status: "needs_reconnect" }] },
      { channel: [] },
      { post_target: [{ ...delivery, sentAt: 2 }] },
      { post_target: [delivery, target(sent.id, grace.id)] },
      { target_part_result: [] },
      { metric: [metric(delivery.id, { likes: 1 })] },
      { media: [{ ...image, originalGoneAt: 2 }] },
      { part_media: [partMedia(text.id, image.id, { alt: "A boat" })] },
      { part_media: [] },
    ];
    for (const changed of changes) {
      // From the rows as they were each time: what is kept of a post is
      // what was made of it last.
      const before = select();
      const after = select(changed);
      expect(after, JSON.stringify(changed)).not.toEqual(before);
    }
  });

  it("has the images of the post's own text in the order of its parts", () => {
    const sent = post({ status: "sent" });
    const [one, two] = [part(sent.id), part(sent.id, { position: 1 })];
    const [first, second] = [media(), media()];
    const [item] = selectSent(
      tablesOf({
        post: [sent],
        post_part: [two, one],
        media: [first, second],
        part_media: [partMedia(two.id, second.id), partMedia(one.id, first.id)],
      }),
    );
    expect(
      item?.parts.map(({ attached }) => attached.map(({ media }) => media)),
    ).toEqual([[first], [second]]);
  });

  it("has the published parts of a thread in the order of the post", () => {
    const thread = post({ status: "sending" });
    const first = part(thread.id, { position: 0, text: "One" });
    const second = part(thread.id, { position: 1, text: "Two" });
    const delivery = target(thread.id, ada.id, {
      status: "sending",
      queuedAt: 1,
    });
    const [item] = selectSent(
      tablesOf({
        post: [thread],
        post_part: [second, first],
        channel: [ada],
        post_target: [delivery],
        target_part_result: [
          result(delivery.id, second.id, { remoteId: "2" }),
          result(delivery.id, first.id, { remoteId: "1" }),
          // Of a part that the post no longer has: nowhere to show it.
          result(delivery.id, "01900000-0000-7000-8000-0000000eeeee", {
            remoteId: "3",
          }),
        ],
      }),
    );
    expect(item?.parts.map(({ text }) => text)).toEqual(["One", "Two"]);
    expect(item?.targets[0]?.published.map(({ remoteId }) => remoteId)).toEqual(
      ["1", "2"],
    );
  });

  it("shows for an account with a text of its own what went there, and its results in the order of that text", () => {
    const published = post({ status: "sent" });
    const own = part(published.id, { text: "The post" });
    const customized = target(published.id, ada.id, {
      status: "sent",
      queuedAt: 1,
    });
    const other = channel({ handle: "@grace@mastodon.example" });
    const follows = target(published.id, other.id, {
      status: "sent",
      queuedAt: 1,
    });
    // A thread of its own for one account, of another length than the
    // post.
    const first = part(published.id, {
      targetId: customized.id,
      position: 0,
      text: "For Ada, one",
    });
    const second = part(published.id, {
      targetId: customized.id,
      position: 1,
      text: "For Ada, two",
    });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [second, own, first],
        channel: [ada, other],
        post_target: [customized, follows],
        target_part_result: [
          result(customized.id, second.id, { remoteId: "2" }),
          result(customized.id, first.id, { remoteId: "1" }),
          result(follows.id, own.id, { remoteId: "3" }),
        ],
      }),
    );
    // The text of the post is its own, without what was written for Ada.
    expect(item?.parts.map(({ text }) => text)).toEqual(["The post"]);
    const [toAda, toGrace] = item?.targets ?? [];
    expect(toAda?.ownText?.map(({ text }) => text)).toEqual([
      "For Ada, one",
      "For Ada, two",
    ]);
    expect(toAda?.published.map(({ remoteId }) => remoteId)).toEqual([
      "1",
      "2",
    ]);
    expect(toGrace?.ownText).toBeNull();
    expect(toGrace?.published.map(({ remoteId }) => remoteId)).toEqual(["3"]);
    // It is called by its own text, which somebody got.
    expect(item?.title).toBe("The post");
  });

  it("calls a post whose own text is empty by the text that an account got", () => {
    const ada = channel();
    const published = post({ status: "sent" });
    const customized = target(published.id, ada.id, { status: "sent" });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        channel: [ada],
        post_target: [customized],
        post_part: [
          // Every account had a text of its own, so the post's own could
          // stay empty: it went nowhere.
          part(published.id, { text: "" }),
          part(published.id, { targetId: customized.id, text: " " }),
          part(published.id, {
            targetId: customized.id,
            position: 1,
            text: "For Ada",
          }),
        ],
      }),
    );
    expect(item?.title).toBe("For Ada");
  });
});

describe("postStatusWords", () => {
  const of = (status: "sending" | "sent" | "error", targets: string[]) => {
    const published = post({ status });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [ada, grace],
        post_target: targets.map((targetStatus, index) =>
          target(published.id, index === 0 ? ada.id : grace.id, {
            status: targetStatus as "sent",
            queuedAt: 1,
          }),
        ),
      }),
    );
    if (!item) throw new Error("The post is not listed");
    return item;
  };

  it("says that a post arrived in part when some of its targets did", () => {
    expect(postStatusWords(of("error", ["sent", "error"])).label).toBe(
      "Partly sent",
    );
    expect(postStatusWords(of("error", ["uncertain", "error"])).label).toBe(
      "Failed",
    );
  });

  it("does not say that a post has failed whose only trouble is a delivery that nobody knows the end of", () => {
    expect(postStatusWords(of("error", ["uncertain"]))).toEqual({
      label: "Unknown",
      tone: "unsure",
    });
    // The other delivery arrived, and nothing is known to have failed.
    expect(postStatusWords(of("error", ["sent", "uncertain"])).label).toBe(
      "Unknown",
    );
  });

  it("says that a post was published only when something of it is known to be", () => {
    expect(postTimeWord(of("sent", ["sent"]))).toBe("Published");
    expect(postTimeWord(of("error", ["sent", "error"]))).toBe("Published");
    // Nothing of these is anywhere, as far as anybody knows.
    expect(postTimeWord(of("error", ["uncertain"]))).toBe("Tried");
    expect(postTimeWord(of("error", ["error"]))).toBe("Tried");
    expect(postTimeWord(of("sending", ["sending"]))).toBe("Started");
  });

  it("offers to delete a post once it has ended, and not while it is sent", () => {
    expect(canDelete(of("sending", ["sending"]))).toBe(false);
    expect(canDelete(of("error", ["error"]))).toBe(true);
    expect(canDelete(of("sent", ["sent"]))).toBe(true);
  });
});

describe("targetExplanation", () => {
  /** What the screen says under an unknown delivery to `to`. */
  const unknownTo = (
    to: ReturnType<typeof channel>,
    error: string | null = null,
  ) => {
    const published = post({ status: "error" });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [to],
        post_target: [
          target(published.id, to.id, {
            status: "uncertain",
            error,
            queuedAt: 1,
          }),
        ],
      }),
    );
    const [unknown] = item?.targets ?? [];
    return unknown ? targetExplanation(unknown) : null;
  };

  it("says of an unknown delivery to LinkedIn that LinkedIn gives pigy no way to look, which the other networks do", () => {
    const linkedin = channel({
      network: "linkedin",
      handle: "Ada Lovelace",
      limits: { network: "linkedin", maxCharacters: 3000 },
    });
    expect(unknownTo(linkedin)).toContain("LinkedIn gives it no way to look");
    // On Mastodon pigy looks itself when it can: a delivery is unknown
    // there only when something went wrong in pigy.
    expect(unknownTo(channel())).not.toContain("no way to look");
    expect(unknownTo(channel())).toContain("Look at the account first");
  });

  it("does not say again what the reason of an unknown delivery says already", () => {
    const linkedin = channel({
      network: "linkedin",
      handle: "Ada Lovelace",
      limits: { network: "linkedin", maxCharacters: 3000 },
    });
    // What the adapter for LinkedIn says when no answer came. It says
    // that pigy cannot tell, that LinkedIn gives it no way to look, and
    // to look at the account first.
    const reason =
      "LinkedIn did not answer, so pigy cannot tell whether the post is on LinkedIn, and LinkedIn gives it no way to look. Look at the account before you try again.";
    // Under it, only what it leaves out.
    expect(unknownTo(linkedin, reason)).toBe(
      "If the post is there, do not try again, or it may be posted twice.",
    );
    expect(unknownTo(channel(), "pigy lost track.")).toBe(
      "If the post is there, do not try again, or it is posted twice.",
    );
  });
});

describe("a delivery that waits", () => {
  const published = post({ status: "sending" });
  const row = target(published.id, ada.id, { status: "queued", queuedAt: 1 });
  const [item] = selectSent(
    tablesOf({
      post: [published],
      post_part: [part(published.id)],
      channel: [ada],
      post_target: [row],
    }),
  );
  const waiting = item?.targets[0];
  if (!waiting) throw new Error("The post has a delivery");

  it("waits its turn only once the server knows of it, and for a connection while there is none", () => {
    expect(targetExplanation(waiting, null)).toContain("Waits its turn");
    expect(targetExplanation(waiting, "offline")).toContain(
      "Waits for a connection",
    );
    // The connection can have broken after the request arrived.
    expect(targetExplanation(waiting, "offline")).toContain(
      "if it has not already",
    );
    // On its way to the server: a moment, in which neither is known to be
    // so.
    expect(targetExplanation(waiting, "sending")).toBeNull();
  });

  it("is known to the server only as the server's own rows have it", () => {
    const has = (...rows: Row<"post_target">[]) =>
      serverHas(waiting, tablesOf({ post_target: rows }));

    expect(has(row)).toBe(true);
    // Published or scheduled here, and tried again here: the server has the
    // draft, and the failure.
    expect(has({ ...row, status: "pending" })).toBe(false);
    expect(has({ ...row, status: "error" })).toBe(false);
    // The post itself has not left the device.
    expect(has()).toBe(false);
  });
});

describe("a delivery that is sending", () => {
  const minute = 60_000;

  it("says that it takes longer than usual once it does, and nothing before", () => {
    const published = post({ status: "sending" });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [ada],
        post_target: [
          target(published.id, ada.id, { status: "sending", queuedAt: 1 }),
        ],
      }),
    );
    const sending = item?.targets[0];
    if (!sending) throw new Error("The post has a delivery");

    expect(targetExplanation(sending, null, false)).toBeNull();
    expect(targetExplanation(sending, null, true)).toContain(
      "Takes longer than usual",
    );
  });

  /** A delivery that was asked for at `queuedAt`, as the screen has it. */
  const sendingSince = (queuedAt: number) => {
    const published = post({ status: "sending" });
    const row = target(published.id, ada.id, {
      status: "sending",
      queuedAt,
      attempt: 1,
    });
    const select = (fields: Partial<typeof row>) => {
      const [item] = selectSent(
        tablesOf({
          post: [published],
          post_part: [part(published.id)],
          channel: [ada],
          post_target: [{ ...row, ...fields }],
        }),
      );
      const shown = item?.targets[0];
      if (!shown) throw new Error("The post has a delivery");
      return shown;
    };
    return select;
  };
  /** Asks at `now`, when the clock of the device says the same. */
  const longAt = (shown: SentTarget, now: number) =>
    takesLong(shown, now, () => now);

  it("takes long after two minutes in which this window has shown it as sending", () => {
    // Asked for ten minutes ago: it has waited its turn behind another.
    const seen = 100 * minute;
    const shown = sendingSince(seen - 10 * minute)({});

    expect(longAt(shown, seen)).toBe(false);
    expect(longAt(shown, seen + 2 * minute)).toBe(false);
    expect(longAt(shown, seen + 2 * minute + 1)).toBe(true);
  });

  it("goes by what the window has seen, whether the clock of the device is ahead or behind", () => {
    const asked = 100 * minute;
    for (const off of [60 * minute, -60 * minute]) {
      const shown = sendingSince(asked)({});
      expect(longAt(shown, asked + off)).toBe(false);
      expect(longAt(shown, asked + off + minute)).toBe(false);
      expect(longAt(shown, asked + off + 3 * minute)).toBe(true);
    }
  });

  it("counts anew for a retry that this window sees as sending right after the first attempt", () => {
    // Without a connection meanwhile, it hears neither of the failure nor
    // of the wait before the retry.
    const seen = 100 * minute;
    const select = sendingSince(seen);
    expect(longAt(select({ attempt: 1 }), seen)).toBe(false);

    const later = seen + 30 * minute;
    expect(longAt(select({ attempt: 2 }), later)).toBe(false);
    expect(longAt(select({ attempt: 2 }), later + 3 * minute)).toBe(true);
  });
});

describe("a text of its own on a network that makes one post of a thread", () => {
  const linkedin = channel({
    network: "linkedin",
    handle: "Grace Hopper",
    limits: { network: "linkedin", maxCharacters: 3000 },
  });

  it("is one post with one link, under the text that the account got", () => {
    const published = post({ status: "sent" });
    const own = part(published.id, { text: "The post" });
    // Another account gets the post's, which the item is called by.
    const follows = target(published.id, ada.id, { status: "sent" });
    const customized = target(published.id, linkedin.id, {
      status: "sent",
      queuedAt: 1,
    });
    const first = part(published.id, {
      targetId: customized.id,
      position: 0,
      text: "For Grace, one",
    });
    const second = part(published.id, {
      targetId: customized.id,
      position: 1,
      text: "For Grace, two",
    });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [own, second, first],
        channel: [linkedin, ada],
        post_target: [customized, follows],
        // LinkedIn has one post, which the result of every part names.
        target_part_result: [
          result(customized.id, second.id, { remoteId: "urn:li:share:1" }),
          result(customized.id, first.id, { remoteId: "urn:li:share:1" }),
        ],
      }),
    );
    const toGrace = item?.targets.find(({ channel }) => channel === linkedin);
    expect(toGrace?.ownText?.map(({ text }) => text)).toEqual([
      "For Grace, one",
      "For Grace, two",
    ]);
    expect(publishedPosts(toGrace?.published ?? [])).toMatchObject([
      { remoteId: "urn:li:share:1", first: 1, last: 2 },
    ]);
    // Not "a thread": LinkedIn has none.
    expect(toGrace && ownTextHeading(toGrace)).toBe(
      "Got a text of its own, 2 parts as one post:",
    );
  });

  it("is one post also where the item is called by it", () => {
    const shown = (accounts = [linkedin], connected = accounts) => {
      const published = post({ status: "sent" });
      const targets = accounts.map(({ id }) =>
        target(published.id, id, { status: "sent" }),
      );
      const [item] = selectSent(
        tablesOf({
          channel: connected,
          post: [published],
          post_part: [
            part(published.id, { text: "Of nobody" }),
            ...targets.flatMap(({ id }) =>
              ["One", "Two"].map((text, position) =>
                part(published.id, { targetId: id, text, position }),
              ),
            ),
          ],
          post_target: targets,
        }),
      );
      return item && { joined: partsJoined(item), first: item.parts[0]?.text };
    };
    expect(shown()).toEqual({ joined: true, first: "One" });
    // Ada got the same text as a thread, and so may have an account that
    // is disconnected, whose network nobody knows any more.
    expect(shown([linkedin, ada])?.joined).toBe(false);
    expect(shown([linkedin, ada], [linkedin])?.joined).toBe(false);
  });

  it("is called a thread where the network has threads, and neither for one part or before it is sent", () => {
    const two = [
      { id: "a", text: "One", attached: [] },
      { id: "b", text: "Two", attached: [] },
    ];
    expect(
      ownTextHeading({ status: "sent", ownText: two, channel: channel() }),
    ).toBe("Got a text of its own, a thread of 2 parts:");
    expect(
      ownTextHeading({ status: "error", ownText: two, channel: linkedin }),
    ).toBe("Gets a text of its own, 2 parts as one post:");
    expect(
      ownTextHeading({
        status: "sent",
        ownText: two.slice(0, 1),
        channel: linkedin,
      }),
    ).toBe("Got a text of its own:");
  });
});

describe("publishedPosts", () => {
  const part = (partId: string, remoteId: string) => ({
    partId,
    remoteId,
    url: `https://network.example/${remoteId}`,
  });

  it("is one post for the parts of a thread that a network has joined into one, as LinkedIn does", () => {
    expect(
      publishedPosts([part("a", "1"), part("b", "1"), part("c", "1")]),
    ).toEqual([
      { remoteId: "1", url: "https://network.example/1", first: 1, last: 3 },
    ]);
  });

  it("is a post for each part where every part is a post of its own", () => {
    expect(
      publishedPosts([part("a", "1"), part("b", "2")]).map(
        ({ remoteId, first, last }) => [remoteId, first, last],
      ),
    ).toEqual([
      ["1", 1, 1],
      ["2", 2, 2],
    ]);
  });
});

describe("the stats of a delivery", () => {
  it("are what the server last read, with each delivery, and nothing before the first read", () => {
    const published = post({ status: "sent" });
    const counted = target(published.id, ada.id, {
      status: "sent",
      queuedAt: 1,
      sentAt: 2,
    });
    const fresh = target(published.id, grace.id, {
      status: "sent",
      queuedAt: 1,
      sentAt: 2,
    });
    const [item] = selectSent(
      tablesOf({
        post: [published],
        post_part: [part(published.id)],
        channel: [ada, grace],
        post_target: [counted, fresh],
        metric: [metric(counted.id, { likes: 3, countedAt: 50 })],
      }),
      "en",
    );
    expect(item?.targets.map(({ stats }) => stats)).toEqual([
      {
        status: "counted",
        counts: [
          { name: "likes", count: 3, label: "3 likes" },
          // Mastodon calls a repost a boost.
          { name: "reposts", count: 0, label: "0 boosts" },
          { name: "replies", count: 0, label: "0 replies" },
          { name: "quotes", count: 0, label: "0 quotes" },
        ],
        countedAt: 50,
        note: null,
      },
      // Sent a moment ago: the server has not read them yet.
      null,
    ]);
  });

  it("leave out what the network does not count, and say one of a kind as one", () => {
    expect(
      statsOf(
        metric("t", {
          likes: 1,
          reposts: 2,
          replies: 1,
          quotes: null,
          views: 1,
        }),
        "threads",
        "en",
      ).counts.map(({ label }) => label),
    ).toEqual(["1 like", "2 reposts", "1 reply", "1 view"]);
  });

  it("say why there are none, or why they no longer change, and keep what was counted before", () => {
    const linkedin = statsOf(
      metric("t", {
        status: "unavailable",
        likes: null,
        reposts: null,
        replies: null,
        quotes: null,
        countedAt: null,
        reason: "LinkedIn does not give pigy the stats of its posts.",
      }),
      "linkedin",
    );
    expect(linkedin).toEqual({
      status: "unavailable",
      counts: [],
      countedAt: null,
      note: "LinkedIn does not give pigy the stats of its posts.",
    });

    const gone = statsOf(
      metric("t", { status: "gone", likes: 4, countedAt: 50 }),
      "bluesky",
    );
    expect(gone.counts.find(({ name }) => name === "likes")?.count).toBe(4);
    expect(gone.note).toBe(
      "The post was deleted on Bluesky: these are the last stats that pigy read.",
    );
    // Of an account that was disconnected since, which names no network.
    expect(
      statsOf(
        metric("t", {
          status: "gone",
          likes: null,
          reposts: null,
          replies: null,
          quotes: null,
          countedAt: null,
        }),
        null,
      ).note,
    ).toBe("The post was deleted on the network.");
  });

  it("are written short where they are large", () => {
    expect(
      [950, 1234, 15_000, 2_500_000].map((count) => compactCount(count, "en")),
    ).toEqual(["950", "1.2K", "15K", "2.5M"]);
  });

  it("are written in the language of the browser, as the dates are", () => {
    // Italian writes a decimal comma.
    expect(compactCount(1234, "it")).toBe("1,2K");
    // The words of a count say it in full, grouped as the language
    // groups the digits.
    expect(
      statsOf(metric("t", { views: 12_345 }), "threads", "de").counts.find(
        ({ name }) => name === "views",
      )?.label,
    ).toBe("12.345 views");
    expect(
      statsOf(metric("t", { views: 12_345 }), "threads", "en").counts.find(
        ({ name }) => name === "views",
      )?.label,
    ).toBe("12,345 views");
  });
});

describe("the total of a post", () => {
  const linkedin = channel({ network: "linkedin" });
  const threads = channel({ network: "threads" });
  const none = {
    likes: null,
    reposts: null,
    replies: null,
    quotes: null,
    countedAt: null,
  };
  type Delivery = [
    channel: Row<"channel"> | null,
    counts: Partial<Row<"metric">> | null,
    posts?: number,
  ];
  /** The labels of the total, and how many deliveries it is of. */
  const total = (...deliveries: Delivery[]) => {
    const made = totalOf(
      deliveries.map(([channel, counts, posts = 1]) => ({
        channel,
        stats: counts && statsOf(metric("t", counts), "bluesky", "en"),
        published: Array.from({ length: posts }, (_, index) => ({
          partId: `${index}`,
          remoteId: `${index}`,
          url: null,
        })),
      })),
      "en",
    );
    return made && [made.of, ...made.counts.map(({ label }) => label)];
  };
  const some = { likes: 1200, reposts: 1, replies: 2, quotes: 3 };

  it("adds up what the deliveries that have counts were counted, and says how many those are", () => {
    expect(
      total([ada, some], [bluesky, { likes: 34 }], [linkedin, none]),
    ).toEqual([2, "1,234 likes", "1 repost", "2 replies", "3 quotes"]);
    // One network, in its own word.
    expect(total([ada, some], [grace, some])).toContain("2 boosts");
  });

  it("is none where fewer than two deliveries have counts", () => {
    // The third was sent a moment ago, and has not been read.
    expect(total([ada, some], [linkedin, none], [bluesky, null])).toBeNull();
  });

  it("leaves out what one of them does not count, and what does not mean the same on each", () => {
    // Views are of Threads alone, and an old Mastodon has no quotes.
    expect(
      total(
        [bluesky, { ...some, views: 90 }],
        [ada, { ...some, quotes: null }],
      ),
    ).toEqual([2, "2,400 likes", "2 reposts", "4 replies"]);
    // Threads counts the replies to replies too.
    const withThreads = ["2,400 likes", "2 reposts", "6 quotes"];
    expect(total([ada, some], [threads, some])).toEqual([2, ...withThreads]);
    expect(total([threads, some], [threads, some])).toContain("4 replies");
    // The parts of a thread are replies to its first.
    expect(total([ada, some, 2], [bluesky, some, 2])).toEqual([
      2,
      ...withThreads,
    ]);
    // Nobody knows which network a disconnected account was of.
    expect(total([null, some], [ada, some])).toEqual([2, ...withThreads]);
  });

  it("comes with the post, which is another once one of its deliveries was counted again", () => {
    const published = post({ status: "sent" });
    const deliveries = [ada, bluesky].map(({ id }) =>
      target(published.id, id, { status: "sent", queuedAt: 1, sentAt: 2 }),
    );
    const rows = {
      post: [published],
      post_part: [part(published.id)],
      channel: [ada, bluesky],
      post_target: deliveries,
    };
    const metrics = deliveries.map(({ id }) => metric(id, { likes: 1 }));
    const likes = (metric: Row<"metric">[]) =>
      selectSent(tablesOf({ ...rows, metric }), "en")[0]?.total?.counts[0]
        ?.count;
    expect(likes(metrics)).toBe(2);
    const [first, ...others] = metrics;
    if (!first) throw new Error("No metric");
    expect(likes([{ ...first, likes: 5 }, ...others])).toBe(6);
  });
});
