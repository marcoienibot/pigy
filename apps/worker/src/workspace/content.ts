import {
  type ContentImage,
  type ContentVideo,
  inReadingOrder,
  type PostContent,
  partsFor,
} from "@pigy/core";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { contentImageId } from "../media/keys.ts";
import { findRows, readRow } from "./synced.ts";

/**
 * What the account of the target `targetId` gets of the post `postId`:
 * the text that was written for it, or the post's own, part by part, each
 * with its images or its video. A delivery publishes it, and the public API checks it
 * with `validateContent` before a post goes out, as the editor checks
 * what it shows: one content, so that the two cannot judge different
 * things.
 */
export function contentFor(
  db: DrizzleSqliteDODatabase,
  postId: string,
  targetId: string,
): PostContent {
  return {
    parts: partsFor(findRows(db, "post_part", "postId", postId), targetId).map(
      ({ id, text }) => {
        const { images, video } = mediaOf(db, id);
        // Each left out for a part without any, so that a post without
        // them is what it was before pigy had them.
        return {
          text,
          ...(images.length > 0 && { media: images }),
          ...(video && { video }),
        };
      },
    ),
  };
}

/**
 * The images of the part `partId` as a delivery publishes them, in the
 * order they are shown in, and its video: each as the workspace keeps it,
 * with what says so if it cannot be published as things are.
 * `validateContent` goes by that, and a delivery makes a smaller image
 * where its network needs one. Nothing is made of a video.
 *
 * A part has one video and nothing besides, which the mutators see to.
 * Were it otherwise, the first video is the part's and the content says
 * the rest as images: `validateContent` refuses a part with both, and
 * names the video.
 */
function mediaOf(
  db: DrizzleSqliteDODatabase,
  partId: string,
): { images: ContentImage[]; video: ContentVideo | null } {
  const images: ContentImage[] = [];
  let video: ContentVideo | null = null;
  for (const { mediaId, alt } of inReadingOrder(
    findRows(db, "part_media", "partId", partId),
  )) {
    const row = readRow(db, "media", mediaId);
    const missing =
      !row || row.originalGoneAt !== null
        ? "gone"
        : row.status === "ready"
          ? undefined
          : row.status;
    const id = contentImageId(mediaId, "original");
    if (row?.kind === "video" && !video) {
      video = {
        id,
        type: row.type === "video/quicktime" ? row.type : "video/mp4",
        size: row.size,
        width: row.width,
        height: row.height,
        // A row that is not ready says what the device read, which is
        // all that is known until the server has read it again.
        duration: row.duration ?? 1,
        frameRate: row.frameRate,
        videoCodec: row.videoCodec ?? "h264",
        audioCodec: row.audioCodec,
        alt,
        ...(missing && { missing }),
      };
      continue;
    }
    images.push({
      id,
      // Of a row that is gone nothing is known: it is never published,
      // and these only have to be an image's.
      type:
        row && !row.type.startsWith("video/")
          ? (row.type as ContentImage["type"])
          : "image/jpeg",
      size: row?.size ?? 1,
      width: row?.width ?? 1,
      height: row?.height ?? 1,
      ...(row?.animated && { animated: true }),
      alt,
      ...(missing && { missing }),
    });
  }
  return { images, video };
}
