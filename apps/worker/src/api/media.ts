import {
  type Fetch,
  maxImageBytes,
  networks,
  sandboxImage,
  uuidv7,
} from "@pigy/core";
import type {
  AssetInput,
  assetLimits,
  CreatePostRequest,
  UpdatePostRequest,
} from "@pigy/core/api";
import { askableUrl } from "@pigy/providers";
import { AssetRefused, fetchAsset } from "@pigy/providers/asset";
import { InvalidField } from "../errors.ts";
import { fileWriter, readIn } from "../media/intake.ts";
import { deleteUnder, mediaKeys } from "../media/keys.ts";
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
 * What a call put into the bucket is the call's to clean up: all of it
 * when the workspace refused the call or answered it as a repeat, and the
 * file as it came when the workspace made the rows. Where the call to the
 * workspace failed, nothing is deleted: the change may have been made,
 * and its rows name what is there.
 *
 * Before a byte of an image goes into the bucket the workspace is told
 * that the request is taking it in, `begin` of the `Intake`, and so is it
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
  now: Date;
  /**
   * Tells the workspace that the request begins to take in the images
   * `ids`, before a byte of them goes into the bucket and before anything
   * is fetched. Throws where the workspace takes no image in, because it
   * is frozen: nothing is begun then.
   */
  begin(ids: string[]): Promise<void>;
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
  signal?: AbortSignal | undefined;
};

/**
 * Hands the pieces of `body` to `write` as they come, and refuses the file
 * with a 408 when it has not arrived within `timeoutMs`: `fileArrivalMs`
 * of @pigy/core/api for the file of `POST /media`.
 */
export async function readBody(
  body: ReadableStream<Uint8Array> | null,
  timeoutMs: number,
  write: (piece: Uint8Array) => Promise<void>,
): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new FileRefused(
            `The file did not arrive within ${timeoutMs / 60_000} minutes: send it again.`,
            408,
          ),
        ),
      timeoutMs,
    );
  });
  // Refused also while a piece is being written: the next read says so.
  late.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), late]);
      if (done) return;
      await write(value);
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
    // Whoever stops reading early lets go of the body.
    await reader.cancel().catch(() => {});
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
 * `begin`: stores it and reads it. Returns the image, for the workspace to
 * make its row, or throws a `FileRefused` and keeps nothing of it. What
 * `feed` throws comes out as it is, and nothing of the file is kept then
 * either.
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
    size = await writer.close();
  } catch (error) {
    await writer.abort();
    await dropImages(bucket, workspaceId, [id]);
    throw error;
  }
  if (size === 0) {
    await dropImages(bucket, workspaceId, [id]);
    throw new FileRefused("The body is empty: send the file of an image.");
  }
  try {
    const outcome = await readIn(bucket, transformer, workspaceId, id, size);
    if ("error" in outcome) throw new FileRefused(outcome.error);
    return { id, facts: outcome.facts };
  } catch (error) {
    await dropImages(bucket, workspaceId, [id]);
    throw error;
  }
}

/** Deletes everything that the bucket has of the images `ids`. */
export async function dropImages(
  bucket: R2Bucket,
  workspaceId: string,
  ids: readonly string[],
): Promise<void> {
  for (const id of ids) {
    await deleteUnder(bucket, mediaKeys(workspaceId, id).prefix);
  }
}

/**
 * Deletes the files of the images `ids` as they came, which their rows
 * no longer need: the copy and the small picture stay.
 */
export async function keepImages(
  bucket: R2Bucket,
  workspaceId: string,
  ids: readonly string[],
): Promise<void> {
  await bucket.delete(ids.map((id) => mediaKeys(workspaceId, id).upload));
}

/**
 * Every image that `body` names by its address, with the field of the
 * request that names it, in the order of the fields.
 */
export function addressesOf(
  body: CreatePostRequest | UpdatePostRequest,
): { field: string; url: string }[] {
  const found: { field: string; url: string }[] = [];
  const look = (base: string, assets: AssetInput[] | undefined) => {
    assets?.forEach(({ image }, index) => {
      if (image.url !== undefined) {
        found.push({ field: `${base}.${index}.image.url`, url: image.url });
      }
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
  return found;
}

/**
 * Fetches the images that `body` names by their addresses, with `fetch`,
 * and takes each in. An address that is named twice is fetched once, and
 * the two name one image. Throws an `InvalidField` for the first that
 * could not be fetched or is no image, and keeps nothing then: a request
 * is carried out as a whole or not at all. `ownHosts` are never asked.
 */
export async function takeAddresses(
  intake: Intake,
  fetch: Fetch,
  body: CreatePostRequest | UpdatePostRequest,
  limits: { readonly [Name in keyof typeof assetLimits]: number },
  ownHosts: readonly string[],
): Promise<TakenImages> {
  const named = addressesOf(body);
  const images: TakenImages = { taken: [], at: {} };
  if (named.length === 0) return images;
  const fields = new Map<string, string>();
  for (const { field, url } of named) {
    if (!fields.has(url)) fields.set(url, field);
  }
  if (fields.size > limits.perRequest) {
    const beyond = [...fields.values()][limits.perRequest] ?? "assets";
    throw new InvalidField(
      beyond,
      `${beyond}: A request names ${limits.perRequest} addresses of images at most. Upload the others with POST /media.`,
    );
  }
  // What no request is sent for is refused before any is: an address
  // that pigy would not ask, as `fetchAsset` would refuse it.
  for (const [url, field] of fields) {
    if (askableUrl(url, ownHosts) === null) {
      throw new InvalidField(
        field,
        `${field}: pigy fetches an image only at an HTTPS address of a public host, without a port.`,
      );
    }
  }

  // Each image has its ID before anything is fetched, and the workspace
  // is told of all of them at once.
  const ids = new Map(
    [...fields.keys()].map((url) => [url, uuidv7(intake.now)]),
  );
  await intake.begin([...ids.values()]);

  const waiting = [...fields];
  let refusal: InvalidField | undefined;
  let failure: { error: unknown } | undefined;
  const fetchOne = async ([url, field]: [string, string]) => {
    try {
      const image = await takeFile(intake, ids.get(url) ?? "", (write) =>
        fetchAsset(fetch, url, { ...limits, maxBytes: maxImageBytes }, write, {
          ownHosts,
          signal: intake.signal,
        }).then(() => {}),
      );
      images.taken.push(image);
      images.at[url] = image.id;
    } catch (error) {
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
    Array.from({ length: limits.atOnce }, async () => {
      for (;;) {
        const next = waiting.shift();
        if (!next || refusal || failure || intake.signal?.aborted) return;
        await fetchOne(next);
      }
    }),
  );
  if (!refusal && !failure && intake.signal?.aborted) {
    failure = { error: intake.signal.reason };
  }
  if (refusal || failure) {
    await dropImages(
      intake.bucket,
      intake.workspaceId,
      images.taken.map(({ id }) => id),
    );
    if (refusal) throw refusal;
    throw failure?.error;
  }
  return images;
}
