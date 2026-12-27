/**
 * Video files made byte by byte, for the tests of every package: MP4 and
 * QuickTime as ISO/IEC 14496-12 lays them out, with the boxes that a
 * phone writes. They hold no picture that a decoder draws: their samples
 * are bytes that a test can find again, which is what the code that
 * reads the layout of a file, `scanVideo` and the simulators, needs.
 *
 * Exported from `@pigy/core/test-images`, next to the images.
 */

const encoder = new TextEncoder();

/** `parts` one after the other. */
export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A number as `bytes` bytes, big-endian, as the boxes write numbers. */
export function be(value: number, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  let rest = value;
  for (let index = bytes - 1; index >= 0; index--) {
    out[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return out;
}

/** The four characters of a type, as bytes: `©` is one byte, 0xa9. */
export const fourCc = (type: string) =>
  Uint8Array.from(type, (char) => char.charCodeAt(0) & 0xff);

/** Text as UTF-8. */
export const utf8 = (text: string) => encoder.encode(text);

/** A box of `type` with `parts` in it, with a length of 32 bits. */
export function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(...parts);
  return concat(be(8 + body.length, 4), fourCc(type), body);
}

/** A box with a length of 64 bits, as a file of more than 4 GiB writes it. */
export function largeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(...parts);
  return concat(be(1, 4), fourCc(type), be(16 + body.length, 8), body);
}

/** A full box: a box with a version and flags before what is in it. */
export const fullBox = (
  type: string,
  version: number,
  flags: number,
  ...parts: Uint8Array[]
) => box(type, be(version, 1), be(flags, 3), ...parts);

export type SoundOptions = {
  /**
   * The object type of the `esds` box: 0x40 for AAC, 0x6b for MP3. Null
   * for a box without a descriptor in it.
   */
  objectType?: number | null;
  /** How many bytes each length in the `esds` box takes. */
  lengthBytes?: 1 | 2 | 3 | 4;
  /**
   * Whether the descriptor of the stream has all of its optional fields:
   * another stream, an address of three bytes and a clock.
   */
  optionalFields?: boolean;
  /**
   * The version of the entry. QuickTime's 1 and 2 have more fields, and
   * put the `esds` box into a `wave` box. "iso" is the version 1 of
   * ISO/IEC 14496-12, which has neither.
   */
  version?: 0 | 1 | 2 | "iso";
  /**
   * The AudioSpecificConfig in the `esds` box of AAC, `aacConfig`, or null
   * for none. AAC LC, 48 kHz and stereo by default.
   */
  config?: Uint8Array | null;
  /** Whether the header of the track says that it is switched on. */
  enabled?: boolean;
  /** In the header of the track: 1 is the full volume. */
  volume?: number;
  /** A track without a sample, whose tables have no rows. */
  empty?: boolean;
};

export type VideoFileOptions = {
  /** The major brand: "isom" for MP4, "qt  " for QuickTime. */
  brand?: string;
  compatible?: string[];
  /** Of the picture as it is coded, before a turn. */
  width?: number;
  height?: number;
  /** How many frames, each a sample and a chunk of its own. */
  frames?: number;
  frameRate?: number;
  /** The bytes of each frame. */
  frameBytes?: number;
  /** The format of the picture's sample description. */
  videoFormat?: string;
  /** The format of the sound's, or null for a video without sound. */
  audioFormat?: string | null;
  /** What the description of the sound says besides its format. */
  sound?: SoundOptions;
  /** How the track header turns the picture, in degrees. */
  rotation?: 0 | 90 | 180 | 270;
  /** Where the movie header is: after the media data, as phones write it. */
  moovFirst?: boolean;
  /** One edit that plays the whole track, in edts/elst. */
  editList?: "video" | "audio";
  /**
   * A place, as a phone writes it, in ISO 6709: into `udta/©xyz` of the
   * movie and of the track of the picture, and into `meta` of the movie.
   */
  location?: string;
  /** XMP, in a `uuid` box at the top of the file. */
  xmp?: string;
  /** A track of timed metadata whose one sample holds this text. */
  metadataTrack?: string;
  /** Bytes in the media data that no track refers to. */
  hidden?: string;
  /** The media data in a box with a length of 64 bits. */
  largeSizes?: boolean;
  /** When the movie was made, in seconds since 1904, in every header. */
  created?: number;
  /** Bytes after the last box. */
  after?: Uint8Array;
};

/** The byte that every byte of frame `index` is, after its first four. */
export const frameFill = 0x56;
/** The same for the sound. */
export const soundFill = 0x41;

const identity = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

function matrixOf(rotation: number, width: number, height: number) {
  switch (rotation) {
    case 90:
      return [0, 0x10000, 0, -0x10000, 0, 0, height * 0x10000, 0, 0x40000000];
    case 180:
      return [
        -0x10000,
        0,
        0,
        0,
        -0x10000,
        0,
        width * 0x10000,
        height * 0x10000,
        0x40000000,
      ];
    case 270:
      return [0, -0x10000, 0, 0x10000, 0, 0, 0, width * 0x10000, 0x40000000];
    default:
      return identity;
  }
}

const matrix = (values: number[]) =>
  concat(...values.map((value) => be(value >>> 0, 4)));

/** The samples of a track: their bytes, and where each is in the file. */
type Samples = { bytes: Uint8Array[]; offsets: number[] };

function trackBox({
  id,
  handler,
  entry,
  entryTable = 0,
  enabled = true,
  volume = 1,
  samples,
  timescale,
  delta,
  created,
  width = 0,
  height = 0,
  rotation = 0,
  wide,
  extra = [],
}: {
  id: number;
  handler: string;
  entry: Uint8Array;
  /** The version of the box that `entry` is in. */
  entryTable?: number;
  enabled?: boolean;
  /** Of sound. */
  volume?: number;
  samples: Samples;
  timescale: number;
  delta: number;
  created: number;
  width?: number;
  height?: number;
  rotation?: number;
  wide: boolean;
  extra?: Uint8Array[];
}): Uint8Array {
  const count = samples.bytes.length;
  const duration = count * delta;
  const tkhd = fullBox(
    "tkhd",
    0,
    enabled ? 3 : 2,
    be(created, 4),
    be(created, 4),
    be(id, 4),
    be(0, 4),
    be(duration, 4),
    be(0, 8),
    be(0, 2),
    be(0, 2),
    be(handler === "soun" ? volume * 0x0100 : 0, 2),
    be(0, 2),
    matrix(matrixOf(rotation, width, height)),
    be(width * 0x10000, 4),
    be(height * 0x10000, 4),
  );
  const mdhd = fullBox(
    "mdhd",
    0,
    0,
    be(created, 4),
    be(created, 4),
    be(timescale, 4),
    be(duration, 4),
    be(0x55c4, 2),
    be(0, 2),
  );
  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    be(0, 4),
    fourCc(handler),
    be(0, 12),
    utf8("pigy\0"),
  );
  const header =
    handler === "vide"
      ? fullBox("vmhd", 0, 1, be(0, 8))
      : handler === "soun"
        ? fullBox("smhd", 0, 0, be(0, 4))
        : fullBox("nmhd", 0, 0);
  const dinf = box(
    "dinf",
    fullBox("dref", 0, 0, be(1, 4), fullBox("url ", 0, 1)),
  );
  const stbl = box(
    "stbl",
    fullBox("stsd", entryTable, 0, be(1, 4), entry),
    ...(count > 0
      ? [
          fullBox("stts", 0, 0, be(1, 4), be(count, 4), be(delta, 4)),
          fullBox("stsc", 0, 0, be(1, 4), be(1, 4), be(1, 4), be(1, 4)),
        ]
      : [fullBox("stts", 0, 0, be(0, 4)), fullBox("stsc", 0, 0, be(0, 4))]),
    fullBox(
      "stsz",
      0,
      0,
      be(0, 4),
      be(count, 4),
      ...samples.bytes.map((sample) => be(sample.length, 4)),
    ),
    wide
      ? fullBox(
          "co64",
          0,
          0,
          be(count, 4),
          ...samples.offsets.map((offset) => be(offset, 8)),
        )
      : fullBox(
          "stco",
          0,
          0,
          be(count, 4),
          ...samples.offsets.map((offset) => be(offset, 4)),
        ),
  );
  return box(
    "trak",
    tkhd,
    box("mdia", mdhd, hdlr, box("minf", header, dinf, stbl)),
    ...extra,
  );
}

/** A visual sample entry of `format`, with a configuration box. */
export function visualEntry(format: string, width: number, height: number) {
  return box(
    format,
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
    box(format.startsWith("hv") ? "hvcC" : "avcC", be(1, 4)),
  );
}

/**
 * Numbers of so many bits each, one after the other, as an
 * AudioSpecificConfig has them: `[2, 5], [3, 4], [2, 4]` is AAC LC at the
 * rate of index 3, 48 kHz, with two channels.
 */
export function aacConfig(...fields: [value: number, bits: number][]) {
  const bits = fields
    .map(([value, count]) => value.toString(2).padStart(count, "0"))
    .join("");
  return Uint8Array.from(bits.match(/.{1,8}/g) ?? [], (byte) =>
    Number.parseInt(byte.padEnd(8, "0"), 2),
  );
}

/** An audio sample entry of `format`, whose fields say stereo and 48 kHz. */
export function audioEntry(format: string, sound: SoundOptions = {}) {
  const {
    objectType = 0x40,
    lengthBytes = 1,
    optionalFields = false,
    version = 0,
    // MP3 has no configuration.
    config = objectType === 0x40 ? aacConfig([2, 5], [3, 4], [2, 4]) : null,
  } = sound;
  // The length of a descriptor has seven bits in each byte, and the first
  // bit of all but the last says that another follows.
  const descriptor = (tag: number, ...parts: Uint8Array[]) => {
    const body = concat(...parts);
    const length = Array.from({ length: lengthBytes }, (_, index) => {
      const after = lengthBytes - 1 - index;
      return ((body.length >> (7 * after)) & 0x7f) | (after > 0 ? 0x80 : 0);
    });
    return concat(be(tag, 1), Uint8Array.from(length), body);
  };
  const esds = fullBox(
    "esds",
    0,
    0,
    objectType === null
      ? be(0, 4)
      : descriptor(
          3,
          be(2, 2),
          ...(optionalFields
            ? [be(0xe0, 1), be(1, 2), be(3, 1), utf8("a.b"), be(9, 2)]
            : [be(0, 1)]),
          descriptor(
            4,
            be(objectType, 1),
            be(0x15, 1),
            be(0, 3),
            be(128_000, 4),
            be(128_000, 4),
            ...(config ? [descriptor(5, config)] : []),
          ),
          descriptor(6, be(2, 1)),
        ),
  );
  const quickTime = version === 1 || version === 2;
  return box(
    format,
    be(0, 6),
    be(1, 2),
    be(version === "iso" ? 1 : version, 2),
    be(0, 6),
    be(2, 2),
    be(16, 2),
    be(0, 4),
    be(48000 * 0x10000, 4),
    be(0, version === 1 ? 16 : version === 2 ? 36 : 0),
    quickTime
      ? box("wave", box("frma", fourCc(format)), box(format, be(0, 4)), esds)
      : esds,
  );
}

/**
 * A video file. By default an MP4 of 320 by 240 pixels with 30 frames at
 * 30 a second and AAC sound, the movie header after the media data.
 */
export function videoFile(options: VideoFileOptions = {}): Uint8Array {
  const {
    brand = "isom",
    compatible = brand === "qt  " ? ["qt  "] : ["isom", "iso2", "mp41"],
    width = 320,
    height = 240,
    frames = 30,
    frameRate = 30,
    frameBytes = 64,
    videoFormat = "avc1",
    audioFormat = "mp4a",
    sound = {},
    rotation = 0,
    moovFirst = false,
    editList,
    location,
    xmp,
    metadataTrack,
    hidden,
    largeSizes = false,
    created = 3_700_000_000,
    after,
  } = options;

  const frame = (index: number, fill: number, length: number) => {
    const bytes = new Uint8Array(length).fill(fill);
    bytes.set(be(index, 4));
    return bytes;
  };
  const videoSamples = Array.from({ length: frames }, (_, index) =>
    frame(index, frameFill, frameBytes),
  );
  const audioSamples =
    audioFormat === null || sound.empty
      ? []
      : Array.from(
          { length: Math.max(1, Math.round(frames / 2)) },
          (_, index) => frame(index, soundFill, 32),
        );
  const metadataSamples = metadataTrack ? [utf8(metadataTrack)] : [];
  const hiddenBytes = hidden ? utf8(hidden) : new Uint8Array(0);

  const ftyp = box(
    "ftyp",
    fourCc(brand),
    be(0x200, 4),
    ...compatible.map(fourCc),
  );
  const top = concat(ftyp, brand === "qt  " ? box("wide") : new Uint8Array(0));
  const mediaPayload = concat(
    hiddenBytes,
    ...videoSamples,
    ...audioSamples,
    ...metadataSamples,
  );
  const mdatHeader = largeSizes ? 16 : 8;
  const edits = box(
    "edts",
    fullBox(
      "elst",
      0,
      0,
      be(1, 4),
      be(Math.round((frames / frameRate) * 1000), 4),
      be(0, 4),
      be(0x10000, 4),
    ),
  );

  const moovOf = (mediaStart: number) => {
    let at = mediaStart + hiddenBytes.length;
    const place = (samples: Uint8Array[]): Samples => ({
      bytes: samples,
      offsets: samples.map((sample) => {
        const offset = at;
        at += sample.length;
        return offset;
      }),
    });
    const placedVideo = place(videoSamples);
    const placedAudio = place(audioSamples);
    const placedMetadata = place(metadataSamples);
    const udta = location
      ? box(
          "udta",
          box(
            "©xyz",
            be(utf8(location).length, 2),
            be(0x15c7, 2),
            utf8(location),
          ),
        )
      : new Uint8Array(0);
    const tracks = [
      trackBox({
        id: 1,
        handler: "vide",
        entry: visualEntry(videoFormat, width, height),
        samples: placedVideo,
        // Below one frame per second, count ticks per frame instead.
        timescale: frameRate < 1 ? 1000 : frameRate * 1000,
        delta: frameRate < 1 ? Math.round(1000 / frameRate) : 1000,
        created,
        width,
        height,
        rotation,
        wide: largeSizes,
        extra: [
          ...(editList === "video" ? [edits] : []),
          ...(location ? [udta] : []),
        ],
      }),
    ];
    if (audioFormat !== null) {
      tracks.push(
        trackBox({
          id: 2,
          handler: "soun",
          entry: audioEntry(audioFormat, sound),
          entryTable: sound.version === "iso" ? 1 : 0,
          enabled: sound.enabled ?? true,
          volume: sound.volume ?? 1,
          samples: placedAudio,
          timescale: 48000,
          delta: Math.round(
            (48000 * frames) / frameRate / Math.max(1, audioSamples.length),
          ),
          created,
          wide: largeSizes,
          extra: editList === "audio" ? [edits] : [],
        }),
      );
    }
    if (metadataTrack) {
      tracks.push(
        trackBox({
          id: 3,
          handler: "meta",
          entry: box("mebx", be(0, 6), be(1, 2)),
          samples: placedMetadata,
          timescale: 600,
          delta: Math.round((600 * frames) / frameRate),
          created,
          wide: largeSizes,
        }),
      );
    }
    const mvhd = fullBox(
      "mvhd",
      0,
      0,
      be(created, 4),
      be(created, 4),
      be(1000, 4),
      be(Math.round((frames / frameRate) * 1000), 4),
      be(0x00010000, 4),
      be(0x0100, 2),
      be(0, 10),
      matrix(identity),
      be(0, 24),
      be(tracks.length + 1, 4),
    );
    return box(
      "moov",
      mvhd,
      ...tracks,
      udta,
      location
        ? box(
            "meta",
            fullBox(
              "hdlr",
              0,
              0,
              be(0, 4),
              fourCc("mdta"),
              be(0, 12),
              be(0, 1),
            ),
            box("keys", utf8("com.apple.quicktime.location.ISO6709")),
            box("ilst", utf8(location)),
          )
        : new Uint8Array(0),
    );
  };
  const mdat = (payload: Uint8Array) =>
    largeSizes ? largeBox("mdat", payload) : box("mdat", payload);
  const uuid = xmp
    ? box(
        "uuid",
        be(0xbe7acfcb, 4),
        be(0x97a942e8, 4),
        be(0x9c719994, 4),
        be(0x91e3afac, 4),
        utf8(xmp),
      )
    : new Uint8Array(0);

  let file: Uint8Array;
  if (moovFirst) {
    // The length of the header does not depend on where the media is.
    const length = moovOf(0).length;
    const mediaStart = top.length + length + uuid.length + mdatHeader;
    file = concat(top, moovOf(mediaStart), uuid, mdat(mediaPayload));
  } else {
    const mediaStart = top.length + mdatHeader;
    file = concat(top, mdat(mediaPayload), moovOf(mediaStart), uuid);
  }
  return after ? concat(file, after) : file;
}

/** Whether `needle` is somewhere in `haystack`. */
export function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let index = 0; index < needle.length; index++) {
      if (haystack[at + index] !== needle[index]) continue outer;
    }
    return true;
  }
  return false;
}
