/**
 * Video files for the tests of videos, made here: the tests import no code
 * of the application. Each MP4 uses fast start for Threads, with
 * the movie header before the media data, H.264 for its picture and no
 * sound unless a test asks for a track that is switched off. Its frames
 * hold no picture, so a browser does not play it: what pigy does with a
 * video is read from its boxes, which these have.
 */

const be = (value: number, bytes: number): Buffer => {
  const out = Buffer.alloc(bytes);
  // The upper bytes of an 8-byte number stay 0: no file here needs them.
  for (let index = 0; index < Math.min(bytes, 4); index++) {
    out[bytes - 1 - index] = (value >>> (8 * index)) & 0xff;
  }
  return out;
};

const box = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([
    be(8 + body.length, 4),
    Buffer.from(type, "latin1"),
    body,
  ]);
};

const fullBox = (type: string, flags: number, ...parts: Buffer[]) =>
  box(type, be(0, 1), be(flags, 3), ...parts);

// The matrix that turns nothing.
const identity = Buffer.concat(
  [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map((value) => be(value, 4)),
);

/**
 * An MP4 of `width` by `height` pixels that plays `seconds`, at 30 frames
 * a second of `frameBytes` each. `mutedSound` adds a track of AAC that its
 * header says is switched off, with one sample.
 */
export function mp4(
  width: number,
  height: number,
  { seconds = 1, frameBytes = 64, mutedSound = false } = {},
): Buffer {
  const rate = 30;
  const frames = seconds * rate;
  const ftyp = box(
    "ftyp",
    Buffer.from("isom", "latin1"),
    be(0x200, 4),
    Buffer.from("isomiso2mp41", "latin1"),
  );
  const pictures = Array.from({ length: frames }, (_, index) =>
    Buffer.concat([be(index, 4), Buffer.alloc(frameBytes - 4, 0x56)]),
  );
  const sounds = mutedSound ? [Buffer.alloc(32, 0x41)] : [];
  const mdat = box("mdat", ...pictures, ...sounds);
  let at = ftyp.length + 8;
  const placed = (samples: Buffer[]) =>
    samples.map((sample) => {
      const offset = at;
      at += sample.length;
      return { offset, length: sample.length };
    });
  const pictureAt = placed(pictures);
  const soundAt = placed(sounds);
  const created = be(3_700_000_000, 4);
  const avc1 = box(
    "avc1",
    be(0, 6),
    be(1, 2),
    be(0, 16),
    be(width, 2),
    be(height, 2),
    be(0x00480000, 4),
    be(0x00480000, 4),
    be(0, 4),
    be(1, 2),
    be(0, 32),
    be(0x18, 2),
    be(0xffff, 2),
    box("avcC", be(1, 4)),
  );
  // Without an `esds` box, which pigy takes for AAC.
  const mp4a = box(
    "mp4a",
    be(0, 6),
    be(1, 2),
    be(0, 8),
    be(2, 2),
    be(16, 2),
    be(0, 4),
    be(48000, 2),
    be(0, 2),
  );
  const track = (headerSize: number, sound: boolean) => {
    const samples = sound ? soundAt : pictureAt;
    // The time of each sample: the sound has one, as long as the video.
    const delta = (frames * 1000) / samples.length;
    return box(
      "trak",
      fullBox(
        "tkhd",
        // The first bit says that the track is switched on.
        sound ? 2 : 3,
        created,
        created,
        be(sound ? 2 : 1, 4),
        be(0, 4),
        be(frames * 1000, 4),
        be(0, 8),
        be(0, 4),
        be(sound ? 0x0100 : 0, 2),
        be(0, 2),
        identity,
        be(sound ? 0 : width * 0x10000, 4),
        be(sound ? 0 : height * 0x10000, 4),
      ),
      box(
        "mdia",
        fullBox(
          "mdhd",
          0,
          created,
          created,
          be(rate * 1000, 4),
          be(frames * 1000, 4),
          be(0x55c4, 2),
          be(0, 2),
        ),
        fullBox(
          "hdlr",
          0,
          be(0, 4),
          Buffer.from(sound ? "soun" : "vide", "latin1"),
          be(0, 12),
          Buffer.from("e2e\0", "latin1"),
        ),
        box(
          "minf",
          sound ? fullBox("smhd", 0, be(0, 4)) : fullBox("vmhd", 1, be(0, 8)),
          box("dinf", fullBox("dref", 0, be(1, 4), fullBox("url ", 1))),
          box(
            "stbl",
            fullBox("stsd", 0, be(1, 4), sound ? mp4a : avc1),
            fullBox("stts", 0, be(1, 4), be(samples.length, 4), be(delta, 4)),
            fullBox("stsc", 0, be(1, 4), be(1, 4), be(1, 4), be(1, 4)),
            fullBox(
              "stsz",
              0,
              be(0, 4),
              be(samples.length, 4),
              ...samples.map((sample) => be(sample.length, 4)),
            ),
            fullBox(
              "stco",
              0,
              be(samples.length, 4),
              ...samples.map(({ offset }) => be(offset + headerSize, 4)),
            ),
          ),
        ),
      ),
    );
  };
  const mvhd = fullBox(
    "mvhd",
    0,
    created,
    created,
    be(1000, 4),
    be(seconds * 1000, 4),
    be(0x00010000, 4),
    be(0x0100, 2),
    be(0, 10),
    identity,
    be(0, 24),
    be(mutedSound ? 3 : 2, 4),
  );
  // Fast start for Threads. The offsets count the movie header too.
  const movie = (size: number) =>
    box(
      "moov",
      mvhd,
      track(size, false),
      ...(mutedSound ? [track(size, true)] : []),
    );
  return Buffer.concat([ftyp, movie(movie(0).length), mdat]);
}
