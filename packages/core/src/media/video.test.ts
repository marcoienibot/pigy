import { describe, expect, test } from "vitest";
import { uuidv7 } from "../id.ts";
import { mutators } from "../sync/mutators.ts";
import {
  aacConfig,
  be,
  box,
  concat,
  contains,
  frameFill,
  fullBox,
  inPieces,
  largeBox,
  type SoundOptions,
  soundFill,
  utf8,
  videoFile,
} from "./test-images.ts";
import {
  audioCodecs,
  cleanVideo,
  codecNames,
  formatDuration,
  maxMovieBytes,
  maxVideoBytes,
  memoryBytes,
  scanVideo,
  type VideoBytes,
  VideoRefused,
  type VideoScan,
} from "./video.ts";

const scan = (bytes: Uint8Array) => scanVideo(memoryBytes(bytes));

// In the fixtures below the movie is last. Change a box of a track and
// the sizes of its parents, leaving all the media offsets valid.
function replaceInTrack(
  file: Uint8Array,
  path: string,
  change: (box: Uint8Array) => Uint8Array,
  track = 1,
) {
  const sizes = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const parents: number[] = [];
  let at = 0;
  for (const type of ["moov", "trak", ...(path ? path.split("/") : [])]) {
    at += indexOf(file.subarray(at), utf8(type)) - 4;
    if (type === "trak") {
      for (let n = 1; n < track; n++) at += sizes.getUint32(at);
    }
    parents.push(at);
    at += 8;
  }
  const start = at - 8;
  const end = start + sizes.getUint32(start);
  const result = concat(
    file.subarray(0, start),
    change(file.slice(start, end)),
    file.subarray(end),
  );
  parents.pop();
  for (const parent of parents) {
    result.set(
      be(sizes.getUint32(parent) + result.length - file.length, 4),
      parent,
    );
  }
  return result;
}

const table = "mdia/minf/stbl";

/** The copy that pigy keeps of `bytes`, read in pieces of `piece`. */
async function copyOf(bytes: Uint8Array, piece = 1000) {
  const found = await scan(bytes);
  const pieces: Uint8Array[] = [];
  await cleanVideo(inPieces(bytes, piece), found, (bytes) => {
    pieces.push(bytes);
  });
  return { found, copy: concat(...pieces) };
}

async function refusal(bytes: Uint8Array | VideoBytes) {
  try {
    await scanVideo(bytes instanceof Uint8Array ? memoryBytes(bytes) : bytes);
  } catch (error) {
    if (error instanceof VideoRefused) return error;
    throw error;
  }
  throw new Error("The file was taken");
}

describe("what a video is", () => {
  test("a single frame in an hour gives both upload mutations a positive frame rate", async () => {
    const file = videoFile({
      frames: 1,
      frameRate: 1 / 3600,
      audioFormat: null,
    });
    const { facts } = await scan(file);
    expect(facts.duration).toBe(3_600_000);
    expect(facts.frameRate).toBe(1 / 3600);
    const ready = { id: uuidv7(new Date()), ...facts };
    const create = { ...ready, kind: "video", name: "still.mp4" };
    expect(mutators["media.create"].schema.parse(create)).toEqual(create);
    expect(mutators["media.ready"].schema.parse(ready)).toEqual(ready);
  });

  test("an MP4 of a phone, with its header after the media", async () => {
    const { facts } = await scan(videoFile());
    expect(facts).toEqual({
      type: "video/mp4",
      width: 320,
      height: 240,
      duration: 1000,
      frameRate: 30,
      videoCodec: "h264",
      audioCodec: "aac",
      size: videoFile().length,
    });
  });

  test("the same with the header first", async () => {
    const { facts } = await scan(videoFile({ moovFirst: true }));
    expect(facts.duration).toBe(1000);
    expect(facts.videoCodec).toBe("h264");
  });

  test("QuickTime, as an iPhone writes it: HEVC, turned for a portrait", async () => {
    const { facts } = await scan(
      videoFile({
        brand: "qt  ",
        videoFormat: "hvc1",
        width: 1920,
        height: 1080,
        rotation: 90,
        frames: 60,
        frameRate: 60,
      }),
    );
    expect(facts).toMatchObject({
      type: "video/quicktime",
      // Shown as it was held.
      width: 1080,
      height: 1920,
      duration: 1000,
      frameRate: 60,
      videoCodec: "hevc",
    });
  });

  test("a turn by half keeps the sides", async () => {
    const { facts } = await scan(videoFile({ rotation: 180 }));
    expect([facts.width, facts.height]).toEqual([320, 240]);
  });

  test("a video without sound", async () => {
    const { facts } = await scan(videoFile({ audioFormat: null }));
    expect(facts.audioCodec).toBeNull();
  });

  test.each([
    [0x40, "aac"],
    [0x66, "aac"],
    [0x67, "aac"],
    [0x68, "aac"],
    [0x69, "mp3"],
    [0x6b, "mp3"],
    [0xa5, "ac3"],
    [0xa6, "eac3"],
    [0xad, "opus"],
    // Forbidden, and not specified: they say nothing.
    [0x00, "aac"],
    [0xff, "aac"],
  ])("mp4a sound of the object type %i is %s", async (objectType, codec) => {
    const { facts } = await scan(videoFile({ sound: { objectType } }));
    expect(facts.audioCodec).toBe(codec);
  });

  // MP3 in each, because AAC is what a scan says that finds no object type.
  test.each<[string, SoundOptions]>([
    ["isom", { lengthBytes: 1 }],
    ["isom", { lengthBytes: 4 }],
    ["isom", { optionalFields: true }],
    ["qt  ", { version: 1 }],
    ["qt  ", { version: 2 }],
    ["isom", { version: 1 }],
    ["isom", { version: "iso" }],
  ])("the object type is found in %s with %j", async (brand, options) => {
    const sound = { ...options, objectType: 0x6b };
    const { facts } = await scan(videoFile({ brand, sound }));
    expect(facts.audioCodec).toBe("mp3");
  });

  /** MP3 with `count` empty boxes ahead of the `esds` box. */
  const crowded = (count: number, wave: boolean) =>
    replaceInTrack(
      videoFile({ sound: { objectType: 0x6b } }),
      `${table}/stsd`,
      (entries) => {
        const at = indexOf(entries, utf8("esds")) - 4;
        const boxes = concat(
          ...Array.from({ length: count }, () => box("free")),
          entries.subarray(at),
        );
        return fullBox(
          "stsd",
          0,
          0,
          be(1, 4),
          box(
            "mp4a",
            entries.subarray(24, at),
            wave ? box("wave", boxes) : boxes,
          ),
        );
      },
      2,
    );

  test.each([false, true])(
    "the object type is found behind thousands of boxes, each counted once, in wave: %s",
    async (wave) => {
      const { facts } = await scan(crowded(6000, wave));
      expect(facts.audioCodec).toBe("mp3");
    },
  );

  test.each([false, true])(
    "more boxes in the sound entry than a header may have are refused and not taken for AAC, in wave: %s",
    async (wave) => {
      const error = await refusal(crowded(10_000, wave));
      expect(error.message).toContain("more boxes than a video has");
    },
  );

  test("mp4a sound whose object type cannot be read is taken for AAC", async () => {
    const empty = videoFile({ sound: { objectType: null } });
    expect((await scan(empty)).facts.audioCodec).toBe("aac");
    // The descriptor of the stream, the second byte of what is in the
    // box: longer than the box, and with a length that does not end.
    for (const length of [be(0x7f, 1), be(0xffffffff, 4)]) {
      const file = videoFile({ sound: { objectType: 0x6b } });
      file.set(length, indexOf(file, utf8("esds")) + 9);
      expect((await scan(file)).facts.audioCodec).toBe("aac");
    }
  });

  test("lengths of 64 bits, as a file of more than 4 GiB has them", async () => {
    const { facts } = await scan(videoFile({ largeSizes: true }));
    expect(facts.duration).toBe(1000);
  });

  test("a file read in windows takes few reads, wherever its header is", async () => {
    for (const moovFirst of [false, true]) {
      const bytes = videoFile({ moovFirst, frameBytes: 200_000, frames: 10 });
      let reads = 0;
      await scanVideo({
        size: bytes.length,
        read: async (offset, length) => {
          reads += 1;
          return bytes.slice(offset, offset + length);
        },
      });
      // The file type, the media data, the header, and the end: the
      // media data is jumped over and not read.
      expect(reads).toBeLessThanOrEqual(4);
    }
  });

  test("durations are said as people read them", () => {
    expect(formatDuration(7_400)).toBe("0:07");
    expect(formatDuration(723_000)).toBe("12:03");
    expect(formatDuration(3_723_000)).toBe("1:02:03");
  });
});

describe("how the sound is coded", () => {
  const soundOf = async (sound: SoundOptions, brand = "isom") =>
    (await scan(videoFile({ brand, sound }))).sound;

  // The type, the rate by its index and the layout. The fields of the entry
  // say 48 kHz and stereo in each.
  test.each<[string, Parameters<typeof aacConfig>, number, number]>([
    [
      "AAC LC",
      [
        [2, 5],
        [4, 4],
        [1, 4],
      ],
      44100,
      1,
    ],
    [
      "six channels at 96 kHz",
      [
        [2, 5],
        [0, 4],
        [6, 4],
      ],
      96000,
      6,
    ],
    [
      "the layout 7, which has eight",
      [
        [2, 5],
        [3, 4],
        [7, 4],
      ],
      48000,
      8,
    ],
    [
      "a rate written out",
      [
        [2, 5],
        [15, 4],
        [50000, 24],
        [1, 4],
      ],
      50000,
      1,
    ],
    [
      "a type beyond 30",
      [
        [31, 5],
        [10, 6],
        [4, 4],
        [1, 4],
      ],
      44100,
      1,
    ],
    // As it is coded: it plays at 48 kHz.
    [
      "HE-AAC",
      [
        [5, 5],
        [6, 4],
        [2, 4],
        [3, 4],
        [2, 5],
      ],
      24000,
      2,
    ],
    // The AAC encoder of FFmpeg, asked for HE-AAC, which it has not: the
    // configuration of AAC LC with the type 5 in its place.
    [
      "5.1 at 96 kHz that FFmpeg calls HE-AAC",
      [
        [5, 5],
        [0, 4],
        [6, 4],
        [0, 3],
        [0x2b7, 11],
        [5, 5],
        [0, 1],
      ],
      96000,
      6,
    ],
  ])("by the configuration of %s", async (_, fields, sampleRate, channels) => {
    const config = aacConfig(...fields);
    expect(await soundOf({ config })).toEqual({ sampleRate, channels });
  });

  test("is not said by a configuration that does not say it", async () => {
    // It ends in the middle of the rate, and has a rate and a layout that
    // stand for nothing.
    for (const config of [
      aacConfig([2, 5]),
      aacConfig([2, 5], [13, 4], [9, 4]),
    ]) {
      expect(await soundOf({ config })).toEqual({
        sampleRate: null,
        channels: null,
      });
    }
  });

  const bytesOf = (hex: string) =>
    Uint8Array.from(hex.match(/../g) ?? [], (byte) =>
      Number.parseInt(byte, 16),
    );
  // The configurations that the AAC encoder of FFmpeg 7.1 writes for the
  // layouts that have no number, by `put_audio_specific_config` and the
  // table `aac_pce_configs` of its aacenc.c: AAC LC at 48 kHz, a program
  // config element with the name of the library, and no HE-AAC.
  const listed = {
    "2.1": "118004c4010020000d4c61766336312e31392e31303056e500",
    "5.1(side)": "118004c844002000c40d4c61766336312e31392e31303056e500",
  };

  test.each([
    ["2.1", 3],
    ["5.1(side)", 6],
  ] as const)(
    "by the elements that FFmpeg lists for %s",
    async (name, channels) => {
      const config = bytesOf(listed[name]);
      expect(await soundOf({ config })).toEqual({
        sampleRate: 48000,
        channels,
      });
      // Cut off in its last element, it does not say how many there are.
      const cut = config.subarray(0, name === "2.1" ? 7 : 8);
      expect(await soundOf({ config: cut })).toEqual({
        sampleRate: 48000,
        channels: null,
      });
    },
  );

  test.each<[string, Parameters<typeof aacConfig>]>([
    [
      "AAC Main",
      [
        [1, 5],
        [3, 4],
        [0, 4],
      ],
    ],
    [
      "AAC LC",
      [
        [2, 5],
        [3, 4],
        [0, 4],
      ],
    ],
    [
      "AAC LTP",
      [
        [4, 5],
        [3, 4],
        [0, 4],
      ],
    ],
    // With the rate that it plays at, by its index and written out, and the
    // type of the AAC LC within.
    [
      "HE-AAC",
      [
        [5, 5],
        [3, 4],
        [0, 4],
        [0, 4],
        [2, 5],
      ],
    ],
    [
      "HE-AAC v2",
      [
        [29, 5],
        [3, 4],
        [0, 4],
        [15, 4],
        [96000, 24],
        [2, 5],
      ],
    ],
  ])(
    "by the elements of %s, behind a delay and the ways to mix it down",
    async (_, fields) => {
      const config = aacConfig(
        ...fields,
        // A delay.
        [1, 2],
        [0, 14],
        [0, 1],
        // One element in front, one at the back and a low frequency one,
        // with data and a coupling channel, which are no channels.
        [0, 10],
        [1, 4],
        [0, 4],
        [1, 4],
        [1, 2],
        [1, 3],
        [1, 4],
        // Three ways to mix down.
        [0b10001, 5],
        [0b10001, 5],
        [0b1001, 4],
        // A single element, a pair and the low frequencies.
        [0b00000, 5],
        [0b10000, 5],
        [0, 4],
      );
      expect(await soundOf({ config })).toEqual({
        sampleRate: 48000,
        channels: 4,
      });
    },
  );

  test.each<[string, SoundOptions, string]>([
    ["without a configuration", { config: null }, "isom"],
    ["without a descriptor", { objectType: null }, "isom"],
    // The fields of these versions have a rate and channels as well.
    ["without a configuration", { version: 1, config: null }, "qt  "],
    ["without a configuration", { version: 2, config: null }, "qt  "],
    // Read as the configuration of MPEG-4 it says 64 kHz.
    [
      "of MPEG-2, with the header of an ADIF file",
      { objectType: 0x67, config: utf8("ADIF\0\0\0\0") },
      "isom",
    ],
  ])("is not said by AAC %s: %j", async (_, sound, brand) => {
    expect(await soundOf(sound, brand)).toEqual({
      sampleRate: null,
      channels: null,
    });
  });

  test("is not said of another codec, or without sound", async () => {
    for (const audioFormat of ["ac-3", null]) {
      expect((await scan(videoFile({ audioFormat }))).sound).toEqual({
        sampleRate: null,
        channels: null,
      });
    }
  });
});

/** The second track of `file`, its sound. */
function soundTrackOf(file: Uint8Array): Uint8Array {
  let found = new Uint8Array(0);
  replaceInTrack(file, "", (track) => (found = track.slice()), 2);
  return found;
}

/** `file` with `track` ahead of the track of its sound. */
const withSoundBefore = (file: Uint8Array, track: Uint8Array) =>
  replaceInTrack(file, "", (own) => concat(track, own), 2);

describe("sound that is switched off", () => {
  test.each<[SoundOptions, boolean]>([
    [{ enabled: false }, true],
    [{ volume: 0 }, true],
    // Quieter than full, and heard.
    [{ volume: 0.5 }, false],
    [{}, false],
  ])("a track of sound with %j: %s", async (sound, off) => {
    const file = videoFile({ sound });
    const { copy, found } = await copyOf(file);
    expect(found.soundOff).toBe(off);
    // The copy has the sound, and still says how it stands.
    expect(contains(copy, new Uint8Array(28).fill(soundFill))).toBe(true);
    expect((await scan(copy)).soundOff).toBe(off);
  });

  test.each<[string, SoundOptions]>([
    ["is switched off", { enabled: false }],
    ["has the volume 0", { volume: 0 }],
  ])(
    "a track that is heard is kept, and not the one before it that %s",
    async (_, sound) => {
      // The second track of sound is the first one, switched on and at the
      // full volume: 28 and 52 bytes into the track. Only one of the two is
      // kept, so both may name the same samples.
      const file = replaceInTrack(
        videoFile({ sound }),
        "",
        (track) => {
          const heard = track.slice();
          heard[19] = 3;
          heard.set(be(0x100, 2), 52);
          return concat(track, heard);
        },
        2,
      );
      const { copy, found } = await copyOf(file);
      expect(found.soundOff).toBe(false);
      expect((await scan(copy)).soundOff).toBe(false);
    },
  );

  test("of tracks that are all off, one that is enabled at the volume 0 is kept", async () => {
    const other = soundTrackOf(
      videoFile({ audioFormat: "ac-3", sound: { enabled: false } }),
    );
    const { facts, soundOff } = await scan(
      withSoundBefore(videoFile({ sound: { volume: 0 } }), other),
    );
    expect(facts.audioCodec).toBe("aac");
    expect(soundOff).toBe(true);
  });

  test("a header of a track with times of 64 bits", async () => {
    const wide = (sound: SoundOptions) =>
      replaceInTrack(
        videoFile({ sound }),
        "tkhd",
        (header) =>
          fullBox(
            "tkhd",
            1,
            3,
            be(0, 16),
            be(2, 4),
            be(0, 4),
            be(1000, 8),
            header.subarray(32),
          ),
        2,
      );
    expect((await scan(wide({ volume: 0 }))).soundOff).toBe(true);
    expect((await scan(wide({}))).soundOff).toBe(false);
  });

  test("a video without sound has none that is off", async () => {
    expect((await scan(videoFile({ audioFormat: null }))).soundOff).toBe(false);
  });
});

describe("a track of sound without a sample", () => {
  // Of a codec that pigy does not know: nothing of a track that is no
  // sound counts.
  const empty = (sound: SoundOptions = {}) =>
    videoFile({ audioFormat: "samr", sound: { ...sound, empty: true } });

  test("is no sound, and is left out of the copy", async () => {
    const { copy, found } = await copyOf(empty({ enabled: false }));
    expect(found.facts.audioCodec).toBeNull();
    expect(found.soundOff).toBe(false);
    expect(contains(copy, utf8("samr"))).toBe(false);
    expect((await scan(copy)).facts).toEqual(found.facts);
  });

  test("does not stand in for the one with samples behind it", async () => {
    const file = withSoundBefore(videoFile(), soundTrackOf(empty()));
    expect((await scan(file)).facts.audioCodec).toBe("aac");
  });

  const noEntries = fullBox("stsd", 0, 0, be(0, 4));

  test.each([
    ["no tables", table, box("stbl")],
    ["no description", `${table}/stsd`, noEntries],
  ])("is no sound with %s either", async (_, path, changed) => {
    const file = replaceInTrack(empty(), path, () => changed, 2);
    expect((await scan(file)).facts.audioCodec).toBeNull();
  });

  test("is refused as before where its tables do not agree", async () => {
    const file = replaceInTrack(
      videoFile(),
      `${table}/stsz`,
      () => fullBox("stsz", 0, 0, be(0, 4), be(0, 4)),
      2,
    );
    expect((await refusal(file)).message).toContain("a track has no samples");
  });

  test("a track with samples needs a description, and one table of them", async () => {
    // Of the picture and of the sound.
    for (const track of [1, 2]) {
      const without = (change: (own: Uint8Array) => Uint8Array) =>
        replaceInTrack(videoFile(), `${table}/stsd`, change, track);
      expect((await refusal(without(() => noEntries))).code).toBe(
        "unsupported",
      );
      const two = without((own) => concat(noEntries, own));
      expect((await refusal(two)).code).toBe("damaged");
    }
  });
});

describe("what is not taken", () => {
  test("a file that is no video", async () => {
    expect((await refusal(utf8("<html><body>hello</body></html>"))).code).toBe(
      "not_a_video",
    );
  });

  test("a file that begins with a file type and is no video: HEIF", async () => {
    const heif = concat(
      box("ftyp", utf8("heic"), be(0, 4), utf8("mif1heic")),
      box("mdat"),
    );
    expect((await refusal(heif)).code).toBe("not_a_video");
  });

  test("a file larger than pigy takes, by its size before anything is read", async () => {
    const error = await refusal({
      size: maxVideoBytes + 1,
      read: () => {
        throw new Error("Nothing is read of a file that is too large");
      },
    });
    expect(error.code).toBe("too_large");
  });

  test("a picture coded in a way that pigy does not know", async () => {
    const error = await refusal(videoFile({ videoFormat: "apcn" }));
    expect(error.code).toBe("unsupported");
    expect(error.message).toContain('"apcn"');
  });

  test("sound coded in a way that pigy does not know", async () => {
    const error = await refusal(videoFile({ audioFormat: "samr" }));
    expect(error.code).toBe("unsupported");
    expect(error.message).toBe(
      'pigy does not take this video: its sound is coded in a way that pigy does not know, "samr". pigy takes AAC, MP3, Opus, AC-3, E-AC-3, ALAC, FLAC and PCM. Export the video with AAC sound, which every network takes.',
    );
    // The words name every codec that pigy knows.
    for (const codec of audioCodecs) {
      expect(error.message).toContain(codecNames[codec]);
    }
  });

  test("mp4a sound of an object type that pigy does not know", async () => {
    // DTS.
    const error = await refusal(videoFile({ sound: { objectType: 0xa9 } }));
    expect(error.code).toBe("unsupported");
    expect(error.message).toContain(
      'its sound is coded in a way that pigy does not know, "mp4a.a9"',
    );
  });

  test("sound alone", async () => {
    const file = videoFile();
    // The handler of the picture's track says sound: no picture is left.
    const at = indexOf(file, utf8("vide"));
    file.set(utf8("soun"), at);
    expect((await refusal(file)).message).toContain("no picture");
  });

  test("a video in fragments", async () => {
    const file = concat(videoFile(), box("moof", box("mfhd", be(0, 8))));
    expect((await refusal(file)).code).toBe("unsupported");
  });

  test("a video without a header, as a recording that was cut off", async () => {
    const file = videoFile();
    const at = indexOf(file, utf8("moov")) - 4;
    expect((await refusal(file.subarray(0, at))).message).toContain(
      "no movie header",
    );
  });

  test("media in another file", async () => {
    const file = videoFile();
    // The flag of the reference that says "in this file" is taken away.
    const at = indexOf(file, utf8("url "));
    file[at + 7] = 0;
    expect((await refusal(file)).message).toContain("another file");
  });
});

describe("hostile files", () => {
  test("a second size table cannot change the count of a variable table", async () => {
    // Two entries would already run past the one size. A fixed table
    // could as easily claim billions, without making the file bigger.
    const file = videoFile({ frames: 1 });
    file.set(be(2, 4), indexOf(file, utf8("stsc")) + 16);
    const both = replaceInTrack(file, `${table}/stsz`, (sizes) =>
      concat(sizes, fullBox("stsz", 0, 0, be(1, 4), be(2, 4))),
    );
    expect((await refusal(both)).message).toContain("two tables");
  });

  test.each(["stsd", "stts", "stsc", "stco", "co64", "stbl"])(
    "two %s boxes cannot describe one track",
    async (type) => {
      const file = videoFile({ frames: 1, largeSizes: type === "co64" });
      const path = type === "stbl" ? table : `${table}/${type}`;
      // Even an empty second table creates two interpretations of
      // where to look for the pictures.
      const both = replaceInTrack(file, path, (original) => {
        if (type === "stbl") return concat(original, box(type));
        if (type === "stsd") return concat(original, original);
        return concat(original, fullBox(type, 0, 0, be(0, 4)));
      });
      expect((await refusal(both)).message).toContain("two tables");
    },
  );

  test("one track with offsets of both widths", async () => {
    const file = replaceInTrack(videoFile(), `${table}/stco`, (offsets) =>
      concat(offsets, fullBox("co64", 0, 0, be(0, 4))),
    );
    expect((await refusal(file)).message).toContain("two tables");
  });

  test("a duration and codec without any picture tables", async () => {
    const file = videoFile();
    for (const type of ["stsz", "stsc", "stco"])
      file.set(utf8("free"), indexOf(file, utf8(type)));
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("picture tables that all say there are no frames", async () => {
    let file = videoFile();
    for (const type of ["stsz", "stsc", "stco", "stts"]) {
      file = replaceInTrack(file, `${table}/${type}`, () =>
        fullBox(type, 0, 0, be(0, type === "stsz" ? 8 : 4)),
      );
    }
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a picture sample with no bytes inside a nonempty chunk", async () => {
    const file = videoFile({ frames: 2 });
    file.set(be(2, 4), indexOf(file, utf8("stsc")) + 16);
    file.set(be(0, 4), indexOf(file, utf8("stsz")) + 20);
    const oneChunk = replaceInTrack(file, `${table}/stco`, (offsets) =>
      fullBox("stco", 0, 0, be(1, 4), offsets.subarray(16, 20)),
    );
    expect((await refusal(oneChunk)).code).toBe("damaged");
  });

  test("the sample times count a different number of pictures", async () => {
    const file = videoFile();
    file.set(be(29, 4), indexOf(file, utf8("stts")) + 12);
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a run beginning beyond the last chunk", async () => {
    const file = replaceInTrack(
      videoFile({ frames: 1 }),
      `${table}/stsc`,
      (runs) =>
        fullBox(
          "stsc",
          0,
          0,
          be(2, 4),
          runs.subarray(16),
          be(2, 4),
          be(1, 4),
          be(1, 4),
        ),
    );
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a chunk referring to a description that is missing", async () => {
    const file = videoFile();
    file.set(be(2, 4), indexOf(file, utf8("stsc")) + 20);
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("two chunks cannot claim the same bytes", async () => {
    const file = videoFile();
    const first = indexOf(file, utf8("stco")) + 12;
    file.copyWithin(first + 4, first, first + 4);
    expect((await refusal(file)).message).toContain("overlap");
  });

  test.each(["stco", "stsc"])(
    "the limit on %s rows is shared even with discarded tracks",
    async (type) => {
      // Three extra tracks, each within the limit. The pictures and
      // sound of the movie put it over. No media need be allocated.
      const count = 40_000;
      const stride = type === "stsc" ? 12 : 4;
      const rows = new Uint8Array(count * stride);
      const view = new DataView(rows.buffer);
      for (let index = 0; index < count; index++) {
        view.setUint32(index * stride, index + 1);
        if (type === "stsc") {
          view.setUint32(index * stride + 4, 1);
          view.setUint32(index * stride + 8, 1);
        }
      }
      const file = replaceInTrack(
        videoFile({ metadataTrack: "metadata" }),
        `${table}/${type}`,
        () => fullBox(type, 0, 0, be(count, 4), rows),
        3,
      );
      const many = replaceInTrack(
        file,
        "",
        (track) => concat(track, track, track),
        3,
      );
      expect((await refusal(many)).message).toContain("more chunks");
    },
  );

  test("a box whose length is longer than the file", async () => {
    const file = videoFile();
    const at = indexOf(file, utf8("mdat")) - 4;
    file.set(be(file.length * 2, 4), at);
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a box whose length is shorter than its header", async () => {
    const file = videoFile();
    const at = indexOf(file, utf8("mdat")) - 4;
    file.set(be(4, 4), at);
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a box in the header that is longer than the box around it", async () => {
    const file = videoFile();
    const at = indexOf(file, utf8("mvhd")) - 4;
    file.set(be(0x7fffffff, 4), at);
    expect((await refusal(file)).message).toContain(
      "longer than what it is in",
    );
  });

  test("a length of 64 bits that no file has", async () => {
    const file = concat(
      box("ftyp", utf8("isom"), be(0, 4), utf8("isom")),
      concat(be(1, 4), utf8("mdat"), be(0xffffffff, 4), be(0xffffffff, 4)),
    );
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a length of 64 bits that says more than the file has", async () => {
    const file = concat(
      box("ftyp", utf8("isom"), be(0, 4), utf8("isom")),
      concat(be(1, 4), utf8("mdat"), be(0, 4), be(1 << 30, 4), be(0, 8)),
    );
    expect((await refusal(file)).code).toBe("damaged");
  });

  test("a box in the header without a length", async () => {
    const file = videoFile();
    const at = indexOf(file, utf8("mvhd")) - 4;
    file.set(be(0, 4), at);
    expect((await refusal(file)).message).toContain("no length");
  });

  test("boxes in boxes without end are not followed: the scan is over at once", async () => {
    // A thousand boxes, each in the one before, where a track header is
    // looked for. The scan looks into boxes only where their type says
    // what is in them.
    let nested = box("trak");
    for (let depth = 0; depth < 1000; depth++) nested = box("trak", nested);
    const file = concat(
      box("ftyp", utf8("isom"), be(0, 4), utf8("isom")),
      box("mdat", be(0, 16)),
      box("moov", fullBox("mvhd", 0, 0, be(0, 96)), nested),
    );
    const started = performance.now();
    expect((await refusal(file)).code).toBe("damaged");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("more boxes in the header than a video has", async () => {
    const many = new Uint8Array(8 * 20_000);
    for (let at = 0; at < many.length; at += 8) {
      many.set(concat(be(8, 4), utf8("free")), at);
    }
    const file = concat(
      box("ftyp", utf8("isom"), be(0, 4), utf8("isom")),
      box("mdat", be(0, 16)),
      box("moov", many),
    );
    expect((await refusal(file)).message).toContain("more boxes");
  });

  test("more boxes at the top than a video has", async () => {
    const parts = [box("ftyp", utf8("isom"), be(0, 4), utf8("isom"))];
    for (let index = 0; index < 200; index++) parts.push(box("free"));
    expect((await refusal(concat(...parts))).message).toContain("more boxes");
  });

  test("a header of 20 MiB is refused before it is read", async () => {
    const head = concat(
      box("ftyp", utf8("isom"), be(0, 4), utf8("isom")),
      box("mdat", be(0, 16)),
      be(8 + 20 * 1024 * 1024, 4),
      utf8("moov"),
    );
    const size = head.length + 20 * 1024 * 1024;
    let largest = 0;
    const error = await refusal({
      size,
      read: async (offset, length) => {
        largest = Math.max(largest, length);
        const out = new Uint8Array(Math.min(length, size - offset));
        out.set(head.subarray(offset, offset + out.length));
        return out;
      },
    });
    expect(error.code).toBe("header_too_large");
    expect(20 * 1024 * 1024).toBeGreaterThan(maxMovieBytes);
    // Nothing more than a window was asked for.
    expect(largest).toBeLessThanOrEqual(64 * 1024);
  });

  test("a file that is a video and something else behind it", async () => {
    const zip = concat(utf8("PK\u0003\u0004"), new Uint8Array(40));
    expect((await refusal(videoFile({ after: zip }))).code).toBe("damaged");
  });

  test("a file that is something else and a video behind it", async () => {
    const html = utf8("<!doctype html><script>alert(1)</script>");
    expect((await refusal(concat(html, videoFile()))).code).toBe("not_a_video");
  });

  test("a track that refers to bytes outside its media data", async () => {
    const file = videoFile();
    // The first chunk of the picture is said to be at the beginning of
    // the file, in the file type.
    const at = indexOf(file, utf8("stco")) + 12;
    file.set(be(0, 4), at);
    expect((await refusal(file)).message).toContain("outside its media data");
  });

  test("a track whose tables do not agree", async () => {
    const file = videoFile();
    // The table of sizes says one sample more than the chunks hold.
    const at = indexOf(file, utf8("stsz")) + 12;
    file.set(be(31, 4), at);
    expect((await refusal(file)).code).toBe("damaged");
  });
});

describe("QuickTime PCM sound", () => {
  // The fixture's 32 bytes of stereo, 16-bit sound form eight frames,
  // all in one chunk. QuickTime can write 1 for the size of each.
  function stereo(size: number) {
    let file = videoFile({
      brand: "qt  ",
      frames: 1,
      audioFormat: "sowt",
      metadataTrack: "private",
    });
    file = replaceInTrack(
      file,
      `${table}/stsz`,
      () => fullBox("stsz", 0, 0, be(size, 4), be(8, 4)),
      2,
    );
    file = replaceInTrack(
      file,
      `${table}/stts`,
      () => fullBox("stts", 0, 0, be(1, 4), be(8, 4), be(1, 4)),
      2,
    );
    return replaceInTrack(
      file,
      `${table}/stsc`,
      (runs) => {
        runs.set(be(8, 4), 20);
        return runs;
      },
      2,
    );
  }

  test.each([1, 4])(
    "keeps all the sound and no more when the size is %i",
    async (size) => {
      const file = stereo(size);
      const { copy, found } = await copyOf(file, 5);
      const start = indexOf(file, utf8("mdat")) + 4 + 64;
      expect(copy.subarray(start, start + 32)).toEqual(
        concat(be(0, 4), new Uint8Array(28).fill(soundFill)),
      );
      expect(contains(copy, utf8("private"))).toBe(false);
      expect((await scan(copy)).facts).toEqual(found.facts);
    },
  );

  test.each([1, 2])(
    "reads the frame size from a version %i sound description",
    async (version) => {
      // Both extensions describe four bytes per frame. Version 1 has
      // one 32-bit channel. Version 2 has two channels of 16 bits and
      // puts a placeholder in the old channel field.
      const entry = new Uint8Array(version === 1 ? 44 : 64);
      entry.set(be(1, 2), 6);
      entry.set(be(version, 2), 8);
      entry.set(be(version === 1 ? 1 : 3, 2), 16);
      entry.set(be(16, 2), 18);
      if (version === 1) {
        entry.set(concat(be(1, 4), be(4, 4), be(4, 4), be(2, 4)), 28);
      } else {
        entry.set(be(72, 4), 28);
        entry.set(be(2, 4), 40);
        entry.set(concat(be(16, 4), be(12, 4), be(4, 4), be(1, 4)), 48);
      }
      const file = replaceInTrack(
        stereo(1),
        `${table}/stsd`,
        () =>
          fullBox(
            "stsd",
            0,
            0,
            be(1, 4),
            box(version === 1 ? "in32" : "lpcm", entry),
          ),
        2,
      );
      const { copy } = await copyOf(file);
      expect(contains(copy, new Uint8Array(28).fill(soundFill))).toBe(true);
      expect(contains(copy, utf8("private"))).toBe(false);
    },
  );

  test("does not guess at a conflicting frame size", async () => {
    expect((await refusal(stereo(2))).message).toContain("PCM");
  });

  test("does not guess at a sound description it cannot read", async () => {
    const file = stereo(1);
    file.set(be(3, 2), indexOf(file, utf8("sowt")) + 12);
    expect((await refusal(file)).message).toContain("PCM");
  });
});

describe("the copy that pigy keeps", () => {
  const place = "+52.3700+004.8900+002.000/";

  test.each(["mdia/hdlr", "mdia/minf/hdlr"])(
    "clears the name of %s",
    async (path) => {
      const file = replaceInTrack(
        videoFile({ brand: "qt  " }),
        path === "mdia/hdlr" ? path : "mdia/minf/smhd",
        (original) =>
          path === "mdia/hdlr"
            ? box("hdlr", original.subarray(8, 32), utf8(place), be(0, 1))
            : concat(
                original,
                fullBox(
                  "hdlr",
                  0,
                  0,
                  utf8("dhlrurl "),
                  be(0, 12),
                  be(place.length, 1),
                  utf8(place),
                ),
              ),
        2,
      );
      const { copy, found } = await copyOf(file, 3);
      expect(contains(copy, utf8(place))).toBe(false);
      expect((await scan(copy)).facts).toEqual(found.facts);
    },
  );

  test.each([table, "mdia/minf/dinf", "edts", "tapt"])(
    "clears private boxes and padding in %s",
    async (path) => {
      const extras = concat(
        box("uuid", be(0, 16), utf8(place)),
        box("free", utf8(place)),
        box("priv", utf8(place)),
      );
      const file =
        path === "edts" || path === "tapt"
          ? replaceInTrack(videoFile(), "tkhd", (header) =>
              concat(header, box(path, extras)),
            )
          : replaceInTrack(videoFile(), path, (original) =>
              box(
                path === table ? "stbl" : "dinf",
                original.subarray(8),
                extras,
              ),
            );
      const { copy, found } = await copyOf(file, 7);
      expect(contains(copy, utf8(place))).toBe(false);
      expect(contains(copy, utf8("priv"))).toBe(false);
      expect((await scan(copy)).facts).toEqual(found.facts);
    },
  );

  test("keeps the self-contained reference without a path left in it", async () => {
    const file = replaceInTrack(videoFile(), "mdia/minf/dinf/dref", () =>
      fullBox("dref", 0, 0, be(1, 4), fullBox("url ", 0, 1, utf8(place))),
    );
    const { copy, found } = await copyOf(file);
    expect(contains(copy, utf8(place))).toBe(false);
    expect((await scan(copy)).facts).toEqual(found.facts);
  });

  test("preserves the samples but blanks the gaps in separate media boxes", async () => {
    const file = videoFile({ frames: 2, audioFormat: null });
    const at = indexOf(file, utf8("mdat")) + 4;
    const first = file.slice(at, at + 64);
    const second = file.slice(at + 64, at + 128);
    const gap = utf8(place);
    const split = concat(
      file.subarray(0, at - 8),
      box("mdat", first, gap),
      box("mdat", gap, second, gap),
      file.subarray(at + 128),
    );
    const offset = indexOf(split, utf8("stco")) + 12;
    split.set(be(at + 64 + 8 + 2 * gap.length, 4), offset + 4);
    const { copy } = await copyOf(split, 1);
    expect(contains(copy, gap)).toBe(false);
    expect(contains(copy, first)).toBe(true);
    expect(contains(copy, second)).toBe(true);
    // The first sample would cross the end of one box into the next.
    split.set(be(at + 1 + gap.length, 4), offset);
    expect((await refusal(split)).message).toContain("outside its media data");
  });

  test("has what the phone wrote of the place blank, and every frame where it was", async () => {
    const file = videoFile({
      location: place,
      xmp: "<x:xmpmeta>taken at home</x:xmpmeta>",
      metadataTrack: place,
    });
    expect(contains(file, utf8(place))).toBe(true);
    const { found, copy } = await copyOf(file);
    expect(copy.length).toBe(file.length);
    expect(contains(copy, utf8(place))).toBe(false);
    expect(contains(copy, utf8("taken at home"))).toBe(false);
    expect(contains(copy, utf8("com.apple.quicktime"))).toBe(false);
    // The copy is a video with the same picture and sound: read again, it
    // is what the file was, and its frames are the same bytes.
    expect((await scan(copy)).facts).toEqual(found.facts);
    for (let index = 0; index < 30; index++) {
      const frame = concat(be(index, 4), new Uint8Array(60).fill(frameFill));
      expect(contains(copy, frame)).toBe(true);
    }
  });

  test("has no time at which the video was taken", async () => {
    const created = 0x12345678;
    const file = videoFile({ created });
    expect(contains(file, be(created, 4))).toBe(true);
    const { copy } = await copyOf(file, 7);
    expect(contains(copy, be(created, 4))).toBe(false);
  });

  test("keeps nothing that no track refers to", async () => {
    const hidden = "a page that is not part of the video";
    const { copy } = await copyOf(videoFile({ hidden, moovFirst: true }));
    expect(contains(copy, utf8(hidden))).toBe(false);
  });

  test("keeps nothing of a box that is something else, in what it leaves out", async () => {
    const zip = concat(utf8("PK\u0003\u0004"), utf8("secret.txt"));
    const file = concat(videoFile(), box("junk", zip), box("free", utf8("x")));
    const { copy } = await copyOf(file);
    expect(contains(copy, utf8("secret.txt"))).toBe(false);
    expect(contains(copy, utf8("junk"))).toBe(false);
  });

  test("is the same in pieces of any size", async () => {
    const file = videoFile({ location: place, largeSizes: true });
    const [{ copy: one }, { copy: other }] = await Promise.all([
      copyOf(file, 1),
      copyOf(file, 4096),
    ]);
    expect(one).toEqual(other);
  });

  test("is not made of another file than the one that was scanned", async () => {
    const file = videoFile();
    const found: VideoScan = await scan(file);
    await expect(
      cleanVideo(inPieces(file.subarray(0, file.length - 1)), found, () => {}),
    ).rejects.toThrow("changed");
    await expect(
      cleanVideo(inPieces(concat(file, be(0, 8))), found, () => {}),
    ).rejects.toThrow("changed");
  });

  test("of a file with the header first, and the media data in a box of 64 bits", async () => {
    const file = videoFile({
      moovFirst: true,
      largeSizes: true,
      location: place,
    });
    const { found, copy } = await copyOf(file);
    expect(contains(copy, utf8(place))).toBe(false);
    expect((await scan(copy)).facts).toEqual(found.facts);
    expect(largeBox("mdat").length).toBe(16);
  });
});

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let index = 0; index < needle.length; index++) {
      if (haystack[at + index] !== needle[index]) continue outer;
    }
    return at;
  }
  throw new Error("Not found");
}
