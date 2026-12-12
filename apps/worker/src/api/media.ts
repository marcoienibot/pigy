import {
  type Fetch,
  maxImageBytes,
  networks,
  sandboxImage,
  uuidv7,
} from "@pigy/core";
import {
  type AssetInput,
  assetLimits,
  type CreatePostRequest,
  type UpdatePostRequest,
} from "@pigy/core/api";
import { askableUrl } from "@pigy/providers";
import { AssetRefused, fetchAsset } from "@pigy/providers/asset";
import { HTTPException } from "hono/http-exception";
import { InvalidField } from "../errors.ts";
import { log } from "../log.ts";
import { fileWriter, readIn } from "../media/intake.ts";
import { deleteUnder, mediaKeys, noSuchUpload } from "../media/keys.ts";
import type { ImageTransformer } from "../media/transform.ts";
import { WorldHostMissing } from "../sim/world.ts";
import type { TakenImage, TakenImages } from "../workspace/api.ts";

/**
 * How the public API takes images in: the file of `POST /media`, and the
 * files at the addresses that a post names. Both are put into the bucket
 * and read there, as the upload of the app is, before the workspace is
 * asked to make their rows: `takeIn` of src/media/intake.ts, from its
 * second half on. So a file that is no image is refused before anything
 * is made, and the row says what the server read, never what a request
 * or an answer said.
 *
 * The file as it came goes before the workspace can make its row.
 * A refusal or a repeat also gives up the copy and the small picture.
 * If the reply is lost they stay, since the change may have been made.
 *
 * Before a byte of an image goes into the bucket the workspace is told
 * that the request is taking it in, `beginIntake`, and so is it
 * of the upload in several parts that its bytes go through: the alarm of
 * the workspace deletes what a request leaves in the bucket without a
 * row, whatever became of the request, `apiIntakes` of
 * src/workspace/schema.ts.
 */

/** Why a file was not taken, in words for whoever sent it. */
export class FileRefused extends Error {
  override name = "FileRefused";

  constructor(
    message: string,
    /**
     * 413 for a file that is too large, 408 for one that took too long
     * to arrive, 400 for any other.
     */
    readonly status: 400 | 408 | 413 = 400,
  ) {
    super(message);
  }
}

/** What the API takes an image in with. */
export type Intake = {
  bucket: R2Bucket;
  transformer: ImageTransformer;
  workspaceId: string;
  /** Only these images can have objects in the bucket. */
  started: Set<string>;
  /** Incomplete multipart uploads cannot be found by listing objects. */
  unfinished: Set<string>;
  /**
   * Tells the workspace the upload in several parts that the bytes of the
   * image `id` go through, before its first part goes into the bucket.
   * False if the request may write no more of the image: the alarm has
   * taken it, because the request has taken too long.
   */
  noteUpload(id: string, uploadId: string): Promise<boolean>;
  /**
   * Aborted when the client of the request has gone: nothing is begun
   * after that, and the files on their way are given up.
   */
  signal: AbortSignal;
};

const interrupted = () =>
  new HTTPException(408, {
    message: "The request was interrupted. Send it again.",
  });

/**
 * Reads a request a piece at a time. Only a broken read or the client's
 * own signal means the request was interrupted. A failure of the writer
 * must reach the route as it is, even if the client has gone meanwhile.
 */
export async function readBody(
  request: Request,
  write: (piece: Uint8Array) => Promise<void> | void,
  timeoutMs?: number,
): Promise<void> {
  const { body, signal } = request;
  if (signal.aborted) throw interrupted();
  if (!body) return;
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let late = false;
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          late = true;
          cancel();
        }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw interrupted();
      });
      if (signal.aborted) throw interrupted();
      if (late && timeoutMs !== undefined) {
        throw new FileRefused(
          `The file did not arrive within ${timeoutMs / 60_000} minutes: send it again.`,
          408,
        );
      }
      if (done) return;
      await write(value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

const tooLarge = () =>
  new FileRefused(
    `The file is larger than ${maxImageBytes / 1024 / 1024} MiB.`,
    413,
  );

/**
 * Takes in the file that `feed` hands over, a piece at a time, as the
 * image `id` of the workspace, which the workspace has been told of with
 * `beginIntake`. The caller cleans up the whole request on failure,
 * including the other files it was fetching at the same time.
 */
export async function takeFile(
  intake: Intake,
  id: string,
  feed: (write: (piece: Uint8Array) => Promise<void>) => Promise<void>,
): Promise<TakenImage> {
  const { bucket, transformer, workspaceId } = intake;
  const writer = fileWriter(
    bucket,
    workspaceId,
    id,
    maxImageBytes,
    async (uploadId) => {
      intake.unfinished.add(id);
      if (!(await intake.noteUpload(id, uploadId))) {
        throw new FileRefused(
          "The file took longer to arrive than pigy waits for one: send it again.",
          408,
        );
      }
    },
  );
  let size: number;
  try {
    await feed(async (piece) => {
      if (!(await writer.write(piece))) throw tooLarge();
    });
    // Before close the only bytes in the bucket are multipart parts.
    intake.started.add(id);
    size = await writer.close();
    intake.unfinished.delete(id);
  } catch (error) {
    // Drop the parts promptly. Leave an interrupted multipart upload
    // for the alarm to check as well, even if abort appeared to work:
    // an empty listing says nothing about parts still being billed.
    try {
      await writer.abort();
    } catch (cause) {
      if (noSuchUpload(cause)) {
        intake.unfinished.delete(id);
      } else {
        log.error(
          "media",
          "An interrupted upload could not be aborted",
          { workspaceId, mediaId: id },
          cause,
        );
      }
    }
    throw error;
  }
  if (size === 0) {
    throw new FileRefused("The body is empty: send the file of an image.");
  }
  const outcome = await readIn(bucket, transformer, workspaceId, id, size);
  if ("error" in outcome) throw new FileRefused(outcome.error);
  // No row needs the raw file. Remove it while the intake record
  // still covers a failed deletion, even if the workspace never replies.
  await bucket.delete(mediaKeys(workspaceId, id).upload);
  return { id, facts: outcome.facts };
}

/** Which reservations can be forgotten, and which need the alarm. */
export async function dropImages(intake: Intake, ids: string[]) {
  const { bucket, workspaceId, started, unfinished } = intake;
  const cleaned: string[] = [];
  const retry: string[] = [];
  for (const id of ids) {
    try {
      if (started.has(id)) {
        await deleteUnder(bucket, mediaKeys(workspaceId, id).prefix);
      }
      if (unfinished.has(id)) retry.push(id);
      else cleaned.push(id);
    } catch (error) {
      retry.push(id);
      log.error(
        "media",
        "What the bucket had of an image of the API was not deleted",
        { workspaceId, mediaId: id },
        error,
      );
    }
  }
  return { cleaned, retry };
}

type ImageAddress = { field: string; url: string; id: string };

/**
 * Every image that `body` names by its address, with the field of the
 * request that names it, in the order of the fields.
 */
export function addressesOf(
  body: CreatePostRequest | UpdatePostRequest,
  now: Date,
): ImageAddress[] {
  const found = new Map<string, ImageAddress>();
  const look = (base: string, assets: AssetInput[] | undefined) => {
    assets?.forEach((asset, index) => {
      if (!("image" in asset)) return;
      const { image } = asset;
      if (image.url === undefined || found.has(image.url)) return;
      const field = `${base}.${index}.image.url`;
      if (found.size === assetLimits.perRequest) {
        throw new InvalidField(
          field,
          `${field}: A request names ${assetLimits.perRequest} addresses of images at most. Upload the others with POST /media.`,
        );
      }
      found.set(image.url, { field, url: image.url, id: uuidv7(now) });
    });
  };
  look("assets", body.assets);
  body.metadata?.thread?.forEach((part, index) => {
    look(`metadata.thread.${index}.assets`, part.assets);
  });
  for (const service of networks) {
    const own = body.metadata?.[service];
    if (!own) continue;
    look(`metadata.${service}.assets`, own.assets);
    own.thread?.forEach((part, index) => {
      look(`metadata.${service}.thread.${index}.assets`, part.assets);
    });
  }
  return [...found.values()];
}

/**
 * Fetches the images of a post by their addresses, with `fetch`,
 * and takes each in. An address that is named twice is fetched once, and
 * the two name one image. Throws an `InvalidField` for the first that
 * could not be fetched or is no image, and keeps nothing then: a request
 * is carried out as a whole or not at all. `ownHosts` are never asked.
 */
export async function takeAddresses(
  intake: Intake,
  fetch: Fetch,
  addresses: ImageAddress[],
  timeoutMs: number,
  ownHosts: readonly string[],
): Promise<TakenImages> {
  const images: TakenImages = { taken: [], at: {} };
  // What no request is sent for is refused before any is: an address
  // that pigy would not ask, as `fetchAsset` would refuse it.
  for (const { url, field } of addresses) {
    if (askableUrl(url, ownHosts) === null) {
      throw new InvalidField(
        field,
        `${field}: pigy fetches an image only at an HTTPS address of a public host, without a port.`,
      );
    }
  }

  const waiting = addresses.values();
  let refusal: InvalidField | undefined;
  let failure: { error: unknown } | undefined;
  const fetchOne = async ({ url, field, id }: ImageAddress) => {
    try {
      const image = await takeFile(intake, id, (write) =>
        fetchAsset(
          fetch,
          url,
          { ...assetLimits, timeoutMs, maxBytes: maxImageBytes },
          write,
          {
            ownHosts,
            signal: intake.signal,
          },
        ).then(() => {}),
      );
      images.taken.push(image);
      images.at[url] = image.id;
    } catch (error) {
      if (intake.signal.aborted && error === intake.signal.reason) return;
      if (
        error instanceof AssetRefused &&
        error.cause instanceof WorldHostMissing
      ) {
        // An address of the internet, which a sandbox does not reach.
        refusal ??= new InvalidField(
          field,
          `${field}: A sandbox fetches images from its simulated web alone, and it has no host ${error.cause.host}. Try ${sandboxImage}.`,
        );
      } else if (
        error instanceof AssetRefused ||
        error instanceof FileRefused
      ) {
        refusal ??= new InvalidField(field, `${field}: ${error.message}`);
      } else {
        failure ??= { error };
      }
    }
  };
  // A few at a time, and none begins after one has failed, or once the
  // client of the request has gone.
  await Promise.all(
    Array.from({ length: assetLimits.atOnce }, async () => {
      while (!refusal && !failure && !intake.signal.aborted) {
        const next = waiting.next();
        if (next.done) return;
        await fetchOne(next.value);
      }
    }),
  );
  // A real failure of a concurrent fetch or write takes precedence.
  if (failure) throw failure.error;
  if (intake.signal.aborted) throw interrupted();
  if (refusal) throw refusal;
  return images;
}
