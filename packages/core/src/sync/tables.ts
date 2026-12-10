import { z } from "zod";
import { idSchema } from "../id.ts";
import {
  audioCodecs,
  maxVideoBytes,
  mediaTypes,
  videoCodecs,
} from "../media/video.ts";
import { limitsSchema } from "../network/limits.ts";
import { networkSchema } from "../network/network.ts";

/**
 * The synced tables: the part of a workspace that its clients hold a copy
 * of. A row is described here exactly as it travels and as mutators see it,
 * on the server and in the browser. The server may keep more columns in the
 * same table. They are not listed here, so they never leave it.
 *
 * The schemas are strict: a row with a field that is not listed is refused,
 * not trimmed. Changing anything here changes what clients must understand,
 * so it goes with a new `syncSchemaVersion` in protocol.ts.
 */

/** The statuses of a post. They are Buffer's, like the public API. */
export const postStatuses = [
  "draft",
  "scheduled",
  "sending",
  "sent",
  "error",
] as const;

export const postStatusSchema = z.enum(postStatuses);

export type PostStatus = z.infer<typeof postStatusSchema>;

/**
 * The longest text of one part, in UTF-16 code units, which is what
 * `String.length` counts. It is far above what any network accepts and has
 * nothing to do with their limits: it keeps a row and a sync message small.
 */
export const maxPartTextLength = 10_000;

/**
 * The most parts that one text has: a post, and the text that an account
 * gets in its place. Far more than a thread that anybody reads.
 */
export const maxParts = 100;

/**
 * The longest text that an account is given in place of the post's own in
 * one step, all its parts together, in UTF-16 code units. The step is one
 * mutation, which has to fit one message of the sync protocol, also when
 * JSON writes every character as six.
 */
export const maxOwnTextLength = 40_000;

/** A time, in milliseconds since the Unix epoch. */
const timeSchema = z.number().int().nonnegative();

/** How a post that is `scheduled` was given its time. */
export const postModes = [
  /** Somebody chose the time. */
  "custom",
  /** It is in the queue, which gives it the next slot that is free. */
  "queue",
] as const;

export const postModeSchema = z.enum(postModes);

export type PostMode = z.infer<typeof postModeSchema>;

/** One piece of content. Its text is in its parts. */
export const postRowSchema = z.strictObject({
  id: idSchema,
  status: postStatusSchema,
  createdAt: timeSchema,
  /**
   * When the post or one of its parts last changed. Nothing changes a
   * post while it is `sending`, so this is then when it last began to be
   * sent: when it was published, or when a delivery was tried again
   * after all of them had ended.
   */
  updatedAt: timeSchema,
  /**
   * How the post was given the time at which it goes out, for one that is
   * `scheduled`, and for one that went out at that time. Null for a draft,
   * and for a post that somebody asked to be sent at once.
   */
  mode: postModeSchema.nullable(),
  /**
   * When the post is due, or was. For a `scheduled` post it is null while
   * the queue that it is in has no time for it: the queue is paused, or
   * the workspace has no slots. The mutators keep it for the posts of the
   * queue: a client never computes it.
   */
  dueAt: timeSchema.nullable(),
  /**
   * Where the post stands in the queue, for a `scheduled` post whose
   * `mode` is `queue`: the posts of the queue go out in the order of
   * these numbers. They only say the order: numbers are left out where a
   * post has left the queue, and one that came to the front can be below
   * zero. Null for every other post.
   */
  queuePosition: z.number().int().nullable(),
  /**
   * When the server found that the time of the post had passed too long
   * ago to send it still: see `lateMs`. The post stays `scheduled` and
   * goes nowhere until somebody gives it another time, sends it or takes
   * it back to the drafts. Null for every other post.
   */
  heldAt: timeSchema.nullable(),
  /**
   * When somebody put the post aside, for a `scheduled` post that was
   * deleted on the Queue screen: the first step of deleting it, which an
   * Undo takes back. Such a post is as good as gone: it is not due, has
   * no place in the queue and no time there, counts for nothing and is on
   * no screen. It keeps what says when it was to go out, for the Undo:
   * the time that somebody chose, or its place in the queue. The device
   * deletes it when its Undo is no longer offered, and the server does
   * `trashMs` after this time. Null for every other post.
   */
  trashedAt: timeSchema.nullable(),
});

/** What a post has of these when nothing says when it goes out. */
export const unscheduled = {
  mode: null,
  dueAt: null,
  queuePosition: null,
  heldAt: null,
  trashedAt: null,
} as const;

/**
 * How long a post that was put aside is kept, in milliseconds: a day. The
 * device that put it aside deletes it seconds later, when its notice with
 * the Undo has gone. This is for a device that never does: its window was
 * closed, or it left the workspace. Far longer than any Undo is offered,
 * a device without a connection included, whose mutations arrive
 * together: nothing is deleted under an Undo that could still come.
 */
export const trashMs = 24 * 60 * 60 * 1000;

/**
 * How late a post still goes out, in milliseconds: an hour. The server
 * sends a post when its time has come, which it can find out late: it was
 * out of service, or the post was scheduled on a device that had no
 * connection until after its time. Within the hour the post is sent as
 * soon as the server knows. After it, a post with a time that somebody
 * chose is held for them to decide, and a post of the queue takes the next
 * slot: a post that says "in ten minutes" is not sent the next morning.
 */
export const lateMs = 60 * 60 * 1000;

/**
 * One item of a thread. An ordinary post has a single part.
 *
 * A post has a text of its own, and an account can be given another in
 * its place: the parts of a post are those of its own text, whose
 * `targetId` is null, and those that one of its targets gets instead,
 * which name the target. A target that no part names gets the post's own.
 * Each of these texts is a thread of its own, with its own number of
 * parts.
 */
export const postPartRowSchema = z.strictObject({
  id: idSchema,
  postId: idSchema,
  /**
   * The target of the post that this part is written for, in place of the
   * post's own text. Null for a part of the post's own text.
   */
  targetId: idSchema.nullable(),
  /**
   * Where the part stands in its text: the parts of one text are read in
   * ascending order of `position`, then of `id`. The mutators that add,
   * remove and move a part number the parts of its text anew, from 0.
   */
  position: z.number().int().nonnegative(),
  text: z.string().max(maxPartTextLength),
});

/** `parts`, which are those of one post, in the order they are read in. */
export function inReadingOrder<Part extends { id: string; position: number }>(
  parts: readonly Part[],
): Part[] {
  return [...parts].sort(
    (a, b) => a.position - b.position || (a.id < b.id ? -1 : 1),
  );
}

/**
 * The parts of the post's own text among `parts`, which are those of one
 * post, in the order they are read in.
 */
export function ownParts<
  Part extends { id: string; position: number; targetId: string | null },
>(parts: readonly Part[]): Part[] {
  return inReadingOrder(parts.filter((part) => part.targetId === null));
}

/**
 * What the target `targetId` gets of `parts`, which are those of its post,
 * in the order they are read in: the text that was written for it, or the
 * post's own if there is none.
 */
export function partsFor<
  Part extends { id: string; position: number; targetId: string | null },
>(parts: readonly Part[], targetId: string): Part[] {
  const written = parts.filter((part) => part.targetId === targetId);
  return written.length > 0 ? inReadingOrder(written) : ownParts(parts);
}

/** Whether pigy can act for the account of a channel. */
export const channelStatuses = [
  /** It can, as far as pigy knows. */
  "connected",
  /**
   * The network no longer accepts the access that pigy was given. The
   * person has to connect the account again, which brings the channel back
   * to `connected`.
   */
  "needs_reconnect",
] as const;

export const channelStatusSchema = z.enum(channelStatuses);

export type ChannelStatus = z.infer<typeof channelStatusSchema>;

/**
 * The longest values that a channel holds. What an account is called comes
 * from its network, so it is as long as the network lets it be. These keep
 * a row small whatever a network sends.
 */
export const channelLimits = {
  accountIdLength: 300,
  handleLength: 300,
  nameLength: 300,
  urlLength: 2000,
} as const;

/** An address that a browser may load or follow: HTTPS, and nothing else. */
const httpsUrlSchema = z
  .string()
  .max(channelLimits.urlLength)
  .startsWith("https://");

/**
 * A connected social account. The row says whose account it is, for
 * display. What pigy acts for the account with, its credentials, is kept
 * by the server next to the row and is not part of it.
 */
export const channelRowSchema = z.strictObject({
  id: idSchema,
  network: networkSchema,
  /**
   * The network's own, permanent ID of the account. A workspace has at
   * most one channel per network and account.
   */
  accountId: z.string().min(1).max(channelLimits.accountIdLength),
  /** How the network addresses the account, such as "@ada@mastodon.example". */
  handle: z.string().min(1).max(channelLimits.handleLength),
  /** The name the person goes by. */
  name: z.string().min(1).max(channelLimits.nameLength),
  /** A picture of the account, or null. */
  avatarUrl: httpsUrlSchema.nullable(),
  /** The account's page on the network, or null. */
  profileUrl: httpsUrlSchema.nullable(),
  status: channelStatusSchema,
  /** When the account was last connected: when pigy got the access it has. */
  connectedAt: timeSchema,
  /**
   * When that access ends unless the person connects again before, on a
   * network where it does. Null where no end is known.
   */
  expiresAt: timeSchema.nullable(),
  /**
   * What the account may post, as its network said when it was last asked:
   * `validateContent` checks content against it, in the browser while
   * somebody types and on the server before a post is sent. Null until the
   * network has answered once.
   */
  limits: limitsSchema.nullable(),
  /** When the network last said so. Null with `limits`. */
  limitsCheckedAt: timeSchema.nullable(),
});

/** How far the delivery of a post to one channel has come. */
export const targetStatuses = [
  /** The channel is chosen. Nobody has asked for the post to be sent. */
  "pending",
  /**
   * The post is to be sent, and the target waits its turn: the deliveries
   * to one channel go out one after the other.
   */
  "queued",
  /** The post is on its way to the channel. */
  "sending",
  /** Every part is published. */
  "sent",
  /**
   * The delivery failed, and `error` says why. The parts that were
   * published before stay published, and are listed. It can be tried again.
   */
  "error",
  /**
   * The delivery ended and nobody knows how: a part may be published
   * without pigy knowing. A person has to look at the account before they
   * ask for another try. `error` says so.
   */
  "uncertain",
] as const;

export const targetStatusSchema = z.enum(targetStatuses);

export type TargetStatus = z.infer<typeof targetStatusSchema>;

/** The longest values that a target and the result of a part hold. */
export const targetLimits = {
  errorLength: 1000,
  remoteIdLength: 300,
} as const;

/**
 * The delivery of a post to one channel. A post has at most one target per
 * channel. The target outlives its channel: when the account is
 * disconnected, `channelId` names a channel that is no longer there.
 */
export const postTargetRowSchema = z.strictObject({
  id: idSchema,
  postId: idSchema,
  channelId: idSchema,
  status: targetStatusSchema,
  /**
   * How often the delivery was begun: 0 until the first time, and one more
   * for every time it is taken up again after a failure.
   */
  attempt: z.number().int().nonnegative(),
  /**
   * Why the delivery failed, for the person. Null unless the status is
   * `error` or `uncertain`.
   */
  error: z.string().min(1).max(targetLimits.errorLength).nullable(),
  /**
   * When the delivery was last asked for, by publishing the post or by
   * trying the target again. The targets of one channel are sent in this
   * order. Null while the target is `pending`.
   */
  queuedAt: timeSchema.nullable(),
  /** When the last part was published. Null unless the status is `sent`. */
  sentAt: timeSchema.nullable(),
  /**
   * Whether the delivery ended because the person disconnected its
   * account while it waited or was under way, and not by itself. Such a
   * target is in `error`, is never tried again, and is nothing that the
   * inbox tells of: the person did it.
   */
  disconnected: z.boolean(),
});

/**
 * Where one part of a post stands on the network of a target, once it is
 * published there. A thread goes out part by part, and so do these rows.
 */
export const targetPartResultRowSchema = z.strictObject({
  id: idSchema,
  targetId: idSchema,
  /**
   * One of the parts that the target gets: the post's own, or the ones
   * that were written for the target.
   */
  partId: idSchema,
  /**
   * The network's ID of the post that the part is in. Parts that a network
   * joins into one post share it.
   */
  remoteId: z.string().min(1).max(targetLimits.remoteIdLength),
  /**
   * A link to the post for people, or null: where the network gives none,
   * and for a simulated network, whose posts no browser can open.
   */
  url: httpsUrlSchema.nullable(),
});

/** What the server last learned of the stats of a delivery. */
export const metricStatuses = [
  /** The network said how the post is doing: the counts. */
  "counted",
  /**
   * pigy has no stats of the post, `reason` says why: its network has none
   * for pigy, as LinkedIn, the access of the channel does not reach them,
   * as on Threads for an account that was connected before pigy asked for
   * the permission, or the account has to be connected again. The server
   * asks again at the next moment of `metricMoments` where that may
   * change. It also says so where it stops reading without stats: the
   * account was disconnected, or the network did not give them by the
   * last moment.
   */
  "unavailable",
  /**
   * The network no longer has the post: somebody deleted it there. The
   * server asks no more.
   */
  "gone",
] as const;

export const metricStatusSchema = z.enum(metricStatuses);

export type MetricStatus = z.infer<typeof metricStatusSchema>;

/**
 * When the server reads the stats of a delivery, in milliseconds after it
 * was sent: at once, which says whether the network gives any, then after
 * ten minutes, which is when the first people have seen a post and a
 * person who has just published looks, then after an hour, six hours, a
 * day, three days, a week and 30 days. Never again after that: a post
 * that is a month old has had what it gets.
 */
export const metricMoments = [
  0,
  10 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  3 * 24 * 60 * 60 * 1000,
  7 * 24 * 60 * 60 * 1000,
  30 * 24 * 60 * 60 * 1000,
] as const;

/** A count of the stats of a post: null where the network has none. */
const countSchema = z.number().int().nonnegative().nullable();

/**
 * How a post that a delivery published is doing on its network, as the
 * server last read it: of the first part, which is the post that people
 * see in their feed and what a thread is liked and shared as. A delivery
 * that is `sent` gets a row with the first read, soon after it was sent:
 * until then it has none. Only the server writes it, with `metric.record`,
 * and it goes with its target.
 */
export const metricRowSchema = z.strictObject({
  /** The ID of the target that it is about: a delivery has one at most. */
  id: idSchema,
  status: metricStatusSchema,
  /**
   * The counts as the network said them at `countedAt`, each null where
   * the network has no such count. A row that is `unavailable` or `gone`
   * keeps the counts of the read before, if there was one.
   */
  likes: countSchema,
  reposts: countSchema,
  replies: countSchema,
  quotes: countSchema,
  views: countSchema,
  /** When the counts were read. Null if they never were. */
  countedAt: timeSchema.nullable(),
  /** Why the stats are `unavailable`, for the person. Null otherwise. */
  reason: z.string().min(1).max(targetLimits.errorLength).nullable(),
});

/** What a notification of the inbox is about. */
export const notificationKinds = [
  /**
   * A post has ended and has not arrived everywhere: a delivery of it has
   * failed, or nobody knows how one ended. `postId` names the post.
   */
  "post_failed",
  /**
   * A scheduled post was not sent at its time: the server found the time
   * more than `lateMs` late, and holds the post until somebody sends it,
   * gives it another time or takes it back. `postId` names the post.
   */
  "post_held",
  /**
   * A network no longer takes the access of a channel, which has to be
   * connected again. `channelId` names the channel.
   */
  "channel_needs_reconnect",
  /**
   * The access of a channel ends in a week, on a network where it ends by
   * a date. `channelId` names the channel.
   */
  "channel_expiring",
] as const;

export const notificationKindSchema = z.enum(notificationKinds);

export type NotificationKind = z.infer<typeof notificationKindSchema>;

/**
 * How long before the access of a channel ends the person is told, in
 * milliseconds: a week.
 */
export const expiryNoticeMs = 7 * 24 * 60 * 60 * 1000;

/**
 * Something that the person has to hear of and may have to deal with, in
 * the inbox of the app. There is at most one about a post and one about a
 * channel: its `id` is the ID of what it is about. It goes when what it is
 * about is dealt with or gone, when the person dismisses it, and when it
 * is old.
 */
export const notificationRowSchema = z.strictObject({
  /** The ID of the post or of the channel that it is about. */
  id: idSchema,
  kind: notificationKindSchema,
  /** The post that it is about, or null. */
  postId: idSchema.nullable(),
  /** The channel that it is about, or null. */
  channelId: idSchema.nullable(),
  /** When what it tells of happened, or happened again. */
  createdAt: timeSchema,
  /** When the person read it, on any device. Null until then. */
  readAt: timeSchema.nullable(),
});

/**
 * A slot of the queue: a time of the week, on the clocks of the time zone
 * of the workspace, at which the queue sends its next post. A workspace
 * has at most one slot per weekday and time.
 */
export const scheduleSlotRowSchema = z.strictObject({
  id: idSchema,
  /** 0 for Sunday to 6 for Saturday, as `Date.getDay()` has it. */
  weekday: z.number().int().min(0).max(6),
  /** Minutes since midnight: 0 to 1439. */
  minute: z.number().int().min(0).max(1439),
});

/**
 * The most posts that a workspace has scheduled at a time, those of the
 * queue included. Every change of the queue gives each of its posts its
 * time, on the server and on every device, so this is what bounds the
 * cost of one.
 */
export const maxScheduled = 500;

/** The most slots that a workspace has. */
export const maxSlots = 200;

/**
 * The ID of the one row of `settings`: every client and the server have to
 * name the same row without having seen it.
 */
export const settingsId = "00000000-0000-7000-8000-000000000000";

/** The longest name of a time zone. */
export const maxTimeZoneLength = 64;

/**
 * What a workspace has set. The table has one row at most, under
 * `settingsId`. A workspace without the row has set nothing:
 * `defaultSettings`.
 */
export const settingsRowSchema = z.strictObject({
  id: z.literal(settingsId),
  /**
   * The time zone that the slots of the queue are in, and that the app
   * shows times in: an IANA name such as "Europe/Rome". Null until one is
   * set, which the app does with the zone of the device on which the
   * first slot is added or the first post is scheduled. Until then the
   * slots are in UTC.
   */
  timeZone: z.string().min(1).max(maxTimeZoneLength).nullable(),
  /**
   * The queue is paused: none of its posts goes out, and none has a time.
   * A post with a time that somebody chose goes out all the same.
   */
  queuePaused: z.boolean(),
});

/** The settings of a workspace that has set nothing. */
export const defaultSettings: z.infer<typeof settingsRowSchema> = {
  id: settingsId,
  timeZone: null,
  queuePaused: false,
};

/** The time zone of a workspace that has set none. */
export const defaultTimeZone = "UTC";

/** What a row of `media` is: an image, or since phase 8 a video. */
export const mediaKinds = ["image", "video"] as const;

export type MediaKind = (typeof mediaKinds)[number];

/** How far an image has come on its way to the server. */
export const mediaStatuses = [
  /**
   * The row is there and the bytes are not, or not all of them, or the
   * server has not read them yet. What the row says of the image is what
   * the device that made it found in the file.
   */
  "uploading",
  /**
   * The server has the image and has read it: what the row says of it is
   * what the server found.
   */
  "ready",
  /** The server did not take the file, or never got it. `error` says why. */
  "failed",
] as const;

export const mediaStatusSchema = z.enum(mediaStatuses);

export type MediaStatus = z.infer<typeof mediaStatusSchema>;

/**
 * The most images of one part. No network takes more in a post of its
 * own. A part has one video at most, and then no images.
 */
export const maxImagesPerPart = 4;

/**
 * The longest description of an image, in UTF-16 code units. It is above
 * what any network takes, whose limits `validateContent` checks, and keeps
 * a row small.
 */
export const maxAltLength = 5000;

/** The longest values that a media row holds. */
export const mediaRowLimits = {
  nameLength: 255,
  errorLength: 300,
} as const;

/**
 * The most images of a workspace that are on their way to the server at a
 * time. A device makes the row before it sends the first byte, also
 * without a connection, so this is what keeps a workspace from being
 * filled with rows that nothing stands behind.
 */
export const maxUploading = 40;

/**
 * An image of the workspace. The row says what the image is, for
 * display and for the checks before a post goes out. The bytes are the
 * server's: a row is nothing without them, and only the server says that
 * they are there.
 *
 * A device makes the row, as `uploading`, with what it read in the file,
 * and uploads the file then. The server reads the bytes itself and says
 * what it found: the row is `ready` with that, or `failed`.
 */
export const mediaRowSchema = z.strictObject({
  id: idSchema,
  /**
   * An image, or a video. `type` is one of its kind, and so are the
   * fields below: those of a video are null for an image.
   */
  kind: z.enum(mediaKinds),
  status: mediaStatusSchema,
  /** The name of the file on the device that it came from, for display. */
  name: z.string().max(mediaRowLimits.nameLength),
  type: z.enum(mediaTypes),
  /**
   * How many bytes: of the file while the row is `uploading`, and of the
   * copy that the server keeps from then on, which has the picture and
   * not what a camera wrote next to it. A video's copy is as long as
   * its file.
   */
  size: z.number().int().positive().max(maxVideoBytes),
  /** In pixels, as the picture is shown. */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /**
   * Whether the picture moves as a GIF does, with several frames. False
   * for a video, which is a kind of its own.
   */
  animated: z.boolean(),
  /** How long a video plays, in milliseconds. Null for an image. */
  duration: z.number().int().positive().nullable(),
  /**
   * The frames a second of a video, on average, or null for an image and
   * for a video whose file does not say.
   */
  frameRate: z.number().positive().nullable(),
  /** How the picture of a video is coded. Null for an image. */
  videoCodec: z.enum(videoCodecs).nullable(),
  /** How the sound of a video is coded. Null for an image, and a video without sound. */
  audioCodec: z.enum(audioCodecs).nullable(),
  createdAt: timeSchema,
  /** Why the server has no image for the row. Null unless `failed`. */
  error: z.string().min(1).max(mediaRowLimits.errorLength).nullable(),
  /**
   * When the server let go of the image itself, some time after the last
   * post that it is in was sent everywhere: section 10 of PLAN.md. A
   * small picture of it is kept. Null while the image is there.
   */
  originalGoneAt: timeSchema.nullable(),
});

/**
 * An image in a part of a post. The images of a part are shown in
 * ascending order of `position`, then of `id`, as its parts are read. An
 * image can be in several parts: in the text of a post and in the one
 * that an account gets in its place.
 */
export const partMediaRowSchema = z.strictObject({
  id: idSchema,
  partId: idSchema,
  mediaId: idSchema,
  position: z.number().int().nonnegative(),
  /** What the picture shows, for whoever cannot see it. */
  alt: z.string().max(maxAltLength),
});

/** The schema of a row of every synced table, by the name of the table. */
export const rowSchemas = {
  post: postRowSchema,
  post_part: postPartRowSchema,
  channel: channelRowSchema,
  post_target: postTargetRowSchema,
  target_part_result: targetPartResultRowSchema,
  metric: metricRowSchema,
  notification: notificationRowSchema,
  schedule_slot: scheduleSlotRowSchema,
  settings: settingsRowSchema,
  media: mediaRowSchema,
  part_media: partMediaRowSchema,
} as const;

export type TableName = keyof typeof rowSchemas;

export const tableNames = Object.keys(rowSchemas) as [
  TableName,
  ...TableName[],
];

/** A row of the synced table `Table`. */
export type Row<Table extends TableName> = z.infer<(typeof rowSchemas)[Table]>;
