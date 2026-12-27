import { maxPartTextLength } from "@pigy/core";
import { jpegFile, videoFile } from "@pigy/core/test-images";
import { describe, expect, it } from "vitest";
import { checkFiles } from "./media.ts";
import {
  sharedFrom,
  sharedMedia,
  sharedText,
  sharesSomething,
  textLeftOut,
} from "./share.ts";

it.each([
  [
    "a page that a browser shares, as its title and its address",
    { title: "A fine article", text: "", url: "https://example.com/article" },
    "A fine article\n\nhttps://example.com/article",
  ],
  [
    "a text with the address in it, as many apps share",
    { text: "Look at this https://example.com/a", url: "" },
    "Look at this https://example.com/a",
  ],
  [
    "a text and an address apart",
    { text: "Look at this", url: "https://example.com/a" },
    "Look at this\n\nhttps://example.com/a",
  ],
  [
    "an address that is in the text already, once",
    { text: "Look: https://example.com/a", url: "https://example.com/a" },
    "Look: https://example.com/a",
  ],
  [
    "the title of a page whose address came as the text",
    { title: "A fine article", text: "https://example.com/article" },
    "A fine article\n\nhttps://example.com/article",
  ],
  [
    "a text of the person's without the title that came with it",
    { title: "Shared from Notes", text: "My own words" },
    "My own words",
  ],
  ["a title alone", { title: "Only this" }, "Only this"],
  ["an address alone", { url: "https://example.com/" }, "https://example.com/"],
  ["nothing", {}, ""],
  ["only spaces", { title: " ", text: "\n", url: "  " }, ""],
])("makes a draft of %s", (_what, shared, text) => {
  expect(sharedText(shared)).toBe(text);
});

it("keeps whole characters when the combined title and URL reach the draft limit", () => {
  const url = "https://a.test/";
  const title = "x".repeat(maxPartTextLength - 3 - url.length);
  const text = sharedText({ title, url: `${url}🌊` });
  expect(text.endsWith(url)).toBe(true);
  expect(text).toHaveLength(maxPartTextLength - 1);
});

it("cuts what is longer than a part of a post may be", () => {
  const text = sharedText({ text: "a".repeat(maxPartTextLength + 5) });

  expect(text).toHaveLength(maxPartTextLength);
});

it("says that the end of a text was left out, and only when it was", () => {
  const most = "a".repeat(maxPartTextLength);

  expect(textLeftOut({ text: most })).toBeNull();
  expect(textLeftOut({ text: `${most}b` })).toContain("the rest is left out");
  // The text fits and the address after it does not.
  expect(textLeftOut({ text: most, url: "https://a.test/" })).not.toBeNull();
  // The white space around a text is no part of it.
  expect(textLeftOut({ text: `${most}\n\n` })).toBeNull();
});

/** The query of the address that a share of `shared` opens. */
const queryOf = (shared: Record<string, string>) =>
  `?${new URLSearchParams(shared)}`;

it.each([
  // Each reads like JSON, which is how a router reads a query: as
  // nothing, as a list, as an object, as a number that a float cannot
  // hold, and as a text without its quotation marks.
  ["null"],
  ["[1,2]"],
  ['{"a":1}'],
  ["9007199254740993"],
  ['"quoted"'],
  ["true"],
  ["2026"],
])("reads %s from an address as the text that it is", (text) => {
  expect(sharedFrom(queryOf({ text }))).toEqual({ text });
  expect(sharedFrom(queryOf({ title: text, text: "", url: text }))).toEqual({
    title: text,
    text: "",
    url: text,
  });
  expect(sharedText(sharedFrom(queryOf({ text })))).toBe(text);
});

it("reads what was shared from an address with or without its question mark, and nothing else of it", () => {
  const query =
    "title=A+fine+article&url=https%3A%2F%2Fexample.com%2F%3Fa%3D1%26b%3D2&x=1";

  for (const written of [query, `?${query}`]) {
    expect(sharedFrom(written)).toEqual({
      title: "A fine article",
      url: "https://example.com/?a=1&b=2",
    });
  }
  expect(sharedFrom("")).toEqual({});
});

it("reads the name of the files that the service worker keeps for a share, and a share of files alone shares something", () => {
  const shared = sharedFrom("files=0193-share");
  expect(shared).toEqual({ files: "0193-share" });
  expect(sharedText(shared)).toBe("");
  expect(sharesSomething(shared)).toBe(true);
  expect(sharesSomething(sharedFrom("files="))).toBe(false);
  expect(sharesSomething(sharedFrom("text=+"))).toBe(false);
});

describe("sharedMedia", () => {
  const file = (name: string, bytes: Uint8Array) => ({
    name,
    type: "image/png",
    file: new Blob([bytes as Uint8Array<ArrayBuffer>]),
  });
  const image = file("photo.png", jpegFile(40, 30));
  const clip = file("clip.png", videoFile());

  it("keeps compatible files in order and explains what it left out", async () => {
    const { files, notes } = await sharedMedia(
      {
        id: "share",
        at: 0,
        files: [
          image,
          clip,
          file("page.png", new TextEncoder().encode("<html>")),
          image,
        ],
        left: 2,
      },
      checkFiles,
    );
    expect(files.map(({ facts }) => facts.type)).toEqual([
      "image/jpeg",
      "image/jpeg",
    ]);
    expect(notes).toEqual([
      expect.stringContaining("clip.png was not added"),
      expect.stringContaining("page.png is not a JPEG"),
      expect.stringContaining(
        "2 files were too large or beyond the file limit",
      ),
    ]);
  });

  it("keeps just the first video, even with other images and videos", async () => {
    const { files, notes } = await sharedMedia(
      {
        id: "share",
        at: 0,
        files: [clip, image, clip],
        left: 0,
      },
      checkFiles,
    );
    expect(files).toHaveLength(1);
    expect(files[0]?.facts.type).toBe("video/mp4");
    expect(notes).toEqual([
      "photo.png was not added. This part already has a video.",
      "clip.png was not added. This part already has a video.",
    ]);
  });

  it("says of a shared video that its sound is switched off and goes along", async () => {
    const muted = file("muted.mp4", videoFile({ sound: { volume: 0 } }));
    const { files, notes } = await sharedMedia(
      { id: "share", at: 0, files: [muted], left: 0 },
      checkFiles,
    );
    expect(files).toHaveLength(1);
    expect(notes).toEqual([
      expect.stringContaining("The sound of muted.mp4 is switched off"),
    ]);
  });

  it("recognizes a shared video even if the sender calls it a PNG", async () => {
    const file = new Blob([videoFile() as Uint8Array<ArrayBuffer>]);
    const share = {
      id: "share",
      at: 0,
      files: [{ file, name: "clip.png", type: "image/png" }],
      left: 0,
    };
    expect(await sharedMedia(share, checkFiles)).toMatchObject({
      files: [
        {
          file: { name: "clip.png" },
          facts: { type: "video/mp4", width: 320, height: 240, duration: 1000 },
        },
      ],
      notes: [],
    });
  });

  it("says why nothing was taken where every file was too large, or the whole share", async () => {
    const none = (left: number, tooLarge?: boolean) => ({
      id: "share",
      at: 0,
      files: [],
      left,
      ...(tooLarge && { tooLarge }),
    });
    for (const [share, reason] of [
      [none(1), "1 file was too large"],
      [none(3), "3 files were too large"],
      [none(0, true), "What was shared is too large"],
    ] as const) {
      const { files, notes } = await sharedMedia(share, checkFiles);
      expect(files).toEqual([]);
      expect(notes[0]).toContain(reason);
      expect(notes[0]).toContain("20 MiB per file");
      expect(notes[0]).toContain("Add images or a video");
    }
  });

  it("says that the files are gone where the device no longer has them", async () => {
    expect(await sharedMedia(undefined, checkFiles)).toEqual({
      files: [],
      notes: [
        "The files of this share are no longer on this device. Share them again.",
      ],
    });
  });
});
