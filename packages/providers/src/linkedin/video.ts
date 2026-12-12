import type { Clock, ContentVideo, Fetch } from "@pigy/core";
import { z } from "zod";
import { ProviderError, understanding } from "../errors.ts";
import { send, streamed } from "../http.ts";
import type { MediaSource } from "../provider.ts";
import { retryableFailure } from "./retry.ts";

// LinkedIn Videos API. The documented 4 MiB ranges take at most 120
// requests for the largest video. Accept other splits within these bounds.
const maxParts = 128;
const partBytes = 4 * 1024 * 1024;

export const videoUrn = z
  .string()
  .max(256)
  .regex(/^urn:li:video:[A-Za-z0-9_-]+$/);

const initialization = z.object({
  value: z.object({
    video: videoUrn,
    uploadToken: z.string().max(4096),
    uploadUrlsExpireAt: z.number().int().positive().optional(),
    uploadInstructions: z
      .array(
        z.object({
          uploadUrl: z.string().max(8192),
          firstByte: z.number().int().nonnegative(),
          lastByte: z.number().int().nonnegative(),
        }),
      )
      .min(1)
      .max(maxParts),
  }),
});

const understood = understanding(
  () => "LinkedIn gave pigy invalid video upload instructions.",
);

/** Check the whole plan before reading a byte. Never follow a redirect. */
function instructions(
  value: z.infer<typeof initialization>["value"],
  size: number,
  token: string,
) {
  const { video, uploadToken, uploadInstructions } = value;
  const invalid = () =>
    new ProviderError(
      "fail",
      "LinkedIn gave pigy invalid video upload instructions.",
    );
  if (video.includes(token) || (uploadToken && video.includes(uploadToken)))
    throw invalid();
  const addresses = new Set<string>();
  const ranges = [];
  let next = 0;
  for (const { firstByte, lastByte, uploadUrl } of uploadInstructions) {
    const length = lastByte - firstByte + 1;
    // The Videos API example names bytes 0..4194303 for a 1055736-byte
    // file. Only a full, aligned final chunk may extend beyond EOF.
    const fullChunk = firstByte % partBytes === 0 && length === partBytes;
    if (
      firstByte !== next ||
      firstByte >= size ||
      length <= 0 ||
      length > partBytes ||
      (lastByte >= size && !fullChunk)
    )
      throw invalid();
    next = Math.min(size, lastByte + 1);
    let url: URL;
    try {
      url = new URL(uploadUrl);
    } catch {
      throw invalid();
    }
    if (!isUploadAddress(url) || addresses.has(url.href)) throw invalid();
    for (const secret of url.searchParams.values()) {
      if (secret.length >= 8 && video.includes(secret)) throw invalid();
    }
    addresses.add(url.href);
    ranges.push({
      uploadUrl: url.href,
      offset: firstByte,
      length: next - firstByte,
    });
  }
  if (next !== size) throw invalid();
  return ranges;
}

export function isUploadAddress(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.host === "www.linkedin.com" || url.host === "api.linkedin.com")
  );
}

/** Upload credentials, signed URLs and ETags live for this call alone.
 * A repeat starts over. Only the public video URN may leave this step. */
export async function uploadVideo(
  video: ContentVideo,
  media: MediaSource,
  { memberId, accessToken }: { memberId: string; accessToken: string },
  fetch: Fetch,
  now: Clock,
  post: (action: string, json: unknown, remaining: number) => Promise<unknown>,
): Promise<string> {
  // Share one deadline across initialization, ranged reads, PUTs and
  // finalization, leaving a minute outside them in the workflow step.
  const end = now().getTime() + 240_000;
  function remaining() {
    const ms = end - now().getTime();
    if (ms <= 0)
      throw new ProviderError(
        "retry",
        "The video upload to LinkedIn ran out of time.",
      );
    return ms;
  }
  async function openPart(offset: number, length: number) {
    // Do not open another R2 stream once this step is out of time.
    remaining();
    try {
      return await media.stream(video.id, { offset, length });
    } catch (error) {
      // A missing file is final. A bucket outage can restart this upload
      // safely, without exposing the storage error or its object key.
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(
        "retry",
        "pigy could not read the video for LinkedIn.",
      );
    }
  }
  const { value } = understood(
    initialization,
    await post(
      "initializeUpload",
      {
        initializeUploadRequest: {
          owner: `urn:li:person:${memberId}`,
          fileSizeBytes: video.size,
          uploadCaptions: false,
          uploadThumbnail: false,
        },
      },
      remaining(),
    ),
    "LinkedIn",
  );
  const parts = instructions(value, video.size, accessToken);
  const uploadedPartIds: string[] = [];
  for (const { uploadUrl, offset, length } of parts) {
    if (
      value.uploadUrlsExpireAt !== undefined &&
      now().getTime() >= value.uploadUrlsExpireAt
    ) {
      throw new ProviderError("retry", "LinkedIn's video upload link expired.");
    }
    const { body, size } = await openPart(offset, length);
    try {
      if (size !== length)
        throw new ProviderError(
          "fail",
          "pigy could not read the requested part of the video.",
        );
      // The URL authorizes this request. No member token goes with it.
      // No response body or quoted error may carry a signed URL out.
      const { status, headers } = await send(
        fetch,
        "LinkedIn",
        uploadUrl,
        {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          ...streamed,
          body,
        },
        {
          timeoutMs: remaining(),
          maxBytes: 0,
          reads: () => false,
          omitCause: true,
        },
      );
      if (status < 200 || status >= 300) {
        const retry = retryableFailure(status, headers, now);
        if (retry) throw retry;
        throw new ProviderError(
          status === 401 ? "retry" : "fail",
          `LinkedIn refused part of the video (HTTP ${status}).`,
          { status },
        );
      }
      // LinkedIn shows both quoted ETags and bare signed IDs.
      const tag = headers.get("etag")?.trim() ?? "";
      const id =
        tag.startsWith('"') && tag.endsWith('"') ? tag.slice(1, -1) : tag;
      if (!id || id.length > 2048 || /["\s,]/.test(id))
        throw new ProviderError(
          "fail",
          "LinkedIn did not identify an uploaded part of the video.",
        );
      uploadedPartIds.push(id);
    } finally {
      if (!body.locked) await body.cancel().catch(() => {});
    }
  }
  await post(
    "finalizeUpload",
    {
      finalizeUploadRequest: {
        video: value.video,
        uploadToken: value.uploadToken,
        uploadedPartIds,
      },
    },
    remaining(),
  );
  return value.video;
}
