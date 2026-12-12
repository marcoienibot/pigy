import {
  type Fetch,
  imageHeaderBytes,
  imageTypeOf,
  maxImageBytes,
  maxVideoBytes,
  networks,
  sandboxImage,
  sandboxVideo,
  uploadRequestsPerMinute,
  uuidv7,
} from "@pigy/core";
import {
  type AssetInput,
  assetLimits,
  assetWeight,
  type CreatePostRequest,
  maxApiUploadBytes,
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
import type { TakenFile } from "../workspace/api.ts";

/**
 * How the public API takes files in: the file of `POST /media`, and the
 * files at the addresses that a post names. Both are put into the bucket
 * and read there, as the upload of the app is, before the workspace is
 * asked to make their rows: `takeIn` of src/media/intake.ts, from its
 * second half on. So an unsupported file is refused before anything
 * is made, and the row says what the server read, never what a request
 * or an answer said.
 *
 * The file as it came goes before the workspace can make its row.
 * A refusal or a repeat also gives up the copy and the small picture.
 * If the reply is lost they stay, since the change may have been made.
 *
 * Before a byte of a file goes into the bucket the workspace is told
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

/** What the API takes a file in with. */
export type Intake = {
  bucket: R2Bucket;
  transformer: ImageTransformer;
  workspaceId: string;
  /** Only these files can have objects in the bucket. */
  started: Set<string>;
  /** Incomplete multipart uploads cannot be found by listing objects. */
  unfinished: Set<string>;
  /**
   * Tells the workspace the upload in several parts that the bytes of the
   * file `id` go through, before its first part goes into the bucket.
   * False if the request may write no more of the file: the alarm has
   * taken it, because the request has taken too long.
   */
  noteUpload(id: string, uploadId: string): Promise<boolean>;
  /**
   * Aborted when the client of the request has gone: nothing is begun
   * after that, and the files on their way are given up.
   */
  signal: AbortSignal;
};

export const interrupted = () =>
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

export const uploadTooLarge = `Send at most ${maxApiUploadBytes / 1_000_000} MB in one request. For a larger video, use video.url or attach it in the editor and reuse its media ID.`;

type Kind = "image" | "video";

const unknownFile =
  "Send a JPEG, PNG, WebP or GIF image, or an MP4 or QuickTime video.";

/** Only the full video scanner can tell an MP4 from another ftyp file. */
function uploadKind(head: Uint8Array): Kind {
  if (imageTypeOf(head)) return "image";
  if (String.fromCharCode(...head.subarray(4, 8)) === "ftyp") return "video";
  throw new FileRefused(unknownFile);
}

/**
 * Takes in the file that `feed` hands over, a piece at a time, as the
 * file `id` of the workspace, which the workspace has been told of with
 * `beginIntake`. The caller cleans up the whole request on failure,
 * including the other files it was fetching at the same time.
 */
export async function takeFile(
  intake: Intake,
  id: string,
  feed: (write: (piece: Uint8Array) => Promise<void>) => Promise<void>,
  expected?: Kind,
): Promise<TakenFile> {
  const { bucket, transformer, workspaceId } = intake;
  const writer = fileWriter(
    bucket,
    workspaceId,
    id,
    expected === "video" ? maxVideoBytes : maxApiUploadBytes,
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
  // A URL names the scanner to use. For a raw upload collect the prefix
  // across reads and refuse an unknown file before writing any part.
  const head = new Uint8Array(imageHeaderBytes);
  let kind = expected;
  let received = 0;
  let size: number;
  try {
    await feed(async (piece) => {
      if (!kind) {
        head.set(piece.subarray(0, head.length - received), received);
        if (received + piece.byteLength >= head.length) {
          kind = uploadKind(head);
        }
      }
      received += piece.byteLength;
      if (kind === "image" && received > maxImageBytes) {
        throw new FileRefused(
          `The image is larger than ${maxImageBytes / 1024 / 1024} MiB.`,
          413,
        );
      }
      if (!(await writer.write(piece)))
        throw new FileRefused(uploadTooLarge, 413);
    });
    if (received === 0) {
      throw new FileRefused("The body is empty. Send an image or a video.");
    }
    if (!kind) throw new FileRefused(unknownFile);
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
  if (intake.signal.aborted) throw interrupted();
  const outcome = await readIn(
    bucket,
    transformer,
    workspaceId,
    id,
    size,
    kind,
  );
  if ("error" in outcome) {
    // HEIC and AVIF also begin with ftyp. Only a URL promised a video.
    if (
      !expected &&
      (outcome.code === "not_a_video" || outcome.code === "not_an_image")
    ) {
      throw new FileRefused(unknownFile);
    }
    throw new FileRefused(outcome.error);
  }
  // No row needs the raw file. Remove it while the intake record
  // still covers a failed deletion, even if the workspace never replies.
  await bucket.delete(mediaKeys(workspaceId, id).upload);
  return { id, facts: outcome.facts };
}

/** Which reservations can be forgotten, and which need the alarm. */
export async function dropFiles(intake: Intake, ids: string[]) {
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
        "An API upload could not be deleted",
        { workspaceId, mediaId: id },
        error,
      );
    }
  }
  return { cleaned, retry };
}

type Address = { field: string; url: string; id: string; kind: Kind };

/** A definitive refusal safe to keep under the key of a post or edit. */
export class AddressRefused extends InvalidField {}

/**
 * Replace each URL in the parsed request with the ID it will get. Only
 * the route needs the URLs. The fingerprint uses the original JSON and
 * the workspace gets IDs, even for an address with a signature.
 */
export function addressesOf(
  body: CreatePostRequest | UpdatePostRequest,
  now: Date,
) {
  const found = new Map<string, Address>();
  let weight = 0;
  const look = (base: string, assets: AssetInput[] | undefined) => {
    assets?.forEach((asset, index) => {
      const kind = "video" in asset ? "video" : "image";
      const file = "video" in asset ? asset.video : asset.image;
      const { url } = file;
      if (url === undefined) return;
      const field = `${base}.${index}.${kind}.url`;
      // Count the initial request as fetchAsset sends it, including
      // the query but without the fragment. Leave invalid addresses
      // for checkAddresses, after the replay check.
      const initial = askableUrl(url) ?? url;
      let address = found.get(initial);
      if (address && address.kind !== kind) {
        throw new InvalidField(
          field,
          `${field}: The same address cannot name both an image and a video.`,
        );
      }
      if (!address) {
        weight += assetWeight(kind);
        if (
          found.size === assetLimits.perRequest ||
          weight > uploadRequestsPerMinute
        ) {
          throw new InvalidField(
            field,
            `${field}: A request can name up to ${assetLimits.perRequest} addresses within one minute's upload allowance. Upload the other files first and use their IDs.`,
          );
        }
        address = { field, url, kind, id: uuidv7(now) };
        found.set(initial, address);
      }
      delete file.url;
      file.mediaId = address.id;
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
  return { addresses: [...found.values()], weight };
}

/** Refuse the whole request before charging or fetching any file. */
export function checkAddresses(
  addresses: readonly Address[],
  ownHosts: readonly string[],
): void {
  for (const { url, field } of addresses) {
    if (askableUrl(url, ownHosts) === null) {
      throw new AddressRefused(
        field,
        `${field}: pigy fetches a file only at an HTTPS address of a public host, without a port.`,
      );
    }
  }
}

/**
 * Fetches the files of a post by their addresses, with `fetch`,
 * and takes each in. An address that is named twice is fetched once, and
 * the two name one file. Throws an `InvalidField` for the first that
 * could not be fetched or verified, and keeps nothing then: a request
 * is carried out as a whole or not at all. `ownHosts` are never asked.
 */
export async function takeAddresses(
  intake: Intake,
  fetch: Fetch,
  addresses: Address[],
  timeoutMs: number | undefined,
  ownHosts: readonly string[],
): Promise<TakenFile[]> {
  const files: TakenFile[] = [];
  let refusal: HTTPException | undefined;
  let failure: { error: unknown } | undefined;
  const fetchOne = async ({ url, field, id, kind }: Address) => {
    try {
      const video = kind === "video";
      const file = await takeFile(
        intake,
        id,
        (write) =>
          fetchAsset(
            fetch,
            url,
            {
              hops: assetLimits.hops,
              timeoutMs:
                timeoutMs ??
                (video ? assetLimits.videoTimeoutMs : assetLimits.timeoutMs),
              maxBytes: video ? maxVideoBytes : maxImageBytes,
            },
            write,
            {
              kind,
              ownHosts,
              signal: intake.signal,
            },
          ).then(() => {}),
        kind,
      );
      files.push(file);
    } catch (error) {
      if (intake.signal.aborted && error === intake.signal.reason) return;
      if (
        error instanceof AssetRefused &&
        error.cause instanceof WorldHostMissing
      ) {
        // An address of the internet, which a sandbox does not reach.
        refusal ??= new AddressRefused(
          field,
          `${field}: A sandbox fetches files only from its simulated web. Try ${kind === "video" ? sandboxVideo : sandboxImage}.`,
        );
      } else if (error instanceof FileRefused && error.status === 408) {
        // The alarm claimed the reservation while the file was arriving.
        refusal = new HTTPException(408, { message: error.message });
      } else if (error instanceof AssetRefused && error.retryable) {
        refusal ??= new InvalidField(field, `${field}: ${error.message}`);
      } else if (
        error instanceof AssetRefused ||
        error instanceof FileRefused
      ) {
        refusal ??= new AddressRefused(field, `${field}: ${error.message}`);
      } else {
        failure ??= { error };
      }
    }
  };
  // Each video scanner alone can hold a 16 MiB movie header. Finish
  // one video at a time before starting the concurrent image writers.
  for (const address of addresses) {
    if (refusal || failure || intake.signal.aborted) break;
    if (address.kind === "video") await fetchOne(address);
  }
  const waiting = addresses.filter(({ kind }) => kind === "image").values();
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
  return files;
}
