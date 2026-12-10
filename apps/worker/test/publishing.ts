import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Fetch, Row } from "@pigy/core";
import { answerConsent } from "@pigy/simulators/world";
import { expect, onTestFinished, vi } from "vitest";
import { deliveryInstanceId } from "../src/publish/delivery.ts";
import { consentUrl, outcomeOf, pathOf } from "./channels.ts";
import {
  adminEmail,
  type Browser,
  realMastodonDomain,
  setup,
  signedIn,
  type TestSetup,
  urlOf,
} from "./helpers.ts";
import {
  newId,
  objectOf,
  type ReceivedPatch,
  type SyncClient,
  workspaceIds,
} from "./sync-client.ts";

/**
 * What the tests of publishing share: the steps that a person takes, and
 * ways to follow a delivery and to look at what it left behind.
 */

/**
 * How long a test waits for a workflow to get somewhere, for `vi.waitFor`:
 * far longer than it takes. A workflow runs apart from the test, on a
 * machine that other test runs share, and a wait that is only just long
 * enough fails a test now and then for no fault of the code. The tests of
 * this package have a time limit to match: see vitest.config.ts.
 */
export const patience = { timeout: 15_000, interval: 20 };

/**
 * Has the publishing workflows of the test run without waiting: a wait
 * that a workflow asks for is over at once. Returns the introspector of
 * `cloudflare:test`, which lists the runs that the test has started.
 *
 * A test of publishing calls this before anything is published. Without
 * it, a workflow that waits for a network does so in real time.
 */
export async function pipeline() {
  const workflows = await introspectWorkflow(env.PUBLISH);
  await workflows.modifyAll(async (modifier) => {
    await modifier.disableSleeps();
  });
  onTestFinished(() => stopWatching(workflows));
  return workflows;
}

// The gates of the test that is running, by what opens each.
const gates = new Set<() => void>();

/**
 * Ends the introspection of the workflows of a test. The runs come to an
 * end first, which they do not while a request of theirs waits at a gate:
 * a test that fails before it opens its gate would never finish.
 */
export async function stopWatching(workflows: {
  dispose(): Promise<void>;
}): Promise<void> {
  for (const open of gates) open();
  gates.clear();
  await workflows.dispose();
}

/** A signed-in admin, their workspaces, and workflows that do not wait. */
export async function started(options: Parameters<typeof setup>[0] = {}) {
  const test = setup(options);
  const browser = await signedIn(test, { email: adminEmail });
  const workflows = await pipeline();
  return { test, browser, workflows, workspaces: await workspaceIds(browser) };
}

/**
 * Connects an account of what stands for the real networks to a live
 * workspace, and returns the ID of its channel: the account that `setup()`
 * has made, or one that the test has added to the world.
 */
export async function connectAccount(
  { network }: Pick<TestSetup, "network">,
  browser: Browser,
  workspaceId: string,
  account: { domain: string; accountId: string } = {
    domain: realMastodonDomain,
    accountId: network.account.id,
  },
): Promise<string> {
  const url = await consentUrl(browser, workspaceId, account.domain);
  const callback = await answerConsent(network.mastodon.fetch, url, {
    account: account.accountId,
  });
  const outcome = outcomeOf(await browser.fetch(pathOf(callback)));
  expect(outcome.connect).toBe("connected");
  if (!outcome.channel) throw new Error("The connection names no channel");
  return outcome.channel;
}

/**
 * A gate between the app and the networks, for `interceptNetwork` of
 * `setup()`: once it is closed, a request that `holds` picks out, given as
 * "METHOD address", waits at it until the test opens it. That makes a
 * moment last in which a delivery is in the middle of a step.
 *
 * The test and the request look at the gate from time to time, each on a
 * timer of its own. Neither wakes the other with a promise: the request is
 * made by a step of a workflow, which the runtime runs apart from the
 * test, and a promise that one of the two resolves for the other can leave
 * the other waiting for good.
 */
export function gate(holds: (request: string) => boolean) {
  const state = { closed: false, waiting: 0 };
  const open = () => {
    state.closed = false;
  };
  return {
    intercept:
      (network: Fetch): Fetch =>
      async (input, init) => {
        if (state.closed && holds(`${init?.method ?? "GET"} ${urlOf(input)}`)) {
          state.waiting++;
          while (state.closed) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          state.waiting--;
        }
        return network(input, init);
      },
    /** Holds the requests from now on. */
    close() {
      state.closed = true;
      gates.add(open);
    },
    /** Waits until a request waits at the gate. */
    async reached(): Promise<void> {
      await vi.waitFor(
        () => expect(state.waiting).toBeGreaterThan(0),
        patience,
      );
    },
    /** Lets through what waits, and everything after it. */
    open,
  };
}

/** The request that posts a status to the server of `setup()`. */
export const postStatus = `POST https://${realMastodonDomain}/api/v1/statuses`;

/**
 * For `interceptNetwork` of `setup()`: answers a request to post a status
 * in place of the network, while `on()` says so. `answer` gets the
 * network, to pass the request on if it wants it carried out.
 */
export function inPlaceOfPosting(
  on: () => boolean,
  answer: (
    network: Fetch,
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>,
) {
  return (network: Fetch): Fetch =>
    (input, init) =>
      `${init?.method ?? "GET"} ${urlOf(input)}` === postStatus && on()
        ? answer(network, input, init)
        : network(input, init);
}

/** A draft: its post, and its parts in order. */
export type Draft = { postId: string; partIds: string[] };

/**
 * Writes a draft with the given parts through `client`, with the mutators
 * that the editor of a draft uses, and applies the patches that confirm
 * them. `_workspaceId` is not used: the client is connected to it.
 */
export async function writeDraft(
  client: SyncClient,
  _workspaceId: string,
  ...texts: [string, ...string[]]
): Promise<Draft> {
  const [first, ...more] = texts;
  const postId = newId();
  const partIds = texts.map(() => newId());
  client.mutate("post.create", {
    id: postId,
    partId: partIds[0] ?? "",
    text: first,
  });
  expect(await client.confirmed()).toEqual([]);
  for (const [index, text] of more.entries()) {
    client.mutate("part.add", {
      id: partIds[index + 1] ?? "",
      postId,
      channelId: null,
      // Each after the one before it.
      afterId: partIds[index] ?? null,
      text,
    });
    expect(await client.confirmed()).toEqual([]);
  }
  return { postId, partIds };
}

/**
 * Chooses channels for a draft and asks for it to be published, as a
 * person does in the composer. Returns the IDs of the targets, in the
 * order of `channelIds`.
 */
export async function publishTo(
  client: SyncClient,
  postId: string,
  ...channelIds: string[]
): Promise<string[]> {
  const targetIds = channelIds.map(() => newId());
  client.send({
    type: "mutate",
    mutations: [
      ...channelIds.map((channelId, index) =>
        client.mutation("target.add", {
          id: targetIds[index] ?? "",
          postId,
          channelId,
        }),
      ),
      client.mutation("post.publish", { id: postId }),
    ],
  });
  // The first patch can be of something else that has changed, such as
  // an image that the server has made ready: the post is not sending
  // before the server has confirmed it.
  expect(await client.confirmed()).toEqual([]);
  return targetIds;
}

/**
 * Applies the patches that `client` receives until `reached` says that its
 * copy is where the test wants it, and returns them. Fails if the server
 * stops sending before that.
 */
export async function follow(
  client: SyncClient,
  reached: () => boolean,
): Promise<ReceivedPatch[]> {
  const patches: ReceivedPatch[] = [];
  while (!reached()) patches.push(await client.patch());
  return patches;
}

/** The post with this ID as `client` has it. */
export function postOf(client: SyncClient, postId: string): Row<"post"> {
  const post = client.table("post").find(({ id }) => id === postId);
  if (!post) throw new Error(`The client has no post ${postId}`);
  return post;
}

/** The target with this ID as `client` has it. */
export function targetOf(
  client: SyncClient,
  targetId: string,
): Row<"post_target"> {
  const target = client.table("post_target").find(({ id }) => id === targetId);
  if (!target) throw new Error(`The client has no target ${targetId}`);
  return target;
}

/**
 * Asks for a delivery that failed to be tried again, as a person does, and
 * applies the patch that confirms it: the post is `sending` again.
 */
export async function retry(client: SyncClient, targetId: string) {
  client.mutate("target.retry", { id: targetId });
  expect(await client.confirmed()).toEqual([]);
}

/**
 * Follows `client` until the post has left `sending`, and returns it: a
 * post that the copy has as a draft has not been confirmed as sent yet,
 * and is waited for as well. Each patch is given `patience`, and not the
 * two seconds of `SyncClient.patch`: a delivery can go for seconds
 * without a word to the client, through tries that send nothing or a
 * smaller image that it makes on its way, on a machine under load.
 */
export async function ended(
  client: SyncClient,
  postId: string,
): Promise<Row<"post">> {
  while (underWay(postOf(client, postId))) {
    await vi.waitFor(() => expect(client.unread).toBeGreaterThan(0), patience);
    await client.patch();
  }
  return postOf(client, postId);
}

/**
 * Whether a post that a test has asked to be published is still on its
 * way, as far as the copy of a client says: a draft until the server has
 * confirmed that, and sending until it has been.
 */
export const underWay = ({ status }: Row<"post">) =>
  status === "draft" || status === "sending";

/**
 * What `client` has of the parts that a target has published: the ID of
 * each on the network, in the order of the parts of `draft`.
 */
export function publishedOf(
  client: SyncClient,
  targetId: string,
  draft: Draft,
): string[] {
  const results = client
    .table("target_part_result")
    .filter((result) => result.targetId === targetId);
  return draft.partIds.flatMap(
    (partId) =>
      results.find((result) => result.partId === partId)?.remoteId ?? [],
  );
}

/**
 * What a workspace keeps of its targets besides their rows: the progress
 * that the next attempt goes on from, as text.
 */
export function storedProgress(
  workspaceId: string,
): Promise<{ id: string; progress: string | null }[]> {
  return runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.sql
      .exec<{ id: string; progress: string | null }>(
        "select id, progress from post_target order by id",
      )
      .toArray(),
  );
}

/**
 * The ID of the run of the publishing workflow that carries the delivery
 * which a target is on, or was on last.
 */
export async function runIdOf(
  workspaceId: string,
  targetId: string,
): Promise<string> {
  const startedAt = await runInDurableObject(
    objectOf(workspaceId),
    (_, state) =>
      state.storage.sql
        .exec<{ started_at: number }>(
          "select started_at from post_target where id = ?",
          targetId,
        )
        .one().started_at,
  );
  return deliveryInstanceId({ workspaceId, targetId, startedAt });
}

/**
 * The run of the publishing workflow that carries the delivery which a
 * target is on, or was on last. Declare it with `using`: the runtime warns
 * about a handle that is left for it to collect.
 */
export async function runOf(workspaceId: string, targetId: string) {
  const run = await env.PUBLISH.get(await runIdOf(workspaceId, targetId));
  // What the handle has for letting go of it, if anything: the types of
  // the platform do not say.
  const dispose = (run as Partial<Disposable>)[Symbol.dispose]?.bind(run);
  return Object.assign(run, { [Symbol.dispose]: () => dispose?.() });
}

/** Says of an event that its run is over with it. */
export const over = ({ type }: WorkflowInstanceEvent) =>
  type === "workflow_completed" ||
  type === "workflow_errored" ||
  type === "workflow_terminated";

/** Says of an event that its run has begun the wait `name` with it. */
export const waiting = (name: string) => (event: WorkflowInstanceEvent) =>
  event.type === "sleep_started" && waitName(event.stepName) === name;

// The platform numbers the steps of one name: "wait-1" is "wait-1-1".
const waitName = (stepName: string) => stepName.replace(/-\d+$/, "");

/**
 * The events of the run of a target, from the first to the one that
 * `last` picks out: by default the one with which the run is over.
 *
 * The platform does not say when it has no more events, so a test names
 * the event that it reads up to, and this fails if that one does not come.
 * What tells a run that has nothing more to say from one that has not got
 * there yet is not a pause between two events.
 */
export async function eventsOf(
  workspaceId: string,
  targetId: string,
  last: (event: WorkflowInstanceEvent) => boolean = over,
): Promise<WorkflowInstanceEvent[]> {
  using run = await runOf(workspaceId, targetId);
  using events = await run.subscribe();
  const seen: WorkflowInstanceEvent[] = [];
  let giveUp: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<undefined>((resolve) => {
    giveUp = setTimeout(resolve, patience.timeout);
  });
  try {
    for (;;) {
      const next = await Promise.race([events.next(), late]);
      if (!next || next.done) {
        throw new Error(
          `A run did not get to the event that the test waits for. It got to: ${seen.map(({ type }) => type).join(", ")}`,
        );
      }
      seen.push(next.value);
      if (last(next.value)) return seen;
    }
  } finally {
    clearTimeout(giveUp);
  }
}

/**
 * How long the run of a target has waited, by the name of each wait, in
 * seconds: what it asked the platform for, up to the event that `last`
 * picks out, which by default is the end of the run. The waits themselves
 * are over at once in a test, see `pipeline`.
 */
export async function waitsOf(
  workspaceId: string,
  targetId: string,
  last: (event: WorkflowInstanceEvent) => boolean = over,
): Promise<Record<string, number>> {
  const waits: Record<string, number> = {};
  for (const event of await eventsOf(workspaceId, targetId, last)) {
    if (event.type === "sleep_started") {
      waits[waitName(event.stepName)] = event.durationMs / 1000;
    }
  }
  return waits;
}
