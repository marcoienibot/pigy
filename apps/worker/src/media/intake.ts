import {
  chunksOf,
  cleanImage,
  cleanVideo,
  type ImageFacts,
  type ImageRefusal,
  ImageRefused,
  scanImage,
  scanVideo,
  uploadChunkBytes,
  type VideoBytes,
  type VideoRefusal,
  VideoRefused,
  type VideoScan,
} from "@pigy/core";
import { log } from "../log.ts";
import type { MediaUpload, UploadOutcome } from "../workspace/store.ts";
import { deleteUnder, mediaKeys } from "./keys.ts";
import { type ImageTransformer, makeThumbnail } from "./transform.ts";

/**
 * Takes in an image whose parts the bucket has: puts them together, reads
 * the file, and keeps what pigy keeps of an image. Returns what it found
 * in the bytes, or why the file is not taken.
 *
 * What a device said of the file counts for nothing here. The type and
 * the dimensions are read from the bytes, `scanImage` of @pigy/core, and
 * a file that is not laid out as one of the four types is refused. Then
 * the copy is made that pigy keeps and publishes, without what a camera
 * wrote next to the picture: `cleanImage`. And a small picture is made of
 * that copy, which is the one place where the file is decoded: one that
 * says it is an image and cannot be drawn is refused there.
 *
 * The file is read from the bucket as a stream, twice, and written back as
 * one. It is never in memory as a whole: only the small picture is.
 *
 * A video is read as what its row says it is, by `scanVideo` and
 * `cleanVideo` in place of the two of an image: see `takeInVideo`.
 *
 * It fails, for the caller to try again, when the bucket fails. A second
 * try finds the parts put together already and goes on from there. So
 * nothing is deleted here: the file that the parts make stays until the
 * workspace has been told how the upload ended, `forgetUpload`, and is
 * what a try after a failure to tell it reads.
 */
export async function takeIn(
  bucket: R2Bucket,
  transformer: ImageTransformer,
  workspaceId: string,
  mediaId: string,
  upload: MediaUpload & { uploadId: string },
): Promise<UploadOutcome> {
  const keys = mediaKeys(workspaceId, mediaId);
  // Put together already, by a try before this one that did not get to
  // say so: finishing an upload a second time fails.
  if (!(await bucket.head(keys.upload))) {
    try {
      await bucket
        .resumeMultipartUpload(keys.upload, upload.uploadId)
        .complete(upload.parts);
    } catch (error) {
      // Or by a try at the same time as this one, which got there first.
      if (!(await bucket.head(keys.upload))) throw error;
    }
  }
  return readIn(
    bucket,
    transformer,
    workspaceId,
    mediaId,
    upload.size,
    upload.kind,
  );
}

/** Keep the scanner's reason so the API can distinguish an unknown format from damage. */
type ReadOutcome = UploadOutcome & { code?: ImageRefusal | VideoRefusal };

/**
 * Reads the file that the bucket has as the upload of `mediaId`, which
 * is `size` bytes long, and keeps the verified copy. This is what
 * `takeIn` does once the parts are put together, and what the public API
 * does with a file that it has stored, `fileWriter`. Deletes nothing.
 */
export async function readIn(
  bucket: R2Bucket,
  transformer: ImageTransformer,
  workspaceId: string,
  mediaId: string,
  size: number,
  kind: MediaUpload["kind"],
): Promise<ReadOutcome> {
  const keys = mediaKeys(workspaceId, mediaId);
  if (kind === "video") return takeInVideo(bucket, keys, size);
  const whole = async () => {
    const file = await bucket.get(keys.upload);
    if (!file) throw new Error("The upload is not in the bucket");
    return file;
  };

  let facts: ImageFacts;
  try {
    const file = await whole();
    if (file.size !== size) {
      return { error: "The file is not as long as the device said." };
    }
    facts = await scanImage(chunksOf(file.body));
  } catch (error) {
    if (error instanceof ImageRefused)
      return { error: error.message, code: error.code };
    throw error;
  }

  // The copy, written as it is read. Its length is known from the first
  // reading, which the bucket asks for of a stream.
  const { readable, writable } = new FixedLengthStream(facts.size);
  const stored = bucket.put(keys.original, readable, {
    httpMetadata: { contentType: facts.type },
  });
  const writer = writable.getWriter();
  try {
    await cleanImage(chunksOf((await whole()).body), facts, async (piece) => {
      await writer.write(piece);
    });
    await writer.close();
    await stored;
  } catch (error) {
    await writer.abort(error).catch(() => {});
    await stored.catch(() => {});
    throw error;
  }

  let thumbnail: Awaited<ReturnType<typeof makeThumbnail>> | undefined;
  // Twice: what draws pictures does not say whether it failed for the
  // file or for a reason of its own, and a file is not refused for one
  // request that went wrong.
  for (let tries = 0; tries < 2 && !thumbnail; tries++) {
    const copy = await bucket.get(keys.original);
    if (!copy) throw new Error("The image is not in the bucket");
    try {
      thumbnail = await makeThumbnail(transformer, copy.body);
    } catch (error) {
      log.warn(
        "media",
        "No small picture could be made of an image",
        { workspaceId, mediaId },
        error,
      );
    }
  }
  if (!thumbnail) {
    // That it is laid out as an image was all that was known of it until
    // here.
    return {
      error:
        "The file is laid out as an image, and pigy could make no picture of it: it is damaged. If it opens elsewhere, attach it again.",
    };
  }
  await bucket.put(keys.thumbnail, thumbnail.bytes, {
    httpMetadata: { contentType: thumbnail.facts.type },
  });
  return { facts };
}

/**
 * Takes in a video whose parts the bucket has put together under
 * `keys.upload`: reads what it is, `scanVideo`, with reads of ranges of
 * the object, since a phone writes the header of a movie at the end of
 * the file, behind the frames, and writes the copy that pigy keeps as
 * the file is read as a stream, `cleanVideo`: with what a camera wrote
 * next to the frames made blank, every byte where it was. Nothing is
 * decoded, and no small picture is made: what makes pictures of images
 * reads no video, and a screen shows a video by its length.
 */
async function takeInVideo(
  bucket: R2Bucket,
  keys: ReturnType<typeof mediaKeys>,
  size: number,
): Promise<ReadOutcome> {
  const head = await bucket.head(keys.upload);
  if (!head) throw new Error("The upload is not in the bucket");
  if (head.size !== size) {
    return { error: "The file is not as long as the device said." };
  }
  const file: VideoBytes = {
    size,
    async read(offset, length) {
      const range = await bucket.get(keys.upload, {
        range: { offset, length: Math.min(length, size - offset) },
      });
      if (!range) throw new Error("The upload is not in the bucket");
      return new Uint8Array(await range.arrayBuffer());
    },
  };
  let scan: VideoScan;
  try {
    scan = await scanVideo(file);
  } catch (error) {
    if (error instanceof VideoRefused)
      return { error: error.message, code: error.code };
    throw error;
  }
  const { readable, writable } = new FixedLengthStream(scan.facts.size);
  const stored = bucket.put(keys.original, readable, {
    httpMetadata: { contentType: scan.facts.type },
  });
  const writer = writable.getWriter();
  try {
    const whole = await bucket.get(keys.upload);
    if (!whole) throw new Error("The upload is not in the bucket");
    await cleanVideo(chunksOf(whole.body), scan, async (piece) => {
      await writer.write(piece);
    });
    await writer.close();
    await stored;
  } catch (error) {
    await writer.abort(error).catch(() => {});
    await stored.catch(() => {});
    throw error;
  }
  return { facts: scan.facts };
}

/**
 * Deletes what the bucket has of an upload that has ended, once the
 * workspace has it so: the file as the device sent it, and of an upload
 * that failed, everything of the image.
 */
export async function forgetUpload(
  bucket: R2Bucket,
  workspaceId: string,
  mediaId: string,
  status: "ready" | "failed",
): Promise<void> {
  const keys = mediaKeys(workspaceId, mediaId);
  if (status === "ready") {
    await bucket.delete(keys.upload);
  } else {
    await deleteUnder(bucket, keys.prefix);
  }
}

/**
 * Writes a file into the bucket as the upload of `mediaId` as its pieces
 * come, `maxBytes` at most, without holding more of it than one part of
 * the bucket: `uploadChunkBytes`, the smallest that the bucket takes for
 * a part that is not the last, and the same for every part, as the
 * bucket wants them. A file that is smaller is written in one piece.
 *
 * For a file that pigy is handed in one go and whose length it does not
 * know before the end: the body of a request of the public API, and a
 * file that it fetches from an address. `begins` is told of the upload
 * in several parts, as the bucket names it, before the first part is
 * written, for whoever has to have the bucket drop the parts where the
 * writer does not get to: what it throws ends the writing.
 */
export function fileWriter(
  bucket: R2Bucket,
  workspaceId: string,
  mediaId: string,
  maxBytes: number,
  begins: (uploadId: string) => Promise<void> = async () => {},
) {
  const key = mediaKeys(workspaceId, mediaId).upload;
  const part = new Uint8Array(uploadChunkBytes);
  let filled = 0;
  let size = 0;
  let upload: R2MultipartUpload | undefined;
  const parts: R2UploadedPart[] = [];
  const send = async (bytes: Uint8Array) => {
    if (!upload) {
      upload = await bucket.createMultipartUpload(key);
      await begins(upload.uploadId);
    }
    parts.push(await upload.uploadPart(parts.length + 1, bytes));
  };
  return {
    /** Takes the next piece of the file. False once it is too long. */
    async write(piece: Uint8Array): Promise<boolean> {
      size += piece.byteLength;
      if (size > maxBytes) return false;
      let at = 0;
      while (at < piece.byteLength) {
        const taken = Math.min(part.length - filled, piece.byteLength - at);
        part.set(piece.subarray(at, at + taken), filled);
        filled += taken;
        at += taken;
        if (filled === part.length) {
          // A copy: the part is filled anew while the bucket reads.
          await send(part.slice());
          filled = 0;
        }
      }
      return true;
    },
    /** Ends the file and returns its length. */
    async close(): Promise<number> {
      if (!upload) {
        await bucket.put(key, part.subarray(0, filled));
        return size;
      }
      if (filled > 0) await send(part.subarray(0, filled));
      await upload.complete(parts);
      return size;
    },
    /** Lets go of what was written of a file that is not taken. */
    async abort(): Promise<void> {
      await upload?.abort();
    },
  };
}
