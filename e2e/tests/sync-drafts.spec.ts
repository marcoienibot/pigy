import {
  backToList,
  breakStorage,
  connectionOf,
  draftRow,
  draftRows,
  editor,
  expectSync,
  holdDeletions,
  holdStorage,
  localData,
  selectionOf,
  silentWindow,
  syncSockets,
  writeDraft,
} from "../app.ts";
import { expect, type Page, signIn, test } from "../fixtures.ts";

// The drafts of one person on several devices and in several tabs, with
// and without a connection. What the server and the client say to each
// other is tested in apps/worker and packages/core: these tests are about
// what a person sees.

test("a draft made on one device appears on another without a reload", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  const other = await otherDevice();
  await expect(
    other.getByRole("heading", { name: "No drafts yet" }),
  ).toBeVisible();

  await writeDraft(page, isMobile, "Hello from the first device");

  await expect(draftRow(other, "Hello from the first device")).toBeVisible();

  // And the other way round, into a draft that is open.
  await draftRow(page, "Hello from the first device").click();
  await draftRow(other, "Hello from the first device").click();
  await editor(other).fill("Hello back from the second device");
  await expect(editor(page)).toHaveValue("Hello back from the second device");
});

test("the editor closes when its draft is deleted on another device", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Short-lived");
  const other = await otherDevice();
  await draftRow(page, "Short-lived").click();
  await expect(editor(page)).toHaveValue("Short-lived");

  await draftRow(other, "Short-lived").click();
  await other.getByRole("button", { name: "Delete draft" }).click();

  await expect(editor(page)).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "No drafts yet" }),
  ).toBeVisible();
  await expect(page).toHaveURL("/");
});

test("an edit made offline survives a reload and syncs when the connection is back", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  // The route above only applies to sockets that are opened after it.
  await page.reload();
  await writeDraft(page, isMobile, "Written online");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await expect(draftRow(other, "Written online")).toBeVisible();

  await connection.cut();
  await expectSync(page, "Offline");
  await draftRow(page, "Written online").click();
  await editor(page).fill("Edited offline");
  // Several keystrokes, one change to send.
  await page.keyboard.type(", twice");
  await expectSync(page, "Offline · 1 change");
  await expect(draftRow(other, "Written online")).toBeVisible();

  // The app starts again without the server: neither the session nor the
  // socket gets an answer.
  await page.reload();
  await expect(editor(page)).toHaveValue("Edited offline, twice");
  await expectSync(page, "Offline · 1 change");
  await backToList(page, isMobile);
  await expect(draftRow(page, "Edited offline, twice")).toBeVisible();

  await connection.restore();
  await expectSync(page, "Synced");
  await expect(draftRow(other, "Edited offline, twice")).toBeVisible();
});

test("the drafts are listed from the local copy when the server cannot be reached", async ({
  ownPage: page,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  await writeDraft(page, isMobile, "One");
  await writeDraft(page, isMobile, "Two");
  await expectSync(page, "Synced");

  await connection.cut();
  const attempts = connection.attempts;
  await page.reload();

  await expect(draftRows(page)).toHaveCount(2);
  await expect(draftRow(page, "One")).toBeVisible();
  await expectSync(page, "Offline");
  // It did try: the list was not waiting for a socket that came.
  expect(connection.attempts).toBeGreaterThan(attempts);

  // And it takes new work: a draft, and the text that was put in it.
  await writeDraft(page, isMobile, "Three, offline");
  await expect(draftRows(page)).toHaveCount(3);
  await expectSync(page, "Offline · 2 changes");
});

test("a draft is listed where it will stay before the server has confirmed it, on a device whose clock is behind", async ({
  ownPage: page,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  // From here on the clock of the page says that it is an hour earlier
  // than the server takes it for, and goes on running. The app starts
  // again under that clock, and with the route above, which only applies
  // to sockets that are opened after it.
  await page.clock.install({ time: Date.now() - 3_600_000 });
  await page.reload();
  await writeDraft(page, isMobile, "Confirmed");
  // The server has said when that draft was written, by its own clock.
  await expectSync(page, "Synced");

  // The next draft is held back on its way to the server, so that the
  // moment lasts in which only the device knows of it. By the clock of the
  // device it was written an hour before the other one.
  connection.hold();
  await writeDraft(page, isMobile, "Not confirmed yet");
  await expectSync(page, "Syncing 2 changes");
  // It was written last all the same, and that is where the server will
  // put it: at the top.
  await expect(draftRows(page).first()).toContainText("Not confirmed yet");

  // The confirmation moves nothing.
  connection.release();
  await expectSync(page, "Synced");
  await expect(draftRows(page).first()).toContainText("Not confirmed yet");
  await expect(draftRows(page)).toHaveCount(2);
});

test("two tabs stay in step, and only one of them holds a socket", async ({
  ownPage: first,
  context,
  otherDevice,
  isMobile,
}) => {
  await writeDraft(first, isMobile, "From the first tab");
  await expectSync(first, "Synced");
  const second = await context.newPage();
  const sockets = syncSockets(second);
  await second.goto("/");

  // The second tab shows what the first one made, from the copy that they
  // share, and what the first one says about the connection.
  await expect(draftRow(second, "From the first tab")).toBeVisible();
  await expectSync(second, "Synced");

  // A change in either shows in the other at once.
  await writeDraft(second, isMobile, "From the second tab");
  await expect(draftRow(first, "From the second tab")).toBeVisible();
  await draftRow(first, "From the second tab").click();
  await editor(first).fill("Changed in the first tab");
  await expect(draftRow(second, "Changed in the first tab")).toBeVisible();
  await expectSync(second, "Synced");

  // What the second tab made has reached the server, through the socket
  // of the first: the second has none.
  const other = await otherDevice();
  await expect(draftRow(other, "Changed in the first tab")).toBeVisible();
  expect(sockets).toEqual([]);
});

test("another tab takes the socket over when the tab that holds it is closed", async ({
  ownPage: first,
  context,
  otherDevice,
  isMobile,
}) => {
  await expectSync(first, "Synced");
  const second = await context.newPage();
  const sockets = syncSockets(second);
  await second.goto("/");
  await expectSync(second, "Synced");
  expect(sockets).toEqual([]);

  await first.close();

  await expect.poll(() => sockets.length).toBe(1);
  await expectSync(second, "Synced");
  // The socket works: what the second tab writes now reaches other devices.
  await writeDraft(second, isMobile, "After the first tab was closed");
  const other = await otherDevice();
  await expect(draftRow(other, "After the first tab was closed")).toBeVisible();
});

test("an edit that the server refuses is taken back, and the person is told", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Doomed draft");
  await expectSync(page, "Synced");
  const other = await otherDevice();

  // Edited here, offline, and deleted there in the meantime. The text
  // begins with an indentation and ends with an empty line, which are part
  // of what was written.
  const written = "  Edited after it was deleted elsewhere\n";
  await connection.cut();
  await draftRow(page, "Doomed draft").click();
  await editor(page).fill(written);
  await draftRow(other, "Doomed draft").click();
  await other.getByRole("button", { name: "Delete draft" }).click();
  await expect(draftRows(other)).toHaveCount(0);

  await connection.restore();

  // The draft is gone here too, and the edit is not lost without a word.
  const notice = page
    .getByRole("listitem")
    .filter({ hasText: "An edit was not saved" });
  await expect(notice).toContainText(
    "This part is gone: it was removed, or its post was deleted",
  );
  await expect(notice).toContainText("Edited after it was deleted elsewhere");
  await expect(editor(page)).toHaveCount(0);
  await expect(draftRows(page)).toHaveCount(0);
  await expectSync(page, "Synced");

  // The notice stays until it is dealt with, also over a reload.
  await page.reload();
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Keep as new draft" }).click();
  // All of it: the notice quotes the text without the space around it, and
  // the draft is not made from the quote.
  await expect(editor(page)).toHaveValue(written);
  await expect(notice).toHaveCount(0);
  await expect(draftRow(other, "Edited after it was deleted")).toBeVisible();
  await page.reload();
  await expect(editor(page)).toHaveValue(written);
  await expect(notice).toHaveCount(0);
});

test("what is typed stays when the same draft is changed elsewhere", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Shared draft");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await draftRow(page, "Shared draft").click();
  await draftRow(other, "Shared draft").click();

  // Typed here while the connection is down, with the caret left in the
  // middle of the text, and changed there.
  await connection.cut();
  await editor(page).fill("What I am typing right now");
  await page.keyboard.press("Home");
  for (let moved = 0; moved < 6; moved += 1) {
    await page.keyboard.press("ArrowRight");
  }
  expect(await selectionOf(page)).toEqual([6, 6]);
  await editor(other).fill("Changed on the other device");
  await expectSync(other, "Synced");

  // The connection is back, and the change from the other device arrives.
  // The text that was typed here is held back on its way to the server, so
  // that the moment lasts in which the copy has the other device's text
  // under an edit that the server has not seen. The indicator says when it
  // has come: online, with one change to send.
  connection.hold();
  await connection.restore();
  await expectSync(page, "Syncing 1 change");
  // Had the text from elsewhere taken the place of the typed one, it would
  // be on screen now, and the caret would be at its end.
  await expect(editor(page)).toHaveValue("What I am typing right now");
  expect(await selectionOf(page)).toEqual([6, 6]);

  // Then this device's text is the later one, everywhere.
  connection.release();
  await expectSync(page, "Synced");
  await expect(editor(page)).toHaveValue("What I am typing right now");
  await expect(editor(other)).toHaveValue("What I am typing right now");

  // With nothing being typed here, a change from elsewhere does replace
  // the text. A browser puts the caret at the end of a field whose text is
  // set, and the editor puts it back where the person had it.
  await editor(other).fill("Changed again on the other device");
  await expect(editor(page)).toHaveValue("Changed again on the other device");
  expect(await selectionOf(page)).toEqual([6, 6]);
  await expect(editor(page)).toBeFocused();
});

test("a change that the device cannot save is not called saved", async ({
  ownPage: page,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");

  // The device has no room left: the local copy cannot be written.
  const storage = await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Written with no room");
  await page.keyboard.type(" left");

  // The connection is fine, and that is not what the indicator is about
  // now: the change is in this window and nowhere else. It is one change,
  // the text of the draft, although it took several keys.
  await expectSync(page, "Not saved · 1 change");
  await backToList(page, isMobile);
  await page
    .getByRole("button", { name: "Sync: Not saved · 1 change" })
    .filter({ visible: true })
    .first()
    .click();
  const detail = page.getByRole("dialog");
  await expect(detail).toContainText("could not save 1 change on this device");
  await expect(detail).toContainText("only in this window");
  await page.keyboard.press("Escape");

  // Signing out would lose it, so the app asks first, although the copy on
  // the device holds nothing that the server has not got.
  await page
    .getByRole("button", { name: "Account" })
    .filter({ visible: true })
    .click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("1 change has not been synced");
  await dialog.getByRole("button", { name: "Stay signed in" }).click();

  // There is room again. The next change is saved, and the one before it
  // with it: both reach the server.
  await storage.repair();
  await draftRow(page, "Written with no room left").click();
  await editor(page).press("End");
  await page.keyboard.type(", and then some");
  await expectSync(page, "Synced");
  await page.reload();
  await expect(editor(page)).toHaveValue(
    "Written with no room left, and then some",
  );
});

test("signing out asks first when another tab holds a change that it could not save", async ({
  ownPage: first,
  context,
  isMobile,
}) => {
  await writeDraft(first, isMobile, "Written while there was room");
  await expectSync(first, "Synced");
  const second = await context.newPage();
  await second.goto("/");

  // The second tab cannot write the local copy, and says so.
  await breakStorage(second);
  await draftRow(second, "Written while there was room").click();
  await editor(second).fill("Written in the second tab");
  await expectSync(second, "Not saved · 1 change");

  // Nothing in the first tab is unsaved, and the copy on the device holds
  // nothing that the server has not got. Signing out here still makes the
  // second tab start again, without its change, so the app asks first. The
  // second tab told the first of the change before it said so on screen.
  await expectSync(first, "Synced");
  const account = first
    .getByRole("button", { name: "Account" })
    .filter({ visible: true });
  await account.click();
  await first.getByRole("menuitem", { name: "Sign out" }).click();
  const dialog = first.getByRole("alertdialog");
  await expect(dialog).toContainText("1 change has not been synced");
  await dialog.getByRole("button", { name: "Stay signed in" }).click();
  await expect(editor(second)).toHaveValue("Written in the second tab");

  // The second tab is closed, and its change is gone with it: there is
  // nothing left to ask about. The first tab does not go on asking because
  // of a tab that can no longer tell it otherwise. It gives that tab two
  // seconds to answer before it signs out, hence the longer wait.
  await second.close();
  await account.click();
  await first.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(first).toHaveURL("/sign-in", { timeout: 15_000 });
  expect(await localData(first)).toEqual({ copies: [], session: null });
});

test("signing out deletes the local copy, and signs the other tabs out", async ({
  ownPage: page,
  context,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Not to be left behind");
  await expectSync(page, "Synced");
  const second = await context.newPage();
  await second.goto("/");
  await expect(draftRow(second, "Not to be left behind")).toBeVisible();
  const before = await localData(page);
  // Otherwise the check below would pass without looking at anything.
  expect(before.copies).toHaveLength(1);
  expect(before.session).toContain("writer");

  await page
    .getByRole("button", { name: "Account" })
    .filter({ visible: true })
    .click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();

  await expect(page).toHaveURL("/sign-in");
  expect(await localData(page)).toEqual({ copies: [], session: null });
  // The other tab had the copy open and the drafts on screen.
  await expect(second).toHaveURL("/sign-in");
});

test("signing out with changes that are not synced asks first", async ({
  ownPage: page,
  isMobile,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await expectSync(page, "Synced");
  // Only the socket fails: signing out itself still reaches the server.
  await connection.cut({ api: true });
  // Two changes: the draft, and the text that was put in it.
  await writeDraft(page, isMobile, "Only on this device");
  await expectSync(page, "Offline · 2 changes");
  const account = page
    .getByRole("button", { name: "Account" })
    .filter({ visible: true });

  await account.click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("2 changes have not been synced");
  await dialog.getByRole("button", { name: "Stay signed in" }).click();
  await expect(draftRow(page, "Only on this device")).toBeVisible();

  await account.click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await dialog.getByRole("button", { name: "Sign out and delete" }).click();

  await expect(page).toHaveURL("/sign-in");
  expect(await localData(page)).toEqual({ copies: [], session: null });
});

/**
 * Ends the session of `page` without the app having a say, as when it runs
 * out: the request is not the app's, and does not pass through what a test
 * has cut.
 */
async function endSessionOf(page: Page, baseURL: string | undefined) {
  const signOut = await page.request.post("/api/auth/sign-out", {
    headers: { Origin: new URL(baseURL ?? "").origin },
  });
  expect(signOut.status()).toBe(204);
}

/**
 * How long a test waits for what a window does after its session has
 * ended, in milliseconds: the window connects again, asks the server,
 * waits two seconds before it says that it is waiting, and its store tries
 * every five seconds to save what it could not. Each is a few seconds, and
 * together they are more than the five that an assertion has by default.
 */
const timeout = 20_000;

test("changes that were not synced survive the end of a session", async ({
  ownPage: page,
  ownEmail,
  otherDevice,
  isMobile,
  baseURL,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await expectSync(page, "Synced");
  // Cut off from the API too. An app that can still reach it asks the
  // server every time its socket fails again, and would be told that the
  // session is over at a moment that the test does not choose: it leaves
  // for the sign-in page then, in the middle of the test's next step.
  await connection.cut();
  await writeDraft(page, isMobile, "Written before the session ended");
  await expectSync(page, "Offline · 2 changes");
  // On another screen than the one the app starts on, which is where it
  // has to come back to.
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Queue" })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Queue");

  // The session ends without the app having a say, as when it runs out:
  // this request is not the app's, and does not pass through the cut.
  const signOut = await page.request.post("/api/auth/sign-out", {
    headers: { Origin: new URL(baseURL ?? "").origin },
  });
  expect(signOut.status()).toBe(204);

  // The connection is back. The server refuses the socket, the app asks
  // why, and leaves for the sign-in page by itself.
  await connection.restore();
  await expect(page).toHaveURL("/sign-in?returnTo=%2Fqueue");
  await expect(page.getByRole("main")).toContainText(
    `2 changes made on this device as ${ownEmail} could be synced`,
  );
  // The copy is kept for that, and nothing of it is shown.
  expect((await localData(page)).copies).toHaveLength(1);

  // The same person signs in again, and the change is sent.
  await signIn(page, ownEmail);
  await expect(page).toHaveURL("/queue");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await expect(
    draftRow(other, "Written before the session ended"),
  ).toBeVisible();
});

test("a session that ends waits for a change that is still being written, and keeps it", async ({
  ownPage: page,
  ownEmail,
  otherDevice,
  isMobile,
  baseURL,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while signed in");
  await expectSync(page, "Synced");
  // Cut off, API included, so that the app hears that the session is over
  // when the test says: see the test above.
  await connection.cut();
  // The device is slow: the next change is in this window and on its way
  // to the disk, and nothing has failed.
  const storage = await holdStorage(page);
  await draftRow(page, "Written while signed in").click();
  await editor(page).fill("Finished as the session ended");

  await endSessionOf(page, baseURL);
  // The server refuses the socket, the app asks why and hears that the
  // session is over.
  await connection.restore();

  // It does not leave: the change would be lost with the page. After the
  // moment that a write usually takes, it says so, over the app. That is
  // two seconds after the app has connected again and asked the server.
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });
  await expect(dialog).toContainText("has not finished saving");
  expect(new URL(page.url()).pathname).not.toBe("/sign-in");
  // For the whole of its wait the window says to the others that it
  // needs the copies, with the Web Lock that a sign-in page looks for
  // before it deletes them: also now, when no write has failed and the
  // window counts no change as not saved.
  const { held = [] } = await page.evaluate(() => navigator.locks.query());
  expect(held.map(({ name }) => name)).toContain("pigy/unsaved");

  // The write goes through, and the window leaves by itself. The change
  // is in the copy, which is kept for it: one change, the text.
  await storage.release();
  await expect(page).toHaveURL(/^[^?]*\/sign-in\?returnTo=/);
  await expect(page.getByRole("main")).toContainText(
    `1 change made on this device as ${ownEmail} could be synced`,
  );

  // The same person signs in again, and the change is sent.
  await signIn(page, ownEmail);
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await expect(draftRow(other, "Finished as the session ended")).toBeVisible();
});

test("a session that ends does not go without a change that could not be saved unless the person says so", async ({
  ownPage: page,
  isMobile,
  baseURL,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  await connection.cut();
  // The device has no room left, and the change stays in this window.
  await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Written with no room left");
  await expectSync(page, "Not saved · 1 change");
  // The clock of the page is the test's from here on. It goes on running,
  // and the test can move it far.
  await page.clock.install();

  await endSessionOf(page, baseURL);
  await connection.restore();

  // The window stays, and says what is at stake.
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });
  await expect(dialog).toContainText("could not save 1 change on this device");
  // An hour on it is still there: no time that runs out decides for the
  // person. The store has tried to save the change again all the while.
  await page.clock.runFor("01:00:00");
  await expect(dialog).toContainText("could not save 1 change on this device");
  expect(new URL(page.url()).pathname).not.toBe("/sign-in");

  // The person lets the change go. The app has asked, so the browser does
  // not ask again as it would for a page that is left with such a change.
  let asked = false;
  page.on("dialog", (question) => {
    asked = true;
    void question.accept();
  });
  await dialog.getByRole("button", { name: "Lose it and sign in" }).click();
  await expect(page).toHaveURL(/^[^?]*\/sign-in\?returnTo=/);
  await expect(
    page.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  // Nothing was kept, and the page does not say that anything was.
  await expect(page.getByText("could be synced")).toHaveCount(0);
  expect(asked).toBe(false);
  // The copies were kept for this window while it waited, with nothing in
  // them that the server has not got. Nothing needs them now, and they
  // are gone, with who was signed in.
  await expect
    .poll(() => localData(page))
    .toEqual({ copies: [], session: null });
});

test("the way out of a window whose session has ended works again when the page did not leave", async ({
  ownPage: page,
  isMobile,
  baseURL,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  await connection.cut();
  await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Written with no room left");
  await expectSync(page, "Not saved · 1 change");
  await endSessionOf(page, baseURL);
  await connection.restore();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });

  // Something keeps the page from leaving: here a question of the browser
  // that the test has it ask, in the place of whatever does that on a
  // device in trouble, and that the person answers with "stay".
  await page.evaluate(() =>
    window.addEventListener("beforeunload", (event) => event.preventDefault()),
  );
  const answers = ["dismiss", "accept"] as const;
  let questions = 0;
  page.on("dialog", (question) => {
    void question[answers[questions] ?? "accept"]();
    questions += 1;
  });
  const leave = dialog.getByRole("button", { name: "Lose it and sign in" });
  await leave.click();
  await expect.poll(() => questions).toBe(1);

  // The page is still there, under a dialog that cannot be closed, so its
  // one button has to work again, a few seconds later. Pressed again, it
  // leaves.
  await expect(leave).toBeEnabled({ timeout });
  expect(new URL(page.url()).pathname).not.toBe("/sign-in");
  await leave.click();
  await expect(page).toHaveURL(/^[^?]*\/sign-in/);
  expect(questions).toBe(2);
});

/**
 * Two tabs of `ownPage`'s person, for the tests of a session that ends
 * while one of them holds a change that it could not store. `first` holds
 * the socket and nothing else. `second` holds a change to the one draft,
 * which its device has no room for. `connection` is that of `first`.
 */
async function twoTabs(first: Page, isMobile: boolean) {
  const connection = await connectionOf(first);
  await first.reload();
  await writeDraft(first, isMobile, "Written while there was room");
  await expectSync(first, "Synced");
  const second = await first.context().newPage();
  await second.goto("/");
  const storage = await breakStorage(second);
  await draftRow(second, "Written while there was room").click();
  await editor(second).fill("Written in the second tab");
  await expectSync(second, "Not saved · 1 change");
  return { connection, second, storage };
}

test("another tab of a session that has ended saves its change before it starts again", async ({
  ownPage: first,
  ownEmail,
  isMobile,
  baseURL,
}) => {
  const { connection, second, storage } = await twoTabs(first, isMobile);
  // The second tab cannot ask the server from here on. It asked who is
  // signed in as it started, while the session was good. Left to itself
  // it would ask again now: the first tab says on the channel between the
  // tabs that the socket was refused, and each tab asks why. So what
  // moves the second tab in this test is what the first one stores on the
  // device, the session that is over, and nothing else.
  await second.route("**/api/**", (route) => route.abort());

  await connection.cut();
  await endSessionOf(first, baseURL);
  await connection.restore();

  // The first tab holds nothing, and leaves. The copy on the device holds
  // nothing that the server has not got either, and is kept all the same,
  // for the second tab. The page says nothing of changes in the copy, and
  // says what the other window holds.
  await expect(first).toHaveURL(/^[^?]*\/sign-in/);
  await expect(
    first.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  await expect(first.getByText("could be synced")).toHaveCount(0);
  await expect(first.getByRole("main")).toContainText(
    "Another window of pigy holds 1 change",
  );
  expect((await localData(first)).copies).not.toEqual([]);

  // The second tab has heard, and stays for its change.
  const dialog = second.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });
  await expect(dialog).toContainText("could not save 1 change on this device");

  // There is room again, and the server can be asked again, which the
  // page that the tab starts again as does. The store tries every few
  // seconds, the change is in the copy, and the tab starts again: on the
  // sign-in page, which says what is kept.
  await second.unroute("**/api/**");
  await storage.repair();
  await expect(second).toHaveURL(/^[^?]*\/sign-in/, { timeout });
  await expect(second.getByRole("main")).toContainText(
    `1 change made on this device as ${ownEmail} could be synced`,
  );
});

test("two tabs that find out at once that the session has ended: the one that waits can still be told to go", async ({
  ownPage: first,
  isMobile,
  baseURL,
}) => {
  const { connection, second } = await twoTabs(first, isMobile);
  await connection.cut();
  await endSessionOf(first, baseURL);
  // The first tab's socket is refused, it says so to the second, and both
  // ask the server at the same moment and hear the same.
  await connection.restore();

  // The first has nothing to wait for and ends the session on the device.
  await expect(first).toHaveURL(/^[^?]*\/sign-in/);
  await expect(
    first.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  const dialog = second.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });

  // The person lets the change of the second go. That holds whatever the
  // first tab has done to the session meanwhile: the browser asks nothing,
  // and if it did, and the person stayed, the tab would be stuck under a
  // dialog whose only button is spent.
  let asked = false;
  second.on("dialog", (question) => {
    asked = true;
    void question.dismiss();
  });
  await dialog.getByRole("button", { name: "Lose it and sign in" }).click();
  await expect(second).toHaveURL(/^[^?]*\/sign-in/);
  await expect(
    second.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  expect(asked).toBe(false);
  // No window needs the copies any more, and they hold nothing that the
  // server has not got.
  await expect
    .poll(() => localData(second))
    .toEqual({ copies: [], session: null });
});

test("copies that were kept for a window go when that window is closed", async ({
  ownPage: first,
  isMobile,
  baseURL,
}) => {
  const { connection, second } = await twoTabs(first, isMobile);
  await connection.cut();
  await endSessionOf(first, baseURL);
  await connection.restore();
  await expect(first).toHaveURL(/^[^?]*\/sign-in/);
  await expect(first.getByRole("main")).toContainText(
    "Another window of pigy holds 1 change",
  );
  expect((await localData(first)).copies).not.toEqual([]);

  // The person closes the window that was waiting, and its change is
  // gone with it. Playwright closes a page without the browser's question.
  await second.close();

  // The copies hold only what the server has, and nothing waits for them.
  // The next time somebody is at the sign-in page, they go.
  await first.reload();
  await expect(
    first.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  await expect(first.getByText("Another window")).toHaveCount(0);
  await expect
    .poll(() => localData(first))
    .toEqual({ copies: [], session: null });
});

test("deleting what was kept counts what another window could not save, which goes too", async ({
  ownPage: first,
  ownEmail,
  isMobile,
  baseURL,
}) => {
  const { connection, second } = await twoTabs(first, isMobile);
  await connection.cut();
  // Two changes that the first tab stores and cannot send: a draft and
  // its text. With the one that the second tab could not store, three
  // are on this device and nowhere else.
  await writeDraft(first, isMobile, "Stored and not sent");
  await expectSync(first, "Offline · 2 changes");
  await endSessionOf(first, baseURL);
  await connection.restore();

  await expect(first).toHaveURL(/^[^?]*\/sign-in/);
  const main = first.getByRole("main");
  await expect(main).toContainText(
    `2 changes made on this device as ${ownEmail} could be synced`,
  );
  await expect(main).toContainText("Another window of pigy holds 1 change");
  const waiting = second.getByRole("alertdialog");
  await expect(waiting).toContainText("You have been signed out", { timeout });

  // The question names all of them: deleting starts the other window
  // again, and what it holds is lost with that.
  await first.getByRole("button", { name: "Delete these changes" }).click();
  const dialog = first.getByRole("alertdialog");
  await expect(dialog).toContainText("Delete 3 changes?");
  await dialog.getByRole("button", { name: "Delete" }).click();

  await expect(first.getByText("could be synced")).toHaveCount(0);
  await expect(first.getByText("Another window")).toHaveCount(0);
  await expect(second).toHaveURL(/^[^?]*\/sign-in/);
  await expect
    .poll(() => localData(first))
    .toEqual({ copies: [], session: null });
});

test("a window that waits after its session has ended follows the same person signing in again", async ({
  ownPage: page,
  ownEmail,
  context,
  otherDevice,
  isMobile,
  baseURL,
}) => {
  // Three sign-ins and the waits of a session that ends.
  test.slow();
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  await connection.cut();
  const storage = await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Kept through a second sign-in");
  await expectSync(page, "Not saved · 1 change");
  await endSessionOf(page, baseURL);
  await connection.restore();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });

  // The person signs in again, in another tab, while this one waits.
  const again = await context.newPage();
  await signIn(again, ownEmail);
  await expect(again.getByRole("heading", { level: 1 })).toHaveText("Drafts");
  // To tell whether that tab is ever started again from here on.
  await again.evaluate(() => Object.assign(window, { sameLoad: true }));
  // The waiting tab is not moved by that: its change is still not saved.
  await expect(dialog).toContainText("could not save 1 change on this device");
  const visited: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });

  // There is room again. The change is stored, and the wait is over. What
  // the tab found out before it is no longer true: a session is good. It
  // starts again as that session and ends nothing.
  await storage.repair();
  await expect(dialog).toHaveCount(0, { timeout });
  await expectSync(page, "Synced");
  await expect(editor(page)).toHaveValue("Kept through a second sign-in");
  // It has not been to the sign-in page, which is where a tab goes that
  // takes the session for over.
  expect(visited).not.toContain("/sign-in");
  // And the tab in which the person signed in was left alone: it would
  // have started again if the session on the device had been ended under
  // it, or taken away.
  expect(
    await again.evaluate(() => "sameLoad" in window),
    "the other tab was not started again",
  ).toBe(true);
  expect(JSON.parse((await localData(again)).session ?? "{}").ended).toBe(
    false,
  );
  // The change has reached the server.
  const other = await otherDevice();
  await expect(draftRow(other, "Kept through a second sign-in")).toBeVisible();
});

test("a window that waits after its session has ended makes way for somebody else, and ends nothing of theirs", async ({
  ownPage: page,
  otherEmail,
  context,
  isMobile,
  baseURL,
}) => {
  // Three sign-ins and the waits of a session that ends.
  test.slow();
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  await connection.cut();
  await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Nobody else is to see this");
  await expectSync(page, "Not saved · 1 change");
  await endSessionOf(page, baseURL);
  await connection.restore();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });
  const visited: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });

  // The waiting tab is about to start again, and the test keeps it from
  // that: what the tab had begun before, the end of the session that it
  // found over, then has all the time it needs to go on in the same page,
  // and to end the session of somebody else if it ever does. A tab that
  // is gone in time would show nothing of that.
  //
  // So the test has the browser ask whether the page may go, and says
  // "stay", once. Its listener is added after the app's, which is there
  // while the tab counts a change that it could not store, and so runs
  // after it: what it finds in `defaultPrevented` is whether the app has
  // had the browser ask. It must not: nobody is asked for somebody else's
  // sake.
  await page.evaluate(() => {
    const asked: boolean[] = [];
    window.addEventListener("beforeunload", (event) => {
      asked.push(event.defaultPrevented);
      event.preventDefault();
    });
    Object.assign(window, { askedByApp: asked });
  });
  const answers = ["dismiss", "accept"] as const;
  let questions = 0;
  page.on("dialog", (question) => {
    void question[answers[questions] ?? "accept"]();
    questions += 1;
  });

  // A window that only watches: a page of the test on a file of the app,
  // which runs no code of the app and hears of everything that a window
  // stores of the session, in the order in which it is stored.
  const watcher = await context.newPage();
  await watcher.goto("/icon.svg");
  await watcher.evaluate(() => {
    const stored: (string | null)[] = [];
    window.addEventListener("storage", (event) => {
      if (event.key === "pigy-session") stored.push(event.newValue);
    });
    Object.assign(window, { storedSessions: stored });
  });

  // Somebody else signs in on the device, in another tab.
  const theirs = await context.newPage();
  await signIn(theirs, otherEmail);
  await expect(theirs.getByRole("heading", { level: 1 })).toHaveText("Drafts");

  // The waiting tab has decided to start again, at once, and the app has
  // not had the browser ask about the change that goes with that.
  await expect.poll(() => questions).toBe(1);
  expect(
    await page.evaluate(
      () => (window as unknown as { askedByApp: boolean[] }).askedByApp,
    ),
  ).toEqual([false]);

  // It is still there, because the test said "stay". Now it goes, as it
  // would have, and is the other person's: without the change, and
  // without the draft of the person before.
  await page.reload();
  expect(questions).toBe(2);
  await expect(dialog).toHaveCount(0);
  // By the title of the tab: on a phone the editor covers the header.
  await expect(page).toHaveTitle(/^Drafts · /);
  await expect(draftRow(page, "Nobody else is to see this")).toHaveCount(0);
  await expect(draftRow(page, "Written while there was room")).toHaveCount(0);
  // It left once, by loading itself again, and not for the sign-in page,
  // as a tab does that goes on to end the session it had found over: that
  // session is no longer the one on the device.
  expect(visited).not.toContain("/sign-in");

  // Nothing was done to their session, at any moment since they signed
  // in: every record of a session that a window has stored from then on
  // is theirs, and good. The first of them is the sign-in itself, so the
  // watcher has been listening.
  const stored = (
    await watcher.evaluate(
      () =>
        (window as unknown as { storedSessions: (string | null)[] })
          .storedSessions,
    )
  ).map((value) => {
    const session = JSON.parse(value ?? "null");
    return session
      ? { email: session.me.user.email, ended: session.ended }
      : null;
  });
  const signedIn = stored.findIndex((session) => session?.email === otherEmail);
  expect(signedIn).toBeGreaterThanOrEqual(0);
  for (const session of stored.slice(signedIn)) {
    expect(session).toEqual({ email: otherEmail, ended: false });
  }
  // And the device holds them as signed in, with copies of theirs and
  // nobody else's.
  const held = await localData(theirs);
  const session = JSON.parse(held.session ?? "{}");
  expect(session.me.user.email).toBe(otherEmail);
  expect(session.ended).toBe(false);
  expect(held.copies).not.toEqual([]);
  for (const copy of held.copies) {
    expect(copy.startsWith(`pigy/${session.me.user.id}/`)).toBe(true);
  }
});

test("a session that begins while a window deletes what the last one left keeps what it then stores", async ({
  ownPage: page,
  ownEmail,
  context,
  isMobile,
  baseURL,
}) => {
  // Two sign-ins and the waits of a session that ends.
  test.slow();
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  await connection.cut();
  await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Let go in a moment");
  await expectSync(page, "Not saved · 1 change");
  await endSessionOf(page, baseURL);
  await connection.restore();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });

  // The sign-in page, in another tab, while the first one waits: it
  // leaves the copies and the record of the session to that one.
  const again = await context.newPage();
  const theirConnection = await connectionOf(again);
  await again.goto("/sign-in");
  await expect(
    again.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();

  // The person lets the change of the first tab go. Nothing is left that
  // was not synced, so the tab goes on to delete the copies, on a device
  // that is slow to do it: the tab has decided, and nothing is deleted.
  const deletions = await holdDeletions(page);
  await dialog.getByRole("button", { name: "Lose it and sign in" }).click();
  await expect.poll(deletions.waiting, { timeout }).toBeGreaterThan(0);

  // Meanwhile the same person signs in again in the other tab, and writes
  // something there, without a connection: it is in the copy on the
  // device and nowhere else. That goes as far as the app lets it go while
  // the first tab deletes: to the end, or to where it waits for that tab.
  // The lock is what the app says the second with.
  let written = false;
  const signedInAgain = (async () => {
    await signIn(again, ownEmail);
    await expect(again.getByRole("heading", { level: 1 })).toHaveText(
      "Drafts",
      { timeout },
    );
    await expectSync(again, "Synced");
    await theirConnection.cut();
    await writeDraft(again, isMobile, "Written after signing in again");
    await expectSync(again, "Offline · 2 changes");
    written = true;
  })();
  // If it fails, it fails the test where it is awaited, below.
  signedInAgain.catch(() => {});
  const waitsForTheFirst = () =>
    page.evaluate(async () =>
      ((await navigator.locks.query()).pending ?? []).some(
        ({ name }) => name === "pigy/session",
      ),
    );
  await expect
    .poll(async () => written || (await waitsForTheFirst()), { timeout })
    .toBe(true);

  // The first tab is cut off for the rest of the test. It comes back
  // into the app otherwise, once it has been to the sign-in page, and
  // takes the socket of the copy: what the other tab writes would be sent
  // through it, and would be on the server whatever became of the copy.
  await connection.cut();
  // The device gets on with it, and the first tab deletes what it had
  // decided to delete.
  await deletions.release();
  await signedInAgain;

  // What was written in the new session is still on the device: the tab
  // starts from the copy, without a connection, and has it.
  await again.reload();
  await expect(draftRow(again, "Written after signing in again")).toBeVisible();
  await expectSync(again, "Offline · 2 changes");
});

test("a window that hears at once that its session has ended and that the same person has signed in again keeps what it could not save", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  const storage = await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Kept through a sleep");
  await expectSync(page, "Not saved · 1 change");
  // To tell whether the page is started again.
  await page.evaluate(() => Object.assign(window, { sameLoad: true }));

  // The browser had put this window aside. Meanwhile another one found
  // that the session was over, and the same person signed in again there.
  // The window wakes up and hears of both at once: two things that were
  // stored, one after the other, of which the device holds the second by
  // now. The test says so in the place of the browser, which tells a
  // window what the others have stored and has no other window here. The
  // session of the server was never ended, as it is good again in the
  // story.
  await page.evaluate(() => {
    const good = localStorage.getItem("pigy-session") ?? "";
    const ended = JSON.stringify({ ...JSON.parse(good), ended: true });
    const again = JSON.stringify({
      ...JSON.parse(good),
      key: crypto.randomUUID(),
    });
    localStorage.setItem("pigy-session", again);
    const hear = (oldValue: string, newValue: string) =>
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "pigy-session",
          oldValue,
          newValue,
          storageArea: localStorage,
        }),
      );
    hear(good, ended);
    hear(ended, again);
  });

  // The window stays as it is, with its change: starting again would
  // lose it, and the browser would not even ask.
  await expectSync(page, "Not saved · 1 change");
  expect(await page.evaluate(() => "sameLoad" in window)).toBe(true);
  await expect(editor(page)).toHaveValue("Kept through a sleep");

  // There is room again. The store tries every few seconds, the change is
  // stored, and only then does the window start again, as a window of the
  // session that the device holds now. The change is sent.
  await storage.repair();
  await expect
    .poll(
      // While the page loads, it cannot be asked: not yet, then.
      () => page.evaluate(() => "sameLoad" in window).catch(() => true),
      { timeout },
    )
    .toBe(false);
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await expect(draftRow(other, "Kept through a sleep")).toBeVisible();
});

test("the sign-in page says so when another window holds changes and does not say how many", async ({
  ownPage: page,
  ownEmail,
  context,
  isMobile,
  baseURL,
}) => {
  await writeDraft(page, isMobile, "Synced before the session ended");
  await expectSync(page, "Synced");
  // A window that holds changes which it has not stored, and that does
  // not answer when it is asked how many.
  const silent = await silentWindow(page);
  // The window of the app is closed before the session ends: left open,
  // it would go to the sign-in page by itself, in the middle of the test.
  await page.close();
  const signOut = await context.request.post("/api/auth/sign-out", {
    headers: { Origin: new URL(baseURL ?? "").origin },
  });
  expect(signOut.status()).toBe(204);

  // The copies hold nothing that the server has not got. The sign-in page
  // keeps them all the same, and does not take the silence of that window
  // for "none": it says that there is something to lose.
  const visitor = await context.newPage();
  await visitor.goto("/sign-in");
  const main = visitor.getByRole("main");
  await expect(main).toContainText(
    `Another window of pigy holds changes of ${ownEmail} that it has not saved on this device yet, and has not said how many`,
  );
  await expect(visitor.getByText("could be synced")).toHaveCount(0);
  expect((await localData(visitor)).copies).not.toEqual([]);

  // Whoever deletes is asked about changes without a number.
  await visitor.getByRole("button", { name: "Delete these changes" }).click();
  const dialog = visitor.getByRole("alertdialog");
  await expect(dialog).toContainText("Delete the changes of another window?");
  await expect(dialog).toContainText("has not said how many: they go too");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // The window is closed, and what it held is gone with it. Nothing needs
  // the copies now, and the page says nothing more.
  await silent.close();
  await visitor.reload();
  await expect(
    visitor.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  await expect(visitor.getByText("Another window")).toHaveCount(0);
  await expect
    .poll(() => localData(visitor))
    .toEqual({ copies: [], session: null });
});

test("the sign-in page counts what a window could not save as the least when another window does not say", async ({
  ownPage: first,
  isMobile,
  baseURL,
}) => {
  const { connection, second } = await twoTabs(first, isMobile);
  await silentWindow(first);
  await connection.cut();
  await endSessionOf(first, baseURL);
  await connection.restore();

  // The second tab says that it holds one change. The window that says
  // nothing may hold more, so one is the least, and the page waits the
  // whole time that a window has to answer before it says so.
  await expect(first).toHaveURL(/^[^?]*\/sign-in/);
  await expect(first.getByRole("main")).toContainText(
    "Other windows of pigy hold at least 1 change",
    { timeout },
  );
  await expect(second.getByRole("alertdialog")).toContainText(
    "You have been signed out",
    { timeout },
  );
  await first.getByRole("button", { name: "Delete these changes" }).click();
  await expect(first.getByRole("alertdialog")).toContainText(
    "Delete at least 1 change?",
  );
});

test("a window that learns over HTTP that its session has ended closes its socket, and sends nothing of what it then stores", async ({
  ownPage: page,
  ownEmail,
  isMobile,
  baseURL,
}) => {
  // Every sync socket of the page, with what the page sends on it and
  // whether the page has closed it. The server goes on serving a socket
  // that was open when a session ended, for minutes: SYNC.md section 2.
  const sockets: { sent: string[]; closed: boolean }[] = [];
  await page.routeWebSocket(/\/sync\//, (socket) => {
    const record = { sent: [] as string[], closed: false };
    sockets.push(record);
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      record.sent.push(String(message));
      server.send(message);
    });
    socket.onClose(() => {
      record.closed = true;
      void server.close();
    });
  });
  await page.reload();
  await writeDraft(page, isMobile, "Written while signed in");
  await expectSync(page, "Synced");
  expect(sockets).toHaveLength(1);

  // The device is slow: the next change is in this window and on its way
  // to the disk, and nothing has failed.
  const storage = await holdStorage(page);
  await draftRow(page, "Written while signed in").click();
  await editor(page).fill("Stored after the session ended");
  await backToList(page, isMobile);

  // The session ends, and the socket of the page is as open as before:
  // nothing was cut. The page finds out with the question that a
  // navigation asks, over HTTP.
  await endSessionOf(page, baseURL);
  // Only the click: the screen that it leads to is behind the dialog two
  // seconds later, where a test cannot see it.
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Queue" })
    .click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });
  await expect(dialog).toContainText("has not finished saving");

  // It has closed the socket, and opened no other.
  await expect.poll(() => sockets.map(({ closed }) => closed)).toEqual([true]);

  // The write goes through. The change is in the copy and the window
  // leaves. Nothing of it was sent on the way: it waits on the device for
  // the person to sign in again.
  await storage.release();
  await expect(page).toHaveURL(/^[^?]*\/sign-in\?returnTo=/);
  await expect(page.getByRole("main")).toContainText(
    `1 change made on this device as ${ownEmail} could be synced`,
  );
  expect(sockets).toHaveLength(1);
  expect(
    sockets[0]?.sent.filter((message) =>
      message.includes("Stored after the session ended"),
    ),
  ).toEqual([]);
});

test("a tab that is opened while another waits after the session has ended does not show the workspace, and leaves the copies to the one that waits", async ({
  ownPage: page,
  context,
  isMobile,
  baseURL,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, isMobile, "Written while there was room");
  await expectSync(page, "Synced");
  await connection.cut();
  await breakStorage(page);
  await draftRow(page, "Written while there was room").click();
  await editor(page).fill("Written with no room left");
  await expectSync(page, "Not saved · 1 change");
  await endSessionOf(page, baseURL);
  await connection.restore();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("You have been signed out", { timeout });

  // A new tab, on a device that cannot reach the server just now. The
  // device knows that the session is over, although the window that
  // found out is still there. So the tab does not start from the copy, as
  // it would for a session that the device takes to be good: it would
  // show the workspace, and take changes, for as long as the server is
  // out of reach.
  const opened = await context.newPage();
  await opened.route("**/api/**", (route) => route.abort());
  await opened.goto("/");
  await expect(opened).toHaveURL("/sign-in");
  await expect(opened.getByRole("status")).toHaveText(
    "pigy cannot reach its server. Signing in takes a connection.",
  );

  // The server can be reached again. The sign-in page hears that nobody
  // is signed in and decides what becomes of the copies. They hold
  // nothing that the server has not got, and they stay, for the window
  // that waits.
  await opened.unroute("**/api/**");
  await opened.getByRole("button", { name: "Try again" }).click();
  await expect(
    opened.getByRole("link", { name: "Sign in with Google" }),
  ).toBeVisible();
  await expect(opened.getByRole("main")).toContainText(
    "Another window of pigy holds 1 change",
  );
  expect((await localData(opened)).copies).not.toEqual([]);
  await expect(dialog).toContainText("could not save 1 change on this device");
});

test("changes that were kept after a session ended can be deleted", async ({
  ownPage: page,
  context,
  isMobile,
  baseURL,
}) => {
  const connection = await connectionOf(page);
  await page.reload();
  await expectSync(page, "Synced");
  await connection.cut();
  await writeDraft(page, isMobile, "Not worth keeping");
  await expectSync(page, "Offline · 2 changes");
  // The window is closed before the session ends, and the next one opens
  // on the sign-in page. In a window that is left open, the app goes to
  // the sign-in page by itself once it has heard that the session is over,
  // and a test that is on its own way there is cut short by that.
  await page.close();
  const signOut = await context.request.post("/api/auth/sign-out", {
    headers: { Origin: new URL(baseURL ?? "").origin },
  });
  expect(signOut.status()).toBe(204);

  // Straight to the sign-in page, as somebody else would who wants to use
  // this device. Nothing on the device knows yet that the session is over:
  // it is this page that finds out, and keeps the changes.
  const visitor = await context.newPage();
  await visitor.goto("/sign-in");
  await visitor.getByRole("button", { name: "Delete these changes" }).click();
  const dialog = visitor.getByRole("alertdialog");
  await expect(dialog).toContainText("Delete 2 changes?");
  await dialog.getByRole("button", { name: "Delete" }).click();

  await expect(visitor.getByText("could be synced")).toHaveCount(0);
  expect(await localData(visitor)).toEqual({ copies: [], session: null });
});

test("a window that is too old for the server says that it has to be reloaded", async ({
  page,
  ownEmail,
  isMobile,
}) => {
  // The server of this test is the same version as the app, so the test
  // answers the hello in its place, as a server would that speaks a later
  // version of the protocol: with an error and the code 4400.
  const sockets: string[] = [];
  await page.routeWebSocket(/\/sync\//, (socket) => {
    sockets.push(new URL(socket.url()).pathname);
    if (sockets.at(-1) === "/sync/marker") {
      // Not a socket of the app: see below.
      void socket.close();
      return;
    }
    socket.onMessage(() => {
      socket.send(
        JSON.stringify({
          type: "error",
          code: "version_mismatch",
          message: "The client and the server speak different versions",
          protocolVersion: 1000,
          schemaVersion: 1,
        }),
      );
      void socket.close({ code: 4400, reason: "version_mismatch" });
    });
  });
  await signIn(page, ownEmail);

  await expectSync(page, "Reload to update");
  // The app still takes work, and keeps it on the device.
  await writeDraft(page, isMobile, "Written in an old window");
  await expectSync(page, "Reload to update");
  await page
    .getByRole("button", { name: "Sync: Reload to update" })
    .filter({ visible: true })
    .first()
    .click();
  const detail = page.getByRole("dialog");
  await expect(detail).toContainText("2 changes are saved on this device");
  await expect(detail.getByRole("button", { name: "Reload" })).toBeVisible();
  // It does not connect again before it has updated itself, not even
  // when the browser says that the network is back, which makes a client
  // that is waiting to try again do so at once.
  //
  // A socket that the app opens is counted here only when the browser has
  // told the test of it, which is later. So the test opens a socket of its
  // own after the event, as a marker: the route hears of sockets in the
  // order in which the page opens them, and once it has heard of the
  // marker, it has heard of every socket that the event made the app open.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
    new WebSocket(`${location.origin.replace(/^http/, "ws")}/sync/marker`);
  });
  await expect.poll(() => sockets.at(-1)).toBe("/sync/marker");
  // The socket that was refused, and the marker.
  expect(sockets).toHaveLength(2);
  await expectSync(page, "Reload to update");
});
