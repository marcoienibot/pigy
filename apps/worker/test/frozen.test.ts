import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import {
  haltedMessage,
  sandboxImage,
  sandboxVideo,
  syncCloseCodes,
  uploadChunks,
} from "@pigy/core";
import { feed } from "@pigy/simulators/world";
import { eq } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  allowedEmails,
  workspaces as workspaceTable,
} from "../src/db/schema.ts";
import { apiClient, makeKey } from "./api.ts";
import { connectBlueskyLive, connectThreadsLive } from "./channels.ts";
import {
  adminEmail,
  type Browser,
  breakDatabase,
  entriesOf,
  expectWarnings,
  invite,
  locationOf,
  me,
  overtake,
  realMastodonDomain,
  signedIn,
  signIn,
  type TestSetup,
} from "./helpers.ts";
import {
  attach,
  beginUpload,
  completeUpload,
  createMedia,
  kept,
  photo,
  sendChunk,
  upload,
} from "./media.ts";
import {
  connectAccount,
  ended,
  follow,
  gate,
  patience,
  postStatus,
  publishTo,
  retry,
  started,
  writeDraft,
} from "./publishing.ts";
import {
  identityOf,
  newId,
  objectOf,
  SyncClient,
  workspaceIds,
} from "./sync-client.ts";

/**
 * The workspaces of a person who has lost their access to pigy are
 * frozen, where their sessions end and their API keys are revoked: no
 * access is renewed and no scheduled post is taken up, until they sign in
 * again. `endAccessOf` of src/auth/session.ts, and `frozenAt` of
 * the store of a workspace.
 */

const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;

const member = { email: "member@example.com", sub: "1001" };
const threadsRefresh = "GET https://graph.threads.net/refresh_access_token";
const threadsPublish = "POST https://graph.threads.net/v1.0/me/threads_publish";
const blueskyToken = "POST https://bsky.social/oauth/token";

/** How often the app has made `request` of a network, whatever its query. */
const asked = ({ network }: TestSetup, request: string) =>
  network.requests.filter((made) => made.replace(/\?.*$/, "") === request)
    .length;

/** Since when D1 says that a workspace is frozen. */
const frozenInD1 = async (test: TestSetup, workspaceId: string) => {
  const [row] = await test.db
    .select({ frozenAt: workspaceTable.frozenAt })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, workspaceId));
  return row?.frozenAt?.getTime() ?? null;
};

/** Since when the object of a workspace holds itself for frozen. */
const frozenInObject = (workspaceId: string) =>
  runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.sql
      .exec<{ frozen_at: number | null }>("select frozen_at from workspace")
      .one(),
  ).then(({ frozen_at }) => frozen_at);

/** Freezes a workspace in D1 alone: the word of it to its object is lost. */
const freezeInD1 = (test: TestSetup, workspaceId: string) =>
  test.db
    .update(workspaceTable)
    .set({ frozenAt: test.clock.time })
    .where(eq(workspaceTable.id, workspaceId));

/** A target of a workspace, as its object has it. */
const targetIn = (workspaceId: string, targetId: string) =>
  runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.sql
      .exec<{ status: string; error: string | null }>(
        "select status, error from post_target where id = ?",
        targetId,
      )
      .one(),
  );

/** A post of a workspace, as its object has it. */
const postIn = (workspaceId: string, postId: string) =>
  runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.sql
      .exec<{ status: string; held_at: number | null }>(
        "select status, held_at from post where id = ?",
        postId,
      )
      .one(),
  );

/** The notifications of a workspace, as its object has them. */
const inboxOf = (workspaceId: string) =>
  runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.sql
      .exec<{ id: string; kind: string }>("select id, kind from notification")
      .toArray(),
  );

/** Whether `request` reads a status on Mastodon, as a read of stats does. */
const readsStatus = (request: string) =>
  request.startsWith(`GET https://${realMastodonDomain}/api/v1/statuses/`) &&
  /\/statuses\/\d+$/.test(request);

/** When a workspace reads the stats of a delivery next. */
const nextReadOf = (workspaceId: string, targetId: string) =>
  runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.sql
      .exec<{ metrics_at: number | null }>(
        "select metrics_at from post_target where id = ?",
        targetId,
      )
      .one(),
  ).then(({ metrics_at }) => metrics_at);

/** Has the object of a workspace look after it now, as its alarm does. */
const look = async (workspaceId: string) => {
  expect(await runDurableObjectAlarm(objectOf(workspaceId))).toBe(true);
};

/** In how many milliseconds the object of a workspace looks next, or null. */
const nextLookIn = async (workspaceId: string) => {
  const alarm = await runInDurableObject(objectOf(workspaceId), (_, state) =>
    state.storage.getAlarm(),
  );
  return alarm === null ? null : alarm - Date.now();
};

/**
 * A member who is invited, with a Threads account connected to their live
 * workspace, whose access the timer renews a week after it was issued,
 * and a post scheduled for two days from now.
 */
async function memberWithChannel(options: Parameters<typeof started>[0] = {}) {
  const context = await started(options);
  const { test } = context;
  await invite(test, member.email);
  const browser = await signedIn(test, member);
  const workspaces = await workspaceIds(browser);
  const outcome = await connectThreadsLive(test, browser, workspaces.live);
  expect(outcome.connect).toBe("connected");
  await Promise.all(test.keptAlive);
  const client = new SyncClient();
  await client.connect(browser, workspaces.live);
  const [channel] = client.table("channel");
  if (!channel) throw new Error("The workspace has no channel");
  const draft = await writeDraft(client, workspaces.live, "Later");
  client.send({
    type: "mutate",
    mutations: [
      client.mutation("target.add", {
        id: newId(),
        postId: draft.postId,
        channelId: channel.id,
      }),
      client.mutation("post.schedule", {
        id: draft.postId,
        dueAt: test.clock.time.getTime() + 2 * day,
      }),
    ],
  });
  expect((await client.patch()).rejected).toEqual([]);
  return {
    ...context,
    member: browser,
    memberWorkspaces: workspaces,
    client,
    channelId: channel.id,
    postId: draft.postId,
  };
}

/** Removes `email` from the allowlist as the admin does, and waits for it. */
async function remove(test: TestSetup, admin: Browser, email: string) {
  const response = await admin.fetch(`/api/admin/allowed-emails/${email}`, {
    method: "DELETE",
  });
  expect(response.status).toBe(204);
  // The objects are told through `waitUntil`, after the answer.
  await Promise.all(test.keptAlive);
}

it("freezes the workspaces of a person who is removed: the timer renews no access and takes up no scheduled post", async () => {
  const {
    test,
    browser,
    member: removed,
    memberWorkspaces,
    postId,
  } = await memberWithChannel();
  const removedAt = test.clock.time.getTime();

  await remove(test, browser, member.email);

  expect(await me(removed)).toBeNull();
  for (const id of [memberWorkspaces.live, memberWorkspaces.sandbox]) {
    expect(await frozenInD1(test, id)).toBe(removedAt);
    expect(await frozenInObject(id)).toBe(removedAt);
  }

  // The time of the post and of the renewal come, and the alarm runs, as
  // the one that was set for the post before the freeze does.
  test.advance(week);
  await look(memberWorkspaces.live);

  expect(asked(test, threadsRefresh)).toBe(0);
  expect(asked(test, threadsPublish)).toBe(0);
  expect(await postIn(memberWorkspaces.live, postId)).toEqual({
    status: "scheduled",
    held_at: null,
  });
  // The alarm does not come back for either: what is left for it is the
  // reminder of the inbox, a week before the access of 60 days ends, which
  // nothing renews now. Without the freeze it would come back in a minute
  // for the post that it did not take up, and every minute after that.
  expect(await nextLookIn(memberWorkspaces.live)).toBeGreaterThan(40 * day);
});

it("thaws them when the person signs in again, not when they are invited again, and holds the post that came due meanwhile and says so in the inbox", async () => {
  const { test, browser, memberWorkspaces, postId } = await memberWithChannel();
  await remove(test, browser, member.email);
  // Past the time of the post, and past the time to renew the access.
  test.advance(week + day);

  // An invitation says nothing about who has the address by now: the
  // account that was stored with it may have lost it.
  const invited = await browser.fetch("/api/admin/allowed-emails", {
    method: "POST",
    json: { email: member.email, role: "member" },
  });
  expect(invited.status).toBe(204);
  expect(await frozenInD1(test, memberWorkspaces.live)).not.toBeNull();

  const back = await signedIn(test, member);
  await Promise.all(test.keptAlive);
  expect(await frozenInD1(test, memberWorkspaces.live)).toBeNull();
  expect(await frozenInObject(memberWorkspaces.live)).toBeNull();
  // The object has its alarm for what it left undone, at once.
  expect(await nextLookIn(memberWorkspaces.live)).toBeLessThan(60 * 1000);

  await look(memberWorkspaces.live);

  // Days late, which is more than the hour that a post may be late: it
  // is held, as a post is that the server found late, and the person is
  // told in the inbox. Nothing went out.
  expect(await postIn(memberWorkspaces.live, postId)).toMatchObject({
    status: "scheduled",
    held_at: test.clock.time.getTime(),
  });
  expect(await inboxOf(memberWorkspaces.live)).toContainEqual({
    id: postId,
    kind: "post_held",
  });
  expect(asked(test, threadsPublish)).toBe(0);
  // The access is renewed: it was due, and it is still good.
  expect(asked(test, threadsRefresh)).toBe(1);
  // And the person can use their workspace again.
  const client = new SyncClient();
  await client.connect(back, memberWorkspaces.live);
  expect(client.table("post")).toContainEqual(
    expect.objectContaining({ id: postId, status: "scheduled" }),
  );
});

it("leaves the workspaces frozen when the address is removed while a sign-in is on its way, after it found the address invited", async () => {
  const { test, browser } = await started();
  await invite(test, member.email);
  const { live, sandbox } = await workspaceIds(await signedIn(test, member));

  // The sign-in looks at the allowlist first and finds the address there.
  // The admin removes it before the sign-in stores the account, which is
  // the statement after that one, and so before it thaws anything.
  const removal = overtake(
    (sql) => sql.startsWith('insert into "user"'),
    () => remove(test, browser, member.email),
  );
  const late = test.browser();
  // The sign-in asked again once it had stored the account, and found no
  // invitation: it says so, and ends the session that it began.
  expect(locationOf(await signIn(test, late, member))).toBe("/invite-only");
  expect(removal()).toBeDefined();
  await Promise.all(test.keptAlive);

  // The thaw found no invitation: the removal stands. Thawed, the
  // workspaces of somebody who is not invited would renew and publish,
  // and nothing would freeze them again.
  for (const id of [live, sandbox]) {
    expect(await frozenInD1(test, id)).not.toBeNull();
    expect(await frozenInObject(id)).not.toBeNull();
  }
  expect(await me(late)).toBeNull();
});

it("freezes the workspaces of an account that signs in with a new address and revokes its keys, when the new address is removed while the sign-in is on its way", async () => {
  const { test, browser } = await started();
  await invite(test, member.email);
  const before = await signedIn(test, member);
  const { live, sandbox } = await workspaceIds(before);
  const key = await makeKey(before, live);
  // Google reports another address for the account today, which is
  // invited too.
  const renamed = { email: "renamed@example.com", sub: member.sub };
  await invite(test, renamed.email);

  // The sign-in finds the new address invited. The admin removes it before
  // the sign-in stores the account with it: the removal finds no account
  // that is stored with the address, and so freezes nothing.
  const removal = overtake(
    (sql) => sql.startsWith('insert into "user"'),
    () => remove(test, browser, renamed.email),
  );
  const late = test.browser();
  const answer = await signIn(test, late, renamed);
  expect(removal()).toBeDefined();
  await Promise.all(test.keptAlive);

  // The sign-in looked at the invitation again once the account was stored
  // with the new address, and found none. Not frozen, the workspaces of
  // somebody who is not invited would renew and publish for good, and
  // nothing would freeze them: the address is not on the list any more.
  for (const id of [live, sandbox]) {
    expect(await frozenInD1(test, id)).not.toBeNull();
    expect(await frozenInObject(id)).not.toBeNull();
  }
  expect(locationOf(answer)).toBe("/invite-only");
  expect(await me(late)).toBeNull();
  // The key is revoked: it does not come back with a new invitation of the
  // address, which by then may be somebody else's.
  await invite(test, renamed.email);
  expect((await apiClient(test, key.secret).call("/account")).status).toBe(401);
});

it("finds the freeze in D1 when the word of it was lost, before it renews an access", async () => {
  const { test, memberWorkspaces } = await memberWithChannel();
  const removedAt = test.clock.time;
  // What the admin route writes, without the word to the object, which
  // the runtime can fail to deliver.
  await test.db
    .update(workspaceTable)
    .set({ frozenAt: removedAt })
    .where(eq(workspaceTable.id, memberWorkspaces.live));
  expect(await frozenInObject(memberWorkspaces.live)).toBeNull();

  test.advance(week);
  await look(memberWorkspaces.live);

  expect(asked(test, threadsRefresh)).toBe(0);
  expect(await frozenInObject(memberWorkspaces.live)).toBe(removedAt.getTime());
});

it("finds the thaw in D1 when the word of it was lost, when its owner opens it", async () => {
  const { member: browser, memberWorkspaces } = await memberWithChannel();
  const live = memberWorkspaces.live;
  // A workspace that its object holds for frozen while D1 does not: the
  // word of the thaw at a sign-in was lost.
  await runInDurableObject(objectOf(live), (_, state) => {
    state.storage.sql.exec("update workspace set frozen_at = 1");
  });

  const client = new SyncClient();
  await client.connect(browser, live);

  // The object read D1 before it opened the socket.
  expect(await frozenInObject(live)).toBeNull();
});

it("goes on as it was when D1 cannot be read, and says so", async () => {
  const { test, memberWorkspaces } = await memberWithChannel();
  const warnings = expectWarnings();
  // The question of the object, and nothing else.
  breakDatabase(
    (sql) => sql.startsWith("select") && sql.includes('"frozen_at"'),
  );

  test.advance(week);
  await look(memberWorkspaces.live);

  // Not frozen, so the access was renewed as it would have been.
  expect(asked(test, threadsRefresh)).toBe(1);
  expect(entriesOf(warnings)).toContainEqual(
    expect.objectContaining({
      level: "warn",
      kind: "access",
      workspaceId: memberWorkspaces.live,
    }),
  );
});

it("closes the sockets of a workspace that is frozen", async () => {
  const { test, browser, client } = await memberWithChannel();

  await remove(test, browser, member.email);

  // The client connects again, and is turned away there: its session
  // ended with the invitation. Without this the socket would be served
  // for minutes more.
  expect(await client.closed).toMatchObject({
    code: syncCloseCodes.reconnect,
  });
});

it("lets a delivery that is under way at the freeze go to its end, and ends the ones that wait their turn, which the person tries again once they are back", async () => {
  const held = gate((request) => request.startsWith(threadsPublish));
  const { test, browser, client, channelId, memberWorkspaces } =
    await memberWithChannel({ interceptNetwork: held.intercept });
  const live = memberWorkspaces.live;
  held.close();
  const first = await writeDraft(client, "", "Now");
  const [underWay = ""] = await publishTo(client, first.postId, channelId);
  await held.reached();
  // A second post to the same account waits its turn behind the first.
  const second = await writeDraft(client, "", "Next");
  const [waiting = ""] = await publishTo(client, second.postId, channelId);

  await remove(test, browser, member.email);
  // Ended at the freeze, before the first has: nothing goes out for
  // somebody who is no longer let in, also not what they asked for
  // before. Without that it would go out once the first has ended, and
  // so would hundreds of posts behind it.
  expect(await targetIn(live, waiting)).toEqual({
    status: "error",
    error: haltedMessage,
  });
  held.open();

  // The socket of the client was closed with the freeze, and the person
  // cannot open another: the test looks into the object instead.
  await expect
    .poll(() => targetIn(live, underWay), patience)
    .toMatchObject({ status: "sent" });
  expect(asked(test, threadsPublish)).toBe(1);
  // It ended badly by itself, which the inbox tells of as of every post
  // that failed.
  expect(await inboxOf(live)).toContainEqual({
    id: second.postId,
    kind: "post_failed",
  });

  // The person is invited again, signs in, and tries it again.
  await invite(test, member.email);
  const back = await signedIn(test, member);
  await Promise.all(test.keptAlive);
  const again = new SyncClient();
  await again.connect(back, live);
  await retry(again, waiting);
  await ended(again, second.postId);
  expect(await targetIn(live, waiting)).toMatchObject({ status: "sent" });
  expect(asked(test, threadsPublish)).toBe(2);
});

it("ends a delivery with an image that waits its turn at the freeze as any other, records it so, and sends it with its image once the person is back", async () => {
  const held = gate((request) => request === postStatus);
  const { test, browser } = await started({ interceptNetwork: held.intercept });
  await invite(test, member.email);
  const removed = await signedIn(test, member);
  const { live } = await workspaceIds(removed);
  const channelId = await connectAccount(test, removed, live);
  const client = new SyncClient();
  await client.connect(removed, live);
  const image = await upload(removed, client, live, await photo());
  held.close();
  const first = await writeDraft(client, live, "Now");
  const [underWay = ""] = await publishTo(client, first.postId, channelId);
  await held.reached();
  // A post with an image waits its turn behind the first.
  const second = await writeDraft(client, live, "Next, with an image");
  await attach(client, second.partIds[0] ?? "", image.id, "A picture");
  const [waiting = ""] = await publishTo(client, second.postId, channelId);

  await remove(test, browser, member.email);
  expect(await targetIn(live, waiting)).toEqual({
    status: "error",
    error: haltedMessage,
  });
  held.open();
  await expect
    .poll(() => targetIn(live, underWay), patience)
    .toMatchObject({ status: "sent" });

  // The record says how each ended, the one that waited as not sent.
  const record = () =>
    runInDurableObject(objectOf(live), (_, state) =>
      state.storage.sql
        .exec<{ post_id: string; target_id: string; outcome: string }>(
          "select post_id, target_id, outcome from publish_record order by id",
        )
        .toArray(),
    );
  expect(await record()).toEqual([
    { post_id: first.postId, target_id: underWay, outcome: "sent" },
    { post_id: second.postId, target_id: waiting, outcome: "error" },
  ]);
  // The image stays with its post, which did not go out everywhere: the
  // bytes are for the next try.
  expect(await kept(live)).toContain(`${image.id}/original`);

  // The person is invited again, signs in, and tries it again.
  await invite(test, member.email);
  const back = await signedIn(test, member);
  await Promise.all(test.keptAlive);
  const again = new SyncClient();
  await again.connect(back, live);
  await retry(again, waiting);
  expect(await ended(again, second.postId)).toMatchObject({
    status: "sent",
  });
  expect(
    feed(test.network.world, ["mastodon"]).map(({ post }) => [
      post.text,
      (post.images ?? []).map(({ alt }) => alt),
    ]),
  ).toEqual([
    ["Now", []],
    ["Next, with an image", ["A picture"]],
  ]);
  expect(await record()).toEqual([
    { post_id: first.postId, target_id: underWay, outcome: "sent" },
    { post_id: second.postId, target_id: waiting, outcome: "error" },
    { post_id: second.postId, target_id: waiting, outcome: "sent" },
  ]);
});

it("reads no stats once the workspace is frozen, and stops a pass under way before its next read, also where the object was not told", async () => {
  const reads = () => test.network.requests.filter(readsStatus).length;
  const held = gate(readsStatus);
  const { test, browser, workspaces } = await started({
    interceptNetwork: held.intercept,
  });
  const live = workspaces.live;
  const channelId = await connectAccount(test, browser, live);
  const client = new SyncClient();
  await client.connect(browser, live);
  const targets: string[] = [];
  for (const text of ["First", "Second"]) {
    const draft = await writeDraft(client, live, text);
    const [targetId = ""] = await publishTo(client, draft.postId, channelId);
    expect((await ended(client, draft.postId)).status).toBe("sent");
    targets.push(targetId);
  }
  // Each is read at once when it is sent.
  await expect.poll(reads, patience).toBe(2);
  const [first = "", second = ""] = targets;
  const secondDue = await nextReadOf(live, second);
  await expect
    .poll(() => nextReadOf(live, first), patience)
    .toBeLessThanOrEqual(secondDue ?? 0);

  // Both are due for their next read, which the alarm begins.
  test.clock.time = new Date(secondDue ?? 0);
  held.close();
  const alarm = look(live);
  // The first read waits for its network, and the access of the person
  // ends meanwhile, with a word of it to the object that is lost.
  await held.reached();
  await freezeInD1(test, live);
  held.open();
  await alarm;

  // The read that was under way went to its end. The next was not made:
  // the object read D1 before it, and stays due for when it thaws.
  expect(reads()).toBe(3);
  expect(await frozenInObject(live)).not.toBeNull();
  expect(await nextReadOf(live, second)).toBe(secondDue);
  // A frozen workspace has no stats to read, and its alarm does not come
  // back for them: there is nothing else for it to do.
  expect(await nextLookIn(live)).toBeNull();

  // Its owner signs in again, here in D1, and opens the app, which is how
  // the object hears of a thaw whose word was lost. What came due is read
  // at once.
  await test.db
    .update(workspaceTable)
    .set({ frozenAt: null })
    .where(eq(workspaceTable.id, live));
  const back = new SyncClient();
  await back.connect(browser, live);
  await expect.poll(reads, patience).toBe(4);
  await expect
    .poll(() => nextReadOf(live, second), patience)
    .toBeGreaterThan(secondDue ?? 0);
});

it("begins no delivery that waits and takes up no post that has come due when a delivery reports after a freeze that the object was not told of", async () => {
  const held = gate((request) => request.startsWith(threadsPublish));
  const { test, client, channelId, memberWorkspaces } = await memberWithChannel(
    { interceptNetwork: held.intercept },
  );
  const live = memberWorkspaces.live;
  const later = await writeDraft(client, "", "In a minute");
  client.send({
    type: "mutate",
    mutations: [
      client.mutation("target.add", {
        id: newId(),
        postId: later.postId,
        channelId,
      }),
      client.mutation("post.schedule", {
        id: later.postId,
        dueAt: test.clock.time.getTime() + minute,
      }),
    ],
  });
  expect((await client.patch()).rejected).toEqual([]);
  held.close();
  const draft = await writeDraft(client, "", "Now");
  const [underWay = ""] = await publishTo(client, draft.postId, channelId);
  await held.reached();

  await freezeInD1(test, live);
  // The post comes due, on time, while the delivery waits for its
  // network.
  test.advance(2 * minute);
  held.open();

  // The delivery reports what it published, and ends: each report is a
  // mutation, which takes up the posts that are due, and the object asks
  // D1 first. Without that, the post would go out a moment later.
  await expect
    .poll(() => targetIn(live, underWay), patience)
    .toMatchObject({ status: "sent" });
  expect(await postIn(live, later.postId)).toEqual({
    status: "scheduled",
    held_at: null,
  });
  expect(await frozenInObject(live)).not.toBeNull();
  await look(live);
  expect(await postIn(live, later.postId)).toEqual({
    status: "scheduled",
    held_at: null,
  });
  expect(asked(test, threadsPublish)).toBe(1);
});

it("takes up no post that has come due when an upload ends after a freeze that the object was not told of", async () => {
  const {
    test,
    member: browser,
    client,
    memberWorkspaces,
    postId,
  } = await memberWithChannel();
  const live = memberWorkspaces.live;
  const file = await photo(64, 48);
  const mediaId = await createMedia(client, file);
  await beginUpload(browser, live, mediaId);
  for (let number = 1; number <= uploadChunks(file.length); number++) {
    expect((await sendChunk(browser, live, mediaId, file, number)).status).toBe(
      200,
    );
  }

  await freezeInD1(test, live);
  // The scheduled post comes due, on time, before the last request of the
  // upload.
  test.advance(2 * day + minute);
  expect((await completeUpload(browser, live, mediaId)).status).toBe(200);

  // The workspace is told how the upload ended with a mutation, which
  // takes up the posts that are due, and the object asks D1 first.
  // Without that, the post would go out.
  expect(await postIn(live, postId)).toEqual({
    status: "scheduled",
    held_at: null,
  });
  expect(await frozenInObject(live)).not.toBeNull();
});

it("renews no further access once the workspace is frozen in the middle of renewing, also where the object was not told", async () => {
  const held = gate(
    (request) => request.startsWith(threadsRefresh) || request === blueskyToken,
  );
  const {
    test,
    member: browser,
    memberWorkspaces,
  } = await memberWithChannel({ interceptNetwork: held.intercept });
  const live = memberWorkspaces.live;
  expect((await connectBlueskyLive(test, browser, live)).connect).toBe(
    "connected",
  );
  await Promise.all(test.keptAlive);
  // Both accesses are due, a week after they were issued.
  test.advance(week + day);
  // A refresh of Bluesky can take two requests, for a nonce: what counts
  // is which networks were asked.
  const before = [threadsRefresh, blueskyToken].map((request) =>
    asked(test, request),
  );
  held.close();

  const alarm = look(live);
  // The first renewal waits for its network, and the access of the
  // person ends meanwhile.
  await held.reached();
  await freezeInD1(test, live);
  held.open();
  await alarm;

  // The one that was under way went to its end. The other was not begun:
  // the object read D1 before it.
  const renewed = [threadsRefresh, blueskyToken].filter(
    (request, index) => asked(test, request) > (before[index] ?? 0),
  );
  expect(renewed).toHaveLength(1);
  expect(await frozenInObject(live)).not.toBeNull();
});

it("takes up no post that comes due while an access is renewed, when the workspace is frozen meanwhile and the object was not told", async () => {
  const held = gate((request) => request.startsWith(threadsRefresh));
  const { test, client, memberWorkspaces, postId } = await memberWithChannel({
    interceptNetwork: held.intercept,
  });
  const live = memberWorkspaces.live;
  // The access is due to be renewed a week after it was issued, and the
  // post a minute after the alarm that renews it.
  const renewing = test.clock.time.getTime() + week + minute;
  client.mutate("post.schedule", { id: postId, dueAt: renewing + minute });
  expect((await client.patch()).rejected).toEqual([]);
  test.clock.time = new Date(renewing);
  held.close();

  const alarm = look(live);
  // The renewal waits for its network. Meanwhile the access of the person
  // ends, with a word of it to the object that is lost, and the time of
  // the post comes.
  await held.reached();
  await freezeInD1(test, live);
  test.advance(2 * minute);
  held.open();
  await alarm;

  // What the renewal brought is stored by a mutation, which takes up the
  // posts that are due: the object asked D1 first, and the post waits for
  // the thaw. By what the object knew before the wait, it would have been
  // taken up, and its delivery ended at once as not sent.
  expect(asked(test, threadsRefresh)).toBe(1);
  expect(await postIn(live, postId)).toEqual({
    status: "scheduled",
    held_at: null,
  });
  expect(await frozenInObject(live)).not.toBeNull();
  expect(asked(test, threadsPublish)).toBe(0);
});

it("takes up no post that comes due while the stats of a delivery are read, when the workspace is frozen meanwhile and the object was not told", async () => {
  const held = gate(readsStatus);
  const { test, browser, workspaces } = await started({
    interceptNetwork: held.intercept,
  });
  const live = workspaces.live;
  const channelId = await connectAccount(test, browser, live);
  const client = new SyncClient();
  await client.connect(browser, live);
  const sent = await writeDraft(client, live, "Sent");
  const [targetId = ""] = await publishTo(client, sent.postId, channelId);
  expect((await ended(client, sent.postId)).status).toBe("sent");
  // The stats are read at once, and reach the client by themselves: once
  // they are there, the next patch that it reads is the answer to what it
  // asks for. They are read next ten minutes later.
  await follow(client, () =>
    client.table("metric").some(({ id }) => id === targetId),
  );
  const nextRead = (await nextReadOf(live, targetId)) ?? 0;
  expect(nextRead).toBeGreaterThan(test.clock.time.getTime());
  const later = await writeDraft(client, live, "Later");
  client.send({
    type: "mutate",
    mutations: [
      client.mutation("target.add", {
        id: newId(),
        postId: later.postId,
        channelId,
      }),
      client.mutation("post.schedule", {
        id: later.postId,
        dueAt: nextRead + minute,
      }),
    ],
  });
  expect((await client.patch()).rejected).toEqual([]);
  test.clock.time = new Date(nextRead);
  held.close();

  const alarm = look(live);
  // The read waits for its network. Meanwhile the access of the person
  // ends, with a word of it to the object that is lost, and the time of
  // the post comes.
  await held.reached();
  await freezeInD1(test, live);
  test.advance(2 * minute);
  held.open();
  await alarm;

  // What the read found is stored by a mutation, which takes up the posts
  // that are due: the object asked D1 first, and the post waits for the
  // thaw.
  expect(test.network.requests.filter(readsStatus)).toHaveLength(2);
  expect(await nextReadOf(live, targetId)).toBeGreaterThan(nextRead);
  expect(await postIn(live, later.postId)).toEqual({
    status: "scheduled",
    held_at: null,
  });
  expect(await frozenInObject(live)).not.toBeNull();
});

it("reads in D1 whether the workspace is frozen before a call of the public API that writes, and not before one that reads", async () => {
  const { test, browser, workspaces } = await started();
  const api = apiClient(test, (await makeKey(browser, workspaces.live)).secret);
  const prepare = vi.spyOn(env.DB, "prepare");
  onTestFinished(() => prepare.mockRestore());
  /** How often the object of a workspace has asked D1 whether it is frozen. */
  const freezeReads = () =>
    prepare.mock.calls.filter(
      ([sql]) => sql.startsWith("select") && sql.includes('"frozen_at"'),
    ).length;

  // A read changes nothing, and takes up no post that is due: what D1
  // says is of no use to it.
  await api.ok("/posts");
  expect(freezeReads()).toBe(0);
  // A write takes up the posts that are due, which a frozen workspace
  // does not.
  await api.create({ text: "A draft", saveToDraft: true });
  expect(freezeReads()).toBe(1);
});

it("takes no file of the public API into a frozen workspace, and fetches nothing and writes nothing into the bucket for it", async () => {
  const { test, browser: admin } = await started();
  await invite(test, member.email);
  const removed = await signedIn(test, member);
  const { live } = await workspaceIds(removed);
  const api = apiClient(test, (await makeKey(removed, live)).secret);
  const file = await photo();
  const uploadFile = () =>
    api.call("/media", {
      method: "POST",
      body: file,
      headers: { "Content-Type": "image/jpeg" },
    } as Parameters<typeof api.call>[1]);
  const postWithImage = () =>
    api.call("/posts", {
      method: "POST",
      json: {
        text: "With an image",
        saveToDraft: true,
        assets: [{ image: { url: sandboxImage } }],
      },
    });
  /** The images that the object of the workspace was told of. */
  const intakes = () =>
    runInDurableObject(objectOf(live), (_, state) =>
      state.storage.sql.exec("select media_id from api_intake").toArray(),
    );

  // The access ends after the Worker has found the key good, which it
  // was until then: the key is still good in D1 here, and the word of
  // the freeze to the object was lost.
  await freezeInD1(test, live);
  const withVideo = await api.call("/posts", {
    method: "POST",
    json: {
      text: "",
      saveToDraft: true,
      assets: [{ video: { url: sandboxVideo } }],
    },
  });
  for (const response of [
    await uploadFile(),
    await postWithImage(),
    withVideo,
  ]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await response.json()).toMatchObject({
      message: "The owner of this API key no longer has access",
    });
  }
  // The object read D1 before it noted an image: nothing was fetched,
  // nothing went into the bucket, and nothing is left for the alarm.
  expect(await frozenInObject(live)).not.toBeNull();
  expect(
    test.network.requests.filter((request) =>
      request.includes(new URL(sandboxImage).host),
    ),
  ).toEqual([]);
  expect(await kept(live)).toEqual([]);
  expect(await intakes()).toEqual([]);

  // Once the removal has run its course the key is revoked, which is what
  // a request finds first then.
  await remove(test, admin, member.email);
  expect((await uploadFile()).status).toBe(401);
  expect(await postWithImage().then((response) => response.json())).toEqual({
    error: "UnauthorizedError",
    message: "This API key was revoked",
  });
  expect(await kept(live)).toEqual([]);
});

it("opens no socket for a session that was found good before the workspace was frozen", async () => {
  const { test, member: browser, memberWorkspaces } = await memberWithChannel();
  const live = memberWorkspaces.live;
  // The access ends after the Worker has found the session good, and the
  // object has closed its sockets before this one is there: the session
  // is still in D1 here, which is how the Worker lets the handshake pass.
  await freezeInD1(test, live);

  const response = await browser.webSocket(`/sync/${live}`);

  // The object read D1 before it opened a socket.
  expect(response.status).toBe(403);
  expect(await frozenInObject(live)).not.toBeNull();
});

it("processes no change of a client while it holds the workspace for frozen, and closes its socket: the change waits on the device for the thaw", async () => {
  const {
    member: browser,
    client,
    channelId,
    memberWorkspaces,
  } = await memberWithChannel();
  const live = memberWorkspaces.live;
  const draft = await writeDraft(client, "", "Now");
  // A socket that is open all the same: the object closes every socket
  // where it finds the workspace frozen, so the test freezes it alone.
  await runInDurableObject(objectOf(live), (_, state) => {
    state.storage.sql.exec("update workspace set frozen_at = 1");
  });
  let closed: unknown;
  void client.closed.then((how) => {
    closed = how;
  });

  const add = client.mutation("target.add", {
    id: newId(),
    postId: draft.postId,
    channelId,
  });
  const publish = client.mutation("post.publish", { id: draft.postId });
  client.send({ type: "mutate", mutations: [add, publish] });

  // Nothing is processed, and nothing is said of the changes: a
  // rejection would be final, and the client would drop them, where its
  // owner may be back within the hour.
  await vi.waitFor(
    () =>
      expect(closed).toEqual({
        code: syncCloseCodes.reconnect,
        reason: "Connect again",
      }),
    patience,
  );
  expect(client.unread).toBe(0);

  // The workspace has thawed, here in D1 alone: the object reads it when
  // the client connects again. The changes were not processed, and go
  // through when the client sends them again.
  const again = await client.connect(browser, live);
  expect(again.lastMutationId).toBeLessThan(add.id);
  client.send({ type: "mutate", mutations: [add, publish] });
  expect(await client.patch()).toMatchObject({
    lastMutationId: publish.id,
    rejected: [],
  });
  expect(await frozenInObject(live)).toBeNull();
});

it("goes by the read of D1 that began last, whichever answers last", async () => {
  const { test, memberWorkspaces } = await memberWithChannel();
  const live = memberWorkspaces.live;
  const workspace = await identityOf(test, live);
  await freezeInD1(test, live);
  await objectOf(live).reviewFreeze(workspace);
  expect(await frozenInObject(live)).not.toBeNull();

  // A read finds the workspace frozen, and its answer is slow. Meanwhile
  // the person signs in again, which thaws the workspace in D1, and the
  // Worker has the object read again, which finds it thawed.
  overtake(
    (sql) => sql.startsWith("select") && sql.includes('"frozen_at"'),
    async () => {
      await test.db
        .update(workspaceTable)
        .set({ frozenAt: null })
        .where(eq(workspaceTable.id, live));
      expect(await objectOf(live).reviewFreeze(workspace)).toBe(false);
    },
    { late: true },
  );
  const slow = await objectOf(live).reviewFreeze(workspace);

  // The older answer came last, and the object did not go by it.
  expect(slow).toBe(false);
  expect(await frozenInObject(live)).toBeNull();
});

it("freezes the workspaces of an account that Google reports with another address, and of one whose address another account has taken over", async () => {
  const { test } = await started();
  await invite(test, member.email);
  const renamed = await signedIn(test, member);
  const renamedWorkspaces = await workspaceIds(renamed);
  await invite(test, "other@example.com");
  const taken = await signedIn(test, {
    email: "other@example.com",
    sub: "3003",
  });
  const takenWorkspaces = await workspaceIds(taken);

  // The first account is stored with an address that it no longer has:
  // its sign-in is refused, and its keys would be revoked.
  const refused = await signIn(test, test.browser(), {
    email: "renamed@example.com",
    sub: member.sub,
  });
  expect(locationOf(refused)).toBe("/invite-only");
  // The address of the second is given to somebody new, who signs in.
  await signedIn(test, { email: "other@example.com", sub: "4004" });
  await Promise.all(test.keptAlive);

  for (const id of [
    renamedWorkspaces.live,
    renamedWorkspaces.sandbox,
    takenWorkspaces.live,
    takenWorkspaces.sandbox,
  ]) {
    expect(await frozenInD1(test, id)).not.toBeNull();
    expect(await frozenInObject(id)).not.toBeNull();
  }
});

it("freezes the workspaces of an account whose address Google no longer has verified, at a sign-in that is refused for it", async () => {
  const { test } = await started();
  await invite(test, member.email);
  const { live, sandbox } = await workspaceIds(await signedIn(test, member));

  const refused = await signIn(test, test.browser(), {
    ...member,
    verified: false,
  });
  expect(locationOf(refused)).toBe("/sign-in?error=email_not_verified");
  await Promise.all(test.keptAlive);

  // An address that is not verified proves nothing of who signs in, and
  // the account's access ends: its keys are revoked, and its workspaces
  // are frozen with them.
  for (const id of [live, sandbox]) {
    expect(await frozenInD1(test, id)).not.toBeNull();
    expect(await frozenInObject(id)).not.toBeNull();
  }
});

it("freezes the workspaces of the accounts that are stored with an address that Google verifies for somebody else, also when the sign-in of that somebody is refused", async () => {
  const { test } = await started();
  await invite(test, member.email);
  const { live } = await workspaceIds(await signedIn(test, member));
  // The address is no longer invited, and has gone to another Google
  // account meanwhile.
  await test.db
    .delete(allowedEmails)
    .where(eq(allowedEmails.email, member.email));

  const refused = await signIn(test, test.browser(), {
    email: member.email,
    sub: "5005",
  });
  expect(locationOf(refused)).toBe("/invite-only");
  await Promise.all(test.keptAlive);

  // Google has said that the address is the other account's: the one
  // that is stored with it has lost it, and its access ends here.
  expect(await frozenInD1(test, live)).not.toBeNull();
  expect(await frozenInObject(live)).not.toBeNull();
});

it("does not freeze an account that is only not let in, with the address that it has, as its keys are not revoked", async () => {
  const { test } = await started({
    env: { ADMIN_EMAILS: `${adminEmail},second@example.com` },
  });
  const account = { email: "second@example.com", sub: "1001" };
  const second = await signedIn(test, account);
  const { live } = await workspaceIds(second);

  test.redeploy({ ADMIN_EMAILS: adminEmail });
  expect(locationOf(await signIn(test, test.browser(), account))).toBe(
    "/invite-only",
  );
  await Promise.all(test.keptAlive);

  // Nothing of its identity is lost: its keys work again when it is let
  // in again, and so does its workspace, which a key reaches.
  expect(await frozenInD1(test, live)).toBeNull();
});
