import {
  type Clock,
  type ContentImage,
  type Fetch,
  joinLinkedInParts,
  type Limits,
  type LinkCard,
  linkedInMaxCharacters,
  type PostContent,
} from "@pigy/core";
import { z } from "zod";
import { forGood, ProviderError, quotable, understanding } from "../errors.ts";
import { type HttpAnswer, httpsUrl, randomToken, send } from "../http.ts";
import {
  type Json,
  type Provider,
  type PublishProgress,
  publishProgressSchema,
} from "../provider.ts";
import { videoWait } from "../video.ts";
import { retryableFailure } from "./retry.ts";
import { littleText } from "./text.ts";
import { isUploadAddress, uploadVideo, videoUrn } from "./video.ts";

/**
 * The adapter for LinkedIn, for an application that posts as a member. It
 * follows LinkedIn's documentation at
 * https://learn.microsoft.com/en-us/linkedin: "Authorization Code Flow
 * (3-legged OAuth)", "Sign In with LinkedIn using OpenID Connect", "Posts
 * API", "Little Text Format" and "Error Handling". It was written without
 * access to those pages, from what its author knew of them, and nothing
 * of it has met the real LinkedIn: what had to be assumed is marked GUESS,
 * and PLAN.md section 19 lists what a first run has to settle. Text and
 * images have since been joined by video, following the Videos API.
 * Members only, no pages of organizations.
 *
 * LinkedIn differs from the other networks in three ways that shape this
 * file:
 *
 * - There is one LinkedIn, and pigy is an application that its operator
 *   has registered there, with an ID and a secret. A person types nothing
 *   to connect an account.
 * - An access lasts 60 days and cannot be renewed: LinkedIn gives refresh
 *   tokens to applications that it has approved for them, which is not
 *   what anybody who runs pigy can count on. The person connects again.
 * - pigy can read no posts: that takes a permission which LinkedIn
 *   restricts. And a request to post carries no key that would make a
 *   second one harmless. So a step that posts cannot find out what a run
 *   before it did, and `repeatsSafely` is false: `publishStep` has what
 *   follows from that.
 */

/**
 * The version of LinkedIn's API that the adapter speaks, as the header
 * `LinkedIn-Version` names it: a year and a month. LinkedIn retires a
 * version about a year after it came out, so this has to be raised about
 * once a year, after reading what changed. PLAN.md section 19.
 */
export const linkedInApiVersion = "202610";

export type LinkedInProviderOptions = {
  fetch: Fetch;
  now: Clock;
  /** The application that the operator of this pigy has made at LinkedIn. */
  clientId: string;
  clientSecret: string;
  /** `linkedInApiVersion` unless given. */
  apiVersion?: string;
  /**
   * Who can see what is posted, in LinkedIn's terms. Everybody, unless
   * given. LinkedIn has no posts that only their author sees: the nearest
   * is `CONNECTIONS`, which a live conformance run posts with.
   */
  visibility?: "PUBLIC" | "CONNECTIONS";
  /** How long to wait for LinkedIn to answer. 30 seconds by default. */
  timeoutMs?: number;
};

/** What a channel on LinkedIn is reached with. */
const credentialsSchema = z.strictObject({
  accessToken: z.string().min(1),
  /** The ID of the member, which is who a post names as its author. */
  memberId: z.string().regex(/^[A-Za-z0-9_-]+$/),
});

export type LinkedInCredentials = z.infer<typeof credentialsSchema>;

const pendingSchema = z.strictObject({
  state: z.string().min(1),
  redirectUri: z.string().min(1),
});

// What names an image of the Images API.
const imageUrn = /^urn:li:image:[A-Za-z0-9_-]+$/;
const thumbnailSchema = z.string().max(256).regex(imageUrn);

/**
 * The adapter's notes between two steps of a post. None of it is secret:
 * the URN of an image says nothing that lets anybody at it.
 */
const notesSchema = z.strictObject({
  /**
   * The images of the post that are uploaded, by their URNs, in the order
   * of the content: those of the first part, then those of the second,
   * and so on. Recorded image by image, before the post that names them.
   */
  images: z.array(z.string().regex(imageUrn)),
  // Only an upload or a status check can leave a video here. The next
  // step can post only when ready is true, also when a read was denied.
  video: z.strictObject({ urn: videoUrn, ready: z.boolean() }).exactOptional(),
  // The same across workflow retries and restarts. Earlier progress
  // has no number, so keep its budget until a known change of attempt.
  videoAttempt: z.number().int().positive().exactOptional(),
  /** A post refused for its optional thumbnail goes on without one. */
  withoutThumbnail: z.literal(true).exactOptional(),
  /**
   * How many waits for processing, either before a post with video
   * or after a post refused for an attachment.
   */
  waits: z.number().int().nonnegative(),
  /**
   * How often the attachments were uploaded anew, at most `maxRestarts`.
   */
  restarts: z.number().int().nonnegative(),
  /**
   * When LinkedIn first refused the post for an image, in
   * milliseconds since the epoch, or null where it has not since the
   * waits and the uploads anew last began: what `waits` and `restarts`
   * count. A run of refusals that began longer ago than `refusalsLastMs`
   * is over, and a step that finds one begins them anew.
   */
  refusedSince: z.number().int().nonnegative().nullable(),
});

type Notes = z.infer<typeof notesSchema>;

/** The notes of a step that has neither uploaded nor been refused. */
const freshNotes: Notes = {
  images: [],
  waits: 0,
  restarts: 0,
  refusedSince: null,
};

/** The notes of a progress, or undefined if they are not the adapter's. */
function notesOf(state: Json | undefined): Notes | undefined {
  // Progress from before pigy posted images to LinkedIn has none.
  if (state === null || state === undefined) return freshNotes;
  return notesSchema.safeParse(state).data;
}

/** The images of a post, those of every part in the order of the parts. */
const imagesOf = (content: PostContent): ContentImage[] =>
  content.parts.flatMap(({ media }) => media ?? []);

// What pigy reads of LinkedIn's answers. Everything else is ignored.

const videoStatus = z.object({
  id: videoUrn,
  status: z.enum([
    "PROCESSING",
    "WAITING_UPLOAD",
    "AVAILABLE",
    "PROCESSING_FAILED",
  ]),
});

const tokenSchema = z.object({
  access_token: z.string().min(1),
  /** In seconds. */
  expires_in: z.number().positive(),
  // LinkedIn's documentation shows answers with and without these two.
  token_type: z.string().optional(),
  scope: z.string().optional(),
});

/** The claims of OpenID Connect that say who a member is. */
const userinfoSchema = z.object({
  sub: z.string().regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().optional(),
  given_name: z.string().optional(),
  family_name: z.string().optional(),
  picture: z.unknown().optional(),
});

/** What `initializeUpload` answers: where the bytes go, and the image. */
const initializedSchema = z.object({
  value: z.object({
    uploadUrl: z.string(),
    image: z.string().regex(imageUrn),
  }),
});

const authorizationHost = "www.linkedin.com";
const apiHost = "api.linkedin.com";

// What pigy asks a member for: who they are, and to post for them.
// `w_member_social` covers the upload of an image too, and not asking how
// one stands: LinkedIn documents that a token with it alone is refused
// the versioned `GET /rest/images/{urn}`, which takes a permission for
// advertising or for pages.
const scopes = ["openid", "profile", "w_member_social"];

// Far above any answer that pigy reads.
const maxBytes = 256 * 1024;

// How long the step that posts waits after LinkedIn refused the post for
// an image, which it may still be working on, in seconds, and how often
// in a row: a minute. Each wait ends in a request to post, which LinkedIn
// may count against the limits of the day, so they are few.
const imageWaitSeconds = 10;
const maxImageWaits = 6;
// A refused post can cost daily quota. Give video more time between
// posts than between status reads, with at most six waits per upload.
const videoPostWaitSeconds = 30;
const maxVideoPostWaits = 6;
// Start the upload over once for a missing video or repeated refusals
// naming an attachment.
const maxRestarts = 1;
// How long a run of those refusals lasts, from the first: an hour. The
// progress of a delivery stays for its next attempt, so a step that is
// run later than that, because the person tried the delivery again,
// waits and uploads anew as the first attempt did, and does not go on
// counting what LinkedIn refused then. The waits of the caller after the
// step has asked to be tried again end well within it: the publishing
// workflow gives up after about half an hour.
const refusalsLastMs = 60 * 60 * 1000;

// What names a post: the URN of a share or of a post of the older kind.
const postUrn = /^urn:li:(?:share|ugcPost):\d+$/;
// How LinkedIn refuses a post that repeats one, with the one it repeats:
// the whole message, so that nothing which a message only quotes is taken
// for it.
const duplicateOf =
  /^Content is a duplicate of (urn:li:(?:share|ugcPost):\d+)$/;

type Call = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  /** The access token of a member, for a request made in their name. */
  token?: string;
  json?: unknown;
  form?: Record<string, string>;
  /** The bytes of an image, as a body of their own. */
  bytes?: { data: Uint8Array; type: string };
  headers?: Record<string, string>;
  /** What the request carries that must not show up in a message. */
  secrets?: readonly string[];
  // A video response could contain an upload credential, even from a
  // previous step. Never quote a network message on this path.
  video?: boolean;
  remaining?: number;
};

/**
 * What gives the first link of a post its preview: an article, "Posts
 * API", "Article Post Creation". LinkedIn reads no page for a post of an
 * application, so a link in the text is a link and nothing more unless
 * the post says what its preview shows. The caller has read the page
 * where it could, and hands over what it found as the card of the part
 * that the link is in: the first card of the content is that of the first
 * link of the post, `cardLinks` of `@pigy/core`.
 *
 * Without a card the post goes out without `content`, as text with a
 * link. A page that names no title has a card all the same, headed by
 * its host: `cardOf` of card.ts gives every card a title, so such a
 * page is previewed under the name of its host. LinkedIn requires a
 * title of an article and refuses the whole post without one, so a card
 * whose title is blank, which pigy's own reading never makes and the
 * type of a card does not rule out, is not sent: the contract says that
 * a post is not kept back for its card.
 */
function articleOf(card: LinkCard | undefined, thumbnail: string | undefined) {
  if (!card || card.title.trim() === "") return {};
  return {
    content: {
      article: {
        source: card.url,
        title: card.title,
        ...(thumbnail && { thumbnail }),
        ...(card.description && { description: card.description }),
      },
    },
  };
}

/**
 * What gives a post its images: "Posts API", one image as `media` and
 * several as `multiImage`, each by its URN and with what it shows. The
 * URNs are those of `images`, in their order.
 */
function imagesContent(urns: readonly string[], images: ContentImage[]) {
  const named = urns.map((id, index) => {
    const alt = images[index]?.alt ?? "";
    return { id, ...(alt !== "" && { altText: alt }) };
  });
  const [one] = named;
  return {
    content:
      named.length === 1 && one
        ? { media: one }
        : { multiImage: { images: named } },
  };
}

/** `value` as `schema` describes it. Throws if LinkedIn sent other. */
const understood = understanding(
  (who) => `${who} did not answer the way pigy expects it to.`,
);

export function createLinkedInProvider({
  fetch,
  now,
  clientId,
  clientSecret,
  apiVersion = linkedInApiVersion,
  visibility = "PUBLIC",
  timeoutMs = 30_000,
}: LinkedInProviderOptions): Provider {
  /** Sends a request to LinkedIn and returns the answer as it is. */
  function request(
    host: string,
    path: string,
    {
      method = "GET",
      token,
      json,
      form,
      bytes,
      headers,
      remaining = timeoutMs,
      video = false,
    }: Call,
  ): Promise<HttpAnswer> {
    return send(
      fetch,
      "LinkedIn",
      `https://${host}${path}`,
      {
        method,
        headers: {
          Accept: "application/json",
          ...(token && { Authorization: `Bearer ${token}` }),
          ...(json !== undefined && { "Content-Type": "application/json" }),
          ...(form && { "Content-Type": "application/x-www-form-urlencoded" }),
          ...(bytes && { "Content-Type": bytes.type }),
          ...headers,
        },
        ...(json !== undefined && { body: JSON.stringify(json) }),
        ...(form && { body: new URLSearchParams(form).toString() }),
        ...(bytes && { body: bytes.data as Uint8Array<ArrayBuffer> }),
      },
      {
        timeoutMs: Math.min(remaining, timeoutMs),
        maxBytes,
        omitCause: video || !!bytes,
      },
    );
  }

  /** What LinkedIn says in an answer that refuses, without a secret. */
  function saidIn({ json }: HttpAnswer, { token, secrets = [] }: Call) {
    const body = z
      .object({
        // The API says `message`, the OAuth endpoints the other two.
        message: z.string().optional(),
        error: z.string().optional(),
        error_description: z.string().optional(),
      })
      .safeParse(json).data;
    return quotable(
      body?.message ?? body?.error_description ?? body?.error ?? "",
      [...secrets, clientSecret, ...(token ? [token] : [])],
    );
  }

  /** What an answer that is not a success means for the caller. */
  function failure(answer: HttpAnswer, call: Call): ProviderError {
    const { status, headers } = answer;
    const retry = retryableFailure(status, headers, now);
    if (retry) return retry;
    // Only an answer to the member's own token says anything about the
    // access to the account.
    if (call.token && status === 401) {
      return new ProviderError(
        "reconnect",
        "LinkedIn no longer accepts the access that pigy was given to this account. An access to LinkedIn lasts 60 days.",
        { status },
      );
    }
    if (status === 426) {
      return new ProviderError(
        "fail",
        "LinkedIn has retired the version of its API that this pigy speaks. Whoever runs this pigy has to update it.",
        { status },
      );
    }
    const said = call.video ? "" : saidIn(answer, call);
    return new ProviderError(
      "fail",
      said
        ? `LinkedIn refused the request: ${said}`
        : `LinkedIn refused the request (HTTP ${status}).`,
      { status },
    );
  }

  /** The JSON that LinkedIn answers a request with. Throws otherwise. */
  async function call(host: string, path: string, options: Call = {}) {
    const answer = await request(host, path, options);
    if (answer.status < 200 || answer.status >= 300) {
      throw failure(answer, options);
    }
    return answer.json;
  }

  /** What every request to the versioned API says of itself. */
  const versioned = {
    "LinkedIn-Version": apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };

  function parseCredentials(credentials: Json): LinkedInCredentials {
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) {
      throw new ProviderError(
        "reconnect",
        "pigy has lost its access to this LinkedIn account.",
      );
    }
    return parsed.data;
  }

  /** The address of a post for people. */
  const postUrl = (id: string) => `https://www.linkedin.com/feed/update/${id}/`;

  /**
   * Uploads `bytes` as an image of the member and returns its URN: asks
   * LinkedIn for an image, and puts the bytes at the address that it
   * names, with the token of the member. The address is a secret for as
   * long as it takes bytes, so it goes nowhere else, and out of every
   * message.
   */
  async function upload(
    { accessToken, memberId }: LinkedInCredentials,
    type: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const { value } = understood(
      initializedSchema,
      await call(apiHost, "/rest/images?action=initializeUpload", {
        method: "POST",
        token: accessToken,
        headers: versioned,
        json: {
          initializeUploadRequest: { owner: `urn:li:person:${memberId}` },
        },
      }),
      "LinkedIn",
    );
    let address: URL | undefined;
    try {
      address = new URL(value.uploadUrl);
    } catch {
      address = undefined;
    }
    if (!address || !isUploadAddress(address)) {
      throw new ProviderError(
        "fail",
        "LinkedIn named an address for the image that is not its own.",
      );
    }
    await call(address.host, `${address.pathname}${address.search}`, {
      method: "PUT",
      token: accessToken,
      bytes: { data: bytes, type },
      // The address, and its token of the upload, `ut`, which is what
      // lets the bytes in. GUESS: that nothing else in it does. The other
      // values of its query are words such as "uploads" and "0", which
      // would be taken out of every message wherever they stand.
      secrets: [value.uploadUrl, address.searchParams.get("ut") ?? ""],
    });
    return value.image;
  }

  return {
    network: "linkedin",
    // A step cannot look, and records nothing that a later one could go
    // on from: there is nothing to keep of a delivery that another has
    // passed.
    tellsDeliveriesApart: false,
    // To be settled by a live run, PLAN.md section 19: LinkedIn does not
    // document whether a member who consents a second time is handed a
    // new token or the one that the application has, nor whether taking
    // one back ends the others. Until then pigy gives back only an access
    // that a channel held. Wrong this way round, a token that nobody
    // holds stands until its 60 days are over. Wrong the other way round,
    // a channel that works would lose its access to tidy up after a
    // connection that failed.
    accessPerConnection: false,
    // LinkedIn lets pigy neither look for a post nor send a request that
    // is carried out once: `publishStep`.
    repeatsSafely: false,

    async beginConnect({ redirectUri }) {
      const state = randomToken();
      const url = new URL(
        `https://${authorizationHost}/oauth/v2/authorization`,
      );
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        scope: scopes.join(" "),
      }).toString();
      const pending: z.infer<typeof pendingSchema> = { state, redirectUri };
      return { url: url.href, state, pending };
    },

    async completeConnect({ pending, params }) {
      const flow = pendingSchema.safeParse(pending).data;
      // The state ties the callback to the browser that began. Without the
      // match, nothing else in the callback can be believed.
      if (!flow || params.get("state") !== flow.state) {
        throw new ProviderError(
          "fail",
          "This is not the answer to a connection that pigy began. Start again.",
        );
      }
      const error = params.get("error");
      // The two ways in which LinkedIn says that the member said no: on
      // the page where they sign in, and on the one where they consent.
      if (
        error === "user_cancelled_login" ||
        error === "user_cancelled_authorize"
      ) {
        throw new ProviderError(
          "fail",
          "The connection was declined at LinkedIn.",
          { declined: true },
        );
      }
      const code = params.get("code");
      if (error || !code) {
        // The callback is the word of whoever sent the browser back.
        const said = quotable(params.get("error_description") ?? error ?? "", [
          clientSecret,
          flow.state,
          ...(code ? [code] : []),
        ]);
        throw new ProviderError(
          "fail",
          `LinkedIn did not connect the account${said ? `: ${said}` : "."}`,
        );
      }

      // From here on the code is spent, or may be: every failure is for
      // good, and the person begins again.
      try {
        const issuedAt = now();
        const token = understood(
          tokenSchema,
          await call(authorizationHost, "/oauth/v2/accessToken", {
            method: "POST",
            form: {
              grant_type: "authorization_code",
              code,
              client_id: clientId,
              client_secret: clientSecret,
              redirect_uri: flow.redirectUri,
            },
            secrets: [code],
          }),
          "LinkedIn",
        );
        // LinkedIn has been seen to list scopes with commas between them,
        // and its documentation has spaces.
        const granted = token.scope?.split(/[\s,]+/);
        if (
          (token.token_type !== undefined &&
            token.token_type.toLowerCase() !== "bearer") ||
          (granted && !scopes.every((scope) => granted.includes(scope)))
        ) {
          throw new ProviderError(
            "fail",
            "LinkedIn did not give pigy the access it needs to post.",
          );
        }
        const member = understood(
          userinfoSchema,
          await call(apiHost, "/v2/userinfo", { token: token.access_token }),
          "LinkedIn",
        );
        const name =
          member.name ||
          [member.given_name, member.family_name].filter(Boolean).join(" ") ||
          "LinkedIn member";
        const credentials: LinkedInCredentials = {
          accessToken: token.access_token,
          memberId: member.sub,
        };
        return {
          account: {
            id: member.sub,
            // LinkedIn gives an application nothing else to address a
            // member by: no handle, and no address of the profile.
            handle: name,
            name,
            avatarUrl: httpsUrl(member.picture),
            profileUrl: null,
          },
          access: {
            credentials,
            // Nothing renews it: the person connects again.
            refreshAt: null,
            expiresAt: new Date(issuedAt.getTime() + token.expires_in * 1000),
          },
        };
      } catch (failure) {
        throw forGood(failure);
      }
    },

    async disconnect(credentials) {
      const { accessToken } = parseCredentials(credentials);
      await call(authorizationHost, "/oauth/v2/revoke", {
        method: "POST",
        form: {
          client_id: clientId,
          client_secret: clientSecret,
          token: accessToken,
        },
        secrets: [accessToken],
      });
    },

    async limits(credentials): Promise<Limits> {
      // The same for every member. The credentials are read all the same:
      // limits are of an account that pigy can reach.
      parseCredentials(credentials);
      return { network: "linkedin", maxCharacters: linkedInMaxCharacters };
    },

    canUseCardPicture(progress) {
      const notes = notesOf(progress.state);
      return progress.parts.length === 0 && !!notes && !notes.withoutThumbnail;
    },

    async uploadCardPicture(credentials, bytes) {
      const urn = await upload(
        parseCredentials(credentials),
        "image/jpeg",
        bytes,
      );
      return thumbnailSchema.safeParse(urn).data ?? null;
    },

    /**
     * An upload can leave an unused file, and a status check posts
     * nothing. Only a separate step can post, through sendingOnce.
     */
    stepRepeatsSafely({ content, progress }) {
      const video = content.parts.some((part) => part.video);
      if (progress === null) return video || imagesOf(content).length > 0;
      const recorded = publishProgressSchema.safeParse(progress).data;
      const notes = notesOf(recorded?.state);
      if (!recorded || !notes) return false;
      // Published: the step sends nothing.
      if (recorded.parts.length > 0) return true;
      if (video) return !notes.video?.ready;
      return notes.images.length < imagesOf(content).length;
    },

    /**
     * LinkedIn joins the parts into one post with their images or the
     * one video. Every part gets that post's ID. A video upload includes
     * all its parts and finalization, so no secret outlives the step.
     * Later steps check processing before a separate step can post.
     *
     * An image is uploaded in a step of its own, which asks LinkedIn for
     * an image of the member and puts the bytes at the address that it
     * names: the address is a secret for as long as it takes bytes, so
     * the two requests are one step, and nothing of the address is
     * recorded. The URN of the image is. Such a step can be run again,
     * which `stepRepeatsSafely` says: it uploads another image, and the
     * one before is in no post. So an upload whose answer was lost, or
     * that was cut off, is tried again and does not end the delivery.
     *
     * The step that posts names the images in place of the preview of a
     * link: a post has one content. It cannot ask first how they stand:
     * LinkedIn refuses that to a token of `w_member_social`. So it posts,
     * and a refusal that names an image of the post (GUESS: LinkedIn
     * refuses a post with an image that it is not done with, or no longer
     * has, from 400 to 499, and names the image) says that nothing was
     * posted: the step waits and posts again, a minute at most. Where
     * LinkedIn still refuses, the images are uploaded anew, once, in case
     * LinkedIn has dropped one that was in no post for long (GUESS). Where
     * it refuses those too, the step asks to be tried again, and the
     * caller's waits and limits take over. Such a run of refusals is
     * counted from the first for an hour, `refusalsLastMs`: an attempt
     * that a person begins later goes through the waits and the upload
     * anew as the first did. An image that LinkedIn could not work on,
     * `PROCESSING_FAILED`, is refused as one that it is still working on,
     * as far as the step can tell, so a post with one fails only once all
     * of that has been tried: in about half an hour, with the waits of
     * the publishing workflow.
     *
     * That step records nothing before it sends, because nothing would
     * help a later run: LinkedIn lets pigy read no posts and takes no key
     * of pigy's making. So the step cannot be run again safely, which the
     * adapter says with `repeatsSafely`, and it is truthful about what it
     * does not know: a request to post that ends without a clear answer,
     * because none came or because LinkedIn failed, is `uncertain` and
     * never `retry`. Only a refusal that says that nothing was posted
     * asks for another try: an answer with a status from 400 to 499,
     * also one that is too long for pigy to read.
     *
     * One thing LinkedIn does tell: it refuses a post of the same member
     * with the same text as one that it has, for some minutes, and names
     * the one that it has. Whose that post is, the refusal does not say:
     * the member may have written it by hand, or published it from
     * elsewhere. So the step takes it for its own only where an attempt
     * before this one may have sent, `mayHaveSentBefore` of the request:
     * within those minutes that is how a delivery that a person tries
     * again comes by the post of the attempt before. A delivery of which
     * no attempt may have sent has sent nothing that the refusal could
     * mean, and fails, with a link to the post that LinkedIn has, in a
     * second attempt as in a first.
     *
     * What is left: an attempt that may have sent and has not, after
     * which the member posts the same text in another way and tries the
     * delivery again within those minutes, takes that post. LinkedIn would
     * not publish the text a second time whatever pigy did.
     */
    async publishStep({
      credentials,
      content,
      progress,
      mayHaveSentBefore,
      attempt,
      cardPictures,
      media,
    }) {
      const { accessToken, memberId } = parseCredentials(credentials);
      const recorded =
        progress === null ? null : publishProgressSchema.safeParse(progress);
      const noted = notesOf(recorded?.data?.state);
      if ((recorded && !recorded.success) || !noted) {
        throw new ProviderError(
          "fail",
          "pigy cannot read how far it had come with this post.",
        );
      }
      const images = imagesOf(content);
      const [video, secondVideo] = content.parts.flatMap((part) =>
        part.video ? [part.video] : [],
      );
      // Processing a replacement video and retrying an upload can
      // together take over an hour. Only a new delivery attempt gives
      // a video another replacement. Keep the existing image rule.
      const reset = video
        ? attempt !== undefined &&
          noted.videoAttempt !== undefined &&
          attempt !== noted.videoAttempt
        : noted.refusedSince !== null &&
          now().getTime() - noted.refusedSince > refusalsLastMs;
      const notes: Notes = reset
        ? { ...noted, waits: 0, restarts: 0, refusedSince: null }
        : noted;
      const published = (id: string): PublishProgress => ({
        // Every part is in the one post.
        parts: content.parts.map(() => ({ id, url: postUrl(id) })),
        done: true,
        waitSeconds: 0,
        state: null,
      });
      // Published by an attempt before this one: a joined post is there
      // whole or not at all.
      const [part] = recorded?.data.parts ?? [];
      if (part) return published(part.id);

      /** The progress of a step that has posted nothing. */
      const stepped = (state: Notes, waitSeconds = 0): PublishProgress => ({
        parts: [],
        done: false,
        waitSeconds,
        state:
          video && attempt !== undefined
            ? { ...state, videoAttempt: attempt }
            : state,
      });
      if (
        secondVideo ||
        notes.images.length > images.length ||
        (notes.video && !video) ||
        (video && images.length > 0)
      ) {
        throw new ProviderError(
          "fail",
          "pigy cannot read how far it had come with this post.",
        );
      }
      if (video && !notes.video?.ready) {
        if (!notes.video) {
          if (!media)
            throw new ProviderError(
              "fail",
              "pigy cannot read the video of this post.",
            );
          const urn = await uploadVideo(
            video,
            media,
            { memberId, accessToken },
            fetch,
            now,
            (action, json, remaining) =>
              call(apiHost, `/rest/videos?action=${action}`, {
                method: "POST",
                token: accessToken,
                headers: versioned,
                json,
                remaining,
                video: true,
              }),
          );
          return stepped({ ...notes, video: { urn, ready: false }, waits: 0 });
        }

        // Reading a video is separate from posting it. The Videos API
        // lists w_member_social but does not promise it can read status.
        // On 403, give the service time and rely on a definite refusal
        // naming the video, as for images. Never require a new scope.
        const { urn } = notes.video;
        const options = { token: accessToken, headers: versioned, video: true };
        const status = await request(
          apiHost,
          `/rest/videos/${encodeURIComponent(urn)}`,
          options,
        );
        const ready = { ...notes, video: { urn, ready: true }, waits: 0 };
        if (status.status === 403) return stepped(ready, videoPostWaitSeconds);
        if (status.status === 404) {
          if (notes.restarts < maxRestarts)
            return stepped({ ...freshNotes, restarts: notes.restarts + 1 });
          throw new ProviderError("fail", "LinkedIn no longer has the video.", {
            status: 404,
          });
        }
        if (status.status !== 200) throw failure(status, options);
        const found = understood(videoStatus, status.json, "LinkedIn");
        if (found.id !== urn)
          throw new ProviderError(
            "fail",
            "LinkedIn answered for a different video.",
          );
        if (found.status === "PROCESSING_FAILED") {
          if (notes.restarts < maxRestarts)
            return stepped({ ...freshNotes, restarts: notes.restarts + 1 });
          throw new ProviderError(
            "fail",
            "LinkedIn could not process the video.",
          );
        }
        if (found.status === "AVAILABLE") return stepped(ready);
        return stepped(
          { ...notes, waits: notes.waits + 1 },
          videoWait("LinkedIn", notes.waits),
        );
      }
      const next = images[notes.images.length];
      if (next) {
        if (!media) {
          throw new ProviderError(
            "fail",
            "pigy cannot read the images of this post.",
          );
        }
        const urn = await upload(
          { accessToken, memberId },
          next.type,
          await media.read(next.id),
        );
        return stepped({ ...notes, images: [...notes.images, urn], waits: 0 });
      }

      const index = content.parts.findIndex((part) => part.card);
      const card = content.parts[index]?.card;
      const thumbnail =
        !video &&
        !images.length &&
        card?.title.trim() &&
        !notes.withoutThumbnail
          ? thumbnailSchema.safeParse(cardPictures?.[index]).data
          : undefined;
      const post: Call = {
        method: "POST",
        token: accessToken,
        headers: versioned,
        video: !!video,
        json: {
          author: `urn:li:person:${memberId}`,
          commentary: littleText(joinLinkedInParts(content)),
          // A post has one content. A video title is not alternative text.
          ...(notes.video
            ? { content: { media: { id: notes.video.urn } } }
            : images.length > 0
              ? imagesContent(notes.images, images)
              : articleOf(card, thumbnail)),
          visibility,
          distribution: {
            feedDistribution: "MAIN_FEED",
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false,
        },
      };
      const unknown = (how: string, cause?: unknown) =>
        new ProviderError(
          "uncertain",
          `${how}, so pigy cannot tell whether the post is on LinkedIn, and LinkedIn gives it no way to look. Look at the account before you try again.`,
          { cause },
        );
      // From here on the request is out, or may be. Whatever leaves it
      // without an answer that says what became of it is `uncertain`:
      // only a refusal that pigy has read says that nothing was posted.
      let answer: HttpAnswer;
      try {
        answer = await request(apiHost, "/rest/posts", post);
      } catch (error) {
        // What is no failure of a network is passed on as it is.
        if (!(error instanceof ProviderError)) throw error;
        // A refusal is one by its status, whatever comes with it: an
        // answer from 400 to 499 that is too long for `send` to hand out
        // says as clearly that nothing was posted as one that pigy reads.
        // It goes the way of its status, a 429 the way of a 429. What
        // `send` kept back with it is all that is missing: what LinkedIn
        // said, and the time that it may have named for the next try.
        const { status: refusal } = error;
        if (refusal !== undefined && refusal >= 400 && refusal < 500) {
          throw failure(
            {
              status: refusal,
              headers: new Headers(),
              json: undefined,
              text: "",
            },
            post,
          );
        }
        // No answer came, or one that `send` does not hand out and that
        // is no refusal: too long to read, or one that sends pigy
        // elsewhere. LinkedIn may have taken the post all the same.
        throw unknown(
          error.kind === "retry"
            ? "LinkedIn did not answer"
            : "LinkedIn answered in a way that pigy cannot read",
          error,
        );
      }
      const { status } = answer;
      if (status >= 200 && status < 300) {
        const id = answer.headers.get("x-restli-id") ?? "";
        if (!postUrn.test(id)) {
          throw unknown("LinkedIn took the post and did not say which it is");
        }
        return published(id);
      }
      // A server that fails says nothing of how far it got, and neither
      // does a status that is no refusal.
      if (status < 400 || status >= 500) {
        throw unknown(
          `LinkedIn failed while it took the post (HTTP ${status})`,
        );
      }
      const message =
        z.object({ message: z.string() }).safeParse(answer.json).data
          ?.message ?? "";
      if (status === 422) {
        const duplicate = message.match(duplicateOf)?.[1];
        if (duplicate) {
          if (mayHaveSentBefore) return published(duplicate);
          throw new ProviderError(
            "fail",
            `LinkedIn already has a post with this text, and did not publish it a second time: ${postUrl(duplicate)}`,
            { status },
          );
        }
      }
      // GUESS: a definite refusal naming the video means LinkedIn
      // is still processing it or has dropped it. Each attempt to post
      // still goes through sendingOnce. A lost response never gets here.
      if (
        notes.video &&
        (status === 400 || status === 422) &&
        message.includes(notes.video.urn)
      ) {
        if (notes.waits < maxVideoPostWaits)
          return stepped(
            { ...notes, waits: notes.waits + 1 },
            videoPostWaitSeconds,
          );
        if (notes.restarts < maxRestarts)
          return stepped({ ...freshNotes, restarts: notes.restarts + 1 });
        throw new ProviderError(
          "retry",
          "LinkedIn still refused the video after pigy uploaded it again.",
          { status },
        );
      }
      // A refusal for an image of the post: one that LinkedIn is still
      // working on, or one that it no longer has. Nothing was posted. The
      // statuses that say something else go their own way: an access, a
      // version, a limit.
      // GUESS: for a thumbnail LinkedIn names its URN or the field.
      const thumbnailRefused =
        thumbnail &&
        (message.includes(thumbnail) || /\bthumbnail\b/i.test(message));
      if (
        ![401, 403, 426, 429].includes(status) &&
        (thumbnailRefused || notes.images.some((urn) => message.includes(urn)))
      ) {
        const refusedSince = notes.refusedSince ?? now().getTime();
        if (notes.waits < maxImageWaits) {
          return stepped(
            { ...notes, waits: notes.waits + 1, refusedSince },
            imageWaitSeconds,
          );
        }
        // A thumbnail is optional. Give it the same minute as an
        // attachment, then send the article without it. Each post is
        // a separate step, guarded by sendingOnce like the first.
        if (thumbnailRefused)
          return stepped({ ...notes, withoutThumbnail: true });
        if (notes.restarts < maxRestarts) {
          return stepped({
            images: [],
            waits: 0,
            restarts: notes.restarts + 1,
            refusedSince,
          });
        }
        const said = saidIn(answer, post);
        throw new ProviderError(
          "retry",
          `LinkedIn did not take an image of the post, also after pigy uploaded the images again${said ? `: ${said}` : "."}`,
          { status },
        );
      }
      // LinkedIn can refuse the article without naming the offending
      // field. Try once without the optional picture only on a definite
      // rejection and when no earlier attempt could have posted it.
      if (
        thumbnail &&
        !mayHaveSentBefore &&
        (status === 400 || status === 422) &&
        !/duplicate/i.test(message)
      )
        return stepped({ ...notes, withoutThumbnail: true });
      throw failure(answer, post);
    },

    async deletePost(credentials, id) {
      const { accessToken } = parseCredentials(credentials);
      if (!postUrn.test(id)) {
        throw new ProviderError("fail", "This is not a post on LinkedIn.");
      }
      const call: Call = {
        method: "DELETE",
        token: accessToken,
        headers: { ...versioned, "X-RestLi-Method": "DELETE" },
      };
      const answer = await request(
        apiHost,
        // A URN in an address has its colons encoded.
        `/rest/posts/${encodeURIComponent(id)}`,
        call,
      );
      // Gone already is what was asked for. LinkedIn answers a post that
      // was deleted before like one that it deletes now.
      if (answer.status === 404) return;
      if (answer.status < 200 || answer.status >= 300) {
        throw failure(answer, call);
      }
    },
  };
}
