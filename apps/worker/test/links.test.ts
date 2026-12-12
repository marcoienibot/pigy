import { runDurableObjectAlarm } from "cloudflare:test";
import {
  detectEntities,
  type Fetch,
  linkCardResponseSchema,
  memoryBytes,
  mentionsResponseSchema,
  type Network,
  previewsPerMinute,
  type SandboxFeed,
  sandboxBlueskyHandles,
  sandboxFeedSchema,
  sandboxImagePath,
  sandboxLink,
  scanVideo,
} from "@pigy/core";
import { jpegFile, videoFile } from "@pigy/core/test-images";
import { webImages } from "@pigy/simulators/web";
import { entitiesOf, feed } from "@pigy/simulators/world";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { providerOf } from "../src/network/providers.ts";
import { cardsAtOnce } from "../src/publish/cards.ts";
import { lostTrackMessage } from "../src/publish/delivery.ts";
import {
  connectBlueskyInSandbox,
  connectBlueskyLive,
  connectInSandbox,
  connectLinkedInInSandbox,
  connectLinkedInLive,
  connectLive,
  connectThreadsInSandbox,
  connectThreadsLive,
} from "./channels.ts";
import { deployment } from "./clock.ts";
import {
  type Browser,
  entriesOf,
  expectErrors,
  expectWarnings,
  invite,
  realBlueskyHandle,
  saidBy,
  signedIn,
  type TestSetup,
  urlOf,
} from "./helpers.ts";
import { attach, factsOf, gpsText, holds, photo, upload } from "./media.ts";
import {
  ended,
  follow,
  gate,
  patience,
  publishTo,
  retry,
  runOf,
  started,
  targetOf,
  writeDraft,
} from "./publishing.ts";
import { objectOf, SyncClient, workspaceIds } from "./sync-client.ts";

/**
 * What a post has besides its words, from the editor's question to what a
 * network keeps: links, mentions and hashtags, and the card of a link.
 * PLAN.md section 6, "Links, mentions and hashtags".
 */

type Where = "sandbox" | "live";

/**
 * Each network: how an account of it is connected in a sandbox and for
 * real, and a mention of an account that the network has there, as a
 * person writes one. LinkedIn has none that pigy could write: the "@" is
 * text there.
 */
const networks: Record<
  Network,
  {
    connect: Record<
      Where,
      (
        test: TestSetup,
        browser: Browser,
        workspaceId: string,
      ) => Promise<{ connect: string; channel?: string | undefined }>
    >;
    mention: Record<Where, string>;
  }
> = {
  mastodon: {
    connect: {
      sandbox: (_test, browser, id) => connectInSandbox(browser, id),
      live: connectLive,
    },
    mention: { sandbox: "@grace", live: "@rosalind" },
  },
  bluesky: {
    connect: {
      sandbox: (_test, browser, id) => connectBlueskyInSandbox(browser, id),
      live: connectBlueskyLive,
    },
    mention: {
      sandbox: `@${sandboxBlueskyHandles[1]}`,
      live: `@${realBlueskyHandle}`,
    },
  },
  linkedin: {
    connect: {
      sandbox: (_test, browser, id) => connectLinkedInInSandbox(browser, id),
      live: connectLinkedInLive,
    },
    mention: { sandbox: "@grace", live: "@rosalind" },
  },
  threads: {
    connect: {
      sandbox: (_test, browser, id) => connectThreadsInSandbox(browser, id),
      live: connectThreadsLive,
    },
    mention: { sandbox: "@grace.sandbox", live: "@rosalind" },
  },
};

/** A signed-in admin with an account of `network` connected, `where`. */
async function withChannel(
  network: Network,
  where: Where,
  options: Parameters<typeof started>[0] = {},
) {
  const context = await started(options);
  const { test, browser, workspaces } = context;
  const workspace = workspaces[where];
  const outcome = await networks[network].connect[where](
    test,
    browser,
    workspace,
  );
  expect(outcome.connect).toBe("connected");
  const client = new SyncClient();
  await client.connect(browser, workspace);
  return { ...context, workspace, channel: outcome.channel ?? "", client };
}

/** The feed of the sandbox of whoever `browser` is signed in as. */
async function feedOf(browser: Browser): Promise<SandboxFeed> {
  const response = await browser.fetch("/api/sandbox/feed?marks=1");
  expect(response.status).toBe(200);
  return sandboxFeedSchema.parse(await response.json());
}

/** What a network shows of a post: its marks, and the title of its card. */
type Kept = {
  text: string;
  entities: [kind: string, written: string][];
  card: string | null;
};

/** The posts of `network`, as its world has them `where`. */
async function keptOn(
  network: Network,
  where: Where,
  { test, browser }: { test: TestSetup; browser: Browser },
): Promise<Kept[]> {
  if (where === "live") {
    return feed(test.network.world, [network]).map(({ post }) => ({
      text: post.text,
      entities: entitiesOf(post).map(([kind, written]) => [kind, written]),
      card: post.card?.title ?? null,
    }));
  }
  // As a person sees it: what the feed of the sandbox answers with.
  const { accounts } = await feedOf(browser);
  return accounts
    .filter((account) => account.network === network)
    .flatMap(({ posts }) => posts)
    .map(({ text, entities, card }) => ({
      text,
      entities: entities.map(({ kind, start, end }) => [
        kind,
        text.slice(start, end),
      ]),
      card: card?.title ?? null,
    }));
}

const cases = (Object.keys(networks) as Network[]).flatMap((network) =>
  (["sandbox", "live"] as const).map((where) => [network, where] as const),
);

describe("a post with a link, a mention and a hashtag", () => {
  it.each(cases)(
    "goes to %s, %s, with each of them as that network has it, and with the card of the link",
    async (network, where) => {
      const context = await withChannel(network, where);
      const { test, workspace, channel, client } = context;
      const text = `Thanks ${networks[network].mention[where]}: ${sandboxLink} #pigyLinks`;
      const draft = await writeDraft(client, workspace, text);
      await publishTo(client, draft.postId, channel);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });

      const [kept] = await keptOn(network, where, context);
      // The post reads as it was written: no markup of pigy's is in it.
      expect(kept?.text).toBe(text);
      // What the network shows as more than text is what pigy takes for a
      // link, a mention and a tag there. The account that is mentioned is
      // one that the network has, so every network that has mentions
      // shows it.
      const expected = detectEntities(network, text).map(
        ({ kind, start, end }) => [kind, text.slice(start, end)],
      );
      expect(kept?.entities).toEqual(expected);
      expect(expected.map(([kind]) => kind)).toEqual(
        network === "linkedin"
          ? ["link", "hashtag"]
          : ["mention", "link", "hashtag"],
      );
      // The card says what the page says of itself, whoever read the page:
      // pigy, for Bluesky and LinkedIn, or the network.
      expect(kept?.card).toBe("The example page");

      const pageRequests = test.network.requests.filter((request) =>
        request.startsWith(`GET ${sandboxLink}`),
      );
      if (where === "sandbox") {
        // Nothing of a sandbox leaves the Worker, the reading of a page
        // included: it is a page of the simulated web of its world.
        expect(test.network.requests).toEqual([]);
      } else {
        // pigy reads the page where it makes the card, once, and leaves it
        // to the network elsewhere.
        expect(pageRequests).toHaveLength(
          network === "bluesky" || network === "linkedin" ? 1 : 0,
        );
      }
    },
  );

  it("gives each part of a thread the card of its own first link", async () => {
    const context = await withChannel("bluesky", "sandbox");
    const { workspace, channel, client } = context;
    const draft = await writeDraft(
      client,
      workspace,
      `First ${sandboxLink}`,
      "Second, without a link",
      "Third https://news.example.test/story and https://blog.example.test/first-post",
    );
    await publishTo(client, draft.postId, channel);
    expect(await ended(client, draft.postId)).toMatchObject({
      status: "sent",
    });
    const [first] = await keptOn("bluesky", "sandbox", context);
    // The feed lists a thread as a chain of replies.
    const { accounts } = await feedOf(context.browser);
    const [thread] = accounts.flatMap(({ posts }) => posts);
    const [second] = thread?.replies ?? [];
    const [third] = second?.replies ?? [];
    expect(first?.card).toBe("The example page");
    expect(second?.card).toBeNull();
    expect(third?.card?.title).toBe("A story from the simulated news");
  });
});

/** Answers in place of the web at `host`, and passes everything else on. */
const pageAt =
  (host: string, answer: (url: string) => Response | Promise<Response>) =>
  (network: Fetch): Fetch =>
  async (input, init) => {
    const url = urlOf(input);
    return new URL(url).host === host ? answer(url) : network(input, init);
  };

describe("a page that cannot be read for its card", () => {
  it.each([
    [
      "sends pigy on to a private address",
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://127.0.0.1/admin" },
        }),
    ],
    [
      "does not answer",
      () => {
        throw new TypeError("No answer");
      },
    ],
    [
      "is no page",
      () =>
        new Response('{"title":"JSON"}', {
          headers: { "Content-Type": "application/json" },
        }),
    ],
    ["fails", () => new Response("Broken", { status: 500 })],
  ])("does not keep the post back when it %s", async (_name, answer) => {
    const context = await withChannel("bluesky", "live", {
      interceptNetwork: pageAt("example.test", answer),
    });
    const { test, workspace, channel, client } = context;
    const text = `Read ${sandboxLink}`;
    const draft = await writeDraft(client, workspace, text);
    await publishTo(client, draft.postId, channel);
    // The delivery is sent, and the post is there with its link marked,
    // and without a card.
    expect(await ended(client, draft.postId)).toMatchObject({
      status: "sent",
    });
    expect(await keptOn("bluesky", "live", context)).toEqual([
      { text, entities: [["link", sandboxLink]], card: null },
    ]);
    // Where a page sent pigy on, pigy did not go.
    expect(
      test.network.requests.filter((request) => request.includes("127.0.0.1")),
    ).toEqual([]);
  });

  it("goes on without the card when what reads the page fails in a way that is pigy's own", async () => {
    // Not what a network fails with: a bug behind `fetch`. It is logged,
    // and the post goes out all the same.
    const errors = expectErrors();
    const context = await withChannel("bluesky", "live", {
      interceptNetwork: pageAt("example.test", () => {
        throw new Error("A bug behind fetch");
      }),
    });
    const { workspace, channel, client } = context;
    const draft = await writeDraft(client, workspace, `Read ${sandboxLink}`);
    await publishTo(client, draft.postId, channel);
    expect(await ended(client, draft.postId)).toMatchObject({
      status: "sent",
    });
    expect((await keptOn("bluesky", "live", context))[0]?.card).toBeNull();
    expect(entriesOf(errors)).toContainEqual(
      expect.objectContaining({
        message: "The card of a link was not read",
        workspaceId: workspace,
        step: "cards",
      }),
    );
  });
});

describe("the pages of a thread", () => {
  /** The requests for a page of the simulated web, of those that left. */
  const pagesAsked = (test: TestSetup) =>
    test.network.requests.filter((request) =>
      /^GET https:\/\/([a-z]+\.)?example\.test\//.test(request),
    );

  it("are read several at once, and no more than so many", async () => {
    let open = 0;
    let most = 0;
    const context = await withChannel("bluesky", "live", {
      interceptNetwork: (network) => async (input, init) => {
        if (new URL(urlOf(input)).host !== "example.test") {
          return network(input, init);
        }
        // A page that takes a moment, in which the others are asked for
        // if they are not read one after the other.
        open++;
        most = Math.max(most, open);
        await new Promise((resolve) => setTimeout(resolve, 100));
        open--;
        return network(input, init);
      },
    });
    const { test, workspace, channel, client } = context;
    const texts = Array.from(
      { length: cardsAtOnce + 2 },
      (_, index) => `Part ${index + 1} ${sandboxLink}?page=${index + 1}`,
    );
    const [first = "", ...rest] = texts;
    const draft = await writeDraft(client, workspace, first, ...rest);
    await publishTo(client, draft.postId, channel);
    expect(await ended(client, draft.postId)).toMatchObject({
      status: "sent",
    });
    // Every part has its card, in its place.
    expect(pagesAsked(test)).toHaveLength(texts.length);
    expect(
      (await keptOn("bluesky", "live", context)).map(({ card }) => card),
    ).toEqual(texts.map(() => "The example page"));
    expect(most).toBe(cardsAtOnce);
  });

  it("are not read again for the parts that an attempt before has published", async () => {
    // The network refuses the second part of the thread once, for good.
    let refuse = true;
    const context = await withChannel("bluesky", "live", {
      interceptNetwork: (network) => async (input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (
          refuse &&
          urlOf(input).endsWith("com.atproto.repo.createRecord") &&
          body.includes("Second")
        ) {
          refuse = false;
          return Response.json(
            { error: "InvalidRequest", message: "Not this one" },
            { status: 400 },
          );
        }
        return network(input, init);
      },
    });
    const { test, workspace, channel, client } = context;
    const draft = await writeDraft(
      client,
      workspace,
      `First ${sandboxLink}`,
      "Second https://news.example.test/story",
    );
    const [targetId = ""] = await publishTo(client, draft.postId, channel);
    await ended(client, draft.postId);
    expect(targetOf(client, targetId)).toMatchObject({ status: "error" });
    // The first attempt read both pages.
    expect(pagesAsked(test)).toEqual([
      `GET ${sandboxLink}`,
      "GET https://news.example.test/story",
    ]);

    await retry(client, targetId);
    expect(await ended(client, draft.postId)).toMatchObject({
      status: "sent",
    });
    // The second read the page of the part that was left, and not the
    // page of the part that is published.
    expect(pagesAsked(test)).toEqual([
      `GET ${sandboxLink}`,
      "GET https://news.example.test/story",
      "GET https://news.example.test/story",
    ]);
    expect(
      (await keptOn("bluesky", "live", context)).map(({ card }) => card),
    ).toEqual(["The example page", "A story from the simulated news"]);
  });

  it("ends a delivery as one that nobody knows the outcome of when the platform gives up on the step that reads them, and posts nothing", async () => {
    const errors = expectErrors();
    const context = await withChannel("linkedin", "live");
    const { test, workflows, workspace, channel, client } = context;
    // The step is cut off, every time that the platform runs it: what a
    // step looks like to the run whose Worker went away under it. The
    // step itself does not fail, so this is all that can come out of it.
    await workflows.modifyAll(async (modifier) => {
      await modifier.mockStepError({ name: "cards" }, new Error("Cut off"));
      await modifier.disableRetryDelays();
    });
    const draft = await writeDraft(client, workspace, `Read ${sandboxLink}`);
    const [targetId = ""] = await publishTo(client, draft.postId, channel);
    const [run] = await workflows.get();
    await run?.waitForStatus("errored");
    // The workflow has not taken that for a card that was not read and
    // gone on to post: on LinkedIn the step after `cards` is the one
    // that posts.
    expect(feed(test.network.world, ["linkedin"])).toEqual([]);
    // The delivery is still under way, as far as the workspace knows,
    // and the client has read everything that says so: what it hears
    // next is the end.
    await follow(client, () => targetOf(client, targetId).status === "sending");
    expect(client.unread).toBe(0);
    // The object of the workspace ends the delivery, as it ends every
    // one whose run stopped without a word: asked until it has, because
    // the platform can take a moment to say of a run that it is over.
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(objectOf(workspace));
      expect(client.unread).toBeGreaterThan(0);
    }, patience);
    await ended(client, draft.postId);
    expect(targetOf(client, targetId)).toMatchObject({
      status: "uncertain",
      error: lostTrackMessage,
    });
    expect(feed(test.network.world, ["linkedin"])).toEqual([]);
    expect(pagesAsked(test)).toEqual([]);
    expect(errors).toHaveBeenCalled();
  });
});

describe("a run that is paused while the pages are read", () => {
  // On Bluesky the step after `cards` only chooses the key of a record,
  // so a run that went on for one step would still have posted nothing.
  // On LinkedIn the step after `cards` posts: that is where a workflow
  // which took the pause for cards that were not read, and went on,
  // would show.
  it.each(["bluesky", "linkedin"] as const)(
    "publishes nothing to %s until it is resumed",
    async (network) => {
      // What the platform throws out of the step `cards` to stop the run
      // is caught nowhere, and a pause is not a card that was not read:
      // nothing is logged as one.
      const errors = vi.spyOn(console, "error");
      onTestFinished(() => errors.mockRestore());
      const held = gate((request) => request === `GET ${sandboxLink}`);
      const context = await withChannel(network, "live", {
        interceptNetwork: held.intercept,
      });
      const { test, workspace, channel, client } = context;
      const draft = await writeDraft(client, workspace, `Read ${sandboxLink}`);
      held.close();
      const [targetId = ""] = await publishTo(client, draft.postId, channel);
      // The page is being read, and the run is paused in that moment.
      await held.reached();
      using run = await runOf(workspace, targetId);
      await run.pause();
      held.open();
      await vi.waitFor(
        async () => expect((await run.status()).status).toBe("paused"),
        patience,
      );
      expect(feed(test.network.world, [network])).toEqual([]);
      // Nor has the delivery ended in any way.
      expect(["sent", "error", "uncertain"]).not.toContain(
        targetOf(client, targetId).status,
      );

      await run.resume();
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      expect(saidBy(errors)).not.toContain("The card of a link was not read");
      // Once, and with the card that the step had read.
      expect(await keptOn(network, "live", context)).toMatchObject([
        { card: "The example page" },
      ]);
      expect(await keptOn(network, "live", context)).toHaveLength(1);
    },
  );
});

describe("pigy's own host", () => {
  it("is not asked for the card of a link", async () => {
    const { test, browser, workspaces } = await started();
    // The address that the app of the test is reached at, which is a
    // public one by its name.
    const response = await askCard(
      browser,
      workspaces.live,
      "https://pigy.test/",
    );
    expect(await cardOf(response)).toBeNull();
    expect(test.network.requests).toEqual([]);
  });
});

/** Asks for the card of `url` as the editor does. */
const askCard = (browser: Browser, workspaceId: string, url: unknown) =>
  browser.fetch(`/api/workspaces/${workspaceId}/link-card`, {
    method: "POST",
    json: { url },
  });

const cardOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return linkCardResponseSchema.parse(await response.json()).card;
};

describe("the card of a link, for the editor", () => {
  it("is read from the simulated web in a sandbox, and nothing leaves the Worker", async () => {
    const { test, browser, workspaces } = await started();
    expect(
      await cardOf(await askCard(browser, workspaces.sandbox, sandboxLink)),
    ).toEqual({
      url: sandboxLink,
      title: "The example page",
      description:
        "A page of the simulated web of a sandbox, for the links of a post to lead to.",
    });
    // A page of the internet is none of a sandbox, whatever it is.
    expect(
      await cardOf(
        await askCard(browser, workspaces.sandbox, "https://example.com/"),
      ),
    ).toBeNull();
    expect(test.network.requests).toEqual([]);
  });

  it("is read through the fetch of the app for a live workspace", async () => {
    const { test, browser, workspaces } = await started();
    const card = await cardOf(
      await askCard(browser, workspaces.live, "https://example.test/moved"),
    );
    expect(card?.title).toBe("The first post");
    // The page had moved, and pigy went after it.
    expect(test.network.requests).toEqual([
      "GET https://example.test/moved",
      "GET https://blog.example.test/first-post",
    ]);
  });

  it("hands out what a page writes as markup as the text that it is", async () => {
    const { browser, workspaces } = await started();
    const card = await cardOf(
      await askCard(browser, workspaces.sandbox, "https://example.test/markup"),
    );
    // A string of JSON, which the app shows as text.
    expect(card?.title).toBe(
      '<b>Bold</b> claims & <script>alert("card")</script>',
    );
  });

  it.each([
    "http://example.test/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://intranet.internal/",
    "https://example.test:8443/",
    "file:///etc/passwd",
  ])("asks nobody for %s, and says that it has no card", async (url) => {
    const { test, browser, workspaces } = await started();
    expect(
      await cardOf(await askCard(browser, workspaces.live, url)),
    ).toBeNull();
    expect(test.network.requests).toEqual([]);
  });

  it("does not follow a page that sends it on to a private address", async () => {
    const { test, browser, workspaces } = await started({
      interceptNetwork: pageAt(
        "example.test",
        () =>
          new Response(null, {
            status: 301,
            headers: { Location: "https://10.0.0.1/" },
          }),
      ),
    });
    expect(
      await cardOf(await askCard(browser, workspaces.live, sandboxLink)),
    ).toBeNull();
    expect(test.network.requests).toEqual([`GET ${sandboxLink}`]);
  });

  it("carries nothing of the person to the page", async () => {
    const seen: Headers[] = [];
    const { browser, workspaces } = await started({
      interceptNetwork: (network) => async (input, init) => {
        seen.push(new Request(input, init).headers);
        return network(input, init);
      },
    });
    await cardOf(await askCard(browser, workspaces.live, sandboxLink));
    expect(seen).toHaveLength(1);
    // The request of the browser came with the cookie of its session.
    expect(seen[0]?.get("Cookie")).toBeNull();
    expect(seen[0]?.get("Authorization")).toBeNull();
  });

  it("is for whoever is signed in, about a workspace of their own, from pigy's own pages", async () => {
    const { test, browser, workspaces } = await started();
    expect(
      (await askCard(test.browser(), workspaces.live, sandboxLink)).status,
    ).toBe(401);
    // Somebody else, who is invited, asks about the workspace of the
    // admin.
    await invite(test, "other@example.com");
    const other = await signedIn(test, { email: "other@example.com" });
    expect((await askCard(other, workspaces.live, sandboxLink)).status).toBe(
      404,
    );
    expect((await askCard(other, workspaces.sandbox, sandboxLink)).status).toBe(
      404,
    );
    // A page of another site can make the browser of somebody who is
    // signed in send this, to have pigy ask a host of its choosing.
    const forged = await browser.fetch(
      `/api/workspaces/${workspaces.live}/link-card`,
      {
        method: "POST",
        json: { url: sandboxLink },
        headers: { Origin: "https://elsewhere.example" },
      },
    );
    expect(forged.status).toBe(403);
    expect(test.network.requests).toEqual([]);
  });

  it("refuses a request that names no address", async () => {
    const { browser, workspaces } = await started();
    expect((await askCard(browser, workspaces.live, "")).status).toBe(400);
    expect((await askCard(browser, workspaces.live, 5)).status).toBe(400);
  });

  it("makes so many previews for a person in a minute and no more, and counts each person alone", async () => {
    const { test, browser, workspaces } = await started();
    await invite(test, "other@example.com");
    const other = await signedIn(test, { email: "other@example.com" });
    const { sandbox } = await workspaceIds(other);
    for (let asked = 0; asked < previewsPerMinute; asked++) {
      // In either workspace: the count is the person's.
      const workspace = asked % 2 ? workspaces.sandbox : workspaces.live;
      expect((await askCard(browser, workspace, sandboxLink)).status).toBe(200);
    }
    const refused = await askCard(browser, workspaces.sandbox, sandboxLink);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "LimitReachedError" });
    // Nothing was asked of a page for the request that was refused.
    expect(
      test.network.requests.filter((request) => request.includes("example")),
    ).toHaveLength(previewsPerMinute / 2);
    // Somebody else is not held back by it.
    expect((await askCard(other, sandbox, sandboxLink)).status).toBe(200);
    // And a minute later the count begins anew.
    test.advance(60_000);
    expect(
      (await askCard(browser, workspaces.sandbox, sandboxLink)).status,
    ).toBe(200);
  });
});

/** Asks which of `names` are accounts of `network`, as the editor does. */
const askMentions = (
  browser: Browser,
  workspaceId: string,
  network: Network,
  names: string[],
) =>
  browser.fetch(`/api/workspaces/${workspaceId}/mentions`, {
    method: "POST",
    json: { network, names },
  });

const knownOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return mentionsResponseSchema.parse(await response.json()).known;
};

describe("the accounts that a text mentions, for the editor", () => {
  it("says which handles are accounts of Bluesky, in the world of a sandbox and for real", async () => {
    const { test, browser, workspaces } = await started();
    const names = [
      sandboxBlueskyHandles[1],
      realBlueskyHandle,
      "nobody.bsky.test",
    ];
    // Each workspace has the accounts of its own networks.
    expect(
      await knownOf(
        await askMentions(browser, workspaces.sandbox, "bluesky", names),
      ),
    ).toEqual([sandboxBlueskyHandles[1]]);
    expect(test.network.requests).toEqual([]);
    expect(
      await knownOf(
        await askMentions(browser, workspaces.live, "bluesky", names),
      ),
    ).toEqual([realBlueskyHandle]);
  });

  it.each(["mastodon", "linkedin", "threads"] as const)(
    "looks nobody up on %s, which finds its accounts itself or has no mentions of pigy's",
    async (network) => {
      const { test, browser, workspaces } = await started();
      expect(
        await knownOf(
          await askMentions(browser, workspaces.live, network, ["rosalind"]),
        ),
      ).toBeNull();
      expect(test.network.requests).toEqual([]);
    },
  );

  it("is for whoever is signed in, about a workspace of their own, and is counted with the cards", async () => {
    const { test, browser, workspaces } = await started();
    const names = [realBlueskyHandle];
    expect(
      (await askMentions(test.browser(), workspaces.live, "bluesky", names))
        .status,
    ).toBe(401);
    await invite(test, "other@example.com");
    const other = await signedIn(test, { email: "other@example.com" });
    expect(
      (await askMentions(other, workspaces.live, "bluesky", names)).status,
    ).toBe(404);
    for (let asked = 0; asked < previewsPerMinute; asked++) {
      await askCard(browser, workspaces.sandbox, sandboxLink);
    }
    expect(
      (await askMentions(browser, workspaces.live, "bluesky", names)).status,
    ).toBe(429);
  });

  it("takes ten names at most", async () => {
    const { browser, workspaces } = await started();
    const names = Array.from({ length: 11 }, (_, n) => `user${n}.bsky.test`);
    expect(
      (await askMentions(browser, workspaces.live, "bluesky", names)).status,
    ).toBe(400);
  });
});

describe("the picture of a link card", () => {
  const link = "https://blog.example.test/first-post";
  const picture = "https://pictures.example/file?temporary=private-picture";
  const page = () =>
    new Response(
      `<title>Article</title><meta property="og:image" content="${picture}">`,
      {
        headers: { "Content-Type": "text/html" },
      },
    );

  it.each(["bluesky", "linkedin"] as const)(
    "shows the uploaded picture of a later part on %s in the sandbox",
    async (network) => {
      const { test, browser, client, workspace, channel } = await withChannel(
        network,
        "sandbox",
      );
      const draft = await writeDraft(
        client,
        workspace,
        "Intro",
        `Read ${link}`,
      );
      await publishTo(client, draft.postId, channel);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      const [post] = (await feedOf(browser)).accounts.flatMap(
        ({ posts }) => posts,
      );
      const shown = network === "linkedin" ? post : post?.replies[0];
      expect(shown?.images).toEqual([]);
      expect(shown?.card).toMatchObject({
        url: link,
        title: "The first post",
        picture: expect.stringMatching(/^blob[0-9]+$/),
      });
      const response = await browser.fetch(
        sandboxImagePath(shown?.card?.picture ?? ""),
      );
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(
        await factsOf(new Uint8Array(await response.arrayBuffer())),
      ).toMatchObject({
        type: "image/jpeg",
        width: 120,
        height: 80,
      });
      expect(test.network.requests).toEqual([]);
    },
  );

  it.each(["bluesky", "linkedin"] as const)(
    "sends %s only a resized, clean JPEG and keeps no source in the preview or workflow",
    async (network) => {
      const file = await photo(1600, 1200);
      const asked: string[] = [];
      const { test, browser, client, workspace, channel, workflows } =
        await withChannel(network, "live", {
          interceptNetwork: (next) => async (input, init) => {
            const url = urlOf(input);
            if (url === link) return page();
            if (url === picture) {
              asked.push(url);
              return new Response(file as Uint8Array<ArrayBuffer>);
            }
            return next(input, init);
          },
        });
      const preview = {
        url: link,
        title: "Article",
        description: "",
        hasPicture: true,
      };
      // Inspect the wire, before the schema could drop a field.
      expect(await (await askCard(browser, workspace, link)).json()).toEqual({
        card: preview,
      });
      expect(asked).toEqual([]);
      const draft = await writeDraft(client, workspace, link);
      await publishTo(client, draft.postId, channel);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      expect(asked).toEqual([picture]);
      const [run] = await workflows.get();
      expect(await run?.waitForStepResult({ name: "cards" })).toEqual({
        cards: [preview],
      });
      const result = await run?.waitForStepResult({ name: "card-picture-1" });
      const { world } = test.network;
      const post = feed(world, [network])[0]?.post;
      const bytes = world.blobs.get(post?.card?.picture ?? "");
      if (!bytes) throw new Error("The card has no picture");
      expect(bytes.length).toBeLessThanOrEqual(1_000_000);
      const facts = await factsOf(bytes);
      expect(facts.type).toBe("image/jpeg");
      expect(facts.width).toBeLessThanOrEqual(1200);
      expect(facts.width / facts.height).toBeCloseTo(4 / 3, 1);
      expect(holds(file, gpsText)).toBe(true);
      expect(holds(bytes, gpsText)).toBe(false);
      expect(result).toEqual({
        value:
          network === "linkedin"
            ? expect.stringMatching(/^urn:li:image:[a-zA-Z0-9_-]+$/)
            : {
                $type: "blob",
                ref: { $link: expect.stringMatching(/^bafkrei[a-z2-7]+$/) },
                mimeType: "image/jpeg",
                size: bytes.length,
              },
      });
      expect(client.table("media")).toEqual([]);
      expect(JSON.stringify(client.table("post_target"))).not.toContain(
        "private-picture",
      );
    },
  );

  it.each(["bluesky", "linkedin"] as const)(
    "keeps the text card on %s when an upload loses its answer",
    async (network) => {
      const warnings = expectWarnings();
      const { test, client, workspace, channel } = await withChannel(
        network,
        "live",
      );
      if (network === "linkedin")
        test.network.linkedin.arm({
          kind: "lost-response",
          operation: "upload",
        });
      else
        test.network.bluesky.arm({
          kind: "lost-response",
          operation: "publish",
        });
      const draft = await writeDraft(client, workspace, link);
      await publishTo(client, draft.postId, channel);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      expect(entriesOf(warnings)).toEqual([
        expect.objectContaining({ kind: "delivery", step: "card-picture-1" }),
      ]);
      // LinkedIn lost the answer to initializeUpload, Bluesky to uploadBlob.
      // A failure before either would leave the same text card.
      const { world } = test.network;
      expect(
        world.table(network, network === "linkedin" ? "image" : "blob").all(),
      ).toHaveLength(1);
      expect(
        feed(test.network.world, [network]).map(({ post }) => post.card),
      ).toEqual([
        {
          url: link,
          title: "The first post",
          description:
            "What a blog of the simulated web has to say for itself.",
        },
      ]);
    },
  );

  it.each([true, false])(
    "does not fetch or upload a picture on retry for a saved Bluesky embed (picture: %s)",
    async (withPicture) => {
      let refuse = true;
      const { test, client, workspace, channel } = await withChannel(
        "bluesky",
        "live",
        {
          interceptNetwork: (next) => async (input, init) => {
            const url = urlOf(input);
            if (
              refuse &&
              !withPicture &&
              url.endsWith("com.atproto.repo.uploadBlob")
            )
              return new Response(null, { status: 400 });
            if (refuse && url.endsWith("com.atproto.repo.createRecord")) {
              refuse = false;
              return Response.json(
                { error: "InvalidRequest", message: "Not now" },
                { status: 400 },
              );
            }
            return next(input, init);
          },
        },
      );
      const draft = await writeDraft(client, workspace, link);
      const [targetId = ""] = await publishTo(client, draft.postId, channel);
      await ended(client, draft.postId);
      expect(targetOf(client, targetId).status).toBe("error");
      const pictures = () =>
        test.network.requests.filter(
          (request) =>
            request === `GET ${webImages.image}` ||
            request.endsWith("com.atproto.repo.uploadBlob"),
        );
      const before = pictures();
      expect(before).toContain(`GET ${webImages.image}`);
      expect(before.some((request) => request.endsWith("uploadBlob"))).toBe(
        true,
      );
      await retry(client, targetId);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      expect(pictures()).toEqual(before);
      const card = feed(test.network.world, ["bluesky"])[0]?.post.card;
      expect(card?.url).toBe(link);
      expect(Boolean(card?.picture)).toBe(withPicture);
    },
  );

  it("does not fetch or upload another picture after LinkedIn's fallback to a text card", async () => {
    let refuse = true;
    const { test, client, workspace, channel } = await withChannel(
      "linkedin",
      "live",
      {
        interceptNetwork: (next) => async (input, init) => {
          if (urlOf(input).endsWith("/rest/posts")) {
            if (String(init?.body).includes('"thumbnail"'))
              return Response.json(
                { message: "Invalid thumbnail" },
                { status: 422 },
              );
            // Fail the post after the adapter has recorded the fallback.
            if (refuse) {
              refuse = false;
              return Response.json({ message: "Not now" }, { status: 400 });
            }
          }
          return next(input, init);
        },
      },
    );
    const draft = await writeDraft(client, workspace, link);
    const [targetId = ""] = await publishTo(client, draft.postId, channel);
    await ended(client, draft.postId);
    expect(targetOf(client, targetId).status).toBe("error");
    expect(refuse).toBe(false);
    await retry(client, targetId);
    expect(await ended(client, draft.postId)).toMatchObject({ status: "sent" });
    const { requests, world } = test.network;
    expect(
      requests.filter((request) => request === `GET ${webImages.image}`),
    ).toHaveLength(1);
    expect(
      requests.filter((request) => request.includes("initializeUpload")),
    ).toHaveLength(1);
    const card = feed(world, ["linkedin"])[0]?.post.card;
    expect(card?.url).toBe(link);
    expect(card?.picture).toBeUndefined();
  });

  it.each(["empty", "broken"])(
    "stops uploading after a 429 whose body is %s and sends the remaining cards without pictures",
    async (body) => {
      const warnings = expectWarnings();
      let uploads = 0;
      const { test, client, workspace, channel, workflows } = await withChannel(
        "bluesky",
        "live",
        {
          interceptNetwork: (next) => async (input, init) => {
            if (
              urlOf(input).endsWith("com.atproto.repo.uploadBlob") &&
              ++uploads === 1
            )
              return new Response(
                body === "broken"
                  ? new ReadableStream({
                      start(controller) {
                        controller.error(
                          new Error("Response error with private details"),
                        );
                      },
                    })
                  : null,
                { status: 429 },
              );
            return next(input, init);
          },
        },
      );
      // See the part slots as publishStep receives them. A sparse array
      // would look the same as explicit nulls after JSON serialization.
      let pictures: unknown;
      deployment.providerOf = (...args) => {
        const connection = providerOf(...args);
        const { publishStep } = connection.provider;
        connection.provider.publishStep = (request) => {
          pictures = request.cardPictures;
          return publishStep(request);
        };
        return connection;
      };
      const draft = await writeDraft(
        client,
        workspace,
        "Intro",
        link,
        `Also ${link}`,
      );
      await publishTo(client, draft.postId, channel);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      expect(uploads).toBe(1);
      expect(pictures).toStrictEqual([null, null, null]);
      const entries = entriesOf(warnings);
      expect(entries).toEqual([
        expect.objectContaining({
          kind: "delivery",
          step: "card-picture-2",
          status: 429,
        }),
      ]);
      expect(entries[0]).not.toHaveProperty("error");
      expect(JSON.stringify(entries)).not.toContain("private details");
      // A replay must see the rate limit even when it runs no upload.
      const [run] = await workflows.get();
      expect(await run?.waitForStepResult({ name: "card-picture-2" })).toEqual({
        value: false,
      });
      expect(
        test.network.requests.filter(
          (request) => request === `GET ${webImages.image}`,
        ),
      ).toHaveLength(1);
      const cards = feed(test.network.world, ["bluesky"]).flatMap(({ post }) =>
        post.card ? [post.card] : [],
      );
      expect(cards.map((card) => card.url)).toEqual([link, link]);
      expect(cards.some((card) => card.picture)).toBe(false);
    },
  );

  it.each(["bluesky", "linkedin"] as const)(
    "skips even the page for a card that an attachment replaces on %s",
    async (network) => {
      const { test, browser, client, workspace, channel } = await withChannel(
        network,
        "live",
      );
      const draft = await writeDraft(client, workspace, link, "Second");
      const image = await upload(browser, client, workspace, await photo());
      // On LinkedIn even an image of another part wins.
      await attach(
        client,
        draft.partIds[network === "linkedin" ? 1 : 0] ?? "",
        image.id,
        "Landscape",
      );
      await publishTo(client, draft.postId, channel);
      expect(await ended(client, draft.postId)).toMatchObject({
        status: "sent",
      });
      expect(test.network.requests).not.toContain(`GET ${link}`);
      expect(feed(test.network.world, [network])[0]?.post).toMatchObject({
        card: null,
        images: [{ alt: "Landscape" }],
      });
    },
  );

  it("keeps a Bluesky video and the next part’s card picture separate", async () => {
    let uploads = 0;
    const { test, browser, client, workspace, channel } = await withChannel(
      "bluesky",
      "live",
      {
        interceptNetwork: (next) => async (input, init) => {
          const response = await next(input, init);
          // Count accepted uploads only. The PDS asks for a nonce first.
          if (
            response.ok &&
            urlOf(input).endsWith("com.atproto.repo.uploadBlob")
          )
            uploads++;
          return response;
        },
      },
    );
    // Both links lead to the same page with a picture. Only the second
    // part has room for a card, so even the redirect should go unread.
    const redirect = "https://example.test/moved";
    const draft = await writeDraft(client, workspace, redirect, link);
    const video = await upload(browser, client, workspace, videoFile());
    await attach(client, draft.partIds[0] ?? "", video.id, "Waves");
    await publishTo(client, draft.postId, channel);
    expect(await ended(client, draft.postId)).toMatchObject({ status: "sent" });

    const { requests, world } = test.network;
    expect(requests).not.toContain(`GET ${redirect}`);
    expect(
      requests.filter((request) => request === `GET ${webImages.image}`),
    ).toHaveLength(1);
    expect(uploads).toBe(1);
    const [first, second] = feed(world, ["bluesky"]).map(({ post }) => post);
    expect(first).toMatchObject({
      text: redirect,
      card: null,
      video: { alt: "Waves", type: "video/mp4" },
    });
    expect(first?.images).toBeUndefined();
    expect(second).toMatchObject({
      text: link,
      card: { url: link, title: "The first post" },
    });
    expect(second?.images).toBeUndefined();
    expect(second?.video).toBeUndefined();
    // Read both blobs to catch a reference to the wrong file.
    const clip = world.blobs.get(first?.video?.blob ?? "");
    const thumbnail = world.blobs.get(second?.card?.picture ?? "");
    if (!clip || !thumbnail) throw new Error("Missing video or card picture");
    expect((await scanVideo(memoryBytes(clip))).facts.duration).toBe(1000);
    expect((await factsOf(thumbnail)).type).toBe("image/jpeg");
  });

  it.each([
    [
      "not a picture",
      () =>
        new Response("<svg/>", { headers: { "Content-Type": "image/png" } }),
    ],
    [
      "too many pixels",
      () => new Response(new Uint8Array(jpegFile(8192, 8192))),
    ],
    [
      "a broken connection",
      () => {
        throw new TypeError(picture);
      },
    ],
    [
      "an internal failure",
      () => {
        throw new Error(`The file at ${picture} contains private bytes`);
      },
    ],
  ] as const)("leaves the text card alone for %s", async (why, answer) => {
    const errors = expectErrors();
    const { test, client, workspace, channel } = await withChannel(
      "bluesky",
      "live",
      {
        interceptNetwork: (next) => async (input, init) => {
          const url = urlOf(input);
          return url === link
            ? page()
            : url === picture
              ? answer()
              : next(input, init);
        },
      },
    );
    const draft = await writeDraft(client, workspace, link);
    await publishTo(client, draft.postId, channel);
    expect(await ended(client, draft.postId)).toMatchObject({ status: "sent" });
    expect(test.network.requests.join(" ")).not.toContain("uploadBlob");
    expect(test.network.requests).toContain(`GET ${picture}`);
    const entries = entriesOf(errors);
    if (why === "an internal failure") {
      expect(entries).toEqual([
        expect.objectContaining({ kind: "delivery", step: "card-picture-1" }),
      ]);
      expect(entries[0]).not.toHaveProperty("error");
      expect(JSON.stringify(entries)).not.toMatch(/pictures\.example|private/);
    } else {
      expect(entries).toEqual([]);
    }
    expect(feed(test.network.world, ["bluesky"])[0]?.post.card).toEqual({
      url: link,
      title: "Article",
      description: "",
    });
  });
});
