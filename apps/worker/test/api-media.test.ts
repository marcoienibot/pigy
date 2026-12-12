import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type Environment,
  type Fetch,
  maxAltLength,
  maxImageBytes,
  maxImagesPerPart,
  maxParts,
  maxPartTextLength,
  maxUploading,
  maxVideoBytes,
  maxWorkspaceMediaBytes,
  maxWorkspaceVideoBytes,
  mediaUploadPath,
  memoryBytes,
  sandboxFeedSchema,
  sandboxImage,
  sandboxMastodonDomain,
  sandboxVideo,
  scanVideo,
  syncCloseCodes,
  unattachedMs,
  uploadChunkBytes,
  uploadRequestsPerMinute,
} from "@pigy/core";
import {
  type ApiAsset,
  type ApiPost,
  apiAssetWeight,
  apiChannelListSchema,
  apiMediaSchema,
  apiPostListSchema,
  apiPostSchema,
  assetLimits,
  maxApiAnswerTextLength,
  maxApiUploadBytes,
} from "@pigy/core/api";
import { be, box, fourCc, pngFile, videoFile } from "@pigy/core/test-images";
import { webImages } from "@pigy/simulators/web";
import { feed } from "@pigy/simulators/world";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { uploadUses } from "../src/db/schema.ts";
import { dataPolicy } from "../src/security-headers.ts";
import {
  intakeLifetimeMs,
  keyLifetimeMs,
  mediaPerPass,
  WorkspaceStore,
} from "../src/workspace/store.ts";
import { type ApiClient, apiClient, makeKey, startedApi } from "./api.ts";
import {
  connectBlueskyInSandbox,
  connectInSandbox,
  connectLinkedInInSandbox,
  connectThreadsInSandbox,
} from "./channels.ts";
import {
  type Browser,
  expectErrors,
  expectWarnings,
  saidBy,
  type TestSetup,
  urlOf,
} from "./helpers.ts";
import {
  attach,
  createMedia,
  gpsText,
  holds,
  kept,
  look,
  photo,
  served,
  upload as uploadInApp,
} from "./media.ts";
import {
  connectAccount,
  gate,
  patience,
  postStatus,
  writeDraft,
} from "./publishing.ts";
import { identityOf, newId, objectOf, SyncClient } from "./sync-client.ts";

/**
 * The public API takes new images and videos by upload or address and accepts
 * existing images and videos by ID, even during an editor upload. With a
 * key of a live workspace, which reaches what stands for the internet in
 * these tests, `test.network`, and with one of a sandbox, which reaches
 * its simulated web alone.
 */

/** A workspace with a Mastodon account connected, and a key for it. */
async function ready(
  environment: Environment,
  options: Parameters<typeof startedApi>[0] = {},
) {
  const context = await startedApi(options);
  const { test, browser, workspaces } = context;
  const workspace = workspaces[environment];
  const channel =
    environment === "live"
      ? await connectAccount(test, browser, workspace)
      : ((await connectInSandbox(browser, workspace)).channel ?? "");
  const { secret } = await makeKey(browser, workspace);
  return {
    ...context,
    workspace,
    channel,
    secret,
    api: apiClient(test, secret),
  };
}

/** Uploads `file` with `POST /media`. */
const upload = (
  api: ApiClient,
  file: Uint8Array,
  headers: Record<string, string | null> = {},
) =>
  api.call("/media", {
    method: "POST",
    body: file,
    headers: { "Content-Type": "image/jpeg", ...headers },
  } as Parameters<ApiClient["call"]>[1]);

const uploadFormats = /JPEG, PNG, WebP or GIF image.*MP4 or QuickTime video/;

function imageId(asset: ApiAsset | undefined): string {
  if (!asset || !("image" in asset)) throw new Error("Expected an image");
  return asset.image.mediaId;
}

/** The images that the network of `environment` was sent, in order. */
async function publishedImages(
  { test, browser }: { test: TestSetup; browser: Browser },
  environment: Environment,
): Promise<
  {
    alt: string;
    width: number;
    height: number;
    bytes?: Uint8Array | undefined;
  }[]
> {
  if (environment === "live") {
    return feed(test.network.world).flatMap(({ post }) =>
      (post.images ?? []).map(({ alt, width, height, blob }) => ({
        alt,
        width,
        height,
        ...(test.network.world.blobs.get(blob) && {
          bytes: test.network.world.blobs.get(blob),
        }),
      })),
    );
  }
  const response = await browser.fetch("/api/sandbox/feed?marks=1");
  const { accounts } = sandboxFeedSchema.parse(await response.json());
  return accounts.flatMap(({ posts }) =>
    posts.flatMap((post) =>
      (post.images ?? []).map(({ alt, width, height }) => ({
        alt,
        width,
        height,
      })),
    ),
  );
}

/** What the copy of a client of the app has of images, after a patch. */
async function rowsOf(browser: Browser, workspace: string) {
  const client = new SyncClient();
  await client.connect(browser, workspace);
  return {
    media: [...client.copy.media.values()],
    partMedia: [...client.copy.part_media.values()],
  };
}

/** The reservations a request still holds and the cleanup left to the alarm. */
const intakes = (workspace: string) =>
  runInDurableObject(objectOf(workspace), (_, state) =>
    state.storage.sql
      .exec("select media_id, upload_id, swept_at from api_intake")
      .toArray(),
  );

/** The requests that went to what stands for the internet, by address. */
const asked = (test: TestSetup, host: string) =>
  test.network.requests.filter((request) => request.includes(`//${host}/`));

describe.each(["live", "sandbox"] as const)(
  "with a key of a %s workspace",
  (environment) => {
    it("takes an uploaded file in without what a camera wrote, and publishes it in a post that names it by its ID", async () => {
      const context = await ready(environment);
      const { browser, workspace, channel, api } = context;
      const file = await photo(320, 240);
      expect(holds(file, gpsText)).toBe(true);

      const response = await upload(api, file);
      expect(response.status).toBe(201);
      // An answer of the API, which allows a browser nothing and names
      // where a browser reports what it refuses: security-headers.test.ts
      // says the text of `dataPolicy`.
      expect(response.headers.get("Content-Security-Policy")).toBe(dataPolicy);
      expect(response.headers.get("Reporting-Endpoints")).toBe(
        'csp="/api/policy-reports"',
      );
      const media = apiMediaSchema.parse(await response.json());
      expect(media).toMatchObject({
        status: "ready",
        type: "image/jpeg",
        width: 320,
        height: 240,
        animated: false,
      });
      // The copy is kept, with its small picture, and the file as it came
      // goes before the row can be made.
      await vi.waitFor(async () => {
        expect(await kept(workspace)).toEqual([
          `${media.id}/original`,
          `${media.id}/thumbnail`,
        ]);
      }, patience);
      const copy = await served(browser, workspace, media.id);
      expect(copy.byteLength).toBe(media.size);
      expect(holds(copy, gpsText)).toBe(false);

      const post = await api.create({
        text: "A harbour",
        channelIds: [channel],
        mode: "shareNow",
        assets: [
          {
            image: { mediaId: media.id, metadata: { altText: "Boats" } },
          },
        ],
      });
      expect(post.assets).toEqual([
        {
          image: {
            mediaId: media.id,
            status: "ready",
            metadata: { altText: "Boats" },
          },
        },
      ]);
      expect(await api.ended(post.id)).toMatchObject({ status: "sent" });
      const images = await publishedImages(context, environment);
      expect(images).toMatchObject([{ alt: "Boats", width: 320, height: 240 }]);
      if (environment === "live") {
        expect(holds(images[0]?.bytes as Uint8Array, gpsText)).toBe(false);
      }
    });

    it("fetches the images at the addresses that a post names, once each, and the app has them as it has its own", async () => {
      const { test, browser, workspace, api } = await ready(environment);
      const post = await api.create({
        text: "Evening",
        saveToDraft: true,
        assets: [
          { image: { url: sandboxImage, metadata: { altText: "Sunset" } } },
        ],
        metadata: {
          thread: [
            // One that sends pigy on to the image, and one whose answer
            // says that it is text: what a file is, its bytes say.
            { text: "Moved", assets: [{ image: { url: webImages.moved } }] },
            {
              text: "Mislabelled",
              assets: [
                { image: { url: webImages.mislabelled } },
                // The same address again: one image for both.
                { image: { url: sandboxImage } },
              ],
            },
          ],
        },
      });
      const [first] = post.assets;
      const [moved, mislabelled] = post.metadata.thread;
      expect(first).toMatchObject({
        image: { status: "ready", metadata: { altText: "Sunset" } },
      });
      expect(moved?.assets).toMatchObject([{ image: { status: "ready" } }]);
      expect(mislabelled?.assets).toMatchObject([
        { image: { status: "ready", metadata: { altText: "" } } },
        { image: { mediaId: imageId(first) } },
      ]);
      expect(await api.post(post.id)).toEqual(post);
      if (environment === "live") {
        // A few at a time, in no order: the image that the address that
        // moved leads to is asked twice, and the one named twice once.
        expect(asked(test, "example.test").sort()).toEqual(
          [
            `GET ${sandboxImage}`,
            `GET ${webImages.moved}`,
            `GET ${sandboxImage}`,
            `GET ${webImages.mislabelled}`,
          ].sort(),
        );
      } else {
        // A sandbox asks its simulated world, and nothing of the internet.
        expect(asked(test, "example.test")).toEqual([]);
      }

      // The app has three images, ready, the way it has its own: in the
      // parts, with what the server read in their bytes.
      const { media, partMedia } = await rowsOf(browser, workspace);
      expect(media).toHaveLength(3);
      for (const row of media) {
        expect(row).toMatchObject({
          status: "ready",
          type: "image/png",
          width: 120,
          height: 80,
        });
      }
      expect(partMedia).toHaveLength(4);
    });

    it("refuses an address whose answer is no image, and keeps nothing of the request", async () => {
      const { test, browser, workspace, api } = await ready(environment);
      const refused = await api.refused(
        "/posts",
        {
          method: "POST",
          json: {
            text: "Not one",
            saveToDraft: true,
            assets: [
              { image: { url: sandboxImage } },
              { image: { url: webImages.notAnImage } },
            ],
          },
        },
        400,
      );
      expect(refused).toMatchObject({
        field: "assets.1.image.url",
        message: expect.stringMatching(/^assets\.1\.image\.url: /),
      });
      // Nothing was made, and what was fetched is gone from the bucket.
      expect(await api.ok("/posts")).toMatchObject({ posts: [] });
      expect(await rowsOf(browser, workspace)).toEqual({
        media: [],
        partMedia: [],
      });
      expect(await kept(workspace)).toEqual([]);
      if (environment === "live") {
        expect(asked(test, "example.test")).toHaveLength(2);
      }
    });

    it("asks nothing at an address that pigy does not ask", async () => {
      const { test, api } = await ready(environment);
      const before = test.network.requests.length;
      for (const url of [
        "http://example.test/images/sunset.png",
        "https://localhost/a.png",
        "https://192.168.1.1/a.png",
        "https://example.test:8443/a.png",
      ]) {
        expect(
          await api.refused(
            "/posts",
            {
              method: "POST",
              json: {
                text: "x",
                saveToDraft: true,
                metadata: {
                  thread: [{ text: "y", assets: [{ image: { url } }] }],
                },
              },
            },
            400,
          ),
          url,
        ).toMatchObject({
          field: "metadata.thread.0.assets.0.image.url",
          message: expect.stringContaining("HTTPS address of a public host"),
        });
      }
      expect(test.network.requests.slice(before)).toEqual([]);
    });

    it("refuses an unknown file, and one that is too large, and keeps nothing of either", async () => {
      const { test, workspace, api, secret } = await ready(environment);
      const text = await upload(api, new TextEncoder().encode("Hello"));
      expect(text.status).toBe(400);
      expect(await text.json()).toMatchObject({
        error: "InvalidInputError",
        message: expect.stringMatching(uploadFormats),
      });
      const empty = await upload(api, new Uint8Array(0));
      expect(empty.status).toBe(400);

      // By the length that the request declares, before it is read.
      const declared = await upload(api, new Uint8Array(16), {
        "Content-Length": String(maxApiUploadBytes + 1),
      });
      expect(declared.status).toBe(413);
      // A raw upload can be a larger video. The JPEG prefix keeps an
      // image with no declared length to the original 20 MiB.
      const prefix = await photo();
      let sent = prefix.length;
      const endless = await test.browser().send(
        new Request("https://pigy.test/api/v1/media", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(prefix.subarray(0, 2));
              controller.enqueue(prefix.subarray(2));
            },
            pull(controller) {
              const bytes = new Uint8Array(1024 * 1024);
              sent += bytes.length;
              controller.enqueue(bytes);
            },
          }),
          duplex: "half",
        } as RequestInit),
      );
      expect(endless.status).toBe(413);
      expect(sent).toBeLessThan(maxImageBytes + 8 * 1024 * 1024);
      expect(await kept(workspace)).toEqual([]);
    });
  },
);

it("says what a sandbox can fetch when a post names an address of the internet", async () => {
  const { test, api } = await ready("sandbox");
  expect(
    await api.refused(
      "/posts",
      {
        method: "POST",
        json: {
          text: "x",
          saveToDraft: true,
          assets: [{ image: { url: "https://example.com/cat.png" } }],
        },
      },
      400,
    ),
  ).toMatchObject({
    field: "assets.0.image.url",
    message: expect.stringContaining(sandboxImage),
  });
  // The simulated world was asked, and the internet was not.
  expect(test.network.requests).toEqual([]);
});

/**
 * Answers in place of the internet at `host`, and passes the rest on, where
 * the requests are listed in `test.network.requests`.
 */
const answerAt =
  (host: string, answer: (url: string, signal?: AbortSignal) => Response) =>
  (network: Fetch): Fetch =>
  async (input, init) => {
    const url = urlOf(input);
    if (new URL(url).host !== host) return network(input, init);
    return answer(url, init?.signal ?? undefined);
  };

/** A post that names the image at `url`, refused with its reason. */
async function refusedImage(api: ApiClient, url: string) {
  const refused = await api.refused(
    "/posts",
    {
      method: "POST",
      json: {
        text: "x",
        saveToDraft: true,
        assets: [{ image: { url } }],
      },
    },
    400,
  );
  expect(refused.field).toBe("assets.0.image.url");
  return refused.message.replace("assets.0.image.url: ", "");
}

describe("an address of a live workspace that leads to no image", () => {
  it("is not followed where it sends pigy on to a private address", async () => {
    const context = await ready("live", {
      interceptNetwork: answerAt(
        "images.example.com",
        () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://127.0.0.1/admin" },
          }),
      ),
    });
    expect(
      await refusedImage(context.api, "https://images.example.com/a.png"),
    ).toContain("does not follow");
    expect(
      context.test.network.requests.filter((request) =>
        request.includes("127.0.0.1"),
      ),
    ).toEqual([]);
  });

  it("is given up where its file never ends, at the bytes that an image may have", async () => {
    let sent = 0;
    let cancelled = false;
    const context = await ready("live", {
      interceptNetwork: answerAt(
        "images.example.com",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              // A body without an end: it gives for as long as it is asked.
              pull(controller) {
                sent += 1024 * 1024;
                controller.enqueue(new Uint8Array(1024 * 1024));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "Content-Type": "image/png" } },
          ),
      ),
    });
    expect(
      await refusedImage(context.api, "https://images.example.com/a.png"),
    ).toBe(`The file is larger than ${maxImageBytes / 1024 / 1024} MiB.`);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(maxImageBytes + 8 * 1024 * 1024);
    expect(await kept(context.workspace)).toEqual([]);
  });

  it("is given up where its file does not arrive in time", async () => {
    const context = await ready("live", {
      assetTimeoutMs: 200,
      interceptNetwork: answerAt(
        "images.example.com",
        (_url, signal) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(10));
                // Nothing more comes. A real body is ended by the signal
                // of its request, as this one is.
                signal?.addEventListener("abort", () =>
                  controller.error(signal.reason),
                );
              },
            }),
          ),
      ),
    });
    expect(
      await refusedImage(context.api, "https://images.example.com/a.png"),
    ).toBe("The image did not arrive within 0.2 seconds.");
  });

  it("is refused where its answer says that its file is too large, before it is read", async () => {
    let pulled = 0;
    const context = await ready("live", {
      interceptNetwork: answerAt(
        "images.example.com",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulled += 1;
                controller.enqueue(new Uint8Array(1024));
              },
            }),
            { headers: { "Content-Length": String(maxImageBytes + 1) } },
          ),
      ),
    });
    expect(
      await refusedImage(context.api, "https://images.example.com/a.png"),
    ).toContain("larger than");
    // A stream fills its buffer before anybody reads: that much is asked
    // of it, and nothing more.
    expect(pulled).toBeLessThanOrEqual(2);
  });

  it("is refused where it answers with an error, and takes what a file is from its bytes and not from its answer", async () => {
    const png = await pngFile(40, 30);
    const context = await ready("live", {
      interceptNetwork: answerAt("images.example.com", (url) =>
        url.endsWith("/gone.png")
          ? new Response("Not here", { status: 404 })
          : // A picture said to be a page.
            new Response(png as Uint8Array<ArrayBuffer>, {
              headers: { "Content-Type": "text/html" },
            }),
      ),
    });
    expect(
      await refusedImage(context.api, "https://images.example.com/gone.png"),
    ).toBe("The address answered with the status 404, and not with a file.");
    const post = await context.api.create({
      text: "x",
      saveToDraft: true,
      assets: [{ image: { url: "https://images.example.com/page.html" } }],
    });
    expect(post.assets).toMatchObject([{ image: { status: "ready" } }]);
    const { media } = await rowsOf(context.browser, context.workspace);
    expect(media).toMatchObject([{ type: "image/png", width: 40, height: 30 }]);
  });
});

/** Attachments a script can name by ID, created in the editor. */
async function editorFiles(status: "ready" | "uploading") {
  const context = await ready("sandbox");
  const { browser, workspace } = context;
  const client = new SyncClient();
  await client.connect(browser, workspace);
  const fileId = async (file: Uint8Array) => {
    if (status === "uploading") return createMedia(client, file);
    const stored = await uploadInApp(browser, client, workspace, file);
    expect(stored.status).toBe("ready");
    return stored.id;
  };
  return { ...context, client, fileId };
}

it.each(["ready", "uploading"] as const)(
  "round-trips an editor video (%s) on every part of a post and its channel override",
  async (status) => {
    const { api, client, fileId, workspace, channel } =
      await editorFiles(status);
    const mediaId = await fileId(videoFile());
    const { postId, partIds } = await writeDraft(
      client,
      workspace,
      "One",
      "Two",
    );
    const parts = [
      { id: newId(), text: "First" },
      { id: newId(), text: "Last" },
    ];
    client.mutate("target.add", { id: newId(), postId, channelId: channel });
    client.mutate("target.customize", { postId, channelId: channel, parts });
    expect(await client.confirmed()).toEqual([]);
    // Share a file between parts but give each attachment its own description.
    for (const [index, id] of [
      ...partIds,
      ...parts.map((part) => part.id),
    ].entries()) {
      await attach(client, id, mediaId, `Clip ${index}`);
    }
    const asset = (altText: string) => [
      { video: { mediaId, status, metadata: { altText } } },
    ];
    const read = await api.post(postId);
    expect(read.assets).toEqual(asset("Clip 0"));
    expect(read.metadata.thread).toEqual([
      { text: "Two", assets: asset("Clip 1") },
    ]);
    const [target] = read.targets;
    expect(target?.assets).toEqual(asset("Clip 2"));
    expect(target?.thread).toEqual([{ text: "Last", assets: asset("Clip 3") }]);
    const detail = await api.call(`/posts/${postId}/targets/${channel}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual(target);
    expect(apiPostListSchema.parse(await api.ok("/posts")).posts).toEqual([
      read,
    ]);

    const patch = (json: object) =>
      api.ok(`/posts/${postId}`, { method: "PATCH", json });
    await patch({
      text: "Changed",
      assets: read.assets,
      metadata: {
        thread: read.metadata.thread,
        mastodon: {
          text: target?.text,
          assets: target?.assets,
          thread: target?.thread,
        },
      },
    });
    expect(await api.post(postId)).toMatchObject({
      text: "Changed",
      assets: read.assets,
      metadata: read.metadata,
      targets: read.targets,
    });

    // A script can reuse the same file and can send back a stale status.
    // Only the workspace can decide when it can be published.
    const copy = await api.create({
      text: "",
      saveToDraft: true,
      assets: [{ video: { mediaId, status: "ready" } }],
      channelIds: [channel],
      metadata: { mastodon: { text: "Also here" } },
    });
    expect(copy.assets).toEqual(asset(""));
    expect(copy.targets[0]?.assets).toEqual(copy.assets);
    if (status === "uploading") {
      const refusal = await api.refused(
        `/posts/${copy.id}`,
        {
          method: "PATCH",
          json: { mode: "shareNow" },
        },
        400,
      );
      expect(refusal.message).toContain("still being uploaded");
      expect((await api.post(copy.id)).status).toBe("draft");
    }
  },
);

it.each(["ready", "uploading"] as const)(
  "checks the file kind and workspace (%s) even when a change would keep the same ID",
  async (status) => {
    const { test, api, browser, workspaces, fileId } =
      await editorFiles(status);
    const video = { mediaId: await fileId(videoFile()) };
    const image = { mediaId: await fileId(await photo()) };
    const draft = await api.create({
      text: "One",
      saveToDraft: true,
      assets: [{ video }],
      metadata: { thread: [{ text: "Two", assets: [{ image }] }] },
    });
    const refused = (json: object) =>
      api.refused(
        `/posts/${draft.id}`,
        {
          method: "PATCH",
          json: { text: "Changed", ...json },
        },
        400,
      );
    expect(await refused({ assets: [{ image: video }] })).toMatchObject({
      field: "assets.0.image.mediaId",
    });
    expect(
      await refused({
        metadata: { thread: [{ text: "Two", assets: [{ video: image }] }] },
      }),
    ).toMatchObject({
      field: "metadata.thread.0.assets.0.video.mediaId",
    });
    await refused({ assets: [{ image }, { video }] });
    await refused({ assets: [{ video }, { video }] });
    expect(await api.post(draft.id)).toEqual(draft);
    const live = apiClient(
      test,
      (await makeKey(browser, workspaces.live)).secret,
    );
    expect(
      await live.refused(
        "/posts",
        {
          method: "POST",
          json: { text: "Elsewhere", saveToDraft: true, assets: [{ video }] },
        },
        400,
      ),
    ).toMatchObject({ field: "assets.0.video.mediaId" });
  },
);

it.each(["heic", "avif"])(
  "names both kinds of upload when the file has the %s brand",
  async (brand) => {
    const { api, workspace } = await ready("live");
    // Only the video scanner can tell what the brands in an ftyp box mean.
    const file = box("ftyp", fourCc(brand), be(0, 4), fourCc("mif1"));
    const response = await upload(api, file);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: expect.stringMatching(uploadFormats),
    });
    expect(await kept(workspace)).toEqual([]);
    expect(await intakes(workspace)).toEqual([]);
  },
);

it("takes a video by its bytes, keeps one clean copy and replays its upload", async () => {
  const { api, browser, workspace } = await ready("sandbox");
  const file = videoFile({ brand: "qt  ", location: gpsText, rotation: 90 });
  const headers = { "Idempotency-Key": "clip" };
  // The helper always sends image/jpeg.
  const response = await upload(api, file, headers);
  expect(response.status).toBe(201);
  const media = apiMediaSchema.parse(await response.json());
  expect(media).toMatchObject({
    status: "ready",
    type: "video/quicktime",
    width: 240,
    height: 320,
    duration: 1000,
    frameRate: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    size: file.length,
  });
  const copy = await served(browser, workspace, media.id);
  expect(holds(file, gpsText)).toBe(true);
  expect(holds(copy, gpsText)).toBe(false);
  expect(copy.length).toBe(file.length);
  const again = await upload(api, file, headers);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(media);
  expect((await upload(api, videoFile(), headers)).status).toBe(422);
  expect(await intakes(workspace)).toEqual([]);
  expect(await kept(workspace)).toEqual([`${media.id}/original`]);
  const post = await api.create({
    text: "",
    saveToDraft: true,
    assets: [{ video: { id: media.id } }],
  });
  expect(post.assets).toMatchObject([
    { video: { mediaId: media.id, status: "ready" } },
  ]);
});

it("fetches a video once for a thread and its override, even on a repeat after the URL expires", async () => {
  const url = "https://images.example.com/photo.jpg?token=short-lived";
  let requests = 0;
  const { api, browser, workspace, channel } = await ready("live", {
    interceptNetwork: answerAt("images.example.com", () =>
      ++requests === 1
        ? new Response(
            videoFile({ location: gpsText }) as Uint8Array<ArrayBuffer>,
            {
              headers: { "Content-Type": "image/jpeg" },
            },
          )
        : new Response(null, { status: 403 }),
    ),
  });
  const assets = [{ video: { url, metadata: { altText: "A ferry" } } }];
  const headers = { "Idempotency-Key": "ferry" };
  const json = {
    text: "One",
    channelIds: [channel],
    saveToDraft: true,
    assets,
    metadata: {
      thread: [
        {
          text: "Two",
          assets: [
            {
              video: {
                url: "https://IMAGES.example.com:443/photo.jpg?token=short-lived#t=10",
                metadata: { altText: "A ferry" },
              },
            },
          ],
        },
      ],
      mastodon: { assets, thread: [{ text: "Three", assets }] },
    },
  };
  const made = await api.create(json, headers);
  const replay = await api.call("/posts", { method: "POST", json, headers });
  expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await replay.json()).toEqual(made);
  expect(requests).toBe(1);
  // A fragment, host casing and the default port change no bytes
  // requested. The upload allowance is charged once, even on a replay.
  expect(
    await drizzle(env.DB).select({ count: uploadUses.count }).from(uploadUses),
  ).toEqual([{ count: 105 }]);
  const rows = await rowsOf(browser, workspace);
  expect(rows.media).toMatchObject([
    { kind: "video", status: "ready", type: "video/mp4" },
  ]);
  const id = rows.media[0]?.id ?? "";
  expect(holds(await served(browser, workspace, id), gpsText)).toBe(false);
  expect(rows.partMedia).toHaveLength(4);
  expect(made.assets).toEqual([
    {
      video: { mediaId: id, status: "ready", metadata: { altText: "A ferry" } },
    },
  ]);
  expect(made.metadata.thread[0]?.assets).toEqual(made.assets);
  expect(made.targets[0]?.assets).toEqual(made.assets);
  expect(made.targets[0]?.thread?.[0]?.assets).toEqual(made.assets);
  expect(JSON.stringify(made)).not.toContain("short-lived");
  expect(await intakes(workspace)).toEqual([]);
});

it("replays a refused video without fetching, charging or publishing when the URL starts working", async () => {
  let requests = 0;
  const { api, workspace, channel } = await ready("live", {
    interceptNetwork: answerAt("files.example.com", () =>
      ++requests === 1
        ? new Response("private response", { status: 404 })
        : new Response(videoFile() as Uint8Array<ArrayBuffer>),
    ),
  });
  const json = {
    text: "Ferry",
    mode: "shareNow",
    channelIds: [channel],
    assets: [
      { video: { url: "https://files.example.com/ferry?token=private" } },
    ],
  };
  const request = {
    method: "POST",
    json,
    headers: { "Idempotency-Key": "missing" },
  };
  const first = await api.refused("/posts", request, 400);
  expect(first).toMatchObject({
    field: "assets.0.video.url",
    message: expect.stringContaining("404"),
  });
  expect(first.message).not.toContain("private");
  const again = await api.call("/posts", request);
  expect(again.status).toBe(400);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(first);
  expect(requests).toBe(1);
  expect(
    await drizzle(env.DB).select({ count: uploadUses.count }).from(uploadUses),
  ).toEqual([{ count: 105 }]);
  expect(apiPostListSchema.parse(await api.ok("/posts")).posts).toEqual([]);
  expect(await intakes(workspace)).toEqual([]);
  expect(await kept(workspace)).toEqual([]);
  const made = await api.create(json, { "Idempotency-Key": "available" });
  expect(requests).toBe(2);
  expect((await api.ended(made.id)).status).toBe("sent");
});

it.each(["same", "different"])(
  "honors a concurrent winner with the %s body when a video fails verification",
  async (body) => {
    let finish: (() => void) | undefined;
    const { api, workspace } = await ready("live", {
      interceptNetwork: answerAt("files.example.com", () => {
        if (finish) return new Response(videoFile() as Uint8Array<ArrayBuffer>);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(10));
              finish = () => controller.close();
            },
          }),
        );
      }),
    });
    const json = {
      text: "One",
      saveToDraft: true,
      assets: [{ video: { url: "https://files.example.com/one.mp4" } }],
    };
    const headers = { "Idempotency-Key": "race" };
    const slow = api.call("/posts", { method: "POST", json, headers });
    await vi.waitFor(() => expect(finish).toBeDefined(), patience);
    const winner = await api.create(
      body === "same" ? json : { ...json, text: "Two" },
      headers,
    );
    finish?.();
    const answer = await slow;
    if (body === "same") {
      expect(answer.status).toBe(201);
      expect(answer.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await answer.json()).toEqual(winner);
    } else {
      expect(answer.status).toBe(422);
    }
    const [asset] = winner.assets;
    if (!asset || !("video" in asset)) throw new Error("Expected a video");
    expect(await kept(workspace)).toEqual([`${asset.video.mediaId}/original`]);
    expect(await intakes(workspace)).toEqual([]);
  },
);

it("refuses an unsafe video address without charging for any of the URLs", async () => {
  const { test, api, workspace } = await ready("live");
  const request = {
    method: "POST",
    headers: { "Idempotency-Key": "bad-address" },
    json: {
      text: "A link",
      saveToDraft: true,
      assets: [{ image: { url: sandboxImage } }],
      metadata: {
        thread: [
          {
            text: "A video",
            assets: [{ video: { url: "http://example.test/clip.mp4" } }],
          },
        ],
      },
    },
  };
  const error = await api.refused("/posts", request, 400);
  expect(error.field).toBe("metadata.thread.0.assets.0.video.url");
  const replay = await api.call("/posts", request);
  expect(replay.status).toBe(400);
  expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await replay.json()).toEqual(error);
  expect(asked(test, "example.test")).toHaveLength(0);
  expect(await intakes(workspace)).toEqual([]);
  expect(await drizzle(env.DB).select().from(uploadUses)).toEqual([]);
});

it("does not keep a URL refusal that arrived as the client disconnected", async () => {
  const gone = new AbortController();
  let requests = 0;
  const { test, api, workspace, secret } = await ready("live", {
    interceptNetwork: answerAt("files.example.com", () => {
      if (++requests > 1)
        return new Response(videoFile() as Uint8Array<ArrayBuffer>);
      gone.abort();
      return new Response(null, { status: 404 });
    }),
  });
  const json = {
    text: "Crossing",
    saveToDraft: true,
    assets: [{ video: { url: "https://files.example.com/ferry.mp4" } }],
  };
  const headers = { "Idempotency-Key": "client-gone" };
  const result = await test.browser().send(
    new Request("https://pigy.test/api/v1/posts", {
      method: "POST",
      headers: {
        ...headers,
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(json),
      signal: gone.signal,
    }),
  );
  expect(result.status).toBe(408);
  expect(await intakes(workspace)).toEqual([]);
  await api.create(json, headers);
  expect(requests).toBe(2);
});

it.each([
  ["draft", {}, 200],
  ["draft", { mode: "addToQueue" }, 400],
  ["draft", { mode: "shareNow" }, 400],
  ["scheduled", {}, 400],
  ["scheduled", { mode: "addToQueue" }, 400],
  ["scheduled", { saveToDraft: true }, 200],
] as const)(
  "checks recipients of a %s edit (%j) before fetching as it does at commit",
  async (status, edit, expected) => {
    const { test, api, channel, workspace } = await ready("live");
    const post = await api.create({
      text: "First",
      channelIds: [channel],
      ...(status === "draft"
        ? { saveToDraft: true }
        : {
            mode: "customScheduled",
            dueAt: new Date(
              test.clock.time.getTime() + 3_600_000,
            ).toISOString(),
          }),
    });
    const [listed] = apiChannelListSchema.parse(
      await api.ok("/channels"),
    ).channels;
    await env.WORKSPACE.getByName(workspace).mutate(
      await identityOf(test, workspace),
      "channel.lapse",
      { id: channel, connectedAt: Date.parse(listed?.connectedAt ?? "") },
    );
    const answer = await api.call(`/posts/${post.id}`, {
      method: "PATCH",
      json: { ...edit, assets: [{ image: { url: sandboxImage } }] },
    });
    const body: unknown = await answer.json();
    expect(answer.status, JSON.stringify(body)).toBe(expected);
    if (expected === 400) {
      expect(body).toMatchObject({
        field: "channelIds",
        message: expect.stringContaining("connected again"),
      });
    } else {
      expect(body).toMatchObject({ status: "draft" });
    }
    expect(asked(test, "example.test")).toHaveLength(expected === 400 ? 0 : 1);
  },
);

it.each([408, 429, 503, "unreachable", "interrupted", "timeout"] as const)(
  "can retry a temporary URL failure (%s) with the same key",
  async (failure) => {
    let requests = 0;
    const { api } = await ready("live", {
      assetTimeoutMs: 200,
      interceptNetwork: answerAt("files.example.com", (url, signal) => {
        if (++requests > 1)
          return new Response(videoFile() as Uint8Array<ArrayBuffer>);
        if (failure === "timeout") {
          return new Response(
            new ReadableStream({
              start(controller) {
                signal?.addEventListener("abort", () =>
                  controller.error(signal.reason),
                );
              },
            }),
          );
        }
        if (failure === "unreachable") throw new TypeError(url);
        if (failure === "interrupted") {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error(url));
              },
            }),
          );
        }
        return new Response(null, { status: failure });
      }),
    });
    const json = {
      text: "Try again",
      saveToDraft: true,
      assets: [
        { video: { url: "https://files.example.com/one?token=private" } },
      ],
    };
    const headers = { "Idempotency-Key": "temporary" };
    const refused = await api.refused(
      "/posts",
      { method: "POST", json, headers },
      400,
    );
    expect(refused.field).toBe("assets.0.video.url");
    expect(refused.message).not.toContain("private");
    await api.create(json, headers);
    expect(requests).toBe(2);
  },
);

it("keeps video URLs within the upload budget and refuses an impossible request before fetching", async () => {
  const { test, api, workspace } = await ready("live");
  const part = (suffix: string) => ({
    text: "",
    assets: [{ video: { url: sandboxVideo + suffix } }],
  });
  const json = {
    ...part("?one"),
    saveToDraft: true,
    metadata: { thread: [part("?two"), part("?three")] },
  };
  expect(
    await api.refused("/posts", { method: "POST", json }, 400),
  ).toMatchObject({
    field: "metadata.thread.1.assets.0.video.url",
  });
  expect(asked(test, "example.test")).toHaveLength(0);
  // Two videos count as two full 512 MiB uploads of 103 chunks
  // plus two requests each. A repeated URL costs nothing more.
  const made = await api.create({
    ...json,
    metadata: { thread: [part("?two"), part("?one")] },
  });
  expect(made.metadata.thread[1]?.assets).toEqual(made.assets);
  expect(asked(test, "example.test")).toHaveLength(2);
  expect(
    await drizzle(env.DB).select({ count: uploadUses.count }).from(uploadUses),
  ).toEqual([{ count: 210 }]);
  await api.refused(
    "/posts",
    { method: "POST", json: { ...part("?three"), saveToDraft: true } },
    429,
  );
  expect(asked(test, "example.test")).toHaveLength(2);
  expect(await intakes(workspace)).toEqual([]);
});

it("never asks either address of this app for a video, even after a redirect", async () => {
  const { test, api, workspace } = await ready("live", {
    env: { APP_URL: "https://published.example" },
    interceptNetwork: answerAt("redirect.example", () =>
      Response.redirect("https://published.example/clip"),
    ),
  });
  for (const host of ["pigy.test", "published.example", "redirect.example"]) {
    const url = `https://${host}/clip?token=short-lived`;
    const refused = await api.refused(
      "/posts",
      {
        method: "POST",
        json: {
          text: "",
          saveToDraft: true,
          assets: [{ video: { url } }],
        },
      },
      400,
    );
    expect(refused.field).toBe("assets.0.video.url");
    expect(refused.message).not.toContain("short-lived");
    test.advance(60_000);
  }
  expect(asked(test, "published.example")).toEqual([]);
  expect(asked(test, "pigy.test")).toEqual([]);
  expect(await intakes(workspace)).toEqual([]);
});

it("drops a video when another URL fails and keeps signed addresses out of errors", async () => {
  const { api, workspace, browser } = await ready("live", {
    interceptNetwork: answerAt(
      "bad.example",
      (url) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(url));
            },
          }),
        ),
    ),
  });
  const errors = expectErrors();
  const refused = await api.refused(
    "/posts",
    {
      method: "POST",
      json: {
        text: "",
        saveToDraft: true,
        assets: [{ video: { url: sandboxVideo } }],
        metadata: {
          thread: [
            {
              text: "",
              assets: [
                { image: { url: "https://bad.example/file?secret=private" } },
              ],
            },
          ],
        },
      },
    },
    400,
  );
  expect(refused.field).toBe("metadata.thread.0.assets.0.image.url");
  expect(refused.message).not.toContain("private");
  expect(saidBy(errors)).toEqual([]);
  expect(await rowsOf(browser, workspace)).toEqual({
    media: [],
    partMedia: [],
  });
  expect(await kept(workspace)).toEqual([]);
  expect(await intakes(workspace)).toEqual([]);
});

it("requires the requested kind, including when a URL is named twice", async () => {
  const url = "https://images.example.com/photo.jpg";
  let requests = 0;
  const { api, browser, workspace } = await ready("live", {
    interceptNetwork: answerAt("images.example.com", () => {
      requests++;
      return new Response(videoFile() as Uint8Array<ArrayBuffer>);
    }),
  });
  const image = { image: { url } };
  const video = { video: { url: `${url}#t=10` } };
  const refused = await api.refused(
    "/posts",
    {
      method: "POST",
      json: {
        text: "Mixed",
        saveToDraft: true,
        assets: [image],
        metadata: { thread: [{ text: "Two", assets: [video] }] },
      },
    },
    400,
  );
  expect(refused.field).toBe("metadata.thread.0.assets.0.video.url");
  expect(requests).toBe(0);
  expect(await refusedImage(api, url)).toBe(
    "The file is not an image that pigy takes: JPEG, PNG, WebP or GIF.",
  );
  const wrongVideo = await api.refused(
    "/posts",
    {
      method: "POST",
      json: {
        text: "Movie",
        saveToDraft: true,
        assets: [{ video: { url: sandboxImage } }],
      },
    },
    400,
  );
  expect(wrongVideo).toMatchObject({
    field: "assets.0.video.url",
    message:
      "assets.0.video.url: The file is not a video that pigy takes: MP4 or QuickTime.",
  });
  expect(await rowsOf(browser, workspace)).toEqual({
    media: [],
    partMedia: [],
  });
  expect(await intakes(workspace)).toEqual([]);
  expect(await kept(workspace)).toEqual([]);
});

it("fetches a video in a sandbox only from its own web and publishes the edited draft to all four networks", async () => {
  const { test, api, channel, browser, workspace } = await ready("sandbox");
  const channelIds = [channel];
  for (const connect of [
    connectBlueskyInSandbox,
    connectLinkedInInSandbox,
    connectThreadsInSandbox,
  ]) {
    const { channel } = await connect(browser, workspace);
    if (!channel) throw new Error("Missing simulated channel");
    channelIds.push(channel);
  }
  const post = await api.create({
    text: "Ferry",
    channelIds,
    saveToDraft: true,
  });
  const patch = (url: string) => ({
    method: "PATCH",
    json: {
      assets: [{ video: { url, metadata: { altText: "A ferry crossing" } } }],
    },
  });
  const url = sandboxVideo;
  const path = `/posts/${post.id}`;
  expect(
    await api.refused(path, patch("https://elsewhere.test/clip.mp4"), 400),
  ).toMatchObject({
    field: "assets.0.video.url",
    message: expect.stringContaining(url),
  });
  await api.ok(path, patch(url));
  const read = await api.post(post.id);
  expect(read.assets).toMatchObject([{ video: { status: "ready" } }]);
  await api.ok(path, {
    method: "PATCH",
    json: { text: "", assets: read.assets, mode: "shareNow" },
  });
  expect(await api.ended(post.id)).toMatchObject({ status: "sent" });
  const response = await browser.fetch("/api/sandbox/feed?marks=1");
  const { accounts } = sandboxFeedSchema.parse(await response.json());
  const sent = accounts.flatMap(({ network, posts }) =>
    posts.map(({ video }) => ({ network, video })),
  );
  expect(sent.map(({ network }) => network).sort()).toEqual([
    "bluesky",
    "linkedin",
    "mastodon",
    "threads",
  ]);
  for (const { network, video } of sent) {
    expect(video).toMatchObject({
      width: 320,
      height: 240,
      alt: network === "linkedin" ? "" : "A ferry crossing",
    });
  }
  expect(test.network.requests).toEqual([]);
});

it("names an image by its ID only in its own workspace, and refuses one that is not there", async () => {
  const { test, browser, workspaces, api } = await ready("live");
  const sandbox = apiClient(
    test,
    (await makeKey(browser, workspaces.sandbox)).secret,
  );
  const response = await upload(sandbox, await photo());
  const { id } = apiMediaSchema.parse(await response.json());
  for (const mediaId of [id, "01939c2e-0000-7000-8000-000000000000"]) {
    expect(
      await api.refused(
        "/posts",
        {
          method: "POST",
          json: {
            text: "x",
            saveToDraft: true,
            assets: [{ image: { mediaId } }],
          },
        },
        400,
      ),
    ).toMatchObject({ field: "assets.0.image.mediaId" });
  }
});

it("changes the images of a post as a part of a draft is changed, and keeps those that a change names again", async () => {
  const { browser, workspace, api } = await ready("live");
  const [first, second] = await Promise.all([photo(), photo(200, 300)]);
  const one = apiMediaSchema.parse(
    await (await upload(api, first as Uint8Array)).json(),
  );
  const two = apiMediaSchema.parse(
    await (await upload(api, second as Uint8Array)).json(),
  );
  const asset = (mediaId: string, altText = "") => ({
    image: { mediaId, metadata: { altText } },
  });
  const draft = await api.create({
    text: "Two images",
    saveToDraft: true,
    assets: [asset(one.id, "One")],
    metadata: { thread: [{ text: "Second", assets: [asset(two.id)] }] },
  });
  const patch = async (json: unknown): Promise<ApiPost> =>
    apiPostSchema.parse(
      await api.ok(`/posts/${draft.id}`, { method: "PATCH", json }),
    );
  const rowIds = async () =>
    (await rowsOf(browser, workspace)).partMedia.map(({ id }) => id).sort();
  const before = await rowIds();

  // The same image again, with another description: the row stays.
  expect(
    (await patch({ assets: [asset(one.id, "The first")] })).assets,
  ).toMatchObject([
    { image: { mediaId: one.id, metadata: { altText: "The first" } } },
  ]);
  expect(await rowIds()).toEqual(before);

  // A part of the thread that is named without images keeps its own.
  const kept = await patch({ metadata: { thread: [{ text: "Changed" }] } });
  expect(kept.metadata.thread).toMatchObject([
    { text: "Changed", assets: [{ image: { mediaId: two.id } }] },
  ]);

  // Other images take the place of those that the part had, and none
  // takes them all away. A new part has the images that it names.
  const swapped = await patch({
    assets: [asset(two.id), asset(one.id)],
    metadata: {
      thread: [
        { text: "Changed", assets: [] },
        { text: "Third", assets: [asset(one.id, "Again")] },
      ],
    },
  });
  expect(swapped.assets.map(imageId)).toEqual([two.id, one.id]);
  expect(swapped.metadata.thread).toMatchObject([
    { text: "Changed", assets: [] },
    { text: "Third", assets: [{ image: { mediaId: one.id } }] },
  ]);
});

it("keeps omitted thread attachments by position for each account of the same service", async () => {
  const { api, client, fileId, browser, workspace, channel } =
    await editorFiles("uploading");
  const grace = await connectInSandbox(
    browser,
    workspace,
    `@grace@${sandboxMastodonDomain}`,
  );
  const { postId, partIds } = await writeDraft(
    client,
    workspace,
    "Post",
    "Reply",
  );
  const base = await fileId(await photo());
  await attach(client, partIds[0] ?? "", base, "First");
  await attach(client, partIds[1] ?? "", base, "Second");

  // The editor can give two accounts of one service different files.
  for (const [channelId, alt] of [
    [channel, "Ada"],
    [grace.channel ?? "", "Grace"],
  ] as const) {
    const parts = [
      { id: newId(), text: "One" },
      { id: newId(), text: "Two" },
    ];
    client.mutate("target.add", { id: newId(), postId, channelId });
    client.mutate("target.customize", { postId, channelId, parts });
    expect(await client.confirmed()).toEqual([]);
    await attach(client, parts[1]?.id ?? "", await fileId(videoFile()), alt);
  }
  const before = await api.post(postId);
  const patch = async (json: object) =>
    apiPostSchema.parse(
      await api.ok(`/posts/${postId}`, { method: "PATCH", json }),
    );
  const edited = await patch({
    metadata: {
      thread: [{ text: "Changed" }],
      mastodon: {
        text: "New",
        thread: [{ text: "Updated" }, { text: "Added" }],
      },
    },
  });
  expect(edited.metadata.thread[0]?.assets).toEqual(
    before.metadata.thread[0]?.assets,
  );
  for (const target of before.targets) {
    // Omitted first-part assets copy the post's, even on a replacement.
    expect(
      edited.targets.find((item) => item.channelId === target.channelId),
    ).toMatchObject({
      text: "New",
      assets: before.assets,
      thread: [
        { text: "Updated", assets: target.thread?.[0]?.assets },
        { text: "Added", assets: [] },
      ],
    });
  }
  const cleared = await patch({
    channelIds: [channel],
    metadata: {
      mastodon: { assets: [], thread: [{ text: "Clear", assets: [] }] },
    },
  });
  expect(cleared.targets).toMatchObject([
    { channelId: channel, assets: [], thread: [{ text: "Clear", assets: [] }] },
  ]);
  const added = await patch({
    channelIds: before.channelIds,
    metadata: { mastodon: { thread: [{ text: "Reply" }] } },
  });
  // A new override never inherits the post's later attachments.
  for (const target of added.targets) {
    expect(target.assets).toEqual(before.assets);
    expect(target.thread).toEqual([{ text: "Reply", assets: [] }]);
  }
});

it("gives the channels of a service images of their own, or the post's where it names none", async () => {
  const { api, channel } = await ready("live");
  const image = apiMediaSchema.parse(
    await (await upload(api, await photo())).json(),
  );
  const asset = { image: { mediaId: image.id, metadata: { altText: "Own" } } };
  const post = await api.create({
    text: "Post",
    saveToDraft: true,
    channelIds: [channel],
    assets: [asset],
    metadata: { mastodon: { text: "For Mastodon" } },
  });
  // Customized, as the editor does it: with the images of the post.
  expect(post.targets).toMatchObject([
    {
      customized: true,
      text: "For Mastodon",
      assets: [{ image: { mediaId: image.id } }],
      thread: [],
    },
  ]);
  const own = apiPostSchema.parse(
    await api.ok(`/posts/${post.id}`, {
      method: "PATCH",
      json: {
        metadata: {
          mastodon: {
            text: "No image",
            assets: [],
            thread: [{ text: "One", assets: [asset] }],
          },
        },
      },
    }),
  );
  expect(own.assets).toMatchObject([{ image: { mediaId: image.id } }]);
  expect(own.targets).toMatchObject([
    {
      text: "No image",
      assets: [],
      thread: [{ text: "One", assets: [{ image: { mediaId: image.id } }] }],
    },
  ]);
});

it.each([
  ["linkedin", connectLinkedInInSandbox],
  ["threads", connectThreadsInSandbox],
] as const)(
  "publishes an image fetched for a post on %s with its description",
  async (service, connect) => {
    const context = await startedApi();
    const { test, browser, workspaces } = context;
    const { channel } = await connect(browser, workspaces.sandbox);
    const { secret } = await makeKey(browser, workspaces.sandbox);
    const api = apiClient(test, secret);
    const post = await api.create({
      text: "Evening",
      channelIds: [channel],
      mode: "shareNow",
      assets: [
        { image: { url: sandboxImage, metadata: { altText: "Sunset" } } },
      ],
    });
    expect((await api.ended(post.id)).targets).toMatchObject([
      { service, status: "sent" },
    ]);
    expect(await publishedImages(context, "sandbox")).toEqual([
      { alt: "Sunset", width: 120, height: 80 },
    ]);
  },
);

it("names the video description or the whole thread when a network checks the parts together", async () => {
  const { api, channel, browser, workspace } = await ready("sandbox");
  const linkedin = await connectLinkedInInSandbox(browser, workspace);
  const refuse = (json: object) =>
    api.refused(
      "/posts",
      {
        method: "POST",
        json: {
          text: "Ferry",
          mode: "shareNow",
          channelIds: [channel, linkedin.channel],
          ...json,
        },
      },
      400,
    );
  const assets = [{ video: { url: sandboxVideo } }];
  const metadata = { altText: "x".repeat(1501) };
  expect(
    await refuse({ assets: [{ video: { url: sandboxVideo, metadata } }] }),
  ).toMatchObject({ field: "assets.0.video.metadata.altText" });
  // The two parts can each have a video. LinkedIn combines them.
  expect(
    await refuse({
      assets,
      metadata: { linkedin: { thread: [{ text: "Again", assets }] } },
    }),
  ).toMatchObject({ field: "metadata.linkedin.thread" });
});

it("names the image description to edit in the post or the service override", async () => {
  const { api, fileId, channel } = await editorFiles("ready");
  const image = { mediaId: await fileId(await photo()) };
  const assets = [
    { image },
    { image: { ...image, metadata: { altText: "x".repeat(4087) } } },
  ];
  const thread = [{ text: "Second" }, { text: "Third", assets }];
  const draft = await api.create({
    text: "First",
    channelIds: [channel],
    saveToDraft: true,
  });
  const refuse = (edit: object) =>
    api.refused(
      `/posts/${draft.id}`,
      { method: "PATCH", json: { mode: "shareNow", ...edit } },
      400,
    );

  expect(await refuse({ metadata: { thread } })).toMatchObject({
    field: "metadata.thread.1.assets.1.image.metadata.altText",
  });
  expect(await refuse({ metadata: { mastodon: { thread } } })).toMatchObject({
    field: "metadata.mastodon.thread.1.assets.1.image.metadata.altText",
  });
  // Only the text is customized. The first part gets the post's images.
  expect(
    await refuse({ assets, metadata: { mastodon: { text: "Own" } } }),
  ).toMatchObject({ field: "assets.1.image.metadata.altText" });
  expect(await api.post(draft.id)).toEqual(draft);
});

it("keeps nothing of the image it fetched when its description is too long for LinkedIn", async () => {
  const { browser, workspaces, api } = await ready("sandbox");
  const { channel } = await connectLinkedInInSandbox(
    browser,
    workspaces.sandbox,
  );
  expect(
    await api.refused(
      "/posts",
      {
        method: "POST",
        json: {
          text: "A picture",
          channelIds: [channel],
          mode: "shareNow",
          assets: [
            {
              image: {
                url: sandboxImage,
                metadata: { altText: "x".repeat(4087) },
              },
            },
          ],
        },
      },
      400,
    ),
  ).toMatchObject({
    field: "assets.0.image.metadata.altText",
    message: expect.stringContaining("4087 characters. LinkedIn takes 4086"),
  });
  // The image was fetched and taken in before the workspace refused the
  // post. The transaction rolls back and the Worker deletes the files.
  expect(await rowsOf(browser, workspaces.sandbox)).toEqual({
    media: [],
    partMedia: [],
  });
  await vi.waitFor(async () => {
    expect(await kept(workspaces.sandbox)).toEqual([]);
  }, patience);
});

it("needs the scope media:write to upload, which a key of the posts alone does not have", async () => {
  const { test, browser, workspace } = await ready("live");
  const posts = apiClient(
    test,
    (
      await makeKey(browser, workspace, {
        scopes: ["posts:read", "posts:write"],
      })
    ).secret,
  );
  const refused = await upload(posts, await photo());
  expect(refused.status).toBe(403);
  expect((await upload(posts, videoFile())).status).toBe(403);
  // A post can name an image by its address without it.
  expect(
    (
      await posts.create({
        text: "x",
        saveToDraft: true,
        assets: [{ image: { url: sandboxImage } }],
      })
    ).assets,
  ).toHaveLength(1);
});

it("counts what a person uploads with their keys and in the app together, and says when to come again", async () => {
  const { test, api } = await ready("live");
  const { id: owner } = (await api.ok("/account")) as { id: string };
  // Nearly all of the minute used up, as forty images of the app would.
  const minute = Math.floor(test.clock.time.getTime() / 60_000) * 60_000;
  await drizzle(env.DB)
    .insert(uploadUses)
    .values({
      userId: owner,
      windowStart: minute,
      count: uploadRequestsPerMinute - 2,
    });
  const file = await photo();
  // A file of one chunk counts as three requests of the app: the one
  // that begins an upload, its chunk, and the one that completes it.
  const refused = await upload(api, file);
  expect(refused.status).toBe(429);
  expect(refused.headers.get("Retry-After")).toBe("60");
  expect(await refused.json()).toMatchObject({ error: "LimitReachedError" });
  // And so is a post that names an image by its address.
  expect(
    (
      await api.call("/posts", {
        method: "POST",
        json: {
          text: "x",
          saveToDraft: true,
          assets: [{ image: { url: sandboxImage } }],
        },
      })
    ).status,
  ).toBe(429);
  test.advance(60_000);
  expect((await upload(api, file)).status).toBe(201);
});

it("makes one image of a file that is sent twice under one Idempotency-Key, and refuses another file under it", async () => {
  const { test, workspace, api } = await ready("live");
  const file = await photo();
  const first = await upload(api, file, { "Idempotency-Key": "photo-1" });
  expect(first.status).toBe(201);
  const made = apiMediaSchema.parse(await first.json());
  const again = await upload(api, file, { "Idempotency-Key": "photo-1" });
  expect(again.status).toBe(201);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(apiMediaSchema.parse(await again.json())).toEqual(made);
  const other = await upload(api, await photo(100, 100), {
    "Idempotency-Key": "photo-1",
  });
  expect(other.status).toBe(422);
  // What the repeat and the refused request stored is gone again.
  await Promise.all(test.keptAlive);
  expect(await intakes(workspace)).toEqual([]);
  await vi.waitFor(async () => {
    expect(await kept(workspace)).toEqual([
      `${made.id}/original`,
      `${made.id}/thumbnail`,
    ]);
  }, patience);
});

it("charges videos at their full size without using the image allowance of the API", async () => {
  const { test, browser, workspace, api } = await ready("live");
  const client = new SyncClient();
  await client.connect(browser, workspace);
  const identity = await identityOf(test, workspace);
  const file = videoFile();
  const video = await uploadInApp(browser, client, workspace, file);
  const object = objectOf(workspace);
  expect((await object.mediaUpload(identity, video.id))?.held).toBe(
    file.length,
  );

  // Pending files reserve their declared size. Fill the remaining space
  // with rows alone and check the first upload that would exceed it.
  for (
    let left = maxWorkspaceVideoBytes - file.length;
    left > 0;
    left -= maxVideoBytes
  ) {
    await createMedia(client, file, { size: Math.min(left, maxVideoBytes) });
  }
  expect((await upload(api, await photo())).status).toBe(201);
  expect((await object.mediaUpload(identity, video.id))?.held).toBe(
    maxWorkspaceVideoBytes,
  );
  const refused = await upload(api, file);
  expect(refused.status).toBe(413);
  expect(await refused.json()).toMatchObject({
    message: expect.stringContaining("holds as many videos as it can"),
  });
  expect(await intakes(workspace)).toEqual([]);
  const extra = await createMedia(client, file);
  const response = await browser.fetch(mediaUploadPath(workspace, extra), {
    method: "POST",
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    message: expect.stringContaining("holds as many videos as it can"),
  });
});

it("refuses an image that would take a workspace past the bytes of images that it holds", async () => {
  const { workspace, api } = await ready("live");
  // Rows that say that the workspace holds 2 GiB of images, without the
  // bytes: the count goes by the rows.
  await runInDurableObject(objectOf(workspace), (_, state) => {
    const size = 20 * 1024 * 1024;
    for (let index = 0; index * size < maxWorkspaceMediaBytes; index++) {
      state.storage.sql.exec(
        `insert into media (id, kind, status, name, type, size, width, height, animated, created_at)
         values (?, 'image', 'ready', '', 'image/png', ?, 1, 1, 0, 0)`,
        `01939c2e-0000-7000-8000-${String(index).padStart(12, "0")}`,
        size,
      );
    }
  });
  const response = await upload(api, await photo());
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    message: expect.stringContaining("holds as many images as it can"),
  });
  await vi.waitFor(async () => {
    expect(
      (await kept(workspace)).filter((key) => !key.startsWith("01939c2e")),
    ).toEqual([]);
  }, patience);
});

it("refuses edits of missing, sending and sent posts before fetching or charging for URLs", async () => {
  const held = gate((request) => request === postStatus);
  const { api, test, channel, workspace } = await ready("live", {
    interceptNetwork: held.intercept,
  });
  const edit = async (id: string, key: string, status: number) => {
    const path = `/posts/${id}`;
    const request = {
      method: "PATCH",
      headers: { "Idempotency-Key": key },
      json: { assets: [{ video: { url: sandboxVideo } }] },
    };
    const refused = await api.refused(path, request, status);
    const again = await api.call(path, request);
    expect(again.status).toBe(status);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await again.json()).toEqual(refused);
    expect(asked(test, "example.test")).toEqual([]);
    expect(await drizzle(env.DB).select().from(uploadUses)).toEqual([]);
    expect(await intakes(workspace)).toEqual([]);
  };
  await edit(newId(), "missing", 404);
  held.close();
  const post = await api.create({
    text: "Now",
    mode: "shareNow",
    channelIds: [channel],
  });
  await held.reached();
  await edit(post.id, "sending", 409);
  held.open();
  expect((await api.ended(post.id)).status).toBe("sent");
  await edit(post.id, "sent", 409);
});

it("checks the selected channels before fetching or charging for URLs", async () => {
  const { test, api, channel } = await ready("live");
  const refuse = (fields: object) =>
    api.refused(
      "/posts",
      {
        method: "POST",
        json: {
          text: "One",
          mode: "shareNow",
          assets: [{ video: { url: sandboxVideo } }],
          ...fields,
        },
      },
      400,
    );
  expect((await refuse({})).field).toBe("channelIds");
  expect((await refuse({ channelIds: [newId()] })).field).toBe("channelIds");
  expect(
    (
      await refuse({
        channelIds: [channel],
        metadata: { bluesky: { text: "No such account" } },
      })
    ).field,
  ).toBe("metadata.bluesky");
  expect(asked(test, "example.test")).toEqual([]);
  expect(await drizzle(env.DB).select().from(uploadUses)).toEqual([]);
});

it("checks an edit again if the draft disappears during the fetch", async () => {
  const held = gate((request) => request === `GET ${sandboxVideo}`);
  const { api, workspace } = await ready("live", {
    interceptNetwork: held.intercept,
  });
  const post = await api.create({ text: "Draft", saveToDraft: true });
  const path = `/posts/${post.id}`;
  held.close();
  const edit = api.call(path, {
    method: "PATCH",
    json: { assets: [{ video: { url: sandboxVideo } }] },
  });
  await held.reached();
  expect((await api.call(path, { method: "DELETE" })).status).toBe(204);
  held.open();
  expect((await edit).status).toBe(404);
  expect(await intakes(workspace)).toEqual([]);
  expect(await kept(workspace)).toEqual([]);
});

it("refuses a full video store before fetching or charging and keeps the refusal after space is freed", async () => {
  const { test, api, browser, workspace } = await ready("live");
  const client = new SyncClient();
  await client.connect(browser, workspace);
  const file = videoFile();
  for (let left = maxWorkspaceVideoBytes; left > 0; left -= maxVideoBytes) {
    await createMedia(client, file, { size: Math.min(left, maxVideoBytes) });
  }
  const request = {
    method: "POST",
    headers: { "Idempotency-Key": "full" },
    json: {
      text: "Two files",
      saveToDraft: true,
      assets: [{ image: { url: sandboxImage } }],
      metadata: {
        thread: [{ text: "", assets: [{ video: { url: sandboxVideo } }] }],
      },
    },
  };
  const first = await api.refused("/posts", request, 413);
  expect(first.message).toContain("holds as many videos as it can");
  test.advance(unattachedMs + 1);
  await look(workspace);
  const again = await api.call("/posts", request);
  expect(again.status).toBe(413);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(first);
  expect(asked(test, "example.test")).toEqual([]);
  expect(await drizzle(env.DB).select().from(uploadUses)).toEqual([]);
  expect(await intakes(workspace)).toEqual([]);
  await api.create(request.json);
});

it("refuses an Idempotency-Key that is no key before it fetches an image", async () => {
  const { test, api } = await ready("live");
  const before = test.network.requests.length;
  const response = await api.call("/posts", {
    method: "POST",
    json: {
      text: "x",
      saveToDraft: true,
      assets: [{ image: { url: sandboxImage } }],
    },
    headers: { "Idempotency-Key": "two words" },
  });
  expect(response.status).toBe(400);
  // A request that is refused for its header asks nobody for anything.
  expect(test.network.requests.slice(before)).toEqual([]);
});

it("answers a repeated post even when the image address no longer works", async () => {
  const file = await photo();
  let requests = 0;
  const { api } = await ready("live", {
    interceptNetwork: answerAt("images.example.com", () =>
      ++requests === 1
        ? new Response(file as Uint8Array<ArrayBuffer>)
        : new Response(null, { status: 403 }),
    ),
  });
  const headers = { "Idempotency-Key": "expiring-image" };
  const json = {
    text: "A pier",
    saveToDraft: true,
    assets: [{ image: { url: "https://images.example.com/one.jpg" } }],
  };
  const first = await api.create(json, headers);
  const again = await api.call("/posts", { method: "POST", json, headers });
  expect(again.status).toBe(201);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(first);
  const changed = await api.call("/posts", {
    method: "POST",
    json: { ...json, text: "A different post" },
    headers,
  });
  expect(changed.status).toBe(422);
  expect(requests).toBe(1);
});

it("keeps a post key for its API key alone and takes the images afresh after 30 days", async () => {
  const { api, browser, test, workspace } = await ready("live");
  const other = apiClient(test, (await makeKey(browser, workspace)).secret);
  const json = {
    text: "One",
    saveToDraft: true,
    assets: [{ image: { url: sandboxImage } }],
  };
  const headers = { "Idempotency-Key": "old-image" };
  const first = await api.create(json, headers);
  expect((await other.create(json, headers)).id).not.toBe(first.id);
  // No intervening write prunes expired keys in an idle workspace.
  test.advance(keyLifetimeMs + 1);
  const later = await api.create(json, headers);
  expect(later.id).not.toBe(first.id);
  expect(asked(test, "example.test")).toHaveLength(3);
});

it("answers a repeated edit from the post as it is now, without fetching the image again", async () => {
  const { api, test } = await ready("live");
  const post = await api.create({ text: "First", saveToDraft: true });
  const path = `/posts/${post.id}`;
  const edit = {
    method: "PATCH",
    json: { assets: [{ image: { url: sandboxImage } }] },
    headers: { "Idempotency-Key": "edit-1" },
  };
  await api.ok(path, edit);
  const current = await api.ok(path, {
    method: "PATCH",
    json: { text: "Last" },
  });
  const again = await api.call(path, edit);
  expect(again.status).toBe(200);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(current);
  await Promise.all(test.keptAlive);
  expect(asked(test, "example.test")).toHaveLength(1);
});

it("deletes what it fetched for a post that loses a race under the same key", async () => {
  const file = await photo();
  let finish: (() => void) | undefined;
  const { test, workspace, api } = await ready("live", {
    interceptNetwork: answerAt("images.example.com", () => {
      if (finish) return new Response(file as Uint8Array<ArrayBuffer>);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            finish = () => {
              controller.enqueue(file);
              controller.close();
            };
          },
        }),
      );
    }),
  });
  const body = {
    text: "x",
    saveToDraft: true,
    assets: [{ image: { url: "https://images.example.com/one.jpg" } }],
  };
  // Both requests start before either has a result. The first finishes
  // last, so it must check the key again when it tries to commit.
  const headers = { "Idempotency-Key": "post-1" };
  const slow = api.call("/posts", { method: "POST", json: body, headers });
  await vi.waitFor(() => expect(finish).toBeDefined(), patience);
  const first = await api.create(body, headers);
  const made = imageId(first.assets[0]);
  finish?.();
  const again = await slow;
  expect(again.status).toBe(201);
  expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await again.json()).toEqual(first);
  await Promise.all(test.keptAlive);
  expect(await intakes(workspace)).toEqual([]);
  await vi.waitFor(async () => {
    expect(await kept(workspace)).toEqual([
      `${made}/original`,
      `${made}/thumbnail`,
    ]);
  }, patience);
});

it("releases every reservation after a bad file, including addresses the request never reached", async () => {
  let requests = 0;
  const { test, api, workspace } = await ready("live", {
    interceptNetwork: answerAt("images.example.com", () => {
      requests++;
      return new Response(null, { status: 404 });
    }),
  });
  await api.refused(
    "/posts",
    {
      method: "POST",
      json: {
        text: "First",
        saveToDraft: true,
        metadata: {
          thread: Array.from(
            { length: assetLimits.atOnce + 1 },
            (_, index) => ({
              text: "Another",
              assets: [
                { image: { url: `https://images.example.com/${index}` } },
              ],
            }),
          ),
        },
      },
    },
    400,
  );
  expect(requests).toBe(assetLimits.atOnce);
  expect((await upload(api, new Uint8Array([0]))).status).toBe(400);
  await Promise.all(test.keptAlive);
  expect(await intakes(workspace)).toEqual([]);
});

describe("the uploads on their way in one workspace", () => {
  const image = () => ({
    id: newId(),
    name: "image",
    type: "image/png" as const,
    width: 10,
    height: 10,
    animated: false,
    size: 100,
  });

  async function onePlaceLeft() {
    const context = await ready("live");
    const client = new SyncClient();
    await client.connect(context.browser, context.workspace);
    client.send({
      type: "mutate",
      mutations: Array.from({ length: maxUploading - 1 }, () =>
        client.mutation("media.create", image()),
      ),
    });
    expect(await client.confirmed()).toEqual([]);
    return { ...context, client };
  }

  it("lets a client retry if the database cannot count the reservations", async () => {
    const { workspace, client, browser } = await onePlaceLeft();
    const errors = expectErrors();
    const full = await runInDurableObject(objectOf(workspace), (_, state) => {
      const { sql } = state.storage;
      const exec = sql.exec.bind(sql);
      return vi.spyOn(sql, "exec").mockImplementation((query, ...values) => {
        if (query.includes('"api_intake"') && query.includes("count(")) {
          throw new Error("database or disk is full: SQLITE_FULL");
        }
        return exec(query, ...values);
      });
    });
    onTestFinished(() => full.mockRestore());
    const mutation = client.mutate("media.create", image());
    // A rejection is final. A failed storage read should leave the
    // mutation unconfirmed and close the socket for a retry.
    expect(await client.closed).toMatchObject({ code: syncCloseCodes.failure });
    expect(saidBy(errors)).not.toEqual([]);
    full.mockRestore();
    await client.connect(browser, workspace);
    client.send({ type: "mutate", mutations: [mutation] });
    expect(await client.confirmed()).toEqual([]);
  });

  it("reserves the whole request before fetching and counts the uploads of the app", async () => {
    const { api, test, workspace } = await onePlaceLeft();
    const response = await api.call("/posts", {
      method: "POST",
      json: {
        text: "Two",
        saveToDraft: true,
        assets: [
          { image: { url: sandboxImage } },
          { image: { url: webImages.moved } },
        ],
      },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(asked(test, "example.test")).toEqual([]);
    expect(await intakes(workspace)).toEqual([]);
    // A repeated address needs only the one place. The transaction that
    // turns a reservation into a ready image must not count it twice.
    const post = await api.create({
      text: "One",
      saveToDraft: true,
      assets: [{ image: { url: sandboxImage } }],
      metadata: {
        thread: [{ text: "Again", assets: [{ image: { url: sandboxImage } }] }],
      },
    });
    expect(post.assets).toEqual(post.metadata.thread[0]?.assets);
    expect((await upload(api, await photo())).status).toBe(201);
  });

  it("admits only one of two competing requests before any writes to the bucket", async () => {
    const { test, workspace, api } = await onePlaceLeft();
    const identity = await identityOf(test, workspace);
    const object = objectOf(workspace);
    const begin = () => object.beginIntake(identity, [newId()]);
    expect((await Promise.all([begin(), begin()])).sort()).toEqual([
      "full",
      "reserved",
    ]);
    expect(await intakes(workspace)).toHaveLength(1);
    const bucket = Object.getPrototypeOf(env.MEDIA) as R2Bucket;
    const writes = vi.spyOn(bucket, "put");
    onTestFinished(() => writes.mockRestore());
    expect((await upload(api, await photo())).status).toBe(429);
    expect(writes).not.toHaveBeenCalled();
    // The request that took the last place never returned.
    test.advance(intakeLifetimeMs);
    await look(workspace);
    expect((await upload(api, await photo())).status).toBe(201);
  });

  it.each(["image", "video"] as const)(
    "refuses an editor upload (%s) while the API holds the last place and frees it when the request fails",
    async (kind) => {
      const { test, workspace, secret, client, api } = await onePlaceLeft();
      let end = () => {};
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          end = () => controller.close();
        },
      });
      const sending = test.browser().send(
        new Request("https://pigy.test/api/v1/media", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
          body,
          duplex: "half",
        } as RequestInit),
      );
      await vi.waitFor(
        async () => expect(await intakes(workspace)).toHaveLength(1),
        patience,
      );
      const last =
        kind === "image"
          ? image()
          : {
              id: newId(),
              kind,
              name: "video",
              ...(await scanVideo(memoryBytes(videoFile()))).facts,
            };
      client.mutate("media.create", last);
      const rejected = await client.confirmed();
      end();
      expect((await sending).status).toBe(400);
      await Promise.all(test.keptAlive);
      expect(rejected).toMatchObject([{ code: "too_many_uploads" }]);
      client.mutate("media.create", last);
      expect(await client.confirmed()).toEqual([]);
      expect(client.table("media")).toHaveLength(maxUploading);
      // The app took the last place. The next API intake must wait too.
      expect((await upload(api, await photo())).status).toBe(429);
    },
  );
});

it("takes a file of more than 5 MiB in, uploaded and at an address", async () => {
  // Noise, which does not compress: a file of several chunks of the
  // bucket, which goes into it as an upload of several parts.
  const large = await pngFile(1400, 1300, { noise: true });
  expect(large.length).toBeGreaterThan(5 * 1024 * 1024);
  const { browser, workspace, api } = await ready("live", {
    interceptNetwork: answerAt(
      "images.example.com",
      () =>
        new Response(large as Uint8Array<ArrayBuffer>, {
          headers: { "Content-Type": "image/png" },
        }),
    ),
  });
  const response = await upload(api, large);
  expect(response.status).toBe(201);
  const uploaded = apiMediaSchema.parse(await response.json());
  const post = await api.create({
    text: "x",
    saveToDraft: true,
    assets: [{ image: { url: "https://images.example.com/large.png" } }],
  });
  const fetched = imageId(post.assets[0]);
  const { media } = await rowsOf(browser, workspace);
  expect(media.map(({ id }) => id).sort()).toEqual(
    [uploaded.id, fetched].sort(),
  );
  for (const row of media) {
    expect(row).toMatchObject({
      status: "ready",
      type: "image/png",
      width: 1400,
      height: 1300,
    });
    // The row says how large the copy is that the server keeps.
    expect((await served(browser, workspace, row.id)).byteLength).toBe(
      row.size,
    );
  }
  await vi.waitFor(async () => {
    expect(await kept(workspace)).toEqual(
      [uploaded.id, fetched]
        .flatMap((id) => [`${id}/original`, `${id}/thumbnail`])
        .sort(),
    );
  }, patience);
});

it("takes the assets of a post back as an answer says them", async () => {
  const { api } = await ready("live");
  const image = apiMediaSchema.parse(
    await (await upload(api, await photo())).json(),
  );
  const asset = { image: { mediaId: image.id, metadata: { altText: "One" } } };
  const post = await api.create({
    text: "x",
    saveToDraft: true,
    assets: [asset],
    metadata: { thread: [{ text: "y", assets: [asset] }] },
  });
  const read = await api.post(post.id);
  // As a script that changes one thing sends the rest back: with what
  // the answer says of each image, `status` included.
  const changed = apiPostSchema.parse(
    await api.ok(`/posts/${post.id}`, {
      method: "PATCH",
      json: {
        text: "Changed",
        assets: read.assets,
        metadata: { thread: read.metadata.thread },
      },
    }),
  );
  expect(changed.text).toBe("Changed");
  expect(changed.assets).toEqual(read.assets);
  expect(changed.metadata.thread).toEqual(read.metadata.thread);
});

it("counts the descriptions of the images of a post in the budget of an answer", async () => {
  const { browser, workspace, api, channel } = await ready("live");
  // As many parts as a post has, and a channel with a text of its own.
  const heavy = await api.create({
    text: "x",
    saveToDraft: true,
    channelIds: [channel],
    metadata: {
      thread: Array.from({ length: maxParts - 1 }, () => ({ text: "x" })),
      mastodon: { text: "Own" },
    },
  });
  const client = new SyncClient();
  await client.connect(browser, workspace);
  const parts = [...client.copy.post_part.values()].filter(
    ({ postId, targetId }) => postId === heavy.id && targetId === null,
  );
  expect(parts).toHaveLength(maxParts);
  // Each part as long as a part may be, with as many images as a part may
  // have, each described as long as a description may be: the post alone
  // is as long as an answer may be. The rows are written as the app
  // writes them, in messages that the protocol takes.
  const images = Array.from({ length: maxImagesPerPart }, () => newId());
  const mutations = [
    ...images.map((id) =>
      client.mutation("media.create", {
        id,
        name: "image",
        type: "image/png",
        width: 10,
        height: 10,
        animated: false,
        size: 100,
      }),
    ),
    ...parts.flatMap(({ id: partId }) => [
      client.mutation("part.setText", {
        id: partId,
        text: "x".repeat(maxPartTextLength),
      }),
      ...images.map((mediaId) =>
        client.mutation("media.attach", {
          id: newId(),
          partId,
          mediaId,
          alt: "a".repeat(maxAltLength),
        }),
      ),
    ]),
  ];
  for (let index = 0; index < mutations.length; index += 20) {
    client.send({
      type: "mutate",
      mutations: mutations.slice(index, index + 20),
    });
    expect((await client.patch()).rejected).toEqual([]);
  }
  expect(
    maxParts *
      (maxPartTextLength + maxImagesPerPart * (maxAltLength + apiAssetWeight)),
  ).toBe(maxApiAnswerTextLength);

  // No room is left for the text of the channel, which is said to be left
  // out, and is there in full where it is asked for alone.
  expect((await api.post(heavy.id)).targets).toMatchObject([
    { customized: true, textOmitted: true, text: null },
  ]);
  const alone = await api.call(`/posts/${heavy.id}/targets/${channel}`);
  expect(alone.status).toBe(200);
  expect(await alone.json()).toMatchObject({
    text: "Own",
    textOmitted: false,
  });
  // A page ends before the post that would take it past the budget.
  const light = await api.create({ text: "Light", saveToDraft: true });
  const page = apiPostListSchema.parse(await api.ok("/posts"));
  expect(page.posts.map(({ id }) => id)).toEqual([light.id]);
  expect(page.pageInfo.hasNextPage).toBe(true);
});

describe("what a request leaves in the bucket", () => {
  /**
   * The uploads in several parts that the bucket begins, and whether the
   * bucket still has one and bills its parts. With `aborts: false` the
   * request cannot drop the parts itself, as one that the runtime ended
   * before it got to that. For a large stream that will never complete,
   * count the parts without making the local bucket store all the bytes.
   */
  function watchUploads({
    aborts = true,
    discardParts = false,
  }: {
    aborts?: boolean | Error;
    discardParts?: boolean;
  } = {}) {
    const bucket = Object.getPrototypeOf(env.MEDIA) as R2Bucket;
    const create = bucket.createMultipartUpload;
    const begun: R2MultipartUpload[] = [];
    const parts: number[] = [];
    const spy = vi
      .spyOn(bucket, "createMultipartUpload")
      .mockImplementation(async function (this: R2Bucket, key, options) {
        const upload = await create.call(this, key, options);
        begun.push(upload);
        return {
          key: upload.key,
          uploadId: upload.uploadId,
          uploadPart: async (partNumber, bytes) => {
            parts.push(partNumber);
            if (discardParts) return { partNumber, etag: String(partNumber) };
            return upload.uploadPart(partNumber, bytes);
          },
          complete: (...args) => upload.complete(...args),
          abort: async () => {
            if (aborts instanceof Error) throw aborts;
            if (aborts) await upload.abort();
          },
        };
      });
    onTestFinished(() => spy.mockRestore());
    const billed = async () => {
      const [upload] = begun;
      if (!upload) throw new Error("No upload was begun");
      try {
        await env.MEDIA.resumeMultipartUpload(
          upload.key,
          upload.uploadId,
        ).uploadPart(99, new Uint8Array(8));
        return true;
      } catch (error) {
        // NoSuchUpload: the parts are dropped.
        expect(String(error)).toContain("(10024)");
        return false;
      }
    };
    const expectAborted = async (test: TestSetup, workspace: string) => {
      expect(await billed()).toBe(false);
      expect(await kept(workspace)).toEqual([]);
      // Even a successful abort leaves the upload ID for the alarm to
      // check, without holding a place.
      expect(await intakes(workspace)).toMatchObject([
        { upload_id: begun[0]?.uploadId, swept_at: expect.any(Number) },
      ]);
      test.advance(intakeLifetimeMs);
      await look(workspace);
      expect(await intakes(workspace)).toEqual([]);
    };
    return { begun, billed, parts, expectAborted };
  }

  /**
   * A body of a file of `POST /media` that gives 6 MiB, more than the
   * bucket takes in one part, and then fails as the body of a client that
   * has gone does, when `go` is called.
   */
  function leavingBody() {
    let go = () => {};
    const gone = new Promise<void>((resolve) => {
      go = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(videoFile());
        controller.enqueue(new Uint8Array(6 * 1024 * 1024));
      },
      async pull(controller) {
        await gone;
        controller.error(new TypeError("The client has gone"));
      },
    });
    return { body, go };
  }

  const uploadRequest = (secret: string, body: ReadableStream<Uint8Array>) =>
    new Request("https://pigy.test/api/v1/media", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body,
      duplex: "half",
    } as RequestInit);

  it("stops at an unknown split header before writing any part of a large upload", async () => {
    const { test, secret, workspace } = await ready("live");
    const { begun } = watchUploads();
    const bucket = Object.getPrototypeOf(env.MEDIA) as R2Bucket;
    const writes = vi.spyOn(bucket, "put");
    onTestFinished(() => writes.mockRestore());
    const piece = new Uint8Array(1024 * 1024);
    let sent = 0;
    const canceled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(piece.subarray(0, 6));
        controller.enqueue(piece.subarray(6, 12));
      },
      pull(controller) {
        if (sent === 6) return controller.close();
        sent++;
        controller.enqueue(piece);
      },
      cancel: canceled,
    });
    const response = await test.browser().send(uploadRequest(secret, body));
    expect(response.status).toBe(400);
    expect(begun).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
    // The stream can pull one piece ahead of the reader.
    expect(sent).toBeLessThanOrEqual(1);
    expect(canceled).toHaveBeenCalledOnce();
    expect(await response.json()).toMatchObject({
      message: expect.stringMatching(uploadFormats),
    });
    expect(await intakes(workspace)).toEqual([]);
    expect(await kept(workspace)).toEqual([]);
  });

  /** A multipart video padded with a free box to `size`, reusing one buffer. */
  function paddedVideo(size: number) {
    const clip = videoFile();
    const padding = new Uint8Array(uploadChunkBytes);
    const canceled = vi.fn();
    let sent = padding.length;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          // Even the four letters of the file type box can arrive apart.
          controller.enqueue(clip.subarray(0, 6));
          controller.enqueue(clip.subarray(6));
          controller.enqueue(be(size - clip.length, 4));
          controller.enqueue(fourCc("free"));
          // Finish the first part so each pull starts a new one.
          controller.enqueue(padding.subarray(clip.length + 8));
        },
        pull(controller) {
          if (sent === size) return controller.close();
          // Give the last byte separately to exercise the exact limit.
          const remaining = size - sent;
          const piece = padding.subarray(
            0,
            remaining === 1 ? 1 : remaining - 1,
          );
          sent += piece.length;
          controller.enqueue(piece);
        },
        cancel: canceled,
      },
      // No read ahead: a refusal at the last byte must cancel before EOF.
      { highWaterMark: 0 },
    );
    return { body, canceled, sent: () => sent };
  }

  it("charges the extra chunks of a video without a length and reads a split header", async () => {
    const { test, secret, workspace } = await ready("live");
    const { body } = paddedVideo(maxImageBytes + 1);
    const answer = await test.browser().send(uploadRequest(secret, body));
    expect(answer.status).toBe(201);
    const media = apiMediaSchema.parse(await answer.json());
    expect(media).toMatchObject({
      type: "video/mp4",
      size: maxImageBytes + 1,
    });
    expect(
      await drizzle(env.DB)
        .select({ count: uploadUses.count })
        .from(uploadUses),
    ).toEqual([{ count: 7 }]);
    expect(await kept(workspace)).toEqual([`${media.id}/original`]);
    expect(await intakes(workspace)).toEqual([]);
  });

  it.each(["missing", "understated"])(
    "stops a video at byte 100,000,001 when Content-Length is %s",
    async (length) => {
      const { test, secret, workspace } = await ready("live");
      const { parts, expectAborted } = watchUploads({ discardParts: true });
      const { body, canceled, sent } = paddedVideo(100_000_001);
      const request = uploadRequest(secret, body);
      if (length === "understated") request.headers.set("Content-Length", "1");
      const response = await test.browser().send(request);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        message: expect.stringContaining("100 MB"),
      });
      expect(sent()).toBe(100_000_001);
      expect(canceled).toHaveBeenCalledOnce();
      // Only the full 5 MiB parts went out.
      expect(parts).toHaveLength(19);
      await expectAborted(test, workspace);
    },
  );

  it("refuses a later video chunk before writing it when the upload allowance runs out", async () => {
    const { api, test, secret, workspace } = await ready("live");
    const { id: owner } = (await api.ok("/account")) as { id: string };
    // The declared length costs three requests. A second part would be
    // a fourth, beyond the allowance of this minute.
    await drizzle(env.DB)
      .insert(uploadUses)
      .values({
        userId: owner,
        windowStart: Math.floor(test.clock.time.getTime() / 60_000) * 60_000,
        count: uploadRequestsPerMinute - 3,
      });
    const { parts, expectAborted } = watchUploads();
    const { body, canceled, sent } = paddedVideo(3 * uploadChunkBytes);
    const request = uploadRequest(secret, body);
    request.headers.set("Content-Length", String(uploadChunkBytes));
    const response = await test.browser().send(request);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.json()).toMatchObject({ error: "LimitReachedError" });
    expect(parts).toEqual([1]);
    expect(sent()).toBe(2 * uploadChunkBytes);
    expect(canceled).toHaveBeenCalledOnce();
    await expectAborted(test, workspace);
  });

  it.each(["upload", "original"])(
    "abandons a video if the client leaves just after the bucket stores /%s",
    async (which) => {
      const { test, workspace, secret, browser } = await ready("live");
      const gone = new AbortController();
      const bucket = Object.getPrototypeOf(env.MEDIA) as R2Bucket;
      const put = bucket.put;
      const interrupted = vi
        .spyOn(bucket, "put")
        .mockImplementation(async function (
          this: R2Bucket,
          key,
          body,
          options,
        ) {
          const result = await put.call(this, key, body, options);
          if (key.endsWith(`/${which}`)) gone.abort();
          return result;
        });
      onTestFinished(() => interrupted.mockRestore());
      const commit = vi.spyOn(WorkspaceStore.prototype, "api");
      onTestFinished(() => commit.mockRestore());
      const response = await test.browser().send(
        new Request("https://pigy.test/api/v1/media", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
          body: videoFile() as Uint8Array<ArrayBuffer>,
          signal: gone.signal,
        }),
      );
      expect(response.status).toBe(408);
      expect(commit).not.toHaveBeenCalled();
      expect(await kept(workspace)).toEqual([]);
      expect(await intakes(workspace)).toEqual([]);
      expect(await rowsOf(browser, workspace)).toEqual({
        media: [],
        partMedia: [],
      });
    },
  );

  it("counts a file of unknown length and each image URL as a 20 MiB image", async () => {
    const { test, api, secret } = await ready("live");
    const file = await photo();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(file);
        controller.close();
      },
    });
    const request = uploadRequest(secret, body);
    expect(request.headers.has("content-length")).toBe(false);
    expect((await test.browser().send(request)).status).toBe(201);
    // Each image gets four chunks plus the start and end of an upload.
    // The editor's larger video limit must not increase either charge.
    const usage = () =>
      drizzle(env.DB).select({ count: uploadUses.count }).from(uploadUses);
    expect(await usage()).toEqual([{ count: 6 }]);
    await api.create({
      text: "",
      saveToDraft: true,
      assets: [
        { image: { url: sandboxImage } },
        { image: { url: webImages.moved } },
      ],
    });
    expect(await usage()).toEqual([{ count: 18 }]);
  });

  it("goes on with an upload whose client has gone, until its parts are dropped", async () => {
    const { test, workspace, secret } = await ready("live");
    const { begun, billed } = watchUploads();
    const { body, go } = leavingBody();
    const before = test.keptAlive.length;
    const errors = expectErrors();
    const answer = test.browser().send(uploadRequest(secret, body));
    // The first part is in the bucket.
    await vi.waitFor(() => expect(begun).toHaveLength(1), patience);
    // The work of the request was handed to the runtime before the route
    // waited for it: a runtime that ends a request whose client has gone
    // ends nothing of it then.
    expect(test.keptAlive.length).toBeGreaterThan(before);
    go();
    expect((await answer).status).toBe(408);
    expect(saidBy(errors)).toEqual([]);
    await Promise.all(test.keptAlive.slice(before));
    expect(await billed()).toBe(false);
    expect(await kept(workspace)).toEqual([]);
  });

  it("has the alarm drop the parts of an upload that its request did not get to", async () => {
    const { test, workspace, secret } = await ready("live");
    const { begun, billed } = watchUploads({ aborts: false });
    const { body, go } = leavingBody();
    const errors = expectErrors();
    const answer = test.browser().send(uploadRequest(secret, body));
    await vi.waitFor(() => expect(begun).toHaveLength(1), patience);
    go();
    expect((await answer).status).toBe(408);
    expect(saidBy(errors)).toEqual([]);
    await Promise.all(test.keptAlive);
    expect(await billed()).toBe(true);

    test.advance(intakeLifetimeMs);
    await look(workspace);
    expect(await billed()).toBe(false);
  });

  it("logs an abort failure and leaves the multipart upload to the alarm without holding a place", async () => {
    const { test, workspace, secret } = await ready("live");
    const { begun, billed } = watchUploads({
      aborts: new Error("Cannot abort"),
    });
    const { body, go } = leavingBody();
    const errors = expectErrors();
    const answer = test.browser().send(uploadRequest(secret, body));
    await vi.waitFor(() => expect(begun).toHaveLength(1), patience);
    go();
    expect((await answer).status).toBe(408);
    await Promise.all(test.keptAlive);
    expect(await billed()).toBe(true);
    expect(await intakes(workspace)).toMatchObject([
      { upload_id: begun[0]?.uploadId, swept_at: expect.any(Number) },
    ]);
    expect(saidBy(errors)).toEqual([expect.stringContaining("upload")]);
    test.advance(intakeLifetimeMs);
    await look(workspace);
    expect(await billed()).toBe(false);
    expect(await intakes(workspace)).toEqual([]);
  });

  it("answers an aborted post with a request error and leaves nothing for the alarm", async () => {
    const gone = new AbortController();
    const { test, workspace, secret } = await ready("live", {
      interceptNetwork: answerAt("images.example.com", () => {
        gone.abort(new Error("The client left"));
        return new Response(new Uint8Array([0]));
      }),
    });
    const errors = expectErrors();
    const response = await test.browser().send(
      new Request("https://pigy.test/api/v1/posts", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text: "First",
          saveToDraft: true,
          assets: [{ image: { url: "https://images.example.com/a" } }],
        }),
        signal: gone.signal,
      }),
    );
    expect(response.status).toBe(408);
    await Promise.all(test.keptAlive);
    expect(saidBy(errors)).toEqual([]);
    expect(await intakes(workspace)).toEqual([]);
  });

  it("treats a broken JSON body as a request error without logging what its reader said", async () => {
    const { test, secret } = await ready("live");
    const errors = expectErrors();
    const response = await test.browser().send(
      new Request("https://pigy.test/api/v1/posts", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("private reader failure"));
          },
        }),
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(408);
    expect(saidBy(errors)).toEqual([]);
  });

  it("stops waiting for an upload when the client goes even if the body stays open", async () => {
    const { test, workspace, secret } = await ready("live", {
      fileArrivalMs: 2000,
    });
    const gone = new AbortController();
    const errors = expectErrors();
    const request = uploadRequest(secret, new ReadableStream<Uint8Array>());
    const sending = test
      .browser()
      .send(new Request(request, { signal: gone.signal }));
    await vi.waitFor(
      async () => expect(await intakes(workspace)).toHaveLength(1),
      patience,
    );
    gone.abort();
    const response = await sending;
    expect(response.status).toBe(408);
    // The timeout has a different explanation.
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining("interrupted"),
    });
    expect(saidBy(errors)).toEqual([]);
    await Promise.all(test.keptAlive);
    expect(await intakes(workspace)).toEqual([]);
  });

  it("still reports a bucket failure if the client goes while the file is stored", async () => {
    const { test, workspace, secret } = await ready("live");
    const gone = new AbortController();
    const errors = expectErrors();
    const bucket = Object.getPrototypeOf(env.MEDIA) as R2Bucket;
    const broken = vi.spyOn(bucket, "put").mockImplementationOnce(async () => {
      gone.abort();
      throw new Error("Failed to write the file");
    });
    onTestFinished(() => broken.mockRestore());
    const response = await test.browser().send(
      new Request("https://pigy.test/api/v1/media", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        body: videoFile() as Uint8Array<ArrayBuffer>,
        signal: gone.signal,
      }),
    );
    expect(response.status).toBe(500);
    await Promise.all(test.keptAlive);
    expect(saidBy(errors)).toEqual(["A request failed"]);
    expect(await intakes(workspace)).toEqual([]);
  });

  it("keeps a failed deletion for the alarm and logs the storage error", async () => {
    const { test, api, workspace } = await ready("live");
    const bucket = Object.getPrototypeOf(env.MEDIA) as R2Bucket;
    const deletion = vi
      .spyOn(bucket, "delete")
      .mockRejectedValueOnce(new Error("Bucket unavailable"));
    onTestFinished(() => deletion.mockRestore());
    const errors = expectErrors();
    // A truncated ftyp box makes it into the bucket before the scan fails.
    expect((await upload(api, videoFile().subarray(0, 16))).status).toBe(400);
    await Promise.all(test.keptAlive);
    expect(saidBy(errors)).toHaveLength(1);
    expect(await kept(workspace)).toHaveLength(1);
    expect(await intakes(workspace)).toMatchObject([
      { swept_at: expect.any(Number) },
    ]);
    const warnings = expectWarnings();
    test.advance(intakeLifetimeMs);
    await look(workspace);
    expect(saidBy(warnings)).toHaveLength(1);
    expect(await kept(workspace)).toEqual([]);
    expect(await intakes(workspace)).toEqual([]);
  });

  it("continues an overdue backlog promptly, one bounded pass at a time", async () => {
    const { test, workspace } = await ready("live");
    // Requests whose cleanup previously failed can outnumber the active
    // uploads. All are due again when the next alarm runs.
    const now = test.clock.time.getTime();
    // One new reservation sets the alarm, as a request does.
    await objectOf(workspace).beginIntake(await identityOf(test, workspace), [
      newId(),
    ]);
    await runInDurableObject(objectOf(workspace), (_, state) => {
      for (let index = 0; index < mediaPerPass; index++) {
        state.storage.sql.exec(
          "insert into api_intake (media_id, began_at, swept_at) values (?, ?, ?)",
          newId(),
          now,
          now,
        );
      }
    });
    test.advance(intakeLifetimeMs);
    await look(workspace);
    expect(await intakes(workspace)).toHaveLength(1);
    const alarm = await runInDurableObject(objectOf(workspace), (_, state) =>
      state.storage.getAlarm(),
    );
    expect((alarm ?? Number.POSITIVE_INFINITY) - Date.now()).toBeLessThan(5000);
    await look(workspace);
    expect(await intakes(workspace)).toEqual([]);
  });

  it.each(["image", "video"])(
    "keeps the clean %s if the reply is lost after commit",
    async (kind) => {
      const { test, workspace, api } = await ready("live");
      const apiCall = WorkspaceStore.prototype.api;
      let id = "";
      const lost = vi
        .spyOn(WorkspaceStore.prototype, "api")
        .mockImplementationOnce(function (
          this: WorkspaceStore,
          call,
          now,
          apiKeyId,
          repeat,
        ) {
          const answer = apiCall.call(this, call, now, apiKeyId, repeat);
          if (answer.ok && call.op === "createMedia") id = call.file.id;
          throw new Error("The reply was lost");
        });
      onTestFinished(() => lost.mockRestore());
      expectErrors();
      expect(
        (await upload(api, kind === "video" ? videoFile() : await photo()))
          .status,
      ).toBe(500);
      await Promise.all(test.keptAlive);
      expect(id).not.toBe("");
      expect(await kept(workspace)).toEqual([
        `${id}/original`,
        ...(kind === "image" ? [`${id}/thumbnail`] : []),
      ]);
    },
  );

  it.each(["image", "video"])(
    "has the alarm delete an uncommitted %s after a workspace failure",
    async (kind) => {
      const { test, workspace, api } = await ready("live");
      const failing = vi
        .spyOn(WorkspaceStore.prototype, "api")
        .mockImplementationOnce(() => {
          throw new Error("The database is gone");
        });
      onTestFinished(() => failing.mockRestore());
      expectErrors();
      expect(
        (await upload(api, kind === "video" ? videoFile() : await photo()))
          .status,
      ).toBe(500);
      await Promise.all(test.keptAlive);
      // For all that the Worker knows, the row may have been made: it
      // deletes nothing.
      expect(await kept(workspace)).not.toEqual([]);
      // The workspace has its alarm set for that, within the hour.
      const alarm = await runInDurableObject(objectOf(workspace), (_, state) =>
        state.storage.getAlarm(),
      );
      expect((alarm ?? Number.POSITIVE_INFINITY) - Date.now()).toBeLessThan(
        intakeLifetimeMs + 1000,
      );

      const warnings = expectWarnings();
      test.advance(intakeLifetimeMs);
      await look(workspace);
      expect(await kept(workspace)).toEqual([]);
      expect(saidBy(warnings)).toEqual([
        "An API request left files without a row in the bucket. They have been deleted.",
      ]);
    },
  );

  it("records an invalid video only while its request still holds the reservation", async () => {
    const held = gate((request) => request === `GET ${sandboxImage}`);
    const { api, workspace, test } = await ready("live", {
      interceptNetwork: held.intercept,
    });
    // The address serves a PNG where the post asks for a video.
    const send = () =>
      api.call("/posts", {
        method: "POST",
        headers: { "Idempotency-Key": "late-video" },
        json: {
          text: "",
          saveToDraft: true,
          assets: [{ video: { url: sandboxImage } }],
        },
      });
    held.close();
    const late = send();
    await held.reached();
    expectWarnings();
    test.advance(intakeLifetimeMs);
    await look(workspace);
    held.open();
    expect((await late).status).toBe(408);
    const first = await send();
    expect(first.status).toBe(400);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();
    const replay = await send();
    expect(replay.status).toBe(400);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(await first.json());
    expect(await kept(workspace)).toEqual([]);
    expect(await intakes(workspace)).toEqual([]);
  });

  it("answers with a 408 a request whose image the alarm has taken, and keeps nothing of it under its key", async () => {
    const { workspace, api } = await ready("live");
    const original = WorkspaceStore.prototype.api;
    const late = vi
      .spyOn(WorkspaceStore.prototype, "api")
      .mockImplementationOnce(function (
        this: WorkspaceStore,
        call,
        now,
        apiKeyId,
        repeat,
      ) {
        // The alarm turns to the image first, as to that of a request
        // that has taken longer than it waits.
        const id = call.op === "createMedia" ? call.file.id : "";
        expect(this.claimIntake(id, now + intakeLifetimeMs)).not.toBeNull();
        this.intakeSwept(id);
        return original.call(this, call, now, apiKeyId, repeat);
      });
    onTestFinished(() => late.mockRestore());
    const file = await photo();
    const refused = await upload(api, file, { "Idempotency-Key": "late-1" });
    expect(refused.status).toBe(408);
    // The same request again is carried out, and not answered as a repeat.
    const again = await upload(api, file, { "Idempotency-Key": "late-1" });
    expect(again.status).toBe(201);
    expect(again.headers.get("Idempotent-Replayed")).toBeNull();
    const made = apiMediaSchema.parse(await again.json());
    await vi.waitFor(async () => {
      expect(await kept(workspace)).toEqual([
        `${made.id}/original`,
        `${made.id}/thumbnail`,
      ]);
    }, patience);
  });

  it("refuses a file that does not arrive in time, and keeps nothing of it", async () => {
    const { test, workspace, secret } = await ready("live", {
      fileArrivalMs: 200,
    });
    // Some bytes, and then nothing more.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
    });
    const response = await test.browser().send(uploadRequest(secret, body));
    expect(response.status).toBe(408);
    await Promise.all(test.keptAlive);
    expect(await kept(workspace)).toEqual([]);
  });
});
