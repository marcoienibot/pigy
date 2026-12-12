import { type Fetch, type LinkCard, linkCardSchema } from "@pigy/core";
import { AssetRefused, fetchAsset } from "./asset.ts";
import { ProviderError } from "./errors.ts";
import { askableUrl } from "./host.ts";
import { decodeEntities } from "./html.ts";
import { sendFollowing } from "./http.ts";

/**
 * Reads the page that a link leads to, for the card of the link: what the
 * page says of itself in its head, as text. Bluesky and LinkedIn show a
 * card only if whoever posts sends one, so pigy reads the page, when a
 * post goes out and in the editor before.
 *
 * The address is one that a person wrote into a post, and the page is
 * anybody's. So this is the most guarded request that pigy makes:
 *
 * - **Where it goes.** Only to an HTTPS address at a public host,
 *   `publicUrl` of host.ts: no address of a private network, no IP
 *   address, no port. A page may send the request on, as a shortened link
 *   does, a few times and only to such an address again, and the whole
 *   way has the time of one request: `sendFollowing` of http.ts.
 * - **What it carries.** Nothing: no credentials, no cookie, nothing of
 *   the person or of the post. It is a `GET` that changes nothing.
 * - **What it reads.** Only an answer with the status 200 that says that
 *   it is HTML in UTF-8, and of that the first `maxBytes`: the head of a
 *   page is at its beginning, and the rest is not read. That is decided
 *   by the status and the headers, before anything of a body is read:
 *   the body of an error page, of a file and of an answer that sends the
 *   request on is given up unread. A page that names another encoding
 *   for itself, in a `<meta>` tag, has no card either, unless its answer
 *   said UTF-8.
 * - **What it takes.** The title and the description, from the Open Graph
 *   tags or, without them, from `<title>` and the description of the
 *   page. They are found by looking through the text of the page once,
 *   `readPage`, in work that is bounded by its length: nothing of it is
 *   run, loaded or built into a document, and no timer could interrupt
 *   the looking. A card holds text, cut to a length, and whether the
 *   page offers a picture. Only `fetchCardPicture` asks for the picture.
 *   Its address never leaves this file.
 *
 * A page that cannot be read is no failure of anything: the link has no
 * card then. So this returns null for whatever goes wrong at the other
 * end, and for an address that it does not ask. Only what is no failure
 * of a network comes out as it is, as from every request of an adapter.
 */

export type CardLimits = {
  /** How long the whole way to the page may take, in milliseconds. */
  timeoutMs: number;
  /** How much of the page is read, in bytes. */
  maxBytes: number;
  /** How often the request may be sent on. */
  hops: number;
};

export const cardLimits: CardLimits = {
  timeoutMs: 5000,
  maxBytes: 256 * 1024,
  hops: 3,
};

// What a card holds of a page at most, in UTF-16 code units: less than
// `linkCardSchema` takes, so that a card that is made here always passes.
const maxTitleLength = 200;
const maxDescriptionLength = 500;

// How many `<meta>` tags of a page are looked at, and how long one may
// be. A page that has more, or longer ones, is not what this is for, and
// the work that a page can make pigy do has an end.
const maxMetaTags = 200;
const maxTagLength = 4096;

// How much of a page is looked through, in UTF-16 code units, and how
// many of its tags. `fetchLinkCard` reads no more than `maxBytes` of a
// page, which is at least as many bytes as characters: the first is the
// same bound for whoever hands `cardOf` a text of their own. The second
// is far more than a page has before its head ends.
const maxPageLength = cardLimits.maxBytes;
const maxTags = 20_000;

/**
 * How many characters `readPage` may look at for a page of `length`. It
 * looks at each once and at those of a `<meta>` tag three times, to find
 * its end, to cut it out and to read its attributes, so a page stays far
 * below this whatever it is. It is the second line of defence: a mistake
 * in the scan that made it look at a stretch again and again would end
 * here and not in seconds of a processor, which no timer interrupts.
 */
const maxWork = (length: number) => 4 * length + 4096;

/**
 * `text` as plain text of at most `maxLength`: character references
 * resolved, without the characters that are no text, and with its
 * whitespace as single spaces.
 */
function plain(text: string, maxLength: number): string {
  let cut = "";
  for (const character of decodeEntities(text).replace(/\s+/g, " ").trim()) {
    if (isNoText(character.codePointAt(0) ?? 0)) continue;
    if (cut.length + character.length > maxLength) break;
    cut += character;
  }
  return cut.trim();
}

/**
 * Whether a code point is none that a title is written with: a control
 * character, or one that turns the direction of a text around, with
 * which a title could rearrange what stands next to it.
 */
function isNoText(codePoint: number): boolean {
  return (
    codePoint < 0x20 ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    // The Arabic letter mark, and the marks of both directions.
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0xfeff
  );
}

/**
 * `text` with the letters A to Z in lower case and everything else as it
 * is. The names of HTML are compared this way, and never with
 * `toLowerCase`: that changes other letters too, and the length of a text
 * with them, so that a place in the lowered text is not the same place
 * in the text.
 */
const asciiLower = (text: string) =>
  text.replace(/[A-Z]/g, (letter) =>
    String.fromCharCode(letter.charCodeAt(0) + 32),
  );

const isSpace = (character: string | undefined) =>
  character === " " ||
  character === "\n" ||
  character === "\t" ||
  character === "\r" ||
  character === "\f";

/**
 * The attributes of the tag whose text is `tag`, with their names in
 * lower case, the first of each name. One pass: a name is read once,
 * whether or not a value follows it.
 */
function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const { length } = tag;
  let at = 0;
  while (at < length) {
    if (isSpace(tag[at]) || tag[at] === "/") {
      at++;
      continue;
    }
    // A name goes up to whitespace, "=" or "/". A "=" that begins one is
    // part of it, as in the HTML standard, so that every round moves on.
    const begins = at++;
    while (
      at < length &&
      !isSpace(tag[at]) &&
      tag[at] !== "=" &&
      tag[at] !== "/"
    ) {
      at++;
    }
    const name = asciiLower(tag.slice(begins, at));
    while (isSpace(tag[at])) at++;
    let value = "";
    if (tag[at] === "=") {
      at++;
      while (isSpace(tag[at])) at++;
      const quote = tag[at];
      if (quote === '"' || quote === "'") {
        const closes = tag.indexOf(quote, at + 1);
        const ends = closes === -1 ? length : closes;
        value = tag.slice(at + 1, ends);
        at = ends + 1;
      } else {
        const from = at;
        while (at < length && !isSpace(tag[at])) at++;
        value = tag.slice(from, at);
      }
    }
    if (!attributes.has(name)) attributes.set(name, value);
  }
  return attributes;
}

/** The encoding that a `Content-Type`, of a header or a tag, names. */
function charsetOf(contentType: string): string | undefined {
  return /charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType)?.[1];
}

/** Whether `charset` is a name of UTF-8, which is how a page is read. */
const isUtf8 = (charset: string) => /^utf-?8$/i.test(charset.trim());

// A start tag outside this set ends the head. Some of these are old
// names that the HTML parser still accepts in the head.
const headTags = new Set([
  "html",
  "head",
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "script",
  "style",
  "noscript",
  "noframes",
  "template",
  "title",
]);

// Look only as far as the longest name we need, "/template", and the
// character that ends it. Anything else is an unknown tag. A name ends
// at whitespace, "/" or ">", so "<metadata>" is not "<meta>".
function tagAt(page: string, open: number) {
  const beginning = page.slice(open + 1, open + 11);
  return asciiLower(/^\/?[a-z]+(?=[\t\n\f\r />])/i.exec(beginning)?.[0] ?? "");
}

/** Whether `character` is one of the letters that the name of a tag begins with. */
function isLetter(character: string | undefined): boolean {
  if (character === undefined) return false;
  const code = character.charCodeAt(0) | 0x20;
  return code >= 0x61 && code <= 0x7a;
}

/**
 * Where the tag ends whose name begins at `from` of `page`: the place of
 * its ">", or -1 if it has none before `limit`. The name and the
 * attributes are passed over as the HTML standard reads them, so a ">"
 * within the quotes of a value is none of the tag's. A quote opens a
 * value only where a value begins, after "=": anywhere else it is a
 * character of a name or of a value without quotes, as in `title=it's`.
 * One pass, which looks at each character once.
 */
function tagEnd(page: string, from: number, limit: number): number {
  // What the character at hand is part of: the name of the tag, the room
  // before an attribute, the name of one, the room after that name, the
  // room after a "=", a value without quotes, or a value within the
  // quote that `state` is.
  type State = "tag" | "before" | "name" | "after" | "equals" | "bare" | Quote;
  type Quote = '"' | "'";
  // Declared as any of them: the compiler would otherwise take the state
  // at the top of the loop for the one that it begins with.
  let state = "tag" as State;
  for (let index = from; index < limit; index++) {
    const character = page[index];
    if (state === '"' || state === "'") {
      if (character === state) state = "before";
    } else if (character === ">") {
      return index;
    } else if (state === "equals") {
      // Whitespace after a "=" is still before the value.
      if (!isSpace(character)) {
        state = character === '"' || character === "'" ? character : "bare";
      }
    } else if (state === "bare") {
      // Goes on to whitespace or ">", whatever else it holds.
      if (isSpace(character)) state = "before";
    } else if (character === "/") {
      state = "before";
    } else if (isSpace(character)) {
      state = state === "name" || state === "after" ? "after" : "before";
    } else if (state === "tag") {
      // The name of the tag goes on.
    } else if (character === "=" && state !== "before") {
      state = "equals";
    } else {
      // A "=" that begins a name is part of it, as in `attributesOf`.
      state = "name";
    }
  }
  return -1;
}

/** What `readPage` found in a page. */
export type PageHead = {
  /** What the `<meta>` tags say, by `property` or `name`, the first of each. */
  meta: Map<string, string>;
  /** What stands in the first `<title>` of the head. */
  title: string | undefined;
  /** The encoding that the page names for itself in a `<meta>` tag. */
  charset: string | undefined;
  /** How many characters were looked at: what the tests bound. */
  work: number;
};

/**
 * What the page `html` says of itself: its `<meta>` tags, its title and
 * the encoding that it names. Nothing of it is run or built into a
 * document: this goes through its text once, from the beginning to the
 * end, and looks at what follows each "<".
 *
 * - A comment, a script and a style are passed over whole, so that what
 *   is written in one is not taken for a tag of the page. One that is
 *   not closed takes the rest of the page with it. A script ends at
 *   `</script` where the name ends there, and not at `</scripture>`,
 *   which a script may well have in a text of its own.
 * - Every tag is passed over whole, the ones that mean nothing here
 *   too, up to the first ">" outside of the quotes of its attributes:
 *   `<a title="<title>No title</title>">` holds no title. A tag is
 *   given up after `maxTagLength`, with what was looked through for
 *   its end.
 * - Recover text beyond the head where possible. An unclosed title
 *   or raw text element takes the rest of the page with it. Only the
 *   head can make us fetch a picture. The body can begin with
 *   text or a start tag even if both `</head>` and `<body>` are omitted.
 *   A template has content of its own, which can include another
 *   template. A noscript is passed over as raw text.
 *
 * Every search goes forward from where the scan stands, and the scan
 * moves past what a search found. A search that finds nothing ends the
 * scan, or is not made a second time. So the work is bounded by the
 * length of the page, whatever the page is, and `maxWork` holds it to
 * that.
 */
export function readPage(html: string): PageHead {
  const page =
    html.length > maxPageLength ? html.slice(0, maxPageLength) : html;
  const head: PageHead = {
    meta: new Map(),
    title: undefined,
    charset: undefined,
    work: 0,
  };
  const budget = maxWork(page.length);
  // The patterns are of this call alone: each keeps where it searches
  // from. Each takes the name with the character that ends it.
  const commentEnd = /--!?>/g;
  const closes = new Map([
    ["script", /<\/script[\t\n\f\r />]/gi],
    ["style", /<\/style[\t\n\f\r />]/gi],
    ["noscript", /<\/noscript[\t\n\f\r />]/gi],
    ["noframes", /<\/noframes[\t\n\f\r />]/gi],
    ["title", /<\/title[\t\n\f\r />]/gi],
    // Inside a template even a literal "</template>" in one of these
    // must not let what follows it out into the head.
    ["textarea", /<\/textarea[\t\n\f\r />]/gi],
    ["iframe", /<\/iframe[\t\n\f\r />]/gi],
    ["noembed", /<\/noembed[\t\n\f\r />]/gi],
    ["xmp", /<\/xmp[\t\n\f\r />]/gi],
  ]);
  let canTakeTitle = true;
  let canOfferPicture = true;
  let templates = 0;
  let metaTags = 0;
  let tags = 0;
  let position = 0;
  /**
   * Moves the scan past the tag whose name begins at `from`, and says
   * where its ">" is, or -1 for a tag that is given up: the scan then
   * stands behind what was looked through for its end.
   */
  const pass = (from: number): number => {
    const limit = Math.min(page.length, from + maxTagLength);
    const end = tagEnd(page, from, limit);
    head.work += (end === -1 ? limit : end) - from;
    position = end === -1 ? limit : end + 1;
    return end;
  };
  while (position < page.length) {
    while (position < page.length && page[position] !== "<") {
      if (templates === 0 && !isSpace(page[position])) canOfferPicture = false;
      position++;
      head.work++;
    }
    if (position === page.length || ++tags > maxTags || head.work > budget)
      break;
    const open = position++;
    head.work++;

    if (page.startsWith("<!--", open)) {
      // HTML also ends a comment at "--!>" and accepts the abrupt
      // endings "<!-->" and "<!--->". Never skip a body tag after one.
      const start = open + 4;
      if (page[start] === ">") position = start + 1;
      else if (page.startsWith("->", start)) position = start + 2;
      else {
        commentEnd.lastIndex = start;
        if (!commentEnd.test(page)) break;
        position = commentEnd.lastIndex;
      }
      head.work += position - open - 1;
      continue;
    }
    // A doctype or bogus comment is not body text.
    if (page[position] === "!" || page[position] === "?") {
      const end = page.indexOf(">", position);
      if (end === -1) break;
      head.work += end - position;
      position = end + 1;
      continue;
    }
    // A tag begins with a letter, after the "/" of one that closes.
    // A bare "<" is text.
    const from = page[position] === "/" ? position + 1 : position;
    if (!isLetter(page[from])) {
      if (templates === 0) canOfferPicture = false;
      continue;
    }
    const tag = tagAt(page, open);
    const opening = from === position;
    const end = pass(from);
    if (end === -1) {
      // We gave up inside a tag. We cannot tell where the head ends.
      canOfferPicture = false;
      continue;
    }
    if (tag === "template") {
      templates++;
      continue;
    }
    if (tag === "/template") {
      if (templates > 0) templates--;
      continue;
    }
    if (tag === "plaintext") break;
    if (templates === 0) {
      if (tag === "/head" || tag === "body" || tag === "svg")
        canTakeTitle = false;
      if (
        (opening && !headTags.has(tag)) ||
        tag === "/head" ||
        tag === "/html" ||
        tag === "/body" ||
        tag === "/br"
      )
        canOfferPicture = false;
    }
    const pattern = closes.get(tag);
    if (pattern) {
      pattern.lastIndex = position;
      const closing = pattern.exec(page);
      if (closing === null) break;
      head.work += closing.index - position;
      if (
        tag === "title" &&
        templates === 0 &&
        head.title === undefined &&
        canTakeTitle
      ) {
        head.title = page.slice(position, closing.index);
      }
      // Past the tag that closes it, which ends like every other.
      if (pass(closing.index + 2) === -1) canOfferPicture = false;
    } else if (templates === 0 && tag === "meta" && metaTags < maxMetaTags) {
      metaTags++;
      // Looked at once for its end, and twice more here: to cut the
      // attributes out and to read them.
      const attributesFrom = from + "meta".length;
      head.work += (end - attributesFrom) * 2;
      const attributes = attributesOf(page.slice(attributesFrom, end));
      const content = attributes.get("content");
      const declared =
        attributes.get("charset") ??
        (asciiLower(attributes.get("http-equiv") ?? "") === "content-type"
          ? charsetOf(content ?? "")
          : undefined);
      head.charset ??= declared;
      const key = asciiLower(
        attributes.get("property") ?? attributes.get("name") ?? "",
      );
      // A tag in the body cannot make pigy ask for a file.
      if (!canOfferPicture && pictureTags.includes(key)) continue;
      if (key && content !== undefined && !head.meta.has(key)) {
        head.meta.set(key, content);
      }
    }
  }
  return head;
}

const pictureTags = [
  "og:image:secure_url",
  "og:image",
  "og:image:url",
  "twitter:image",
  "twitter:image:src",
];

/** At most the first value of each, from the same bounded scan as the title. */
function pictureOf(
  meta: Map<string, string>,
  base: string,
  ownHosts: readonly string[],
) {
  for (const tag of pictureTags) {
    const value = meta.get(tag);
    if (!value) continue;
    const address = decodeEntities(value).trim();
    if (!address || address.startsWith("#")) continue;
    try {
      const url = askableUrl(new URL(address, base).href, ownHosts);
      if (url && url.length <= 2048) return url;
    } catch {
      // A malformed address leaves the next tag its turn.
    }
  }
  return null;
}

/**
 * The card that the page `html` at `url` makes of itself, or null if it
 * says nothing that a card could show.
 *
 * `html` is the page read as UTF-8. `utf8Declared` says that the answer
 * which carried it named that encoding. Without that word, a page that
 * names another encoding for itself, in a `<meta>` tag, has no card: its
 * letters would come out garbled.
 */
export function cardOf(
  url: string,
  html: string,
  { utf8Declared = false }: { utf8Declared?: boolean } = {},
): LinkCard | null {
  return pageAt(url, html, utf8Declared, url, [])?.card ?? null;
}

function pageAt(
  url: string,
  html: string,
  utf8Declared: boolean,
  base: string,
  ownHosts: readonly string[],
) {
  const { meta, title: pageTitle, charset } = readPage(html);
  if (!utf8Declared && charset !== undefined && !isUtf8(charset)) return null;
  // The first that says something: a tag that is there and empty says
  // nothing.
  const first = (maxLength: number, ...said: (string | undefined)[]) => {
    for (const text of said) {
      const cut = text === undefined ? "" : plain(text, maxLength);
      if (cut !== "") return cut;
    }
    return "";
  };
  const title = first(
    maxTitleLength,
    meta.get("og:title"),
    meta.get("twitter:title"),
    pageTitle,
  );
  const description = first(
    maxDescriptionLength,
    meta.get("og:description"),
    meta.get("twitter:description"),
    meta.get("description"),
  );
  if (title === "" && description === "") return null;
  const picture = pictureOf(meta, base, ownHosts);
  const card = linkCardSchema.safeParse({
    url,
    // A card is headed by something: the host, where the page names
    // nothing. So every card has a title, which `linkCardSchema` holds
    // it to, and LinkedIn, which requires one of an article, gets one.
    title: title || new URL(url).host,
    description,
    ...(picture && { hasPicture: true }),
  });
  return card.success ? { card: card.data, picture } : null;
}

/**
 * Whether an answer is one whose body this reads: a page, with the
 * status 200, that says that it is HTML and names no encoding but UTF-8.
 */
function isReadablePage(status: number, headers: Headers): boolean {
  if (status !== 200) return false;
  const contentType = headers.get("Content-Type") ?? "";
  const type = asciiLower(contentType.split(";")[0]?.trim() ?? "");
  if (type !== "text/html" && type !== "application/xhtml+xml") return false;
  // The body is read as UTF-8, which a page that names no encoding
  // nearly always is. One that names another would come out garbled.
  const charset = charsetOf(contentType);
  return charset === undefined || isUtf8(charset);
}

/** What `fetchLinkCard` can be told besides the link. */
export type CardOptions = {
  limits?: CardLimits;
  /**
   * The hosts of pigy itself, as `URL.host` writes them, which are never
   * asked, at first or where a page sends the request on: pigy has
   * nothing to learn from a page of its own, and a request of a Worker
   * to the zone that it is deployed on is not always one from outside,
   * as host.ts says.
   */
  ownHosts?: readonly string[];
};

/**
 * The card of the link `link`, read from its page with `fetch`, or null
 * if there is none to be had: the top of this file has the rules.
 */
export async function fetchLinkCard(
  fetch: Fetch,
  link: string,
  options: CardOptions = {},
): Promise<LinkCard | null> {
  return (await fetchPage(fetch, link, options))?.card ?? null;
}

async function fetchPage(
  fetch: Fetch,
  link: string,
  { limits = cardLimits, ownHosts = [] }: CardOptions,
) {
  const url = askableUrl(link, ownHosts);
  if (url === null) return null;
  const foreign = (at: string) => !ownHosts.includes(new URL(at).host);
  try {
    const answer = await sendFollowing(
      fetch,
      url,
      {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": "pigy (link preview)",
        },
      },
      {
        timeoutMs: limits.timeoutMs,
        maxBytes: limits.maxBytes,
        partial: true,
        // Decided before anything of the body is read: an error page, a
        // file or a film is not waited for.
        reads: isReadablePage,
      },
      limits.hops,
      foreign,
    );
    if (!isReadablePage(answer.status, answer.headers)) return null;
    return pageAt(
      link,
      answer.text,
      charsetOf(answer.headers.get("Content-Type") ?? "") !== undefined,
      answer.url,
      ownHosts,
    );
  } catch (error) {
    // No answer, an answer that pigy does not read, or a way to the page
    // that it does not follow.
    if (error instanceof ProviderError) return null;
    throw error;
  }
}

/** A picture has the same time and redirects as a page, and 4 MiB. */
export const pictureLimits = { ...cardLimits, maxBytes: 4 * 1024 * 1024 };

/**
 * Reads the page anew in the step that uses the bytes. The address of
 * the picture can carry a signature, so neither the card nor the result
 * of a step can hold it. A page that now describes something else gets
 * no picture. The caller checks and cleans the bytes before use.
 */
export async function fetchCardPicture(
  fetch: Fetch,
  card: LinkCard,
  ownHosts: readonly string[],
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  try {
    if (!card.hasPicture) return null;
    const page = await fetchPage(fetch, card.url, { ownHosts });
    if (
      !page?.picture ||
      page.card.title !== card.title ||
      page.card.description !== card.description ||
      signal.aborted
    )
      return null;
    // A server can send a byte at a time. Keep one buffer, never a list
    // of pieces whose overhead would then dwarf the limit.
    const bytes = new Uint8Array(pictureLimits.maxBytes);
    let at = 0;
    await fetchAsset(
      (input, init) => fetch(input, { ...init, cache: "no-store" }),
      page.picture,
      pictureLimits,
      async (piece) => {
        bytes.set(piece, at);
        at += piece.length;
      },
      { ownHosts, signal },
    );
    return bytes.subarray(0, at);
  } catch (error) {
    if (error instanceof AssetRefused || signal.aborted) return null;
    // The caller records a diagnostic without the exception: even
    // the cause of an error from fetch can name the address.
    throw error;
  }
}
