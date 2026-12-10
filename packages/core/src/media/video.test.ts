import { describe, expect, test } from "vitest";
import {
  be,
  box,
  concat,
  contains,
  frameFill,
  fullBox,
  inPieces,
  largeBox,
  utf8,
  videoFile,
} from "./test-images.ts";
import {
  cleanVideo,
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
    expect((await refusal(videoFile({ audioFormat: "samr" }))).code).toBe(
      "unsupported",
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
    expect(error.code).toBe("too_large");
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

describe("the copy that pigy keeps", () => {
  const place = "+52.3700+004.8900+002.000/";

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
