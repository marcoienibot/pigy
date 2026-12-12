import { videoInfo } from "../world/index.ts";
import { json, withFaults, xrpcError } from "./http.ts";
import { accountOf, blobCid } from "./record.ts";
import { forget, type State, type VideoJob } from "./state.ts";

/**
 * Bluesky's video service, `video.bsky.app`, as far as pigy meets it: it
 * takes the video of a post, works on it, and puts the blob that it made
 * into the PDS of the account, for a record to embed. Written from the
 * lexicons `app.bsky.video.uploadVideo`, `getJobStatus` and `defs`, and
 * from the guide "Uploading video" of https://docs.bsky.app, whose
 * example is what most of this goes by. GUESS: whatever the lexicons do
 * not say, marked where it is decided, PLAN.md section 19.
 *
 * - The upload is the bytes of the file as the body, with the DID of the
 *   account in the query, and a service token in `Authorization` that the
 *   PDS of the account issued for `com.atproto.repo.uploadBlob`, with the
 *   PDS as its audience.
 * - The service knows a file by its bytes. The same file again is
 *   answered with a 409, `already_exists`, and the job that it has.
 * - The job is done after it has been asked about twice. Nothing is
 *   encoded: the blob is the file as it was sent, as `video/mp4`.
 *
 * Not simulated: `getUploadLimits`, which takes a token that pigy does
 * not ask for, the captions, and encoding that fails.
 */

export const blueskyVideoHost = "video.bsky.app";

/**
 * GUESS: the upload limit is 100 MB, three minutes, and 25 videos or
 * ten gigabytes a day per account. The embed has a separate limit.
 */
export const videoServiceLimits = {
  maxBytes: 100_000_000,
  maxDurationMs: 3 * 60 * 1000,
  dailyVideos: 25,
  dailyBytes: 10_000_000_000,
} as const;

const dayMs = 24 * 60 * 60 * 1000;

const invalid = (message: string) => xrpcError(400, "InvalidRequest", message);

/** The status of a job, as `app.bsky.video.defs#jobStatus` has it. */
function statusOf(job: VideoJob) {
  const done = job.asks >= 2;
  return {
    jobId: job.jobId,
    did: job.did,
    state: done
      ? "JOB_STATE_COMPLETED"
      : job.asks === 0
        ? "JOB_STATE_CREATED"
        : "JOB_STATE_ENCODING",
    progress: done ? 100 : job.asks * 50,
    ...(done && {
      blob: {
        $type: "blob",
        ref: { $link: job.cid },
        mimeType: "video/mp4",
        size: job.size,
      },
    }),
  };
}

/**
 * Puts the blob of a job that is done into the PDS of its account, as
 * one that no record refers to yet: also again, where the PDS has dropped
 * it since. GUESS: the service does so when it is asked for a file that
 * it has.
 */
function store(state: State, job: VideoJob) {
  const key = `${job.did}/${job.cid}`;
  const stored = state.blobs.get(key);
  if (stored?.record) return;
  state.blobs.put(key, {
    cid: job.cid,
    accountId: job.did,
    blob: job.blob,
    mimeType: "video/mp4",
    size: job.size,
    width: job.width,
    height: job.height,
    duration: job.duration,
    createdAt: state.world.now().getTime(),
    record: null,
  });
}

/** `POST /xrpc/app.bsky.video.uploadVideo`. */
async function uploadVideo(state: State, request: Request, url: URL) {
  const now = state.world.now().getTime();
  const [, presented] =
    /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "") ?? [];
  const token = presented ? state.serviceTokens.get(presented) : undefined;
  if (!token) {
    return xrpcError(401, "AuthMissing", "Authentication Required");
  }
  if (token.expiresAt <= now) {
    return xrpcError(401, "ExpiredToken", "Token has expired");
  }
  const did = url.searchParams.get("did");
  const account = did === null ? undefined : accountOf(state, did);
  if (!account || did !== token.did) {
    return xrpcError(401, "BadJwt", "The token is not the account's");
  }
  if (token.aud !== `did:web:${account.pds}`) {
    return xrpcError(
      401,
      "BadJwtAudience",
      "jwt audience does not match service did",
    );
  }
  if (token.lxm !== "com.atproto.repo.uploadBlob") {
    return xrpcError(
      401,
      "BadJwtLexiconMethod",
      "bad jwt lexicon method (lxm)",
    );
  }
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0];
  if (type !== "video/mp4") {
    return invalid("Request encoding (Content-Type) must be video/mp4");
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0) return invalid("The video is empty");
  if (bytes.length > videoServiceLimits.maxBytes) {
    return invalid(
      `The video is too large: ${bytes.length} bytes, of ${videoServiceLimits.maxBytes} at most`,
    );
  }
  const info = videoInfo(bytes);
  if (!info) {
    return invalid("The simulated video service takes MP4");
  }
  if (info.type !== type) {
    return invalid(`The bytes are ${info.type}, and the request says ${type}`);
  }
  if (info.duration > videoServiceLimits.maxDurationMs) {
    return invalid("The video is longer than three minutes");
  }
  const cid = await blobCid(bytes);
  const jobs = state.videoJobs.all().filter((job) => job.did === did);
  const known = jobs.find((job) => job.cid === cid);
  if (known) {
    // A job and the records that refer to its blob can outlive the
    // world's copy. Reuse the name so they all play the same file.
    state.world.blobs.put(bytes, { type, restore: known.blob });
    if (known.asks >= 2) store(state, known);
    return json(409, {
      error: "already_exists",
      message: "Video already processed",
      jobId: known.jobId,
    });
  }
  const today = jobs.filter(({ createdAt }) => now - createdAt < dayMs);
  if (
    today.length >= videoServiceLimits.dailyVideos ||
    today.reduce((sum, { size }) => sum + size, 0) + bytes.length >
      videoServiceLimits.dailyBytes
  ) {
    return invalid("The account has uploaded as many videos as it may today");
  }
  // A job is kept for a day, as the files of the account are counted.
  forget(state.videoJobs, ({ createdAt }) => now - createdAt >= dayMs);
  // A published record and its PDS blob can outlive the job. Keep
  // the name that both the earlier and the new record will refer to.
  const stored = state.blobs.get(`${account.id}/${cid}`);
  const job: VideoJob = {
    jobId: `job-${state.world.nextNumber()}`,
    did: account.id,
    cid,
    blob: state.world.blobs.put(bytes, {
      type,
      ...(stored && { restore: stored.blob }),
    }),
    size: bytes.length,
    width: info.width,
    height: info.height,
    duration: info.duration,
    asks: 0,
    createdAt: now,
  };
  state.videoJobs.put(job.jobId, job);
  // GUESS: the status itself, as the guide reads the answer, where the
  // lexicon wraps it in `jobStatus`.
  return json(200, statusOf(job));
}

/** `GET /xrpc/app.bsky.video.getJobStatus`, for anybody. */
function getJobStatus(state: State, url: URL) {
  const job = state.videoJobs.get(url.searchParams.get("jobId") ?? "");
  // GUESS: what the service answers for a job that it does not know.
  if (!job) return xrpcError(404, "NotFound", "Job not found");
  const asked = { ...job, asks: job.asks + 1 };
  state.videoJobs.put(job.jobId, asked);
  if (asked.asks >= 2) store(state, asked);
  return json(200, { jobStatus: statusOf(asked) });
}

/** Answers a request to the video service. */
export function videoService(
  state: State,
  request: Request,
  url: URL,
): Promise<Response> {
  const method = url.pathname.slice("/xrpc/".length);
  return withFaults(state, "video", () => {
    if (method === "app.bsky.video.uploadVideo" && request.method === "POST") {
      return uploadVideo(state, request, url);
    }
    if (method === "app.bsky.video.getJobStatus" && request.method === "GET") {
      return getJobStatus(state, url);
    }
    return xrpcError(501, "MethodNotImplemented", "Method Not Implemented");
  });
}
