import { isVideoType } from "../media/video.ts";
import type { ContentImage, ContentVideo } from "../network/content.ts";
import type { Row } from "./tables.ts";

/** An attachment of a part, with the file as the workspace knows it. */
export type AttachedMedia = {
  /** The editor uses the attachment ID. A delivery uses the ID of the bytes. */
  id: string;
  alt: string;
  /** A part restored by Undo can refer to a file that has since gone. */
  media: Row<"media"> | undefined;
};

/** Why the file of `media` cannot go out as things are, if it cannot. */
const missingOf = (media: Row<"media"> | undefined) =>
  !media || media.originalGoneAt !== null
    ? "gone"
    : media.status === "ready"
      ? undefined
      : media.status;

/**
 * The editor and the Worker validate the same facts. When an attachment
 * outlives its row, the placeholder dimensions and type let validation
 * report a missing file. That file can never be published.
 */
export function contentImage({ id, alt, media }: AttachedMedia): ContentImage {
  const missing = missingOf(media);
  return {
    id,
    type: media && !isVideoType(media.type) ? media.type : "image/jpeg",
    size: media?.size ?? 1,
    width: media?.width ?? 1,
    height: media?.height ?? 1,
    ...(media?.animated && { animated: true }),
    alt,
    ...(missing && { missing }),
  };
}

/** The same for the video of a part. */
export function contentVideo({ id, alt, media }: AttachedMedia): ContentVideo {
  const missing = missingOf(media);
  return {
    id,
    type: media?.type === "video/quicktime" ? "video/quicktime" : "video/mp4",
    size: media?.size ?? 1,
    width: media?.width ?? 1,
    height: media?.height ?? 1,
    duration: media?.duration ?? 1,
    frameRate: media?.frameRate ?? null,
    videoCodec: media?.videoCodec ?? "h264",
    audioCodec: media?.audioCodec ?? null,
    alt,
    ...(missing && { missing }),
  };
}
