import {
  type ContentImage,
  type ContentVideo,
  countCharacters,
  type Environment,
  inReadingOrder,
  joinLinkedInParts,
  type Limits,
  type Row,
  type Tables,
  utf8Length,
  validateContent,
} from "@pigy/core";
import type { Channel } from "@/lib/channels";
import { networkInfo } from "@/lib/networks";
import { isolated } from "@/lib/post-name";

/**
 * What the editor of a draft knows about publishing it: where it can go,
 * where it is to go, and what keeps it from going.
 *
 * Everything here is read from the local copy and checked in the browser,
 * with `validateContent` of `@pigy/core`, which the server checks with
 * before it sends. So nothing is offered that a channel would refuse for
 * its content, and nothing waits for the network.
 */

/** The channels that each draft is to go to, by the ID of its post. */
export type DraftTargets = ReadonlyMap<string, ReadonlySet<string>>;

const noTargets: ReadonlySet<string> = new Set();

/** The channels of every draft: those of its targets. */
export function selectDraftTargets(tables: Tables): DraftTargets {
  const chosen = new Map<string, Set<string>>();
  for (const target of tables.post_target.values()) {
    // Only a draft has targets that are only chosen.
    if (target.status !== "pending") continue;
    const channels = chosen.get(target.postId) ?? new Set();
    channels.add(target.channelId);
    chosen.set(target.postId, channels);
  }
  return chosen;
}

/** The channels that the draft `postId` is to go to. */
export function targetsOf(
  targets: DraftTargets,
  postId: string,
): ReadonlySet<string> {
  return targets.get(postId) ?? noTargets;
}

/** The text of one part: all that the editor checks of it. */
type Text = {
  readonly text: string;
  /** The ID of the part, by which its images are found. */
  readonly id?: string;
};

/**
 * The images of the parts of a draft, or the video of a part, as
 * `validateContent` judges them.
 */
export type ContentImages = ReadonlyMap<
  string,
  readonly (ContentImage | ContentVideo)[]
>;

const noImages: ContentImages = new Map();

/**
 * The texts that are written for one account in place of the post's own,
 * by the ID of the post and then of the channel: the parts of each, in
 * the order they are read in. An account that is not in it gets the
 * post's text.
 */
export type OwnTexts = ReadonlyMap<
  string,
  ReadonlyMap<string, readonly Row<"post_part">[]>
>;

const noOwnTexts: ReadonlyMap<string, readonly Row<"post_part">[]> = new Map();

/** The texts that the accounts of every draft get in place of its own. */
export function selectOwnTexts(tables: Tables): OwnTexts {
  const byTarget = new Map<string, Row<"post_part">[]>();
  for (const part of tables.post_part.values()) {
    if (part.targetId === null) continue;
    const parts = byTarget.get(part.targetId);
    if (parts) parts.push(part);
    else byTarget.set(part.targetId, [part]);
  }
  const texts = new Map<string, Map<string, Row<"post_part">[]>>();
  for (const [targetId, parts] of byTarget) {
    const target = tables.post_target.get(targetId);
    // Only a draft has texts to edit. What went out is the Sent screen's.
    if (target?.status !== "pending") continue;
    const ofPost = texts.get(target.postId) ?? new Map();
    ofPost.set(target.channelId, inReadingOrder(parts));
    texts.set(target.postId, ofPost);
  }
  return texts;
}

/** The texts that the accounts of the draft `postId` get in its place. */
export function ownTextsOf(
  texts: OwnTexts,
  postId: string,
): ReadonlyMap<string, readonly Row<"post_part">[]> {
  return texts.get(postId) ?? noOwnTexts;
}

/** One channel, as the editor offers it. */
export type Choice = {
  channel: Channel;
  /** The draft is to go there. */
  chosen: boolean;
  /**
   * The account gets a text that was written for it, and not the post's.
   * Only a chosen account has one.
   */
  own: boolean;
  /**
   * The network no longer takes the access of the channel, which has to be
   * connected again before pigy can post to it. Such a channel cannot be
   * chosen. One that was chosen before can be taken back.
   */
  needsReconnect: boolean;
  /**
   * What the account would refuse in the text that it gets, for people,
   * part by part. Until the account's limits are known, pigy can still
   * check the attachments and the sandbox cap. The server checks again
   * before it sends. An empty part of the post's own text is reported
   * once for the draft in `emptyParts`.
   */
  refuses: string[];
  /**
   * The account is chosen and gets a thread, on a network that has none:
   * the parts go out as one post. The editor says so in advance.
   */
  joined: boolean;
  /**
   * Something keeps the account from taking the post, which the editor
   * says in a note next to the choice: it needs connecting again, whether
   * or not it is chosen, or it is chosen and would refuse the text.
   */
  troubled: boolean;
};

/** Why a draft cannot be published as it is. */
export type Blocked =
  /** The workspace has no channel. */
  | "no-channels"
  /** No channel is chosen. */
  | "none-chosen"
  /** A part of the post's text is empty, which no network takes. */
  | "empty"
  /** A chosen channel needs connecting again. */
  | "needs-reconnect"
  /** A file that a chosen account gets is still on its way. */
  | "uploading"
  /** A chosen channel would refuse what it gets: a text, an image or a video. */
  | "refused";

export type Composer = {
  /** Every channel of the workspace, in the order of `selectChannels`. */
  choices: Choice[];
  /** How many channels are chosen. */
  chosen: number;
  /**
   * The parts of the post's own text that are empty, counted from 0, if
   * a chosen account gets that text. Otherwise none: an empty text that
   * goes nowhere keeps nothing back.
   */
  emptyParts: number[];
  /** Attachments on their way that at least one chosen account gets. */
  uploading: string[];
  /** Whether files are read for the draft, which it does not have yet. */
  reading: boolean;
  /** Why "Publish now" is not offered, or null when it is. */
  blocked: Blocked | null;
};

/**
 * What the editor shows of a draft with the text `parts` for `channels`,
 * of which those in `chosen` are the ones that the draft is to go to.
 * `own` has the texts that were written for single accounts, by channel:
 * each account is checked on what it will get.
 */
export function compose(
  parts: readonly Text[],
  channels: readonly Channel[],
  chosen: ReadonlySet<string>,
  own: ReadonlyMap<string, readonly Text[]> = noOwnTexts,
  /** The images or the video of the parts that have some, by the ID of the part. */
  images: ContentImages = noImages,
  environment: Environment = "live",
  reading = false,
): Composer {
  const imagesOf = ({ id }: Text) => (id && images.get(id)) || [];
  // A part with an image or a video needs no text. While a file is read,
  // it can be all that any of them is to have.
  const isEmpty = (part: Text) =>
    !reading && part.text.trim() === "" && imagesOf(part).length === 0;
  const uploading = new Set<string>();
  const choices = channels.map((channel): Choice => {
    const isChosen = chosen.has(channel.id);
    const written = isChosen ? own.get(channel.id) : undefined;
    const gets = written ?? parts;
    const refuses: string[] = [];
    // An empty part of the post's own text is said once, for the draft,
    // and not again for every account: no network takes it. In a text
    // that is one account's, it is that account's to be told.
    if (written) {
      gets.forEach((part, index) => {
        if (!isEmpty(part)) return;
        refuses.push(
          gets.length === 1
            ? "Its own text is empty."
            : `Part ${index + 1} of its own text is empty.`,
        );
      });
    }
    const content = {
      parts: gets.map((part) => {
        const attached = imagesOf(part);
        if (isChosen) {
          for (const file of attached) {
            if (file.missing === "uploading") uploading.add(file.id);
          }
        }
        const media = attached.filter(
          (item): item is ContentImage => !("duration" in item),
        );
        const video = attached.find(
          (item): item is ContentVideo => "duration" in item,
        );
        return {
          text: part.text,
          ...(media.length > 0 && { media }),
          ...(video && { video }),
        };
      }),
    };
    for (const issue of validateContent(channel, content, environment)) {
      // An upload keeps the post back once, however many accounts
      // get the file. A failed upload still needs attention.
      if ("missing" in issue && issue.missing === "uploading") continue;
      if (issue.code !== "empty") refuses.push(issue.message);
    }
    const needsReconnect = channel.status === "needs_reconnect";
    return {
      channel,
      chosen: isChosen,
      own: written !== undefined,
      needsReconnect,
      refuses,
      joined:
        isChosen &&
        gets.length > 1 &&
        networkInfo[channel.network].thread === "joined",
      troubled: needsReconnect || (isChosen && refuses.length > 0),
    };
  });
  const picked = choices.filter((choice) => choice.chosen);
  const emptyParts = picked.some((choice) => !choice.own)
    ? parts.flatMap((part, index) => (isEmpty(part) ? [index] : []))
    : [];
  return {
    choices,
    chosen: picked.length,
    uploading: [...uploading],
    reading,
    emptyParts,
    blocked:
      channels.length === 0
        ? "no-channels"
        : picked.length === 0
          ? "none-chosen"
          : emptyParts.length > 0
            ? "empty"
            : picked.some((choice) => choice.needsReconnect)
              ? "needs-reconnect"
              : uploading.size > 0 || reading
                ? "uploading"
                : picked.some((choice) => choice.refuses.length > 0)
                  ? "refused"
                  : null,
  };
}

/**
 * What the editor says next to the button about a draft of `partCount`
 * parts that cannot be published, or null for one that can.
 */
export function blockedReason(
  composer: Pick<Composer, "blocked" | "emptyParts" | "uploading" | "reading">,
  partCount: number,
  waiting = false,
): string | null {
  const reason = besidesUpload(composer, partCount);
  if (composer.uploading.length === 0 && !composer.reading) return reason;
  const upload = waiting
    ? "The upload is waiting for a connection."
    : "The upload needs to finish before you can publish.";
  return reason ? `${reason} ${upload}` : upload;
}

function besidesUpload(
  { blocked, emptyParts }: Pick<Composer, "blocked" | "emptyParts">,
  partCount: number,
): string | null {
  switch (blocked) {
    case "uploading":
    case null:
      return null;
    case "no-channels":
      return "Connect an account to publish to.";
    case "none-chosen":
      return "Choose where to publish.";
    case "empty": {
      if (partCount === 1) return "Write something to publish.";
      const [first = 0, ...more] = emptyParts;
      return more.length === 0
        ? `Part ${first + 1} is empty: write something in it, or remove it.`
        : `Parts ${[first, ...more].map((part) => part + 1).join(", ")} are empty: write something in them, or remove them.`;
    }
    case "needs-reconnect":
      return "An account that you chose has to be connected again, or left out.";
    case "refused":
      return "An account that you chose would refuse this post: change it, or leave the account out.";
  }
}

/**
 * How long a text is for the accounts that share `limits`, as their
 * network counts, against what they take.
 */
export type Meter = {
  /** What tells this counter from the others of the part. */
  key: string;
  /** Whose count it is: the network, and the account where two differ. */
  label: string;
  count: number;
  max: number;
  /**
   * `near` from nine tenths of the limit on, and `over` beyond it: also
   * for a text that is within the characters and over the bytes of a
   * network that limits both.
   */
  tone: "ok" | "near" | "over";
  /** The whole of it in words, for a tooltip and a screen reader. */
  description: string;
};

/** The share of a limit from which a counter warns. */
const nearLimit = 0.9;

/**
 * The limits that a text has to keep, and whose they are: those of
 * `channels`, which are the accounts that get the text, one entry for
 * all accounts with the same limits. An account whose limits pigy does
 * not know yet has none. Made once for a text, and not for each of its
 * parts: `partMetersOf` then counts a part against each, and
 * `wholeMetersOf` the text.
 */
export type Gauge = {
  key: string;
  label: string;
  /** The accounts that have these limits. */
  handles: readonly string[];
  limits: Limits;
  /**
   * The network makes one post of a thread, so the limit is that of all
   * the parts together and not of each: the text is counted once, as
   * the account gets it.
   */
  joins: boolean;
};

/**
 * The one post that a thread of `parts` is on the network of `limits`,
 * as `validateContent` and the adapter make it, or null on a network
 * where each part is a post of its own.
 */
function joinedText(limits: Limits, parts: readonly Text[]): string | null {
  switch (limits.network) {
    case "linkedin":
      return joinLinkedInParts({ parts: parts.map(({ text }) => ({ text })) });
    case "bluesky":
    case "mastodon":
    case "threads":
      return null;
  }
}

export function gaugesOf(
  channels: readonly Pick<Channel, "handle" | "limits">[],
): Gauge[] {
  const gauges = new Map<
    string,
    { limits: Limits; of: Pick<Channel, "handle">[] }
  >();
  for (const channel of channels) {
    if (channel.limits === null) continue;
    const key = JSON.stringify(channel.limits);
    const gauge = gauges.get(key);
    if (gauge) gauge.of.push(channel);
    else gauges.set(key, { limits: channel.limits, of: [channel] });
  }
  const perNetwork = new Map<string, number>();
  for (const { limits } of gauges.values()) {
    perNetwork.set(limits.network, (perNetwork.get(limits.network) ?? 0) + 1);
  }
  return [...gauges].map(([key, { limits, of }]) => {
    const network = networkInfo[limits.network].label;
    return {
      key,
      // Two servers of one network can differ in what they take: then
      // each counter names its accounts.
      label:
        (perNetwork.get(limits.network) ?? 0) > 1
          ? `${network} (${of.map(({ handle }) => handle).join(", ")})`
          : network,
      handles: of.map(({ handle }) => handle),
      limits,
      joins: joinedText(limits, []) !== null,
    };
  });
}

/** How long `text` is against the limits of `gauge`. */
export function meterOf(
  { key, label, limits }: Pick<Gauge, "key" | "label" | "limits">,
  text: string,
): Meter {
  const count = countCharacters(limits, text);
  const max = limits.maxCharacters;
  const bytes = "maxBytes" in limits ? utf8Length(text) : 0;
  const tooManyBytes = "maxBytes" in limits && bytes > limits.maxBytes;
  return {
    key,
    label,
    count,
    max,
    tone:
      count > max || tooManyBytes
        ? "over"
        : count >= max * nearLimit
          ? "near"
          : "ok",
    description:
      tooManyBytes && "maxBytes" in limits
        ? `${label}: ${bytes} of ${limits.maxBytes} bytes`
        : `${label}: ${count} of ${max} characters`,
  };
}

/**
 * The counters under one part, with the text `text`, of a text of
 * `partCount` parts: one for each of `gauges` whose network counts the
 * part by itself. A network that joins a thread into one post has none
 * under a part of a thread, where its limit is not the part's:
 * `wholeMetersOf` has its counter. A text of one part is that post, and
 * is counted under its part like every other.
 */
export function partMetersOf(
  gauges: readonly Gauge[],
  text: string,
  partCount: number,
): Meter[] {
  return gauges
    .filter(({ joins }) => partCount === 1 || !joins)
    .map((gauge) => meterOf(gauge, text));
}

/**
 * What the editor offers for a part that is over the limit of an account
 * whose network makes a thread of parts: to split it. `meters` are the
 * counters under the part, `partMetersOf` of the same `gauges`, whose text
 * is `text`. Null for a part that fits, and for one that has too much white
 * space around it and nothing else: that leaves a single piece. Not for a
 * network that joins the parts again, where a split helps nothing.
 *
 * The parts are the text of every account that gets it, also of one that
 * would take it whole. `note` says so, and how those keep it: the split is
 * then for a text of the account that needs it, unless the post's is too
 * long to begin one from, `customizable`. Null where all need it.
 */
export function splitOffer(
  gauges: readonly Gauge[],
  meters: readonly Meter[],
  text: string,
  customizable: boolean,
): { note: string | null } | null {
  const isOver = (gauge: Gauge) =>
    !gauge.joins &&
    meters.some(({ key, tone }) => key === gauge.key && tone === "over") &&
    meterOf(gauge, text.trim()).tone === "over";
  const over = gauges.filter(isOver).flatMap(({ handles }) => handles);
  if (over.length === 0) return null;
  if (gauges.every(isOver)) return { note: null };
  const note = "The other accounts get the parts too.";
  if (!customizable) return { note };
  return {
    note: `${note} To keep the text whole for them, choose ${new Intl.ListFormat("en").format(over.map(isolated))} under “Customize…” first, and split it there.`,
  };
}

/**
 * The counters of a thread as a whole: one for each of `gauges` whose
 * network makes one post of the `parts`, of that post as the account
 * gets it, with what stands between the parts. None for a text of one
 * part, which `partMetersOf` counts.
 */
export function wholeMetersOf(
  gauges: readonly Gauge[],
  parts: readonly Text[],
): Meter[] {
  if (parts.length < 2) return [];
  return gauges.flatMap((gauge) => {
    const text = joinedText(gauge.limits, parts);
    if (text === null) return [];
    const meter = meterOf(gauge, text);
    return [
      { ...meter, description: `${meter.description}, all parts as one post` },
    ];
  });
}

/**
 * The accounts that get the text that the editor shows: the one account
 * that `shown` names, for a text of its own, or for null the chosen
 * accounts that get the post's.
 */
export function readersOf(
  choices: readonly Choice[],
  shown: string | null,
): Channel[] {
  return choices
    .filter(({ channel, chosen, own }) =>
      shown === null ? chosen && !own : channel.id === shown,
    )
    .map(({ channel }) => channel);
}

/**
 * What the editor says next to the post's text when no account gets it,
 * because each that is chosen has a text of its own: whose texts go out
 * in its place. Null while an account gets it, or none is chosen.
 */
export function unreadNote(choices: readonly Choice[]): string | null {
  const own = choices.filter((choice) => choice.own);
  if (own.length === 0 || readersOf(choices, null).length > 0) return null;
  const handles = new Intl.ListFormat("en").format(
    own.map(({ channel }) => channel.handle),
  );
  return `No account gets this text: ${handles} ${own.length === 1 ? "has its" : "have their"} own.`;
}

/**
 * Who a post goes to, in a few words: the handle of the one channel, or how
 * many there are.
 */
export function audienceOf(choices: readonly Choice[]): string {
  const picked = choices.filter((choice) => choice.chosen);
  const [only] = picked;
  return picked.length === 1 && only
    ? only.channel.handle
    : `${picked.length} accounts`;
}
