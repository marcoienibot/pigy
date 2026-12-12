import {
  idSchema,
  maxUploadChunks,
  maxWorkspaceMediaBytes,
  maxWorkspaceVideoBytes,
  uploadChunkBytes,
  uploadChunkRange,
  uploadChunks,
  uploadCompleteSchema,
  uploadStateSchema,
} from "@pigy/core";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { isLocal } from "../auth/config.ts";
import { requireUser } from "../auth/guards.ts";
import type { AppDependencies, AppEnv } from "../env.ts";
import { routeOf } from "../errors.ts";
import { log } from "../log.ts";
import { imagePolicy } from "../security-headers.ts";
import type { MediaUpload, WorkspaceIdentity } from "../workspace/store.ts";
import {
  beginUpload,
  finishUpload,
  mediaUploadOf,
  ownWorkspace,
  uploadedPart,
} from "../workspace/workspaces.ts";
import { forgetUpload, takeIn } from "./intake.ts";
import { mediaKeys } from "./keys.ts";
import { linkedImage, mediaLinkPath, mediaLinksWith } from "./links.ts";
import { imagesTransformer } from "./transform.ts";
import { countUploads } from "./uses.ts";

/**
 * The routes that the bytes of images travel through: up, in chunks, to a
 * row of `media` that the workspace has, and down, to the owner of the
 * workspace. @pigy/core has the protocol of an upload, in
 * src/media/upload.ts.
 *
 * The Worker talks to the bucket, and the object of the workspace keeps
 * the rows and what is known of an upload: no byte of an image crosses
 * into an object or out of one.
 *
 * Every byte of the bucket that leaves pigy leaves here: to whoever is
 * signed in as the owner of the workspace, and, at a link that pigy has
 * signed and that expires, to a network that fetches the images of a
 * post, links.ts. The bucket has no address of its own.
 */

/**
 * The headers that every image and every video is served with. `name` is
 * what a browser that saves it calls the file.
 */
function imageHeaders(file: R2Object, name: string): Headers {
  const type = file.httpMetadata?.contentType ?? "application/octet-stream";
  const extension =
    type === "video/quicktime" ? "mov" : type.slice(type.indexOf("/") + 1);
  return new Headers({
    // What the server found in the bytes when it took the image in, and
    // nothing that a browser may make something else of.
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
    // Shown where a page of pigy puts it, as a picture, and saved by a
    // browser that is sent to the address itself: never a page.
    "Content-Disposition": `attachment; filename="${name}.${extension}"`,
    "Content-Security-Policy": imagePolicy,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Length": String(file.size),
    "Cache-Control": "no-store",
  });
}

/**
 * The bytes that a request asks for of a file of `size` bytes with its
 * `Range` header: one range of bytes, as a `<video>` asks, or null for
 * the whole file, which is also the answer to a header that this does not
 * read, as one of several ranges. "unsatisfiable" for a range that begins
 * beyond the end. RFC 9110, section 14.
 */
export function rangeOf(
  header: string | undefined,
  size: number,
): { offset: number; length: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    // The last bytes of the file.
    const suffix = Number(last);
    if (suffix === 0) return "unsatisfiable";
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const offset = Number(first);
  if (offset >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (end < offset) return null;
  return { offset, length: end - offset + 1 };
}

export function mediaRoutes(dependencies: AppDependencies): Hono<AppEnv> {
  const { now, developmentCredentialKeys } = dependencies;
  const app = new Hono<AppEnv>();
  // Also refuses a request that changes something and does not come from
  // pigy's own pages.
  const signedIn = requireUser(dependencies);

  /** The workspace in the path, which has to be the caller's. */
  const workspaceOf = async (c: Context<AppEnv>) => {
    const workspace = await ownWorkspace(
      drizzle(c.env.DB),
      c.req.param("workspaceId") ?? "",
      c.var.auth.user.id,
    );
    if (!workspace) {
      throw new HTTPException(404, { message: "There is no such workspace" });
    }
    return workspace;
  };

  /** The ID of the image in the path. */
  const mediaIdOf = (c: Context<AppEnv>) => {
    const id = idSchema.safeParse(c.req.param("mediaId"));
    if (!id.success) {
      throw new HTTPException(404, { message: "There is no such image" });
    }
    return id.data;
  };

  /**
   * Counts a request of an upload for whoever makes it, and refuses the
   * one that is over what a person may make in a minute.
   */
  const counted = async (c: Context<AppEnv>) => {
    if (!(await countUploads(drizzle(c.env.DB), c.var.auth.user.id, now()))) {
      throw new HTTPException(429, {
        message:
          "Too many upload requests in one minute. The upload will resume in a moment.",
      });
    }
  };

  /** The upload of the image in the path, which has to be under way. */
  const uploadOf = async (
    c: Context<AppEnv>,
    workspace: WorkspaceIdentity,
    mediaId: string,
  ) => {
    const found = await mediaUploadOf(c.env.WORKSPACE, workspace, mediaId);
    // The row may be on its way still: the client asks again.
    if (!found) {
      throw new HTTPException(404, { message: "There is no such image" });
    }
    if (found.upload.status !== "uploading") {
      throw new HTTPException(409, {
        message: "This image is not being uploaded",
      });
    }
    return found;
  };

  const stateOf = (upload: MediaUpload) =>
    uploadStateSchema.parse({
      chunkBytes: uploadChunkBytes,
      received: upload.parts.map(({ partNumber }) => partNumber),
    });

  app.post(
    "/workspaces/:workspaceId/media/:mediaId/upload",
    signedIn,
    async (c) => {
      const workspace = await workspaceOf(c);
      const mediaId = mediaIdOf(c);
      await counted(c);
      const { upload, held } = await uploadOf(c, workspace, mediaId);
      if (upload.uploadId !== null) return c.json(stateOf(upload));
      // `held` counts this file too, with the others of its kind: images
      // and videos each have a limit of their own.
      const video = upload.kind === "video";
      if (held > (video ? maxWorkspaceVideoBytes : maxWorkspaceMediaBytes)) {
        const full = video
          ? "The workspace holds as many videos as it can. Delete drafts with videos that you no longer need, or wait: pigy lets go of the videos of a post 30 days after it was sent."
          : "The workspace holds as many images as it can. Delete drafts with images that you no longer need, or wait: pigy lets go of the images of a post 30 days after it was sent.";
        await finishUpload(c.env.WORKSPACE, workspace, mediaId, {
          error: full,
        });
        throw new HTTPException(413, { message: full });
      }
      const keys = mediaKeys(workspace.id, mediaId);
      const begun = await c.env.MEDIA.createMultipartUpload(keys.upload);
      const kept = await beginUpload(
        c.env.WORKSPACE,
        workspace,
        mediaId,
        begun.uploadId,
      );
      // Another request has begun the upload meanwhile, or the image has
      // ended: this upload is nobody's.
      if (kept?.uploadId !== begun.uploadId) await begun.abort();
      if (kept?.status !== "uploading") {
        throw new HTTPException(409, {
          message: "This image is not being uploaded",
        });
      }
      return c.json(stateOf(kept));
    },
  );

  app.put(
    "/workspaces/:workspaceId/media/:mediaId/upload/:number",
    signedIn,
    async (c) => {
      const workspace = await workspaceOf(c);
      const mediaId = mediaIdOf(c);
      await counted(c);
      const { upload } = await uploadOf(c, workspace, mediaId);
      const number = Number(c.req.param("number"));
      if (
        upload.uploadId === null ||
        !Number.isInteger(number) ||
        number < 1 ||
        number > Math.min(maxUploadChunks, uploadChunks(upload.size))
      ) {
        throw new HTTPException(400, {
          message: "The upload has no such chunk",
        });
      }
      // A chunk is exactly the bytes of its place in the file, whose
      // length the row says. So the file that the chunks make has that
      // length, and no request is read beyond what a chunk holds.
      const { start, end } = uploadChunkRange(upload.size, number);
      const length = end - start;
      if (Number(c.req.header("Content-Length")) !== length) {
        throw new HTTPException(400, {
          message: `Chunk ${number} of this image is ${length} bytes long`,
        });
      }
      // One chunk in memory, 5 MiB at most: the bucket wants to know the
      // length of what it is given, and this is where it is checked.
      const bytes = await c.req.arrayBuffer();
      if (bytes.byteLength !== length) {
        throw new HTTPException(400, {
          message: `Chunk ${number} of this image is ${length} bytes long`,
        });
      }
      const part = await c.env.MEDIA.resumeMultipartUpload(
        mediaKeys(workspace.id, mediaId).upload,
        upload.uploadId,
      ).uploadPart(number, bytes);
      const kept = await uploadedPart(
        c.env.WORKSPACE,
        workspace,
        mediaId,
        upload.uploadId,
        { partNumber: part.partNumber, etag: part.etag },
      );
      if (!kept) {
        throw new HTTPException(409, {
          message: "This image is not being uploaded",
        });
      }
      return c.json(stateOf(kept));
    },
  );

  app.post(
    "/workspaces/:workspaceId/media/:mediaId/upload/complete",
    signedIn,
    async (c) => {
      const workspace = await workspaceOf(c);
      const mediaId = mediaIdOf(c);
      // For the log, read while the request is at its route: the work
      // below goes on after the answer.
      const where = {
        route: routeOf(c),
        workspaceId: workspace.id,
        mediaId,
      };
      await counted(c);
      const found = await mediaUploadOf(c.env.WORKSPACE, workspace, mediaId);
      if (!found) {
        throw new HTTPException(404, { message: "There is no such image" });
      }
      const { upload } = found;
      // Completed before: the answer of that time was lost, and so may
      // have been what was to be deleted after it.
      const ended = (status: "ready" | "failed") => {
        c.executionCtx.waitUntil(
          forgetUpload(c.env.MEDIA, workspace.id, mediaId, status).catch(
            (error) => {
              log.error(
                "media",
                "What the bucket had of an upload that ended was not deleted",
                where,
                error,
              );
            },
          ),
        );
        return c.json(uploadCompleteSchema.parse({ status }));
      };
      if (upload.status !== "uploading") return ended(upload.status);
      const { uploadId } = upload;
      if (
        uploadId === null ||
        upload.parts.length !== uploadChunks(upload.size)
      ) {
        throw new HTTPException(409, {
          message: "Not every chunk of this image has arrived",
        });
      }
      // To its end also when the client leaves: the parts are put
      // together once, and nobody else would read the file. What the
      // bucket has of the upload is deleted only once the workspace has
      // been told how it ended: a try after a failure to tell it reads
      // the file again.
      const work = (async () => {
        const outcome = await takeIn(
          c.env.MEDIA,
          imagesTransformer(c.env.IMAGES),
          workspace.id,
          mediaId,
          { ...upload, uploadId },
        );
        const { status } = await finishUpload(
          c.env.WORKSPACE,
          workspace,
          mediaId,
          outcome,
          // An image has one upload, and it ends once.
          `upload/${mediaId}`,
        );
        // What the workspace has, and not what this completion found, is
        // how the upload ended, for what is deleted and for the answer: a
        // completion at the same time as this one may have told it first,
        // with another outcome, and this one was answered as that one.
        if (status === "uploading") {
          throw new Error("The workspace did not take how an upload ended");
        }
        // An image whose row is gone keeps nothing.
        const endedAs = status ?? "failed";
        await forgetUpload(c.env.MEDIA, workspace.id, mediaId, endedAs);
        return endedAs;
      })();
      c.executionCtx.waitUntil(
        work.catch((error) => {
          log.error("media", "An image was not taken in", where, error);
        }),
      );
      try {
        return c.json(uploadCompleteSchema.parse({ status: await work }));
      } catch (error) {
        // A completion at the same time as this one has ended the upload
        // meanwhile: this one says how.
        const now = await mediaUploadOf(c.env.WORKSPACE, workspace, mediaId);
        if (now && now.upload.status !== "uploading") {
          return ended(now.upload.status);
        }
        throw error;
      }
    },
  );

  app.get(
    "/workspaces/:workspaceId/media/:mediaId/:file{original|thumbnail}",
    signedIn,
    async (c) => {
      const workspace = await workspaceOf(c);
      const keys = mediaKeys(workspace.id, mediaIdOf(c));
      if (c.req.param("file") === "thumbnail") {
        const file = await c.env.MEDIA.get(keys.thumbnail);
        // A video has none.
        if (!file) {
          throw new HTTPException(404, { message: "There is no such image" });
        }
        return new Response(file.body, {
          headers: imageHeaders(file, "image"),
        });
      }
      // In ranges where it is asked for so, which is how a `<video>`
      // plays a file that it does not fetch whole: the page plays a video
      // from this address, with the cookie of the session, and holds no
      // more of it than the browser asks for. An image is served the same
      // way, and is fetched whole by the page.
      const found = await c.env.MEDIA.head(keys.original);
      if (!found) {
        throw new HTTPException(404, { message: "There is no such image" });
      }
      const name = found.httpMetadata?.contentType?.startsWith("video/")
        ? "video"
        : "image";
      const range = rangeOf(c.req.header("Range"), found.size);
      if (range === "unsatisfiable") {
        const headers = imageHeaders(found, name);
        headers.delete("Content-Length");
        headers.set("Content-Range", `bytes */${found.size}`);
        return new Response(null, { status: 416, headers });
      }
      const file = await c.env.MEDIA.get(keys.original, range ? { range } : {});
      if (!file) {
        throw new HTTPException(404, { message: "There is no such image" });
      }
      const headers = imageHeaders(file, name);
      headers.set("Accept-Ranges", "bytes");
      if (!range) return new Response(file.body, { headers });
      headers.set("Content-Length", String(range.length));
      headers.set(
        "Content-Range",
        `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`,
      );
      return new Response(file.body, { status: 206, headers });
    },
  );

  // For a network that fetches an image of a post: no session, and the
  // one image that the link was signed for. Whatever is wrong with a
  // link, the answer is the same.
  app.get(`${mediaLinkPath.slice("/api".length)}/*`, async (c) => {
    const url = new URL(c.req.url);
    const links = mediaLinksWith(
      c.env,
      isLocal(url.origin) ? developmentCredentialKeys : undefined,
    );
    const file = await linkedImage(c.env.MEDIA, links, url, now());
    if (!file) {
      throw new HTTPException(404, { message: "There is nothing here" });
    }
    const headers = imageHeaders(file, "image");
    // Fetched by a network, from another origin.
    headers.delete("Cross-Origin-Resource-Policy");
    return new Response(file.body, { headers });
  });

  return app;
}
