import {
  chunksOf,
  cleanImage,
  type Fetch,
  ImageRefused,
  type LinkCard,
  scanImage,
} from "@pigy/core";
import { fetchCardPicture } from "@pigy/providers/card";
import { type LogContext, log } from "../log.ts";
import {
  type ImageTransformer,
  makeVariant,
  VariantFailed,
} from "../media/transform.ts";

/**
 * What the step `cards` of the publishing workflow does: it reads the
 * pages of the links of a post, several at once, and is over within a
 * time of its own, with what it has read by then.
 *
 * It never fails. That is what lets the workflow call the step without
 * catching anything around it: what is thrown out of the step is then
 * never a card that was not read, and always the platform's, which the
 * workflow throws on. See `withCards` in workflow.ts.
 */

/**
 * How many pages a delivery reads for the cards of its links at most, and
 * how many of them at once. Each has its seconds and its bytes,
 * `cardLimits` of @pigy/providers, and what a page can make pigy work
 * has a bound there too. So the reading is over within
 * `maxCardsPerDelivery / cardsAtOnce` times the seconds of one page,
 * which is ten seconds, whatever the pages are. A thread with more links
 * than this goes out with cards for the first of them.
 */
export const maxCardsPerDelivery = 8;
export const cardsAtOnce = 4;

/**
 * How long the reading takes at the longest, in milliseconds, whatever
 * stands behind a page: after that the links that are not read go
 * without a card. Longer than the pages take by their own limits, so it
 * ends only a reading in which something hangs that those do not end,
 * and half of what the platform gives the step, `cardStep` of
 * workflow.ts, which is then never what ends it.
 */
export const cardsDeadlineMs = 15_000;

/**
 * A time that passes: `passed` resolves after so many milliseconds, and
 * `clear` gives the timer up for whoever is done before.
 */
export type Deadline = (milliseconds: number) => {
  passed: Promise<void>;
  clear: () => void;
};

/** A deadline by the timer of the runtime. */
export const deadlineByTimer: Deadline = (milliseconds) => {
  let clear = () => {};
  const passed = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    clear = () => clearTimeout(timer);
  });
  return { passed, clear: () => clear() };
};

/**
 * The cards of `links`, in their order, read with `read`: null for a
 * link that is null, for a page without a card, for a link beyond
 * `maxCardsPerDelivery` and for one that was not read by the time that
 * `deadline` gives, `cardsDeadlineMs`.
 *
 * `read` answers null for a page that cannot be read, as `fetchLinkCard`
 * does. What it throws is no failure of a page but one of pigy's, such
 * as a simulated world that refuses: it is logged, and the link has no
 * card. That is this function's own call, and so its own to catch.
 */
export async function readCards(
  links: readonly (string | null)[],
  read: (link: string) => Promise<LinkCard | null>,
  deadline: Deadline,
  /** What a line of the log says of the delivery that the cards are for. */
  where: LogContext = {},
): Promise<(LinkCard | null)[]> {
  const cards: (LinkCard | null)[] = links.map(() => null);
  // The first of them, in the order of the parts.
  const wanted = links
    .flatMap((link, index) => (link === null ? [] : [{ link, index }]))
    .slice(0, maxCardsPerDelivery);
  // Several at once, each taking the next link that nobody has taken: a
  // thread does not wait for its pages one after the other, and no more
  // than `cardsAtOnce` requests are open.
  let next = 0;
  let over = false;
  const reader = async () => {
    while (!over) {
      const taken = wanted[next++];
      if (taken === undefined) return;
      try {
        cards[taken.index] = await read(taken.link);
      } catch (error) {
        // Not the link: an address is somebody's text.
        log.error("delivery", "The card of a link was not read", where, error);
      }
    }
  };
  const { passed, clear } = deadline(cardsDeadlineMs);
  try {
    await Promise.race([
      Promise.all(
        Array.from({ length: Math.min(cardsAtOnce, wanted.length) }, reader),
      ),
      passed,
    ]);
  } finally {
    over = true;
    clear();
  }
  // As they are now: a page that answers after the time is up changes
  // nothing of what is handed out.
  return [...cards];
}

const maxSourceSide = 8192;
const maxSourcePixels = 16_000_000;
const pictureSide = 1200;
const maxPictureBytes = 1_000_000;

/**
 * A page chooses the file, so be stricter than for an attachment. Check
 * the layout and strip metadata before the decoder sees it. Always make
 * a still JPEG, even of a JPEG that fits. This both proves that the
 * picture can be drawn and puts a bound on what comes back from Images.
 * Both networks take this, including the million-byte external thumb.
 */
async function pictureOf(
  bytes: Uint8Array,
  transformer: ImageTransformer,
  signal: AbortSignal,
) {
  const file = new Blob([bytes]);
  const facts = await scanImage(chunksOf(file.stream()));
  if (
    facts.width > maxSourceSide ||
    facts.height > maxSourceSide ||
    facts.width * facts.height > maxSourcePixels
  )
    return null;
  const pieces: Uint8Array[] = [];
  await cleanImage(chunksOf(file.stream()), facts, (piece) => {
    pieces.push(piece);
  });
  const clean = new Blob(pieces);
  const picture = await makeVariant(
    transformer,
    async () => {
      signal.throwIfAborted();
      return clean.stream();
    },
    {
      width: Math.min(pictureSide, facts.width),
      height: Math.min(pictureSide, facts.height),
    },
    {
      type: "image/jpeg",
      maxBytes: maxPictureBytes,
      maxPixels: pictureSide * pictureSide,
    },
  );
  const { type, width, height, animated } = picture.facts;
  if (
    type !== "image/jpeg" ||
    animated ||
    width > pictureSide ||
    height > pictureSide
  )
    return null;
  return picture.bytes;
}

/**
 * The bytes exist only inside the upload step. Even if a fetch or Images
 * never answers, the caller goes on without them. Never log the exception:
 * a fetch failure can repeat the URL, a decoder error part of the file.
 */
export async function readCardPicture(
  fetch: Fetch,
  card: LinkCard,
  ownHosts: readonly string[],
  transformer: ImageTransformer,
  deadline: Deadline,
  where: LogContext = {},
): Promise<Uint8Array | null> {
  const controller = new AbortController();
  const { signal } = controller;
  const read = async () => {
    const bytes = await fetchCardPicture(fetch, card, ownHosts, signal);
    return bytes && pictureOf(bytes, transformer, signal);
  };
  const { passed, clear } = deadline(cardsDeadlineMs);
  try {
    return await Promise.race([read(), passed.then(() => null)]);
  } catch (error) {
    if (!(error instanceof ImageRefused || error instanceof VariantFailed)) {
      log.error(
        "delivery",
        "The picture of a card could not be read or converted",
        where,
      );
    }
    return null;
  } finally {
    controller.abort();
    clear();
  }
}
