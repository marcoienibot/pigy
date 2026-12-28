import {
  backToList,
  channelChoice,
  connectionOf,
  connectSimulated,
  draftRow,
  draftRows,
  editor,
  expectSync,
  grace,
  openScreen,
  partField,
  writeDraft,
} from "../app.ts";
import { expect, test } from "../fixtures.ts";

test("drafts are listed with a title, a snippet and the newest edit first", async ({
  ownPage: page,
  isMobile,
}) => {
  await expect(
    page.getByRole("heading", { name: "No drafts yet" }),
  ).toBeVisible();

  await writeDraft(page, isMobile, "First draft\n\nWith a second paragraph");
  await writeDraft(page, isMobile, "Second draft");

  await expect(draftRows(page)).toHaveCount(2);
  // The first line is the title, what follows is the snippet.
  await expect(draftRow(page, "First draft")).toContainText(
    "With a second paragraph",
  );
  await expect(draftRows(page).first()).toContainText("Second draft");

  // An edit moves a draft to the top.
  await draftRow(page, "First draft").click();
  await editor(page).fill("First draft, edited");
  await backToList(page, isMobile);
  await expect(draftRows(page).first()).toContainText("First draft, edited");
  await expect(draftRows(page)).toHaveCount(2);
});

test("text that does not fit into a part is refused as a whole, and a notice says so with the numbers", async ({
  ownPage: page,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).pressSequentially("Doors open at six. ");
  const notice = page.getByText("With this it would have 10,008.");
  const select = (start: number, end: number) =>
    editor(page).evaluate(
      (field: HTMLTextAreaElement, [start = 0, end = 0]) =>
        field.setSelectionRange(start, end),
      [start, end],
    );

  // Over "Doors": 19 characters less 5, and 9,994 more.
  await select(0, 5);
  await page.keyboard.insertText("x".repeat(9_994));
  await expect(notice).toBeVisible();
  await expect(editor(page)).toHaveValue("Doors open at six. ");
  // The selection is as it was, and typing goes on from there.
  await page.keyboard.insertText("Gates");
  await expect(editor(page)).toHaveValue("Gates open at six. ");
  // The refusal is no step of what can be undone.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor(page)).toHaveValue("Doors open at six. ");

  // As much as fits goes in, to the last character.
  await select(19, 19);
  await page.keyboard.insertText("y".repeat(9_981));
  await expect(editor(page)).toHaveValue(/six\. y{9981}$/);

  // An input method, as for Japanese, puts what it composes into the
  // field, where it is replaced until it is done.
  const input = await page.context().newCDPSession(page);
  const compose = async (...texts: string[]) => {
    for (const text of texts) {
      await input.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
  };
  // There is room for one character: "ka" is over it on the way to one.
  await select(4, 5);
  await page.keyboard.press("Backspace");
  await expect(editor(page)).toHaveValue(/^Door open/);
  await compose("k", "ka");
  await input.send("Input.insertText", { text: "仮" });
  await expect(editor(page)).toHaveValue(/^Door仮 open at six\. y{9981}$/);
  await expect(page.getByText("The text is full")).toHaveCount(0);

  // Two are refused once they are composed, and nothing of them stays.
  await page.keyboard.press("Backspace");
  await compose("k", "ka", "かな");
  await input.send("Input.insertText", { text: "仮名" });
  await expect(page.getByText("The text is full")).toBeVisible();
  await expect(editor(page)).toHaveValue(/^Door open at six\. y{9981}$/);
  // The caret is where it was: the next Backspace is for what is there.
  await page.keyboard.press("Backspace");
  await expect(editor(page)).toHaveValue(/^Doo open at six\. y{9981}$/);
  await expectSync(page, "Synced");
  await expect(page.getByText("was not saved")).toHaveCount(0);
});

test("a composition that does not fit leaves the text that another device has written meanwhile", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  test.skip(isMobile, "Only the list says that the other text has arrived");
  await page.getByRole("button", { name: "New draft" }).click();
  // What the other device goes back to is also what was typed here last.
  await editor(page).fill("Shorter");
  await expectSync(page, "Synced");
  const other = await otherDevice();
  await other.goto(new URL(page.url()).pathname + new URL(page.url()).search);
  await expect(editor(other)).toHaveValue("Shorter");
  await editor(other).fill("y".repeat(10_000));
  await expect(editor(page)).toHaveValue("y".repeat(10_000));

  await editor(page).press("End");
  const input = await page.context().newCDPSession(page);
  await input.send("Input.imeSetComposition", {
    text: "か",
    selectionStart: 1,
    selectionEnd: 1,
  });
  await editor(other).fill("Shorter");
  await expectSync(other, "Synced");
  await expect(draftRow(page, "Shorter")).toBeAttached();
  await input.send("Input.insertText", { text: "化" });

  await expect(page.getByText("The text is full")).toBeVisible();
  await expect(editor(page)).toHaveValue("Shorter");
  await expectSync(page, "Synced");
  await expect(editor(other)).toHaveValue("Shorter");
});

test("a text that is dragged into a part without room for it stays in the part that it is in", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "A drag with the mouse");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Doors open at six");
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await partField(page, 2).fill("y".repeat(9_998));
  const first = partField(page, 1);
  /** Drags "Doors " to the beginning of the second part. */
  const drag = async () => {
    await first.evaluate((field: HTMLTextAreaElement) => {
      field.focus();
      field.setSelectionRange(0, 6);
    });
    const from = await first.boundingBox();
    const to = await partField(page, 2).boundingBox();
    if (!from || !to) throw new Error("A part is not on the page");
    // On the words, which are behind the padding of the field.
    await page.mouse.move(from.x + 34, from.y + 32);
    await page.mouse.down();
    await page.mouse.move(from.x + 60, from.y + 36, { steps: 4 });
    await page.mouse.move(to.x + 120, to.y + 32, { steps: 8 });
    await page.mouse.up();
  };

  await drag();
  await expect(page.getByText("With this it would have 10,004.")).toBeVisible();
  await expect(first).toHaveValue("Doors open at six");
  await expect(partField(page, 2)).toHaveValue(/^y{9998}$/);

  // The same drag into a part with room: the browser moves the text.
  await partField(page, 2).fill("y".repeat(300));
  await drag();
  await expect(first).toHaveValue("open at six");
  await expect(partField(page, 2)).toHaveValue(/^y+Doors y+$/);
});

test("a draft is saved as it is typed and is there after a reload", async ({
  ownPage: page,
  isMobile,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  // The field has the focus: the keys go to the text.
  await page.keyboard.type("Typed, not saved by hand");
  await expect(page.getByText("24 characters")).toBeVisible();
  await expectSync(page, "Synced");

  await page.reload();

  // The address names the draft, so it is open again.
  await expect(editor(page)).toHaveValue("Typed, not saved by hand");
  await backToList(page, isMobile);
  await expect(draftRow(page, "Typed, not saved by hand")).toBeVisible();
});

test("the character count counts what a person sees", async ({
  ownPage: page,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();

  await expect(page.getByText("0 characters")).toBeVisible();
  // A family of four is seven code points and eleven UTF-16 units.
  await editor(page).fill("👨‍👩‍👧‍👦");
  await expect(page.getByText("1 character", { exact: true })).toBeVisible();
});

test("a deleted draft can be brought back", async ({
  ownPage: page,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Keep me");
  await writeDraft(page, isMobile, "Delete me");

  await draftRow(page, "Delete me").click();
  await page.getByRole("button", { name: "Delete draft" }).click();

  await expect(draftRow(page, "Delete me")).toHaveCount(0);
  const notice = page
    .getByRole("listitem")
    .filter({ hasText: "Draft deleted" });
  await notice.getByRole("button", { name: "Undo" }).click();

  await expect(notice).toHaveCount(0);
  // It is open again, with its text.
  await expect(editor(page)).toHaveValue("Delete me");
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(2);
});

test("the notice of a deleted draft brings back that draft, also after another was deleted", async ({
  ownPage: page,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Deleted first");
  await writeDraft(page, isMobile, "Deleted second");

  // A notice leaves by itself, ten seconds after it has come. The clock of
  // the page stands still from here on and moves when the test says, so the
  // first notice is still there when the second has come and the test gets
  // to it, however long the machine takes over the steps in between.
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1_000);
  // The notices are put on screen and taken off it a moment after the app
  // has said so, which the clock has to be moved for as well.
  const moment = () => page.clock.runFor(1_000);
  const notices = page
    .getByRole("listitem")
    .filter({ hasText: "Draft deleted" });

  for (const [index, text] of ["Deleted first", "Deleted second"].entries()) {
    await draftRow(page, text).click();
    await page.getByRole("button", { name: "Delete draft" }).click();
    await expect(draftRow(page, text)).toHaveCount(0);
    await moment();
    await expect(notices).toHaveCount(index + 1);
  }

  // An Undo has to be found before it can be used. Six seconds after the
  // first notice came, both are there.
  await page.clock.runFor(4_000);
  await expect(notices).toHaveCount(2);

  // Two notices that say the same, stacked, with the newer one in front
  // and first in the list. Pointing at the stack spreads it out, and stops
  // the time of the notices.
  await notices.first().hover();
  await notices.last().getByRole("button", { name: "Undo" }).click();
  await moment();

  // The older notice is about the draft that was deleted first.
  await expect(editor(page)).toHaveValue("Deleted first");
  await expect(notices).toHaveCount(1);
  // And the one that is left is still about its own.
  await notices.getByRole("button", { name: "Undo" }).click();
  await moment();
  await expect(editor(page)).toHaveValue("Deleted second");
  await expect(notices).toHaveCount(0);
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(2);
});

test("Enter and Backspace are about the row that has the focus", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "Shortcuts are for a keyboard next to the list");
  await writeDraft(page, isMobile, "Older");
  await writeDraft(page, isMobile, "Newer");

  // The newer draft is open, and its row is the first. Tab moves the
  // focus to the row below, which opens nothing.
  await draftRow(page, "Newer").click();
  await expect(editor(page)).toHaveValue("Newer");
  await page.keyboard.press("Tab");
  await expect(draftRow(page, "Older")).toBeFocused();
  await expect(editor(page)).toHaveValue("Newer");

  // The row with the focus and the row of the open draft are two things
  // now, and they have to look like two: the keys below go by the first.
  // The pointer is moved off the list, where it would colour a row too.
  await page.mouse.move(0, 0);
  const background = (text: string) =>
    draftRow(page, text).evaluate(
      (row) => getComputedStyle(row).backgroundColor,
    );
  expect(await background("Older")).not.toBe(await background("Newer"));

  // Enter does what it does on any link: it opens the draft of the row.
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveValue("Older");
  await expect(draftRow(page, "Older")).toHaveAttribute("aria-current", "page");

  // Back up to the other row, which is not the open one any more.
  // Backspace deletes the draft of that row, not the one on screen.
  await page.keyboard.press("Shift+Tab");
  await expect(draftRow(page, "Newer")).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(draftRow(page, "Newer")).toHaveCount(0);
  await expect(editor(page)).toHaveValue("Older");
  await expect(draftRows(page)).toHaveCount(1);
  // The focus has not gone with the row: it is on the one that is left.
  await expect(draftRow(page, "Older")).toBeFocused();
});

test("the keys that send a draft send none while the keyboard is on the row of another", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "Shortcuts are for a keyboard next to the list");
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeDraft(page, isMobile, "Approved");
  await writeDraft(page, isMobile, "Private");
  // The open draft could go out: otherwise the keys would do nothing
  // whatever the keyboard is on.
  await draftRow(page, "Private").click();
  await channelChoice(page, grace).click();
  await expect(page.getByRole("button", { name: "Publish now" })).toBeEnabled();

  // A key that ends the composition of a character in the text, as Safari
  // reports it, sends nothing either.
  const taken = await editor(page).evaluate(
    (field) =>
      !field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          metaKey: true,
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      ),
  );
  expect(taken).toBe(false);

  await draftRow(page, "Private").focus();
  await page.keyboard.press("Tab");
  await expect(draftRow(page, "Approved")).toBeFocused();
  const refused = page
    .getByRole("listitem")
    .filter({ hasText: "Press Enter to open it first." });
  for (const [keys, said] of [
    ["ControlOrMeta+Enter", "Nothing was published"],
    ["ControlOrMeta+Alt+Enter", "Nothing was queued"],
    ["ControlOrMeta+Shift+s", "Nothing was scheduled"],
  ] as const) {
    await page.keyboard.press(keys);
    await expect(refused).toContainText(said);
  }
  await expect(refused).toHaveCount(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(draftRows(page)).toHaveCount(2);
  // The row is a link, which the browser opens in a new tab with the
  // modifier.
  expect(page.context().pages()).toHaveLength(1);

  // On the row of the open draft, the same keys are about that one.
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(draftRow(page, "Private")).toHaveCount(0);
  await expect(draftRow(page, "Approved")).toBeVisible();
});

for (const from of ["a button of the editor", "the page"]) {
  test(`Backspace on ${from} deletes no draft`, async ({
    ownPage: page,
    isMobile,
  }) => {
    test.skip(isMobile, "Shortcuts are for a keyboard next to the list");
    await writeDraft(page, isMobile, "Below");
    await writeDraft(page, isMobile, "Being written");
    if (from === "the page") {
      await editor(page).evaluate((field) => field.blur());
      await expect(page.locator("body")).toBeFocused();
    } else {
      await page.getByRole("button", { name: "Delete draft" }).focus();
    }
    await page.keyboard.press("Backspace");
    // The arrow is a shortcut from there, so the key before it was heard.
    await page.keyboard.press("ArrowDown");
    await expect(draftRow(page, "Below")).toBeFocused();
    await expect(draftRows(page)).toHaveCount(2);
  });
}

test("a key that is held down deletes one draft, and goes on moving through the list", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "Shortcuts are for a keyboard next to the list");
  for (const text of ["Four", "Three", "Two", "One"]) {
    await writeDraft(page, isMobile, text);
  }
  await draftRow(page, "One").click();
  await draftRow(page, "One").focus();

  // `down` again without an `up` is what a browser says of a held key.
  await page.keyboard.down("Backspace");
  await expect(draftRow(page, "Two")).toBeFocused();
  await page.keyboard.down("Backspace");
  await page.keyboard.down("Backspace");
  await page.keyboard.up("Backspace");

  // Down the list, which is what the repeats of an arrow are for. That
  // it gets to the end also shows that no repeat above was still on its
  // way.
  await page.keyboard.down("ArrowDown");
  await expect(draftRow(page, "Three")).toBeFocused();
  await page.keyboard.down("ArrowDown");
  await expect(draftRow(page, "Four")).toBeFocused();
  await page.keyboard.up("ArrowDown");
  await expect(draftRows(page)).toHaveCount(3);

  // Pressed again, it is another press.
  await page.keyboard.press("Backspace");
  await expect(draftRows(page)).toHaveCount(2);
});

test("moving through the drafts does not ask the server who is signed in every time", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "Hovering and shortcuts are for a desktop");
  for (const text of ["One", "Two", "Three"]) {
    await writeDraft(page, isMobile, text);
  }
  const asked: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === "/api/me") asked.push(pathname);
  });

  // The clock of the page stands still from here on, so that what the app
  // does "at most every so often" is done when the test says. The app
  // starts again under that clock, with no draft open, and asks once as it
  // starts.
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
  await page.goto("/");
  await expect(draftRows(page)).toHaveCount(3);
  await expect.poll(() => asked).toHaveLength(1);

  // Down the list, which is a navigation every time.
  for (const text of ["Three", "Two", "One"]) {
    await page.keyboard.press("j");
    await expect(draftRow(page, text)).toHaveAttribute("aria-current", "page");
  }
  // Nothing was asked. A question would have left the page with the
  // navigation that caused it, before the row was marked as open.
  expect(asked).toHaveLength(1);
  // The navigations are not forgotten: when the time is up, the server is
  // asked, once for all of them.
  await page.clock.runFor(2000);
  await expect.poll(() => asked).toHaveLength(2);

  // Long after that, the pointer rests on rows. The router loads a link
  // ahead when that has lasted a moment, which the clock is moved for. It
  // is no reason to ask: nobody has followed the link.
  await page.clock.runFor(60_000);
  for (const text of ["Three", "Two"]) {
    await draftRow(page, text).hover();
    await page.clock.runFor(100);
  }
  expect(asked).toHaveLength(2);
  // Following it is one, and there is nothing to wait for by now.
  await draftRow(page, "Two").click();
  await expect.poll(() => asked).toHaveLength(3);
});

test("the keyboard creates, edits, leaves, moves and deletes", async ({
  ownPage: page,
  isMobile,
}) => {
  // On a phone the list and the editor are not side by side, and there is
  // no keyboard for shortcuts: the test after this one is about phones.
  test.skip(isMobile, "Shortcuts are for a keyboard next to the list");

  // The shortcut for a new draft works on every screen.
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Queue" })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Queue");
  await page.keyboard.press("c");
  await expect(editor(page)).toBeFocused();
  // Letters that are shortcuts are text while the field has the focus.
  await page.keyboard.type("jack");
  await expect(editor(page)).toHaveValue("jack");
  await expect(draftRows(page)).toHaveCount(1);

  // Out of the text, and a second draft.
  await page.keyboard.press("Escape");
  await expect(draftRow(page, "jack")).toBeFocused();
  await page.keyboard.press("c");
  await page.keyboard.type("Second");
  await page.keyboard.press("Escape");
  await expect(draftRows(page)).toHaveCount(2);

  // Down the list to the older draft, which opens next to it.
  await page.keyboard.press("j");
  await expect(editor(page)).toHaveValue("jack");
  await expect(draftRow(page, "jack")).toHaveAttribute("aria-current", "page");
  // Enter goes into the text, at its end.
  await page.keyboard.press("Enter");
  await page.keyboard.type(" and jill");
  await expect(editor(page)).toHaveValue("jack and jill");

  // The edit has moved the draft to the top, so the other one is below
  // it now. Down with the arrow, and delete what is open.
  await page.keyboard.press("Escape");
  await expect(draftRows(page).first()).toContainText("jack and jill");
  await page.keyboard.press("ArrowDown");
  await expect(editor(page)).toHaveValue("Second");
  await page.keyboard.press("Backspace");
  await expect(draftRow(page, "Second")).toHaveCount(0);
  // The editor moves on to the draft that is left.
  await expect(editor(page)).toHaveValue("jack and jill");

  // Undo brings it back, and Escape closes the draft.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor(page)).toHaveValue("Second");
  await expect(draftRows(page)).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(editor(page)).toHaveCount(0);
  await expect(page).toHaveURL("/");
});

test("on a phone the editor takes the screen and leads back to the list", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(!isMobile, "The desktop shows the list and the editor together");
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The page has no viewport");

  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Written on a phone");

  // The whole screen, navigation included: there is no room to spare
  // next to a keyboard. Only the banner of the sandbox stays above it,
  // which is where somebody new writes their first draft: they must not
  // take it for the real thing while they write.
  const banner = await page.getByRole("note").boundingBox();
  const box = await page.getByRole("region", { name: "Draft" }).boundingBox();
  if (!banner) throw new Error("The banner of the sandbox is not rendered");
  expect(banner).toMatchObject({ x: 0, y: 0, width: viewport.width });
  expect(box).toEqual({
    x: 0,
    y: banner.height,
    width: viewport.width,
    height: viewport.height - banner.height,
  });
  await expect(draftRows(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Back to drafts" }).click();
  await expect(draftRow(page, "Written on a phone")).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  // The list must not scroll sideways, whatever the length of a row.
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);

  // The back button of the browser does the same.
  await draftRow(page, "Written on a phone").click();
  await expect(editor(page)).toHaveValue("Written on a phone");
  await page.goBack();
  await expect(editor(page)).toHaveCount(0);

  // Deleting leads back to the list.
  await draftRow(page, "Written on a phone").click();
  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(
    page.getByRole("heading", { name: "No drafts yet" }),
  ).toBeVisible();
});

test("the command palette never picks a command in place of a post that disappears", async ({
  ownPage: page,
  otherDevice,
  isMobile,
}) => {
  await writeDraft(page, isMobile, "Afternoon pause");
  await writeDraft(page, isMobile, "Morning pause");
  await writeDraft(page, isMobile, "Lunch pause");
  await expectSync(page, "Synced");
  const connection = await connectionOf(page);
  // Only sockets opened from here on go through the connection.
  await page.reload();
  await expectSync(page, "Synced");
  const other = await otherDevice();
  const remove = async (text: string) => {
    await draftRow(other, text).click();
    await other.getByRole("button", { name: "Delete draft" }).click();
    await expect(draftRow(other, text)).toHaveCount(0);
  };

  // The first device gets both deletions in the same patch when it
  // connects again. The search stays as it was.
  await connection.cut();
  await expectSync(page, "Offline");
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Commands" });
  const selected = palette.getByRole("option", { selected: true });
  await palette.getByRole("combobox").fill("pause");
  await expect(selected).toHaveText("Pause the queue");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(selected).toContainText("Lunch pause");
  await remove("Lunch pause");
  await remove("Morning pause");
  await expectSync(other, "Synced");
  await connection.restore();
  await expect(selected).toContainText("Afternoon pause");
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveValue("Afternoon pause");

  // When the last one goes, Enter must not pause the queue, even
  // after another match arrives.
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("pause");
  await page.keyboard.press("End");
  await expect(selected).toContainText("Afternoon pause");
  await remove("Afternoon pause");
  await expect(
    palette.getByRole("option").filter({ hasText: "Afternoon pause" }),
  ).toHaveCount(0);
  await expect(selected).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(palette).toBeVisible();
  await writeDraft(other, isMobile, "Another pause");
  await expect(selected).toContainText("Another pause");
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveValue("Another pause");
});

test("the command palette creates a draft, changes the theme and goes to a screen", async ({
  ownPage: page,
}) => {
  const palette = page.getByRole("dialog", { name: "Commands" });
  const html = page.locator("html");
  await page.emulateMedia({ colorScheme: "light" });

  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("dark");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(html).toContainClass("dark");

  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("queue");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Queue");

  // From another screen: the draft opens on the drafts screen.
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("new draft");
  await page.keyboard.press("Enter");
  await expect(editor(page)).toBeFocused();
  // By the title of the tab: on a phone the editor covers the header.
  await expect(page).toHaveTitle(/^Drafts · /);
  // The palette opens while typing too, and the key is not text then.
  await page.keyboard.type("k");
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor(page)).toHaveValue("k");
});
