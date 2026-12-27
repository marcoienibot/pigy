import { openScreen, type SaidRow, serverSaysMore } from "../app.ts";
import { expect, type Locator, type Page, signIn, test } from "../fixtures.ts";

// Lists that are longer than what a screen puts on the page at once. More
// posts than anybody makes in a test, so they are put into what the server
// says on its way to the page: rows as SYNC.md section 2 has them, which
// is what a change of the synced tables has to change here too.

/** The ID of the row `n` of a kind: a UUID version 7, the same every time. */
const rowId = (kind: number, n: number) =>
  `01900000-0000-7000-800${kind}-${String(n).padStart(12, "0")}`;

/** How many items a list begins with: `listStep` of lib/long-list.ts. */
const step = 40;

/**
 * The post `n` with its text: a minute after the post before it. One that
 * is "queued" is scheduled as well, by the queue and not by a person. The
 * lists of drafts and of sent posts go by `updatedAt`.
 */
function postRows(
  n: number,
  kind: "sent" | "draft" | "scheduled" | "queued",
  updatedAt = Date.UTC(2026, 0, 1) + n * 60_000,
): SaidRow[] {
  const queued = kind === "queued";
  const status = queued ? "scheduled" : kind;
  const at = Date.UTC(2026, 0, 1) + n * 60_000;
  const [id, partId] = [rowId(0, n), rowId(1, n)];
  const post = {
    id,
    status,
    createdAt: at,
    updatedAt,
    mode: queued ? "queue" : status === "scheduled" ? "custom" : null,
    dueAt: status === "scheduled" ? Date.UTC(2031, 0, 1) + n * 60_000 : null,
    queuePosition: queued ? n : null,
    heldAt: null,
    trashedAt: null,
  };
  const text = `Post number ${n}.`;
  const part = { id: partId, postId: id, targetId: null, position: 0, text };
  // The account that it goes to: a post without one cannot be scheduled.
  const target = {
    id: rowId(2, n),
    postId: id,
    channelId: rowId(3, 0),
    status: "pending",
    attempt: 0,
    error: null,
    queuedAt: null,
    sentAt: null,
    disconnected: false,
  };
  return [
    { op: "put", table: "post", row: post },
    { op: "put", table: "post_part", row: part },
    ...(status === "scheduled"
      ? [{ op: "put", table: "post_target", row: target } as const]
      : []),
  ];
}

const range = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => from + index);

/**
 * A browser that never says that the end of the list is near: what the
 * person does then is all that adds posts, as for somebody who is faster
 * than the browser.
 */
const neverNear = (page: Page) =>
  page.addInitScript(() => {
    window.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
  });

const sentPosts = (page: Page) =>
  page.getByRole("list", { name: "Sent posts" }).getByRole("article");

test("the Sent screen puts the first posts on the page, says how many there are, and adds the others as somebody scrolls", async ({
  page,
  ownEmail,
}) => {
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Sent");
  await add(range(100).flatMap((n) => postRows(n, "sent")));

  const posts = sentPosts(page);
  await expect(posts.first()).toHaveAccessibleName("Post number 99.");
  await expect(posts).toHaveCount(step);
  // The end of what is on the page is not the end of the list, for
  // whoever cannot see how far it goes.
  const first = page.getByRole("list", { name: "Sent posts" }).locator("> li");
  await expect(first.first()).toHaveAttribute("aria-setsize", "100");
  await expect(first.first()).toHaveAttribute("aria-posinset", "1");

  // The way of somebody who goes to the end as fast as the page lets them.
  await expect(async () => {
    await posts.last().scrollIntoViewIfNeeded();
    await expect(posts).toHaveCount(100, { timeout: 200 });
  }).toPass();
  await expect(posts.last()).toHaveAccessibleName("Post number 0.");
  await expect(page.getByRole("button", { name: /^Show more/ })).toHaveCount(0);
});

test("the list begins around a post far down that the address names, and nothing moves when others are added above it", async ({
  page,
  ownEmail,
}) => {
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Sent");
  await add(range(300).flatMap((n) => postRows(n, "sent")));
  // What a tab shows is on the device, for the page load that follows.
  await expect(sentPosts(page).first()).toBeVisible();
  // Loaded anew, as from a notification.
  await page.goto(`/sent?post=${rowId(0, 20)}`);

  const wanted = sentPosts(page).filter({ hasText: "Post number 20." });
  const place = page
    .getByRole("listitem")
    .filter({ has: page.getByLabel("Post number 20.", { exact: true }) });
  await expect(wanted).toBeFocused();
  await expect(wanted).toBeInViewport();
  await expect(place).toHaveAttribute("aria-posinset", "280");
  // Not all of the 279 posts above it.
  expect(await sentPosts(page).count()).toBeLessThan(150);

  const before = await wanted.boundingBox();
  await add(postRows(500, "sent"));
  await expect(place).toHaveAttribute("aria-posinset", "281");
  await expect(wanted).toBeFocused();
  expect((await wanted.boundingBox())?.y).toBeCloseTo(before?.y ?? -1, 0);

  // On the way up, what is in view stays where it is while posts are added
  // above it, also in a browser that does not see to that itself.
  const moved = await page.evaluate(async () => {
    const main = document.querySelector("main");
    const list = document.querySelector("ol[aria-label='Sent posts']");
    if (!main || !list) throw new Error("No list");
    main.style.setProperty("overflow-anchor", "none");
    main.scrollTop = 0;
    const first = list.firstElementChild;
    const top = first?.getBoundingClientRect().top ?? 0;
    while (list.firstElementChild === first) {
      await new Promise(requestAnimationFrame);
    }
    return (first?.getBoundingClientRect().top ?? 0) - top;
  });
  // The browser says how long the page is in whole pixels.
  expect(Math.abs(moved)).toBeLessThanOrEqual(1);
});

test("the keyboard goes on past the last post on the page, by the keys, after a delete and from the button", async ({
  page,
  ownEmail,
}) => {
  await neverNear(page);
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Sent");
  await add(range(200).flatMap((n) => postRows(n, "sent")));

  const posts = sentPosts(page);
  await expect(posts).toHaveCount(step);
  const number = (n: number) =>
    posts.filter({ hasText: `Post number ${199 - n}.` });

  // The last one on the page is not pushed off it by one that arrives.
  await number(step - 1).focus();
  await add(postRows(300, "sent"));
  await expect(posts).toHaveCount(step + 1);
  await expect(number(step - 1)).toBeFocused();

  // Deleted, it leaves the keyboard to the next, which was not there.
  await page.keyboard.press("Backspace");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(number(step - 1)).toHaveCount(0);
  // The dialog hands it to the first button of that post.
  await expect(number(step).getByRole("button").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(number(step + 1)).toBeFocused();

  // The button goes on at the first of the posts that it adds.
  const shown = await posts.count();
  await page
    .getByRole("button", { name: "Show more of the 200 posts" })
    .click();
  await expect(posts).not.toHaveCount(shown);
  await expect(posts.nth(shown)).toBeFocused();

  // And the one at the other end at the last of the posts that it adds.
  await page.goto(`/sent?post=${rowId(0, 60)}`);
  await expect(number(139)).toBeFocused();
  await page.getByRole("button", { name: /^Show more .* above$/ }).click();
  await expect(number(133)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(number(132)).toBeFocused();
});

test("the item with the keyboard stays on the page when another device moves the one that the address led to", async ({
  page,
  ownEmail,
}) => {
  await neverNear(page);
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Sent");
  await add([
    ...range(100).flatMap((n) => postRows(n, "sent")),
    ...range(100, 100).flatMap((n) => postRows(n, "draft")),
  ]);
  const later = Date.UTC(2026, 1, 1);

  const post = (n: number) =>
    sentPosts(page).filter({ hasText: `Post number ${n}.` });
  await expect(post(99)).toBeVisible();
  // So far down that the list begins around it, and not at its top.
  await page.goto(`/sent?post=${rowId(0, 5)}`);
  await expect(post(5)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(post(4)).toBeFocused();
  // Tried again elsewhere, it goes to the top, which is not on the page.
  await add(postRows(5, "sent", later));
  await expect(post(5)).toHaveCount(0);
  await expect(post(4)).toBeFocused();

  // The same for the drafts, where the row with the keyboard is the one
  // that ⌫ deletes.
  const draft = (n: number) =>
    page
      .getByRole("list", { name: "Drafts" })
      .locator("[data-draft]")
      .filter({ hasText: `Post number ${n}.` });
  await page.goto(`/?draft=${rowId(0, 105)}`);
  const field = page
    .getByRole("region", { name: "Draft" })
    .getByRole("textbox");
  await expect(field.first()).toHaveValue("Post number 105.");
  await field.first().press("Escape");
  // Also on a phone, where the list is not on the screen before that.
  await expect(draft(105)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(draft(104)).toBeFocused();
  await add(postRows(105, "draft", later));
  await expect(draft(105)).toHaveCount(0);
  await expect(draft(104)).toBeFocused();
});

test("the palette leads to a post that the address names already, after the list has gone elsewhere", async ({
  page,
  ownEmail,
}) => {
  await neverNear(page);
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Sent");
  await add(range(100).flatMap((n) => postRows(n, "sent")));
  const post = (n: number) =>
    sentPosts(page).filter({ hasText: `Post number ${n}.` });
  await expect(post(99)).toBeVisible();

  const find = async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox").fill("number 10.");
    await page.getByRole("option", { name: /Post number 10\./ }).click();
    await expect(post(10)).toBeFocused();
  };
  await find();
  // From nowhere, the keys begin at the top of the list.
  await post(10).evaluate((item: HTMLElement) => item.blur());
  await page.keyboard.press("j");
  await expect(post(99)).toBeFocused();
  await expect(post(10)).toHaveCount(0);
  await find();
});

test("the keys of the Queue go past the last post on the page, and a post that is put off for long keeps the keyboard", async ({
  page,
  ownEmail,
}) => {
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Queue");
  await add(range(100).flatMap((n) => postRows(n, "scheduled")));

  const posts = page
    .getByRole("list", { name: "Scheduled posts" })
    .locator("> li");
  await expect(posts).toHaveCount(step);
  await expect(posts.first()).toHaveAttribute("aria-setsize", "100");
  // In one go, so that the end of the list has no time to come near.
  const text = await posts.last().evaluate((last: HTMLElement) => {
    last.focus({ preventScroll: true });
    const press = { key: "j", bubbles: true, cancelable: true };
    last.dispatchEvent(new KeyboardEvent("keydown", press));
    return document.activeElement?.textContent;
  });
  // Soonest first: the last one on the page was the 40th.
  expect(text).toContain(`Post number ${step}.`);

  // The first post goes to the end of the list, which is not on the page.
  // From its menu, whose button gets the keyboard back.
  const actions = (post: Locator) =>
    post.getByRole("button", { name: /^Actions for/ });
  await actions(posts.first()).click();
  await page.getByRole("menuitem", { name: "Reschedule…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Date and time").fill("2032-01-01T09:00");
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(posts.first()).toContainText("Post number 1.");
  await expect(posts.last()).toContainText("Post number 0.");
  await expect(actions(posts.last())).toBeFocused();
});

test("the address leads to a post far down the Queue, and a row that a pause of the queue moves far keeps the keyboard", async ({
  page,
  ownEmail,
}) => {
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Queue");
  // The posts of the queue go out before those with a time of their own.
  await add([
    ...range(100).flatMap((n) => postRows(n, "queued")),
    ...range(300, 100).flatMap((n) => postRows(n, "scheduled")),
  ]);
  const posts = page
    .getByRole("list", { name: "Scheduled posts" })
    .locator("> li");
  const number = (n: number) => posts.filter({ hasText: `Post number ${n}.` });
  await expect(posts.first()).toBeVisible();

  await page.goto(`/queue?post=${rowId(0, 95)}`);
  await expect(number(95)).toBeFocused();
  await expect(number(95)).toBeInViewport();
  await expect(number(95)).toHaveAttribute("aria-posinset", "96");

  // Without a time while the queue is paused, its posts are the last. Not
  // the row that the address named: the one that the person went to, which
  // stays open.
  const whole = number(60).getByRole("button", { name: /^What goes out/ });
  await whole.click();
  await number(60).focus();
  await page.keyboard.press("p");
  await expect(number(60)).toHaveAttribute("aria-posinset", "361");
  await expect(number(60)).toBeFocused();
  await expect(whole).toHaveAttribute("aria-expanded", "true");
  // Not with all of the 300 that are in between.
  expect(await posts.count()).toBeLessThan(250);
});

test('the list of drafts begins with the ones edited last, its keys go on where "Show more" led, and Escape leads from a draft further down to its row', async ({
  page,
  ownEmail,
  isMobile,
}) => {
  test.skip(isMobile, "The editor of a phone leads back to the list itself.");
  await neverNear(page);
  const add = await serverSaysMore(page);
  await signIn(page, ownEmail);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Drafts");
  await add(range(300).flatMap((n) => postRows(n, "draft")));

  const rows = page
    .getByRole("list", { name: "Drafts" })
    .locator("[data-draft]");
  await expect(rows.first()).toContainText("Post number 299.");
  await expect(rows).toHaveCount(step);

  await page
    .getByRole("button", { name: "Show more of the 300 drafts" })
    .click();
  await expect(rows.nth(step)).toBeFocused();
  // No draft is open yet: the next is the one after this row.
  await page.keyboard.press("j");
  await expect(rows.nth(step + 1)).toBeFocused();
  await expect(rows.nth(step + 1)).toHaveAttribute("aria-current", "page");

  await page.goto(`/?draft=${rowId(0, 20)}`);
  const field = page
    .getByRole("region", { name: "Draft" })
    .getByRole("textbox");
  await expect(field.first()).toHaveValue("Post number 20.");
  await expect(rows.first()).toBeVisible();
  await expect(rows).toHaveCount(step);
  await field.first().focus();
  await page.keyboard.press("Escape");
  await expect(rows.filter({ hasText: "Post number 20." })).toBeFocused();
});
