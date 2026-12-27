import { pngFile, videoFile } from "@pigy/core/test-images";
import { describe, expect, it } from "vitest";
import { videoInfo } from "./videos.ts";

describe("videoInfo", () => {
  it("reads an MP4 as a network does: its picture, its length, its rate and its codecs", () => {
    expect(
      videoInfo(videoFile({ width: 640, height: 360, frames: 60 })),
    ).toEqual({
      type: "video/mp4",
      moovFirst: false,
      hasEditList: false,
      width: 640,
      height: 360,
      duration: 2000,
      frameRate: 30,
      videoFormat: "avc1",
      audioFormat: "mp4a",
    });
  });

  it("reads a QuickTime file that a phone turned, without sound, and with 64-bit sizes", () => {
    const info = videoInfo(
      videoFile({
        brand: "qt  ",
        width: 1920,
        height: 1080,
        rotation: 90,
        videoFormat: "hvc1",
        audioFormat: null,
        largeSizes: true,
        moovFirst: true,
      }),
    );
    expect(info).toMatchObject({
      type: "video/quicktime",
      // As it is shown.
      width: 1080,
      height: 1920,
      videoFormat: "hvc1",
      audioFormat: null,
    });
  });

  it("tells MP3 from AAC in an mp4a entry, also where QuickTime describes it", () => {
    const formatOf = (options: Parameters<typeof videoFile>[0]) =>
      videoInfo(videoFile(options))?.audioFormat;
    for (const objectType of [0x67, 0x00, 0xff]) {
      expect(formatOf({ sound: { objectType } })).toBe("mp4a");
    }
    for (const sound of [
      { version: 0, lengthBytes: 4 },
      { optionalFields: true },
      { version: 1 },
      { version: 2 },
      { version: "iso" },
    ] as const) {
      expect(formatOf({ sound: { ...sound, objectType: 0x6b } })).toBe(
        "mp4a.6b",
      );
    }
  });

  it("takes nothing that is no video, and nothing whose boxes do not fit", async () => {
    expect(videoInfo(await pngFile(4, 4))).toBeNull();
    expect(videoInfo(new TextEncoder().encode("<html>"))).toBeNull();
    const cut = videoFile();
    expect(videoInfo(cut.subarray(0, cut.length - 10))).toBeNull();
  });
});
