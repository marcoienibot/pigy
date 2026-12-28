import {
  backToList,
  channelChoice,
  chooseChannel,
  connectionOf,
  connectSimulated,
  connectSimulatedBluesky,
  customizeFor,
  draftRow,
  editor,
  expectSync,
  feedOf,
  grace,
  graceOnBluesky,
  inboxItem,
  inboxLink,
  openInbox,
  openScreen,
  overflowOf,
  partField,
  publishDraft,
  publishPanel,
  sentPost,
  serviceWorkerAnswersFor,
  writeDraft,
} from "../app.ts";
import { expect, type Page, signIn, test } from "../fixtures.ts";
import { file, png } from "../images.ts";
import {
  connectInSandbox,
  postsOf,
  publishNow,
  workspacesOf,
} from "../sandbox.ts";

// Scheduling from the app: a time from the editor, the queue with its
// posting times, the Queue screen and the calendar. The Worker tests move
// a clock to show when a post goes out. Here the server keeps real time,
// which no test can move: these are about what a person does and sees,
// and one test waits a few seconds to show that the built Worker
// publishes a scheduled post by itself.
//
// Every test is somebody of its own, in a sandbox of their own: `ownPage`.

// What the app says goes by the zone and the language of the browser.
test.use({ timezoneId: "Europe/Rome", locale: "en-GB" });

/** The notices of the app, which the notice library lists. */
function notice(page: Page, text: string) {
  return page.getByRole("listitem").filter({ hasText: text });
}

/** The scheduled posts on the Queue screen. */
function queueRows(page: Page) {
  return page
    .getByRole("list", { name: "Scheduled posts" })
    .getByRole("article");
}

/** The scheduled post whose text begins with `text`. */
function queueRow(page: Page, text: string) {
  return page
    .getByRole("list", { name: "Scheduled posts" })
    .getByRole("article", { name: text });
}

/** The item of the list that has the post, which is what takes the keyboard. */
function queueItem(page: Page, text: string) {
  return page
    .locator("[data-post]")
    .filter({ has: page.getByRole("article", { name: text }) });
}

/** What each scheduled post is called, in the order of the screen. */
function queueTitles(page: Page): Promise<(string | null)[]> {
  return queueRows(page).evaluateAll((rows) =>
    rows.map((row) => row.getAttribute("aria-label")),
  );
}

/** When each scheduled post goes out, as the screen says it. */
function queueTimes(page: Page): Promise<string[]> {
  return queueRows(page).locator("header p").allTextContents();
}

/** Chooses an action from the menu of a scheduled post. */
async function act(page: Page, text: string, action: string) {
  await queueRow(page, text)
    .getByRole("button", { name: `Actions for “${text}”` })
    .click();
  await page.getByRole("menuitem", { name: action }).click();
}

/** Writes a draft that goes to `grace`, and leaves its editor open. */
async function draftFor(page: Page, text: string) {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill(text);
  await chooseChannel(page, grace);
}

/** Writes a draft and adds it to the queue from its editor. */
async function addToQueue(page: Page, text: string) {
  await draftFor(page, text);
  await publishPanel(page)
    .getByRole("button", { name: "Add to queue" })
    .click();
  // A post that is queued is a draft no more: the editor closes.
  await expect(editor(page)).toHaveCount(0);
}

/** Goes to the posting schedule in Settings. */
async function openSchedule(page: Page) {
  await openScreen(page, "Settings");
  await page
    .getByRole("navigation", { name: "Settings" })
    .getByRole("link", { name: "Posting schedule" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Posting times" }),
  ).toBeVisible();
}

/**
 * Adds a posting time on the days that are pressed: `days` by their
 * names, or the ones that the form begins with.
 */
async function addTime(page: Page, time: string, days?: string[]) {
  const form = page.getByRole("form", { name: "Add a posting time" });
  if (days) {
    for (const day of [
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
      "Sunday",
    ]) {
      const button = form.getByRole("button", { name: day });
      const pressed = (await button.getAttribute("aria-pressed")) === "true";
      if (pressed !== days.includes(day)) await button.click();
    }
  }
  await form.getByLabel("Time").fill(time);
  await form.getByRole("button", { name: "Add" }).click();
}

const everyDay = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

test("the posting times are set in Settings, in the time zone of the device, and are kept", async ({
  ownPage: page,
}) => {
  await openSchedule(page);
  const zone = page.getByRole("combobox", { name: "Time zone" });
  // A workspace that has no zone shows the one of the device, which it
  // gets with its first posting time.
  await expect(zone).toHaveValue("Europe/Rome");
  await expect(page.getByText("No posting times yet.")).toBeVisible();

  // Monday to Friday is what the form begins with.
  await addTime(page, "09:00");
  const times = page.getByRole("list", { name: "Posting times" });
  for (const day of everyDay.slice(0, 5)) {
    await expect(times.getByRole("list", { name: day })).toHaveText("09:00");
  }
  await expect(times.getByRole("list", { name: "Saturday" })).toHaveCount(0);

  // A second time on one day goes after the first.
  await addTime(page, "17:30", ["Wednesday"]);
  await expect(
    times.getByRole("list", { name: "Wednesday" }).getByRole("listitem"),
  ).toHaveText(["09:00", "17:30"]);
  // The same time again is the same slot, not a second one.
  await addTime(page, "17:30", ["Wednesday"]);
  await expect(
    times.getByRole("list", { name: "Wednesday" }).getByRole("listitem"),
  ).toHaveCount(2);

  await page.getByRole("button", { name: "Remove Monday 09:00" }).click();
  await expect(times.getByRole("list", { name: "Monday" })).toHaveCount(0);

  await zone.selectOption("America/New_York");
  // The device is somewhere else now, and the screen offers its zone.
  await expect(page.getByText("This device is in Europe/Rome.")).toBeVisible();
  expect(await overflowOf(page)).toBe(0);

  // The server took all of it, and it is there after a reload.
  await expectSync(page, "Synced");
  await page.reload();
  await expect(zone).toHaveValue("America/New_York");
  await expect(
    times.getByRole("list", { name: "Wednesday" }).getByRole("listitem"),
  ).toHaveText(["09:00", "17:30"]);
  await expect(times.getByRole("list", { name: "Monday" })).toHaveCount(0);
});

test("a posting time that is removed can be brought back, with the times of the queue as they were, and the keyboard stays in the list", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openSchedule(page);
  await addTime(page, "09:00", ["Monday", "Thursday"]);
  await openScreen(page, "Drafts");
  for (const text of ["First", "Second"]) await addToQueue(page, text);
  await openScreen(page, "Queue");
  const before = await queueTimes(page);
  expect(before).toHaveLength(2);

  await openSchedule(page);
  const monday = page.getByRole("button", { name: "Remove Monday 09:00" });
  const thursday = page.getByRole("button", { name: "Remove Thursday 09:00" });
  // Large enough to be hit with a finger, and to be missed with one.
  const box = await monday.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(24);
  expect(box?.height).toBeGreaterThanOrEqual(24);

  // A key that is held repeats, and removes one time all the same: the
  // keyboard is on the next one by then.
  await monday.focus();
  for (let press = 0; press < 4; press += 1) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(monday).toHaveCount(0);
  await expect(thursday).toBeFocused();
  const removed = notice(page, "Monday 09:00 removed");
  // One of the two posts or both, by the day on which this runs.
  await expect(removed).toContainText(/in the queue ha(s|ve) another time now/);

  await removed.getByRole("button", { name: "Undo" }).click();
  await expect(monday).toBeFocused();
  await expect(removed).toHaveCount(0);
  await expectSync(page, "Synced");
  await openScreen(page, "Queue");
  expect(await queueTimes(page)).toEqual(before);

  // The same time was added by hand before the Undo: that one is found.
  await openSchedule(page);
  await monday.press("Enter");
  await addTime(page, "09:00", ["Monday"]);
  await removed.getByRole("button", { name: "Undo" }).click();
  await expect(monday).toBeFocused();

  // Without the last one there is nothing next to it to go to.
  await monday.press("Enter");
  await thursday.press("Enter");
  await expect(page.getByText("No posting times yet.")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Posting times" }),
  ).toBeFocused();
  await expect(notice(page, "Thursday 09:00 removed")).toContainText(
    "The queue has no posting times now, so 2 posts in it have no time.",
  );
  expect(await overflowOf(page)).toBe(0);
});

test("a draft is scheduled for a time from its editor, leaves the drafts for the queue, is given another time and taken back", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  const text = "For next spring";
  await draftFor(page, text);

  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  const field = dialog.getByLabel("Date and time");
  // The dialog names the zone that the time is in: the one of this
  // device, which a workspace that has none takes with its first post.
  await expect(dialog).toContainText(
    "In the time zone of this device, Europe/Rome",
  );
  // It begins with a time that is still to come, on the hour.
  await expect(field).toHaveValue(/^\d{4}-\d\d-\d\dT\d\d:00$/);

  // A time that has passed is not taken.
  await field.fill("2020-01-01T09:00");
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await expect(dialog.getByRole("alert")).toContainText("has passed");

  // An offered time fills the field and schedules nothing by itself. What
  // was wrong with the time before is not said of it.
  await dialog.getByRole("button", { name: "Tomorrow, 09:00" }).click();
  await expect(field).not.toHaveValue("2020-01-01T09:00");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(await overflowOf(page)).toBe(0);

  await field.fill("2031-05-06T09:30");
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await expect(dialog).toHaveCount(0);
  // The post is a draft no more: the editor closes, and the list has it
  // no longer.
  await expect(editor(page)).toHaveCount(0);
  await expect(draftRow(page, text)).toHaveCount(0);
  await expect(
    // The date as the Queue screen writes it, names and all.
    notice(page, "Scheduled for Tue, 6 May 2031, 09:30"),
  ).toBeVisible();

  // The notice leads to the post, which gets the keyboard. Not the link of
  // the navigation, which had it before the notice was pressed.
  await openScreen(page, "Queue");
  await page.getByRole("button", { name: "View" }).click();
  const row = queueRow(page, text);
  await expect(queueItem(page, text)).toBeFocused();
  await expect(row).toContainText("Tue, 6 May 2031, 09:30");
  await expect(row).toContainText("Scheduled");
  await expect(row.getByRole("list", { name: "Goes to" })).toContainText(grace);
  expect(await overflowOf(page)).toBe(0);
  // The server has it so too: read again once it has answered.
  await expectSync(page, "Synced");
  await expect(row).toContainText("Tue, 6 May 2031, 09:30");
  // It has not gone out.
  await openScreen(page, "Sent");
  await expect(sentPost(page, text)).toHaveCount(0);

  await openScreen(page, "Queue");
  await act(page, text, "Reschedule…");
  const again = page.getByRole("dialog", { name: "Schedule for another time" });
  // It begins with the time that the post has.
  await expect(again.getByLabel("Date and time")).toHaveValue(
    "2031-05-06T09:30",
  );
  await again.getByLabel("Date and time").fill("2031-06-07T18:15");
  await again.getByRole("button", { name: "Schedule" }).click();
  await expect(row).toContainText("Sat, 7 Jun 2031, 18:15");

  await act(page, text, "Back to drafts");
  await expect(queueRows(page)).toHaveCount(0);
  await expect(page.getByText("Nothing scheduled")).toBeVisible();
  await expectSync(page, "Synced");
  await openScreen(page, "Drafts");
  await expect(draftRow(page, text)).toBeVisible();
});

test("the keyboard goes back to where it was when the dialog for a time is closed, and on to the next post when one leaves the queue", async ({
  ownPage: page,
  isMobile,
}) => {
  // Four drafts are written before what this is about.
  test.setTimeout(60_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  for (const text of ["First", "Second", "Third"]) await addToQueue(page, text);
  await draftFor(page, "Not yet");

  // From the button, and with the keys from the text.
  const field = page.getByRole("dialog").getByLabel("Date and time");
  const button = publishPanel(page).getByRole("button", { name: "Schedule…" });
  await button.click();
  await expect(field).toBeFocused();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel" })
    .click();
  await expect(button).toBeFocused();
  await editor(page).focus();
  await page.keyboard.press("ControlOrMeta+Shift+S");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editor(page)).toBeFocused();
  await backToList(page, isMobile);

  // The list item, which is what J and K move through, and not the page.
  await openScreen(page, "Queue");
  const row = (text: string) => queueItem(page, text);
  // "S" was pressed on the item, so the dialog hands the keyboard back to
  // it, and not to the first button in it, which moves the post.
  await row("Second").focus();
  await page.keyboard.press("s");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row("Second")).toBeFocused();
  // Also when the post goes to another place in the list.
  await page.keyboard.press("s");
  await field.fill("2031-05-06T09:30");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row("Second")).toBeFocused();
  // From the menu of a post, to its button.
  await act(page, "Second", "Reschedule…");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    row("Second").getByRole("button", { name: /^Actions/ }),
  ).toBeFocused();

  // "Second" now goes out at a time of its own, before the queue, which has
  // no posting times yet: "Third" is what comes after "First".
  await act(page, "First", "Send now");
  await expect(row("Third")).toBeFocused();
  // After the last of the list, to the one before it.
  await act(page, "Third", "Back to drafts");
  await expect(row("Second")).toBeFocused();
  await act(page, "Second", "Delete");
  await expect(
    page.getByRole("button", { name: "Write a draft" }),
  ).toBeFocused();
  // And back to the post that the Undo brings back, also in a list that
  // was made since.
  await openScreen(page, "Sent");
  await openScreen(page, "Queue");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row("Second")).toBeFocused();
  // The dialog of a post that leaves the queue meanwhile, in another tab.
  await page.keyboard.press("s");
  await expect(field).toBeFocused();
  const other = await page.context().newPage();
  await other.goto("/queue");
  await act(other, "Second", "Back to drafts");
  await other.close();
  await page.bringToFront();
  await expect(row("Second")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Write a draft" }),
  ).toBeFocused();
});

test("the keyboard goes to the text when what opened the dialog for a time is gone or disabled by the time that it closes", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  // Two devices, and a dialog that is opened twice.
  test.setTimeout(60_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await draftFor(page, "Whose account goes");
  await expectSync(page, "Synced");
  const dialog = page.getByRole("dialog");
  const other = await otherDevice();

  // From the text of a part that another device then removes.
  await editor(page).press("ControlOrMeta+Shift+Enter");
  await expect(partField(page, 2)).toBeFocused();
  await page.keyboard.type("Second part");
  await page.keyboard.press("ControlOrMeta+Shift+S");
  await expect(dialog.getByLabel("Date and time")).toBeFocused();
  await draftRow(other, "Whose account goes").click();
  await expect(partField(other, 2)).toHaveValue("Second part");
  await other.getByRole("button", { name: "Remove part 2" }).click();
  await expect(page.locator("textarea[data-part]")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(editor(page)).toBeFocused();

  // From the button, which is disabled once the account is gone.
  const button = publishPanel(page).getByRole("button", { name: "Schedule…" });
  await button.click();
  await expect(dialog.getByLabel("Date and time")).toBeFocused();
  await backToList(other, isMobile);
  await openScreen(other, "Channels");
  await other.getByRole("button", { name: `Disconnect ${grace}` }).click();
  await other
    .getByRole("alertdialog")
    .getByRole("button", { name: "Disconnect" })
    .click();
  // The dialog hides what is behind it from the roles.
  await expect(
    page.getByRole("button", { name: "Schedule…", includeHidden: true }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(editor(page)).toBeFocused();
});

test("a draft that another device changes behind an open dialog is not scheduled as nobody has seen it", async ({
  ownPage: page,
  otherDevice,
}) => {
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await draftFor(page, "Doors open at six");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await draftRow(other, "Doors open at six").click();

  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  const time = dialog.getByLabel("Date and time");
  await time.fill("2031-05-06T09:30");
  await editor(other).fill("Doors open at seven");
  await expectSync(other, "Synced");
  // The text has arrived, behind the dialog.
  await expect(page.locator("textarea[data-part]")).toHaveValue(
    "Doors open at seven",
  );
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();

  // Without the server, and with the draft there to be looked at.
  const refused = notice(page, "A post was not scheduled");
  await expect(refused).toContainText("It was changed elsewhere");
  await expect(editor(page)).toHaveValue("Doors open at seven");

  // Nor when it cannot go out any more: the other device has taken its one
  // account out of it. Once the first notice has gone, or that would do.
  await expect(refused).toHaveCount(0, { timeout: 10_000 });
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  await time.fill("2031-05-06T09:30");
  await channelChoice(other, grace).click();
  // The dialog hides what is behind it from the roles.
  await expect(
    page.getByRole("button", { name: "Schedule…", includeHidden: true }),
  ).toBeDisabled();
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(refused).toBeVisible();
  await expect(editor(page)).toHaveValue("Doors open at seven");
  await channelChoice(other, grace).click();
  await expect(channelChoice(page, grace)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // The command palette and the menu of the queue lie over the draft too.
  const ways = [
    {
      open: () => page.keyboard.press("ControlOrMeta+k"),
      choice: page.getByRole("option", { name: "Add to queue" }),
      text: "Doors open at eight",
    },
    {
      open: () =>
        publishPanel(page)
          .getByRole("button", { name: "More ways to queue" })
          .click(),
      choice: page.getByRole("menuitem", { name: "Share next" }),
      text: "Doors open at nine",
    },
  ];
  const notQueued = notice(page, "A post was not added to the queue");
  for (const { open, choice, text } of ways) {
    await expect(notQueued).toHaveCount(0, { timeout: 10_000 });
    await open();
    await expect(choice).toBeVisible();
    await editor(other).fill(text);
    await expect(page.locator("textarea[data-part]")).toHaveValue(text);
    await choice.click();
    await expect(notQueued).toBeVisible();
    // It is still the draft that is open.
    await expect(editor(page)).toHaveValue(text);
  }

  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  await time.fill("2031-05-06T09:30");
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(notice(page, "Scheduled for")).toBeVisible();
});

test("a draft that is queued or scheduled offline stays a draft when another device has changed it meanwhile", async ({
  page,
  ownEmail,
  otherDevice,
  isMobile,
}) => {
  // Two drafts, an account and a second device come first.
  test.setTimeout(90_000);
  const connection = await connectionOf(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  const texts = ["Bring a chair", "Doors open at six"];
  for (const text of texts) {
    await draftFor(page, text);
    await backToList(page, isMobile);
  }
  await expectSync(page, "Synced");
  const other = await otherDevice();

  await connection.cut();
  await draftRow(page, "Bring a chair").click();
  await publishPanel(page)
    .getByRole("button", { name: "Add to queue" })
    .click();
  await expect(draftRow(page, "Bring a chair")).toHaveCount(0);
  await draftRow(page, "Doors open at six").click();
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  await dialog.getByLabel("Date and time").fill("2031-05-06T09:30");
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(draftRow(page, "Doors open at six")).toHaveCount(0);

  for (const text of texts) {
    await draftRow(other, text).click();
    await editor(other).fill(`${text}, or later`);
    await backToList(other, isMobile);
  }
  await expectSync(other, "Synced");
  await connection.restore();

  await expect(notice(page, "A post was not added to the queue")).toBeVisible();
  await expect(notice(page, "A post was not scheduled")).toBeVisible();
  for (const text of texts) {
    await expect(draftRow(page, `${text}, or later`)).toBeVisible();
  }
});

test("a scheduled post that another device takes back to edit behind the open dialog for another time stays the draft that it is", async ({
  ownPage: page,
  otherDevice,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  // The dialog stays open while there is a post left in the list.
  await scheduleFor2031(page, "Bring a chair");
  await scheduleFor2031(page, "Doors open at six");
  await openScreen(page, "Queue");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await openScreen(other, "Queue");

  await act(page, "Doors open at six", "Reschedule…");
  const dialog = page.getByRole("dialog", {
    name: "Schedule for another time",
  });
  await dialog.getByLabel("Date and time").fill("2032-05-06T09:30");
  await act(other, "Doors open at six", "Edit");
  await editor(other).fill("Doors open at seven, but for th");
  await expectSync(other, "Synced");
  await expect(page.locator("[data-post]")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Schedule" }).click();

  const refused = notice(page, "A post was not scheduled");
  await expect(refused).toBeVisible();
  await expect(page.locator("[data-post]")).toHaveCount(1);
  // Whoever is writing goes on.
  await expect(editor(other)).toHaveValue("Doors open at seven, but for th");

  // The notice leads to the draft, or says that somebody has deleted it.
  await openScreen(page, "Drafts");
  await expect(draftRow(page, "Doors open at seven")).toBeVisible();
  await other.getByRole("button", { name: "Delete draft" }).click();
  await expect(draftRow(page, "Doors open at seven")).toHaveCount(0);
  await refused.getByRole("button", { name: "Open" }).click();
  await expect(notice(page, "Nothing to open: the post is gone")).toBeVisible();
});

test("a time is filled in for the moment of the press, and what is half typed stays when the minute changes", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await draftFor(page, "Written before midnight");
  // Ten seconds before the end of a Tuesday in Rome.
  await page.clock.install({ time: new Date("2031-05-06T21:59:00Z") });
  await page.clock.pauseAt(new Date("2031-05-06T21:59:50Z"));
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  const field = dialog.getByLabel("Date and time");
  const tomorrow = dialog.getByRole("button", { name: "Tomorrow, 09:00" });
  await expect(tomorrow).toBeVisible();

  // Pressed on Wednesday, before the screen has looked at the time again:
  // tomorrow is Thursday.
  await page.clock.runFor(15_000);
  await tomorrow.click();
  await expect(field).toHaveValue("2031-05-08T09:00");

  // The field of a phone is chosen from and not typed into.
  if (isMobile) return;
  // A part that is taken out leaves a field that says no time, and the
  // rest of it stands, also over a minute that passes. Which part is the
  // first of the field goes by the language of the machine, and not by the
  // one that a page is given: the month, the day, the year or the hour.
  await field.focus();
  await page.keyboard.press("Backspace");
  await expect(field).toHaveValue("");
  await page.clock.runFor(61_000);
  await page.keyboard.type("11");
  await expect(field).toHaveValue(
    /^((2031-11-08|2031-05-11|0011-05-08)T09|2031-05-08T11):00$/,
  );
});

test("the Queue screen and the calendar say whose clocks their times are on, where those are not the clocks of the device", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  const text = "Read in two zones";
  await draftFor(page, text);
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  await dialog.getByLabel("Date and time").fill("2031-05-06T09:30");
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await expect(editor(page)).toHaveCount(0);

  // The workspace has the zone of this device: there is nothing to say.
  await openScreen(page, "Queue");
  const zone = page.getByText("Times are in");
  await expect(queueRow(page, text)).toContainText("Tue, 6 May 2031, 09:30");
  await expect(zone).toHaveCount(0);

  // Somebody sets it to another one, as from a device elsewhere.
  await openSchedule(page);
  await page
    .getByRole("combobox", { name: "Time zone" })
    .selectOption("Asia/Tokyo");
  await openScreen(page, "Queue");
  // The same moment, on the clocks of Tokyo, which the screen names:
  // without that, 16:30 would be read as a time of this device.
  await expect(queueRow(page, text)).toContainText("Tue, 6 May 2031, 16:30");
  await expect(zone).toHaveText(
    "Times are in Asia/Tokyo, the time zone of this workspace.",
  );
  expect(await overflowOf(page)).toBe(0);
  await page
    .getByRole("navigation", { name: "Queue" })
    .getByRole("link", { name: "Calendar" })
    .click();
  await expect(page.getByRole("region", { name: "Calendar" })).toBeVisible();
  await expect(zone).toHaveText(
    "Times are in Asia/Tokyo, the time zone of this workspace.",
  );
  // And the dialog says it for the time that it asks for.
  await page
    .getByRole("navigation", { name: "Queue" })
    .getByRole("link", { name: "List" })
    .click();
  await act(page, text, "Reschedule…");
  await expect(
    page.getByRole("dialog", { name: "Schedule for another time" }),
  ).toContainText("In the time zone of this workspace, Asia/Tokyo.");
  await page.keyboard.press("Escape");

  // A notice names the zone too. It is read on the drafts, which have
  // no line about the zone: "09:30" alone would be taken for a time of
  // this device, where it is half past two in the night.
  await openScreen(page, "Drafts");
  await draftFor(page, "Said with its zone");
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  await dialog.getByLabel("Date and time").fill("2031-05-07T09:30");
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await expect(
    notice(page, "Scheduled for Wed, 7 May 2031, 09:30 (Asia/Tokyo)"),
  ).toBeVisible();
});

test("the word queue in the command palette leads to the Queue screen, and does not pause the queue", async ({
  ownPage: page,
}) => {
  const palette = page.getByRole("dialog", { name: "Commands" });
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("queue");
  // The screen is the first of what is listed, which Enter takes: before
  // the commands that have the word in them.
  await expect(palette.getByRole("option").first()).toHaveText("Queue");
  await expect(
    palette.getByRole("option", { name: "Pause the queue" }),
  ).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Queue");
  await expect(page.getByRole("button", { name: "Pause queue" })).toBeVisible();
  await expect(page.getByText("The queue is paused.")).toHaveCount(0);

  // The command that pauses is found by what it does.
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("pause");
  await page.keyboard.press("Enter");
  await expect(page.getByText("The queue is paused.")).toBeVisible();
});

test("the command palette finds posts offline and takes the keyboard to each one", async ({
  ownPage: page,
  isMobile,
}) => {
  const { sandbox } = await workspacesOf(page);
  const channel = await connectInSandbox(page, sandbox, grace);
  const sent = await publishNow(page, sandbox, channel, "On the ferry");
  await openScreen(page, "Drafts");
  await addToQueue(page, "In the ferry queue");
  await expectSync(page, "Synced");
  await serviceWorkerAnswersFor(page);
  await page.context().setOffline(true);
  // This one exists only on the device.
  const draft = "Field notes\nThe Café by the ferry";
  await writeDraft(page, isMobile, draft);

  const palette = page.getByRole("dialog", { name: "Commands" });
  const options = palette.getByRole("option");
  const find = async (words: string) => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette.getByRole("combobox")).toBeFocused();
    await page.keyboard.type(words);
  };
  await find("queue ");
  await expect(options.first()).toHaveText("Queue");
  await expect(options.last()).toContainText("In the ferry queue");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/queue$/);

  // In the other order and without the accent. The palette's own
  // matching of commands would find nothing by these words.
  await find("ferry cafe");
  await expect(options).toContainText([/Draft.*Café by the ferry/]);
  await page.keyboard.press("Enter");
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveValue(draft);

  await find("ferry");
  await expect(options).toHaveText([/Draft/, /Queued/, /Sent/]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/queue\?post=/);
  const queued = page
    .locator("[data-post]")
    .filter({ hasText: "In the ferry queue" });
  await expect(queued).toBeFocused();

  // The keyboard has left the row. Asking for it again takes it back,
  // even though the address is already that of the post.
  await page.keyboard.press("Tab");
  await find("ferry queue");
  await page.keyboard.press("Enter");
  await expect(queued).toBeFocused();

  // The navigation clears the choice in the address, on both screens.
  // The next search can bring the very same row back into view.
  await openScreen(page, "Queue");
  await expect(page).toHaveURL("/queue");
  await find("ferry queue");
  await page.keyboard.press("Enter");
  await expect(queued).toBeFocused();

  await find("ferry");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/sent?post=${sent.post.id}`);
  await expect(sentPost(page, "On the ferry")).toBeFocused();
  await openScreen(page, "Sent");
  await expect(page).toHaveURL("/sent");
  await find("ferry");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(sentPost(page, "On the ferry")).toBeFocused();
});

test("the keys and the command palette schedule the open draft, and a draft that cannot go out is not offered", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("By the keys");
  // No account is chosen: nothing can be scheduled.
  await expect(
    publishPanel(page).getByRole("button", { name: "Schedule…" }),
  ).toBeDisabled();
  await expect(
    publishPanel(page).getByRole("button", { name: "Add to queue" }),
  ).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Commands" });
  await expect(
    palette.getByRole("option", { name: "Pause the queue" }),
  ).toBeVisible();
  await expect(palette.getByRole("option", { name: "Schedule…" })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");

  await channelChoice(page, grace).click();
  await editor(page).focus();
  await page.keyboard.press("ControlOrMeta+Shift+S");
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  await expect(dialog).toBeVisible();
  // Escape leaves the draft as it is.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(editor(page)).toHaveValue("By the keys");

  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("option", { name: "Schedule…" }).click();
  await dialog.getByLabel("Date and time").fill("2031-05-06T09:30");
  // Enter in the field schedules.
  await dialog.getByLabel("Date and time").press("Enter");
  await expect(editor(page)).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("option", { name: "Pause the queue" }).click();
  await openScreen(page, "Queue");
  await expect(page.getByText("The queue is paused.")).toBeVisible();
  // A post with a time of its own keeps it while the queue is paused.
  await expect(queueRow(page, "By the keys")).toContainText(
    "Tue, 6 May 2031, 09:30",
  );
});

test("posts are added to the queue, take its slots in their order, are reordered, paused, sent now and deleted", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);

  // Without posting times the queue has no time for a post, and says
  // where to set them.
  await openScreen(page, "Queue");
  await expect(page.getByText("Nothing scheduled")).toBeVisible();
  await page.getByRole("link", { name: "Set posting times" }).click();
  await addTime(page, "09:00", everyDay);
  await addTime(page, "17:00", everyDay);

  await openScreen(page, "Drafts");
  await addToQueue(page, "First");
  await expect(notice(page, "Added to the queue")).toBeVisible();
  await addToQueue(page, "Second");
  // Shared next: it goes to the front.
  await draftFor(page, "Third");
  await publishPanel(page)
    .getByRole("button", { name: "More ways to queue" })
    .click();
  await page.getByRole("menuitem", { name: /Share next/ }).click();
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Queue");
  await expectSync(page, "Synced");
  expect(await queueTitles(page)).toEqual(["Third", "First", "Second"]);
  await expect(queueRow(page, "Third")).toContainText("Queue · 1");
  await expect(queueRow(page, "Second")).toContainText("Queue · 3");
  // Each has a slot of its own: the times of the day take turns.
  const times = await queueTimes(page);
  expect(times).toHaveLength(3);
  for (const time of times) expect(time).toMatch(/, (09|17):00$/);
  expect(new Set(times).size).toBe(3);

  // Moved up, a post takes the slot of the one that it passes: the
  // order of the posts changes, and the times stay where they are.
  await page.getByRole("button", { name: "Move “Second” up" }).click();
  await expect
    .poll(() => queueTitles(page))
    .toEqual(["Third", "Second", "First"]);
  expect(await queueTimes(page)).toEqual(times);
  await act(page, "First", "Move to the top");
  await expect
    .poll(() => queueTitles(page))
    .toEqual(["First", "Third", "Second"]);
  // The first cannot go further up, and the last no further down.
  await expect(
    page.getByRole("button", { name: "Move “First” up" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Move “Second” down" }),
  ).toBeDisabled();
  await expectSync(page, "Synced");
  expect(await queueTitles(page)).toEqual(["First", "Third", "Second"]);
  expect(await queueTimes(page)).toEqual(times);
  expect(await overflowOf(page)).toBe(0);

  // Paused, the queue says so plainly, and no post of it has a time.
  await page.getByRole("button", { name: "Pause queue" }).click();
  await expect(page.getByText("The queue is paused.")).toBeVisible();
  expect(await queueTimes(page)).toEqual(["Paused", "Paused", "Paused"]);
  await expectSync(page, "Synced");
  expect(await queueTimes(page)).toEqual(["Paused", "Paused", "Paused"]);
  await page.getByRole("button", { name: "Resume queue" }).click();
  await expect(page.getByText("The queue is paused.")).toHaveCount(0);
  await expect.poll(() => queueTimes(page)).toEqual(times);

  // Sent now, a post leaves the queue for the Sent screen, and the
  // others close up.
  await act(page, "First", "Send now");
  await expect.poll(() => queueTitles(page)).toEqual(["Third", "Second"]);
  await expect(queueRow(page, "Third")).toContainText("Queue · 1");

  // Deleted, a post can be brought back, to the place that it had.
  await act(page, "Third", "Delete");
  await expect.poll(() => queueTitles(page)).toEqual(["Second"]);
  await notice(page, "Scheduled post deleted")
    .getByRole("button", { name: "Undo" })
    .click();
  await expect.poll(() => queueTitles(page)).toEqual(["Third", "Second"]);
  await expectSync(page, "Synced");
  expect(await queueTitles(page)).toEqual(["Third", "Second"]);

  // Edit takes a post back to the drafts and opens it.
  await act(page, "Second", "Edit");
  await expect(editor(page)).toHaveValue("Second");
  // By the title of the tab: on a phone the editor covers the header.
  await expect(page).toHaveTitle(/^Drafts · /);
  await backToList(page, isMobile);

  await openScreen(page, "Sent");
  await expect(sentPost(page, "First")).toContainText("Sent");
  await openScreen(page, "Simulator");
  await expect(feedOf(page, grace)).toContainText("First");
});

/** Writes a draft and schedules it for a time in 2031, from its editor. */
async function scheduleFor2031(page: Page, text: string) {
  await draftFor(page, text);
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  await dialog.getByLabel("Date and time").fill("2031-05-06T09:30");
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await expect(editor(page)).toHaveCount(0);
}

test("a queued post is called by what its accounts get, and is read in its row, with every version, while the keys of the list go on working", async ({
  ownPage: page,
}) => {
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  // Each account has a text of its own, so nobody gets the post's.
  await draftFor(page, "Hold until Tuesday");
  await channelChoice(page, graceOnBluesky).click();
  for (const [handle, text] of [
    [grace, "Version 2 is out\n#release"],
    [graceOnBluesky, "Out now"],
  ] as const) {
    await customizeFor(page, handle);
    await page.getByRole("textbox", { name: `Text for ${handle}` }).fill(text);
  }
  await page
    .getByLabel(/^Image or video files for/)
    .setInputFiles([file("red.png", png(80, 60))]);
  const attached = page.getByRole("list", { name: /^Images of / });
  await attached.getByRole("textbox").fill("The red line");
  await expect(attached.getByRole("status")).toHaveCount(0, {
    timeout: 30_000,
  });
  await publishPanel(page)
    .getByRole("button", { name: "Add to queue" })
    .click();
  await expect(editor(page)).toHaveCount(0);
  await addToQueue(page, "Another post");
  await expectSync(page, "Synced");

  // Loaded anew, so that no picture is left from the editor.
  const pictures: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/thumbnail")) pictures.push(request.url());
  });
  await page.goto("/queue");
  const row = queueRow(page, "Version 2 is out");
  await expect(row).toContainText("2 versions");
  await expect(row).not.toContainText("Hold until Tuesday");
  const whole = row.getByRole("button", { name: /^What goes out/ });
  await expect(whole).toHaveAttribute("aria-expanded", "false");
  expect(pictures).toEqual([]);

  await whole.press("Enter");
  await expect(whole).toHaveAttribute("aria-expanded", "true");
  const versions = row.getByRole("list", { name: "What goes out" });
  await expect(versions.locator("> li")).toHaveText([
    /@grace@mastodon.example.*Version 2 is out\n#release/,
    /@grace.bsky.test.*Out now.*The red line/,
  ]);
  await expect(versions.locator("[data-mark=hashtag]")).toHaveText("#release");
  await expect(versions.locator("img")).toHaveCount(1);
  expect(pictures).toHaveLength(1);
  expect(await overflowOf(page)).toBe(0);

  // The keyboard is still where it was, and the keys of the row are its.
  await expect(whole).toBeFocused();
  await page.keyboard.press("s");
  await expect(page.getByRole("dialog")).toContainText(
    "Schedule for another time",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // A post that is moved stays open.
  await row.getByRole("button", { name: /down$/ }).click();
  await expect(queueRows(page).nth(1)).toContainText("Out now");
  await expect(whole).toHaveAttribute("aria-expanded", "true");
});

test("a deleted scheduled post is only put aside while its Undo is offered, and deleted when that has passed", async ({
  ownPage: page,
}) => {
  // The notice with the Undo stays for ten seconds, which this waits out.
  test.slow();
  const { sandbox } = await workspacesOf(page);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await scheduleFor2031(page, "Not after all");
  await openScreen(page, "Queue");
  await expect(queueRow(page, "Not after all")).toBeVisible();

  await act(page, "Not after all", "Delete");
  const undo = notice(page, "Scheduled post deleted");
  await expect(undo).toBeVisible();
  // It is gone from the screen at once, and the server has it still:
  // put aside, for the Undo to take back.
  await expect(queueRows(page)).toHaveCount(0);
  await expect(page.getByText("Nothing scheduled")).toBeVisible();
  await expectSync(page, "Synced");
  expect(await postsOf(page, sandbox)).toMatchObject([
    { status: "scheduled", trashedAt: expect.any(Number) },
  ]);

  // When the notice has gone, nobody can take the deletion back, and
  // the post is deleted for good.
  await expect(undo).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(() => postsOf(page, sandbox)).toEqual([]);
  // Nowhere else either: not in the drafts, where a copy would be.
  await openScreen(page, "Drafts");
  await expect(draftRow(page, "Not after all")).toHaveCount(0);
});

test("an Undo after a delete that the server refused says where the post is, in one notice of the refusal, and leads there", async ({
  page,
  ownEmail,
  otherDevice,
  isMobile,
}) => {
  // Before the app opens its socket, which this is put in the way of.
  const connection = await connectionOf(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await scheduleFor2031(page, "Taken back");
  await openScreen(page, "Queue");
  await expectSync(page, "Synced");

  // While this device has no connection, another takes the post back to
  // the drafts.
  await connection.cut();
  await expectSync(page, /Offline/);
  const other = await otherDevice();
  await openScreen(other, "Queue");
  await act(other, "Taken back", "Back to drafts");
  await expectSync(other, "Synced");

  // This one has not heard, and deletes the post from its queue.
  await act(page, "Taken back", "Delete");
  await expect(queueRows(page)).toHaveCount(0);
  await connection.restore();

  // The server did not delete a draft of somebody's from a Queue screen.
  // The device is told once, and what is true: not that the post went
  // out.
  const refusal = notice(page, "A scheduled post was not deleted");
  await expect(refusal).toContainText(
    "This post is back in the drafts: somebody took it back.",
  );
  // Closed, as a person does who has read it: it lies over the notice
  // with the Undo.
  await refusal.getByRole("button", { name: "Close toast" }).click();
  await expect(refusal).toHaveCount(0);
  // The Undo has nothing to take back, and says where the post is.
  await notice(page, "Scheduled post deleted")
    .getByRole("button", { name: "Undo" })
    .click();
  const nothing = notice(page, "Nothing to undo: the post was not deleted");
  await expect(nothing).toContainText(
    "Somebody had taken it back to the drafts before the delete reached pigy.",
  );
  // Read once the server has answered everything that the Undo made of
  // it: no second refusal has come, of something that followed the
  // delete, as a post that was not moved in the queue.
  await expectSync(page, "Synced");
  await expect(
    page
      .getByRole("listitem")
      .filter({ hasText: /A (scheduled |deleted )?post was not/ }),
  ).toHaveCount(0);

  await nothing.getByRole("button", { name: "Open" }).click();
  // By the title of the tab: on a phone the editor covers the header.
  await expect(page).toHaveTitle(/^Drafts · /);
  await expect(editor(page)).toHaveValue("Taken back");
  await backToList(page, isMobile);
  // The other device has it as it left it: a draft.
  await openScreen(other, "Drafts");
  await expect(draftRow(other, "Taken back")).toBeVisible();
});

test("a post is queued without a connection, with the time that the queue will give it, and stays when the device is back", async ({
  page,
  ownEmail,
}) => {
  // Before the app opens its socket, which this is put in the way of.
  const connection = await connectionOf(page);
  await signIn(page, ownEmail);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openSchedule(page);
  await addTime(page, "09:00", everyDay);
  await expectSync(page, "Synced");
  await connection.cut();
  await expectSync(page, /Offline/);

  await openScreen(page, "Drafts");
  await addToQueue(page, "Written offline");
  await openScreen(page, "Queue");
  // The device has given it the next slot itself.
  const row = queueRow(page, "Written offline");
  await expect(row).toContainText(/, 09:00/);
  await page.getByRole("button", { name: "Pause queue" }).click();
  await expect(row).toContainText("Paused");
  await page.getByRole("button", { name: "Resume queue" }).click();

  await connection.restore();
  await expectSync(page, "Synced");
  // The server took the post and gave it the slot.
  await expect(row).toContainText(/, 09:00/);
  await expect(row).toContainText("Queue · 1");
});

test("the server publishes a scheduled post by itself when its time has come", async ({
  ownPage: page,
}) => {
  const { sandbox } = await workspacesOf(page);
  const channel = await connectInSandbox(page, sandbox, grace);

  // Scheduled a few seconds ahead, as a client of the sync protocol:
  // the field of the app goes by minutes. Nobody asks for it to be
  // published. This is the one test that waits for a time to come.
  const before = Date.now();
  const published = await publishNow(
    page,
    sandbox,
    channel,
    "Out by itself",
    4000,
  );

  expect(published.post.status).toBe("sent");
  expect(published.targets).toMatchObject([{ status: "sent", error: null }]);
  // Not before its time.
  expect(Date.now() - before).toBeGreaterThanOrEqual(4000);
  await page.goto("/sent");
  await expect(sentPost(page, "Out by itself")).toContainText("Sent");
  // It is not in the queue any more.
  await openScreen(page, "Queue");
  await expect(queueRows(page)).toHaveCount(0);
});

/** The names of a day as the calendar says them. */
function dayNames(page: Page, date: Date) {
  return page.evaluate((time) => {
    const say = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(undefined, {
        ...options,
        timeZone: "Europe/Rome",
      }).format(time);
    return {
      day: say({ weekday: "long", day: "numeric", month: "long" }),
      month: say({ month: "long", year: "numeric" }),
    };
  }, date.getTime());
}

test("the calendar shows what is scheduled and what went out on their days, a month as a grid or as its days on a phone", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await publishDraft(page, "Out today", grace);

  // The fifteenth of the month after next, at 09:30 in Rome. The grid of
  // next month begins with the last days of this one, today among them now
  // and then.
  const now = new Date();
  const later = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 15, 12),
  );
  const date = later.toISOString().slice(0, 10);
  await draftFor(page, "In two months");
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  await dialog.getByLabel("Date and time").fill(`${date}T09:30`);
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Queue");
  await page
    .getByRole("navigation", { name: "Queue" })
    .getByRole("link", { name: "Calendar" })
    .click();
  const calendar = page.getByRole("region", { name: "Calendar" });
  const today = await dayNames(page, now);
  const then = await dayNames(page, later);
  /** The day of the calendar that is called `name`. */
  const dayOf = (name: string) =>
    isMobile
      ? calendar.getByRole("listitem").filter({ hasText: name })
      : calendar.getByRole("cell", { name });

  // This month, with what went out today. The later post is not in
  // it.
  await expect(calendar.getByRole("heading", { level: 2 })).toHaveText(
    today.month,
  );
  await expect(dayOf(today.day)).toContainText("Out today");
  await expect(dayOf(today.day)).toContainText("Sent");
  await expect(calendar.getByText("In two months")).toHaveCount(0);
  expect(await overflowOf(page)).toBe(0);

  await calendar.getByRole("button", { name: "Next month" }).click();
  await calendar.getByRole("button", { name: "Next month" }).click();
  await expect(calendar.getByRole("heading", { level: 2 })).toHaveText(
    then.month,
  );
  await expect(dayOf(then.day)).toContainText("09:30");
  await expect(dayOf(then.day)).toContainText("In two months");
  await expect(dayOf(then.day)).toContainText("Scheduled");
  await expect(calendar.getByText("Out today")).toHaveCount(0);
  expect(await overflowOf(page)).toBe(0);

  // "Today" leads back, and a post of the calendar to where it is.
  await calendar.getByRole("button", { name: "Today" }).click();
  await expect(calendar.getByRole("heading", { level: 2 })).toHaveText(
    today.month,
  );
  await dayOf(today.day)
    .getByRole("link", { name: /Out today/ })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sent");
  await expect(sentPost(page, "Out today")).toBeVisible();
});

test("a day of the calendar begins a draft that is meant for it, which is scheduled for that day when the person says so", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "a phone has the days with a post, and no grid");
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openSchedule(page);
  await addTime(page, "10:30", ["Thursday"]);
  const calendar = page.getByRole("region", { name: "Calendar" });
  // A year in which the days are known, and far from over: a Thursday,
  // which has a posting time, and a Friday, which has none.
  const write = async (day: string) => {
    await page.goto("/queue/calendar?month=2099-01");
    await calendar.getByRole("cell", { name: day }).hover();
    const button = calendar.getByRole("button", { name: `Write for ${day}` });
    // The buttons of the other days are there for the keyboard alone.
    await expect(button).toHaveCSS("opacity", "1");
    await button.click();
    await expect(editor(page)).toBeFocused();
    await expect(publishPanel(page)).toContainText(
      `Meant for ${day.replace(" ", ", ")} 2099.`,
    );
  };
  await write("Thursday 15 January");
  await write("Friday 16 January");
  // An untouched draft is used again, for the other day and for none.
  await expect(draftRow(page, "Empty draft")).toHaveCount(1);
  await page.getByRole("button", { name: "New draft" }).click();
  await expect(publishPanel(page)).not.toContainText("Meant for");
  await expect(draftRow(page, "Empty draft")).toHaveCount(1);

  await write("Friday 16 January");
  await editor(page).fill("For the day");
  await chooseChannel(page, grace);
  const field = page.getByRole("dialog").getByLabel("Date and time");
  const schedule = publishPanel(page).getByRole("button", {
    name: "Schedule…",
  });
  await schedule.click();
  await expect(field).toHaveValue("2099-01-16T09:00");
  await page.keyboard.press("Escape");
  // The device remembers the day, for somebody who comes back to it.
  await write("Thursday 15 January");
  await editor(page).fill("For the other day");
  await chooseChannel(page, grace);
  await page.reload();
  await expect(publishPanel(page)).toContainText(
    "Meant for Thursday, 15 January 2099.",
  );
  await schedule.click();
  await expect(field).toHaveValue("2099-01-15T10:30");
  await page.keyboard.press("Enter");
  await expect(notice(page, "Scheduled for Thu, 15 Jan 2099")).toBeVisible();
  // A day that is over offers nothing.
  await page.goto("/queue/calendar?month=2020-01");
  await expect(
    calendar.getByRole("cell", { name: "Wednesday 1 January" }),
  ).toBeVisible();
  await expect(calendar.getByRole("button", { name: /^Write/ })).toHaveCount(0);
});

test("every post of a day can be reached from the calendar, which brings it into view in the queue and gives it the focus", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  const { sandbox } = await workspacesOf(page);
  const channel = await connectInSandbox(page, sandbox, grace);
  // Seven posts on the fifteenth of last month, which the server holds
  // because they missed their time: the way to several posts on one day
  // that needs no dialog for each. In the queue they are more than fit
  // into a window.
  const now = new Date();
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 10);
  for (let post = 1; post <= 7; post += 1) {
    const time = day + post * 60_000;
    await publishNow(page, sandbox, channel, `Post ${post}`, time - Date.now());
  }
  const { day: name } = await dayNames(page, new Date(day));

  await page.goto("/queue/calendar");
  const calendar = page.getByRole("region", { name: "Calendar" });
  await calendar.getByRole("button", { name: "Previous month" }).click();
  const wide = page.viewportSize();
  if (!isMobile && wide) {
    // Three are in the grid, and the count of the others shows the day.
    const cell = calendar.getByRole("cell", { name });
    await expect(cell.getByRole("link")).toHaveCount(3);
    const more = cell.getByRole("button", { name: `4 more on ${name}` });
    await more.press("Enter");
    const posts = page.getByRole("dialog", { name });
    await expect(posts.getByRole("link")).toHaveCount(7);
    // By the keyboard alone: into the posts, and back out of them.
    await expect(posts.getByRole("link").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(posts).toHaveCount(0);
    await expect(more).toBeFocused();

    // On a tablet a column has no room for a title: the days are a list.
    await page.setViewportSize({ width: 820, height: 1000 });
    await expect(calendar.getByRole("table")).toHaveCount(0);
    await expect(calendar.getByRole("link", { name: "Post 7" })).toBeVisible();
    await page.setViewportSize(wide);

    await more.click();
    await posts.getByRole("link", { name: "Post 7" }).click();
  } else {
    await calendar.getByRole("link", { name: "Post 7" }).click();
  }

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Queue");
  // The row, which is the item around the article that names the post.
  const rowOf = (text: string) =>
    page
      .getByRole("list", { name: "Scheduled posts" })
      .locator("[data-post]")
      .filter({ has: page.getByRole("article", { name: text }) });
  await expect(rowOf("Post 7")).toBeFocused();
  await expect(rowOf("Post 7")).toBeInViewport({ ratio: 1 });
  // The list is the section that is shown, also with a post in the address.
  await expect(
    page
      .getByRole("navigation", { name: "Queue" })
      .getByRole("link", { name: "List" }),
  ).toHaveAttribute("aria-current", "page");
  expect(await overflowOf(page)).toBe(0);

  // Once: the person moves on, and a change of the list, which draws it
  // again, does not take the keyboard back to the post.
  await page.keyboard.press("k");
  await expect(rowOf("Post 6")).toBeFocused();
  await rowOf("Post 1").getByRole("button", { name: "Actions for" }).click();
  await page.getByRole("menuitem", { name: "Back to drafts" }).click();
  await expect(queueRows(page)).toHaveCount(6);
  await expect(rowOf("Post 7")).not.toBeFocused();

  // Again when the address comes back to it, from one without a post.
  await page
    .getByRole("navigation", { name: "Queue" })
    .getByRole("link", { name: "List" })
    .click();
  await expect(page).toHaveURL(/\/queue$/);
  await page.goBack();
  await expect(rowOf("Post 7")).toBeFocused();

  // A post that leaves the queue elsewhere while it is on screen, as for
  // a device that was behind when the address was opened: the screen says
  // where it is, also when the address is opened after that, and leads
  // there.
  const other = await otherDevice();
  await openScreen(other, "Queue");
  await act(other, "Post 7", "Back to drafts");
  const away = page.getByText(/^The post you opened/);
  await expect(away).toContainText("is a draft again.");
  await expect(queueRows(page)).toHaveCount(5);
  await page.reload();
  await expect(away).toContainText("is a draft again.");
  await page.getByRole("link", { name: "Open the draft" }).click();
  await expect(editor(page)).toHaveValue("Post 7");

  // The way back from a post is to the month that it was opened in.
  await page.goto("/queue/calendar");
  await calendar.getByRole("button", { name: "Previous month" }).click();
  const month = calendar.getByRole("heading", { level: 2 });
  const shown = await month.textContent();
  await calendar.getByRole("link", { name: "Post 2" }).click();
  await expect(rowOf("Post 2")).toBeFocused();
  // What is done with the post here needs no word about where it is, also
  // once something is done with another post.
  await act(page, "Post 2", "Back to drafts");
  await expect(queueRows(page)).toHaveCount(4);
  await act(page, "Post 3", "Back to drafts");
  await expect(queueRows(page)).toHaveCount(3);
  await expect(away).toHaveCount(0);
  // Whoever comes back to its address later is told.
  await page
    .getByRole("navigation", { name: "Queue" })
    .getByRole("link", { name: "List" })
    .click();
  await expect(page).toHaveURL(/\/queue$/);
  await page.goBack();
  await expect(away).toContainText("is a draft again.");
  await page.goBack();
  await expect(month).toHaveText(shown ?? "");
  // The month of today needs no address, and has none.
  await calendar.getByRole("button", { name: "Today" }).click();
  await expect(page).toHaveURL(/\/queue\/calendar$/);
});

/** What the editor says of when its draft was to go out. */
function wasLine(page: Page) {
  return publishPanel(page).getByText(/^Was (scheduled|queued|in)/);
}

/** How many posts the device remembers that of. */
function remembered(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      Object.keys(localStorage).filter((key) =>
        key.startsWith("pigy-was-scheduled"),
      ).length,
  );
}

test("a post that is taken out of the queue to be edited says when it was to go out, also after a reload, and goes back to its place", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openSchedule(page);
  await addTime(page, "09:00", everyDay);
  await openScreen(page, "Drafts");
  for (const text of ["First", "Second", "Third"]) await addToQueue(page, text);

  await openScreen(page, "Queue");
  const times = await queueTimes(page);
  await act(page, "Second", "Edit");
  await expect(wasLine(page)).toContainText(/^Was queued for .+, 09:00\./);
  // The keyboard is in the text, and whoever does not see the line hears
  // it there.
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveAccessibleDescription(
    /^The post goes to .+\. Was queued for .+ As a draft it does not go out\.$/,
  );
  await editor(page).fill("Second, corrected");
  // Another draft was never in the queue, and says nothing.
  await backToList(page, isMobile);
  await page.getByRole("button", { name: "New draft" }).click();
  await expect(editor(page)).toHaveValue("");
  await expect(wasLine(page)).toHaveCount(0);
  await backToList(page, isMobile);
  // Back at the first one, and after a reload of the page.
  await draftRow(page, "Second, corrected").click();
  await expect(wasLine(page)).toBeVisible();
  await expectSync(page, "Synced");
  await page.reload();
  await expect(wasLine(page)).toBeVisible();
  expect(await overflowOf(page)).toBe(0);

  await publishPanel(page).getByRole("button", { name: "Put back" }).click();
  await expect(notice(page, "Back in the queue")).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  await openScreen(page, "Queue");
  // Between the two that it was between, with the times as they were,
  // and the server says so too.
  await expectSync(page, "Synced");
  expect(await queueTitles(page)).toEqual([
    "First",
    "Second, corrected",
    "Third",
  ]);
  expect(await queueTimes(page)).toEqual(times);

  // Two that were next to each other, in the order they were taken out.
  await act(page, "First", "Edit");
  await backToList(page, isMobile);
  await openScreen(page, "Queue");
  await act(page, "Second, corrected", "Edit");
  await backToList(page, isMobile);
  for (const text of ["First", "Second, corrected"]) {
    await draftRow(page, text).click();
    await publishPanel(page).getByRole("button", { name: "Put back" }).click();
    await expect(editor(page)).toHaveCount(0);
  }
  await openScreen(page, "Queue");
  expect(await queueTitles(page)).toEqual([
    "First",
    "Second, corrected",
    "Third",
  ]);
});

test("a post with a time of its own is put back at that time, asks for another once it has passed, and says nothing when it was taken back on purpose", async ({
  ownPage: page,
}) => {
  const { sandbox } = await workspacesOf(page);
  const channel = await connectInSandbox(page, sandbox, grace);
  // First in the app, which gives the workspace the zone of the device:
  // a client of the protocol does not, and times would be said in UTC.
  await openScreen(page, "Drafts");
  await scheduleFor2031(page, "In spring");
  await expectSync(page, "Synced");
  // One that the server holds, because its time was two hours ago.
  await publishNow(page, sandbox, channel, "Too late", -2 * 60 * 60 * 1000);

  await openScreen(page, "Queue");
  await act(page, "In spring", "Edit");
  await expect(wasLine(page)).toContainText(
    "Was scheduled for Tue, 6 May 2031, 09:30.",
  );
  // For another time, the dialog begins with the one that it had.
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule this post" });
  const field = dialog.getByLabel("Date and time");
  await expect(field).toHaveValue("2031-05-06T09:30");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await publishPanel(page).getByRole("button", { name: "Put back" }).click();
  await expect(editor(page)).toHaveCount(0);
  await openScreen(page, "Queue");
  await expect(queueRow(page, "In spring")).toContainText(
    "Tue, 6 May 2031, 09:30",
  );

  // Taken back on purpose, it is a draft like any other.
  await act(page, "In spring", "Back to drafts");
  await notice(page, "Back in the drafts")
    .getByRole("button", { name: "Open" })
    .click();
  await expect(editor(page)).toHaveValue("In spring");
  await expect(wasLine(page)).toHaveCount(0);

  // A time that has passed cannot be given back: the dialog asks.
  await page.goto("/queue");
  await act(page, "Too late", "Edit");
  await expect(wasLine(page)).toBeVisible();
  await publishPanel(page)
    .getByRole("button", { name: "Schedule again…" })
    .click();
  await field.fill("2031-06-07T18:15");
  await dialog.getByRole("button", { name: "Schedule" }).click();
  await openScreen(page, "Queue");
  await expect(queueRow(page, "Too late")).toContainText(
    "Sat, 7 Jun 2031, 18:15",
  );
  await expectSync(page, "Synced");

  // The Undo of a draft that is deleted brings it back as another post,
  // which was to go out at the same time.
  await act(page, "Too late", "Edit");
  await expect(wasLine(page)).toBeVisible();
  await page.getByRole("button", { name: "Delete draft" }).click();
  await notice(page, "Draft deleted")
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(editor(page)).toHaveValue("Too late");
  await expect(wasLine(page)).toContainText("Sat, 7 Jun 2031, 18:15");
  await expectSync(page, "Synced");

  // Nothing of it stays on the device for whoever comes next.
  expect(await remembered(page)).toBe(1);
  await page.goto("/settings");
  await page
    .getByRole("button", { name: "Account" })
    .filter({ visible: true })
    .click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in/);
  expect(await remembered(page)).toBe(0);
});

test("a post that cannot be put back because the workspace is full stays open as the draft that it is, and says when it was to go out", async ({
  ownPage: page,
}) => {
  const { sandbox } = await workspacesOf(page);
  await connectInSandbox(page, sandbox, grace);
  await openScreen(page, "Drafts");
  await scheduleFor2031(page, "In spring");
  await openScreen(page, "Queue");
  await act(page, "In spring", "Edit");
  await expect(wasLine(page)).toBeVisible();
  await expectSync(page, "Synced");

  // As many other scheduled posts as a workspace can have. Only the page
  // hears of them, in what the server says, and the server, which has
  // room, does not hear what the page asks for.
  const others = Array.from({ length: 500 }, (_, index) => ({
    op: "put",
    table: "post",
    row: {
      id: `01900000-0000-7000-8000-${String(index).padStart(12, "0")}`,
      status: "scheduled",
      createdAt: 1,
      updatedAt: 1,
      mode: "custom",
      dueAt: Date.UTC(2032, 0, 1),
      queuePosition: null,
      heldAt: null,
      trashedAt: null,
    },
  }));
  await page.routeWebSocket(/\/sync\//, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (JSON.parse(String(message)).type !== "mutate") server.send(message);
    });
    server.onMessage((message) => {
      const said = JSON.parse(String(message));
      if (said.type === "patch") said.changes.push(...others.splice(0));
      socket.send(JSON.stringify(said));
    });
  });
  await page.reload();
  await expect(wasLine(page)).toBeVisible();
  await expectSync(page, "Synced");

  await publishPanel(page).getByRole("button", { name: "Put back" }).click();
  await expect(notice(page, "A post was not scheduled")).toContainText(
    "A workspace has at most 500 scheduled posts.",
  );
  await expect(editor(page)).toHaveValue("In spring");
  await expect(notice(page, "Scheduled for")).toHaveCount(0);
  // Nothing waits to be sent, which would schedule the post when another
  // one has gone out: what is typed is the only change.
  await expectSync(page, "Synced");
  await editor(page).fill("In spring, corrected");
  await expectSync(page, "Syncing 1 change");
  await page.reload();
  await expect(wasLine(page)).toContainText("Tue, 6 May 2031, 09:30");
});

test("the word inbox in the command palette leads to the Inbox screen", async ({
  ownPage: page,
}) => {
  const palette = page.getByRole("dialog", { name: "Commands" });
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("inbox");
  // The screen whose name was typed in full is the first of what is
  // listed, which Enter takes.
  await expect(palette.getByRole("option").first()).toHaveText("Inbox");
  await page.keyboard.press("Enter");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Inbox");
});

test("what was shared to pigy and saved as a draft is queued from its editor like any draft, and the next draft is a new one", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);

  // As Android opens pigy for what another app shares.
  await page.goto(
    `/share?${new URLSearchParams({ text: "Shared from elsewhere" })}`,
  );
  await page.getByRole("button", { name: "Save as draft" }).click();
  await expect(editor(page)).toHaveValue("Shared from elsewhere");

  // The draft that the share made has what every draft has: accounts to
  // choose, and the ways to say when it goes out.
  await channelChoice(page, grace).click();
  await expect(
    publishPanel(page).getByRole("button", { name: "Schedule…" }),
  ).toBeEnabled();
  await publishPanel(page)
    .getByRole("button", { name: "Add to queue" })
    .click();
  // Queued, it is a draft no more: the editor closes, and the list of
  // the drafts is empty.
  await expect(editor(page)).toHaveCount(0);
  await expect(draftRow(page, "Shared from elsewhere")).toHaveCount(0);

  // "New draft" makes a draft of its own, and does not open the post
  // that left the drafts.
  await page.getByRole("button", { name: "New draft" }).click();
  await expect(editor(page)).toHaveValue("");
  await editor(page).fill("Written here");
  await backToList(page, isMobile);
  await expect(draftRow(page, "Written here")).toBeVisible();

  await openScreen(page, "Queue");
  // The server took all of it: nothing was refused.
  await expectSync(page, "Synced");
  expect(await queueTitles(page)).toEqual(["Shared from elsewhere"]);
});

test("a scheduled post that missed its time is told of in the inbox, which leads to the queue, and no more once it is sent", async ({
  ownPage: page,
}) => {
  const { sandbox } = await workspacesOf(page);
  const channel = await connectInSandbox(page, sandbox, grace);
  // Scheduled for two hours ago, as a client of the sync protocol: a
  // device does that which was without a connection that long. The
  // server holds such a post, and no test can move its clock to get one
  // that it finds late by itself.
  const late = await publishNow(
    page,
    sandbox,
    channel,
    "Too late for the morning",
    -2 * 60 * 60 * 1000,
  );
  expect(late.post).toMatchObject({ status: "scheduled" });
  expect(late.post.heldAt).not.toBeNull();

  // On the Queue screen the way to the inbox counts it, next to the
  // button that pauses the queue: no page is wider than its window, on a
  // phone least of all, also when the button has its longer words.
  await page.goto("/queue");
  await expect(inboxLink(page)).toHaveAccessibleName(/^Inbox,? 1 unread$/);
  expect(await overflowOf(page)).toBe(0);
  await page.getByRole("button", { name: "Pause queue" }).click();
  await expect(
    page.getByRole("button", { name: "Resume queue" }),
  ).toBeVisible();
  expect(await overflowOf(page)).toBe(0);

  await openInbox(page);
  const item = inboxItem(page, "A scheduled post missed its time");
  await expect(item).toHaveAttribute("data-unread", "true");
  await expect(item).toContainText("Too late for the morning");
  expect(await overflowOf(page)).toBe(0);

  // To where it is decided: the post on the Queue screen, which marks it.
  await item.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Queue");
  const row = queueRow(page, "Too late for the morning");
  await expect(queueItem(page, "Too late for the morning")).toBeFocused();
  await expect(row).toContainText("Missed");
  // Going there was reading it.
  await expect(inboxLink(page)).toHaveAccessibleName("Inbox");

  // Its button for another time is what the dialog gives the keyboard back
  // to, as long as the post is one that missed its time.
  const again = row.getByRole("button", { name: "Reschedule…" });
  await again.click();
  await page.keyboard.press("Escape");
  await expect(again).toBeFocused();

  // Sent after all, the post has nothing left to decide: the inbox says
  // nothing of it, also once the server has had its say.
  await row.getByRole("button", { name: "Send now" }).click();
  await expect(queueRows(page)).toHaveCount(0);
  await expectSync(page, "Synced");
  await openInbox(page);
  await expect(
    page.getByRole("heading", { name: "Nothing needs your attention" }),
  ).toBeVisible();
  await page.goto("/sent");
  await expect(sentPost(page, "Too late for the morning")).toContainText(
    "Sent",
  );
});
