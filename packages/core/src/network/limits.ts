import { z } from "zod";
import { type ImageType, imageTypes } from "../media/image.ts";
import {
  audioCodecs,
  codecNames,
  formatDuration,
  type VideoType,
  videoCodecs,
  videoTypes,
} from "../media/video.ts";
import type { Environment } from "../workspace.ts";
import { countBlueskyCharacters, utf8Length } from "./bluesky.ts";
import type { ContentVideo, PostContent } from "./content.ts";
import { countLinkedInCharacters, joinLinkedInParts } from "./linkedin.ts";
import { countMastodonCharacters } from "./mastodon.ts";
import { countThreadsCharacters } from "./threads.ts";

/**
 * What an account accepts in a post. The limits are data, so that they can
 * be stored with a channel and reach the browser, which counts while
 * somebody types. They name their network, because the network decides how
 * a text is counted: `countCharacters` and `validateContent` go by it.
 *
 * A network is added here when its adapter is: its limits as a schema of
 * its own in the union, and its way of counting in `countCharacters`.
 */

/**
 * What an account takes of a video. Nothing is made of a video for a
 * network: a Worker cannot transcode. So a video that is more than one of
 * these keeps the post from going out to the account, and the editor says
 * which and why, as `validateContent` does on the server.
 */
export const videoLimitsSchema = z.strictObject({
  /** The most bytes of the file. */
  maxBytes: z.number().int().positive(),
  /** The longest it may play, in milliseconds. */
  maxDuration: z.number().int().positive(),
  /** The shortest, in milliseconds: 0 for any. */
  minDuration: z.number().int().nonnegative(),
  /** The most pixels of the picture, width times height, or null for no limit. */
  maxPixels: z.number().int().positive().nullable(),
  /** The most pixels across the picture as it is shown, or null for no limit. */
  maxWidth: z.number().int().positive().nullable(),
  /** The most frames a second, or null for no limit. */
  maxFrameRate: z.number().positive().nullable(),
  /** The fewest frames a second, or null for no limit. */
  minFrameRate: z.number().positive().nullable(),
  /** Empty when the instance lists no video type that pigy supports. */
  types: z.array(z.enum(videoTypes)),
  /** How the picture may be coded. */
  videoCodecs: z.array(z.enum(videoCodecs)).min(1),
  /** How the sound may be coded. A video without sound is taken by all. */
  audioCodecs: z.array(z.enum(audioCodecs)),
  /**
   * The longest description of a video, in characters, or null where the
   * network keeps none: the editor then says that it is not sent.
   */
  maxAltLength: z.number().int().positive().nullable(),
  /** Maximum width divided by height. Threads allows taller portraits. */
  maxAspectRatio: z.number().positive().nullable(),
});

export type VideoLimits = z.infer<typeof videoLimitsSchema>;

/**
 * What an account takes of images. Where an image of a post is more than
 * `maxImageBytes` or `maxImagePixels`, or of a type that is not among
 * `imageTypes`, pigy makes a smaller one for the network, `variantFor`,
 * so none of the three keeps a post from going out. The others do.
 */
export const mediaLimitsSchema = z.strictObject({
  /** The most images in one post. */
  maxImages: z.number().int().positive(),
  /** The most bytes of one image. */
  maxImageBytes: z.number().int().positive(),
  /** The most pixels of one image, width times height, or null for no limit. */
  maxImagePixels: z.number().int().positive().nullable(),
  /** The types that the network takes as they are. JPEG is always one. */
  imageTypes: z.array(z.enum(imageTypes)).min(1),
  /** Whether a picture that moves stays one there. */
  animated: z.boolean(),
  /** The longest description of an image, in characters. */
  maxAltLength: z.number().int().positive(),
  /**
   * How much longer one side of an image may be than the other: 10 for
   * ten to one. Null for no limit.
   */
  maxAspectRatio: z.number().positive().nullable(),
  /**
   * What the account takes of a video. Left out by limits that were read
   * before pigy published videos: `videoLimitsOf` has what stands in then.
   */
  video: videoLimitsSchema.optional(),
});

export type MediaLimits = z.infer<typeof mediaLimitsSchema>;

/**
 * The limits of an account on Mastodon. They are those of its instance and
 * are read from it, never assumed: instances choose their own.
 */
export const mastodonLimitsSchema = z.strictObject({
  network: z.literal("mastodon"),
  /** The most characters in one post, counted the way Mastodon counts. */
  maxCharacters: z.number().int().positive(),
  /** What every link counts as, however long it is. */
  charactersPerUrl: z.number().int().nonnegative(),
  /**
   * What the instance takes of images. Left out by limits that were read
   * before pigy asked: `mediaLimitsOf` has what stands in then.
   */
  media: mediaLimitsSchema.optional(),
});

/**
 * The limits of an account on Bluesky. They are the same for every account:
 * the schema of a post sets them, `blueskyMaxCharacters` and
 * `blueskyMaxBytes`. They are data all the same, so that a channel holds
 * the limits that its network had when it was asked.
 */
export const blueskyLimitsSchema = z.strictObject({
  network: z.literal("bluesky"),
  /** The most characters in one post: grapheme clusters. */
  maxCharacters: z.number().int().positive(),
  /**
   * The most bytes that the text of one post takes in UTF-8. A text can be
   * within `maxCharacters` and over this.
   */
  maxBytes: z.number().int().positive(),
  media: mediaLimitsSchema.optional(),
});

/**
 * The limits of an account on LinkedIn. They are the same for every
 * account, `linkedInMaxCharacters`, and data all the same, as those of
 * Bluesky are.
 */
export const linkedInLimitsSchema = z.strictObject({
  network: z.literal("linkedin"),
  /**
   * The most characters in one post, counted the way LinkedIn counts. A
   * thread is one post there, so its parts have to fit together.
   */
  maxCharacters: z.number().int().positive(),
  media: mediaLimitsSchema.optional(),
});

/**
 * The limits of an account on Threads. They are the same for every
 * account, `threadsMaxCharacters`, and data all the same, as those of
 * Bluesky are.
 */
export const threadsLimitsSchema = z.strictObject({
  network: z.literal("threads"),
  /**
   * The most characters in one post, counted the way Threads counts: an
   * emoji as the bytes that it takes.
   */
  maxCharacters: z.number().int().positive(),
  media: mediaLimitsSchema.optional(),
});

export const limitsSchema = z.discriminatedUnion("network", [
  blueskyLimitsSchema,
  linkedInLimitsSchema,
  mastodonLimitsSchema,
  threadsLimitsSchema,
]);

export type Limits = z.infer<typeof limitsSchema>;

const megabyte = 1024 * 1024;

/**
 * What each network takes of images where the limits of an account do not
 * say: on Bluesky, LinkedIn and Threads, where it is the same for every
 * account, and on a Mastodon instance that was asked before pigy read
 * what it says of media.
 *
 * - Mastodon: the defaults of the software. An instance says its own in
 *   `configuration.media_attachments` and `configuration.statuses`.
 * - Bluesky: the lexicon `app.bsky.embed.images` has four images of a
 *   million bytes each. It has no limit for the description: GUESS, the
 *   2000 that Bluesky's own app stops at. A GIF is a still picture in an
 *   image embed: GUESS.
 * - LinkedIn: GUESS, all of it. The Images API documents JPG, PNG and GIF
 *   and 36,152,320 pixels, a description of 4086 characters, and 2 to 20
 *   images in a post of several. The bytes it takes are not documented:
 *   8 MB is what its upload took in practice. A thread is one post there,
 *   so the 20 are of all its parts together: `validateContent`.
 * - Threads: the documentation of its API has JPEG and PNG, 8 MB, a
 *   shape of ten to one at most and 20 items in a carousel. The
 *   publishing reference allows 1000 characters for a description.
 */
export const defaultMediaLimits: {
  readonly [Name in Limits["network"]]: MediaLimits;
} = {
  mastodon: {
    maxImages: 4,
    maxImageBytes: 16 * megabyte,
    maxImagePixels: 33_177_600,
    imageTypes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
    animated: true,
    maxAltLength: 1500,
    maxAspectRatio: null,
  },
  bluesky: {
    maxImages: 4,
    maxImageBytes: 1_000_000,
    maxImagePixels: null,
    imageTypes: ["image/jpeg", "image/png", "image/webp"],
    animated: false,
    maxAltLength: 2000,
    maxAspectRatio: null,
  },
  linkedin: {
    maxImages: 20,
    maxImageBytes: 8 * megabyte,
    maxImagePixels: 36_152_320,
    imageTypes: ["image/jpeg", "image/png", "image/gif"],
    animated: true,
    maxAltLength: 4086,
    maxAspectRatio: null,
  },
  threads: {
    maxImages: 20,
    maxImageBytes: 8 * megabyte,
    maxImagePixels: null,
    imageTypes: ["image/jpeg", "image/png"],
    animated: false,
    maxAltLength: 1000,
    maxAspectRatio: 10,
  },
};

/** What the account of `limits` takes of images. */
export function mediaLimitsOf(limits: Limits): MediaLimits {
  return limits.media ?? defaultMediaLimits[limits.network];
}

const minute = 60 * 1000;

/**
 * What each network takes of a video where the limits of an account do
 * not say: everywhere but on a Mastodon instance that says its own.
 * PLAN.md section 19 lists every guess.
 *
 * - Mastodon: the defaults of the software, 4.3 on: 99 MiB, a picture of
 *   3840 by 2160 pixels at most and 120 frames a second. It has no limit
 *   of length. It encodes what it does not play as it is, so every codec
 *   that pigy knows is taken. An instance says its own in
 *   `configuration.media_attachments`.
 * - Bluesky: app.bsky.video.uploadVideo takes MP4. pigy limits the
 *   upload to 100 MB and the description to 1000 characters. The
 *   300 MB of app.bsky.embed.video is for the encoded blob. GUESS:
 *   three minutes and the codecs of a phone, H.264 or HEVC with AAC,
 *   MP3 or Opus.
 * - LinkedIn: the Videos API, MP4 of 75 KB to 500 MB that plays 3 seconds
 *   to 30 minutes. GUESS: H.264 and AAC. The Posts API shows a title for
 *   a video but no alternative text.
 * - Threads: the documentation of its API: MOV or MP4 of a
 *   gigabyte, five minutes, H.264 or HEVC with AAC, 23 to 60 frames a
 *   second, 1920 pixels across at most and a width to height ratio
 *   from 0.01 to 10.
 */
export const defaultVideoLimits: {
  readonly [Name in Limits["network"]]: VideoLimits;
} = {
  mastodon: {
    maxBytes: 99 * megabyte,
    maxDuration: 24 * 60 * minute,
    minDuration: 0,
    maxPixels: 8_294_400,
    maxWidth: null,
    maxFrameRate: 120,
    minFrameRate: null,
    types: ["video/mp4", "video/quicktime"],
    videoCodecs: ["h264", "hevc", "av1", "vp9"],
    audioCodecs: ["aac", "mp3", "opus", "ac3", "eac3", "alac", "flac", "pcm"],
    maxAltLength: 1500,
    maxAspectRatio: null,
  },
  bluesky: {
    maxBytes: 100_000_000,
    maxDuration: 3 * minute,
    minDuration: 0,
    maxPixels: null,
    maxWidth: null,
    maxFrameRate: null,
    minFrameRate: null,
    types: ["video/mp4"],
    videoCodecs: ["h264", "hevc"],
    audioCodecs: ["aac", "mp3", "opus"],
    maxAltLength: 1000,
    maxAspectRatio: null,
  },
  linkedin: {
    maxBytes: 500_000_000,
    maxDuration: 30 * minute,
    minDuration: 3000,
    maxPixels: null,
    maxWidth: null,
    maxFrameRate: null,
    minFrameRate: null,
    types: ["video/mp4"],
    videoCodecs: ["h264"],
    audioCodecs: ["aac"],
    maxAltLength: null,
    maxAspectRatio: null,
  },
  threads: {
    maxBytes: 1_000_000_000,
    maxDuration: 5 * minute,
    minDuration: 1,
    maxPixels: null,
    maxWidth: 1920,
    maxFrameRate: 60,
    minFrameRate: 23,
    types: ["video/mp4", "video/quicktime"],
    videoCodecs: ["h264", "hevc"],
    audioCodecs: ["aac"],
    maxAltLength: 1000,
    maxAspectRatio: 10,
  },
};

// A rule of every LinkedIn post, including for channels whose cached
// limits predate video publishing. No new field in the synced limits.
const linkedInMinVideoBytes = 75_000;

/** What the account of `limits` takes of a video. */
export function videoLimitsOf(limits: Limits): VideoLimits {
  return limits.media?.video ?? defaultVideoLimits[limits.network];
}

/**
 * The most bytes of a video that the simulated networks of a sandbox
 * take: 24 MiB. A request to a simulated network crosses into the object
 * of its world whole, as plain data, and a call into an object carries
 * 32 MiB at most; the world keeps 48 MiB of what it was sent,
 * `maxBlobBytes` of @pigy/simulators/world. So the limits of a channel
 * in a sandbox say this of a video, `sandboxLimits`, and the editor
 * tells a person who attaches a longer one, as for every limit.
 */
export const maxWorldVideoBytes = 24 * 1024 * 1024;

function sandboxVideoBytes(limits: VideoLimits | null): number {
  return limits
    ? Math.min(limits.maxBytes, maxWorldVideoBytes)
    : maxWorldVideoBytes;
}

/** The limits of an account in a sandbox: those of its network, with a video of `maxWorldVideoBytes` at most. */
export function sandboxLimits(limits: Limits): Limits {
  const video = videoLimitsOf(limits);
  return {
    ...limits,
    media: {
      ...mediaLimitsOf(limits),
      video: {
        ...video,
        maxBytes: sandboxVideoBytes(video),
      },
    },
  };
}

/**
 * Why `video` is more than an account with `limits` takes, in words for
 * people, each with the rule that it breaks: nothing, if it is taken.
 * Nothing is made of a video for a network, so each of these keeps it
 * from the account.
 */
export function videoRefusals(
  limits: VideoLimits | null,
  service: Limits["network"],
  video: Pick<
    ContentVideo,
    | "type"
    | "size"
    | "width"
    | "height"
    | "duration"
    | "frameRate"
    | "videoCodec"
    | "audioCodec"
  >,
  environment: Environment = "live",
): { rule: VideoRule; message: string }[] {
  const network = networkNames[service];
  const refusals: { rule: VideoRule; message: string }[] = [];
  const megabytes = (bytes: number) =>
    `${Math.round((bytes / megabyte) * 10) / 10} MB`;
  if (limits?.types.length === 0) {
    return [
      {
        rule: "type",
        message: `cannot be sent because ${network} takes no video in a format that pigy supports`,
      },
    ];
  }
  if (limits && !limits.types.includes(video.type)) {
    refusals.push({
      rule: "type",
      message: `is ${videoTypeNames[video.type]}, and ${network} takes ${limits.types.map((type) => videoTypeNames[type]).join(" and ")}`,
    });
  }
  // The sandbox has a limit of its own even if the instance did not answer.
  const maxBytes =
    environment === "sandbox" ? sandboxVideoBytes(limits) : limits?.maxBytes;
  if (maxBytes !== undefined && video.size > maxBytes) {
    const size = megabytes(video.size);
    const limit = megabytes(maxBytes);
    // Rounding can make the two sizes look equal.
    const extra = video.size - maxBytes;
    const howMuch =
      size === limit
        ? `${extra} ${extra === 1 ? "byte" : "bytes"} over the limit`
        : size;
    refusals.push({
      rule: "bytes",
      message: `is ${howMuch}, and ${network} takes ${limit} at most`,
    });
  }
  if (service === "linkedin" && video.size < linkedInMinVideoBytes) {
    refusals.push({
      rule: "bytes",
      message: `is ${video.size.toLocaleString("en-US")} bytes, and LinkedIn takes ${linkedInMinVideoBytes.toLocaleString("en-US")} bytes at least`,
    });
  }
  if (!limits) return refusals;
  if (video.duration > limits.maxDuration) {
    refusals.push({
      rule: "duration",
      message: `plays ${formatDuration(video.duration)}, and ${network} takes ${formatDuration(limits.maxDuration)} at most`,
    });
  }
  if (video.duration < limits.minDuration) {
    refusals.push({
      rule: "duration",
      message: `plays ${formatDuration(video.duration)}, and ${network} takes ${formatDuration(limits.minDuration)} at least`,
    });
  }
  if (
    limits.maxPixels !== null &&
    video.width * video.height > limits.maxPixels
  ) {
    refusals.push({
      rule: "size",
      message: `has a picture of ${video.width} by ${video.height} pixels, which is more than ${network} takes`,
    });
  } else if (limits.maxWidth !== null && video.width > limits.maxWidth) {
    refusals.push({
      rule: "size",
      message: `is ${video.width} pixels across, and ${network} takes ${limits.maxWidth} at most`,
    });
  }
  if (video.frameRate !== null) {
    const rate = Math.round(video.frameRate * 100) / 100;
    // A phone records 60 frames a second a little unevenly, and the
    // average is then 60.02. What rounds to the limit is within it.
    const nearest = Math.round(video.frameRate);
    if (
      limits.maxFrameRate !== null &&
      Math.min(video.frameRate, nearest) > limits.maxFrameRate
    ) {
      refusals.push({
        rule: "frame_rate",
        message: `has ${rate} frames a second, and ${network} takes ${limits.maxFrameRate} at most`,
      });
    }
    if (
      limits.minFrameRate !== null &&
      Math.max(video.frameRate, nearest) < limits.minFrameRate
    ) {
      refusals.push({
        rule: "frame_rate",
        message: `has ${rate} frames a second, and ${network} takes ${limits.minFrameRate} at least`,
      });
    }
  }
  if (!limits.videoCodecs.includes(video.videoCodec)) {
    refusals.push({
      rule: "codec",
      message: `has a picture in ${codecNames[video.videoCodec]}, and ${network} takes ${limits.videoCodecs.map((codec) => codecNames[codec]).join(" and ")}`,
    });
  }
  if (
    video.audioCodec !== null &&
    !limits.audioCodecs.includes(video.audioCodec)
  ) {
    // "A, B and C": "en" by itself has a comma before the "and".
    const names = new Intl.ListFormat("en-GB").format(
      limits.audioCodecs.map((codec) => codecNames[codec]),
    );
    refusals.push({
      rule: "codec",
      message: `has sound in ${codecNames[video.audioCodec]}, and ${network} takes ${names}. Export the video with AAC sound, which every network takes`,
    });
  }
  if (limits.maxAspectRatio !== null) {
    const ratio = video.width / video.height;
    const minRatio = service === "threads" ? 0.01 : 1 / limits.maxAspectRatio;
    if (ratio < minRatio || ratio > limits.maxAspectRatio) {
      refusals.push({
        rule: "shape",
        message: `has a width to height ratio outside the range ${network} takes, from ${minRatio}:1 to ${limits.maxAspectRatio}:1`,
      });
    }
  }
  return refusals;
}

/** What a rule of `videoRefusals` is about. */
export type VideoRule =
  | "type"
  | "bytes"
  | "duration"
  | "size"
  | "frame_rate"
  | "codec"
  | "shape";

/** The names of the containers, for people. */
export const videoTypeNames: Record<VideoType, string> = {
  "video/mp4": "MP4",
  "video/quicktime": "QuickTime",
};

/**
 * The image that is made of another for a network: the type to make it
 * in, and what it has to stay within.
 */
export type Variant = {
  type: ImageType;
  maxBytes: number;
  /** Null for no limit. */
  maxPixels: number | null;
};

/**
 * What has to be made of `image` for an account with `limits`, or null if
 * the network takes the image as it is. A picture that moves and has to
 * be made anew is a still one afterwards, and so is one that goes to a
 * network on which nothing moves.
 */
export function variantFor(
  limits: MediaLimits,
  image: {
    type: ImageType;
    size: number;
    width: number;
    height: number;
    animated?: boolean | undefined;
  },
): Variant | null {
  const taken = limits.imageTypes.includes(image.type);
  const still = !image.animated || limits.animated;
  if (
    taken &&
    still &&
    image.size <= limits.maxImageBytes &&
    (limits.maxImagePixels === null ||
      image.width * image.height <= limits.maxImagePixels)
  ) {
    return null;
  }
  // A drawing stays a PNG where that is taken, with its sharp edges and
  // what it lets shine through. Everything else becomes a JPEG, which
  // every network takes: a photo, and whatever the network has no type
  // for. A GIF that is made anew is one picture: a PNG, as it was drawn.
  const type: ImageType =
    (image.type === "image/png" || image.type === "image/gif") &&
    limits.imageTypes.includes("image/png")
      ? "image/png"
      : "image/jpeg";
  return {
    type,
    maxBytes: limits.maxImageBytes,
    maxPixels: limits.maxImagePixels,
  };
}

/** A name for a variant: the same for the same variant, and for no other. */
export function variantName({ type, maxBytes, maxPixels }: Variant): string {
  return `${type.slice("image/".length)}-${maxBytes}-${maxPixels ?? 0}`;
}

/** The length of a description of an image as the networks count it. */
export const countAltCharacters = (alt: string) => [...alt].length;

/** The length of `text` as the network of `limits` counts it. */
export function countCharacters(limits: Limits, text: string): number {
  switch (limits.network) {
    case "bluesky":
      return countBlueskyCharacters(text);
    case "linkedin":
      return countLinkedInCharacters(text);
    case "mastodon":
      return countMastodonCharacters(text, limits.charactersPerUrl);
    case "threads":
      return countThreadsCharacters(text);
  }
}

/** What each network is called, for people. */
export const networkNames: { readonly [Name in Limits["network"]]: string } = {
  bluesky: "Bluesky",
  linkedin: "LinkedIn",
  mastodon: "Mastodon",
  threads: "Threads",
};

/**
 * The longest text that pigy publishes to one account, all its parts
 * together, in UTF-16 code units, which is what `String.length` counts.
 * It is no network's limit but pigy's own: the text that a delivery
 * publishes is kept by the platform with the step of the workflow that
 * read it, and a step may return about a megabyte. This is far below
 * that, also when every character is written as six bytes, and far above
 * a thread that anybody reads: a hundred parts of a thousand characters.
 * Only an account whose server takes very long posts can reach it.
 */
export const maxContentLength = 100_000;

/** Something that keeps content from being published to a network. */
export type ContentIssue = {
  /**
   * Which part it is about, counted from 0, or null for what is about
   * the whole text.
   */
  part: number | null;
  /** For people. */
  message: string;
} & (
  | { code: "empty" }
  | { code: "too_long"; characters: number; maxCharacters: number }
  /**
   * Every part fits, and the parts together do not, on a network that
   * makes one post of a thread. `part` is the first part that no longer
   * fits, and `characters` the length of the whole post.
   */
  | { code: "too_long_together"; characters: number; maxCharacters: number }
  /**
   * The text is within the characters that the network allows and takes
   * more bytes than it allows: on a network that limits both.
   */
  | { code: "too_many_bytes"; bytes: number; maxBytes: number }
  /**
   * The parts together are longer than pigy publishes to one account,
   * `maxContentLength`, whatever the network would take.
   */
  | { code: "too_much_text"; length: number; maxLength: number }
  /** More images than the network takes in one post. */
  | { code: "too_many_images"; images: number; maxImages: number }
  /** The description of the image `image` of the part, from 0, is too long. */
  | {
      code: "alt_too_long";
      image: number;
      characters: number;
      maxCharacters: number;
    }
  /** The image `image` of the part is of a shape that the network refuses. */
  | { code: "image_shape"; image: number }
  /**
   * The image `image` of the part cannot be published as things are: see
   * `missing` of an image of a content.
   */
  | {
      code: "image_missing";
      image: number;
      missing: "uploading" | "failed" | "gone";
    }
  /** Several parts have a video and the network joins them into one post. */
  | { code: "too_many_videos" }
  /** The video of the part cannot be published as things are. */
  | { code: "video_missing"; missing: "uploading" | "failed" | "gone" }
  /** The part has a video and images: no network takes both in a post. */
  | { code: "video_with_images" }
  /** The network does not take the video of the part: see `rule`. */
  | { code: "video_refused"; rule: VideoRule }
  /** The description of the video of the part is too long. */
  | { code: "video_alt_too_long"; characters: number; maxCharacters: number }
);

const missingMessages = {
  uploading: "is still being uploaded",
  failed: "was not uploaded. Remove it, or attach it again",
  gone: "is no longer kept: pigy lets go of an image some time after its post was sent",
} as const;

const missingVideoMessages = {
  ...missingMessages,
  gone: "is no longer kept: pigy lets go of a video some time after its post was sent",
} as const;

/**
 * What keeps `content` from going out to an account. It asks nobody and
 * changes nothing, so it runs as well in the browser while somebody
 * types as on the server before a post is sent.
 *
 * A delivery has the account's limits. The editor and the API have a
 * channel whose limits may still be unknown. They can already check that
 * each file is available and that a video fits in the sandbox.
 */
export function validateContent(
  account: Limits | { network: Limits["network"]; limits: Limits | null },
  content: PostContent,
  environment: Environment = "live",
): ContentIssue[] {
  const issues: ContentIssue[] = [];
  const limits = "limits" in account ? account.limits : account;
  // Whether a part is over the limit by itself, which is said of the part.
  let fits = true;
  const media = limits && mediaLimitsOf(limits);
  const service = limits?.network ?? account.network;
  const network = networkNames[service];
  // LinkedIn makes one post of a thread, with its images or one video.
  const together = service === "linkedin";
  const images = content.parts.reduce(
    (count, part) => count + (part.media?.length ?? 0),
    0,
  );
  if (together) {
    const videos = content.parts.filter(({ video }) => video).length;
    if (videos > 1) {
      issues.push({
        part: null,
        code: "too_many_videos",
        message:
          "LinkedIn joins the parts into one post and takes only one video.",
      });
    }
    if (videos && images) {
      issues.push({
        part: null,
        code: "video_with_images",
        message:
          "LinkedIn joins the parts into one post and takes a video or images, never both.",
      });
    }
  }
  if (together && media && images > media.maxImages) {
    issues.push({
      part: null,
      code: "too_many_images",
      images,
      maxImages: media.maxImages,
      message: `The parts have ${images} images together. ${network} takes them as one post, with ${media.maxImages} images at most.`,
    });
  }
  content.parts.forEach(({ text, media: attached = [], video }, part) => {
    const subject =
      content.parts.length === 1 ? "The post" : `Part ${part + 1}`;
    if (!together && media && attached.length > media.maxImages) {
      issues.push({
        part,
        code: "too_many_images",
        images: attached.length,
        maxImages: media.maxImages,
        message: `${subject} has ${attached.length} images. ${network} takes ${media.maxImages} at most.`,
      });
    }
    attached.forEach((image, index) => {
      const which =
        attached.length === 1
          ? `The image of ${subject === "The post" ? "the post" : subject.toLowerCase()}`
          : `Image ${index + 1} of ${subject === "The post" ? "the post" : subject.toLowerCase()}`;
      if (image.missing) {
        issues.push({
          part,
          code: "image_missing",
          image: index,
          missing: image.missing,
          message: `${which} ${missingMessages[image.missing]}.`,
        });
        return;
      }
      if (!media) return;
      const characters = countAltCharacters(image.alt);
      if (characters > media.maxAltLength) {
        issues.push({
          part,
          code: "alt_too_long",
          image: index,
          characters,
          maxCharacters: media.maxAltLength,
          message: `${which} has a description of ${characters} characters. ${network} takes ${media.maxAltLength}.`,
        });
      }
      const ratio =
        Math.max(image.width, image.height) /
        Math.min(image.width, image.height);
      if (media.maxAspectRatio !== null && ratio > media.maxAspectRatio) {
        issues.push({
          part,
          code: "image_shape",
          image: index,
          message: `${which} is too long for its width, or too wide for its height: ${network} takes ${media.maxAspectRatio} to 1 at most.`,
        });
      }
    });
    if (video) {
      const which = `The video of ${subject === "The post" ? "the post" : subject.toLowerCase()}`;
      if (!together && attached.length > 0) {
        issues.push({
          part,
          code: "video_with_images",
          message: `${subject} has a video and images. ${network} takes one or the other in a post.`,
        });
      }
      if (video.missing) {
        issues.push({
          part,
          code: "video_missing",
          missing: video.missing,
          message: `${which} ${missingVideoMessages[video.missing]}.`,
        });
      } else {
        const limitsOfVideo = limits
          ? videoLimitsOf(limits)
          : service === "linkedin" || service === "threads"
            ? defaultVideoLimits[service]
            : null;
        for (const { rule, message } of videoRefusals(
          limitsOfVideo,
          service,
          video,
          environment,
        )) {
          issues.push({
            part,
            code: "video_refused",
            rule,
            message: `${which} ${message}.`,
          });
        }
        const characters = countAltCharacters(video.alt);
        const maxCharacters = limitsOfVideo?.maxAltLength ?? null;
        if (maxCharacters !== null && characters > maxCharacters) {
          issues.push({
            part,
            code: "video_alt_too_long",
            characters,
            maxCharacters,
            message: `${which} has a description of ${characters} characters. ${network} takes ${maxCharacters}.`,
          });
        }
      }
    }
    if (text.trim() === "") {
      // A part with an image or a video needs no text, on any of the
      // networks.
      if (attached.length === 0 && !video) {
        issues.push({
          part,
          code: "empty",
          message: `${subject} has no text.`,
        });
      }
      return;
    }
    if (!limits) return;
    const characters = countCharacters(limits, text);
    const { maxCharacters } = limits;
    if (characters > maxCharacters) {
      fits = false;
      issues.push({
        part,
        code: "too_long",
        characters,
        maxCharacters,
        message: `${subject} is ${characters} characters long. The limit is ${maxCharacters}.`,
      });
      return;
    }
    // Asked only where the characters fit. A text that is too long is
    // told so, and shortening it is what cures both.
    if (!("maxBytes" in limits)) return;
    const bytes = utf8Length(text);
    const { maxBytes } = limits;
    if (bytes > maxBytes) {
      issues.push({
        part,
        code: "too_many_bytes",
        bytes,
        maxBytes,
        message: `${subject} takes ${bytes} bytes, which is more than the ${maxBytes} that ${networkNames[limits.network]} allows. Emoji and letters with accents take several each.`,
      });
    }
  });
  if (!limits) return issues;
  // LinkedIn has no threads of an author's own: the parts are one post
  // there, and the limit is that of the post. Said only where each part
  // fits by itself: a part that does not is the one to shorten first.
  if (limits.network === "linkedin" && content.parts.length > 1 && fits) {
    const { maxCharacters } = limits;
    const characters = countCharacters(limits, joinLinkedInParts(content));
    if (characters > maxCharacters) {
      // The first part with which the post is over the limit.
      const part = content.parts.findIndex(
        (_, index) =>
          countCharacters(
            limits,
            joinLinkedInParts({ parts: content.parts.slice(0, index + 1) }),
          ) > maxCharacters,
      );
      issues.push({
        part,
        code: "too_long_together",
        characters,
        maxCharacters,
        message: `The parts are ${characters} characters long together. ${networkNames.linkedin} takes them as one post, with an empty line between them, and its limit is ${maxCharacters}.`,
      });
    }
  }
  const length = content.parts.reduce((sum, { text }) => sum + text.length, 0);
  if (length > maxContentLength) {
    issues.push({
      part: null,
      code: "too_much_text",
      length,
      maxLength: maxContentLength,
      message: `The text is ${length} characters long, all its parts together. pigy publishes at most ${maxContentLength} to one account.`,
    });
  }
  return issues;
}
