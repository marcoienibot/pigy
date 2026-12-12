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
  /** The sample entry of the sound, or null for a video without. */
  audioFormat: string | null;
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
  let audioFormat: string | null = null;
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
    if (handler === "soun" && audioFormat === null) audioFormat = format;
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
          ? Math.round((frames * scale * 100) / span) / 100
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
    audioFormat,
  };
}
