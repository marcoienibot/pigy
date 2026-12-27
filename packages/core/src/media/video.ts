/**
 * What pigy takes for a video, found out by reading the bytes, as
 * image.ts does for an image: the container by its `ftyp` box, the
 * length, the picture's size, the frames a second and the codecs of its
 * tracks by the boxes of its movie header, never by a name or by what a
 * client says. Nothing is decoded and nothing is encoded again: pigy
 * cannot transcode in a Worker, so a video goes out as it came, and what
 * a network would refuse of it is said before it is published, by
 * `validateContent`.
 *
 * Two containers, which are one format: MP4 and QuickTime, the boxes of
 * ISO/IEC 14496-12, which is what phones write. Not WebM, which is
 * another format and another parser: PLAN.md section 10 has why.
 *
 * A phone writes the movie header, `moov`, after the media data, `mdat`,
 * once it knows where every frame is. So a scan cannot be one walk
 * forward through the first bytes of a file: it reads the headers of the
 * boxes at the top of the file, jumps over the media data, and reads the
 * movie header whole, wherever it is. It reads through `VideoBytes`,
 * which the device makes of `Blob.slice` and the server of ranged reads
 * of the bucket: neither holds the file, only the movie header, which is
 * `maxMovieBytes` at most.
 *
 * The same scan plans the copy that pigy keeps and publishes, which is
 * the file with what a camera wrote next to the picture made blank,
 * `cleanVideo`. Without transcoding the boxes cannot be taken out: the
 * movie header says where every frame is by its offset in the file. So
 * the copy has the length of the file, every box where it was, and what
 * is not kept is overwritten in place:
 *
 * - A box that is not kept becomes a `free` box of the same length, with
 *   nothing in it but zeros: at the top of the file everything but the
 *   file type, the movie header and the media data, and in the movie
 *   header and its tracks everything that a player does not play from.
 *   That takes `udta`, where a phone writes the place, `©xyz`, and
 *   `meta`, where it writes the place and the device again, and `uuid`,
 *   where XMP is.
 * - The movie keeps its first track of pictures and its first track of
 *   sound, of those that are not off, `isOff`, if there are any. Sound
 *   that is off stays, because some files have that wrong: the scan says
 *   so, `soundOff`, and the person decides. A track of sound without a
 *   sample is none, `isEmptySound`. Any other track, as the timed
 *   metadata in which a phone can write where it was frame by frame, is
 *   left out the same way.
 * - Of the media data, the bytes that the two tracks refer to are kept,
 *   and every other byte is zero: the samples of a track that is left
 *   out, and whatever no track refers to, where anything can hide.
 * - The times at which the movie and its tracks were made and changed
 *   are zero. They say when the video was taken. The free text in a
 *   handler name or a data reference is blank too.
 *
 * What is kept as it is: the description of how the samples are coded,
 * which a decoder needs, and whatever an encoder wrote into it, and the
 * samples themselves. What a camera writes into a frame is not looked
 * at.
 *
 * A file whose boxes do not end where the file ends is refused: a file
 * that is a video and something else behind it, or before it, is not
 * taken. So is a file in fragments, which phones do not write.
 *
 * Every length that a file declares is checked against the file before
 * anything is read or made room for, and against what pigy reads: a box
 * that is longer than what it is in, a movie header of more than
 * `maxMovieBytes`, more than `maxTopLevelBoxes` boxes at the top or
 * `maxMovieBoxes` in the movie header, more than `maxChunks` chunks
 * across all tracks. Boxes are looked into only where their type says
 * what is in them, so nesting has the depth of the format and no more.
 */

import { imageTypes } from "./image.ts";

/** The types of video that pigy takes, as media types. */
export const videoTypes = ["video/mp4", "video/quicktime"] as const;

export type VideoType = (typeof videoTypes)[number];

/** The types of every file that pigy takes: images and videos. */
export const mediaTypes = [...imageTypes, ...videoTypes] as const;

export type MediaType = (typeof mediaTypes)[number];

/** Whether `type` is one of `videoTypes`. */
export const isVideoType = (type: string): type is VideoType =>
  (videoTypes as readonly string[]).includes(type);

/** The most bytes of a video that pigy takes: 512 MiB. */
export const maxVideoBytes = 512 * 1024 * 1024;

/**
 * The most bytes of the movie header that pigy reads, which is in memory
 * while it is read: 16 MiB. An hour of a phone's video has a header of a
 * few megabytes.
 */
export const maxMovieBytes = 16 * 1024 * 1024;

/** The most boxes at the top of a file. A phone writes four or five. */
export const maxTopLevelBoxes = 100;

/** The most boxes in the movie header that are looked at. */
export const maxMovieBoxes = 10_000;

/**
 * Across all tracks, including those left out. A half hour with a chunk
 * each of picture and sound 30 times a second fits. A run describes at
 * least one chunk, so the same limit applies to runs. Both tables stay
 * in the header. Only kept chunks become ranges, at most one range per
 * chunk and one blank per gap, plus one final blank per media box.
 */
export const maxChunks = 120_000;

/** The most pixels of a video's picture, as of an image's: 64 million. */
export const maxVideoPixels = 64_000_000;

/** The codecs of a picture that pigy knows, by what their boxes say. */
export const videoCodecs = ["h264", "hevc", "av1", "vp9"] as const;

export type VideoCodec = (typeof videoCodecs)[number];

/** The codecs of sound that pigy knows, by what their boxes say. */
export const audioCodecs = [
  "aac",
  "mp3",
  "opus",
  "ac3",
  "eac3",
  "alac",
  "flac",
  "pcm",
] as const;

export type AudioCodec = (typeof audioCodecs)[number];

/** The names that codecs are said with to people. */
export const codecNames: Record<VideoCodec | AudioCodec, string> = {
  h264: "H.264",
  hevc: "HEVC",
  av1: "AV1",
  vp9: "VP9",
  aac: "AAC",
  mp3: "MP3",
  opus: "Opus",
  ac3: "AC-3",
  eac3: "E-AC-3",
  alac: "ALAC",
  flac: "FLAC",
  pcm: "PCM",
};

// The formats of a sample description, as ISO/IEC 14496-15 and the
// registrations of the MP4 registration authority name them.
const videoFormats: Record<string, VideoCodec> = {
  avc1: "h264",
  avc3: "h264",
  hvc1: "hevc",
  hev1: "hevc",
  av01: "av1",
  vp09: "vp9",
};

// `mp4a` is a family. Its `esds` box has the object type, which is said
// here as the codecs parameter of RFC 6381 says it: AAC, of MPEG-4 and
// the three profiles of MPEG-2, MP3, of MPEG-2 and of MPEG-1, or AC-3 and
// E-AC-3, which mostly have entries of their own, as Opus has. By itself,
// for an entry whose `esds` cannot be read, it is AAC, as in nearly every
// file, and so it is where the type is 0, which is forbidden, or 0xff,
// which stands for none: FFmpeg reads both as AAC.
const audioFormats: Record<string, AudioCodec> = {
  mp4a: "aac",
  "mp4a.00": "aac",
  "mp4a.ff": "aac",
  "mp4a.40": "aac",
  "mp4a.66": "aac",
  "mp4a.67": "aac",
  "mp4a.68": "aac",
  "mp4a.69": "mp3",
  "mp4a.6b": "mp3",
  "mp4a.a5": "ac3",
  "mp4a.a6": "eac3",
  "mp4a.ad": "opus",
  ".mp3": "mp3",
  Opus: "opus",
  "ac-3": "ac3",
  "ec-3": "eac3",
  alac: "alac",
  fLaC: "flac",
  lpcm: "pcm",
  sowt: "pcm",
  twos: "pcm",
  in24: "pcm",
  in32: "pcm",
  fl32: "pcm",
  fl64: "pcm",
  ipcm: "pcm",
  fpcm: "pcm",
};

// The brands of a file type box that say MP4, and the one of QuickTime.
// What else begins with a file type box, as HEIF, AVIF, 3GPP or the raw
// files of a camera, is not taken.
const mp4Brands = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "iso7",
  "iso8",
  "iso9",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "M4V ",
  "M4VH",
  "M4VP",
  "MSNV",
]);
const quickTimeBrand = "qt  ";

/** What reading a video found. */
export type VideoFacts = {
  type: VideoType;
  /** In pixels, as the picture is shown: a video that a phone turned is turned. */
  width: number;
  height: number;
  /** How long it plays, in milliseconds. */
  duration: number;
  /**
   * Frames a second, on average over the track. Rounded to a thousandth
   * unless that would give zero. Null when the track gives no duration.
   */
  frameRate: number | null;
  videoCodec: VideoCodec;
  /** Null for a video without sound. */
  audioCodec: AudioCodec | null;
  /** How many bytes the copy has that pigy keeps: as many as the file. */
  size: number;
};

/** Why a file is not taken as a video. */
export type VideoRefusal =
  /** It does not begin as an MP4 or a QuickTime file does. */
  | "not_a_video"
  /** It begins as one and is not laid out as one. */
  | "damaged"
  | "too_large"
  | "header_too_large"
  /** It is laid out as a video, in a way or with codecs that pigy does not take. */
  | "unsupported";

/** Thrown for a file that pigy does not take as a video. */
export class VideoRefused extends Error {
  constructor(
    readonly code: VideoRefusal,
    /** For people. */
    message: string,
  ) {
    super(message);
  }
}

const damaged = (what: string) =>
  new VideoRefused("damaged", `The file is not a complete video: ${what}.`);

const unsupported = (what: string) =>
  new VideoRefused("unsupported", `pigy does not take this video: ${what}.`);

const notAVideo = () =>
  new VideoRefused(
    "not_a_video",
    "The file is not a video that pigy takes: MP4 or QuickTime.",
  );

/**
 * A file that can be read anywhere in it: on a device a `Blob`, with
 * `slice`, and on the server an object of the bucket, with ranged reads.
 */
export type VideoBytes = {
  /** How many bytes the file has. */
  size: number;
  /**
   * The bytes from `offset` on, `length` of them, or fewer where the file
   * ends first. What it hands out is the caller's.
   */
  read(offset: number, length: number): Promise<Uint8Array>;
};

/**
 * What the copy changes of the file: the bytes at `at` become `bytes`,
 * and the bytes from `from` up to `to` become zero. Sorted, and none
 * overlaps another.
 */
type Edit = { at: number; bytes: Uint8Array };
type Blank = { from: number; to: number };

/**
 * How the sound of a video is coded, as far as its AAC says: samples a
 * second, and channels. Null where it does not say.
 */
export type VideoSound = {
  sampleRate: number | null;
  channels: number | null;
};

const unsaid: VideoSound = { sampleRate: null, channels: null };

/** What `scanVideo` found, with what `cleanVideo` changes of the file. */
export type VideoScan = {
  facts: VideoFacts;
  /**
   * Of the track that the copy keeps. Checked at publication and never
   * saved in a media row.
   */
  sound: VideoSound;
  /**
   * Whether that sound is off, `isOff`. The copy keeps it all the same: a
   * player leaves it out, and whoever encodes the video again need not.
   * For the person who attaches the file, and in no media row either.
   */
  soundOff: boolean;
  /** Layout of the copy, checked at publication and never saved in a media row. */
  moovFirst: boolean;
  hasEditList: boolean;
  /** @internal The changes of the copy, in the order of the file. */
  readonly plan: { edits: readonly Edit[]; blanks: readonly Blank[] };
};

const free = Uint8Array.of(0x66, 0x72, 0x65, 0x65);

/** How much more than it is asked for a read of a file takes. */
const readAhead = 64 * 1024;

/** The most reads that a scan makes of a file. */
const maxReads = maxTopLevelBoxes * 2 + 8;

/** Reads a file in windows, so that boxes that are close take one read. */
class Reader {
  private window: Uint8Array = new Uint8Array(0);
  private windowAt = 0;
  private reads = 0;

  constructor(private readonly file: VideoBytes) {}

  /** `length` bytes from `offset`, which have to be in the file. */
  async bytes(offset: number, length: number): Promise<Uint8Array> {
    if (offset < 0 || length < 0 || offset + length > this.file.size) {
      throw damaged("it ends in the middle of a box");
    }
    if (
      offset >= this.windowAt &&
      offset + length <= this.windowAt + this.window.length
    ) {
      return this.window.subarray(
        offset - this.windowAt,
        offset - this.windowAt + length,
      );
    }
    this.reads += 1;
    if (this.reads > maxReads) {
      throw damaged("it has more boxes than a video has");
    }
    const want = Math.min(Math.max(length, readAhead), this.file.size - offset);
    const got = await this.file.read(offset, want);
    if (got.length < length) throw damaged("it ends early");
    this.window = got.subarray(0, want);
    this.windowAt = offset;
    return got.subarray(0, length);
  }
}

const ascii = (bytes: Uint8Array, at: number, length: number) =>
  String.fromCharCode(...bytes.subarray(at, at + length));

const u16 = (bytes: Uint8Array, at: number) =>
  ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

const u32 = (bytes: Uint8Array, at: number) =>
  (((bytes[at] ?? 0) << 24) |
    ((bytes[at + 1] ?? 0) << 16) |
    ((bytes[at + 2] ?? 0) << 8) |
    (bytes[at + 3] ?? 0)) >>>
  0;

const i32 = (bytes: Uint8Array, at: number) => u32(bytes, at) | 0;

/**
 * A 64-bit number, or Infinity where it is more than a file that pigy
 * takes can hold: it is a length or an offset, and is compared with one.
 */
function u64(bytes: Uint8Array, at: number): number {
  const high = u32(bytes, at);
  if (high >= 1 << 21) return Number.POSITIVE_INFINITY;
  return high * 2 ** 32 + u32(bytes, at + 4);
}

/** A box: where it is in the file, and where its contents are. */
type Box = {
  type: string;
  /** Where the box begins, in the file. */
  start: number;
  /** Where its contents begin, after its header. */
  body: number;
  /** Where it ends. */
  end: number;
};

/**
 * The header of the box that begins at `head[at]`, which is `offset` in
 * the file, and is within what ends at `limit`. `head` has the header,
 * eight bytes or sixteen. A length of 0 says that the box goes on to the
 * end of the file, which only a box at the top of the file may.
 */
function boxAt(
  head: Uint8Array,
  at: number,
  offset: number,
  limit: number,
  topLevel: boolean,
): Box {
  const declared = u32(head, at);
  const type = ascii(head, at + 4, 4);
  let length: number;
  let headerLength = 8;
  if (declared === 1) {
    headerLength = 16;
    if (offset + 16 > limit) throw damaged("it ends in the middle of a box");
    length = u64(head, at + 8);
  } else if (declared === 0) {
    if (!topLevel) throw damaged("a box in the movie header has no length");
    length = limit - offset;
  } else {
    length = declared;
  }
  if (length < headerLength) throw damaged("a box is shorter than its header");
  if (offset + length > limit) {
    throw damaged("a box is longer than what it is in");
  }
  return {
    type,
    start: offset,
    body: offset + headerLength,
    end: offset + length,
  };
}

/** The boxes of `bytes` from `from` up to `to`: those in a box of the movie header. */
function* childrenOf(
  bytes: Uint8Array,
  base: number,
  from: number,
  to: number,
  counter: { boxes: number },
): Generator<Box> {
  let at = from;
  while (at < to) {
    counter.boxes += 1;
    if (counter.boxes > maxMovieBoxes) {
      throw damaged("its movie header has more boxes than a video has");
    }
    if (at + 8 > to) throw damaged("it ends in the middle of a box");
    const box = boxAt(bytes, at - base, at, to, false);
    yield box;
    at = box.end;
  }
}

/** What the copy does with a box, as the scan finds it. */
type Plan = { edits: Edit[]; blanks: Blank[] };

type MovieCounts = { boxes: number; chunks: number; runs: number };

/** Makes `box` a `free` box of the same length, with nothing in it. */
function leaveOut(plan: Plan, box: Box): void {
  plan.edits.push({ at: box.start + 4, bytes: free });
  if (box.end > box.body) plan.blanks.push({ from: box.body, to: box.end });
}

/** What the scan reads of a track. */
type Track = {
  box: Box;
  /** What its own boxes change in the copy, if it is kept. */
  plan: Plan;
  handler: string;
  hasEditList: boolean;
  enabled: boolean;
  /** Of its sound: 0x100 is the full volume. */
  volume: number;
  /** As the track header says, in pixels, before it is turned. */
  width: number;
  height: number;
  /** Whether the picture is turned a quarter, which swaps its sides. */
  quarterTurned: boolean;
  timescale: number;
  duration: number;
  /** The format of the first sample description, and how many there are. */
  format: string;
  descriptions?: number;
  /** The version of the box that the sample descriptions are in. */
  descriptionVersion: number;
  entry?: Box;
  /** The size of the picture as the sample description says it. */
  codedWidth: number;
  codedHeight: number;
  sampleCount: number;
  /** One size for all samples, or a view of their sizes, four bytes each. */
  sizes?: number | Uint8Array;
  /** Views of the tables in the header. No arrays of rows are made. */
  times?: Uint8Array;
  runs?: Uint8Array;
  offsets?: { rows: Uint8Array; width: number };
};

/**
 * Whether a player leaves a track out: its header says that it is switched
 * off, or it is sound with the volume 0. Decides which track is kept.
 */
const isOff = ({ enabled, handler, volume }: Track) =>
  !enabled || (handler === "soun" && volume === 0);

/**
 * Whether a track is sound without a sample, by all the tables that it
 * has: a video without sound has one where a recorder made the track and
 * got nothing for it.
 */
const isEmptySound = (track: Track) =>
  track.handler === "soun" &&
  track.sampleCount === 0 &&
  !track.times?.length &&
  !track.runs?.length &&
  !track.offsets?.rows.length;

/**
 * Notes the version of a box with times, and the edit that makes its two
 * times zero: when it was made, and when it was changed.
 */
function zeroTimes(plan: Plan, bytes: Uint8Array, base: number, box: Box) {
  const version = bytes[box.body - base];
  const length = version === 1 ? 16 : 8;
  if (box.body + 4 + length > box.end) throw damaged("a header is too short");
  plan.blanks.push({ from: box.body + 4, to: box.body + 4 + length });
  return version;
}

function readTrack(
  bytes: Uint8Array,
  base: number,
  trak: Box,
  counter: MovieCounts,
): Track {
  const plan: Plan = { edits: [], blanks: [] };
  const track: Track = {
    box: trak,
    plan,
    handler: "",
    hasEditList: false,
    enabled: false,
    volume: 0,
    width: 0,
    height: 0,
    quarterTurned: false,
    timescale: 0,
    duration: 0,
    format: "",
    descriptionVersion: 0,
    codedWidth: 0,
    codedHeight: 0,
    sampleCount: 0,
  };
  let header = false;
  let media = false;
  let info = false;
  let table = false;
  const at = (box: Box, offset: number) => box.body - base + offset;
  for (const box of childrenOf(bytes, base, trak.body, trak.end, counter)) {
    switch (box.type) {
      case "tkhd": {
        if (header) throw damaged("a track has two headers");
        header = true;
        const version = zeroTimes(plan, bytes, base, box);
        const fields = version === 1 ? 92 : 80;
        if (box.end - box.body < fields + 4) {
          throw damaged("a track header is too short");
        }
        track.enabled = ((bytes[at(box, 3)] ?? 0) & 1) === 1;
        const matrix = at(box, version === 1 ? 52 : 40);
        track.volume = u16(bytes, matrix - 4);
        const [a, b, c, d] = [0, 4, 12, 16].map((offset) =>
          i32(bytes, matrix + offset),
        );
        track.quarterTurned = a === 0 && d === 0 && b !== 0 && c !== 0;
        track.width = u32(bytes, at(box, fields - 4)) >>> 16;
        track.height = u32(bytes, at(box, fields)) >>> 16;
        break;
      }
      case "mdia":
        if (media) throw damaged("a track has two kinds of media");
        media = true;
        for (const inner of childrenOf(
          bytes,
          base,
          box.body,
          box.end,
          counter,
        )) {
          switch (inner.type) {
            case "mdhd": {
              const version = zeroTimes(plan, bytes, base, inner);
              const need = version === 1 ? 32 : 20;
              if (inner.end - inner.body < need) {
                throw damaged("a media header is too short");
              }
              track.timescale = u32(bytes, at(inner, version === 1 ? 20 : 12));
              track.duration =
                version === 1
                  ? u64(bytes, at(inner, 24))
                  : u32(bytes, at(inner, 16));
              break;
            }
            case "hdlr":
              if (track.handler) throw damaged("a track has two handlers");
              clearHandlerName(plan, inner);
              track.handler = ascii(bytes, at(inner, 8), 4);
              break;
            case "minf":
              if (info)
                throw damaged("a track has two media information boxes");
              info = true;
              for (const part of childrenOf(
                bytes,
                base,
                inner.body,
                inner.end,
                counter,
              )) {
                switch (part.type) {
                  case "stbl":
                    if (table) throw duplicateTable();
                    table = true;
                    readTable(bytes, base, part, track, counter);
                    break;
                  case "dinf":
                    checkReferences(bytes, base, part, counter, plan);
                    break;
                  case "vmhd":
                  case "smhd":
                  case "nmhd":
                    break;
                  case "hdlr":
                    clearHandlerName(plan, part);
                    break;
                  default:
                    leaveOut(plan, part);
                }
              }
              break;
            default:
              leaveOut(plan, inner);
          }
        }
        break;
      case "edts":
      case "tapt": {
        const keep = box.type === "edts" ? ["elst"] : ["clef", "prof", "enof"];
        for (const child of childrenOf(
          bytes,
          base,
          box.body,
          box.end,
          counter,
        )) {
          if (box.type === "edts" && child.type === "elst")
            track.hasEditList = true;
          if (!keep.includes(child.type)) leaveOut(plan, child);
        }
        break;
      }
      default:
        leaveOut(plan, box);
    }
  }
  if (!header || !media || !table) {
    throw damaged("a track lacks what a track has");
  }
  return track;
}

// Both the media handler and QuickTime's data handler can have a name
// after their fixed fields, terminated by zero or prefixed by its length.
function clearHandlerName(plan: Plan, box: Box) {
  const from = box.body + 24;
  if (from > box.end) throw damaged("a handler is too short");
  if (from < box.end) plan.blanks.push({ from, to: box.end });
}

/**
 * Refuses a track whose media is in another file: a data reference that
 * does not say that the media is in this one. Such a reference names the
 * other file, by a path or an address.
 */
function checkReferences(
  bytes: Uint8Array,
  base: number,
  dinf: Box,
  counter: { boxes: number },
  plan: Plan,
): void {
  for (const dref of childrenOf(bytes, base, dinf.body, dinf.end, counter)) {
    if (dref.type !== "dref") {
      leaveOut(plan, dref);
      continue;
    }
    if (dref.end - dref.body < 8)
      throw damaged("a data reference is too short");
    let count = 0;
    for (const entry of childrenOf(
      bytes,
      base,
      dref.body + 8,
      dref.end,
      counter,
    )) {
      count++;
      // A full box whose flag 1 says that the media is in this file.
      if (
        entry.end - entry.body < 4 ||
        ((bytes[entry.body - base + 3] ?? 0) & 1) !== 1
      ) {
        throw unsupported("its media is in another file");
      }
      if (entry.type !== "url " && entry.type !== "alis") {
        throw unsupported("it has a data reference that pigy does not know");
      }
      // A reference to this file needs no path.
      if (entry.body + 4 < entry.end) {
        plan.blanks.push({ from: entry.body + 4, to: entry.end });
      }
    }
    if (count !== u32(bytes, dref.body - base + 4)) {
      throw damaged("a table of data references has the wrong length");
    }
  }
}

const duplicateTable = () =>
  damaged("a track has two tables for the same samples");

/** A full box with a count and that many rows of a fixed width. */
function rowsOf(bytes: Uint8Array, base: number, box: Box, width: number) {
  if (box.end - box.body < 8) throw damaged("a sample table is too short");
  const count = u32(bytes, box.body - base + 4);
  if (box.end - box.body !== 8 + count * width) {
    throw damaged("a sample table has the wrong length");
  }
  return bytes.subarray(box.body - base + 8, box.end - base);
}

/** Reads what the sample table says: the codec, and where the samples are. */
function readTable(
  bytes: Uint8Array,
  base: number,
  stbl: Box,
  track: Track,
  counter: MovieCounts,
): void {
  for (const box of childrenOf(bytes, base, stbl.body, stbl.end, counter)) {
    const length = box.end - box.body;
    const at = box.body - base;
    switch (box.type) {
      case "stsd": {
        if (track.descriptions !== undefined) throw duplicateTable();
        if (length < 8) throw damaged("a sample description is too short");
        track.descriptionVersion = bytes[at] ?? 0;
        track.descriptions = u32(bytes, at + 4);
        // An empty track can have none. A track that is kept has one.
        if (!track.descriptions) break;
        const entry = boxAt(bytes, at + 8, box.body + 8, box.end, false);
        if (track.descriptions === 1 && entry.end !== box.end) {
          throw damaged("a sample description has the wrong length");
        }
        track.entry = entry;
        track.format = entry.type;
        // A visual sample entry has its width and height 24 bytes in.
        if (entry.end - entry.body >= 28) {
          track.codedWidth = u16(bytes, entry.body - base + 24);
          track.codedHeight = u16(bytes, entry.body - base + 26);
        }
        break;
      }
      case "stsz": {
        if (track.sizes !== undefined) throw duplicateTable();
        if (length < 12) throw damaged("a table of sample sizes is too short");
        const size = u32(bytes, at + 4);
        const count = u32(bytes, at + 8);
        // Only a variable table costs work per sample. Its count must
        // fit in this very box, before any sample is looked at.
        if (length !== 12 + (size === 0 ? count * 4 : 0)) {
          throw damaged("a table of sample sizes has the wrong length");
        }
        track.sampleCount = count;
        track.sizes = size || bytes.subarray(at + 12, box.end - base);
        break;
      }
      case "stz2":
        throw unsupported("its sample sizes are written in a way that is rare");
      case "stts":
        if (track.times) throw duplicateTable();
        track.times = rowsOf(bytes, base, box, 8);
        break;
      case "stsc":
        if (track.runs) throw duplicateTable();
        track.runs = rowsOf(bytes, base, box, 12);
        counter.runs += track.runs.length / 12;
        break;
      case "stco":
      case "co64": {
        if (track.offsets) throw duplicateTable();
        const width = box.type === "co64" ? 8 : 4;
        const rows = rowsOf(bytes, base, box, width);
        track.offsets = { rows, width };
        counter.chunks += rows.length / width;
        break;
      }
      // Timing, sync points, dependencies, padding and sample groups.
      // In particular AAC can need its roll distance for seeking.
      case "ctts":
      case "cslg":
      case "stss":
      case "stps":
      case "stsh":
      case "sdtp":
      case "stdp":
      case "padb":
      case "sgpd":
      case "sbgp":
      case "subs":
        break;
      default:
        leaveOut(track.plan, box);
    }
    if (counter.chunks > maxChunks || counter.runs > maxChunks) {
      throw unsupported("it has more chunks than pigy reads");
    }
  }
}

/**
 * What is in the descriptor that `bytes` begins with, if that is one of
 * `tag` and ends within them. ISO/IEC 14496-1 writes its length in one to
 * four bytes, seven bits in each: the first bit says that another follows.
 */
function descriptor(bytes: Uint8Array, tag: number): Uint8Array | null {
  if (bytes[0] !== tag) return null;
  let length = 0;
  for (let at = 1; at <= 4; at++) {
    const byte = bytes[at];
    if (byte === undefined) return null;
    length = length * 128 + (byte & 0x7f);
    if (byte < 0x80) {
      const end = at + 1 + length;
      return end <= bytes.length ? bytes.subarray(at + 1, end) : null;
    }
  }
  return null;
}

/**
 * What an `esds` box says of its sound, or null if it cannot be read: the
 * object type, and the configuration of the decoder, which AAC has.
 * `bytes` are the contents of the box: a version and flags, and a
 * descriptor of the stream with one of its decoder in it, which has 13
 * bytes of fields before the configuration.
 */
function decoderOf(
  bytes: Uint8Array,
): { objectType: number; config: Uint8Array | null } | null {
  const stream = descriptor(bytes.subarray(4), 3);
  if (!stream) return null;
  // Two bytes of an ID and one of flags, for fields that can follow: the
  // stream that this one depends on, an address, and a clock.
  const flags = stream[2] ?? 0;
  let at = 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + (stream[at] ?? 0);
  if (flags & 0x20) at += 2;
  const decoder = descriptor(stream.subarray(at), 4);
  const objectType = decoder?.[0];
  if (!decoder || objectType === undefined) return null;
  return { objectType, config: descriptor(decoder.subarray(13), 5) };
}

// By their index in an AudioSpecificConfig, ISO/IEC 14496-3. The rates
// end before the index 15, which says that the rate itself follows.
const aacRates = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];
const aacChannels: Record<number, number> = {
  1: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  6: 6,
  7: 8,
  11: 7,
  12: 8,
  13: 24,
  14: 8,
};

/**
 * The rate and the channels of AAC, by its AudioSpecificConfig. Left out
 * is what HE-AAC, the types 5 and 29 or an extension at the end, makes of
 * them: it can play at twice the rate, above 48 kHz where it is coded
 * above 24, and one channel as two.
 */
function aacSound(config: Uint8Array): VideoSound {
  let at = 0;
  // NaN beyond the end, which is no index and equals nothing.
  const bits = (count: number) => {
    let value = 0;
    for (; count > 0; count--, at++) {
      const byte = config[at >> 3] ?? Number.NaN;
      value = value * 2 + (Math.floor(byte / 2 ** (7 - (at % 8))) % 2);
    }
    return value;
  };
  let type = bits(5);
  if (type === 31) bits(6);
  const index = bits(4);
  const sampleRate = (index === 15 ? bits(24) : aacRates[index]) || null;
  const layout = bits(4);
  if (layout !== 0) {
    return { sampleRate, channels: aacChannels[layout] ?? null };
  }
  // HE-AAC goes on with the rate that it plays at, and with the type of
  // what is coded.
  if (type === 5 || type === 29) {
    if (bits(4) === 15) bits(24);
    type = bits(5);
  }
  // The layout 0 of AAC Main, LC and LTP says that the elements of the
  // sound are listed in a program config element. FFmpeg writes one for
  // 2.1 and for 5.1 with side speakers, among others.
  if (![1, 2, 4].includes(type)) return { sampleRate, channels: null };
  // The length of a frame, a delay if there is one, and whether there is
  // more. Then the list: a number, the profile and the rate.
  bits(1);
  if (bits(1) === 1) bits(14);
  bits(1 + 10);
  const elements = bits(4) + bits(4) + bits(4); // front, side, back
  const lowFrequency = bits(2);
  // The counts of what is no channel, and how to mix it all down.
  bits(7);
  for (const length of [4, 4, 3]) if (bits(1) === 1) bits(length);
  let channels = lowFrequency;
  for (let n = elements; n > 0; n--) {
    channels += 1 + bits(1); // whether it is a pair
    bits(4);
  }
  bits(4 * lowFrequency);
  const whole = at <= config.length * 8 && channels > 0;
  return { sampleRate, channels: whole ? channels : null };
}

/**
 * The `esds` box among the boxes from `from` up to `to`, which follow the
 * fields of an `mp4a` entry, or in a `wave` box there. A box that does not
 * fit ends the search and refuses nothing: QuickTime can close the list
 * with four zeros, and a player needs none of it to find the samples. Too
 * many boxes refuse the file here as anywhere.
 */
function findSoundBox(
  bytes: Uint8Array,
  base: number,
  from: number,
  to: number,
  counter: MovieCounts,
): Box | undefined {
  try {
    for (const box of childrenOf(bytes, base, from, to, counter)) {
      if (box.type === "esds") return box;
      if (box.type !== "wave") continue;
      for (const inner of childrenOf(bytes, base, box.body, box.end, counter)) {
        if (inner.type === "esds") return inner;
      }
    }
  } catch (error) {
    if (!(error instanceof VideoRefused) || counter.boxes > maxMovieBoxes) {
      throw error;
    }
  }
  return undefined;
}

/**
 * How the sound of `track` is coded: its format, as a key of
 * `audioFormats`, its rate and its channels. The `esds` of an `mp4a` entry
 * is one of the boxes after the fields of the entry, or in the `wave` box
 * there, where QuickTime puts it. Those fields have a rate and channels
 * too, and are not asked for them: they cannot hold every rate, and
 * encoders do not agree on what to write into them.
 */
function readSound(
  bytes: Uint8Array,
  base: number,
  track: Track,
  type: VideoType,
  counter: MovieCounts,
): VideoSound & { format: string } {
  const { entry, format } = track;
  if (!entry || format !== "mp4a") return { format, ...unsaid };
  // Versions 1 and 2 of QuickTime's entry have more fields. ISO/IEC
  // 14496-12 has a version 1 of its own, without more, which only a table
  // of descriptions of version 1 can hold.
  const version = u16(bytes, entry.body - base + 8);
  const iso = track.descriptionVersion === 1 && type === "video/mp4";
  const fields = iso || version === 0 ? 28 : version === 1 ? 44 : 64;
  const esds = findSoundBox(
    bytes,
    base,
    entry.body + fields,
    entry.end,
    counter,
  );
  const decoder =
    esds && decoderOf(bytes.subarray(esds.body - base, esds.end - base));
  if (!decoder) return { format, ...unsaid };
  const { objectType, config } = decoder;
  return {
    format: `${format}.${objectType.toString(16).padStart(2, "0")}`,
    // MPEG-2 AAC, the other object types of AAC, can have the header of an
    // ADIF file in the place of the configuration.
    ...(objectType === 0x40 && config ? aacSound(config) : unsaid),
  };
}

/** The bits per channel where the name of the format itself says. */
const pcmBits: Record<string, number> = {
  sowt: 16,
  twos: 16,
  in24: 24,
  in32: 32,
  fl32: 32,
  fl64: 64,
};

/**
 * QuickTime can write 1 in stsz for a frame of uncompressed sound.
 * The player gets the byte count from the sound description instead.
 * Read only layouts with one interleaved frame per sample, and require
 * the fields that give its size to agree. Guessing from the distance to
 * the next chunk would keep whatever a camera put between the two.
 */
function pcmSize(
  bytes: Uint8Array,
  base: number,
  track: Track,
  type: VideoType,
) {
  const { entry, format, sizes } = track;
  const unknown = () =>
    unsupported("pigy cannot tell how many bytes each frame of PCM sound uses");
  if (!entry || entry.end - entry.body < 28 || typeof sizes !== "number") {
    throw unknown();
  }
  const at = entry.body - base;
  const version = u16(bytes, at + 8);
  let channels = u16(bytes, at + 16);
  let bits = u16(bytes, at + 18);
  if (format === "lpcm") {
    // The old channel count and bit depth are placeholders in version 2.
    if (
      version !== 2 ||
      entry.end - entry.body < 64 ||
      u32(bytes, at + 28) !== 72
    ) {
      throw unknown();
    }
    channels = u32(bytes, at + 40);
    bits = u32(bytes, at + 48);
    const flags = u32(bytes, at + 52);
    if (
      (flags & 32) !== 0 || // separate channels
      u32(bytes, at + 60) !== 1 ||
      u32(bytes, at + 56) !== (channels * bits) / 8
    ) {
      throw unknown();
    }
  } else if (version === 1) {
    // in24 and in32 still write 16 in the old field. The version 1
    // extension says how many bytes per channel and per frame.
    if (entry.end - entry.body < 44 || u32(bytes, at + 28) !== 1) {
      throw unknown();
    }
    bits = u32(bytes, at + 32) * 8;
    if (u32(bytes, at + 36) !== (channels * bits) / 8) throw unknown();
  } else if (version !== 0) {
    throw unknown();
  }
  if (
    !channels ||
    ![8, 16, 24, 32, 64].includes(bits) ||
    (pcmBits[format] !== undefined && bits !== pcmBits[format])
  ) {
    throw unknown();
  }
  const frame = (channels * bits) / 8;
  if (sizes === frame || (sizes === 1 && type === "video/quicktime"))
    return frame;
  throw unknown();
}

/**
 * The bytes that a kept track refers to. Each run of the chunk table
 * names the first chunk it describes and the number of samples in each.
 * The sample count, the times and the runs must all agree. A fixed-size
 * run, even of millions of sound frames, costs one operation per chunk.
 */
function rangesOf(track: Track, into: Blank[]) {
  const { offsets, runs, times, sizes, sampleCount } = track;
  if (!offsets || !runs || !times || sizes === undefined) {
    throw damaged("a track lacks a sample table");
  }
  const { rows, width } = offsets;
  const chunks = rows.length / width;
  if (!sampleCount || !chunks || !runs.length) {
    throw damaged("a track has no samples");
  }
  let timed = 0;
  for (let at = 0; at < times.length; at += 8) {
    timed += u32(times, at);
  }
  if (timed !== sampleCount) {
    throw damaged("a track lists times for a different number of samples");
  }
  if (u32(runs, 0) !== 1) {
    throw damaged("a table of chunks does not begin with the first");
  }
  let sample = 0;
  for (let at = 0; at < runs.length; at += 12) {
    const first = u32(runs, at);
    const next = at + 12 < runs.length ? u32(runs, at + 12) : chunks + 1;
    const samples = u32(runs, at + 4);
    if (next <= first || next > chunks + 1 || !samples) {
      throw damaged("a table of chunks has an invalid run");
    }
    if (u32(runs, at + 8) !== 1) {
      throw damaged("a chunk names a missing sample description");
    }
    for (let chunk = first; chunk < next; chunk++) {
      if (sample + samples > sampleCount) {
        throw damaged("a track has more samples in its chunks than it lists");
      }
      let length = 0;
      if (typeof sizes === "number") {
        length = samples * sizes;
      } else {
        for (let index = sample; index < sample + samples; index++) {
          const size = u32(sizes, index * 4);
          if (!size) throw damaged("a sample has no bytes");
          length += size;
        }
      }
      sample += samples;
      const offset = (chunk - 1) * width;
      const from = width === 8 ? u64(rows, offset) : u32(rows, offset);
      into.push({ from, to: from + length });
    }
  }
  if (sample !== sampleCount) {
    throw damaged("a track lists samples that are in no chunk");
  }
}

/** Walk the ranges and media boxes together, once, in file order. */
function blankGaps(plan: Plan, media: readonly Blank[], kept: Blank[]) {
  kept.sort((a, b) => a.from - b.from);
  let index = 0;
  for (const data of media) {
    let from = data.from;
    let range = kept[index];
    while (range && range.from < data.to) {
      if (range.from < data.from || range.to > data.to) {
        throw damaged("a track refers to bytes outside its media data");
      }
      if (range.from < from) throw unsupported("its chunks overlap");
      const end = range.to;
      if (range.from > from) {
        // The range has been read for the last time. Reuse it for the
        // gap before it, so even a file with a gap at every chunk has
        // only one set of ranges in memory.
        range.to = range.from;
        range.from = from;
        plan.blanks.push(range);
      }
      from = end;
      index++;
      range = kept[index];
    }
    if (from < data.to) plan.blanks.push({ from, to: data.to });
  }
  if (index < kept.length) {
    throw damaged("a track refers to bytes outside its media data");
  }
}

/**
 * Reads a video and says what it is, with what the copy of `cleanVideo`
 * changes of it. Throws `VideoRefused` for a file that pigy does not
 * take.
 */
export async function scanVideo(file: VideoBytes): Promise<VideoScan> {
  if (file.size > maxVideoBytes) {
    throw new VideoRefused(
      "too_large",
      `The video is larger than the ${maxVideoBytes / 1024 / 1024} MB that pigy takes.`,
    );
  }
  if (file.size < 16) throw notAVideo();
  const reader = new Reader(file);
  const plan: Plan = { edits: [], blanks: [] };
  const media: Blank[] = [];
  let type: VideoType | undefined;
  let movie: Box | undefined;
  let at = 0;
  let boxes = 0;
  while (at < file.size) {
    boxes += 1;
    if (boxes > maxTopLevelBoxes) {
      throw damaged("it has more boxes than a video has");
    }
    if (at + 8 > file.size) throw damaged("it ends in the middle of a box");
    const head = await reader.bytes(at, Math.min(16, file.size - at));
    let box: Box;
    try {
      box = boxAt(head, 0, at, file.size, true);
    } catch (error) {
      if (at === 0) throw notAVideo();
      throw error;
    }
    if (at === 0) {
      if (box.type !== "ftyp" || box.end - box.body < 8) throw notAVideo();
      if (box.end - box.body > 4096) throw damaged("its file type is too long");
      const brands = await reader.bytes(box.body, box.end - box.body);
      type = typeOf(brands);
    } else {
      switch (box.type) {
        case "ftyp":
          throw damaged("it has two file types");
        case "moov":
          if (movie) throw damaged("it has two movie headers");
          if (box.end - box.body > maxMovieBytes) {
            throw new VideoRefused(
              "header_too_large",
              `The header of the video is larger than the ${maxMovieBytes / 1024 / 1024} MB that pigy reads.`,
            );
          }
          movie = box;
          break;
        case "mdat":
          media.push({ from: box.body, to: box.end });
          break;
        case "free":
        case "skip":
        case "wide":
          if (box.end > box.body) {
            plan.blanks.push({ from: box.body, to: box.end });
          }
          break;
        case "moof":
        case "mfra":
        case "sidx":
        case "ssix":
        case "styp":
        case "emsg":
        case "prft":
          throw unsupported("it is written in fragments");
        default:
          leaveOut(plan, box);
      }
    }
    at = box.end;
  }
  if (!type) throw notAVideo();
  if (!movie) throw damaged("it has no movie header");
  if (media.length === 0) throw damaged("it has no media data");

  // The last read. The tables are views into this window, and nothing
  // in the plan holds on to it when the scan returns.
  const header = await reader.bytes(movie.body, movie.end - movie.body);
  const base = movie.body;
  const counter: MovieCounts = { boxes: 0, chunks: 0, runs: 0 };
  let timescale = 0;
  let duration = 0;
  let movieHeader = false;
  const tracks: Track[] = [];
  for (const box of childrenOf(header, base, movie.body, movie.end, counter)) {
    switch (box.type) {
      case "mvhd": {
        if (movieHeader) throw damaged("it has two movie headers");
        movieHeader = true;
        const version = zeroTimes(plan, header, base, box);
        if (box.end - box.body < (version === 1 ? 32 : 20)) {
          throw damaged("its movie header is too short");
        }
        const fields = box.body - base + (version === 1 ? 20 : 12);
        timescale = u32(header, fields);
        duration =
          version === 1 ? u64(header, fields + 4) : u32(header, fields + 4);
        break;
      }
      case "trak":
        tracks.push(readTrack(header, base, box, counter));
        break;
      case "mvex":
        throw unsupported("it is written in fragments");
      case "cmov":
        throw unsupported("its header is compressed");
      default:
        leaveOut(plan, box);
    }
  }
  if (!movieHeader) throw damaged("it has no movie header");

  // Where all are off, one that is enabled at the volume 0 goes first.
  const first = (handler: string) => {
    const those = tracks.filter(
      (track) => track.handler === handler && !isEmptySound(track),
    );
    return (
      those.find((track) => !isOff(track)) ??
      those.find((track) => track.enabled) ??
      those[0]
    );
  };
  const video = first("vide");
  const audio = first("soun");
  if (!video) throw unsupported("it has no picture");
  const videoCodec = videoFormats[video.format];
  if (!videoCodec) {
    throw unsupported(
      `its picture is coded in a way that pigy does not know, "${printable(video.format)}". pigy takes H.264, HEVC, AV1 and VP9`,
    );
  }
  const sound = audio && readSound(header, base, audio, type, counter);
  const audioCodec = sound ? audioFormats[sound.format] : null;
  if (audioCodec === undefined) {
    throw unsupported(
      `its sound is coded in a way that pigy does not know, "${printable(sound?.format ?? "")}". pigy takes AAC, MP3, Opus, AC-3, E-AC-3, ALAC, FLAC and PCM. Export the video with AAC sound, which every network takes`,
    );
  }
  for (const track of [video, audio]) {
    if (track && track.descriptions !== 1) {
      throw unsupported("a track changes how it is coded on the way");
    }
  }
  if (audio && audioCodec === "pcm") {
    audio.sizes = pcmSize(header, base, audio, type);
  }

  // The kept tracks keep what is theirs, and every other track is left
  // out, with what is in it.
  const kept: Blank[] = [];
  for (const track of tracks) {
    if (track === video || track === audio) {
      plan.edits.push(...track.plan.edits);
      plan.blanks.push(...track.plan.blanks);
      rangesOf(track, kept);
    } else {
      leaveOut(plan, track.box);
    }
  }
  blankGaps(plan, media, kept);

  const seconds = (count: number, scale: number) =>
    scale > 0 && Number.isFinite(count) ? count / scale : 0;
  const length =
    seconds(duration, timescale) || seconds(video.duration, video.timescale);
  if (!(length > 0) || length > 24 * 60 * 60) {
    throw damaged("it does not say how long it plays");
  }
  const videoLength = seconds(video.duration, video.timescale);
  const rate = videoLength > 0 ? video.sampleCount / videoLength : 0;
  const frameRate = rate > 0 ? Math.round(rate * 1000) / 1000 || rate : null;
  let width = video.width || video.codedWidth;
  let height = video.height || video.codedHeight;
  if (width === 0 || height === 0) throw damaged("its picture has no size");
  if (width * height > maxVideoPixels) {
    throw unsupported("its picture has more pixels than pigy takes");
  }
  if (video.quarterTurned) [width, height] = [height, width];

  return {
    moovFirst: movie.end <= (media[0]?.from ?? 0),
    hasEditList: video.hasEditList || audio?.hasEditList === true,
    sound: {
      sampleRate: sound?.sampleRate ?? null,
      channels: sound?.channels ?? null,
    },
    soundOff: audio !== undefined && isOff(audio),
    facts: {
      type,
      width,
      height,
      duration: Math.max(1, Math.round(length * 1000)),
      frameRate,
      videoCodec,
      audioCodec,
      size: file.size,
    },
    plan: ordered(plan),
  };
}

/** A format as it is said to people: printable, whatever its bytes. */
const printable = (format: string) => format.replace(/[^\x20-\x7e]/g, "?");

/** What `brands`, the contents of a file type box, say the file is. */
function typeOf(brands: Uint8Array): VideoType {
  const major = ascii(brands, 0, 4);
  const compatible: string[] = [];
  for (let at = 8; at + 4 <= brands.length; at += 4) {
    compatible.push(ascii(brands, at, 4));
  }
  if (major === quickTimeBrand) return "video/quicktime";
  if (mp4Brands.has(major)) return "video/mp4";
  if (compatible.includes(quickTimeBrand)) return "video/quicktime";
  if (compatible.some((brand) => mp4Brands.has(brand))) return "video/mp4";
  throw notAVideo();
}

/** The edits and blanks of `plan`, sorted, after a check that none overlap. */
function ordered(plan: Plan): VideoScan["plan"] {
  const edits = plan.edits.sort((a, b) => a.at - b.at);
  const blanks = plan.blanks.sort((a, b) => a.from - b.from);
  let end = 0;
  let e = 0;
  let b = 0;
  while (e < edits.length || b < blanks.length) {
    const edit = edits[e];
    const blank = blanks[b];
    if (edit && (!blank || edit.at < blank.from)) {
      if (edit.at < end) throw damaged("its boxes overlap");
      end = edit.at + edit.bytes.length;
      e++;
    } else if (blank) {
      if (blank.from < end) throw damaged("its boxes overlap");
      end = blank.to;
      b++;
    }
  }
  return plan;
}

/**
 * Reads the video that `scanVideo` has read, which found `scan`, as a
 * stream, and hands the copy that pigy keeps to `emit`, a piece for each
 * piece of `source`: the file with what is not kept made blank, every
 * byte where it was. Each piece is `emit`'s own. Throws if the file is
 * not as long as it was when it was scanned.
 */
export async function cleanVideo(
  source: AsyncIterable<Uint8Array>,
  scan: VideoScan,
  emit: (bytes: Uint8Array) => void | Promise<void>,
): Promise<void> {
  const { edits, blanks } = scan.plan;
  let position = 0;
  let edit = 0;
  let blank = 0;
  for await (const piece of source) {
    const start = position;
    const end = start + piece.length;
    position = end;
    if (end > scan.facts.size) {
      throw new Error("The video changed between two readings of it");
    }
    while ((blanks[blank]?.to ?? Number.POSITIVE_INFINITY) <= start) blank++;
    while (
      (edits[edit]?.at ?? Number.POSITIVE_INFINITY) +
        (edits[edit]?.bytes.length ?? 0) <=
      start
    ) {
      edit++;
    }
    const out = piece.slice();
    for (let index = blank; index < blanks.length; index++) {
      const range = blanks[index];
      if (!range || range.from >= end) break;
      out.fill(
        0,
        Math.max(range.from, start) - start,
        Math.min(range.to, end) - start,
      );
    }
    for (let index = edit; index < edits.length; index++) {
      const change = edits[index];
      if (!change || change.at >= end) break;
      for (let byte = 0; byte < change.bytes.length; byte++) {
        const offset = change.at + byte;
        if (offset >= start && offset < end) {
          out[offset - start] = change.bytes[byte] ?? 0;
        }
      }
    }
    await emit(out);
  }
  if (position !== scan.facts.size) {
    throw new Error("The video changed between two readings of it");
  }
}

/** A `Blob` as `VideoBytes`, for a device that reads a file. */
export function blobBytes(blob: Blob): VideoBytes {
  return {
    size: blob.size,
    read: async (offset, length) =>
      new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
  };
}

/** `bytes` as `VideoBytes`, for a file that is in memory: in tests. */
export function memoryBytes(bytes: Uint8Array): VideoBytes {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.slice(offset, offset + length),
  };
}

/** How long a video plays, as people read it: "0:07", "12:03", "1:02:03". */
export function formatDuration(milliseconds: number): string {
  const total = Math.round(milliseconds / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}
