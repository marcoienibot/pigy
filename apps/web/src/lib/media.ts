import {
  type AttachedMedia,
  blobBytes,
  type ContentImage,
  type ContentVideo,
  chunksOf,
  contentImage,
  contentVideo,
  type ImageFacts,
  ImageRefused,
  imageHeaderBytes,
  imageTypeOf,
  imageTypes,
  inReadingOrder,
  type Limits,
  type MutatorArgs,
  type MutatorName,
  maxImageBytes,
  maxImagesPerPart,
  maxMovieBytes,
  maxVideoBytes,
  mediaFilePath,
  mediaLimitsOf,
  type Row,
  mediaRowLimits as rowLimits,
  scanImage,
  scanVideo,
  type Tables,
  uuidv7,
  type VideoFacts,
  VideoRefused,
  variantFor,
  videoLimitsOf,
  videoTypes,
} from "@pigy/core";
import { useEffect, useState } from "react";
import { fetchImage, unanswered, uploadRequest } from "@/lib/api";
import { networkInfo } from "@/lib/networks";
import { indexedDbFiles } from "@/lib/upload-files";
import { type RowState, Uploads } from "@/lib/uploads";
import { useOnReconnect } from "@/sync/react";
import { openStore } from "@/sync/workspace-sync";

/**
 * The images and the videos of the parts of a post, as a screen shows
 * them: what the synced tables `media` and `part_media` say, and what the
 * editor does with a file. SYNC.md, "Images", has the rows. A part has
 * images, or one video and nothing else.
 */

/** In the editor, `id` names the row of `part_media` that attaches the file. */
export type PartImage = AttachedMedia;

/** Whether `image` is the video of its part. */
export const isVideo = (image: PartImage) => image.media?.kind === "video";

/** The attachments of each part, either images in order or one video. */
export type PartImages = ReadonlyMap<string, readonly PartImage[]>;

const none: readonly PartImage[] = [];

// The list that was made for each part the last time, with the rows that
// it was made of: a part whose images have not changed keeps its list,
// so that the field of the part does not render for a key in another.
const lists = new Map<
  string,
  { rows: readonly unknown[]; images: readonly PartImage[] }
>();

// What was made last, with the two tables that it was made of. Every
// screen and every field asks with every change of the copy, most of
// which change neither table.
let last:
  | {
      media: Tables["media"];
      attached: Tables["part_media"];
      images: PartImages;
    }
  | undefined;

export function selectPartImages(tables: Tables): PartImages {
  // A table is never changed: one that has changed is another object.
  if (last?.media === tables.media && last.attached === tables.part_media) {
    return last.images;
  }
  const byPart = new Map<string, Row<"part_media">[]>();
  for (const attached of tables.part_media.values()) {
    const ofPart = byPart.get(attached.partId);
    if (ofPart) ofPart.push(attached);
    else byPart.set(attached.partId, [attached]);
  }
  const all = new Map<string, readonly PartImage[]>();
  for (const [partId, attached] of byPart) {
    const ordered = inReadingOrder(attached);
    // A row that has not changed is the same object in every view.
    const rows = ordered.flatMap((row) => [row, tables.media.get(row.mediaId)]);
    const before = lists.get(partId);
    if (
      before &&
      before.rows.length === rows.length &&
      before.rows.every((row, index) => row === rows[index])
    ) {
      all.set(partId, before.images);
      continue;
    }
    const images = ordered.map(({ id, alt, mediaId }) => ({
      id,
      alt,
      media: tables.media.get(mediaId),
    }));
    lists.set(partId, { rows, images });
    all.set(partId, images);
  }
  // The lists of parts that are gone, or have no image left, go too.
  for (const partId of lists.keys()) {
    if (!all.has(partId)) lists.delete(partId);
  }
  last = { media: tables.media, attached: tables.part_media, images: all };
  return all;
}

/**
 * The images and the video of every part as `validateContent` judges
 * them, by the ID of the part: what `compose` of lib/publish.ts takes.
 */
export function contentImagesOf(
  images: PartImages,
): ReadonlyMap<string, readonly (ContentImage | ContentVideo)[]> {
  return new Map(
    [...images].map(([partId, ofPart]) => [
      partId,
      ofPart.map((image) =>
        isVideo(image) ? contentVideo(image) : contentImage(image),
      ),
    ]),
  );
}

/** The images or video attached to `partId`, including pending uploads. */
export const imagesOf = (images: PartImages, partId: string) =>
  images.get(partId) ?? none;

/** The IDs of the images of the workspace that are on their way. */
export function selectUploading(tables: Tables): string {
  // As one text, which is the same from one change of the copy to the
  // next unless an upload has begun or ended.
  return [...tables.media.values()]
    .filter(({ status }) => status === "uploading")
    .map(({ id }) => id)
    .sort()
    .join(" ");
}

/** The IDs of every image of the workspace, as one text: see `selectUploading`. */
export function selectMediaIds(tables: Tables): string {
  return [...tables.media.keys()].sort().join(" ");
}

/**
 * What the editor says under the images of a part besides what an
 * account would refuse: reminders, and what a network will make of the
 * images, none of which keeps the post from going out.
 *
 * `limits` are those of the accounts that get the text, and `hasLink`
 * says whether the text of the part has a link. `post` is about the
 * whole text, for a network that makes one post of the parts, as
 * LinkedIn does: how many parts it has, and whether such a network
 * shows the card of a link of it, which may be in another part.
 */
export function imageNotes(
  images: readonly PartImage[],
  limits: readonly Limits[],
  hasLink: boolean,
  post: { parts: number; joinedCard: boolean } = {
    parts: 1,
    joinedCard: false,
  },
): string[] {
  if (images.length === 0) return [];
  const notes: string[] = [];
  const names = (networks: Limits["network"][]) =>
    [...new Set(networks)]
      .sort()
      .map((network) => networkInfo[network].label)
      .join(" and ");
  // A network that shows the card of a link only if it is sent one is
  // sent the images or the video in its place: a post has one or the
  // other. For LinkedIn the link may be in another part.
  const video = images.find(isVideo);
  const noCard = limits
    .map(({ network }) => network)
    .filter(
      (network) =>
        (network === "bluesky" && hasLink) ||
        (network === "linkedin" && (hasLink || post.joinedCard)),
    );
  if (video) {
    // Nothing is made of a video for a network: what one takes, it takes
    // as it is, and what it does not, it refuses, which `compose` says.
    if (video.alt.trim() === "") {
      notes.push(
        "The video has no description. People who use a screen reader hear nothing of it.",
      );
    }
    if (limits.some(({ network }) => network === "threads")) {
      notes.push(
        "Threads needs a video exported with fast start and no edit lists, and sound in mono or stereo at 48 kHz or less. pigy checks this before publishing.",
      );
    }
    const omits = limits.filter(
      (of) => videoLimitsOf(of).maxAltLength === null,
    );
    if (video.alt && omits.length) {
      notes.push(
        `${names(omits.map(({ network }) => network))} does not receive the video description. Include it in the post text if needed.`,
      );
    }
    if (
      post.parts > 1 &&
      limits.some(({ network }) => network === "linkedin")
    ) {
      notes.push(
        "LinkedIn joins the parts into one post with room for one video and no images.",
      );
    }
    if (noCard.length > 0) {
      notes.push(
        `An attached video replaces the link card on ${names(noCard)}.`,
      );
    }
    return notes;
  }
  const undescribed = images.filter(({ alt }) => alt.trim() === "").length;
  if (undescribed > 0) {
    notes.push(
      images.length === 1
        ? "The image has no description. People who use a screen reader hear nothing of it."
        : `${undescribed === images.length ? "The images have" : undescribed === 1 ? "One image has" : `${undescribed} images have`} no description. People who use a screen reader hear nothing of ${undescribed === 1 ? "it" : "them"}.`,
    );
  }
  const joined = limits
    .map(({ network }) => network)
    .filter((network) => networkInfo[network].thread === "joined");
  if (post.parts > 1 && joined.length > 0) {
    notes.push(
      `${names(joined)} ${new Set(joined).size === 1 ? "gets" : "get"} the parts as one post, with these images and those of the other parts together.`,
    );
  }
  if (noCard.length > 0) {
    notes.push(`Attached images replace the link card on ${names(noCard)}.`);
  }
  const still = limits.filter((of) =>
    images.some(
      (image) =>
        image.media?.animated &&
        variantFor(mediaLimitsOf(of), contentImage(image)) !== null &&
        !mediaLimitsOf(of).animated,
    ),
  );
  if (still.length > 0) {
    notes.push(
      `An image that moves is a still picture on ${names(still.map(({ network }) => network))}.`,
    );
  }
  const smaller = limits.filter((of) =>
    images.some(
      (image) =>
        image.media &&
        !image.media.animated &&
        variantFor(mediaLimitsOf(of), contentImage(image)) !== null,
    ),
  );
  if (smaller.length > 0) {
    notes.push(
      `pigy makes a smaller image for ${names(smaller.map(({ network }) => network))}, which ${new Set(smaller.map(({ network }) => network)).size === 1 ? "takes" : "take"} less than this one has.`,
    );
  }
  return notes;
}

/**
 * What a file is, as the device reads it, or why pigy does not take it:
 * an image, or else a video. What the device says the file is decides
 * nothing: the bytes are read, as the server reads them again.
 */
export async function readFile(
  file: Blob,
): Promise<
  | { facts: ImageFacts }
  | { video: VideoFacts; soundOff: boolean }
  | { refused: string }
> {
  const image = await readImage(file);
  if (!("refused" in image) || image.refused !== notAnImage) return image;
  return readVideo(file);
}

const notAnImage = "is not a JPEG, PNG, WebP or GIF image";

async function readImage(
  file: Blob,
): Promise<{ facts: ImageFacts } | { refused: string }> {
  try {
    if (file.size > maxImageBytes) {
      // A video can be much larger. Read just enough to recognise an
      // image before giving its size limit, regardless of the file name.
      const head = await file.slice(0, imageHeaderBytes).arrayBuffer();
      return {
        refused: imageTypeOf(new Uint8Array(head))
          ? `is larger than ${maxImageBytes / 1024 / 1024} MB, which is the most that pigy takes of an image`
          : notAnImage,
      };
    }
    return { facts: await scanImage(chunksOf(file.stream())) };
  } catch (error) {
    // The browser could not read it: the file was moved or changed on
    // the disk since it was chosen. The other files are read all the
    // same.
    if (!(error instanceof ImageRefused))
      return { refused: "could not be read" };
    switch (error.code) {
      case "not_an_image":
        return { refused: notAnImage };
      case "damaged":
        return { refused: "is damaged: it is not a complete image" };
      case "too_many_pixels":
        return { refused: "has more pixels than pigy takes" };
      case "too_large":
        return { refused: "is larger than pigy takes" };
    }
  }
}

async function readVideo(
  file: Blob,
): Promise<{ video: VideoFacts; soundOff: boolean } | { refused: string }> {
  try {
    // A video is read where its boxes are, and never whole: it can be
    // hundreds of megabytes.
    const { facts, soundOff } = await scanVideo(blobBytes(file));
    return { video: facts, soundOff };
  } catch (error) {
    if (!(error instanceof VideoRefused)) {
      return { refused: "could not be read" };
    }
    switch (error.code) {
      case "not_a_video":
        return { refused: `${notAnImage}, or an MP4 or QuickTime video` };
      case "header_too_large":
        return {
          refused: `has a video header larger than the ${maxMovieBytes / 1024 / 1024} MB that pigy reads`,
        };
      case "too_large":
        return {
          refused: `is larger than ${maxVideoBytes / 1024 / 1024} MB, which is the most that pigy takes of a video`,
        };
      case "damaged":
      case "unsupported": {
        // The words of the reader, which say what it found, without the
        // subject that the name of the file takes.
        const [, reason = ""] = /: (.*)\.$/.exec(error.message) ?? [];
        return {
          refused:
            error.code === "damaged"
              ? `is damaged: it is not a complete video${reason && ` (${reason})`}`
              : `is a video that pigy does not take${reason && `: ${reason}`}`,
        };
      }
    }
  }
}

/** The types of file that the picker of the device offers. */
export const acceptedTypes = [...imageTypes, ...videoTypes].join(",");

type Mutate = <Name extends MutatorName>(
  name: Name,
  args: MutatorArgs<Name>,
) => void;

/** A checked file. A share can show it before making any change. */
export type CheckedFile = {
  file: File;
  facts: ImageFacts | VideoFacts;
  /** What the person should know of it, though it is taken. */
  warning?: string;
};

/**
 * Check the files in order, for the editor and the share screen. The
 * first accepted file decides whether this part takes images or a video.
 * Resolves with why each of the others was not taken.
 */
export async function checkFiles(
  files: readonly File[],
  has: readonly PartImage[],
  accept: (file: CheckedFile) => void | Promise<void>,
): Promise<string[]> {
  const refusals: string[] = [];
  let images = has.filter((image) => !isVideo(image)).length;
  let video = has.some(isVideo);
  for (const file of files) {
    const name = file.name || "The file";
    if (video) {
      refusals.push(`${name} was not added. This part already has a video.`);
      continue;
    }
    if (images >= maxImagesPerPart) {
      refusals.push(
        `${name} was not added: a part has ${maxImagesPerPart} images at most.`,
      );
      continue;
    }
    const read = await readFile(file);
    if ("refused" in read) {
      refusals.push(`${name} ${read.refused}.`);
      continue;
    }
    if ("video" in read) {
      if (images > 0) {
        refusals.push(
          `${name} was not added: a part with images has no video. Put the video into a part of its own.`,
        );
        continue;
      }
      video = true;
      // Nothing is taken out of the file: in some the mark is wrong. Who
      // muted a clip has no reason to expect that its sound goes along.
      const warning = `The sound of ${file.name || "the video"} is switched off but still in the file. A network may play it. To post it silent, export it without sound.`;
      await accept({
        file,
        facts: read.video,
        ...(read.soundOff ? { warning } : {}),
      });
    } else {
      images += 1;
      await accept({ file, facts: read.facts });
    }
  }
  return refusals;
}

/** Attach a file from the editor or the upload store of a saved share. */
export function attachCheckedFile(
  { file, facts }: CheckedFile,
  partId: string,
  mediaId: string,
  mutate: Mutate,
): void {
  const name = file.name.slice(0, rowLimits.nameLength);
  if ("duration" in facts) {
    mutate("media.create", { id: mediaId, kind: "video", name, ...facts });
  } else {
    // The device sends the original. The cleaned copy can be smaller.
    mutate("media.create", { id: mediaId, name, ...facts, size: file.size });
  }
  mutate("media.attach", { id: uuidv7(new Date()), partId, mediaId, alt: "" });
}

/**
 * Checks files and puts those that are taken into a part. `warn` is called
 * as soon as a file is in the part, and does not wait until it is stored:
 * that takes a while for a long video.
 */
export function attachFiles(
  files: readonly File[],
  partId: string,
  has: readonly PartImage[],
  workspaceId: string,
  mutate: Mutate,
  uploads: Uploads,
  warn: (warning: string) => void,
): Promise<string[]> {
  return checkFiles(files, has, (checked) => {
    const mediaId = uuidv7(new Date());
    attachCheckedFile(checked, partId, mediaId, mutate);
    if (checked.warning) warn(checked.warning);
    return uploads.add(workspaceId, mediaId, checked.file);
  });
}

/**
 * Puts the images `images` into the part `partId` again, in their order:
 * for an Undo that brings a part or a draft back, and for the text of
 * an account, which begins with the images of the post's.
 */
export function attachAgain(
  mutate: Mutate,
  partId: string,
  images: readonly PartImage[],
): void {
  for (const { alt, media } of images) {
    // An image whose row is gone has nothing to come back.
    if (!media) continue;
    mutate("media.attach", {
      id: uuidv7(new Date()),
      partId,
      mediaId: media.id,
      alt,
    });
  }
}

/** Whether pigy still has the file of `image`, to put it into a part. */
export const isKept = ({ media }: PartImage) =>
  media !== undefined && media.originalGoneAt === null;

/**
 * Puts `image`, which was taken out of the part `partId`, back into it:
 * with its description, and after those of the images `before` it that
 * the part still has. An image that is still uploading goes on with its
 * upload, which belongs to the image and not to the part. It comes back
 * under the ID that it was attached with, which is what tells it from
 * another one of the part with the same file: a post that was made with
 * the public API can have two.
 *
 * Returns why the image cannot come back, for people, or null. The part
 * may have changed since, or the draft may have gone out, and the server
 * would refuse the image then.
 */
export function putBack(
  mutate: Mutate,
  tables: Tables,
  partId: string,
  image: PartImage,
  before: readonly PartImage[],
): string | null {
  const part = tables.post_part.get(partId);
  if (!part) return "The part that it was in is gone.";
  if (tables.post.get(part.postId)?.status !== "draft") {
    return "The post is no longer a draft.";
  }
  const { id, alt } = image;
  const media = image.media && tables.media.get(image.media.id);
  if (!media || media.originalGoneAt !== null) {
    return "pigy no longer has the file.";
  }
  const now = imagesOf(selectPartImages(tables), partId);
  // Back already: a second click on a notice that is on its way out.
  if (now.some(({ id }) => id === image.id)) return null;
  if (now.some(isVideo) || (isVideo(image) && now.length > 0)) {
    return "A video must be the only attachment of its part.";
  }
  if (now.length >= maxImagesPerPart) {
    return `A part has ${maxImagesPerPart} images at most.`;
  }
  mutate("media.attach", { id, partId, mediaId: media.id, alt });
  const after = now.findLast((one) => before.some(({ id }) => id === one.id));
  // It is the last one now.
  if (after !== now.at(-1)) {
    mutate("media.move", { id, afterId: after?.id ?? null });
  }
  return null;
}

const uploadsOf = new Map<string, Uploads>();

/** The uploads of this tab for the person `userId`. */
export function uploadsFor(userId: string): Uploads {
  let uploads = uploadsOf.get(userId);
  if (!uploads) {
    uploads = new Uploads({
      api: uploadRequest,
      files: indexedDbFiles(userId),
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      // Not in every browser: without them, every tab uploads what the
      // device keeps, as before there were several tabs.
      locks: typeof navigator === "undefined" ? undefined : navigator.locks,
      rowOf: (workspaceId, mediaId, told) => {
        const store = openStore(userId, workspaceId);
        // A tab that does not sync the workspace cannot tell: the upload
        // asks, and asks again after a 404.
        if (!store) {
          told("sent");
          return () => {};
        }
        const makesRow = ({ name, args }: { name: string; args: unknown }) =>
          name === "media.create" &&
          (args as { id?: unknown } | null)?.id === mediaId;
        const look = () => {
          let row: RowState = "sent";
          if (store.holdsUnconfirmed(makesRow)) {
            row =
              store.getState().connection === "offline" ? "offline" : "waiting";
          }
          told(row);
        };
        const stop = store.subscribe(look);
        look();
        return stop;
      },
    });
    uploadsOf.set(userId, uploads);
  }
  return uploads;
}

/**
 * The pictures that the tab has fetched, by the address of each, the ones
 * asked for last at the end. In the memory of the page and nowhere else:
 * an image of a workspace is somebody's, and the service worker keeps
 * none. Each holds its bytes for as long as its address exists, so the
 * ones asked for longest ago go when they come to more than
 * `fetchedBytes`, with their addresses: a picture that is on screen stays
 * drawn, and is fetched again if it is drawn anew.
 */
const fetched = new Map<string, { url: Promise<string>; size: number }>();

/** The most bytes of pictures that a tab keeps fetched: 64 MiB. */
export const fetchedBytes = 64 * 1024 * 1024;

/** Lets go of the pictures asked for longest ago, beyond `fetchedBytes`. */
function forgetFetched(keep: string): void {
  let total = 0;
  for (const { size } of fetched.values()) total += size;
  for (const [path, { url, size }] of fetched) {
    if (total <= fetchedBytes) return;
    if (path === keep) continue;
    fetched.delete(path);
    total -= size;
    void url.then((address) => URL.revokeObjectURL(address)).catch(() => {});
  }
}

/** An address of the picture at `path`, fetched once and kept while used. */
export function fetchedUrl(path: string): Promise<string> {
  const found = fetched.get(path);
  if (found) {
    // Asked for again: the last to go.
    fetched.delete(path);
    fetched.set(path, found);
    return found.url;
  }
  const entry = { url: Promise.resolve(""), size: 0 };
  entry.url = fetchImage(path).then((blob) => {
    entry.size = blob.size;
    const address = URL.createObjectURL(blob);
    forgetFetched(path);
    return address;
  });
  fetched.set(path, entry);
  // One that failed is asked for again the next time.
  entry.url.catch(() => {
    if (fetched.get(path) === entry) fetched.delete(path);
  });
  return entry.url;
}

/** The address to ask for when the workspace has a small picture. */
export function thumbnailPath(workspaceId: string, mediaId: string): string {
  return mediaFilePath(workspaceId, mediaId, "thumbnail");
}

/**
 * The address in memory of a picture on the page. A request that got
 * no answer is made once more when the connection comes back. An answer,
 * even a 404, ends the wait, as does leaving the page.
 */
export function usePicture(path: string | undefined): string | undefined {
  const [picture, setPicture] = useState<{ path: string; src: string }>();
  const onReconnect = useOnReconnect();
  useEffect(() => {
    if (!path) return;
    let shown = true;
    let pending = false;
    let again = false;
    const ask = () => {
      // The old request can still be on its way when sync recovers.
      // Remember the return in case it fails, without asking in parallel.
      if (pending) {
        again = true;
        return;
      }
      pending = true;
      again = false;
      fetchedUrl(path).then(
        (src) => {
          stop();
          if (shown) setPicture({ path, src });
        },
        (error) => {
          pending = false;
          if (!shown || !unanswered(error)) stop();
          else if (again) ask();
        },
      );
    };
    const stop = onReconnect(ask);
    ask();
    return () => {
      shown = false;
      stop();
    };
  }, [path, onReconnect]);
  return picture?.path === path ? picture?.src : undefined;
}
