import { env } from "cloudflare:workers";
import {
  type MutatorArgs,
  maxWorldVideoBytes,
  mediaFilePath,
  memoryBytes,
  originalLifetimeMs,
  sandboxFeedSchema,
  sandboxVideoPath,
  scanVideo,
  uploadChunks,
} from "@pigy/core";
import { pngFile, videoFile } from "@pigy/core/test-images";
import { feed } from "@pigy/simulators/world";
import { expect, it } from "vitest";
import { contentImageId, mediaKeys } from "../src/media/keys.ts";
import { mediaSource } from "../src/media/variants.ts";
import { imagePolicy } from "../src/security-headers.ts";
import {
  connectBlueskyInSandbox,
  connectBlueskyLive,
  connectInSandbox,
  connectLinkedInInSandbox,
  connectThreadsInSandbox,
} from "./channels.ts";
import { type Browser, urlOf } from "./helpers.ts";
import {
  attach,
  beginUpload,
  completeUpload,
  holds,
  kept,
  look,
  mediaOf,
  sendChunk,
  upload,
  videoOverOldChannelLimit,
} from "./media.ts";
import {
  connectAccount,
  ended,
  follow,
  publishTo,
  started,
  targetOf,
  writeDraft,
} from "./publishing.ts";
import { identityOf, newId, SyncClient } from "./sync-client.ts";

/**
 * Videos: taken in from a device, served to their owner in ranges, and
 * published by the workflow of the Worker to the simulated world of a
 * sandbox and to the networks of the test, which stand for the real ones.
 */

/** Where a phone says that a video was made, which pigy must not keep. */
const place = "+45.4642+009.1900/";

/** A video of two seconds as a phone writes it, with where it was made. */
const clip = (options: Parameters<typeof videoFile>[0] = {}) =>
  videoFile({
    width: 640,
    height: 360,
    frames: 60,
    location: place,
    ...options,
  });

/** The posts of the sandbox of `browser`, as the Simulator screen reads them. */
async function sandboxPosts(browser: Browser) {
  const response = await browser.fetch("/api/sandbox/feed?marks=1");
  expect(response.status).toBe(200);
  const { accounts } = sandboxFeedSchema.parse(await response.json());
  return accounts.flatMap(({ network, posts }) =>
    posts.map((post) => ({ network, ...post })),
  );
}

it("keeps the length of an R2 range when the adapter streams it as a request body", async () => {
  const workspace = newId();
  const id = newId();
  const original = mediaKeys(workspace, id).original;
  const copy = mediaKeys(workspace, newId()).original;
  await env.MEDIA.put(original, new Uint8Array([0, 1, 2, 3, 4]));
  const source = mediaSource(
    env.MEDIA,
    workspace,
    undefined,
    undefined,
    () => new Date(),
  );
  const { body, size } = await source.stream(contentImageId(id, "original"), {
    offset: 1,
    length: 3,
  });
  expect(size).toBe(3);
  // R2 refuses a ReadableStream whose length the runtime doesn't know.
  await env.MEDIA.put(copy, body);
  const stored = await env.MEDIA.get(copy);
  if (!stored) throw new Error("Missing range copy");
  expect(stored.size).toBe(3);
  expect(new Uint8Array(await stored.arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  await env.MEDIA.delete([original, copy]);
});

it("takes in a video of several chunks, keeps it without where the phone says it was made, and serves it in the ranges that a player asks for", async () => {
  const { browser, workspaces } = await started();
  const workspaceId = workspaces.live;
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  // Six megabytes: two chunks.
  const file = clip({ frameBytes: 100_000 });
  expect(uploadChunks(file.length)).toBe(2);
  expect(holds(file, place)).toBe(true);

  const media = await upload(browser, client, workspaceId, file);
  expect(media).toMatchObject({
    kind: "video",
    status: "ready",
    type: "video/mp4",
    width: 640,
    height: 360,
    duration: 2000,
    frameRate: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    // Made blank in place: as long as the file.
    size: file.length,
    error: null,
  });
  // Nothing is made of a video: no small picture.
  expect(await kept(workspaceId)).toEqual([`${media.id}/original`]);
  const path = mediaFilePath(workspaceId, media.id, "original");

  const whole = await browser.fetch(path);
  expect(whole.status).toBe(200);
  expect(Object.fromEntries(whole.headers)).toMatchObject({
    "content-type": "video/mp4",
    "accept-ranges": "bytes",
    "content-length": String(file.length),
    "x-content-type-options": "nosniff",
    "content-disposition": 'attachment; filename="video.mp4"',
    "cache-control": "no-store",
    "content-security-policy": imagePolicy,
  });
  const original = new Uint8Array(await whole.arrayBuffer());
  expect(original.length).toBe(file.length);
  expect(holds(original, place)).toBe(false);
  // Still the video it was.
  expect((await scanVideo(memoryBytes(original))).facts).toMatchObject({
    width: 640,
    height: 360,
    duration: 2000,
  });

  // What a `<video>` asks for first, and then where it seeks to.
  const first = await browser.fetch(path, { headers: { Range: "bytes=0-99" } });
  expect(first.status).toBe(206);
  expect(first.headers.get("Content-Range")).toBe(`bytes 0-99/${file.length}`);
  expect(first.headers.get("Content-Length")).toBe("100");
  expect(new Uint8Array(await first.arrayBuffer())).toEqual(
    original.subarray(0, 100),
  );
  const middle = 5 * 1024 * 1024 + 7;
  const open = await browser.fetch(path, {
    headers: { Range: `bytes=${middle}-` },
  });
  expect(open.status).toBe(206);
  expect(new Uint8Array(await open.arrayBuffer())).toEqual(
    original.subarray(middle),
  );
  const last = await browser.fetch(path, { headers: { Range: "bytes=-16" } });
  expect(new Uint8Array(await last.arrayBuffer())).toEqual(
    original.subarray(-16),
  );
  // The unit of a range is written in any case.
  const cased = await browser.fetch(path, { headers: { Range: "Bytes=0-31" } });
  expect(cased.status).toBe(206);
  expect(new Uint8Array(await cased.arrayBuffer())).toEqual(
    original.subarray(0, 32),
  );
  const beyond = await browser.fetch(path, {
    headers: { Range: `bytes=${file.length}-` },
  });
  expect(beyond.status).toBe(416);
  expect(beyond.headers.get("Content-Range")).toBe(`bytes */${file.length}`);
  // Several ranges at once are answered with the whole file.
  const several = await browser.fetch(path, {
    headers: { Range: "bytes=0-1, 4-5" },
  });
  expect(several.status).toBe(200);
  await several.body?.cancel();

  expect(
    (await browser.fetch(mediaFilePath(workspaceId, media.id, "thumbnail")))
      .status,
  ).toBe(404);
});

it("does not take a file that is no video it can read as one, and keeps nothing of it", async () => {
  const { browser, workspaces } = await started();
  const workspaceId = workspaces.live;
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  // A video whose movie header, at its end as a phone writes it, did not
  // arrive: the device says what it read before the file was cut.
  const whole = clip();
  const { facts } = await scanVideo(memoryBytes(whole));
  const file = whole.subarray(0, whole.length - 200);
  const mediaId = newId();
  client.mutate("media.create", {
    id: mediaId,
    kind: "video",
    name: "video",
    ...facts,
    size: file.length,
  } as MutatorArgs<"media.create">);
  expect(await client.confirmed()).toEqual([]);
  await beginUpload(browser, workspaceId, mediaId);
  expect((await sendChunk(browser, workspaceId, mediaId, file, 1)).status).toBe(
    200,
  );
  expect((await completeUpload(browser, workspaceId, mediaId)).status).toBe(
    200,
  );
  await follow(client, () => mediaOf(client, mediaId).status !== "uploading");
  expect(mediaOf(client, mediaId)).toMatchObject({
    status: "failed",
    error: expect.stringMatching(/\S/),
  });
  expect(await kept(workspaceId)).toEqual([]);
});

it("publishes a post with a video to a simulated Mastodon account and a simulated Bluesky one, and the feed of the sandbox plays it", async () => {
  const { browser, workspaces } = await started();
  const workspaceId = workspaces.sandbox;
  const mastodon = await connectInSandbox(browser, workspaceId);
  const bluesky = await connectBlueskyInSandbox(browser, workspaceId);
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  const draft = await writeDraft(client, workspaceId, "A pier");
  // A phone can leave the movie duration at zero. The picture track
  // still says two seconds. Both networks must return a usable feed.
  const file = clip();
  const mvhd = new TextDecoder("latin1").decode(file).indexOf("mvhd");
  expect(mvhd).toBeGreaterThan(0);
  new DataView(file.buffer).setUint32(mvhd + 20, 0);
  const video = await upload(browser, client, workspaceId, file);
  expect(video.duration).toBe(2000);
  await attach(client, draft.partIds[0] ?? "", video.id, "Waves at dawn");

  const targets = await publishTo(
    client,
    draft.postId,
    mastodon.channel ?? "",
    bluesky.channel ?? "",
  );
  expect(await ended(client, draft.postId)).toMatchObject({ status: "sent" });
  for (const targetId of targets) {
    expect(targetOf(client, targetId)).toMatchObject({ status: "sent" });
  }

  // The unmarked feed goes through the same parser before it leaves
  // out the attachments for clients that predate them.
  const plain = await browser.fetch("/api/sandbox/feed");
  expect(plain.status).toBe(200);
  const { accounts } = await plain.json<{
    accounts: { posts: { text: string }[] }[];
  }>();
  expect(
    accounts.flatMap(({ posts }) => posts.map(({ text }) => text)),
  ).toEqual(["A pier", "A pier"]);
  const posts = await sandboxPosts(browser);
  expect(posts.map(({ network }) => network).sort()).toEqual([
    "bluesky",
    "mastodon",
  ]);
  for (const post of posts) {
    expect(post).toMatchObject({
      text: "A pier",
      images: [],
      video: { alt: "Waves at dawn", width: 640, height: 360, duration: 2000 },
    });
  }
  // What the simulated network has, served to the owner in ranges: what
  // was published, which is the video without the place.
  for (const post of posts) {
    const path = sandboxVideoPath(post.video?.id ?? "");
    const served = await browser.fetch(path);
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("video/mp4");
    expect(served.headers.get("Accept-Ranges")).toBe("bytes");
    expect(served.headers.get("Content-Security-Policy")).toBe(imagePolicy);
    const bytes = new Uint8Array(await served.arrayBuffer());
    expect(holds(bytes, place)).toBe(false);
    const part = await browser.fetch(path, {
      headers: { Range: "bytes=4-11" },
    });
    expect(part.headers.get("Content-Range")).toBe(
      `bytes 4-11/${bytes.length}`,
    );
    expect(part.status).toBe(206);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(
      bytes.subarray(4, 12),
    );
    const cased = await browser.fetch(path, {
      headers: { Range: "BYTES=4-11" },
    });
    expect(cased.status).toBe(206);
    expect(new Uint8Array(await cased.arrayBuffer())).toEqual(
      bytes.subarray(4, 12),
    );
    const beyond = await browser.fetch(path, {
      headers: { Range: `bytes=${bytes.length}-` },
    });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("Content-Range")).toBe(`bytes */${bytes.length}`);
    const suffix = await browser.fetch(path, {
      headers: { Range: "bytes=-20" },
    });
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(
      bytes.slice(-20),
    );
  }
  // The video of a sandbox is somebody's, as its images are.
  const stranger = await browser.fetch(sandboxVideoPath("blob999999"));
  expect(stranger.status).toBe(404);
});

it.each(["ScopeMissingError", "Forbidden"])(
  "leaves an older Bluesky connection usable for text and images after the video grant was refused with %s",
  async (error) => {
    const { test, browser, workspaces } = await started({
      interceptNetwork: (network) => async (input, init) =>
        urlOf(input).includes("/com.atproto.server.getServiceAuth")
          ? Response.json({ error }, { status: 403 })
          : network(input, init),
    });
    const workspaceId = workspaces.live;
    const { channel = "" } = await connectBlueskyLive(
      test,
      browser,
      workspaceId,
    );
    const client = new SyncClient();
    await client.connect(browser, workspaceId);
    const first = await writeDraft(client, workspaceId, "A video");
    const video = await upload(browser, client, workspaceId, clip());
    await attach(client, first.partIds[0] ?? "", video.id);
    const [target = ""] = await publishTo(client, first.postId, channel);
    expect(await ended(client, first.postId)).toMatchObject({
      status: "error",
    });
    expect(targetOf(client, target).error).toMatch(/video/);
    expect(client.table("channel")[0]?.status).toBe("connected");

    const text = await writeDraft(client, workspaceId, "Only text");
    await publishTo(client, text.postId, channel);
    expect(await ended(client, text.postId)).toMatchObject({ status: "sent" });
    // The clock stands still otherwise. Two Bluesky records in one
    // instant can be listed in either order or choose the same key.
    test.advance(1);
    const picture = await writeDraft(client, workspaceId, "A picture");
    const image = await upload(
      browser,
      client,
      workspaceId,
      await pngFile(8, 8),
    );
    await attach(client, picture.partIds[0] ?? "", image.id, "The pier");
    await publishTo(client, picture.postId, channel);
    expect(await ended(client, picture.postId)).toMatchObject({
      status: "sent",
    });
    expect(
      feed(test.network.world, ["bluesky"]).map(({ post }) => post),
    ).toMatchObject([
      { text: "Only text" },
      { text: "A picture", images: [{ alt: "The pier" }] },
    ]);
  },
);

it("publishes a thread with a video to the accounts that stand for the real Mastodon and Bluesky, reading it from the bucket as it goes", async () => {
  const { test, browser, workspaces } = await started();
  const workspaceId = workspaces.live;
  const mastodon = await connectAccount(test, browser, workspaceId);
  const bluesky = await connectBlueskyLive(test, browser, workspaceId);
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  const link = "https://news.example.test/story";
  const draft = await writeDraft(client, workspaceId, "First", link);
  const video = await upload(browser, client, workspaceId, clip());
  await attach(client, draft.partIds[1] ?? "", video.id, "The second");

  await publishTo(client, draft.postId, mastodon, bluesky.channel ?? "");
  expect(await ended(client, draft.postId)).toMatchObject({ status: "sent" });

  for (const network of ["mastodon", "bluesky"] as const) {
    const posts = feed(test.network.world, [network]).map(({ post }) => post);
    expect(posts.map(({ text, video }) => [text, video?.alt ?? null])).toEqual([
      ["First", null],
      [link, "The second"],
    ]);
    const blob = posts[1]?.video?.blob ?? "";
    const bytes = test.network.world.blobs.get(blob);
    expect(bytes && holds(bytes, place)).toBe(false);
  }
  // Bluesky takes a video in place of a card. There is no reason to
  // fetch the page of this link while publishing.
  expect(test.network.requests).not.toContain(`GET ${link}`);
  // One upload to each, to the networks of the test and nowhere else.
  expect(
    test.network.requests.filter((request) =>
      request.endsWith("/api/v2/media"),
    ),
  ).toHaveLength(1);
  expect(
    test.network.requests.filter((request) =>
      request.includes("video.bsky.app/xrpc/app.bsky.video.uploadVideo"),
    ),
  ).toHaveLength(1);
});

it("holds the video of a sandbox to what its world keeps, and a live account to what its network takes", async () => {
  const { test, browser, workspaces } = await started();
  const sandbox = await connectInSandbox(browser, workspaces.sandbox);
  const live = await connectAccount(test, browser, workspaces.live);
  const limitsIn = async (workspaceId: string, channelId: string) => {
    const client = new SyncClient();
    await client.connect(browser, workspaceId);
    const channel = client.table("channel").find(({ id }) => id === channelId);
    return channel?.limits?.media?.video;
  };
  // Mastodon takes 99 MiB of a video, as it ships.
  expect(await limitsIn(workspaces.live, live)).toMatchObject({
    maxBytes: 103_809_024,
  });
  // A request crosses into the object of the world whole: the editor
  // says so of a larger video as of any other limit.
  expect(
    await limitsIn(workspaces.sandbox, sandbox.channel ?? ""),
  ).toMatchObject({ maxBytes: maxWorldVideoBytes });
});

it("checks a sandbox channel cached before video against 24 MiB even on the day it was connected", async () => {
  const { test, browser, workspaces } = await started();
  const workspaceId = workspaces.sandbox;
  const workspace = await identityOf(test, workspaceId);
  const { channel = "" } = await connectInSandbox(browser, workspaceId);
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  const postId = await videoOverOldChannelLimit(client, workspace, channel);
  const [target = ""] = await publishTo(client, postId, channel);
  expect(await ended(client, postId)).toMatchObject({ status: "error" });
  expect(targetOf(client, target).error).toContain(
    "Mastodon takes 24 MB at most",
  );
  expect(client.table("channel")[0]?.limits?.media?.video?.maxBytes).toBe(
    24 * 1024 * 1024,
  );
  expect(await sandboxPosts(browser)).toEqual([]);
});

it("plays the same video in the LinkedIn and Threads feeds across a LinkedIn upload boundary", async () => {
  const { browser, workspaces, test } = await started();
  const workspace = workspaces.sandbox;
  const linkedin = await connectLinkedInInSandbox(browser, workspace);
  const threads = await connectThreadsInSandbox(browser, workspace);
  const client = new SyncClient();
  await client.connect(browser, workspace);
  const draft = await writeDraft(client, workspace, "A pier");
  const file = clip({ frames: 90, frameBytes: 50_000, moovFirst: true });
  const video = await upload(browser, client, workspace, file);
  await attach(client, draft.partIds[0] ?? "", video.id, "Waves");
  const targets = await publishTo(
    client,
    draft.postId,
    linkedin.channel ?? "",
    threads.channel ?? "",
  );
  await ended(client, draft.postId);
  for (const id of targets)
    expect(targetOf(client, id)).toMatchObject({ status: "sent", error: null });
  const posts = await sandboxPosts(browser);
  expect(posts.map((p) => p.network).sort()).toEqual(["linkedin", "threads"]);
  const boundary = 4 * 1024 * 1024;
  const headers = { Range: `bytes=${boundary - 16}-${boundary + 15}` };
  const original = await browser.fetch(
    mediaFilePath(workspace, video.id, "original"),
    { headers },
  );
  expect(original.status).toBe(206);
  const expected = new Uint8Array(await original.arrayBuffer());
  for (const post of posts) {
    expect(post).toMatchObject({
      text: "A pier",
      images: [],
      video: {
        alt: post.network === "linkedin" ? "" : "Waves",
        width: 640,
        height: 360,
        duration: 3000,
      },
    });
    const part = await browser.fetch(sandboxVideoPath(post.video?.id ?? ""), {
      headers,
    });
    expect(part.status).toBe(206);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(expected);
  }
  expect(test.network.requests).toEqual([]);
});

it("checks the file against LinkedIn and Threads before sending it", async () => {
  const { browser, workspaces } = await started();
  const workspaceId = workspaces.sandbox;
  const linkedin = await connectLinkedInInSandbox(browser, workspaceId);
  const threads = await connectThreadsInSandbox(browser, workspaceId);
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  const draft = await writeDraft(
    client,
    workspaceId,
    "Only for accounts that take a video",
  );
  const video = await upload(
    browser,
    client,
    workspaceId,
    clip({ width: 2048 }),
  );
  await attach(client, draft.partIds[0] ?? "", video.id);

  const [toLinkedIn = "", toThreads = ""] = await publishTo(
    client,
    draft.postId,
    linkedin.channel ?? "",
    threads.channel ?? "",
  );
  expect(await ended(client, draft.postId)).toMatchObject({ status: "error" });
  expect(targetOf(client, toLinkedIn)).toMatchObject({
    status: "error",
    error: expect.stringContaining("LinkedIn takes 75,000 bytes at least"),
  });
  expect(targetOf(client, toThreads)).toMatchObject({
    status: "error",
    error: expect.stringContaining("Threads takes 1920 at most"),
  });
  expect(await sandboxPosts(browser)).toEqual([]);
});

it("lets go of the video of a post 30 days after it was sent everywhere", async () => {
  const { test, browser, workspaces } = await started();
  const workspaceId = workspaces.sandbox;
  const { channel = "" } = await connectInSandbox(browser, workspaceId);
  const client = new SyncClient();
  await client.connect(browser, workspaceId);
  const sent = await upload(browser, client, workspaceId, clip());
  const post = await writeDraft(client, workspaceId, "Sent");
  await attach(client, post.partIds[0] ?? "", sent.id);
  // The other video is in a draft that stays a draft.
  const kept_ = await upload(
    browser,
    client,
    workspaceId,
    clip({ frames: 45 }),
  );
  const draft = await writeDraft(client, workspaceId, "Still a draft");
  await attach(client, draft.partIds[0] ?? "", kept_.id);
  await publishTo(client, post.postId, channel);
  expect(await ended(client, post.postId)).toMatchObject({ status: "sent" });

  // The person goes on using pigy meanwhile: a session lasts 30 days
  // from its last use.
  const day = 24 * 60 * 60 * 1000;
  test.advance(originalLifetimeMs / 2);
  expect((await browser.fetch("/api/workspaces")).status).toBe(200);
  test.advance(originalLifetimeMs / 2 - day);
  expect((await browser.fetch("/api/workspaces")).status).toBe(200);
  await look(workspaceId);
  expect(await kept(workspaceId)).toContain(`${sent.id}/original`);

  test.advance(day + 1000);
  await look(workspaceId);
  expect(await kept(workspaceId)).toEqual([`${kept_.id}/original`]);
  const later = new SyncClient();
  await later.connect(browser, workspaceId);
  const row = (id: string) =>
    later.table("media").find((media) => media.id === id);
  expect(row(sent.id)?.originalGoneAt).toEqual(expect.any(Number));
  expect(row(kept_.id)?.originalGoneAt).toBeNull();
  expect(
    (await browser.fetch(mediaFilePath(workspaceId, sent.id, "original")))
      .status,
  ).toBe(404);

  // Put the bytes back as if the bucket deletion had failed. The sweep
  // must find them without touching the video that is still in a draft.
  await env.MEDIA.put(`${workspaceId}/${sent.id}/original`, clip());
  test.advance(day);
  await look(workspaceId);
  expect(await kept(workspaceId)).toEqual([`${kept_.id}/original`]);
});
