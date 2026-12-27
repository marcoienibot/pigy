import {
  backToList,
  channelChoice,
  channelRows,
  connectionOf,
  connectSimulated,
  connectSimulatedBluesky,
  connectSimulatedLinkedIn,
  counterOf,
  deliveryTo,
  draftRow,
  draftRows,
  editor,
  expectSync,
  feedOf,
  grace,
  graceOnBluesky,
  graceOnLinkedIn,
  openScreen,
  overflowOf,
  partField,
  partTexts,
  publishPanel,
  sentPost,
  wholeCounterOf,
  writeDraft,
} from "../app.ts";
import { expect, type Page, signIn, test } from "../fixtures.ts";
import { file, png } from "../images.ts";

// The editor of a thread: the parts of a draft, how long each is for the
// accounts that get it, and the text that one account gets in place of the
// post's. Each test is somebody of its own, in a sandbox of their own:
// `ownPage`.

/** The notices of the app, which the notice library lists. */
function notice(page: Page, text: string) {
  return page.getByRole("listitem").filter({ hasText: text });
}

/** The editor of the draft that is open. */
function draftEditor(page: Page) {
  return page.getByRole("region", { name: "Draft" });
}

/** Opens a new draft and writes a thread into it, one part per text. */
async function writeThread(page: Page, ...texts: string[]): Promise<void> {
  const [first = "", ...more] = texts;
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill(first);
  for (const [index, text] of more.entries()) {
    // After the last part, which is the one before this one.
    await draftEditor(page)
      .getByRole("button", {
        name: index === 0 ? "Add a part" : `Add a part after part ${index + 1}`,
      })
      .click();
    await partField(page, index + 2).fill(text);
  }
}

test("a thread is written part by part, with the keys and the buttons, reordered, and listed as a thread", async ({
  ownPage: page,
  isMobile,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("One");

  // The button under the text adds a part below and takes the keyboard
  // there.
  await draftEditor(page).getByRole("button", { name: "Add a part" }).click();
  await expect(partField(page, 2)).toBeFocused();
  await page.keyboard.type("Three");
  // And so do the keys, from the text of a part.
  await partField(page, 2).press("ControlOrMeta+Shift+Enter");
  await expect(partField(page, 3)).toBeFocused();
  await page.keyboard.type("Two");
  expect(await partTexts(page)).toEqual(["One", "Three", "Two"]);
  await expect(draftEditor(page)).toContainText("Thread of 3 parts");

  // The keys that add a part do not publish, which the same keys without
  // Shift do: the draft is still open, and nothing says that it went out.
  await expect(notice(page, "Publishing")).toHaveCount(0);

  // A part moves up, past the one before it.
  await draftEditor(page)
    .getByRole("button", { name: "Move part 3 up" })
    .click();
  expect(await partTexts(page)).toEqual(["One", "Two", "Three"]);
  // And down again, to the end, where its button has nothing left to do:
  // the keyboard is in the text of the part that moved.
  await draftEditor(page)
    .getByRole("button", { name: "Move part 2 down" })
    .click();
  expect(await partTexts(page)).toEqual(["One", "Three", "Two"]);
  await expect(partField(page, 3)).toBeFocused();
  await draftEditor(page)
    .getByRole("button", { name: "Move part 2 down" })
    .click();
  expect(await partTexts(page)).toEqual(["One", "Two", "Three"]);

  // ↑ at the very beginning of a part goes to the end of the part before,
  // and ↓ at the very end to the beginning of the next.
  await partField(page, 2).focus();
  await partField(page, 2).press("ControlOrMeta+Home");
  await partField(page, 2).press("ArrowUp");
  await expect(partField(page, 1)).toBeFocused();
  // Typing shows where the caret is: at the end.
  await page.keyboard.type("!");
  await expect(partField(page, 1)).toHaveValue("One!");
  await partField(page, 1).press("ArrowDown");
  await expect(partField(page, 2)).toBeFocused();
  await page.keyboard.type(">");
  await expect(partField(page, 2)).toHaveValue(">Two");

  // ⌫ in a part that is empty removes the part, and the keyboard is at the
  // end of the part before.
  await partField(page, 3).press("ControlOrMeta+Shift+Enter");
  await expect(partField(page, 4)).toBeFocused();
  await partField(page, 4).press("Backspace");
  await expect(partField(page, 4)).toHaveCount(0);
  await expect(partField(page, 3)).toBeFocused();
  expect(await partTexts(page)).toEqual(["One!", ">Two", "Three"]);
  // No page is wider than its window, with the buttons of three parts.
  expect(await overflowOf(page)).toBe(0);

  // A part that has text is removed with its button, and can be brought
  // back, to where it was.
  await draftEditor(page)
    .getByRole("button", { name: "Remove part 2" })
    .click();
  expect(await partTexts(page)).toEqual(["One!", "Three"]);
  await notice(page, "Part removed")
    .getByRole("button", { name: "Undo" })
    .click();
  expect(await partTexts(page)).toEqual(["One!", ">Two", "Three"]);

  // The list shows the draft as a thread.
  await backToList(page, isMobile);
  await expect(draftRow(page, "One!")).toContainText("3 parts");

  // All of it was saved as it was done: the thread is there, in its
  // order, after the page was loaded again.
  await expectSync(page, "Synced");
  await page.reload();
  await draftRow(page, "One!").click();
  await expect(partField(page, 3)).toHaveValue("Three");
  expect(await partTexts(page)).toEqual(["One!", ">Two", "Three"]);
});

test("each part is counted the way the network of each chosen account counts, and says so near the limit and over it", async ({
  ownPage: page,
  isMobile,
}) => {
  // Two accounts are connected first, each through its consent page,
  // which is most of the time that other tests have for all they do.
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  // A link, which Mastodon counts as 23 characters however long it is,
  // and Bluesky as what it is.
  const link = `https://example.com/${"x".repeat(40)}`;
  await editor(page).fill(`See ${link}`);

  // With no account chosen there is no network to count for: the count is
  // a person's.
  await expect(draftEditor(page)).toContainText("64 characters");
  await expect(draftEditor(page).locator("[data-tone]")).toHaveCount(0);

  await channelChoice(page, grace).click();
  await channelChoice(page, graceOnBluesky).click();
  await expect(counterOf(editor(page), "Mastodon")).toHaveText(
    /^Mastodon 27\/500/,
  );
  await expect(counterOf(editor(page), "Bluesky")).toHaveText(
    /^Bluesky 64\/300/,
  );
  await expect(counterOf(editor(page), "Mastodon")).toHaveAttribute(
    "data-tone",
    "ok",
  );
  await expect(draftEditor(page)).not.toContainText("64 characters");

  // Near the limit of Bluesky, and far from Mastodon's.
  await editor(page).fill("a".repeat(280));
  await expect(counterOf(editor(page), "Bluesky")).toHaveAttribute(
    "data-tone",
    "near",
  );
  await expect(counterOf(editor(page), "Mastodon")).toHaveAttribute(
    "data-tone",
    "ok",
  );

  // A second part, which is counted by itself: over the limit of Bluesky,
  // which the editor says for that part and that account, and which keeps
  // the post back.
  await draftEditor(page).getByRole("button", { name: "Add a part" }).click();
  await partField(page, 2).fill("b".repeat(301));
  await expect(counterOf(partField(page, 2), "Bluesky")).toHaveText(
    /^Bluesky 301\/300/,
  );
  await expect(counterOf(partField(page, 2), "Bluesky")).toHaveAttribute(
    "data-tone",
    "over",
  );
  await expect(counterOf(partField(page, 1), "Bluesky")).toHaveAttribute(
    "data-tone",
    "near",
  );
  await expect(publishPanel(page)).toContainText(
    `Bluesky would refuse this for ${graceOnBluesky}: Part 2 is 301 characters long. The limit is 300.`,
  );
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  await expect(publish).toBeDisabled();

  // On a short screen the accounts and their warnings can take up all
  // the space. Both the text to fix and the actions must stay reachable.
  await page.setViewportSize({ width: isMobile ? 375 : 950, height: 320 });
  await partField(page, 2).scrollIntoViewIfNeeded();
  await expect(partField(page, 2)).toBeInViewport();

  // A part that is empty keeps the post back too, and is named.
  await partField(page, 2).fill("");
  await expect(publishPanel(page).getByRole("status")).toHaveText(
    "Part 2 is empty: write something in it, or remove it.",
  );
  await expect(publish).toBeDisabled();
  await partField(page, 2).fill("Short");
  await expect(publish).toBeEnabled();
  await publish.scrollIntoViewIfNeeded();
  await expect(publish).toBeInViewport({ ratio: 1 });
  expect(await overflowOf(page)).toBe(0);
});

test("a thread for LinkedIn, which makes one post of it, is counted once as that post, and is kept back when the parts fit and the post does not", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("a".repeat(1600));
  await channelChoice(page, graceOnLinkedIn).click();

  // One part is the post: it is counted under its part, like on every
  // network.
  await expect(counterOf(editor(page), "LinkedIn")).toHaveText(
    /^LinkedIn 1600\/3000/,
  );
  await expect(wholeCounterOf(page, "LinkedIn")).toHaveCount(0);

  // A second part. Each is about half of what LinkedIn takes, so a
  // counter under each part would say that all is well, and the post is
  // the two with an empty line between them: 1600 + 2 + 1600.
  await draftEditor(page).getByRole("button", { name: "Add a part" }).click();
  await partField(page, 2).fill("b".repeat(1600));
  await expect(wholeCounterOf(page, "LinkedIn")).toHaveText(
    /^LinkedIn 3202\/3000/,
  );
  await expect(wholeCounterOf(page, "LinkedIn")).toHaveAttribute(
    "data-tone",
    "over",
  );
  // The counter of the post is the only one: no part has LinkedIn's
  // limit to itself. The fields are there, so the count of none is not
  // that of a page without parts.
  await expect(partField(page, 2)).toHaveValue("b".repeat(1600));
  await expect(draftEditor(page).locator("[data-tone]")).toHaveCount(1);
  await expect(draftEditor(page)).toContainText(
    "they go out as one post there, with an empty line between them",
  );
  await expect(publishPanel(page)).toContainText(
    `LinkedIn would refuse this for ${graceOnLinkedIn}: The parts are 3202 characters long together.`,
  );
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  await expect(publish).toBeDisabled();

  // To the character what LinkedIn takes: 1600 + 2 + 1398.
  await partField(page, 2).fill("b".repeat(1398));
  await expect(wholeCounterOf(page, "LinkedIn")).toHaveText(
    /^LinkedIn 3000\/3000/,
  );
  await expect(wholeCounterOf(page, "LinkedIn")).toHaveAttribute(
    "data-tone",
    "near",
  );
  await expect(publish).toBeEnabled();

  // A text that is written for the account is counted the same way, and
  // it is that text which is counted: the post's own, which nobody gets
  // now, has no network to count for.
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${graceOnLinkedIn}` })
    .click();
  await page
    .getByRole("textbox", { name: `Part 2 for ${graceOnLinkedIn}` })
    .fill("c".repeat(1500));
  await expect(wholeCounterOf(page, "LinkedIn")).toHaveText(
    /^LinkedIn 3102\/3000/,
  );
  await expect(publishPanel(page)).toContainText(
    `LinkedIn would refuse this for ${graceOnLinkedIn}: The parts are 3102 characters long together.`,
  );
  await expect(publish).toBeDisabled();
  await draftEditor(page).getByRole("button", { name: "Post text" }).click();
  await expect(partField(page, 2)).toHaveValue("b".repeat(1398));
  await expect(draftEditor(page).locator("[data-tone]")).toHaveCount(0);
  expect(await overflowOf(page)).toBe(0);
});

test("a text that is too long for one of two accounts is split into a thread for that account alone, and Undo puts it back unless a part was changed", async ({
  ownPage: page,
}) => {
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  // Over the 300 characters of Bluesky and within the 500 of Mastodon.
  const [first, second] = ["The ferry runs. ", "Bring a coat. "].map((said) =>
    said.repeat(12).trim(),
  ) as [string, string];
  const text = `${first}\n\n${second}`;
  await writeThread(page, text);
  await channelChoice(page, grace).click();
  const split = draftEditor(page).getByRole("button", {
    name: "Split into a thread",
  });
  await expect(counterOf(editor(page), "Mastodon")).toBeVisible();
  await expect(split).toHaveCount(0);
  await channelChoice(page, graceOnBluesky).click();
  // The line next to the button leads to the text of the one account.
  await expect(split).toHaveAccessibleDescription(
    new RegExp(`press “Customize for ${graceOnBluesky}” first`),
  );
  expect(await overflowOf(page)).toBe(0);
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${graceOnBluesky}` })
    .click();
  await expect(split).toHaveAccessibleDescription("");

  await split.click();
  const part = (number: number) =>
    page.getByRole("textbox", {
      name: `Part ${number} for ${graceOnBluesky}`,
    });
  await expect(part(1)).toHaveValue(first);
  await expect(part(2)).toHaveValue(second);
  // The button that was pressed is gone, and the keyboard is in the text.
  await expect(part(1)).toBeFocused();
  await expect(split).toHaveCount(0);

  const undo = notice(page, "Split into 2 parts").getByRole("button", {
    name: "Undo",
  });
  await undo.click();
  const whole = page.getByRole("textbox", {
    name: `Text for ${graceOnBluesky}`,
  });
  await expect(whole).toHaveValue(text);
  await expect(whole).toBeFocused();

  // What was written since the split is not lost to its Undo, which says
  // so at once, also without a connection.
  await split.click();
  await part(2).fill("Bring two coats.");
  await expectSync(page, "Synced");
  await page.context().setOffline(true);
  await undo.click();
  const refused = notice(page, "The split was not undone");
  await expect(refused).toContainText(
    "The parts were changed since the split.",
  );
  await expect(
    refused.getByRole("button", { name: "Keep as new draft" }),
  ).toBeVisible();
  await page.context().setOffline(false);
  await expect(part(2)).toHaveValue("Bring two coats.");
  await expect(part(1)).toBeFocused();

  // The post's text, which the other account gets, is still whole.
  await expectSync(page, "Synced");
  await draftEditor(page)
    .getByRole("group", { name: "Text to edit" })
    .getByRole("button", { name: "Post text" })
    .click();
  await expect(editor(page)).toHaveValue(text);
});

test("a text that is split on another device leaves the keyboard in its first part", async ({
  ownPage: page,
  otherDevice,
}) => {
  test.setTimeout(60_000);
  await openScreen(page, "Channels");
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  await writeThread(page, "The ferry runs. ".repeat(24).trim());
  await channelChoice(page, graceOnBluesky).click();
  await expectSync(page, "Synced");
  await editor(page).focus();

  const other = await otherDevice();
  await other.goto(new URL(page.url()).pathname + new URL(page.url()).search);
  await draftEditor(other)
    .getByRole("button", { name: "Split into a thread" })
    .click();

  // The field that had the keyboard is gone. Left on the page, the next
  // letter would be a shortcut.
  await expect(partField(page, 2)).toBeVisible();
  await expect(partField(page, 1)).toBeFocused();
});

test("one account gets a text of its own while the other gets the post's, and the Sent screen and the feeds show which", async ({
  ownPage: page,
}) => {
  // Two accounts are connected first, each through its consent page,
  // which is most of the time that other tests have for all they do.
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  await writeThread(page, "For everyone, one", "For everyone, two");
  await channelChoice(page, grace).click();
  await channelChoice(page, graceOnBluesky).click();

  // The text for one account begins as the post's, thread and all.
  const customizeBluesky = draftEditor(page).getByRole("button", {
    name: `Customize for ${graceOnBluesky}`,
  });
  await customizeBluesky.click();
  const forBluesky = (number: number) =>
    page.getByRole("textbox", {
      name: `Part ${number} for ${graceOnBluesky}`,
    });
  await expect(forBluesky(1)).toHaveValue("For everyone, one");
  await expect(forBluesky(2)).toHaveValue("For everyone, two");
  await expect(draftEditor(page)).toContainText(
    `Only ${graceOnBluesky} gets this text.`,
  );
  // It is that account's alone, so it is counted for that account alone.
  await expect(counterOf(forBluesky(1), "Bluesky")).toBeVisible();
  await expect(counterOf(forBluesky(1), "Mastodon")).toHaveCount(0);

  // It becomes one post, where the post's own text stays a thread.
  await draftEditor(page)
    .getByRole("button", { name: "Remove part 2" })
    .click();
  const ownText = page.getByRole("textbox", {
    name: `Text for ${graceOnBluesky}`,
  });
  await ownText.fill("Only for Bluesky");

  // The post's own text is as it was, and is counted for the account
  // that still gets it.
  const texts = draftEditor(page).getByRole("group", { name: "Text to edit" });
  await texts.getByRole("button", { name: "Post text" }).click();
  expect(await partTexts(page)).toEqual([
    "For everyone, one",
    "For everyone, two",
  ]);
  await expect(counterOf(partField(page, 1), "Mastodon")).toBeVisible();
  await expect(counterOf(partField(page, 1), "Bluesky")).toHaveCount(0);

  // A text of its own can be dropped again: the account then gets the
  // post's, and can be given another.
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  await expect(
    page.getByRole("textbox", { name: `Part 1 for ${grace}` }),
  ).toBeVisible();
  await draftEditor(page)
    .getByRole("button", { name: "Use the post's text" })
    .click();
  await expect(
    draftEditor(page).getByRole("button", { name: `Customize for ${grace}` }),
  ).toBeVisible();
  await expect(partField(page, 1)).toHaveValue("For everyone, one");
  expect(await overflowOf(page)).toBe(0);

  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);

  // The Sent screen has the post by its own text, and says for the
  // account that got another what went there.
  await openScreen(page, "Sent");
  const post = sentPost(page, "For everyone, one");
  const toBluesky = deliveryTo(post, graceOnBluesky);
  const toMastodon = deliveryTo(post, grace);
  await expect(toBluesky).toContainText("Sent");
  await expect(toMastodon).toContainText("Sent");
  await expect(toBluesky).toContainText("Got a text of its own");
  await expect(
    toBluesky.getByRole("list", { name: `Text for ${graceOnBluesky}` }),
  ).toHaveText("Only for Bluesky");
  await expect(toMastodon).not.toContainText("a text of its own");
  // The rest of the thread is a press away, and takes the place of its
  // beginning.
  await expect(post).not.toContainText("For everyone, two");
  const thread = post.getByRole("button", { name: "Thread of 2 parts" });
  await thread.press("Enter");
  await expect(
    post.getByRole("list", { name: "All parts" }).getByRole("listitem"),
  ).toHaveText([
    "Part 1 of 2For everyone, one",
    "Part 2 of 2For everyone, two",
  ]);
  await expect(thread).toHaveAttribute("aria-expanded", "true");
  await expect(thread).toBeFocused();
  expect(await overflowOf(page)).toBe(0);

  // And the simulated networks have what each was sent: the thread on
  // Mastodon, the one post on Bluesky.
  await openScreen(page, "Simulator");
  await expect(feedOf(page, grace).getByRole("article")).toHaveText([
    /For everyone, one/,
    /For everyone, two/,
  ]);
  await expect(feedOf(page, graceOnBluesky).getByRole("article")).toHaveText([
    /Only for Bluesky/,
  ]);
});

test("a thread that is deleted comes back with all its parts in their order, and with the text of the account that had its own", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeThread(page, "First", "Second", "Third");
  await channelChoice(page, grace).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  await page
    .getByRole("textbox", { name: `Part 2 for ${grace}` })
    .fill("Second, for Grace");

  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(draftRow(page, "First")).toHaveCount(0);
  await notice(page, "Draft deleted")
    .getByRole("button", { name: "Undo" })
    .click();

  // A new draft, with every part where it was.
  await expect(partField(page, 3)).toHaveValue("Third");
  expect(await partTexts(page)).toEqual(["First", "Second", "Third"]);
  // It goes where the deleted one went, with the text that was written
  // for that account.
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await draftEditor(page)
    .getByRole("group", { name: "Text to edit" })
    .getByRole("button", { name: grace })
    .click();
  expect(await partTexts(page)).toEqual([
    "First",
    "Second, for Grace",
    "Third",
  ]);

  // The server has taken all of it. Until it has answered, the screen
  // shows what this device has asked for, refused or not, and the notice
  // of a refusal comes a moment after it: so the text is read again once
  // the copy of this device is the server's, when it is what the server
  // took.
  await expectSync(page, "Synced");
  expect(await partTexts(page)).toEqual([
    "First",
    "Second, for Grace",
    "Third",
  ]);
  await draftEditor(page)
    .getByRole("group", { name: "Text to edit" })
    .getByRole("button", { name: "Post text" })
    .click();
  expect(await partTexts(page)).toEqual(["First", "Second", "Third"]);
  await expect(notice(page, "was not")).toHaveCount(0);
  await backToList(page, isMobile);
  await expect(draftRow(page, "First")).toHaveCount(1);
  await expect(draftRow(page, "First")).toContainText("3 parts");
});

test("a post that has gone out is used again as a new draft without a connection, with its parts, its image and the text of an account, and what cannot come along is said", async ({
  page,
  ownEmail,
  isMobile,
}) => {
  // Two accounts, an image and two deliveries, before what this is about.
  test.setTimeout(120_000);
  const connection = await connectionOf(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  await writeThread(page, "The harbour", "The way back");
  await page
    .getByLabel("Image or video files for part 2")
    .setInputFiles([file("boats.png", png(320, 240))]);
  const images = page.getByRole("list", { name: "Images of part 2" });
  await expect(images.getByRole("listitem")).toHaveCount(1);
  // The server reads the file, which takes its time on a busy machine.
  await expect(images.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  await images.getByRole("textbox").fill("Boats at dusk");
  await channelChoice(page, grace).click();
  await channelChoice(page, graceOnBluesky).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${graceOnBluesky}` })
    .click();
  await page
    .getByRole("textbox", { name: `Part 1 for ${graceOnBluesky}` })
    .fill("Hello, sky");
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);
  await openScreen(page, "Sent");
  const post = sentPost(page, "The harbour");
  await expect(deliveryTo(post, grace)).toContainText("Sent");
  await expect(deliveryTo(post, graceOnBluesky)).toContainText("Sent");

  await connection.cut();
  await expectSync(page, /Offline/);
  await post.getByRole("button", { name: "Use as new draft" }).click();
  // In the editor, with the keyboard in the text.
  await expect(partField(page, 1)).toBeFocused();
  const isCopy = async () => {
    await expect(partField(page, 1)).toHaveValue("The harbour");
    await expect(partField(page, 2)).toHaveValue("The way back");
    await expect(images.getByRole("textbox")).toHaveValue("Boats at dusk");
    for (const handle of [grace, graceOnBluesky]) {
      await expect(channelChoice(page, handle)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    }
    const texts = draftEditor(page).getByRole("group", {
      name: "Text to edit",
    });
    await texts.getByRole("button", { name: graceOnBluesky }).click();
    const forBluesky = (number: number) =>
      page.getByRole("textbox", {
        name: `Part ${number} for ${graceOnBluesky}`,
      });
    await expect(forBluesky(1)).toHaveValue("Hello, sky");
    await expect(forBluesky(2)).toHaveValue("The way back");
    await texts.getByRole("button", { name: "Post text" }).click();
  };
  await isCopy();
  // Read again once the server has it: before, the screen shows what the
  // device asked for, refused or not.
  await connection.restore();
  await expectSync(page, "Synced");
  await isCopy();
  await expect(notice(page, "was not")).toHaveCount(0);
  // Everything came along, so nothing is said.
  const incomplete = notice(page, "Not everything could be copied");
  await expect(incomplete).toHaveCount(0);

  // The copy is a post of its own: the old one stays as it went out.
  await partField(page, 1).fill("The harbour, once more");
  await expectSync(page, "Synced");
  await backToList(page, isMobile);
  await openScreen(page, "Sent");
  await expect(post).toHaveCount(1);
  await expect(post).not.toContainText("once more");
  await expect(deliveryTo(post, grace)).toContainText("Sent");

  // An account that is gone by then is left out, with its text.
  await openScreen(page, "Channels");
  await page
    .getByRole("button", { name: `Disconnect ${graceOnBluesky}` })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Disconnect" })
    .click();
  await expect(channelRows(page)).toHaveCount(1);
  await openScreen(page, "Sent");
  await post.getByRole("button", { name: "Use as new draft" }).click();
  await expect(incomplete).toContainText(
    "An account that is no longer connected was left out, with the text that was written for it.",
  );
  await expect(partField(page, 1)).toBeFocused();
  await expect(partField(page, 1)).toHaveValue("The harbour");
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expectSync(page, "Synced");
  await expect(notice(page, "was not")).toHaveCount(0);
  await backToList(page, isMobile);
  await expect(draftRow(page, "The harbour")).toHaveCount(2);
});

test("a draft with nothing of its own and a text for an account is no empty draft: New draft makes another, and the list calls it by that text", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("To begin with");
  await channelChoice(page, grace).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  await page
    .getByRole("textbox", { name: `Text for ${grace}` })
    .fill("Written for Grace");
  // The post's own text is emptied: the one account has its own.
  await draftEditor(page)
    .getByRole("group", { name: "Text to edit" })
    .getByRole("button", { name: "Post text" })
    .click();
  await editor(page).fill("");

  // The list has the draft by what is written in it.
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(1);
  await expect(draftRow(page, "Written for Grace")).toBeVisible();
  await expect(draftRows(page)).not.toContainText(["Empty draft"]);

  // "New draft" does not take it for a draft that nobody has begun.
  await page.getByRole("button", { name: "New draft" }).click();
  await expect(editor(page)).toBeFocused();
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(2);
});

test("the editor says so while no chosen account gets the post's text, and publishes all the same", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("At four");
  await channelChoice(page, grace).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  const texts = draftEditor(page).getByRole("group", { name: "Text to edit" });
  const unread = draftEditor(page)
    .getByRole("status")
    .filter({ hasText: "No account gets this text" });
  // Not next to the text of the account, which the account gets.
  await expect(draftEditor(page)).toContainText(
    `Only ${grace} gets this text.`,
  );
  await expect(unread).toHaveCount(0);

  await texts.getByRole("button", { name: "Post text" }).click();
  await expect(unread).toContainText(`${grace} has its own`);
  expect(await overflowOf(page)).toBe(0);
  // Another account gets it: then it is not true any more.
  await channelChoice(page, graceOnBluesky).click();
  await expect(unread).toHaveCount(0);
  await channelChoice(page, graceOnBluesky).click();
  await expect(unread).toBeVisible();
  await expect(
    publishPanel(page).getByRole("button", { name: "Publish now" }),
  ).toBeEnabled();
});

test("a text for an account that has grown longer than one step carries comes back whole, with the account that was left out and with the draft that was deleted", async ({
  ownPage: page,
}) => {
  // Five long parts are typed in.
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeThread(page, "1", "2", "3", "4", "5");
  await channelChoice(page, grace).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  // The text begins within what `target.customize` carries, and grows
  // past it by ordinary edits: 45,000 characters, where 40,000 is the
  // most that one mutation gives an account.
  const long = Array.from({ length: 5 }, (_, index) =>
    `Part ${index + 1} `.padEnd(9000, "x"),
  );
  const forGrace = (number: number) =>
    page.getByRole("textbox", { name: `Part ${number} for ${grace}` });
  for (const [index, text] of long.entries()) {
    await forGrace(index + 1).fill(text);
  }
  await expectSync(page, "Synced");

  // The account is left out, and its text goes with it.
  await channelChoice(page, grace).click();
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await notice(page, `${grace} left out, and its own text with it`)
    .getByRole("button", { name: "Undo" })
    .click();
  // It is back, with all of its text, part by part.
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const texts = draftEditor(page).getByRole("group", { name: "Text to edit" });
  await texts.getByRole("button", { name: grace }).click();
  await expect(forGrace(5)).toHaveValue(long[4] ?? "");
  expect(await partTexts(page)).toEqual(long);
  // And the server has taken it, and nothing waits in front of what
  // comes after. What the server refused is off the screen once the
  // device has synced, so the text is read again then: before, the
  // screen shows what the device asked for.
  await expectSync(page, "Synced");
  expect(await partTexts(page)).toEqual(long);
  await expect(notice(page, "was not")).toHaveCount(0);

  // The same for the draft as a whole.
  await page.getByRole("button", { name: "Delete draft" }).click();
  await notice(page, "Draft deleted")
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(partField(page, 5)).toHaveValue("5");
  await draftEditor(page)
    .getByRole("group", { name: "Text to edit" })
    .getByRole("button", { name: grace })
    .click();
  await expect(forGrace(5)).toHaveValue(long[4] ?? "");
  expect(await partTexts(page)).toEqual(long);
  // Read again once synced, as above.
  await expectSync(page, "Synced");
  expect(await partTexts(page)).toEqual(long);
  await expect(notice(page, "was not")).toHaveCount(0);
});

test("the Undo of an account that was left out puts nothing into the text that the account was given since, and says so", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeThread(page, "One", "Two");
  await channelChoice(page, grace).click();
  const customize = draftEditor(page).getByRole("button", {
    name: `Customize for ${grace}`,
  });
  const forGrace = (number: number) =>
    page.getByRole("textbox", { name: `Part ${number} for ${grace}` });
  await customize.click();
  await forGrace(1).fill("Old one");
  await forGrace(2).fill("Old two");

  // The account is left out, with its text, which the notice offers to
  // bring back.
  await channelChoice(page, grace).click();
  const leftOut = notice(page, `${grace} left out, and its own text with it`);
  await expect(leftOut).toBeVisible();
  // Before the notice is gone, the account is chosen again and given a
  // text anew.
  await channelChoice(page, grace).click();
  await customize.click();
  await forGrace(1).fill("New one");

  await leftOut.getByRole("button", { name: "Undo" }).click();

  // The text that the account has stays, and the person is told that the
  // other one did not come back: not a press that does nothing.
  await expect(
    notice(page, `${grace} has a text of its own again`),
  ).toContainText("The text that it had before was not brought back.");
  expect(await partTexts(page)).toEqual(["New one", "Two"]);
  // The keyboard is not left on the page, where its keys are shortcuts.
  await expect(channelChoice(page, grace)).toBeFocused();
  // Nothing of the old text was sent to the server either: once synced,
  // the screen shows what the server has, and nothing was refused.
  await expectSync(page, "Synced");
  expect(await partTexts(page)).toEqual(["New one", "Two"]);
  await expect(notice(page, "was not")).toHaveCount(0);
});

test("the text of an account that was given the post's text again can be brought back, and not into a post that has gone out", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeDraft(page, isMobile, "A neighbour");
  await writeThread(page, "One", "Two");
  await channelChoice(page, grace).click();
  const customize = draftEditor(page).getByRole("button", {
    name: `Customize for ${grace}`,
  });
  const followPost = draftEditor(page).getByRole("button", {
    name: "Use the post's text",
  });
  const forGrace = (number: number) =>
    page.getByRole("textbox", { name: `Part ${number} for ${grace}` });
  await customize.click();
  await forGrace(2).fill("Two, for Grace");
  await draftEditor(page)
    .getByLabel("Image or video files for part 2")
    .setInputFiles([file("boats.png", png(64, 48))]);
  await draftEditor(page)
    .getByRole("textbox", { name: "Description of image 1 of part 2" })
    .fill("Boats");

  await followPost.click();
  expect(await partTexts(page)).toEqual(["One", "Two"]);
  const follows = notice(page, `${grace} gets the post's text again`);
  // The second press of a double click finds the text back already, which
  // is no reason to say that it was not brought back. Pressed from within
  // the page: the notice fades, and a mouse may come too late for it.
  await follows
    .getByRole("button", { name: "Undo" })
    .evaluate((button: HTMLElement) => {
      button.click();
      button.click();
    });

  await expect(forGrace(1)).toBeFocused();
  // Asked once, while such a notice would still be there: an expectation
  // that waits would pass when it has gone by itself.
  await expect(follows).toHaveCount(0);
  expect(await notice(page, "was not brought back").count()).toBe(0);
  // The description of the image is a text field of the editor too.
  const all = ["One", "Two, for Grace", "Boats"];
  expect(await partTexts(page)).toEqual(all);
  await expectSync(page, "Synced");
  expect(await partTexts(page)).toEqual(all);

  // Published before the notice is answered: nothing is changed in a post
  // that is on its way, and the person is told.
  await followPost.click();
  await expect(partField(page, 1)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(draftRows(page)).toHaveCount(1);
  await notice(page, "Publishing to").hover();
  await follows.getByRole("button", { name: "Undo" }).click();
  await expect(
    notice(page, `The text for ${grace} was not brought back`),
  ).toContainText("The post is no longer a draft.");
  // The draft is gone, and the keyboard is not on another one, which the
  // next Backspace would delete.
  await expect(page.getByRole("button", { name: "New draft" })).toBeFocused();
  // The server has answered by then, had it been asked. The notice of a
  // refusal is the one with a button that closes it.
  await expectSync(page, "Synced");
  await expect(
    page.locator("[data-sonner-toast] [data-close-button]"),
  ).toHaveCount(0);
});

test("a part that is brought back is shown before it gets the keyboard, also when another text or another draft was opened since", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeDraft(page, isMobile, "A neighbour");
  await writeThread(page, "First", "Second");
  await channelChoice(page, grace).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  const forGrace = (number: number) =>
    page.getByRole("textbox", { name: `Part ${number} for ${grace}` });
  const texts = draftEditor(page).getByRole("group", { name: "Text to edit" });
  const undo = notice(page, "Part removed").getByRole("button", {
    name: "Undo",
  });
  await forGrace(2).fill("Second, for Grace");

  // A part of the text of the account is removed, and the editor is
  // switched to the post's text before the notice is answered.
  await draftEditor(page)
    .getByRole("button", { name: "Remove part 2" })
    .click();
  await texts.getByRole("button", { name: "Post text" }).click();
  await expect(partField(page, 2)).toHaveValue("Second");
  await undo.click();
  // The part is back in the text that it was removed from, which the
  // editor shows again, and the keyboard is in it.
  await expect(forGrace(2)).toBeFocused();
  await expect(forGrace(2)).toHaveValue("Second, for Grace");
  // The notice is gone before the next one is asked for by its name.
  await expect(undo).toHaveCount(0);

  // The same with another draft opened in between: the editor that
  // removed the part is gone by then.
  await draftEditor(page)
    .getByRole("button", { name: "Remove part 2" })
    .click();
  await backToList(page, isMobile);
  await draftRow(page, "A neighbour").click();
  await expect(editor(page)).toHaveValue("A neighbour");
  await undo.click();
  // The draft of the part is open again, on the text of the account,
  // with the keyboard in the part.
  await expect(forGrace(2)).toBeFocused();
  await expect(forGrace(2)).toHaveValue("Second, for Grace");
  // ⌫ takes a character of the part, and does not go to the page.
  await page.keyboard.press("Backspace");
  expect(await partTexts(page)).toEqual(["First", "Second, for Grac"]);
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(2);
});

test("a part that is brought back and refused, because the account was left out elsewhere meanwhile, can be kept as a new draft", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeThread(page, "First", "Second");
  await channelChoice(page, grace).click();
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  await page
    .getByRole("textbox", { name: `Part 2 for ${grace}` })
    .fill("Written for Grace alone");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await draftRow(other, "First").click();
  await expect(channelChoice(other, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Offline, a part of the text of the account is removed and brought
  // back, which is a new part with the text of the old one.
  await connection.cut();
  await draftEditor(page)
    .getByRole("button", { name: "Remove part 2" })
    .click();
  await notice(page, "Part removed")
    .getByRole("button", { name: "Undo" })
    .click();
  expect(await partTexts(page)).toEqual(["First", "Written for Grace alone"]);
  // Meanwhile the account is left out on another device, and its text
  // goes with it.
  await channelChoice(other, grace).click();
  await expect(channelChoice(other, grace)).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expectSync(other, "Synced");

  await connection.restore();

  // The part has no text to go into, and what was written in it is
  // nowhere else: the notice of the refusal offers to keep it.
  const refused = notice(page, "A part was not added to a draft");
  await expect(refused).toContainText("Written for Grace alone");
  // The keyboard was in that part. It is not taken to the text of the
  // others, where the rest of what somebody types does not belong.
  await expect(partField(page, 1)).toHaveValue("First");
  await expect(page.locator("textarea:focus")).toHaveCount(0);
  await refused.getByRole("button", { name: "Keep as new draft" }).click();
  await expect(editor(page)).toHaveValue("Written for Grace alone");
  await expect(refused).toHaveCount(0);
  await expectSync(page, "Synced");
  // On a phone the list of the other device is behind its editor.
  await backToList(other, isMobile);
  await expect(draftRow(other, "Written for Grace alone")).toBeVisible();
});

test("the keys of a part are left to an input method while it composes a character", async ({
  ownPage: page,
}) => {
  await writeThread(page, "One", "", "Three");
  /**
   * Presses `key` in the part `number` as a browser reports it while an
   * input method composes: with `isComposing`, or with `keyCode` 229,
   * which is what Safari says for the key that ends a composition.
   * Returns whether the app took the key for its own.
   */
  const composing = (
    number: number,
    key: string,
    init: Record<string, boolean | number> = { isComposing: true },
  ): Promise<boolean> =>
    partField(page, number).evaluate(
      (field, { key: pressed, init: extra }) =>
        !field.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: pressed,
            bubbles: true,
            cancelable: true,
            ...extra,
          }),
        ),
      { key, init },
    );

  // ↓ at the end of a part goes through the candidates of the input
  // method: the keyboard stays in the part.
  await partField(page, 1).focus();
  await partField(page, 1).press("ControlOrMeta+End");
  expect(await composing(1, "ArrowDown")).toBe(false);
  await expect(partField(page, 1)).toBeFocused();
  // ↑ at the beginning of a part.
  await partField(page, 3).focus();
  await partField(page, 3).press("ControlOrMeta+Home");
  expect(await composing(3, "ArrowUp")).toBe(false);
  await expect(partField(page, 3)).toBeFocused();
  // ⌫ in an empty part takes back what is being composed, and the part
  // stays. So it does when the browser says 229 and nothing else.
  await partField(page, 2).focus();
  expect(await composing(2, "Backspace")).toBe(false);
  expect(await composing(2, "Backspace", { keyCode: 229 })).toBe(false);
  // The keys that add a part, and Escape, which closes the candidates and
  // not the text.
  expect(
    await composing(2, "Enter", {
      isComposing: true,
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
    }),
  ).toBe(false);
  expect(await composing(2, "Escape")).toBe(false);
  await expect(partField(page, 2)).toBeFocused();
  expect(await partTexts(page)).toEqual(["One", "", "Three"]);

  // The same keys without a composition are the thread's: the test would
  // pass for a page that takes no key at all otherwise.
  expect(await composing(2, "Backspace", {})).toBe(true);
  expect(await partTexts(page)).toEqual(["One", "Three"]);
});

test("the keyboard stays in the draft when what was pressed leaves the page: a text of its own, the post's text again, and what a notice brings back", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  // A draft next to the one of the test: where the list is on screen, its
  // row gets the keyboard when the other is deleted, and a notice hands
  // the keyboard back to where it was.
  await writeDraft(page, isMobile, "A neighbour");
  await writeThread(page, "First", "Second");
  await channelChoice(page, grace).click();
  const forGrace = (number: number) =>
    page.getByRole("textbox", { name: `Part ${number} for ${grace}` });

  // "Customize" is gone once the account has its text. The keyboard is in
  // the first part of that text, and not on the page, where the next key
  // would open another draft or delete this one.
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  await expect(forGrace(1)).toBeFocused();
  // Typing shows it: at the end of the part.
  await page.keyboard.type("!");
  await expect(forGrace(1)).toHaveValue("First!");

  // "Use the post's text" goes with the text that it drops.
  await draftEditor(page)
    .getByRole("button", { name: "Use the post's text" })
    .click();
  await expect(partField(page, 1)).toBeFocused();

  // The notice of an account that was left out goes when its "Undo" is
  // pressed: the keyboard is on the choice that is back.
  await draftEditor(page)
    .getByRole("button", { name: `Customize for ${grace}` })
    .click();
  await expect(forGrace(1)).toBeFocused();
  await channelChoice(page, grace).click();
  await notice(page, `${grace} left out, and its own text with it`)
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(channelChoice(page, grace)).toBeFocused();
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // A part that is brought back has the keyboard. The editor shows the
  // text of the account again, which is what it showed when the account
  // was left out.
  await expect(forGrace(2)).toHaveValue("Second");
  await draftEditor(page)
    .getByRole("button", { name: "Remove part 2" })
    .click();
  await notice(page, "Part removed")
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(forGrace(2)).toBeFocused();
  await expect(forGrace(2)).toHaveValue("Second");

  // And so has the text of a draft that is brought back: ⌫ then deletes
  // a character of it.
  await page.getByRole("button", { name: "Delete draft" }).click();
  await notice(page, "Draft deleted")
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(partField(page, 1)).toBeFocused();
  await page.keyboard.press("Backspace");
  expect(await partTexts(page)).toEqual(["Firs", "Second"]);
  await backToList(page, isMobile);
  await expect(draftRow(page, "A neighbour")).toBeVisible();
});
