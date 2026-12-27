import {
  contentImage,
  defaultVideoLimits,
  limitsSchema,
  type MutatorName,
  maxImageBytes,
  maxImagesPerPart,
  maxWorldVideoBytes,
} from "@pigy/core";
import {
  be,
  box,
  concat,
  jpegFile,
  pngFile,
  utf8,
  videoFile,
} from "@pigy/core/test-images";
import { afterEach, describe, expect, it, vi } from "vitest";
import { previewsOf, visiblePreviews } from "@/lib/markup";
import {
  attachFiles,
  contentImagesOf,
  fetchedBytes,
  fetchedUrl,
  imageNotes,
  imagesOf,
  putBack,
  readFile,
  selectPartImages,
  selectUploading,
} from "@/lib/media";
import { blockedReason, compose } from "@/lib/publish";
import {
  blueskyLimits,
  channel,
  media,
  part,
  partMedia,
  post,
  tablesOf,
} from "@/lib/rows.test-support";
import { memoryFiles } from "@/lib/upload-files";
import { Uploads } from "@/lib/uploads";

const mastodonLimits = {
  network: "mastodon",
  maxCharacters: 500,
  charactersPerUrl: 23,
} as const;

describe("selectPartImages", () => {
  it("has the images of each part in their order, each with its row", () => {
    const draft = post();
    const text = part(draft.id);
    const [one, two] = [media(), media({ status: "uploading" })];
    const second = partMedia(text.id, two.id, { position: 1, alt: "Two" });
    const first = partMedia(text.id, one.id, { position: 0, alt: "One" });
    const images = selectPartImages(
      tablesOf({
        post: [draft],
        post_part: [text],
        media: [one, two],
        part_media: [second, first],
      }),
    );
    expect(imagesOf(images, text.id)).toEqual([
      { id: first.id, alt: "One", media: one },
      { id: second.id, alt: "Two", media: two },
    ]);
    expect(imagesOf(images, "another part")).toEqual([]);
  });

  it("hands out the list that it made before for a part whose images have not changed", () => {
    const draft = post();
    const [typed, other] = [part(draft.id), part(draft.id, { position: 1 })];
    const image = media();
    const attached = partMedia(other.id, image.id);
    const before = selectPartImages(
      tablesOf({
        post: [draft],
        post_part: [typed, other],
        media: [image],
        part_media: [attached],
      }),
    );
    // A key in the other part: its row is a new object, the rest are the
    // objects that they were.
    const after = selectPartImages(
      tablesOf({
        post: [draft],
        post_part: [{ ...typed, text: "Hello!" }, other],
        media: [image],
        part_media: [attached],
      }),
    );
    expect(imagesOf(after, other.id)).toBe(imagesOf(before, other.id));
    // A description that changed makes the list new.
    const described = selectPartImages(
      tablesOf({
        post: [draft],
        post_part: [typed, other],
        media: [image],
        part_media: [{ ...attached, alt: "A harbour" }],
      }),
    );
    expect(imagesOf(described, other.id)).not.toBe(imagesOf(before, other.id));
  });

  it("hands out all of what it made before when nothing about the images has changed", () => {
    const draft = post();
    const typed = part(draft.id);
    const image = media();
    const tables = tablesOf({
      post: [draft],
      post_part: [typed],
      media: [image],
      part_media: [partMedia(typed.id, image.id)],
    });
    const before = selectPartImages(tables);
    // A key: the two tables are the objects that they were, as in a view
    // of the sync client, so the attachments are not gone through again.
    const { post_part } = tablesOf({ post_part: [{ ...typed, text: "Hi" }] });
    expect(selectPartImages({ ...tables, post_part })).toBe(before);
    // An upload that ends changes only the table of the files.
    const uploaded = tablesOf({ media: [{ ...image, size: 1 }] });
    const after = selectPartImages({ ...tables, media: uploaded.media });
    expect(imagesOf(after, typed.id)[0]?.media?.size).toBe(1);
  });
});

it("lists the images that are on their way, as a text that changes only when they do", () => {
  const [a, b] = [
    media({ status: "uploading" }),
    media({ status: "uploading" }),
  ];
  const listed = selectUploading(
    tablesOf({ media: [b, media(), a, media({ status: "failed" })] }),
  );
  expect(listed).toBe([a.id, b.id].sort().join(" "));
  expect(selectUploading(tablesOf({ media: [media()] }))).toBe("");
});

describe("what keeps a draft with images from being published", () => {
  const draft = post();
  const text = part(draft.id, { text: "A harbour" });
  const mastodon = channel({ limits: mastodonLimits });
  const composed = (image: ReturnType<typeof media> | undefined, alt = "") => {
    const attached = partMedia(text.id, image?.id ?? "gone", { alt });
    return compose(
      [text],
      [mastodon],
      new Set([mastodon.id]),
      undefined,
      new Map([
        [text.id, [contentImage({ id: attached.id, alt, media: image })]],
      ]),
    );
  };

  it("is nothing for an image that the server has", () => {
    expect(composed(media()).blocked).toBeNull();
  });

  it("waits for an upload without blaming an account, and still says which account refuses the text", () => {
    const uploading = media({ status: "uploading" });
    expect(composed(uploading)).toMatchObject({
      blocked: "uploading",
      choices: [{ refuses: [], troubled: false }],
    });
    const bluesky = channel({ network: "bluesky", limits: blueskyLimits });
    const composer = compose(
      [{ ...text, text: "a".repeat(400) }],
      [mastodon, bluesky],
      new Set([mastodon.id, bluesky.id]),
      undefined,
      new Map([
        [text.id, [contentImage({ id: "x", alt: "", media: uploading })]],
      ]),
    );
    expect(composer.choices).toMatchObject([
      { refuses: [], troubled: false },
      {
        refuses: ["The post is 400 characters long. The limit is 300."],
        troubled: true,
      },
    ]);
  });

  it("says that an account's own image is on its way even when the shared text is empty", () => {
    const other = channel();
    const file = contentImage({
      id: "x",
      alt: "",
      media: media({ status: "uploading" }),
    });
    const composer = compose(
      [{ text: "" }],
      [mastodon, other],
      new Set([mastodon.id, other.id]),
      new Map([[mastodon.id, [text]]]),
      new Map([[text.id, [file]]]),
    );
    expect(blockedReason(composer, 1, true)).toBe(
      "Write something to publish. The upload is waiting for a connection.",
    );
  });

  it.each([
    [media({ status: "failed", error: "No" }), "was not uploaded"],
    [media({ originalGoneAt: 5 }), "is no longer kept"],
    [undefined, "is no longer kept"],
  ])("is an image that is not there to publish", (image, words) => {
    const { blocked, choices } = composed(image);
    expect(blocked).toBe("refused");
    expect(choices[0]?.refuses.join(" ")).toContain(words);
  });

  it("lets a part that is only an image go out, and counts a fifth image against Bluesky", () => {
    const image = media();
    const images = (count: number) =>
      new Map([
        [
          text.id,
          Array.from({ length: count }, () =>
            contentImage({ id: "x", alt: "", media: image }),
          ),
        ],
      ]);
    const bluesky = channel({ network: "bluesky", limits: blueskyLimits });
    const only = compose(
      [{ ...text, text: "" }],
      [bluesky],
      new Set([bluesky.id]),
      undefined,
      images(1),
    );
    expect(only).toMatchObject({ blocked: null, emptyParts: [] });
    const five = compose(
      [text],
      [bluesky],
      new Set([bluesky.id]),
      undefined,
      images(5),
    );
    expect(five.choices[0]?.refuses).toEqual([
      "The post has 5 images. Bluesky takes 4 at most.",
    ]);
  });
});

describe("imageNotes", () => {
  const image = (fields = {}, alt = "A harbour") => ({
    id: "x",
    alt,
    media: media(fields),
  });

  it("says nothing of images that are described and go out as they are", () => {
    expect(imageNotes([image()], [mastodonLimits], false)).toEqual([]);
    expect(imageNotes([], [mastodonLimits], true)).toEqual([]);
  });

  it("reminds of the images that have no description, and keeps nothing back", () => {
    expect(imageNotes([image({}, " ")], [mastodonLimits], false)).toEqual([
      "The image has no description. People who use a screen reader hear nothing of it.",
    ]);
    expect(
      imageNotes([image(), image({}, ""), image({}, "")], [], false),
    ).toEqual([
      "2 images have no description. People who use a screen reader hear nothing of them.",
    ]);
  });

  it("says where the card of a link gives way to the images", () => {
    expect(
      imageNotes([image()], [blueskyLimits, mastodonLimits], true),
    ).toEqual(["Attached images replace the link card on Bluesky."]);
    // Without a link there is no card to speak of.
    expect(imageNotes([image()], [blueskyLimits], false)).toEqual([]);
  });

  it("says of LinkedIn, which makes one post of a thread, that it gets the images of every part, and no card of a link in any of them", () => {
    const linkedin = limitsSchema.parse({
      network: "linkedin",
      maxCharacters: 3000,
    });
    expect(imageNotes([image()], [linkedin, mastodonLimits], false)).toEqual(
      [],
    );
    expect(
      imageNotes([image()], [linkedin, mastodonLimits], false, {
        parts: 3,
        joinedCard: true,
      }),
    ).toEqual([
      "LinkedIn gets the parts as one post, with these images and those of the other parts together.",
      // The link is in another part, and LinkedIn shows one card of it.
      "Attached images replace the link card on LinkedIn.",
    ]);
    // Bluesky goes by the part alone: each part is a post there.
    expect(
      imageNotes([image()], [blueskyLimits], false, {
        parts: 3,
        joinedCard: true,
      }),
    ).toEqual([]);
  });

  it("says where a smaller image is made, and where one that moves is still", () => {
    // Over Bluesky's million bytes, and fine for Mastodon.
    expect(
      imageNotes(
        [image({ size: 3_000_000 })],
        [blueskyLimits, mastodonLimits],
        false,
      ),
    ).toEqual([
      "pigy makes a smaller image for Bluesky, which takes less than this one has.",
    ]);
    expect(
      imageNotes(
        [image({ type: "image/gif", animated: true })],
        [blueskyLimits, mastodonLimits],
        false,
      ),
    ).toEqual(["An image that moves is a still picture on Bluesky."]);
  });
});

describe("attaching files", () => {
  const uploads = () =>
    new Uploads({
      // Never answered: these tests are about what is asked of the copy.
      api: () => new Promise(() => {}),
      files: memoryFiles(),
      schedule: () => () => {},
    });
  const file = (bytes: Uint8Array, name: string) =>
    new File([bytes as Uint8Array<ArrayBuffer>], name);

  it("reads what a file is from its bytes", async () => {
    expect(
      await readFile(new Blob([(await pngFile(40, 30)) as never])),
    ).toEqual({
      facts: expect.objectContaining({
        type: "image/png",
        width: 40,
        height: 30,
      }),
    });
    expect(await readFile(new Blob(["<svg/>"]))).toEqual({
      refused:
        "is not a JPEG, PNG, WebP or GIF image, or an MP4 or QuickTime video",
    });
  });

  it("explains the image size limit even if the file is named like a video", async () => {
    const png = file(await pngFile(40, 30), "large.mp4");
    const large = new Blob([png, new Uint8Array(maxImageBytes)]);
    expect(await readFile(large)).toEqual({
      refused:
        "is larger than 20 MB, which is the most that pigy takes of an image",
    });
  });

  it("makes the row of each image with what the device read, puts it into the part, and says which files it did not take", async () => {
    const made: [MutatorName, Record<string, unknown>][] = [];
    const refusals = await attachFiles(
      [
        // Named a PNG, and a JPEG by its bytes.
        file(jpegFile(50, 20), "harbour.png"),
        file(new TextEncoder().encode("#!/bin/sh"), "script.jpg"),
        file(await pngFile(4, 4), "icon.png"),
      ],
      "part",
      [],
      "workspace",
      (name, args) => made.push([name, args as Record<string, unknown>]),
      uploads(),
      () => {},
    );
    expect(refusals).toEqual([
      "script.jpg is not a JPEG, PNG, WebP or GIF image, or an MP4 or QuickTime video.",
    ]);
    expect(made.map(([name]) => name)).toEqual([
      "media.create",
      "media.attach",
      "media.create",
      "media.attach",
    ]);
    expect(made[0]?.[1]).toMatchObject({
      name: "harbour.png",
      type: "image/jpeg",
      width: 50,
      height: 20,
      animated: false,
    });
    // The image goes into the part under the ID of its row.
    expect(made[1]?.[1]).toMatchObject({
      partId: "part",
      mediaId: made[0]?.[1].id,
      alt: "",
    });
  });

  it("goes on with the other files when one cannot be read", async () => {
    // A file that the browser fails to read, as one that was changed on
    // the disk since it was chosen: the files after it are still taken.
    const unreadable = new File([], "moved.png");
    Object.defineProperty(unreadable, "stream", {
      value: () =>
        new ReadableStream({
          pull(controller) {
            controller.error(new DOMException("Gone", "NotReadableError"));
          },
        }),
    });
    const made: MutatorName[] = [];
    const refusals = await attachFiles(
      [unreadable, file(await pngFile(4, 4), "icon.png")],
      "part",
      [],
      "workspace",
      (name) => made.push(name),
      uploads(),
      () => {},
    );
    expect(refusals).toEqual(["moved.png could not be read."]);
    expect(made).toEqual(["media.create", "media.attach"]);
  });

  it("takes no more files than the part has room for", async () => {
    const made: MutatorName[] = [];
    const png = await pngFile(4, 4);
    const refusals = await attachFiles(
      [file(png, "a.png"), file(png, "b.png"), file(png, "c.png")],
      "part",
      Array.from({ length: maxImagesPerPart - 2 }, () => ({
        id: "x",
        alt: "",
        media: media(),
      })),
      "workspace",
      (name) => made.push(name),
      uploads(),
      () => {},
    );
    expect(made.filter((name) => name === "media.attach")).toHaveLength(2);
    expect(refusals).toEqual([
      "c.png was not added: a part has 4 images at most.",
    ]);
  });
});

describe("putBack", () => {
  const draft = post();
  const text = part(draft.id);
  const files = [media(), media(), media({ status: "uploading" }), media()];
  const attached = files.map((file, position) =>
    partMedia(text.id, file.id, { position, alt: `Image ${position}` }),
  );
  const tablesWith = (
    part_media: ReturnType<typeof partMedia>[],
    { status = "draft" as const, more = [] as ReturnType<typeof media>[] } = {},
  ) =>
    tablesOf({
      post: [{ ...draft, status }],
      post_part: [text],
      media: [...files, ...more],
      part_media,
    });
  const images = imagesOf(selectPartImages(tablesWith(attached)), text.id);
  const [first, second, third] = images;
  if (!first || !second || !third) throw new Error("The part has four images");

  /** Puts `image` back into a part that has `left`, and says what was asked. */
  const undo = (
    image: typeof first,
    before: readonly (typeof first)[],
    tables: ReturnType<typeof tablesOf>,
  ) => {
    const made: { name: string; args: Record<string, unknown> }[] = [];
    const refused = putBack(
      (name, args) =>
        made.push({ name, args: args as Record<string, unknown> }),
      tables,
      text.id,
      image,
      before,
    );
    return { refused, made };
  };

  it("puts an image back with its description and in its place, also while it uploads", () => {
    const left = attached.filter((_, index) => index !== 2);
    const { refused, made } = undo(third, [first, second], tablesWith(left));
    expect(refused).toBeNull();
    expect(made).toEqual([
      {
        name: "media.attach",
        args: {
          id: third.id,
          partId: text.id,
          mediaId: files[2]?.id,
          alt: "Image 2",
        },
      },
      {
        name: "media.move",
        args: { id: third.id, afterId: second.id },
      },
    ]);
  });

  it("goes by the images that are left of those before it", () => {
    // The first is in another place since, and the second is gone.
    const [one, , , last] = attached;
    if (!one || !last) throw new Error("The part has four images");
    const again = { ...one, position: 5 };
    expect(
      undo(
        third,
        [first, second],
        tablesWith([again, { ...last, position: 6 }]),
      ).made[1]?.args,
    ).toMatchObject({ afterId: again.id });
    // None of them is left: to the beginning.
    expect(
      undo(third, [first, second], tablesWith([last])).made[1]?.args,
    ).toMatchObject({ afterId: null });
    // Nothing comes after it: it is where it belongs.
    expect(undo(third, [first, second], tablesWith([])).made).toHaveLength(1);
  });

  it("tells two images of the part with the same file apart", () => {
    // As the public API can attach them: A, B and A again.
    const [a, b, , same] = attached;
    if (!a || !b || !same) throw new Error("The part has four images");
    const twin = { ...same, mediaId: a.mediaId };
    const twice = imagesOf(selectPartImages(tablesWith([a, b, twin])), text.id);
    const [, middle, copy] = twice;
    if (!middle || !copy) throw new Error("The part has three images");
    // The one that is left does not count as the one that went.
    expect(undo(copy, twice.slice(0, 2), tablesWith([a, b])).made).toEqual([
      {
        name: "media.attach",
        args: expect.objectContaining({ id: twin.id, mediaId: a.mediaId }),
      },
    ]);
    // Nor as the one that it followed.
    expect(
      undo(middle, twice.slice(0, 1), tablesWith([a, twin])).made[1]?.args,
    ).toEqual({ id: b.id, afterId: a.id });
  });

  it("asks for nothing that the server would refuse, and says why", () => {
    const clip = media({ kind: "video" });
    const refusals = {
      gone: tablesOf({ post: [draft] }),
      sent: tablesWith([], { status: "sending" as never }),
      full: tablesWith(
        [1, 2, 3, 4].map((position) =>
          partMedia(text.id, media().id, { position }),
        ),
      ),
      video: tablesWith([partMedia(text.id, clip.id)], { more: [clip] }),
      noFile: tablesOf({ post: [draft], post_part: [text] }),
    };
    expect(
      Object.fromEntries(
        Object.entries(refusals).map(([name, tables]) => [
          name,
          undo(third, [], tables),
        ]),
      ),
    ).toEqual({
      gone: { made: [], refused: "The part that it was in is gone." },
      sent: { made: [], refused: "The post is no longer a draft." },
      full: { made: [], refused: "A part has 4 images at most." },
      video: {
        made: [],
        refused: "A video must be the only attachment of its part.",
      },
      noFile: { made: [], refused: "pigy no longer has the file." },
    });
    // A video does not go next to images either.
    const video = { id: "removed", alt: "", media: clip };
    expect(
      undo(video, [], tablesWith(attached.slice(0, 1), { more: [clip] })),
    ).toEqual({
      made: [],
      refused: "A video must be the only attachment of its part.",
    });
  });
});

describe("fetched pictures", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("are kept up to so many bytes, and the ones asked for longest ago go first, with their addresses", async () => {
    // Pictures of a quarter of what a tab keeps: four of them fit.
    const size = fetchedBytes / 4;
    let fetches = 0;
    vi.stubGlobal("fetch", async () => {
      fetches += 1;
      return new Response(new Uint8Array(size));
    });
    const revoked: string[] = [];
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });
    const path = (index: number) => `/api/sandbox/images/picture-${index}`;
    const urls: string[] = [];
    for (let index = 0; index < 4; index++) {
      urls.push(await fetchedUrl(path(index)));
    }
    // The first is asked for again, and is the last to go now.
    expect(await fetchedUrl(path(0))).toBe(urls[0]);
    expect(revoked).toEqual([]);
    // Before, every picture stayed for as long as the page.
    await fetchedUrl(path(4));
    expect(revoked).toEqual([urls[1]]);
    expect(fetches).toBe(5);
    // A picture that went is fetched again when it is drawn anew.
    expect(await fetchedUrl(path(1))).not.toBe(urls[1]);
    expect(fetches).toBe(6);
  });
});

describe("videos", () => {
  const uploads = () =>
    new Uploads({
      // Never answered: these tests are about what is asked of the copy.
      api: () => new Promise(() => {}),
      files: memoryFiles(),
      schedule: () => () => {},
    });
  const file = (bytes: Uint8Array, name: string) =>
    new File([bytes as Uint8Array<ArrayBuffer>], name);
  const aVideo = (fields = {}, alt = "Waves") => ({
    id: "v",
    alt,
    media: media({
      kind: "video",
      type: "video/mp4",
      size: 2_000_000,
      width: 1280,
      height: 720,
      animated: false,
      duration: 12_000,
      frameRate: 30,
      videoCodec: "h264",
      audioCodec: "aac",
      ...fields,
    }),
  });

  it("reads a video from its bytes, wherever it says it is, and says what is wrong with one that it does not take", async () => {
    // Named an image: what it is, is read.
    expect(
      await readFile(
        file(videoFile({ width: 640, height: 360, frames: 60 }), "clip.png"),
      ),
    ).toEqual({
      video: expect.objectContaining({
        type: "video/mp4",
        width: 640,
        height: 360,
        duration: 2000,
        videoCodec: "h264",
        audioCodec: "aac",
      }),
      soundOff: false,
    });
    expect(
      await readFile(file(videoFile({ brand: "qt  " }), "clip.mov")),
    ).toMatchObject({ video: { type: "video/quicktime" } });
    // A video whose movie header, at its end, is cut off.
    const whole = videoFile();
    expect(
      await readFile(file(whole.subarray(0, whole.length - 100), "cut.mp4")),
    ).toEqual({
      refused: expect.stringMatching(/^is damaged: it is not a complete video/),
    });
    // A picture that pigy does not play.
    expect(
      await readFile(file(videoFile({ videoFormat: "mp4v" }), "old.mp4")),
    ).toEqual({
      refused: expect.stringMatching(/^is a video that pigy does not take: /),
    });
    // Sound that it does not know, with what to do about it.
    expect(
      await readFile(file(videoFile({ audioFormat: "samr" }), "old.mp4")),
    ).toEqual({
      refused: expect.stringMatching(
        /^is a video that pigy does not take: its sound .*"samr"\. .* Export the video with AAC sound, which every network takes$/,
      ),
    });
  });

  it("distinguishes a large movie header from a large file", async () => {
    const head = concat(
      box("ftyp", utf8("isom"), be(0, 4), utf8("isom")),
      be(8 + 17 * 1024 * 1024, 4),
      utf8("moov"),
    );
    const large = new File(
      [head as Uint8Array<ArrayBuffer>, new Uint8Array(17 * 1024 * 1024)],
      "large.mp4",
    );
    expect(await readFile(large)).toEqual({
      refused: expect.stringMatching(/header.*16 MB/),
    });
  });

  it("keeps a video as the only attachment in a part", async () => {
    const made: [MutatorName, Record<string, unknown>][] = [];
    const clip = videoFile({ width: 640, height: 360 });
    const refusals = await attachFiles(
      [
        file(clip, "one.mp4"),
        file(clip, "two.mp4"),
        file(jpegFile(5, 5), "a.jpg"),
      ],
      "part",
      [],
      "workspace",
      (name, args) => made.push([name, args as Record<string, unknown>]),
      uploads(),
      () => {},
    );
    expect(made.map(([name]) => name)).toEqual([
      "media.create",
      "media.attach",
    ]);
    // The row says what the device read: the server reads it again.
    expect(made[0]?.[1]).toMatchObject({
      kind: "video",
      name: "one.mp4",
      type: "video/mp4",
      size: clip.length,
      width: 640,
      height: 360,
      duration: 1000,
    });
    expect(refusals).toEqual([
      "two.mp4 was not added. This part already has a video.",
      "a.jpg was not added. This part already has a video.",
    ]);
  });

  it("says at once that the sound of an attached video is switched off, before the file is stored", async () => {
    const attached = async (clip: File) => {
      const told: string[] = [];
      const made: MutatorName[] = [];
      const store = uploads();
      // A device that is slow to store the file, as it is with a long video.
      let stored = () => {};
      vi.spyOn(store, "add").mockReturnValue(
        new Promise((resolve) => {
          stored = resolve;
        }),
      );
      const done = attachFiles(
        [clip],
        "part",
        [],
        "workspace",
        (name) => made.push(name),
        store,
        (warning) => told.push(warning),
      );
      await vi.waitFor(() => expect(store.add).toHaveBeenCalled());
      expect(made).toEqual(["media.create", "media.attach"]);
      const saidByThen = [...told];
      stored();
      expect(await done).toEqual([]);
      expect(told).toEqual(saidByThen);
      return told;
    };
    const muted = videoFile({ sound: { enabled: false } });
    expect(await attached(file(muted, "clip.mp4"))).toEqual([
      "The sound of clip.mp4 is switched off but still in the file. A network may play it. To post it silent, export it without sound.",
    ]);
    expect(await attached(file(videoFile(), "loud.mp4"))).toEqual([]);
  });

  it("puts no video into a part with images", async () => {
    const made: MutatorName[] = [];
    const refusals = await attachFiles(
      [file(videoFile(), "clip.mp4")],
      "part",
      [{ id: "x", alt: "", media: media() }],
      "workspace",
      (name) => made.push(name),
      uploads(),
      () => {},
    );
    expect(made).toEqual([]);
    expect(refusals).toEqual([
      "clip.mp4 was not added: a part with images has no video. Put the video into a part of its own.",
    ]);
  });

  it("applies the sandbox video limit to a channel from before video uploads", () => {
    const text = part(post().id);
    const mastodon = channel({ limits: mastodonLimits });
    const video = aVideo({ size: maxWorldVideoBytes + 1 });
    const forWorkspace = (environment: "sandbox" | "live") =>
      compose(
        [text],
        [mastodon],
        new Set([mastodon.id]),
        undefined,
        contentImagesOf(new Map([[text.id, [video]]])),
        environment,
      );
    expect(forWorkspace("live").blocked).toBeNull();
    expect(forWorkspace("sandbox").choices[0]?.refuses[0]).toContain(
      "Mastodon takes 24 MB at most",
    );
  });

  it("judges the video of a part by what each account takes of a video, and by whether it is there", () => {
    const draft = post();
    const text = part(draft.id, { text: "A pier" });
    const mastodon = channel({ limits: mastodonLimits });
    const bluesky = channel({ network: "bluesky", limits: blueskyLimits });
    const linkedin = channel({
      network: "linkedin",
      limits: { network: "linkedin", maxCharacters: 3000 },
    });
    const composed = (video: ReturnType<typeof aVideo>) =>
      compose(
        [text],
        [mastodon, bluesky, linkedin],
        new Set([mastodon.id, bluesky.id, linkedin.id]),
        undefined,
        contentImagesOf(new Map([[text.id, [video]]])),
      );
    // Four minutes: more than Bluesky plays, less than Mastodon's limit.
    const long = composed(
      aVideo({ duration: defaultVideoLimits.bluesky.maxDuration + 60_000 }),
    );
    expect(long.blocked).toBe("refused");
    const [ofMastodon, ofBluesky, ofLinkedIn] = long.choices;
    expect(ofMastodon?.refuses).toEqual([]);
    expect(ofBluesky?.refuses).toEqual([
      "The video of the post plays 4:00, and Bluesky takes 3:00 at most.",
    ]);
    expect(ofLinkedIn?.refuses).toEqual([]);
    expect(composed(aVideo({ size: 74_999 })).choices[2]?.refuses).toEqual([
      "The video of the post is 74,999 bytes, and LinkedIn takes 75,000 bytes at least.",
    ]);
    const uploading = composed(aVideo({ status: "uploading" }));
    expect(uploading.blocked).toBe("uploading");
    expect(uploading.choices.map(({ refuses }) => refuses)).toEqual([
      [],
      [],
      [],
    ]);
    // A part that is a video needs no text.
    const alone = compose(
      [{ ...text, text: "" }],
      [mastodon],
      new Set([mastodon.id]),
      undefined,
      contentImagesOf(new Map([[text.id, [aVideo()]]])),
    );
    expect(alone).toMatchObject({ blocked: null, emptyParts: [] });
  });

  it("checks each part for Threads and all parts together for LinkedIn", () => {
    const draft = post();
    const parts = [part(draft.id), part(draft.id)];
    const channels = [
      channel({
        network: "linkedin",
        limits: { network: "linkedin", maxCharacters: 3000 },
      }),
      channel({
        network: "threads",
        limits: { network: "threads", maxCharacters: 500 },
      }),
    ];
    const choices = compose(
      parts,
      channels,
      new Set(channels.map(({ id }) => id)),
      undefined,
      contentImagesOf(
        new Map(
          parts.map(({ id }, index) => [
            id,
            [aVideo({ frameRate: index ? 90 : 30 })],
          ]),
        ),
      ),
    ).choices;
    expect(choices[0]?.refuses).toEqual([
      "LinkedIn joins the parts into one post and takes only one video.",
    ]);
    expect(choices[1]?.refuses).toEqual([
      "The video of part 2 has 90 frames a second, and Threads takes 60 at most.",
    ]);
  });

  it("skips a pending video before counting the eight Bluesky previews", () => {
    const draft = post();
    const parts = Array.from({ length: 10 }, (_, position) =>
      part(draft.id, { position, text: `https://example.test/${position}` }),
    );
    const { media: video } = aVideo({ status: "uploading" });
    const attachments = selectPartImages(
      tablesOf({
        post: [draft],
        post_part: parts,
        media: [video],
        part_media: [partMedia(parts[1]?.id ?? "", video.id)],
      }),
    );
    const cards = previewsOf(
      parts.map(({ text }) => text),
      ["bluesky", "linkedin"],
    );
    const shown = visiblePreviews(
      cards,
      parts.map(({ id }) => imagesOf(attachments, id).length > 0),
    );

    // LinkedIn joins the parts, so even the first link loses its
    // LinkedIn preview. Only the video part loses its Bluesky preview.
    expect(shown[0]).toEqual([
      { link: "https://example.test/0", networks: ["bluesky"] },
    ]);
    expect(shown[1]).toEqual([]);
    expect(shown[8]).toEqual([
      { link: "https://example.test/8", networks: ["bluesky"] },
    ]);
    expect(shown[9]).toEqual([]);
  });

  it("warns about the video layout that Threads checks at publication", () => {
    const threads = limitsSchema.parse({
      network: "threads",
      maxCharacters: 500,
    });
    expect(imageNotes([aVideo()], [threads], false)).toEqual([
      "Threads needs a video exported with fast start and no edit lists, and sound in mono or stereo at 48 kHz or less. pigy checks this before publishing.",
    ]);
  });

  it("says that LinkedIn omits the video description and the card", () => {
    const linkedin = limitsSchema.parse({
      network: "linkedin",
      maxCharacters: 3000,
    });
    expect(imageNotes([aVideo()], [linkedin, blueskyLimits], true)).toEqual([
      "LinkedIn does not receive the video description. Include it in the post text if needed.",
      "An attached video replaces the link card on Bluesky and LinkedIn.",
    ]);
  });

  it("reminds of a video without a description, and says where the card of a link gives way to it", () => {
    expect(imageNotes([aVideo()], [mastodonLimits], false)).toEqual([]);
    expect(
      imageNotes([aVideo({}, "")], [blueskyLimits, mastodonLimits], true),
    ).toEqual([
      "The video has no description. People who use a screen reader hear nothing of it.",
      "An attached video replaces the link card on Bluesky.",
    ]);
    // Nothing is made smaller of a video, however large.
    expect(
      imageNotes([aVideo({ size: 90_000_000 })], [blueskyLimits], false),
    ).toEqual([]);
  });
});
