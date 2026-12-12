import { maxBlobBytes, simulatedSecret, videoInfo } from "../world/index.ts";
import { apiError, empty, json } from "./http.ts";
import { slowProcessingMs, uploadPath } from "./images.ts";
import type { LinkedInMember, LinkedInVideo, State } from "./state.ts";

// LinkedIn Videos API. The signed address of each inclusive 4 MiB range
// suffices for its PUT. Initializing, finalizing and reading need a token.
const partSize = 4 * 1024 * 1024;
const uploadLifetime = 30 * 24 * 60 * 60 * 1000;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export async function videoAction(
  state: State,
  request: Request,
  member: LinkedInMember,
): Promise<Response> {
  const action = new URL(request.url).searchParams.get("action");
  if (action !== "initializeUpload" && action !== "finalizeUpload")
    return apiError(400, "Unknown video action");
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    return apiError(415, "Expected JSON");
  const body: unknown = await request.json().catch(() => null);
  const fields =
    record(body) && Object.keys(body).length === 1 && body[`${action}Request`];
  if (!record(fields)) return apiError(422, "Missing request");
  if (action === "finalizeUpload") return finalize(state, member, fields);

  const {
    owner,
    fileSizeBytes: size,
    uploadCaptions = false,
    uploadThumbnail = false,
  } = fields;
  if (owner !== `urn:li:person:${member.id}`)
    return apiError(403, "Not the video owner");
  if (
    Object.keys(fields).some(
      (field) =>
        ![
          "owner",
          "fileSizeBytes",
          "uploadCaptions",
          "uploadThumbnail",
        ].includes(field),
    ) ||
    uploadCaptions !== false ||
    uploadThumbnail !== false
  )
    return apiError(400, "The simulation takes only the video");
  if (
    typeof size !== "number" ||
    !Number.isInteger(size) ||
    size < 75_000 ||
    size > 500_000_000
  )
    return apiError(422, "Invalid video size");
  const key = `C5F10AQ${state.world.nextNumber()}`;
  const video: LinkedInVideo = {
    id: `urn:li:video:${key}`,
    ownerId: member.id,
    size,
    token: simulatedSecret(),
    expires: state.world.now().getTime() + uploadLifetime,
    parts: Array.from({ length: Math.ceil(size / partSize) }, () => ({
      signature: simulatedSecret(),
    })),
    slow: false,
    readyAt: 0,
  };
  state.videos.put(video.id, video);
  return json(200, {
    value: {
      video: video.id,
      uploadToken: video.token,
      uploadUrlsExpireAt: video.expires,
      uploadInstructions: video.parts.map(({ signature }, index) => ({
        firstByte: index * partSize,
        // The Videos API names a full final range even for a shorter file.
        lastByte: (index + 1) * partSize - 1,
        uploadUrl: `https://www.linkedin.com${uploadPath}${key}/uploadedVideo?part=${index}&sau=${signature}`,
      })),
    },
  });
}

export async function uploadVideoPart(
  state: State,
  request: Request,
  slow: boolean,
) {
  const url = new URL(request.url);
  const key = url.pathname.slice(uploadPath.length).split("/")[0];
  const index = Number(url.searchParams.get("part"));
  const video = state.videos.get(`urn:li:video:${key}`);
  const part = video?.parts[index];
  if (
    !video ||
    !part ||
    url.pathname !== `${uploadPath}${key}/uploadedVideo` ||
    url.searchParams.get("part") !== String(index) ||
    url.searchParams.get("sau") !== part.signature ||
    state.world.now().getTime() >= video.expires
  )
    return apiError(401, "Invalid upload URL");
  if (video.file || part.uploaded)
    return apiError(400, "Part already uploaded");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (
    request.headers.get("Content-Type") !== "application/octet-stream" ||
    bytes.length !== Math.min(partSize, video.size - index * partSize)
  )
    return apiError(400, "Invalid video part");
  const etag = simulatedSecret();
  part.uploaded = { etag, blob: state.world.blobs.put(bytes, "part") };
  state.videos.put(video.id, { ...video, slow: video.slow || slow });
  return empty(200, { ETag: `"${etag}"` });
}

function finalize(
  state: State,
  member: LinkedInMember,
  fields: Record<string, unknown>,
) {
  const { video: id, uploadToken, uploadedPartIds: tags } = fields;
  const video = typeof id === "string" && state.videos.get(id);
  if (!video || video.ownerId !== member.id || video.token !== uploadToken)
    return apiError(403, "Invalid upload");
  if (
    video.file ||
    Object.keys(fields).length !== 3 ||
    !Array.isArray(tags) ||
    tags.length !== video.parts.length ||
    video.parts.some(
      ({ uploaded }, index) => !uploaded || uploaded.etag !== tags[index],
    )
  ) {
    return apiError(422, "Invalid uploadedPartIds");
  }
  // The world keeps complete files up to half its storage budget, the
  // sandbox limit. The individual parts can have been evicted meanwhile.
  if (video.size > maxBlobBytes / 2)
    return apiError(413, "Too large for the simulation");
  const bytes = new Uint8Array(video.size);
  for (const [index, part] of video.parts.entries()) {
    const data = state.world.blobs.takePart(part.uploaded?.blob ?? "");
    // The tags were valid. A fresh upload can replace an evicted part.
    if (!data) return apiError(503, "Uploaded video part no longer available");
    bytes.set(data, index * partSize);
  }
  const info = videoInfo(bytes);
  // GUESS: H.264 with AAC or no audio, and no alternative text for video.
  const valid =
    info &&
    info.type === "video/mp4" &&
    info.duration >= 3000 &&
    info.duration <= 1_800_000 &&
    ["avc1", "avc3"].includes(info.videoFormat) &&
    (info.audioFormat === null || info.audioFormat === "mp4a");
  state.videos.put(video.id, {
    ...video,
    parts: [],
    token: "",
    readyAt: state.world.now().getTime() + (video.slow ? slowProcessingMs : 0),
    file: valid
      ? {
          blob: state.world.blobs.put(bytes, { type: info.type }),
          type: info.type,
          width: info.width,
          height: info.height,
          duration: info.duration,
          size: bytes.length,
          alt: "",
        }
      : "failed",
  });
  return empty(200);
}

function statusOf(state: State, video: LinkedInVideo) {
  if (!video.file) return "WAITING_UPLOAD";
  if (state.world.now().getTime() < video.readyAt) return "PROCESSING";
  return video.file === "failed" ? "PROCESSING_FAILED" : "AVAILABLE";
}

// GUESS: the member can read the status of their own video. The adapter
// is also tested with a 403 here, as on the Images API.
export function readVideo(state: State, member: LinkedInMember, id: string) {
  const video = state.videos.get(id);
  if (!video) return apiError(404, "Video not found");
  if (video.ownerId !== member.id) return apiError(403, "Not the video owner");
  return json(200, { id, status: statusOf(state, video) });
}

export function videoOf(state: State, member: LinkedInMember, id: string) {
  const video = state.videos.get(id);
  if (
    !video ||
    video.ownerId !== member.id ||
    !video.file ||
    video.file === "failed" ||
    statusOf(state, video) !== "AVAILABLE"
  ) {
    return { status: 422, error: `The video ${id} is not available` };
  }
  return video.file;
}
