import {
  type ContentIssue,
  canonicalTimeZone,
  defaultSettings,
  type ImageFacts,
  idSchema,
  inReadingOrder,
  type MutatorArgs,
  type MutatorName,
  maxApiTime,
  maxParts,
  mediaKinds,
  type Network,
  networkNames,
  networkSchema,
  networks,
  ownParts,
  ownTextMutations,
  partsFor,
  type RejectionCode,
  type Row,
  settingsId,
  type TableName,
  uuidv7,
  type VideoFacts,
  validateContent,
} from "@pigy/core";
import {
  type ApiAsset,
  type ApiChannel,
  type ApiMedia,
  type ApiMetrics,
  type ApiMode,
  type ApiPost,
  type ApiPostingSchedule,
  type ApiTarget,
  type AssetInput,
  apiAssetWeight,
  apiDays,
  apiMediaSchema,
  apiTime,
  assetLimits,
  type CreatePostRequest,
  createPostRequestSchema,
  defaultApiPageSize,
  type ListPostsQuery,
  type MovePostRequest,
  maxApiAnswerTextLength,
  type PutPostingScheduleRequest,
  type UpdatePostRequest,
} from "@pigy/core/api";
import {
  and,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { z } from "zod";
import { storageRefusal } from "../media/uses.ts";
import { contentFor } from "./content.ts";
import {
  media,
  postParts,
  posts,
  postTargets,
  workspaceRecord,
} from "./schema.ts";
import {
  findRows,
  findRowsIn,
  readRow,
  readRows,
  selectPosts,
} from "./synced.ts";

/**
 * What the public API does in a workspace, inside its Durable Object: the
 * reads, and the writes, each of which is one call however many mutations
 * it takes. `PLAN.md` section 12 has the design.
 *
 * - Every change is made with the mutators that the app's clients use, in
 *   the order that an editor would, so the API can make nothing that the
 *   app could not, and the clients that are connected see it as they see
 *   each other's changes.
 * - A call is all or nothing. The store runs `carryOut` in a transaction,
 *   and a refusal, which is thrown, undoes what the call has done so far:
 *   `ApiRefusal`.
 * - What goes out is checked as the editor checks it before it offers to
 *   publish: `publishable`. A draft is not checked: it may hold anything.
 *
 * Everything that crosses into the object and out of it is plain data: a
 * call as the Worker has parsed it, and an answer with its status.
 */

/**
 * A file that the Worker has put into the bucket for a call and read,
 * whose row the call makes: an upload of `POST /media`, or the file at an
 * address that a post names. `facts` are what the Worker read in the
 * bytes, of the copy that it keeps.
 */
export type TakenFile = { id: string; facts: ImageFacts | VideoFacts };

/** Enough to check a post before fetching files. No text or addresses. */
export const postIntakeSchema = createPostRequestSchema
  .pick({ channelIds: true, mode: true, saveToDraft: true })
  .extend({
    id: idSchema.nullable(),
    services: z.array(networkSchema).max(networks.length),
    kinds: z.array(z.enum(mediaKinds)).min(1).max(assetLimits.perRequest),
  });
export type PostIntake = z.infer<typeof postIntakeSchema>;

/** A call of the API, as the Worker hands it to the object. */
export type ApiCall =
  | { op: "listChannels" }
  | { op: "getChannel"; id: string }
  | { op: "listPosts"; query: ListPostsQuery }
  | { op: "getPost"; id: string }
  | { op: "getPostTarget"; id: string; channelId: string }
  | {
      op: "createPost";
      body: CreatePostRequest;
      files?: TakenFile[] | undefined;
    }
  | {
      op: "updatePost";
      id: string;
      body: UpdatePostRequest;
      files?: TakenFile[] | undefined;
    }
  | { op: "deletePost"; id: string }
  | { op: "movePost"; id: string; body: MovePostRequest }
  | { op: "getPostingSchedule" }
  | { op: "putPostingSchedule"; body: PutPostingScheduleRequest }
  | { op: "createMedia"; file: TakenFile }
  | { op: "refuseFiles"; ids: string[]; field: string; message: string }
  | { op: "getMedia"; id: string };

/**
 * Whether a call of each kind writes. A read runs no mutation, and so
 * takes up no scheduled post that is due: the object of the workspace asks
 * D1 whether it is frozen before a write alone, `api` of object.ts.
 */
const callWrites: Record<ApiCall["op"], boolean> = {
  listChannels: false,
  getChannel: false,
  listPosts: false,
  getPost: false,
  getPostTarget: false,
  createPost: true,
  updatePost: true,
  deletePost: true,
  movePost: true,
  getPostingSchedule: false,
  putPostingSchedule: true,
  createMedia: true,
  refuseFiles: true,
  getMedia: false,
};

/** Whether `call` writes: see `callWrites`. */
export const writes = (call: ApiCall): boolean => callWrites[call.op];

/**
 * How a call ended: the status, and the body of a success or the refusal.
 * `replayed` says that the call was not carried out now: it came with a
 * key that it had come with before, and this is what is said of it today.
 */
export type ApiAnswer = (
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; message: string; field?: string }
) & { replayed?: true };

/**
 * What is kept of a write that came with an `Idempotency-Key`, for the
 * repeats of it: a small record, whatever the size of the post.
 *
 * - Of a success, the status and the read that makes the body of a
 *   repeat, `read`, or null for an answer without a body. The body itself
 *   is not kept. It can be megabytes, more than a row of the database
 *   holds, and it would be parsed by a later version of the Worker with
 *   the shape of that day. So a repeat is answered with the status of
 *   the first answer and with the post, or the posting schedule, as it is
 *   when the repeat comes.
 * - Of a refusal, all of it, which is a status and a few words.
 */
export type KeptApiAnswer =
  | { ok: true; status: number; read: ApiRead | null }
  | { ok: false; status: number; message: string; field?: string };

/** The reads that make the body of a repeat. */
type ApiRead = Extract<
  ApiCall,
  { op: "getPost" | "getPostingSchedule" | "getMedia" }
>;

/** The longest message of a refusal that is kept. None is as long. */
const maxKeptMessageLength = 1000;

/** A refusal fits under its key, including one made before reservation. */
export function keptRefusal(answer: ApiRefusal["answer"]): KeptApiAnswer {
  const { status, field } = answer;
  const message = answer.message.slice(0, maxKeptMessageLength);
  return {
    ok: false,
    status,
    message,
    ...(field !== undefined && { field }),
  };
}

/** What to keep of the write `call`, which was answered with `answer`. */
export function keptOf(call: ApiCall, answer: ApiAnswer): KeptApiAnswer {
  if (!answer.ok) return keptRefusal(answer);
  const { status } = answer;
  switch (call.op) {
    case "createPost":
      // The one thing of the answer that nothing else says.
      return {
        ok: true,
        status,
        read: { op: "getPost", id: (answer.body as ApiPost).id },
      };
    case "updatePost":
    case "movePost":
      return { ok: true, status, read: { op: "getPost", id: call.id } };
    case "putPostingSchedule":
      return { ok: true, status, read: { op: "getPostingSchedule" } };
    case "createMedia":
      return {
        ok: true,
        status,
        read: { op: "getMedia", id: call.file.id },
      };
    default:
      return { ok: true, status, read: null };
  }
}

/**
 * The answer to a repeat of the call that `kept` is kept of. A post that
 * is gone by now is said to be: the repeat of the request that made it is
 * a 404 then, and makes no second post.
 */
export function replayOf(kept: KeptApiAnswer, bench: ApiBench): ApiAnswer {
  if (!kept.ok) return { ...kept, replayed: true };
  if (kept.read === null) {
    return { ok: true, status: kept.status, body: null, replayed: true };
  }
  try {
    const { body } = carryOut(kept.read, bench) as ApiAnswer & { ok: true };
    return { ok: true, status: kept.status, body, replayed: true };
  } catch (error) {
    if (!(error instanceof ApiRefusal)) throw error;
    return { ...error.answer, replayed: true };
  }
}

/**
 * Thrown to refuse a call. The store undoes what the call did and answers
 * with `answer`.
 */
export class ApiRefusal extends Error {
  readonly answer: ApiAnswer & { ok: false };

  constructor(status: number, message: string, field?: string) {
    super(message);
    this.answer = {
      ok: false,
      status,
      message,
      ...(field !== undefined && { field }),
    };
  }
}

/** What the store hands a call to work with. */
export type ApiBench = {
  db: DrizzleSqliteDODatabase;
  /** The time of the call, in milliseconds since the Unix epoch. */
  now: number;
  /** Runs a mutator. Returns why it was refused, or null. */
  mutate(
    name: string,
    args: unknown,
  ): { code: RejectionCode; message: string } | null;
  /**
   * Marks the push messages that wait to be sent, for `dropPushesSince`.
   */
  pushMark(): number;
  /**
   * Takes back the push messages that were queued for the notification
   * `notificationId` since `mark`: the devices are not told a second time
   * of what the call has only made anew.
   */
  dropPushesSince(mark: number, notificationId: string): void;
};

/** The status that the refusal of a mutator is answered with. */
function statusOf(code: RejectionCode): number {
  switch (code) {
    case "not_found":
      return 404;
    // The post is not in a state for what was asked.
    case "not_a_draft":
    case "not_scheduled":
    case "sending":
    case "already_exists":
    case "not_failed":
    case "not_current":
      return 409;
    default:
      return 400;
  }
}

/** One that was put aside is as good as gone. */
function postOf(db: DrizzleSqliteDODatabase, id: string): Row<"post"> {
  const post = readRow(db, "post", id);
  if (!post || post.trashedAt !== null) {
    throw new ApiRefusal(404, "There is no such post");
  }
  return post;
}

function editablePost(db: DrizzleSqliteDODatabase, id: string) {
  const post = postOf(db, id);
  if (post.status !== "draft" && post.status !== "scheduled") {
    throw new ApiRefusal(
      409,
      "This post has gone out and can no longer be changed",
    );
  }
  return post;
}

function chosenChannel(db: DrizzleSqliteDODatabase, id: string) {
  const channel = readRow(db, "channel", id);
  if (!channel) {
    throw new ApiRefusal(
      400,
      `channelIds: ${id} is not a channel of this workspace`,
      "channelIds",
    );
  }
  return channel;
}

const modeOf = (post: Row<"post">): ApiMode | null => {
  if (post.mode === "custom") return "customScheduled";
  if (post.mode === "queue") return "addToQueue";
  return post.status === "draft" ? null : "shareNow";
};

/**
 * Intake and the final write must agree on whether to check recipients.
 * Editing a scheduled post keeps its mode unless the request changes it.
 */
function requestedMode(
  { mode, saveToDraft }: Pick<PostIntake, "mode" | "saveToDraft">,
  before?: Row<"post">,
): ApiMode | null {
  if (saveToDraft) return null;
  return mode ?? (before?.status === "scheduled" ? modeOf(before) : null);
}

function checkedTargets<T extends { channelId: string }>(
  db: DrizzleSqliteDODatabase,
  targets: T[],
  publish: boolean,
) {
  if (publish && !targets.length) {
    throw new ApiRefusal(
      400,
      "channelIds: Choose at least one channel to publish to",
      "channelIds",
    );
  }
  return targets.map((target) => {
    const channel = chosenChannel(db, target.channelId);
    if (publish && channel.status === "needs_reconnect") {
      throw new ApiRefusal(
        400,
        `channelIds: ${channel.handle} has to be connected again in the app first`,
        "channelIds",
      );
    }
    return { target, channel };
  });
}

const noChannelFor = (service: Network) =>
  new ApiRefusal(
    400,
    `metadata.${service}: The post goes to no ${networkNames[service]} channel`,
    `metadata.${service}`,
  );

/** The field to edit when a channel refuses the content it would get. */
function contentField(
  issue: ContentIssue,
  service: Network | null,
  metadata: UpdatePostRequest["metadata"],
): string {
  const base = service ? `metadata.${service}` : "metadata";
  // The combined text or media can exceed a limit even when each part fits.
  const { part } = issue;
  if (part === null) return `${base}.thread`;
  const override = service && metadata?.[service];
  const field = (name: "text" | "assets") => {
    if (part > 0) return `${base}.thread.${part - 1}.${name}`;
    // A replacement copies omitted first-part fields from the post.
    // A PATCH that leaves the override alone keeps its own fields.
    if (!service || (override && override[name] === undefined)) return name;
    return `${base}.${name}`;
  };
  switch (issue.code) {
    case "alt_too_long":
      return `${field("assets")}.${issue.image}.image.metadata.altText`;
    case "image_missing":
    case "image_shape":
      return `${field("assets")}.${issue.image}.image`;
    case "video_alt_too_long":
      return `${field("assets")}.0.video.metadata.altText`;
    case "video_missing":
    case "video_refused":
      return `${field("assets")}.0.video`;
    case "too_many_images":
    case "too_many_videos":
    case "video_with_images":
      return field("assets");
    case "empty":
    case "too_long":
    case "too_long_together":
    case "too_many_bytes":
    case "too_much_text":
      return field("text");
  }
}

function checkStorage(
  db: DrizzleSqliteDODatabase,
  adds: Record<Row<"media">["kind"], number>,
) {
  for (const kind of mediaKinds) {
    if (!adds[kind]) continue;
    const full = storageRefusal(kind, heldBytes(db, kind) + adds[kind]);
    if (full) throw new ApiRefusal(413, full);
  }
}

/**
 * Check what the workspace already knows before the Worker counts or
 * fetches any files. Each will take at least one byte. The transaction
 * that makes the post checks again with the actual sizes and content.
 */
export function checkPostIntake(db: DrizzleSqliteDODatabase, post: PostIntake) {
  const before = post.id === null ? undefined : editablePost(db, post.id);
  const targets =
    post.channelIds?.map((channelId) => ({ channelId })) ??
    (before ? findRows(db, "post_target", "postId", before.id) : []);
  const chosen = checkedTargets(
    db,
    targets,
    requestedMode(post, before) !== null,
  );
  for (const service of post.services) {
    if (!chosen.some(({ channel }) => channel.network === service)) {
      throw noChannelFor(service);
    }
  }
  const minimum = { image: 0, video: 0 };
  for (const kind of post.kinds) minimum[kind]++;
  checkStorage(db, minimum);
}

/**
 * Which posts to read together, keyed by the first of each group. Count
 * their parts in the index before reading any text. At most `maxParts`
 * parts with all their images and descriptions fit in one group. A post
 * with more (its channels have texts of their own) is read on its own,
 * with no read ahead.
 */
function byParts(db: DrizzleSqliteDODatabase, page: Row<"post">[]) {
  const groups = new Map<string, string[]>();
  if (page.length === 0) return groups;
  // A page has at most 100 posts, as many values as a statement takes.
  const ids = page.map(({ id }) => id);
  const counts = db
    .select({ id: postParts.postId, parts: count() })
    .from(postParts)
    .where(inArray(postParts.postId, ids))
    .groupBy(postParts.postId)
    .all();
  const partsOf = new Map(counts.map(({ id, parts }) => [id, parts]));
  let group: string[] | undefined;
  let left = 0;
  for (const id of ids) {
    const parts = partsOf.get(id) ?? 0;
    if (!group || parts > left) {
      group = [];
      groups.set(id, group);
      left = maxParts;
    }
    left -= parts;
    // Leave the group empty for a post too large to read ahead.
    if (left >= 0) group.push(id);
  }
  return groups;
}

/** Carries out `call`, or throws an `ApiRefusal`. */
export function carryOut(call: ApiCall, bench: ApiBench): ApiAnswer {
  const { db } = bench;
  const newId = () => uuidv7(new Date(bench.now));
  const ok = (body: unknown, status = 200): ApiAnswer => ({
    ok: true,
    status,
    body,
  });

  /** Runs a mutation, which the mutator has to take. */
  const run = (mutation: { name: MutatorName; args: unknown }): void => {
    const refusal = bench.mutate(mutation.name, mutation.args);
    if (!refusal) return;
    // A bug of the mutator, which the store has logged. It is no refusal
    // of the request: thrown as it is, the call has not happened, nothing
    // is kept under its key, and its repeat is carried out once the bug
    // is gone. As a refusal it would be answered as a 500 for as long as
    // the key is kept.
    if (refusal.code === "internal_error") {
      throw new Error(`The mutator ${mutation.name} failed`);
    }
    throw new ApiRefusal(statusOf(refusal.code), refusal.message);
  };
  const mutate = <Name extends MutatorName>(
    name: Name,
    args: MutatorArgs<Name>,
  ): void => run({ name, args });

  /**
   * Only listPosts reads ahead. Keep even empty results so that a part
   * with no images, say, needs no query of its own. For a single post
   * or a write, rowsOf always reads from the database.
   */
  const ahead = new Map<string, unknown[]>();
  const rowsOf = <Table extends TableName>(
    table: Table,
    column: keyof Row<Table> & string,
    value: string,
  ): Row<Table>[] =>
    (ahead.get(`${table} ${column} ${value}`) as Row<Table>[] | undefined) ??
    findRows(db, table, column, value);
  const readAhead = <Table extends TableName>(
    table: Table,
    column: keyof Row<Table> & string,
    values: string[],
  ): Row<Table>[] => {
    const wanted = [...new Set(values)];
    for (const value of wanted) ahead.set(`${table} ${column} ${value}`, []);
    const rows = findRowsIn(db, table, column, wanted);
    for (const row of rows) {
      ahead.get(`${table} ${column} ${row[column]}`)?.push(row);
    }
    return rows;
  };

  /** Reads ahead what the posts `ids` need, a table at a time. */
  const readPostsAhead = (ids: string[]): void => {
    ahead.clear();
    if (ids.length === 0) return;
    const parts = readAhead("post_part", "postId", ids);
    const attached = readAhead(
      "part_media",
      "partId",
      parts.map(({ id }) => id),
    );
    readAhead(
      "media",
      "id",
      attached.map(({ mediaId }) => mediaId),
    );
    const targets = readAhead("post_target", "postId", ids);
    const targetIds = targets.map(({ id }) => id);
    readAhead("target_part_result", "targetId", targetIds);
    readAhead("metric", "id", targetIds);
    readAhead(
      "channel",
      "id",
      targets.map(({ channelId }) => channelId),
    );
  };

  const targetsOf = (postId: string) =>
    rowsOf("post_target", "postId", postId).sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );

  const channelResource = (channel: Row<"channel">): ApiChannel => {
    const { limits } = channel;
    return {
      id: channel.id,
      service: channel.network,
      serviceId: channel.accountId,
      name: channel.name,
      handle: channel.handle,
      avatarUrl: channel.avatarUrl,
      profileUrl: channel.profileUrl,
      status: channel.status,
      connectedAt: apiTime(channel.connectedAt),
      expiresAt: channel.expiresAt === null ? null : apiTime(channel.expiresAt),
      limits: limits && {
        maxCharacters: limits.maxCharacters,
        ...("charactersPerUrl" in limits && {
          charactersPerUrl: limits.charactersPerUrl,
        }),
        ...("maxBytes" in limits && { maxBytes: limits.maxBytes }),
      },
    };
  };

  /** The attachments of the part `partId`, in their order. */
  const attachmentsIn = (partId: string) =>
    inReadingOrder(rowsOf("part_media", "partId", partId));

  /**
   * What `parts` take of the budget of an answer: their texts, and the
   * descriptions of their attachments with `apiAssetWeight` for the rest of
   * each, `maxApiAnswerTextLength`.
   */
  const weightOf = (
    parts: Row<"post_part">[],
    room = maxApiAnswerTextLength,
  ) => {
    let weight = 0;
    for (const { id, text } of parts) {
      weight += text.length;
      if (weight > room) break;
      for (const { alt } of attachmentsIn(id))
        weight += alt.length + apiAssetWeight;
      // A post with many channels can have thousands of descriptions.
      // Once it will not fit, the rest need never be read.
      if (weight > room) break;
    }
    return weight;
  };

  /**
   * How many characters the answer of a post has room for besides the
   * post's own text: `maxApiAnswerTextLength` has what this is for.
   */
  const roomAfter = (parts: Row<"post_part">[]) => ({
    left: maxApiAnswerTextLength - weightOf(ownParts(parts)),
  });

  const assetsOf = (partId: string): ApiAsset[] =>
    attachmentsIn(partId).map(({ mediaId, alt }) => {
      const [row] = rowsOf("media", "id", mediaId);
      // The foreign key keeps a file as long as a part names it.
      if (!row) throw new Error("Missing media for an attachment");
      const file = { mediaId, status: row.status, metadata: { altText: alt } };
      return row.kind === "video" ? { video: file } : { image: file };
    });

  /** A part after the first, as an answer says it. */
  const threadPart = (part: Row<"post_part">) => ({
    text: part.text,
    assets: assetsOf(part.id),
  });

  /** The stats of a delivery as the API says them, or null without any. */
  const metricsResource = (
    metric: Row<"metric"> | undefined,
  ): ApiMetrics | null =>
    metric
      ? {
          status: metric.status,
          likes: metric.likes,
          reposts: metric.reposts,
          replies: metric.replies,
          quotes: metric.quotes,
          views: metric.views,
          countedAt:
            metric.countedAt === null ? null : apiTime(metric.countedAt),
          reason: metric.reason,
        }
      : null;

  /**
   * The delivery `target` of a post with the parts `parts`, as the API
   * says it. `room` is what is left of the answer for the texts that
   * accounts have of their own, and is used up here. Without a `room`
   * the text of the account is said whatever its length.
   */
  const targetResource = (
    target: Row<"post_target">,
    parts: Row<"post_part">[],
    room?: { left: number },
  ): ApiTarget => {
    const customized = parts.some((part) => part.targetId === target.id);
    const gets = partsFor(parts, target.id);
    const [text, ...further] = gets;
    const published = rowsOf("target_part_result", "targetId", target.id).find(
      ({ partId }) => partId === text?.id,
    );
    // The text of an account is said where the account has one of its
    // own, and where the answer has room for it. Every other account
    // gets the text of the post, which the post says once. A text that
    // has no room is said to be left out: `textOmitted`.
    const weight = customized && room ? weightOf(gets, room.left) : 0;
    const own = customized && (!room || weight <= room.left);
    if (own && room) room.left -= weight;
    return {
      channelId: target.channelId,
      service: rowsOf("channel", "id", target.channelId)[0]?.network ?? null,
      status: target.status,
      text: own ? (text?.text ?? "") : null,
      assets: own ? (text ? assetsOf(text.id) : []) : null,
      thread: own ? further.map(threadPart) : null,
      customized,
      textOmitted: customized && !own,
      link: published?.url ?? null,
      remoteId: published?.remoteId ?? null,
      error: target.error,
      disconnected: target.disconnected,
      sentAt: target.sentAt === null ? null : apiTime(target.sentAt),
      metrics: metricsResource(rowsOf("metric", "id", target.id)[0]),
    };
  };

  /**
   * The post as the API says it. `room` is what is left of the answer for
   * the texts that accounts have of their own, and is used up here.
   */
  const postResource = (
    post: Row<"post">,
    parts = findRows(db, "post_part", "postId", post.id),
    room = roomAfter(parts),
  ): ApiPost => {
    const [first, ...thread] = ownParts(parts);
    const targets = targetsOf(post.id);
    return {
      id: post.id,
      status: post.status,
      text: first?.text ?? "",
      assets: first ? assetsOf(first.id) : [],
      metadata: { thread: thread.map(threadPart) },
      channelIds: targets.map(({ channelId }) => channelId),
      mode: modeOf(post),
      dueAt: post.dueAt === null ? null : apiTime(post.dueAt),
      heldAt: post.heldAt === null ? null : apiTime(post.heldAt),
      createdAt: apiTime(post.createdAt),
      updatedAt: apiTime(post.updatedAt),
      targets: targets.map((target) => targetResource(target, parts, room)),
    };
  };

  /** The uploaded file as the API says it, or a 404 if it is gone. */
  const mediaResource = (id: string): ApiMedia => {
    const row = readRow(db, "media", id);
    if (!row || row.originalGoneAt !== null) {
      throw new ApiRefusal(404, "There is no such file");
    }
    const {
      status,
      type,
      size,
      width,
      height,
      animated,
      duration,
      frameRate,
      videoCodec,
      audioCodec,
    } = row;
    return apiMediaSchema.parse({
      id,
      status,
      type,
      size,
      width,
      height,
      createdAt: apiTime(row.createdAt),
      ...(row.kind === "video"
        ? { duration, frameRate, videoCodec, audioCodec }
        : { animated }),
    });
  };

  /**
   * Resolve every reference before comparing it with the attachments a
   * part already has. Even an unchanged ID must name the requested kind
   * in this workspace. The Worker has replaced URLs with IDs.
   */
  const attachmentsNamed = (
    field: string,
    assets: AssetInput[],
  ): Attachment[] =>
    assets.map((asset, index) => {
      const kind = "video" in asset ? "video" : "image";
      const file = "video" in asset ? asset.video : asset.image;
      const at = `${field}.${index}.${kind}`;
      const mediaId = file.mediaId ?? file.id;
      if (mediaId === undefined) {
        throw new Error(`The file at ${at} was not fetched`);
      }
      const row = readRow(db, "media", mediaId);
      if (row?.kind !== kind || row.originalGoneAt !== null) {
        const path = `${at}.${file.id === undefined ? "mediaId" : "id"}`;
        throw new ApiRefusal(
          400,
          `${path}: There is no such ${kind} in this workspace, or pigy has let go of it`,
          path,
        );
      }
      return { mediaId, alt: file.metadata?.altText ?? "" };
    });

  /** The attachments that the part `partId` has, to give another part. */
  const attachmentsOfPart = (partId: string): Attachment[] =>
    attachmentsIn(partId).map(({ mediaId, alt }) => ({ mediaId, alt }));

  /** Puts `attachments` into the part `partId`, after the ones that it has. */
  const attach = (partId: string, attachments: Attachment[]) => {
    for (const { mediaId, alt } of attachments) {
      mutate("media.attach", { id: newId(), partId, mediaId, alt });
    }
  };

  /**
   * Keep the rows when the same files are in the same order. Only the
   * descriptions that differ change, so sending back what was read does
   * nothing to the attachments.
   */
  const replaceAttachments = (partId: string, attachments: Attachment[]) => {
    const has = attachmentsIn(partId);
    const same =
      has.length === attachments.length &&
      has.every(
        ({ mediaId }, index) => mediaId === attachments[index]?.mediaId,
      );
    if (same) {
      has.forEach(({ id, alt }, index) => {
        const wanted = attachments[index]?.alt ?? "";
        if (alt !== wanted) mutate("media.setAlt", { id, alt: wanted });
      });
      return;
    }
    for (const { id } of has) mutate("media.detach", { id });
    attach(partId, attachments);
  };

  /** Check both allowances before making any row, in the same transaction. */
  const makeFiles = (taken: TakenFile[]) => {
    const adds = { image: 0, video: 0 };
    for (const { facts } of taken) {
      adds["duration" in facts ? "video" : "image"] += facts.size;
    }
    checkStorage(db, adds);
    for (const { id, facts } of taken) {
      mutate(
        "media.create",
        "duration" in facts
          ? { id, name: "", kind: "video", ...facts }
          : { id, name: "", ...facts },
      );
      mutate("media.ready", { id, ...facts });
    }
  };

  type Metadata = NonNullable<CreatePostRequest["metadata"]>;
  type PartEdit = { text: string; attachments: Attachment[] | undefined };

  const threadEdits = (field: string, thread: Metadata["thread"]) =>
    thread?.map(({ text, assets }, index) => ({
      text,
      attachments:
        assets && attachmentsNamed(`${field}.${index}.assets`, assets),
    }));

  /**
   * Match each part by position, both for the post and for an account's
   * own text. Missing attachments leave that part alone. An empty list
   * removes them, and a new part gets only what the request names.
   */
  const editParts = (
    channelId: string | null,
    [first, ...further]: Row<"post_part">[],
    start: PartEdit,
    thread: PartEdit[] | undefined,
  ) => {
    if (!first) throw new Error("Missing first part of a post");
    const edit = (part: Row<"post_part">, { text, attachments }: PartEdit) => {
      if (part.text !== text) mutate("part.setText", { id: part.id, text });
      if (attachments) replaceAttachments(part.id, attachments);
    };
    edit(first, start);
    if (!thread) return;
    let afterId = first.id;
    thread.forEach((wanted, index) => {
      const part = further[index];
      if (part) {
        edit(part, wanted);
        afterId = part.id;
      } else {
        const id = newId();
        mutate("part.add", {
          id,
          postId: first.postId,
          channelId,
          afterId,
          mustFollow: true,
          text: wanted.text,
        });
        attach(id, wanted.attachments ?? []);
        afterId = id;
      }
    });
    for (const part of further.slice(thread.length)) {
      mutate("part.remove", { id: part.id });
    }
  };

  /**
   * A service replaces the first part, inheriting omitted fields from
   * the post. Each account keeps its own attachments on later parts.
   */
  const customize = (
    postId: string,
    service: Network,
    own: NonNullable<Metadata[Network]>,
    base: { id: string; text: string },
  ) => {
    const field = `metadata.${service}`;
    const first = {
      text: own.text ?? base.text,
      attachments:
        own.assets === undefined
          ? attachmentsOfPart(base.id)
          : attachmentsNamed(`${field}.assets`, own.assets),
    };
    const thread = threadEdits(`${field}.thread`, own.thread) ?? [];
    const chosen = targetsOf(postId).filter(
      ({ channelId }) => readRow(db, "channel", channelId)?.network === service,
    );
    if (!chosen.length) throw noChannelFor(service);
    for (const { id, channelId } of chosen) {
      const current = () =>
        inReadingOrder(findRows(db, "post_part", "targetId", id));
      let parts = current();
      if (!parts.length) {
        // A new override begins in as many steps as a client would take.
        const texts = [first.text, ...thread.map((part) => part.text)];
        ownTextMutations(postId, channelId, texts, newId).forEach(run);
        parts = current();
      }
      editParts(channelId, parts, first, thread);
    }
  };

  /**
   * Refuses unless the post `postId` is one that the editor would offer
   * to publish: `compose` of the web app has the same rules. It goes
   * to at least one account. Each account must be connected and each
   * part must have text or an attachment. Check the content for each
   * account with `validateContent`, including the availability of its
   * files and the lengths of their descriptions.
   * The refusal names the field that needs changing.
   */
  const publishable = (postId: string): void => {
    const chosen = checkedTargets(db, targetsOf(postId), true);
    const workspace = db
      .select({ environment: workspaceRecord.environment })
      .from(workspaceRecord)
      .get();
    for (const { target, channel } of chosen) {
      const content = contentFor(db, postId, target.id);
      const issues = validateContent(channel, content, workspace?.environment);
      // As in the editor, tell of an empty part first.
      const issue = issues.find(({ code }) => code === "empty") ?? issues[0];
      if (issue) {
        const customized = findRows(db, "post_part", "targetId", target.id);
        const field = contentField(
          issue,
          customized.length ? channel.network : null,
          call.op === "createPost" || call.op === "updatePost"
            ? call.body.metadata
            : undefined,
        );
        throw new ApiRefusal(
          400,
          `${field}: ${issue.message} (${channel.handle})`,
          field,
        );
      }
    }
  };

  /**
   * Gives a post that passes the checks its time, by `mode`. `dueAt` is
   * the time of a post with a time of its own, in milliseconds since the
   * Unix epoch.
   */
  const share = (id: string, mode: ApiMode, dueAt: number | undefined) => {
    publishable(id);
    switch (mode) {
      case "shareNow":
        return mutate("post.publish", { id });
      case "addToQueue":
        return mutate("post.enqueue", { id, first: false });
      case "shareNext":
        return mutate("post.enqueue", { id, first: true });
      case "customScheduled":
        return mutate("post.schedule", { id, dueAt: dueAt ?? Number.NaN });
    }
  };

  /** The posts of the queue, in its order. */
  const queue = () =>
    findRows(db, "post", "status", "scheduled")
      .filter((post) => post.mode === "queue" && post.trashedAt === null)
      .sort(
        (a, b) =>
          (a.queuePosition ?? 0) - (b.queuePosition ?? 0) ||
          (a.id < b.id ? -1 : 1),
      );

  /** The time that a request names, which the Worker has checked. */
  const timeOf = (dueAt: string | undefined) =>
    dueAt === undefined ? undefined : new Date(dueAt).getTime();

  const settingsOf = () =>
    readRow(db, "settings", settingsId) ?? defaultSettings;

  const clock = (minute: number) =>
    `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

  const postingSchedule = (): ApiPostingSchedule => {
    const settings = settingsOf();
    const slots = readRows(db, "schedule_slot");
    return {
      timeZone: settings.timeZone,
      paused: settings.queuePaused,
      schedule: apiDays.map((day, weekday) => ({
        day,
        times: slots
          .filter((slot) => slot.weekday === weekday)
          .map(({ minute }) => minute)
          .sort((a, b) => a - b)
          .map(clock),
      })),
    };
  };

  switch (call.op) {
    case "listChannels":
      return ok({
        channels: readRows(db, "channel")
          .sort(
            (a, b) => a.connectedAt - b.connectedAt || (a.id < b.id ? -1 : 1),
          )
          .map(channelResource),
      });

    case "getChannel": {
      const channel = readRow(db, "channel", call.id);
      if (!channel) throw new ApiRefusal(404, "There is no such channel");
      return ok(channelResource(channel));
    }

    case "listPosts": {
      const { status, channelId, after } = call.query;
      const first = call.query.first ?? defaultApiPageSize;
      const from = after === undefined ? undefined : cursorOf(after);
      if (from === null) {
        throw new ApiRefusal(
          400,
          "after: This is not a cursor of a page",
          "after",
        );
      }
      // One more than the page, to know whether another follows. Each
      // status is asked for by itself, so that every question is a walk
      // down an index from the cursor on, and the newest of them all are
      // the page: `postsPage`.
      const statuses = status ? [...new Set(status)] : [undefined];
      const page = statuses
        .flatMap((one) =>
          postsPage(db, {
            status: one,
            channelId,
            from: from ?? undefined,
            limit: first + 1,
          }).all(),
        )
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
        .slice(0, first + 1);
      // A page ends before the post that the answer has no room for, so
      // it can have fewer posts than were asked for. It has one at least.
      let room = maxApiAnswerTextLength;
      const shown: ApiPost[] = [];
      const listed = page.slice(0, first);
      const groups = byParts(db, listed);
      for (const post of listed) {
        const ids = groups.get(post.id);
        if (ids) readPostsAhead(ids);
        const parts = rowsOf("post_part", "postId", post.id);
        const length = weightOf(parts, room);
        if (shown.length > 0 && length > room) break;
        shown.push(postResource(post, parts));
        room -= length;
        if (room < 0) break;
      }
      const last = page[shown.length - 1];
      return ok({
        posts: shown,
        pageInfo: {
          hasNextPage: page.length > shown.length,
          endCursor: last ? cursorAt(last) : null,
        },
      });
    }

    case "getPost":
      return ok(postResource(postOf(db, call.id)));

    case "getPostTarget": {
      const post = postOf(db, call.id);
      const target = targetsOf(post.id).find(
        ({ channelId }) => channelId === call.channelId,
      );
      if (!target) {
        throw new ApiRefusal(404, "The post does not go to this channel");
      }
      // Without a budget: the text of one account is at most `maxParts`
      // parts of `maxPartTextLength` characters, which `part.add` and
      // `target.customize` of the mutators hold it to. That is what
      // `maxApiAnswerTextLength` is, so one text is never left out.
      return ok(
        targetResource(target, findRows(db, "post_part", "postId", post.id)),
      );
    }

    case "createPost": {
      const { body } = call;
      makeFiles(call.files ?? []);
      const postId = newId();
      const firstId = newId();
      let partId = firstId;
      mutate("post.create", { id: postId, partId, text: body.text });
      attach(partId, attachmentsNamed("assets", body.assets ?? []));
      for (const [index, part] of (body.metadata?.thread ?? []).entries()) {
        const id = newId();
        mutate("part.add", {
          id,
          postId,
          channelId: null,
          afterId: partId,
          mustFollow: true,
          text: part.text,
        });
        attach(
          id,
          attachmentsNamed(
            `metadata.thread.${index}.assets`,
            part.assets ?? [],
          ),
        );
        partId = id;
      }
      for (const channelId of body.channelIds ?? []) {
        chosenChannel(db, channelId);
        mutate("target.add", { id: newId(), postId, channelId });
      }
      for (const service of networks) {
        const own = body.metadata?.[service];
        if (!own) continue;
        customize(postId, service, own, { id: firstId, text: body.text });
      }
      const mode = requestedMode(body);
      if (mode) share(postId, mode, timeOf(body.dueAt));
      return ok(postResource(postOf(db, postId)), 201);
    }

    case "updatePost": {
      const { id, body } = call;
      const before = editablePost(db, id);
      const edits =
        body.text !== undefined ||
        body.assets !== undefined ||
        body.channelIds !== undefined ||
        body.metadata !== undefined;
      const scheduled = before.status === "scheduled";
      // The post that this one stood behind in the queue, to put it back.
      const queued = queue();
      const place = queued.findIndex((post) => post.id === id);
      const ahead = place > 0 ? (queued[place - 1]?.id ?? null) : null;
      // What the request leaves of when the post goes out. A request
      // that says what the post has already asks for nothing new: a
      // script may send the whole post with every change. The time that
      // the post has is, for that, the one that an answer says, which
      // `apiTime` makes of a time after the year 9999: a script that
      // sends that back has named the time of the post, and does not
      // move it to the year 9999.
      const time = timeOf(body.dueAt);
      const said =
        before.dueAt === null ? null : Math.min(before.dueAt, maxApiTime);
      const mode = requestedMode(body, before);
      const keepsPlace =
        scheduled && before.mode === "queue" && mode === "addToQueue";
      const keepsTime =
        scheduled &&
        before.mode === "custom" &&
        mode === "customScheduled" &&
        (body.mode === undefined || time === said);
      // What the inbox says of a post that is held, and the push messages
      // that wait, to leave both as they are if the post is held still.
      const notice =
        before.heldAt === null ? undefined : readRow(db, "notification", id);
      const pushMark = bench.pushMark();
      // Only a draft is edited, in the app as here: a scheduled post is
      // taken back first, and given its time again below.
      if (scheduled && (edits || body.saveToDraft)) {
        mutate("post.unschedule", { id });
      }

      makeFiles(call.files ?? []);
      const parts = ownParts(findRows(db, "post_part", "postId", id));
      const [first] = parts;
      if (!first) throw new Error(`The post ${id} has no part`);
      const text = body.text ?? first.text;
      editParts(
        null,
        parts,
        {
          text,
          attachments: body.assets && attachmentsNamed("assets", body.assets),
        },
        threadEdits("metadata.thread", body.metadata?.thread),
      );
      if (body.channelIds !== undefined) {
        const wanted = new Set(body.channelIds);
        const has = new Set<string>();
        for (const { channelId } of targetsOf(id)) {
          if (wanted.has(channelId)) has.add(channelId);
          else mutate("target.remove", { postId: id, channelId });
        }
        for (const channelId of body.channelIds) {
          if (has.has(channelId)) continue;
          chosenChannel(db, channelId);
          mutate("target.add", { id: newId(), postId: id, channelId });
        }
      }
      for (const service of networks) {
        const own = body.metadata?.[service];
        if (own === undefined) continue;
        if (own === null) {
          for (const { channelId } of targetsOf(id)) {
            if (readRow(db, "channel", channelId)?.network === service) {
              mutate("target.followPost", { postId: id, channelId });
            }
          }
          continue;
        }
        customize(id, service, own, { id: first.id, text });
      }

      if (keepsPlace) {
        if (edits) {
          // Back into the queue, at its place.
          share(id, "addToQueue", undefined);
          // If the post that was ahead has gone out meanwhile, so have
          // all that were before it: the front is the place then.
          const still = queue().some((post) => post.id === ahead);
          mutate("post.move", { id, afterId: still ? ahead : null });
        }
      } else if (keepsTime) {
        if (edits) {
          // The time that the row has, which can be one that an answer
          // does not say as it is: `apiTime`.
          share(id, "customScheduled", before.dueAt ?? undefined);
        }
      } else if (mode) {
        share(id, mode, time);
      }

      // A post that was held and is held still, at the time that it had,
      // has only been edited. The mutators took what the inbox said of
      // it away when the post was taken back, and said it anew, unread
      // and with a push message, when it was scheduled again. The devices
      // are not told a second time, and the inbox is left as it was: read
      // if somebody had read it, without the notification if somebody
      // had dismissed it.
      const after = postOf(db, id);
      if (before.heldAt !== null && keepsTime && after.heldAt !== null) {
        const anew = readRow(db, "notification", id);
        if (anew && anew.createdAt !== notice?.createdAt) {
          bench.dropPushesSince(pushMark, id);
          const seen = { id, createdAt: anew.createdAt };
          if (!notice) mutate("notification.dismiss", seen);
          else if (notice.readAt !== null) {
            mutate("notification.read", { notifications: [seen] });
          }
        }
      }
      return ok(postResource(postOf(db, id)));
    }

    case "deletePost":
      postOf(db, call.id);
      mutate("post.delete", { id: call.id });
      return ok(null, 204);

    case "movePost": {
      const { id } = call;
      const { afterId } = call.body;
      postOf(db, id);
      // The mutator leaves the post where it is when the other one is not
      // in the queue: two devices can reorder at once. A request that
      // names such a post is told so.
      if (
        afterId !== null &&
        (afterId === id || !queue().some((post) => post.id === afterId))
      ) {
        throw new ApiRefusal(
          400,
          "afterId: This is not another post of the queue",
          "afterId",
        );
      }
      mutate("post.move", { id, afterId });
      return ok(postResource(postOf(db, id)));
    }

    case "getPostingSchedule":
      return ok(postingSchedule());

    case "createMedia":
      makeFiles([call.file]);
      return ok(mediaResource(call.file.id), 201);

    case "refuseFiles":
      // Roll back the reservation consumption just as for a refusal here.
      // The Worker releases the places once it has deleted the files.
      throw new ApiRefusal(400, call.message, call.field);

    case "getMedia":
      return ok(mediaResource(call.id));

    case "putPostingSchedule": {
      const { body } = call;
      const before = settingsOf();
      const timeZone =
        body.timeZone === undefined
          ? undefined
          : canonicalTimeZone(body.timeZone);
      if (timeZone === null) {
        throw new ApiRefusal(
          400,
          "timeZone: This is not a time zone that pigy knows",
          "timeZone",
        );
      }
      const slots = readRows(db, "schedule_slot");
      const at = ({ weekday, minute }: { weekday: number; minute: number }) =>
        weekday * 24 * 60 + minute;
      const wanted = new Map(
        body.schedule.flatMap(({ day, times }) =>
          times.map((time) => {
            const slot = {
              weekday: apiDays.indexOf(day),
              minute: Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)),
            };
            return [at(slot), slot] as const;
          }),
        ),
      );
      const kept = new Set<number>();
      const removed = slots.filter((slot) => {
        if (!wanted.has(at(slot))) return true;
        kept.add(at(slot));
        return false;
      });
      const added = [...wanted].filter(([time]) => !kept.has(time));
      const zoneChanges =
        timeZone !== undefined && timeZone !== before.timeZone;
      const paused = body.paused ?? before.queuePaused;
      // Every change of a slot gives each post of the queue its time
      // anew, which is the one costly thing that a mutator does. While
      // the queue is paused its posts have no time, so the queue is
      // paused for the changes, in this transaction, and its posts are
      // given their times once, when it goes on. They get the times that
      // they would have got: the slots after now, in their order.
      const changes = removed.length > 0 || added.length > 0 || zoneChanges;
      if (changes && !before.queuePaused) {
        mutate("queue.setPaused", { paused: true });
      }
      if (zoneChanges) mutate("settings.setTimeZone", { timeZone });
      for (const { id } of removed) mutate("slot.remove", { id });
      for (const [, slot] of added)
        mutate("slot.add", { id: newId(), ...slot });
      if (settingsOf().queuePaused !== paused) {
        mutate("queue.setPaused", { paused });
      }
      return ok(postingSchedule());
    }
  }
}

/** A file and its description on one part. */
type Attachment = { mediaId: string; alt: string };

/**
 * Count stored and pending files against the limit for their kind.
 */
export function heldBytes(
  db: DrizzleSqliteDODatabase,
  kind: Row<"media">["kind"],
): number {
  const held = db
    .select({ bytes: sql<number>`coalesce(sum(${media.size}), 0)` })
    .from(media)
    .where(
      and(
        eq(media.kind, kind),
        ne(media.status, "failed"),
        isNull(media.originalGoneAt),
      ),
    )
    .get();
  return held?.bytes ?? 0;
}

/**
 * The question for a page of posts, the newest first: those of `status`,
 * or of every status, that go to `channelId`, or anywhere, after `from`.
 * Posts that somebody put aside are left out.
 *
 * Written so that SQLite walks down an index from where the page begins
 * and stops at its end, without a sort: `post_status_created_at_idx` with
 * a status, `post_created_at_idx` without. That takes one status, because
 * the posts of two are not in one order in the index, and the cursor as
 * one comparison of a row value: written with `or`, SQLite reads every
 * post before the cursor to get to it. A test reads the plan.
 */
export function postsPage(
  db: DrizzleSqliteDODatabase,
  query: {
    status?: Row<"post">["status"] | undefined;
    channelId?: string | undefined;
    from?: { id: string; createdAt: number } | undefined;
    limit: number;
  },
) {
  const { status, channelId, from } = query;
  return selectPosts(db)
    .where(
      and(
        status === undefined ? undefined : eq(posts.status, status),
        isNull(posts.trashedAt),
        channelId === undefined
          ? undefined
          : exists(
              db
                .select({ id: postTargets.id })
                .from(postTargets)
                .where(
                  and(
                    eq(postTargets.postId, posts.id),
                    eq(postTargets.channelId, channelId),
                  ),
                ),
            ),
        from &&
          sql`(${posts.createdAt}, ${posts.id}) < (${from.createdAt}, ${from.id})`,
      ),
    )
    .orderBy(desc(posts.createdAt), desc(posts.id))
    .limit(query.limit);
}

/**
 * The cursor of the page that ends with `post`: where the next one begins,
 * in a form that a query takes as it is.
 */
function cursorAt({ id, createdAt }: { id: string; createdAt: number }) {
  return btoa(`${createdAt}:${id}`)
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

/** Where a page that follows the cursor `cursor` begins, or null. */
function cursorOf(cursor: string): { id: string; createdAt: number } | null {
  let text: string;
  try {
    text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
  const [, createdAt, id] = /^(\d{1,16}):([0-9a-f-]{36})$/.exec(text) ?? [];
  return createdAt && id ? { createdAt: Number(createdAt), id } : null;
}
