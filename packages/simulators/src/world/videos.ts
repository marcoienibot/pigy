/**
 * What the simulated networks find in the bytes of a video: the box
 * structure of ISO/IEC 14496-12, which MP4 and QuickTime share, read as far
 * as a network reads it before it takes a file. Nothing is decoded.
 *
 * The code is the simulators' own, and shares nothing with the code of
 * pigy that reads a video: a simulator checks what pigy sends, so it must
 * not agree with pigy by being the same code. It is also simpler: it reads
 * a file that is in memory, as the body of a request is, and stops at the
 * first box that it cannot make sense of.
 */

/** The types of video that a simulated network can tell. */
export type SimVideoType = "video/mp4" | "video/quicktime";

/** What a network finds in the bytes of a video. */
export type SimVideoInfo = {
  type: SimVideoType;
  moovFirst: boolean;
  hasEditList: boolean;
  /** As it is shown: the sides of a picture that is turned a quarter are swapped. */
  width: number;
  height: number;
  /** In milliseconds. */
  duration: number;
  /** Frames a second, or null where the file does not say. */
  frameRate: number | null;
  /** The sample entry of the picture: "avc1", "hvc1", "av01" and so on. */
  videoFormat: string;
  /**
   * The sample entry of the sound, or null for a video without. "mp4a" is
   * AAC. Where the entry holds another codec, such as MP3, the object type
   * follows, as in "mp4a.6b".
   */
  audioFormat: string | null;
  /**
   * How the sound is coded, in samples a second and channels. Null where
   * the file does not say, or has no sound.
   */
  audioRate: number | null;
  audioChannels: number | null;
};

type Box = { type: string; start: number; body: number; end: number };

const fourCc = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

/** The boxes from `start` to `end`, or null where one does not fit. */
function boxes(bytes: Uint8Array, start: number, end: number): Box[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: Box[] = [];
  let at = start;
  while (at < end) {
    if (end - at < 8 || found.length > 10_000) return null;
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      if (end - at < 16) return null;
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return null;
    found.push({
      type: fourCc(bytes, at + 4),
      start: at,
      body: at + header,
      end: at + size,
    });
    at += size;
  }
  return found;
}

const child = (bytes: Uint8Array, box: Box | undefined, type: string) => {
  if (!box) return undefined;
  return boxes(bytes, box.body, box.end)?.find((found) => found.type === type);
};

/**
 * The object types of AAC, by the MP4 registration authority. 0 is
 * forbidden and 0xff says nothing, which leaves AAC too.
 */
const aacObjectTypes = [0x40, 0x66, 0x67, 0x68, 0, 0xff];

/**
 * What is in the descriptor `tag` at the start of `from`. Its length has
 * seven bits in each byte, and goes on while the first bit is set.
 */
function inDescriptor(tag: number, from: Uint8Array | undefined) {
  if (from?.[0] !== tag) return null;
  let at = 1;
  let length = 0;
  while ((from[at] ?? 0) >= 0x80 && at < 4) {
    length = (length + (from[at] ?? 0) - 0x80) * 0x80;
    at++;
  }
  length += from[at] ?? from.length;
  at++;
  return at + length <= from.length ? from.subarray(at, at + length) : null;
}

/** The rates and the channels of AAC, by their numbers in its configuration. */
const aacRates =
  "96000 88200 64000 48000 44100 32000 24000 22050 16000 12000 11025 8000 7350"
    .split(" ")
    .map(Number);
const aacChannels = [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 7, 8, 24, 8, 0];

type Sound = Pick<SimVideoInfo, "audioRate" | "audioChannels">;

const unsaid: Sound = { audioRate: null, audioChannels: null };

/**
 * The sound that a configuration of AAC describes, ISO/IEC 14496-3: after
 * the type, the rate and the channels, by their number or, where that is
 * 0, as a list. All of it ends within 64 bytes, and the rest is not looked
 * at, however long a file makes it. That is what HE-AAC adds.
 */
function aacSound(config: Uint8Array): Sound {
  let rest = Array.from(config.subarray(0, 64), (byte) =>
    byte.toString(2).padStart(8, "0"),
  ).join("");
  let cut = false;
  // NaN beyond the end, which is the number of nothing.
  const take = (count: number) => {
    const taken = rest.slice(0, count);
    rest = rest.slice(count);
    if (taken.length !== count) cut = true;
    return cut ? Number.NaN : Number.parseInt(taken, 2);
  };
  let type = take(5);
  if (type === 31) take(6);
  const index = take(4);
  const audioRate = (index === 15 ? take(24) : aacRates[index]) || null;
  const layout = take(4);
  if (layout !== 0) {
    return { audioRate, audioChannels: aacChannels[layout] || null };
  }
  // HE-AAC has another rate and the type of the AAC within before the list.
  if (type === 5 || type === 29) {
    if (take(4) === 15) take(24);
    type = take(5);
  }
  if (type !== 1 && type !== 2 && type !== 4) {
    return { audioRate, audioChannels: null };
  }
  // A frame of another length, a delay, and more, before the list. Of the
  // list, only elements in front, at the sides, at the back and of low
  // frequencies are channels, and a pair is two.
  take(1);
  if (take(1) === 1) take(14);
  take(1 + 10);
  const elements = take(4) + take(4) + take(4);
  const low = take(2);
  take(3 + 4);
  for (const count of [4, 4, 3]) if (take(1) === 1) take(count);
  let audioChannels = low;
  for (let element = 0; element < elements; element++) {
    audioChannels += take(1) === 1 ? 2 : 1;
    take(4);
  }
  for (let element = 0; element < low; element++) take(4);
  return { audioRate, audioChannels: cut ? null : audioChannels || null };
}

type SoundInfo = Sound & { audioFormat: string };

/**
 * The format of the sound that the sample entry `entry` describes, with
 * its rate and channels. The boxes of an entry begin after 28 bytes of
 * fields, or after 44 or 64 in the versions 1 and 2 of QuickTime, which
 * put `esds` into `wave`. In a description of version 1 that is not
 * QuickTime's, `iso`, a later version of the entry is that of ISO/IEC
 * 14496-12, without more fields. An entry whose `esds` says nothing is
 * taken for AAC.
 */
function soundOf(bytes: Uint8Array, entry: Box, iso: boolean): SoundInfo {
  const plain = { audioFormat: entry.type, ...unsaid };
  if (entry.type !== "mp4a") return plain;
  const version = iso ? 0 : (bytes[entry.body + 9] ?? 0);
  const fields = [28, 44, 64][version] ?? 28;
  const inside = { ...entry, body: entry.body + fields };
  const esds =
    child(bytes, inside, "esds") ??
    child(bytes, child(bytes, inside, "wave"), "esds");
  if (!esds) return plain;
  // After the version and the flags, one of the stream, 3. In it, after two
  // bytes of an ID, flags for what follows: the ID of another stream, an
  // address with its length, and a clock. Then one of the decoder, 4: the
  // object type is the first of 13 bytes before the configuration, 5.
  const stream = inDescriptor(3, bytes.subarray(esds.body + 4, esds.end));
  const flags = stream?.[2] ?? 0;
  let skipped = flags & 0x80 ? 5 : 3;
  if (flags & 0x40) skipped += 1 + (stream?.[skipped] ?? 0);
  if (flags & 0x20) skipped += 2;
  const decoder = inDescriptor(4, stream?.subarray(skipped));
  const objectType = decoder?.[0];
  if (objectType === undefined) return plain;
  if (!aacObjectTypes.includes(objectType)) {
    return { ...plain, audioFormat: `mp4a.${objectType.toString(16)}` };
  }
  // MPEG-2 AAC has no such configuration, whatever is in its place.
  const config =
    objectType === 0x40 ? inDescriptor(5, decoder?.subarray(13)) : null;
  return config ? { ...plain, ...aacSound(config) } : plain;
}

/**
 * What `bytes` are, or null if they are no video that a simulated network
 * can read: no `ftyp` at the start, no `moov`, no track with a picture.
 */
export function videoInfo(bytes: Uint8Array): SimVideoInfo | null {
  try {
    return readVideo(bytes);
  } catch (error) {
    // A box that ends before what it should say.
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function readVideo(bytes: Uint8Array): SimVideoInfo | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = boxes(bytes, 0, bytes.length) ?? [];
  const [ftyp] = top;
  if (ftyp?.type !== "ftyp") return null;
  const brand = fourCc(bytes, ftyp.body);
  const moov = top.find(({ type }) => type === "moov");
  const mvhd = child(bytes, moov, "mvhd");
  if (!moov || !mvhd) return null;
  const movieV1 = bytes[mvhd.body] === 1;
  const timescale = view.getUint32(mvhd.body + (movieV1 ? 20 : 12));
  const length = movieV1
    ? Number(view.getBigUint64(mvhd.body + 24))
    : view.getUint32(mvhd.body + 16);
  let seconds = timescale > 0 ? length / timescale : 0;

  let picture: Pick<
    SimVideoInfo,
    "width" | "height" | "frameRate" | "videoFormat"
  > | null = null;
  let sound: SoundInfo | null = null;
  let hasEditList = false;
  for (const trak of boxes(bytes, moov.body, moov.end) ?? []) {
    if (trak.type !== "trak") continue;
    const children = boxes(bytes, trak.body, trak.end) ?? [];
    for (const box of children) {
      if (box.type === "edts" && child(bytes, box, "elst")) hasEditList = true;
    }
    const tkhd = children.find(({ type }) => type === "tkhd");
    const mdia = children.find(({ type }) => type === "mdia");
    const hdlr = child(bytes, mdia, "hdlr");
    const mdhd = child(bytes, mdia, "mdhd");
    const stbl = child(bytes, child(bytes, mdia, "minf"), "stbl");
    const stsd = child(bytes, stbl, "stsd");
    if (!tkhd || !hdlr || !mdhd || !stsd) continue;
    const handler = fourCc(bytes, hdlr.body + 8);
    const format = fourCc(bytes, stsd.body + 12);
    if (handler === "soun" && sound === null) {
      const [entry] = boxes(bytes, stsd.body + 8, stsd.end) ?? [];
      const iso = bytes[stsd.body] === 1 && brand !== "qt  ";
      sound = entry
        ? soundOf(bytes, entry, iso)
        : { audioFormat: format, ...unsaid };
    }
    if (handler !== "vide" || picture) continue;
    const trackV1 = bytes[tkhd.body] === 1;
    const matrix = tkhd.body + (trackV1 ? 52 : 40);
    const size = matrix + 36;
    let width = Math.round(view.getUint32(size) / 65536);
    let height = Math.round(view.getUint32(size + 4) / 65536);
    // A quarter turn: the first two numbers of the matrix are 0.
    if (view.getInt32(matrix) === 0 && view.getInt32(matrix + 4) !== 0) {
      [width, height] = [height, width];
    }
    const mediaV1 = bytes[mdhd.body] === 1;
    const scale = view.getUint32(mdhd.body + (mediaV1 ? 20 : 12));
    const span = mediaV1
      ? Number(view.getBigUint64(mdhd.body + 24))
      : view.getUint32(mdhd.body + 16);
    // A movie header can leave the length to the picture track.
    if (!seconds && scale > 0) seconds = span / scale;
    const stsz = child(bytes, stbl, "stsz");
    const frames = stsz ? view.getUint32(stsz.body + 8) : 0;
    picture = {
      width,
      height,
      frameRate:
        scale > 0 && span > 0 && frames > 0
          ? Math.round((frames / (span / scale)) * 1000) / 1000
          : null,
      videoFormat: format,
    };
  }
  const duration = Math.max(1, Math.round(seconds * 1000));
  if (
    !picture?.width ||
    !picture.height ||
    !seconds ||
    !Number.isSafeInteger(duration)
  ) {
    return null;
  }
  return {
    type: brand === "qt  " ? "video/quicktime" : "video/mp4",
    moovFirst:
      moov.start < (top.find(({ type }) => type === "mdat")?.start ?? 0),
    hasEditList,
    ...picture,
    duration,
    ...(sound ?? { audioFormat: null, ...unsaid }),
  };
}
