import {
  type Fetch,
  type Limits,
  mediaLimitsOf,
  type SandboxFault,
  type SandboxFaults,
  type SandboxFeed,
  type SandboxPost,
  videoLimitsOf,
} from "@pigy/core";
import {
  linkedInAuthorizationHost,
  linkedInAuthorizationPath,
} from "@pigy/simulators/linkedin";
import type { Bindings } from "../env.ts";
import type { WorkspaceIdentity } from "../workspace/store.ts";
import type { ArmOutcome, WorldContents, WorldRequest } from "./object.ts";

/**
 * The Worker's side of the simulated worlds: the only ways into their
 * Durable Objects, and the addresses of their pages. `worldFetch` is the
 * way for a request to a simulated network. The others are for a person
 * who looks at their sandbox: what is published there, and the faults.
 */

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

/**
 * The most bytes of a request that the world is sent: a video and the
 * form around it. A request with more is answered by the world, with a
 * 413, as a network answers what is more than it takes, and is never
 * read whole.
 */
const maxWorldRequestBytes = maxWorldVideoBytes + 1024 * 1024;

/** The limits of an account in a sandbox: those of its network, with a video of `maxWorldVideoBytes` at most. */
export function sandboxLimits(limits: Limits): Limits {
  const video = videoLimitsOf(limits);
  return {
    ...limits,
    media: {
      ...mediaLimitsOf(limits),
      video: {
        ...video,
        maxBytes: Math.min(video.maxBytes, maxWorldVideoBytes),
      },
    },
  };
}

/**
 * The body of `request`, read whole, or null where it has more than
 * `max` bytes: then no more of it is read.
 */
async function boundedBody(
  request: Request,
  max: number,
): Promise<ArrayBuffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const pieces: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > max) {
      await reader.cancel();
      return null;
    }
    pieces.push(value);
  }
  const whole = new Uint8Array(length);
  let at = 0;
  for (const piece of pieces) {
    whole.set(piece, at);
    at += piece.length;
  }
  return whole.buffer;
}

/**
 * What the `fetch` of a simulated world fails with for a host that the
 * world does not have. It is a TypeError, which is what a `fetch` fails
 * with when a host cannot be reached, so an adapter takes it for that.
 * Unlike on the internet it is for good: a world has the hosts that it
 * has, and trying again later finds the same.
 */
export class WorldHostMissing extends TypeError {
  constructor(readonly host: string) {
    super(`The simulated world has no host ${host}`);
  }
}

/**
 * Whether `error` is the runtime's own failure of a call into a Durable
 * Object, and not what the code of the object threw: the connection to the
 * object was lost, a deploy has reset the object, the object has more to do
 * than it can take. The runtime marks such an error, with `retryable` or
 * with `overloaded`: "Error handling" in the documentation of Durable
 * Objects. An error from the code of an object has neither mark.
 */
function isInfrastructureFailure(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (("retryable" in error && error.retryable === true) ||
      ("overloaded" in error && error.overloaded === true))
  );
}

/**
 * A `fetch` that the simulated world of the sandbox `workspace` answers.
 * It never leaves the Worker: a request goes to the Durable Object of the
 * world and to nothing else, whatever its address. It fails as a `fetch`
 * does that got no answer, with a TypeError, for a host that the world
 * does not have, for an answer that a fault made a simulator lose, and for
 * a world that the runtime could not reach or get an answer from.
 * Anything else that it throws is a failure of pigy's, not of a network.
 *
 * `pigy` is for the requests that a browser makes of a page of the world:
 * the origin at which that browser reaches pigy, which the world takes for
 * where its pigy is. Whoever passes it has read it from the request and
 * from nothing that somebody could have written into an address.
 */
export function worldFetch(
  namespace: Bindings["SIM_WORLD"],
  workspace: WorkspaceIdentity,
  pigy?: string,
): Fetch {
  if (workspace.environment !== "sandbox") {
    throw new Error(`The ${workspace.environment} workspace has no simulation`);
  }
  const ask = async (request: WorldRequest) => {
    try {
      return await namespace
        .getByName(workspace.id)
        .request(workspace, request);
    } catch (error) {
      // The way to the world is to a sandbox what the internet is to a live
      // workspace, and this is a connection that broke on it: nothing is
      // wrong with the request, and it may well work later. Whether it
      // arrived is as unknown as on the internet. Only what the runtime
      // marks as its own is taken for that. What the object threw is a bug
      // in it or in a simulator, and stays one.
      if (!isInfrastructureFailure(error)) throw error;
      throw new TypeError(
        `The simulated world could not be reached: ${error.message}`,
        { cause: error },
      );
    }
  };
  return async (input, init) => {
    const request = new Request(input, init);
    const sent = await boundedBody(request, maxWorldRequestBytes);
    if (request.body && sent === null) {
      return Response.json(
        {
          error: "payload_too_large",
          message: `The simulated world of a sandbox takes no request of more than ${maxWorldRequestBytes} bytes.`,
        },
        { status: 413 },
      );
    }
    // What a network sees of a request, and nothing else of it, such as
    // the signal that would end it.
    const answer = await ask({
      url: request.url,
      method: request.method,
      headers: [...request.headers],
      body: sent,
      ...(pigy !== undefined && { pigy }),
    });
    if (!answer) throw foreign(workspace);
    if ("noSuchHost" in answer) throw new WorldHostMissing(answer.noSuchHost);
    // What `fetch` does when a connection breaks.
    if ("unreachable" in answer) throw new TypeError(answer.unreachable);
    const { status, headers, body } = answer;
    // An answer with one of these statuses has no body, not even an empty
    // one.
    const bodiless = [204, 205, 304].includes(status);
    return new Response(bodiless ? null : body, { status, headers });
  };
}

function foreign(workspace: WorkspaceIdentity): Error {
  return new Error(
    `The simulated world of workspace ${workspace.id} is another workspace's`,
  );
}

/**
 * What is published in the simulated world of the sandbox `workspace`, by
 * account: for each, the posts that begin something, newest first, each
 * with the replies of the account beneath it.
 */
export async function worldFeed(
  namespace: Bindings["SIM_WORLD"],
  workspace: WorkspaceIdentity,
): Promise<SandboxFeed> {
  const contents = await namespace.getByName(workspace.id).contents(workspace);
  if (!contents) throw foreign(workspace);
  return threaded(contents);
}

/**
 * The contents of a world as a feed. A post is a reply if the post that it
 * replies to is there and is the same account's: a thread of pigy's is a
 * chain of those. Anything else stands for itself.
 */
function threaded({ accounts, posts }: WorldContents): SandboxFeed {
  const entries = new Map<string, SandboxPost>();
  const key = (network: string, id: string) => `${network} ${id}`;
  // Oldest first, so that replies are listed in the order they were made.
  for (const {
    network,
    id,
    text,
    createdAt,
    entities,
    card,
    images,
    video,
  } of posts) {
    entries.set(key(network, id), {
      id,
      text,
      createdAt,
      // A post from before the simulators kept them has neither.
      entities: (entities ?? []).map(({ kind, start, end }) => ({
        kind,
        start,
        end,
      })),
      card: card ?? null,
      images: (images ?? []).map(({ blob, alt, width, height }) => ({
        id: blob,
        alt,
        width,
        height,
      })),
      video: video
        ? {
            id: video.blob,
            alt: video.alt,
            width: video.width,
            height: video.height,
            duration: video.duration,
          }
        : null,
      replies: [],
    });
  }
  const beginnings = new Map<string, SandboxPost[]>();
  for (const post of posts) {
    const entry = entries.get(key(post.network, post.id));
    if (!entry) continue;
    const parent =
      post.replyToId === null
        ? undefined
        : posts.find(
            (other) =>
              other.network === post.network &&
              other.id === post.replyToId &&
              other.accountId === post.accountId,
          );
    if (parent) {
      entries.get(key(parent.network, parent.id))?.replies.push(entry);
    } else {
      const account = key(post.network, post.accountId);
      beginnings.set(account, [entry, ...(beginnings.get(account) ?? [])]);
    }
  }
  return {
    accounts: accounts
      .map(({ network, id, handle, name }) => ({
        network,
        id,
        handle,
        name,
        posts: beginnings.get(key(network, id)) ?? [],
      }))
      .sort(
        (a, b) =>
          a.network.localeCompare(b.network) ||
          a.handle.localeCompare(b.handle),
      ),
  };
}

/**
 * The bytes of an image or a video that was published in the world of
 * the sandbox `workspace`, by the name that the feed has for it, or null
 * if the world does not keep them, or never had them. A video is
 * `maxWorldVideoBytes` at most, so it crosses out of the object whole.
 */
export async function worldImage(
  namespace: Bindings["SIM_WORLD"],
  workspace: WorkspaceIdentity,
  id: string,
): Promise<Uint8Array | null> {
  const bytes = await namespace.getByName(workspace.id).image(workspace, id);
  if (bytes === undefined) throw foreign(workspace);
  return bytes;
}

/** How the networks of the sandbox `workspace` can fail, and what is armed. */
export async function worldFaults(
  namespace: Bindings["SIM_WORLD"],
  workspace: WorkspaceIdentity,
): Promise<SandboxFaults> {
  const faults = await namespace.getByName(workspace.id).faults(workspace);
  if (!faults) throw foreign(workspace);
  return faults;
}

/**
 * Arms a fault in the simulated world of the sandbox `workspace`, or says
 * which part of it the network does not have.
 */
export async function armWorldFault(
  namespace: Bindings["SIM_WORLD"],
  workspace: WorkspaceIdentity,
  fault: SandboxFault,
): Promise<ArmOutcome> {
  const outcome = await namespace.getByName(workspace.id).arm(workspace, fault);
  if (!outcome) throw foreign(workspace);
  return outcome;
}

/** Disarms every fault in the simulated world of the sandbox `workspace`. */
export async function disarmWorld(
  namespace: Bindings["SIM_WORLD"],
  workspace: WorkspaceIdentity,
): Promise<SandboxFaults> {
  const faults = await namespace.getByName(workspace.id).disarm(workspace);
  if (!faults) throw foreign(workspace);
  return faults;
}

/** Where the Worker serves the pages of the simulated networks. */
export const worldPagesPath = "/sim/network";

/**
 * The address under which the app, at `origin`, serves the page of a
 * simulated network at `url`. A browser cannot open `url` itself: the host
 * exists in a simulated world only.
 */
export function worldPageUrl(url: string, origin: string): string {
  const { host, pathname, search } = new URL(url);
  return `${origin}${worldPagesPath}/${host}${pathname}${search}`;
}

/**
 * The address of a simulated network that a path of the app under
 * `worldPagesPath` stands for, the reverse of `worldPageUrl`, or undefined
 * if it stands for none that a browser may open.
 *
 * A browser may open the pages that are there for a person, which are the
 * ones where they consent to a connection: `/oauth/authorize`, on Mastodon
 * on the authorization servers of Bluesky and on Threads alike, and
 * LinkedIn's own path on LinkedIn's own host.
 * The rest of a simulated network is its API, which is for the adapters.
 */
export function worldPage(path: string, search: string): URL | undefined {
  if (!path.startsWith(`${worldPagesPath}/`)) return undefined;
  // A host name and nothing that could make an address read as another.
  const [, host, page] =
    /^([a-z0-9.-]+)(\/.*)$/.exec(path.slice(worldPagesPath.length + 1)) ?? [];
  const consents =
    page === "/oauth/authorize" ||
    (host === linkedInAuthorizationHost && page === linkedInAuthorizationPath);
  if (!host || !consents) return undefined;
  try {
    return new URL(`https://${host}${page}${search}`);
  } catch {
    // Not everything that is made of the letters of a host name is one:
    // "xn--" is none. No world has such a host.
    return undefined;
  }
}
