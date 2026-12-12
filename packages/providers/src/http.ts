import type { Fetch } from "@pigy/core";
import { ProviderError } from "./errors.ts";
import { publicUrl } from "./host.ts";

/**
 * How adapters send a request. Whatever the network, they need the same
 * care: a network that does not answer must not hold up a workflow for
 * ever, an answer must not be larger than pigy is willing to read, and a
 * redirect must not carry a token to another host.
 */

export type HttpLimits = {
  /** How long to wait for an answer, in milliseconds. */
  timeoutMs: number;
  /** A transport error may echo a signed address or a request body. */
  omitCause?: boolean;
  /** The longest body to read, in bytes. */
  maxBytes: number;
  /**
   * What to do with a body that is longer: fail, unless this is true.
   * Then the first `maxBytes` of it are the answer and the rest is not
   * read. For an answer whose beginning is all that is asked of it, as
   * the head of a page.
   */
  partial?: boolean;
  /**
   * Whether the body of an answer is read at all, by its status and its
   * headers: of an answer that this refuses, nothing is read, and its
   * text is empty. For a caller that reads only one kind of answer, so
   * that it waits for the body of no other.
   */
  reads?: (status: number, headers: Headers) => boolean;
};

export type HttpAnswer = {
  status: number;
  headers: Headers;
  /** The body, if it is JSON. Undefined otherwise. */
  json: unknown;
  /** The body as text, whatever it is. */
  text: string;
};

/**
 * The body of `response`, or null if it is longer than `maxBytes`. With
 * `partial`, the first `maxBytes` of a body that is longer.
 */
async function boundedText(
  response: Response,
  maxBytes: number,
  partial: boolean,
): Promise<string | null> {
  // The header is a hint that spares the reading. The count below is what
  // holds, also for a server that sends no header or a wrong one.
  if (!partial && Number(response.headers.get("Content-Length")) > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    const room = maxBytes - bytes;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      if (!partial) return null;
      // A character that the cut goes through is left out.
      return text + decoder.decode(value.subarray(0, room), { stream: true });
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * A signal that gives up after `milliseconds`, like `AbortSignal.timeout`,
 * with a way to let go of its timer: `clear`, which whoever made it calls
 * when the request is over. A timer that is left to run keeps whatever
 * made the request in memory until it is up, which for the object of a
 * workspace is half a minute after every access that it renews.
 */
export function timeLimit(milliseconds: number) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The time is up", "TimeoutError")),
    milliseconds,
  );
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** Whether `status` is that of a redirect. */
export const redirects = (status: number) =>
  // 0 is what a redirect looks like where the runtime hides it.
  status === 0 || (status >= 300 && status < 400);

/**
 * Sends a request to `url` and returns the answer, whatever its status.
 * `host` is how the messages name the other side.
 *
 * It fails with `retry` when no answer came: the host was out of reach, or
 * took too long. Whether the request arrived is unknown then. An adapter
 * that sends what must not happen twice sees to that itself, the way
 * `Provider.publishStep` says.
 *
 * Only a failure of the network is taken for one. Whatever else `fetch`
 * throws is thrown on as it is: it is a bug, or a check that failed, in
 * whatever stands behind `fetch`, and saying that a host could not be
 * reached would hide it.
 */
export async function send(
  fetch: Fetch,
  host: string,
  url: string,
  init: RequestInit,
  limits: HttpLimits,
): Promise<HttpAnswer> {
  const limit = timeLimit(limits.timeoutMs);
  let answer: HttpAnswer;
  try {
    answer = await exchange(fetch, host, url, init, limits, limit.signal);
  } finally {
    limit.clear();
  }
  if (redirects(answer.status)) {
    throw new ProviderError(
      "fail",
      `${host} sends pigy on to another address. Enter the address of the server itself.`,
      { status: answer.status },
    );
  }
  return answer;
}

/**
 * `send`, for the one request that is followed where its answer sends it
 * on: the file in which the host of a Bluesky handle says the DID of the
 * handle, which atproto lets a host send on "up to a reasonable number of
 * redirect hops". It carries nothing secret, and nothing that a host
 * answers on the way is taken for anything but the way. Each address that
 * it is sent on to has to be one that pigy may ask, `publicUrl`, and there
 * are at most `hops` of them. The time of `limits` is for the whole way: a
 * host that sends pigy on gets no more time for it. `follows` can refuse
 * an address that `publicUrl` passes.
 */
export async function sendFollowing(
  fetch: Fetch,
  url: string,
  init: RequestInit,
  limits: HttpLimits,
  hops: number,
  follows: (url: string) => boolean = () => true,
): Promise<HttpAnswer & { url: string }> {
  const deadline = timeLimit(limits.timeoutMs);
  try {
    return await following(
      url,
      async (at) => ({
        ...(await exchange(
          fetch,
          new URL(at).host,
          at,
          init,
          limits,
          deadline.signal,
        )),
        // A relative address in a page is relative to the page that
        // answered, which a manual redirect can have changed.
        url: at,
      }),
      {
        hops,
        follows,
        refuse: (answer, at) =>
          new ProviderError(
            "fail",
            `${new URL(at).host} sends pigy on to an address that it does not follow.`,
            { status: answer.status },
          ),
      },
    );
  } finally {
    deadline.clear();
  }
}

/**
 * Asks `url` with `ask`, and where the answer sends the request on, the
 * address that it names: only an address that pigy may ask, `publicUrl`,
 * that `follows` takes, and `hops` times at most. Returns the first answer
 * that sends nothing on. One that sends the request where it is not
 * followed is not followed: what `refuse` makes of it, and of the address
 * that answered with it, is thrown. `ask` lets go of the body of an answer
 * that sends the request on, and gives the whole way its time: the way of
 * the request for a file, `fetchAsset` of asset.ts, and of `sendFollowing`
 * above, which the card of a link is read with.
 */
export async function following<
  Answer extends { status: number; headers: Headers },
>(
  url: string,
  ask: (url: string) => Promise<Answer>,
  {
    hops,
    follows = () => true,
    refuse,
  }: {
    hops: number;
    follows?: (url: string) => boolean;
    refuse: (answer: Answer, at: string) => Error;
  },
): Promise<Answer> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const answer = await ask(at);
    if (!redirects(answer.status)) return answer;
    const location = answer.headers.get("Location");
    let next: string | null = null;
    try {
      next = location === null ? null : publicUrl(new URL(location, at).href);
    } catch {
      next = null;
    }
    if (next === null || !follows(next) || hop >= hops) {
      throw refuse(answer, at);
    }
    at = next;
  }
}

/**
 * `send`, with the answer of a redirect returned as it is. It gives up
 * when `timeout` says so: the time of `limits`, which the caller counts.
 */
async function exchange(
  fetch: Fetch,
  host: string,
  url: string,
  init: RequestInit,
  { maxBytes, partial = false, reads, omitCause }: HttpLimits,
  timeout: AbortSignal,
): Promise<HttpAnswer> {
  const unreachable = (cause: unknown) =>
    new ProviderError(
      "retry",
      `${host} could not be reached.`,
      omitCause ? {} : { cause },
    );
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      // A redirect is not followed: it could lead anywhere, and the request
      // carries credentials.
      redirect: "manual",
      signal: timeout,
    });
  } catch (cause) {
    // What a `fetch` that gets no answer fails with: a TypeError, and when
    // the time is up, whatever the runtime makes of the signal.
    if (!(cause instanceof TypeError) && !timeout.aborted) throw cause;
    throw unreachable(cause);
  }
  let text: string | null;
  try {
    // Nothing is asked of the body of an answer that sends the request
    // on, by whoever follows it or refuses to, nor of one that the
    // caller does not read: it is given up, which also lets go of the
    // connection.
    if (
      redirects(response.status) ||
      reads?.(response.status, response.headers) === false
    ) {
      await response.body?.cancel();
      text = "";
    } else {
      text = await boundedText(response, maxBytes, partial);
    }
  } catch (cause) {
    // A rate limit and its Retry-After header apply even if the body
    // breaks off or takes too long. Do not lose them to a network error.
    if (response.status !== 429) throw unreachable(cause);
    text = "";
  }
  const { status, headers } = response;
  if (text === null) {
    throw new ProviderError(
      "fail",
      `${host} answered with more than pigy is willing to read.`,
      { status },
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status, headers, json, text };
}

/**
 * The time a `Retry-After` header names, or undefined. The header holds a
 * number of seconds or a date.
 */
export function retryAfter(headers: Headers, now: Date): Date | undefined {
  const value = headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value))
    return new Date(now.getTime() + Number(value) * 1000);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** `value` if it is an HTTPS address, null otherwise. */
export function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Random bytes for a value that must not be guessed, as base64url. */
export function randomToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

/**
 * What a request with a stream for its body adds to its `RequestInit`:
 * that it sends the body as it goes, before an answer comes, which the
 * Fetch standard asks of every request whose body is a stream. A runtime
 * that sends such a body anyway ignores it. The DOM types of TypeScript
 * do not have it yet.
 */
export const streamed = { duplex: "half" } as RequestInit;
