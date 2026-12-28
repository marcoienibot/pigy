import {
  armFault,
  backToList,
  channelChoice,
  channelRows,
  chooseChannel,
  connectionOf,
  connectSimulated,
  connectSimulatedBluesky,
  connectSimulatedLinkedIn,
  connectSimulatedThreads,
  counterOf,
  customizeOffer,
  deliveryTo,
  draftRow,
  draftRows,
  editor,
  expectSync,
  expectWorkspace,
  feedOf,
  grace,
  graceOnBluesky,
  graceOnLinkedIn,
  graceOnThreads,
  openScreen,
  overflowOf,
  publishDraft,
  publishPanel,
  sandboxServer,
  sentPost,
  workspaceSwitch,
  writeDraft,
} from "../app.ts";
import { expect, type Locator, type Page, signIn, test } from "../fixtures.ts";
import { connectInSandbox, workspacesOf } from "../sandbox.ts";

// Publishing from the app: the editor of a draft chooses where it goes and
// publishes it, the Sent screen follows each delivery, and the simulator of
// the sandbox shows where a post went and makes the next one fail.
//
// Every sandbox has the same simulated accounts and the tests run at the
// same time, so each test is somebody of its own, in a sandbox of their
// own: `ownPage`. The Worker tests cover what the pipeline does on every
// path. These are about what a person sees of it, with the built Worker
// behind the page.

/** The heading of the screen that the page shows. */
function heading(page: Page) {
  return page.getByRole("heading", { level: 1 });
}

/** The notices of the app, which the notice library lists. */
function notice(page: Page, text: string) {
  return page.getByRole("listitem").filter({ hasText: text });
}

const ada = `@ada@${sandboxServer}`;

test("a draft goes out to a simulated account, shows on Sent with where it went, and is in the feed of the account", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  const text = "Hello from the composer";

  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill(text);
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  // Nothing is chosen yet, and the editor says what is missing.
  await expect(publish).toBeDisabled();
  await expect(publishPanel(page).getByRole("status")).toHaveText(
    "Choose where to publish.",
  );
  await channelChoice(page, grace).click();
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await publish.click();

  // The draft has gone out of the drafts, and a notice leads to it.
  await expect(editor(page)).toHaveCount(0);
  await expect(draftRow(page, text)).toHaveCount(0);
  await notice(page, `Publishing to ${grace}`)
    .getByRole("button", { name: "View" })
    .click();

  await expect(heading(page)).toHaveText("Sent");
  const post = sentPost(page, text);
  // The post that the notice named is the one that the keyboard is on.
  await expect(post).toBeFocused();
  const delivery = deliveryTo(post, grace);
  // As the server reports it: waiting, sending, then sent.
  await expect(delivery).toContainText("Sent");
  // Whenever that was: the delivery can take more than a minute on a
  // machine under load.
  await expect(post).toContainText(/Published (just now|\d+m ago)/);
  expect(await overflowOf(page)).toBe(0);

  // A simulated post has no address that a browser could open: the link
  // leads to it in the feed of the account, which shows it as the one
  // that was asked for.
  await delivery
    .getByRole("link", { name: "See it in the simulated feed" })
    .click();
  await expect(heading(page)).toHaveText("Simulator");
  const published = feedOf(page, grace)
    .getByRole("article")
    .filter({ hasText: text });
  await expect(published).toHaveAttribute("aria-current", "true");
  await expect(published).toBeFocused();
  expect(await overflowOf(page)).toBe(0);
});

test("the editor leads to connecting an account, and does not publish what a chosen account would refuse", async ({
  ownPage: page,
  isMobile,
}) => {
  // One character over the 500 of the simulated server.
  const tooLong = `${"Long ".repeat(100)}!`;
  await writeDraft(page, isMobile, tooLong);
  await draftRow(page, "Long Long").click();

  // Without an account, the editor leads to connecting one, with the
  // form of the simulated server open.
  await publishPanel(page)
    .getByRole("link", { name: "Connect a simulated account" })
    .click();
  await page
    .getByRole("dialog", { name: "Connect a Mastodon account" })
    .getByRole("button", { name: "Continue to Mastodon" })
    .click();
  await page.getByRole("button", { name: grace }).click();
  await expect(channelRows(page).filter({ hasText: grace })).toBeVisible();

  await openScreen(page, "Drafts");
  await draftRow(page, "Long Long").click();
  await channelChoice(page, grace).click();
  // Counted the way Mastodon counts, against the limits that the server
  // gave the account, and said next to the choice.
  await expect(publishPanel(page)).toContainText(
    `Mastodon would refuse this for ${grace}: The post is 501 characters long. The limit is 500.`,
  );
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  await expect(publish).toBeDisabled();

  // One character less, and the post can go: with the keys, from the text.
  await editor(page).press("End");
  await editor(page).press("Backspace");
  await expect(publish).toBeEnabled();
  await editor(page).press("ControlOrMeta+Enter");
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Sent");
  await expect(deliveryTo(sentPost(page, "Long Long"), grace)).toContainText(
    "Sent",
  );
});

/** How many pixels of the height of an element are on screen. */
const heightInSight = (element: Locator) =>
  element.evaluate(
    (node) =>
      new Promise<number>((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(entry?.intersectionRect.height ?? 0);
        });
        observer.observe(node);
      }),
  );

/** How many pixels of `handle` are cut off where `choice` shows it. */
async function cutOff(choice: Locator, handle: string): Promise<number> {
  const shown = choice.getByText(handle);
  await expect(shown).toBeVisible();
  return shown.evaluate(
    ({ scrollWidth, clientWidth }) => scrollWidth - clientWidth,
  );
}

/** What the setting of the browser for the size of texts does to a page. */
const setTextSize = (page: Page, size: string) =>
  page.evaluate((fontSize) => {
    document.documentElement.style.fontSize = fontSize;
  }, size);

test("in the editor, accounts of one person are told apart by the mark of their network, the one that the Channels screen shows next to its name", async ({
  ownPage: page,
  isMobile,
}) => {
  // Four accounts go through their consent pages.
  test.slow();
  // The narrowest phone that the app is made for.
  if (isMobile) await page.setViewportSize({ width: 360, height: 740 });
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await connectSimulatedThreads(page, graceOnThreads);

  // The shape of the one mark in `place`. Nothing else says to the eye
  // which network an account is on where its name is for screen readers.
  const markIn = async (place: Locator) => {
    const mark = place.locator("[data-network-mark] path");
    await expect(mark).toBeVisible();
    return mark.getAttribute("d");
  };
  await page.getByRole("button", { name: "Connect account" }).click();
  const networks = page.getByRole("list", { name: "Networks" });
  const accounts = [
    { network: "Mastodon", handle: grace },
    { network: "Bluesky", handle: graceOnBluesky },
    { network: "LinkedIn", handle: graceOnLinkedIn },
    { network: "Threads", handle: graceOnThreads },
  ];
  const marks = new Map<string, string | null>();
  for (const { network, handle } of accounts) {
    marks.set(
      handle,
      await markIn(networks.getByRole("button", { name: network })),
    );
  }
  expect(new Set(marks.values()).size).toBe(accounts.length);
  await page.keyboard.press("Escape");

  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("To all of them");
  for (const { network, handle } of accounts) {
    const choice = channelChoice(page, handle);
    await choice.click();
    await expect(choice).toHaveAttribute("aria-pressed", "true");
    expect(await markIn(choice)).toBe(marks.get(handle));
    // Offered once the account is chosen.
    const customize = await customizeOffer(page, handle);
    await expect(customize).toHaveAccessibleName(`${handle} on ${network}`);
    expect(await markIn(customize)).toBe(marks.get(handle));
    // The menu gives the keyboard back when nothing is chosen from it.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Customize…" }),
    ).toBeFocused();
  }
  expect(await overflowOf(page)).toBe(0);
});

test("on a phone with four accounts the editor keeps the text, every account and every button in sight in what the keyboard leaves of the window, and Tab in what is on screen", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(!isMobile, "The editor covers the screen on a phone alone");
  // Four accounts go through their consent pages.
  test.slow();
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await connectSimulatedThreads(page, graceOnThreads);
  const handles = [grace, graceOnBluesky, graceOnLinkedIn, graceOnThreads];

  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  // Too long for Bluesky, so that there is more to say than there is room.
  await editor(page).fill("a".repeat(301));
  for (const handle of handles) await chooseChannel(page, handle);
  const panel = publishPanel(page);
  const buttons = ["Add to queue", "More ways to queue", "Schedule…"].map(
    (name) => panel.getByRole("button", { name }),
  );
  buttons.push(panel.getByRole("button", { name: "Publish now" }));
  const refusal = panel.getByText("Bluesky would refuse this");

  for (const text of ["a".repeat(301), "Short"]) {
    await editor(page).fill(text);
    await expect(refusal).toHaveCount(text === "Short" ? 0 : 1);
    for (const [width, height] of [
      [390, 460],
      [360, 420],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const button of buttons) {
        await expect(button).toBeInViewport({ ratio: 1 });
      }
      for (const handle of handles) {
        await expect(channelChoice(page, handle)).toBeInViewport({ ratio: 1 });
      }
      // Four lines of the text at least, under one line of offers.
      const [field, offers, top] = await Promise.all([
        editor(page).boundingBox(),
        page.getByRole("button", { name: "Customize…" }).boundingBox(),
        panel.boundingBox(),
      ]);
      if (!field || !offers || !top) throw new Error("Not on the page");
      expect(offers.y + offers.height).toBeLessThan(field.y);
      expect(top.y - field.y).toBeGreaterThan(100);
      expect(await overflowOf(page)).toBe(0);
      // Nor does anything scroll that is not meant to.
      const tooHigh = await page.evaluate(
        () => document.documentElement.scrollHeight - window.innerHeight,
      );
      expect(tooHigh).toBe(0);
    }
  }
  // What an account refuses is marked at the account, and said in full
  // where the panel scrolls.
  await editor(page).fill("a".repeat(301));
  // A phone with everything at 200 %: not all of it at once has room, and
  // all of it can be scrolled to.
  await page.setViewportSize({ width: 195, height: 422 });
  for (const reached of [
    ...handles.map((handle) => channelChoice(page, handle)),
    refusal,
    ...buttons,
    // Back up from the last button.
    channelChoice(page, grace),
  ]) {
    await reached.scrollIntoViewIfNeeded();
    // The refusal has more lines than there is room for at once.
    await expect(reached).toBeInViewport({
      ratio: reached === refusal ? 0 : 1,
    });
  }
  expect(await overflowOf(page)).toBe(0);
  await page.setViewportSize({ width: 360, height: 420 });
  await refusal.scrollIntoViewIfNeeded();
  await expect(refusal).toBeInViewport();
  // Held sideways, the keyboard leaves less than the text and the panel
  // need together. The line that is typed is in sight, and the rest
  // scrolls.
  for (const height of [170, 122]) {
    await page.setViewportSize({ width: 740, height });
    await editor(page).press("ControlOrMeta+End");
    await editor(page).pressSequentially("ab");
    // A line is 26 pixels high.
    expect(await heightInSight(editor(page))).toBeGreaterThanOrEqual(26);
    await buttons[3]?.scrollIntoViewIfNeeded();
    for (const button of buttons) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
  }
  await page.setViewportSize({ width: 360, height: 420 });
  // With larger text alone, two in a row would show three letters of a
  // handle, or none. The accounts are one below the other then, in full.
  for (const size of ["120%", "200%"]) {
    await setTextSize(page, size);
    for (const handle of handles) {
      expect(await cutOff(channelChoice(page, handle), handle)).toBe(0);
    }
    expect(await overflowOf(page)).toBe(0);
  }
  await setTextSize(page, "");

  // Around the page once with the keyboard. What the editor covers is not
  // on the way: the header of the screen and the bar under it.
  await editor(page).fill("Short");
  await editor(page).focus();
  const names: string[] = [];
  for (let step = 0; step < 40; step += 1) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return null;
      const covered = !element.closest("[data-editor]");
      return `${covered ? "covered: " : ""}${element.getAttribute("aria-label") ?? element.textContent}`;
    });
    if (at !== null) names.push(at);
    if (at === "Draft text") break;
  }
  expect(names.filter((name) => name.startsWith("covered: "))).toEqual([]);
  // It went all the way around.
  expect(names.some((name) => name.startsWith("Publish now"))).toBe(true);
  expect(names).toContain("Back to drafts");
  expect(names.at(-1)).toBe("Draft text");
  // Nor for a screen reader, until the list is back.
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(0);
  await backToList(page, isMobile);
  await expect(heading(page)).toHaveText("Drafts");
});

test("a long handle does not widen the page of a phone, neither in the offers to customize nor in full, as two are shown that would be cut to the same", async ({
  page,
  ownEmail,
  isMobile,
}) => {
  test.skip(!isMobile, "On a desktop there is room for it");
  // The accounts of a sandbox have short handles, so the test gives two
  // longer ones on their way to the page, which differ at their end.
  const long = "@grace.brewster.murray.hopper@social.mastodon.example";
  const other = "@grace.brewster.murray.hopper@social.mastodon.test";
  await page.routeWebSocket(/\/sync\//, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) =>
      socket.send(
        typeof message === "string"
          ? message
              .replaceAll(`"${grace}"`, `"${long}"`)
              .replaceAll(`"${ada}"`, `"${other}"`)
          : message,
      ),
    );
  });
  await page.setViewportSize({ width: 360, height: 740 });
  await signIn(page, ownEmail);
  const { sandbox } = await workspacesOf(page);
  await connectInSandbox(page, sandbox, grace);
  await connectInSandbox(page, sandbox, ada);

  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("To a long handle");
  await channelChoice(page, long).click();
  for (const handle of [long, other]) {
    expect(await cutOff(channelChoice(page, handle), handle)).toBe(0);
  }
  const customize = await customizeOffer(page, long);
  await expect(customize).toBeVisible();
  expect(await overflowOf(page)).toBe(0);
  await customize.click();
  await expect(
    page.getByRole("button", { name: `Text for ${long} on Mastodon` }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(await overflowOf(page)).toBe(0);
});

test("the time since a post was published goes on while nothing else on the Sent screen changes", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await publishDraft(page, "How long ago", grace);

  await page.clock.install();
  await openScreen(page, "Sent");
  const post = sentPost(page, "How long ago");
  // The last that the server says of the post for now: what is drawn anew
  // from here on is so because of the clock.
  await expect(deliveryTo(post, grace)).toContainText("Counted just now");
  await expect(post).toContainText("Published just now");
  await page.clock.fastForward("02:00");
  await expect(post).toContainText("Published 2m ago");
  await expect(deliveryTo(post, grace)).toContainText("Counted 2m ago");
});

test("⌘↵ in a menu is the menu's: it does not publish the draft that is open behind it", async ({
  ownPage: page,
  isMobile,
}) => {
  // On a phone the editor of a draft is over the header, where the switch
  // is: no menu can be opened over a draft there.
  test.skip(isMobile, "On a phone no menu is reached with a draft open");
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Not yet");
  await channelChoice(page, grace).click();
  // The draft could go out: the keys would publish it from the text.
  await expect(
    publishPanel(page).getByRole("button", { name: "Publish now" }),
  ).toBeEnabled();

  await workspaceSwitch(page).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  // The option of the workspace that is shown: choosing it changes nothing.
  await menu
    .getByRole("menuitemradio", { name: /^Sandbox/ })
    .press("ControlOrMeta+Enter");
  // The menu takes the keys for a click on its option, and closes. No key
  // is pressed to close it: the focus goes back to the page a moment
  // after, and a key would then be the page's, where Escape closes the
  // draft.
  await expect(menu).toBeHidden();
  await expectWorkspace(page, "Sandbox");

  // The draft is still a draft, and nothing was published. That is read
  // from the list and from Sent, not from the editor: whether the draft
  // is still open is the menu's business, and would not be if the option
  // were the other workspace's.
  await expect(notice(page, "Publishing to")).toHaveCount(0);
  await expect(draftRow(page, "Not yet")).toBeVisible();
  await openScreen(page, "Sent");
  await expect(page.getByText("Nothing sent yet")).toBeVisible();
});

test("a draft that is deleted comes back with the accounts that it was to go to, by the notice and by the keys", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Going to Grace");
  await channelChoice(page, grace).click();
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(draftRow(page, "Going to Grace")).toHaveCount(0);
  await notice(page, "Draft deleted")
    .getByRole("button", { name: "Undo" })
    .click();
  // A new draft with the text, which goes where the deleted one went.
  await expect(editor(page)).toHaveValue("Going to Grace");
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // And the same with the keys, which are not for the text of a draft:
  // from the list.
  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(draftRow(page, "Going to Grace")).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor(page)).toHaveValue("Going to Grace");
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await backToList(page, isMobile);
  await expect(draftRow(page, "Going to Grace")).toHaveCount(1);
});

test("a fault that is for good fails the post and the account, which goes out once it is connected again and tried again", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await armFault(page, "Mastodon", "Access taken back");

  await openScreen(page, "Drafts");
  await publishDraft(page, "Locked out", grace);
  await openScreen(page, "Sent");
  const delivery = deliveryTo(sentPost(page, "Locked out"), grace);
  await expect(delivery).toContainText("Failed");
  await expect(delivery).toContainText(
    `${sandboxServer} no longer accepts the access that pigy was given to this account.`,
  );
  // It would fail again at once: what is offered is to connect again.
  await expect(delivery.getByRole("button", { name: /^Retry/ })).toHaveCount(0);

  // The fault has struck, and is armed no more. The feed says of the
  // account what the list of channels says.
  await openScreen(page, "Simulator");
  await expect(feedOf(page, grace)).toContainText("Needs reconnecting");
  await page.getByRole("link", { name: "Failures" }).click();
  await expect(page.getByText("Nothing is armed")).toBeVisible();
  // The account says so where it is listed, and where it is chosen.
  await openScreen(page, "Channels");
  await expect(channelRows(page).filter({ hasText: grace })).toContainText(
    "Needs reconnecting",
  );
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Next");
  await expect(channelChoice(page, grace)).toBeDisabled();
  await expect(publishPanel(page)).toContainText(
    `${grace} has to be connected again before pigy can post to it.`,
  );
  await backToList(page, isMobile);

  // From the failed delivery to connecting the account again, and back.
  await openScreen(page, "Sent");
  await delivery.getByRole("link", { name: `Reconnect ${grace}` }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Continue to Mastodon" })
    .click();
  await page.getByRole("button", { name: grace }).click();
  await expect(channelRows(page).filter({ hasText: grace })).toContainText(
    "Connected",
  );
  await openScreen(page, "Sent");
  await delivery.getByRole("button", { name: `Retry ${grace}` }).click();
  await expect(delivery).toContainText("Sent");

  // Posted once: the request that was refused posted nothing.
  await delivery
    .getByRole("link", { name: "See it in the simulated feed" })
    .click();
  await expect(
    feedOf(page, grace).getByRole("article").filter({ hasText: "Locked out" }),
  ).toHaveCount(1);
});

test("a lost answer makes pigy wait as long as it would for real, and then find the post instead of posting it twice", async ({
  ownPage: page,
}) => {
  // The workflow waits a minute before it looks: the server's clock, which
  // the test cannot move. This is the one test that waits it out, because
  // it is what only the built Worker shows: that the wait of a workflow
  // ends in the runtime as it is deployed, and the delivery goes on.
  test.setTimeout(180_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await armFault(page, "Mastodon", "Lost answer");
  // The panel says what is about to happen.
  await expect(page.getByText("a minute at least")).toBeVisible();

  await openScreen(page, "Drafts");
  await publishDraft(page, "Answer lost", grace);
  await openScreen(page, "Sent");
  const delivery = deliveryTo(sentPost(page, "Answer lost"), grace);
  await expect(delivery).toContainText("Sending");

  // The network did what it was asked: the post is there, though pigy
  // has not heard so.
  await openScreen(page, "Simulator");
  const posted = feedOf(page, grace)
    .getByRole("article")
    .filter({ hasText: "Answer lost" });
  // Nobody refreshes: nothing of the workspace changes when the answer is
  // lost, so the feeds look by themselves while a delivery is under way.
  await expect(posted).toHaveCount(1, { timeout: 15_000 });

  await openScreen(page, "Sent");
  await expect(delivery).toContainText("Sending");
  // A minute from the lost answer, and some time to look.
  await expect(delivery).toContainText("Sent", { timeout: 120_000 });
  await openScreen(page, "Simulator");
  await expect(posted).toHaveCount(1);
});

test("a new draft begins with the accounts that the person last posted to on the device, and no draft that is there gets or loses one", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  // Two accounts and a second device come first, which is most of the time
  // that other tests have for all they do.
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  const newDraft = page.getByRole("button", { name: "New draft" });
  const chosenOn = (device: Page) =>
    publishPanel(device).getByRole("button", { pressed: true });

  // Another device has an empty draft open that goes to Bluesky alone, and
  // loses its connection: nobody hears of what is written there.
  const other = await otherDevice();
  const connection = await connectionOf(other);
  // Only sockets opened from here on go through the connection.
  await other.reload();
  await other.getByRole("button", { name: "New draft" }).click();
  await chooseChannel(other, graceOnBluesky);
  await expectSync(other, "Synced");
  await expect(draftRows(page)).toHaveCount(1);
  await connection.cut();
  await editor(other).fill("For Bluesky alone");

  // On this device nobody has posted yet, so a new draft goes nowhere. It
  // is not the one of the other device, which has an account.
  await newDraft.click();
  await expect(chosenOn(page)).toHaveCount(0);
  await editor(page).fill("To both accounts");
  await chooseChannel(page, grace);
  await chooseChannel(page, graceOnBluesky);
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);

  await newDraft.click();
  await expect(chosenOn(page)).toHaveCount(2);
  // The keyboard is in the text, from where the keys publish: who hears
  // the screen is told there where the draft goes.
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveAccessibleDescription(
    `The post goes to ${grace} on Mastodon and ${graceOnBluesky} on Bluesky.`,
  );

  // Pressed again, it opens the same draft. After another choice by hand it
  // makes another, and the choice stays with the first.
  const rows = async (count: number) => {
    await backToList(page, isMobile);
    await expect(draftRows(page)).toHaveCount(count);
  };
  await rows(2);
  await newDraft.click();
  await rows(2);
  await newDraft.click();
  await channelChoice(page, graceOnBluesky).click();
  await expect(chosenOn(page)).toHaveCount(1);
  const byHand = page.url();
  await rows(2);
  await newDraft.click();
  await expect(chosenOn(page)).toHaveCount(2);
  await rows(3);
  await page.goto(byHand);
  await expect(chosenOn(page)).toHaveCount(1);
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Nor has the draft of the other device been given an account.
  await connection.restore();
  await expectSync(other, "Synced");
  await expect(editor(other)).toHaveValue("For Bluesky alone");
  await expect(chosenOn(other)).toHaveCount(1);
  await expect(channelChoice(other, graceOnBluesky)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("a post that is published offline goes out when the device is back, and says so meanwhile", async ({
  page,
  ownEmail,
}) => {
  const connection = await connectionOf(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Written on a train");
  await channelChoice(page, grace).click();

  await connection.cut();
  // With the count of what waits to be sent, which can be the choice.
  await expectSync(page, /Offline/);
  await expect(publishPanel(page).getByRole("status")).toHaveText(
    "You are offline. What you publish now goes out when this device is back online.",
  );
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(
    notice(page, `Publishing to ${grace} when this device is back online`),
  ).toBeVisible();

  await openScreen(page, "Sent");
  await expect(page.getByRole("main").getByRole("status")).toContainText(
    "You are offline.",
  );
  const post = sentPost(page, "Written on a train");
  await expect(deliveryTo(post, grace)).toContainText("Waiting");
  // A post that is on its way cannot be deleted: the server would refuse.
  await expect(post.getByRole("button", { name: "Delete post" })).toHaveCount(
    0,
  );

  await connection.restore();
  await expect(deliveryTo(post, grace)).toContainText("Sent");

  // Once it has gone out, pigy can forget it, here with the keys: ↓ goes
  // to the post and ⌫ asks to delete it. The network keeps it.
  await expect(post.getByRole("button", { name: "Delete post" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(post).toBeFocused();
  await page.keyboard.press("Backspace");
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText("What it published stays");
  await question.getByRole("button", { name: "Delete" }).click();
  await expect(post).toHaveCount(0);
  await expect(page.getByText("Nothing sent yet")).toBeVisible();
  await openScreen(page, "Simulator");
  await expect(
    feedOf(page, grace)
      .getByRole("article")
      .filter({ hasText: "Written on a train" }),
  ).toHaveCount(1);
});

test("a post that is published offline stays a draft when another device has given it an account meanwhile, and the notice leads to it", async ({
  page,
  ownEmail,
  otherDevice,
}) => {
  // Two accounts and a second device come first.
  test.setTimeout(60_000);
  const connection = await connectionOf(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  // An empty draft for one account, which both devices have.
  await page.getByRole("button", { name: "New draft" }).click();
  await chooseChannel(page, grace);
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await draftRows(other).click();

  await connection.cut();
  await editor(page).fill("For colleagues alone");
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  const promise = notice(page, `Publishing to ${grace}`);
  // With the pointer on it, a notice does not go by itself.
  await promise.hover();

  await chooseChannel(other, graceOnBluesky);
  await expectSync(other, "Synced");
  await connection.restore();

  const refused = notice(page, "A post was not published");
  await expect(refused).toContainText(
    "It was changed elsewhere before pigy got to it.",
  );
  // The one that promised to publish it has gone, and so has the post.
  await expect(promise).toHaveCount(0);
  await openScreen(page, "Sent");
  await expect(sentPost(page, "For colleagues alone")).toHaveCount(0);

  await refused.getByRole("button", { name: "Open" }).click();
  await expect(refused).toHaveCount(0);
  await expect(editor(page)).toHaveValue("For colleagues alone");
  // The button has left the page with the keyboard on it.
  await expect(editor(page)).toBeFocused();
  await expect(
    publishPanel(page).getByRole("button", { pressed: true }),
  ).toHaveCount(2);
  // The other device has the text now, and nothing has gone out.
  await expect(editor(other)).toHaveValue("For colleagues alone");

  // Seen as it is now, it goes out, to both.
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await openScreen(page, "Sent");
  const post = sentPost(page, "For colleagues alone");
  for (const handle of [grace, graceOnBluesky]) {
    await expect(deliveryTo(post, handle)).toContainText("Sent");
  }
});

test("a delivery whose end nobody knows asks the person to look at the account before trying again", async ({
  page,
  ownEmail,
}) => {
  // The simulated Mastodon never leaves a delivery uncertain: the pipeline
  // does when a run stops without a word, which the Worker tests cover. So
  // the test changes what the server says about the delivery on its way
  // to the page.
  await page.routeWebSocket(/\/sync\//, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") return socket.send(message);
      const patch = JSON.parse(message);
      for (const change of patch.changes ?? []) {
        if (change.op !== "put") continue;
        if (change.table === "post_target" && change.row.status === "sent") {
          Object.assign(change.row, {
            status: "uncertain",
            // What the Worker says of a delivery whose run stopped
            // without a word.
            error:
              "Something went wrong in pigy while this was being sent, and it cannot tell how far it got. Look at the account before you try again.",
            sentAt: null,
            disconnected: false,
          });
        }
        if (change.table === "post" && change.row.status === "sent") {
          change.row.status = "error";
        }
      }
      socket.send(JSON.stringify(patch));
    });
  });
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await publishDraft(page, "Maybe there", grace);

  await openScreen(page, "Sent");
  const delivery = deliveryTo(sentPost(page, "Maybe there"), grace);
  await expect(delivery).toContainText("Unknown");
  await expect(delivery).toContainText(
    "Look at the account before you try again.",
  );
  await expect(delivery).toContainText(
    "If the post is there, do not try again, or it is posted twice.",
  );
  await expect(
    delivery.getByRole("button", { name: `Retry ${grace}` }),
  ).toBeVisible();

  // The account is a link away: its feed, brought into view.
  await delivery
    .getByRole("link", { name: `Look at ${grace} in the simulated feed` })
    .click();
  await expect(feedOf(page, grace)).toHaveAttribute("aria-current", "true");
  await expect(feedOf(page, grace)).toBeFocused();
  await expect(feedOf(page, grace)).toContainText("Maybe there");
});

test("a post goes out to a simulated LinkedIn account, and one whose answer is lost is unknown at once: pigy cannot look there, and takes the post that LinkedIn names when it is tried again", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await openScreen(page, "Drafts");
  await publishDraft(page, "Hello LinkedIn (from pigy)", graceOnLinkedIn);

  await openScreen(page, "Sent");
  const sent = deliveryTo(
    sentPost(page, "Hello LinkedIn (from pigy)"),
    graceOnLinkedIn,
  );
  await expect(sent).toContainText("Sent");
  await sent
    .getByRole("link", { name: "See it in the simulated feed" })
    .click();
  // As it was written, with the characters that LinkedIn reserves.
  await expect(feedOf(page, graceOnLinkedIn)).toContainText(
    "Hello LinkedIn (from pigy)",
  );

  // The panel says what this fault does on LinkedIn, which is not what it
  // does on a network where pigy can look, and that nothing waits.
  await page.getByRole("link", { name: "Failures" }).click();
  await page.getByRole("radio", { name: "LinkedIn" }).check();
  await expect(
    page.getByRole("radio", { name: "Lost answer", exact: true }),
  ).toHaveAccessibleDescription(
    /the post is there and pigy cannot know: it does not try again, and asks you to look/,
  );
  await armFault(page, "LinkedIn", "Lost answer");
  await expect(page.getByText("pigy waits as long as it would")).toHaveCount(0);

  await openScreen(page, "Drafts");
  await publishDraft(page, "Did it arrive", graceOnLinkedIn);
  await openScreen(page, "Sent");
  const unknown = deliveryTo(sentPost(page, "Did it arrive"), graceOnLinkedIn);
  // At once: no wait of a minute, as for a network that is tried again.
  // The workflow still takes its steps, which a machine under load is
  // slow at.
  await expect(unknown).toContainText("Unknown", { timeout: 20_000 });
  await expect(unknown).toContainText(
    "LinkedIn did not answer, so pigy cannot tell whether the post is on LinkedIn",
  );
  // Said once: what stands under the reason adds what to do about it,
  // and does not say the reason again in other words.
  await expect(unknown).toContainText(
    "If the post is there, do not try again, or it may be posted twice.",
  );
  expect(
    ((await unknown.textContent()) ?? "").match(/no way to look/g),
  ).toHaveLength(1);
  // Nothing is known to have failed, and nothing to be published: the
  // post is headed as what it is.
  const heading = sentPost(page, "Did it arrive").locator(":scope > p");
  await expect(heading).toContainText("Unknown");
  await expect(heading).toContainText(/Tried (just now|\d+m ago)/);
  await expect(heading).not.toContainText("Failed");
  await expect(heading).not.toContainText("Published");

  // The person looks: the post is there.
  await unknown
    .getByRole("link", {
      name: `Look at ${graceOnLinkedIn} in the simulated feed`,
    })
    .click();
  const arrived = feedOf(page, graceOnLinkedIn)
    .getByRole("article")
    .filter({ hasText: "Did it arrive" });
  await expect(arrived).toHaveCount(1);

  // They try again all the same, within the minutes in which LinkedIn
  // refuses the same text and names the post that it has. That post is
  // the delivery's then, and there is no second one.
  await openScreen(page, "Sent");
  await unknown
    .getByRole("button", { name: `Retry ${graceOnLinkedIn}` })
    .click();
  // The button is gone, and the keyboard is with the post.
  await expect(sentPost(page, "Did it arrive")).toBeFocused();
  await expect(unknown).toContainText("Sent", { timeout: 20_000 });
  await unknown
    .getByRole("link", { name: "See it in the simulated feed" })
    .click();
  await expect(arrived).toHaveCount(1);
});

test("a post goes out to a simulated Threads account, which makes it in two steps, and one whose access was taken back fails and asks for the account to be connected again", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulatedThreads(page, graceOnThreads);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Hello Threads 👋 from pigy");
  await channelChoice(page, graceOnThreads).click();
  // The counter is Threads' own: its limit, and its way of counting, in
  // which the hand is the four bytes that it takes and not one character.
  await expect(counterOf(editor(page), "Threads")).toHaveText(
    /^Threads 28\/500/,
  );
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  // A draft that is published is a draft no more: the editor closes.
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Sent");
  const sent = deliveryTo(
    sentPost(page, "Hello Threads 👋 from pigy"),
    graceOnThreads,
  );
  // The workflow takes two steps for a post there, and a machine under
  // load is slow at each.
  await expect(sent).toContainText("Sent", { timeout: 20_000 });
  await sent
    .getByRole("link", { name: "See it in the simulated feed" })
    .click();
  await expect(feedOf(page, graceOnThreads)).toContainText(
    "Hello Threads 👋 from pigy",
  );

  // The panel offers what only Threads has, in words: a post that it
  // takes long to prepare.
  await page.getByRole("link", { name: "Failures" }).click();
  await page.getByRole("radio", { name: "Threads" }).check();
  await expect(
    page.getByRole("radio", { name: "Slow to prepare", exact: true }),
  ).toHaveAccessibleDescription(/half a minute to prepare it/);
  // A failure that ends a delivery at once: the access is taken back
  // when Threads is asked to publish.
  await armFault(page, "Threads", "Access taken back");

  await openScreen(page, "Drafts");
  await publishDraft(page, "Not this one", graceOnThreads);
  await openScreen(page, "Sent");
  const failed = deliveryTo(sentPost(page, "Not this one"), graceOnThreads);
  await expect(failed).toContainText("Failed", { timeout: 20_000 });
  await expect(failed).toContainText(
    "Threads no longer accepts the access that pigy was given to this account",
  );
  // The channel says what it needs, where the person is.
  await expect(
    failed.getByRole("link", { name: `Reconnect ${graceOnThreads}` }),
  ).toBeVisible();
  // And nothing was published. The feed is on screen first, with the
  // post from before: a feed that has not arrived has no post either.
  await openScreen(page, "Simulator");
  await expect(feedOf(page, graceOnThreads)).toContainText(
    "Hello Threads 👋 from pigy",
  );
  await expect(feedOf(page, graceOnThreads)).not.toContainText("Not this one");
});
