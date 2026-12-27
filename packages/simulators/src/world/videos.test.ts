import { memoryUsage } from "node:process";
import {
  aacConfig,
  pngFile,
  type SoundOptions,
  videoFile,
} from "@pigy/core/test-images";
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
      audioRate: 48000,
      audioChannels: 2,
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

  it("says how the sound is coded, or that the file does not say", () => {
    const soundOf = (sound: SoundOptions) => {
      const info = videoInfo(videoFile({ sound }));
      return [info?.audioRate, info?.audioChannels];
    };
    // AAC LC at the rate 0, 96 kHz, in six channels.
    expect(soundOf({ config: aacConfig([2, 5], [0, 4], [6, 4]) })).toEqual([
      96000, 6,
    ]);
    // The longest beginning: a type beyond 30, and a rate written out.
    expect(
      soundOf({
        config: aacConfig([31, 5], [10, 6], [15, 4], [50000, 24], [1, 4]),
      }),
    ).toEqual([50000, 1]);
    // It ends after the type.
    expect(soundOf({ config: aacConfig([2, 5]) })).toEqual([null, null]);
    // Nothing else of the file is asked: not the fields of the entry, and not
    // what MPEG-2 AAC has in the place of a configuration.
    for (const sound of [
      { config: null },
      { version: 2, config: null },
      { objectType: 0x67, config: new TextEncoder().encode("ADIF") },
    ] as const) {
      expect(soundOf(sound)).toEqual([null, null]);
    }
  });

  it("counts the channels that are listed where their number is 0", () => {
    // One element in front, one at the sides and one of low frequencies,
    // without a coupling channel or a way to mix them down. The first is
    // single and the second a pair.
    const list: Parameters<typeof aacConfig> = [
      [0, 3],
      [0, 10],
      [1, 4],
      [1, 4],
      [0, 4],
      [1, 2],
      [0, 3 + 4 + 3],
      [0b00000, 5],
      [0b10000, 5],
      [0, 4],
    ];
    const channelsOf = (config: Uint8Array) =>
      videoInfo(videoFile({ sound: { config } }))?.audioChannels;
    const config = aacConfig([2, 5], [3, 4], [0, 4], ...list);
    expect(channelsOf(config)).toBe(4);
    // Cut off in the last element, it does not say how many there are.
    expect(channelsOf(config.subarray(0, -1))).toBeNull();
    // HE-AAC, with the rate that it plays at and the type of the AAC within.
    expect(
      channelsOf(aacConfig([5, 5], [6, 4], [0, 4], [3, 4], [2, 5], ...list)),
    ).toBe(4);
    // The type 23, AAC LD, is followed by something else than a list.
    expect(channelsOf(aacConfig([23, 5], [3, 4], [0, 4], ...list))).toBeNull();
  });

  it("reads only the beginning of a configuration, however long it is", () => {
    const config = new Uint8Array(4_000_000);
    config.set(aacConfig([2, 5], [0, 4], [6, 4]));
    const file = videoFile({ sound: { lengthBytes: 4, config } });
    const before = memoryUsage().heapUsed;
    const info = videoInfo(file);
    // A Durable Object has 128 MB for everything. Bits as text would take
    // 32 MB at the least.
    expect(memoryUsage().heapUsed - before).toBeLessThan(16_000_000);
    expect(info).toMatchObject({ audioRate: 96000, audioChannels: 6 });
  });

  it("reads nothing beyond an entry that is too short", () => {
    const file = videoFile();
    const view = new DataView(file.buffer);
    const text = new TextDecoder("latin1").decode(file);
    const entry = text.lastIndexOf("mp4a") - 4;
    // The entry ends after 12 bytes, and another box takes the rest.
    view.setUint32(entry + 12, view.getUint32(entry) - 12);
    file.set(new TextEncoder().encode("free"), entry + 16);
    view.setUint32(entry, 12);
    const info = videoInfo(file);
    expect(info).toMatchObject({
      audioFormat: "mp4a",
      audioRate: null,
      audioChannels: null,
    });
  });

  it("takes nothing that is no video, and nothing whose boxes do not fit", async () => {
    expect(videoInfo(await pngFile(4, 4))).toBeNull();
    expect(videoInfo(new TextEncoder().encode("<html>"))).toBeNull();
    const cut = videoFile();
    expect(videoInfo(cut.subarray(0, cut.length - 10))).toBeNull();
  });
});
