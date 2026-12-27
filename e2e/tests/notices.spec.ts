import {
  channelChoice,
  connectionOf,
  connectSimulated,
  draftRow,
  editor,
  expectSync,
  grace,
  openScreen,
  partField,
  publishPanel,
  writeDraft,
} from "../app.ts";
import { expect, type Locator, type Page, test } from "../fixtures.ts";

// Where the notices are: beside what a person needs, on every screen.

/**
 * What somebody could press or type into and would hit a notice instead,
 * at some point of it. A button that sticks out of its notice counts too.
 */
function covered(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const inNotice = (element: Element | null) =>
      element?.closest("[data-sonner-toaster]") != null;
    const parts = [0.1, 0.3, 0.5, 0.7, 0.9];
    return [...document.querySelectorAll("a, button, input, textarea")]
      .filter((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return (
          !inNotice(element) &&
          // What is not shown has no size, and is under nothing.
          width > 0 &&
          parts.some((x) =>
            parts.some((y) =>
              inNotice(
                document.elementFromPoint(left + width * x, top + height * y),
              ),
            ),
          )
        );
      })
      .map(
        (element) => element.getAttribute("aria-label") ?? element.outerHTML,
      );
  });
}

/** The notice that says `text`. */
const notice = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text });

test("a notice covers nothing that can be pressed, in the editor, over a dialog and on the other screens", async ({
  ownPage: page,
}) => {
  // The notices are where they stay at once, and do not slide there.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("One");
  await page.getByRole("button", { name: "Add a part" }).click();
  await partField(page, 2).fill("Two");
  await channelChoice(page, grace).click();

  await page.getByRole("button", { name: "Remove part 2" }).click();
  const removed = notice(page, "Part removed");
  await expect(removed).toBeVisible();
  expect(await covered(page)).toEqual([]);
  // In the letters of the app, not in those of the notice library.
  await expect(removed).toHaveCSS("font-family", /^"Inter Variable"/);

  // A second one, of several lines, in front of the first.
  await page.getByRole("button", { name: `Customize for ${grace}` }).click();
  await page.getByRole("textbox", { name: `for ${grace}` }).fill("Own");
  await channelChoice(page, grace).click();
  await expect(notice(page, `${grace} left out`)).toBeVisible();
  expect(await covered(page)).toEqual([]);

  // Over a dialog.
  await channelChoice(page, grace).click();
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await covered(page)).toEqual([]);
  await page.keyboard.press("Escape");

  // After the editor has closed, with what the screens have in their
  // headers.
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(notice(page, "Publishing to")).toBeVisible();
  expect(await covered(page)).toEqual([]);
  await openScreen(page, "Queue");
  expect(await covered(page)).toEqual([]);
  // A menu that opens where the notice is, as that of the person does in
  // the sidebar, opens over it: "Sign out" takes the pointer.
  await page.getByRole("button", { name: /^Account/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click({ trial: true });
});

test("on a phone on its side a notice covers nothing that can be pressed, and the account menu stays in sight", async ({
  ownPage: page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("One");
  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(notice(page, "Draft deleted")).toBeVisible();
  // Wide enough for the sidebar, and too low for a notice in it.
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByRole("link", { name: "Inbox" })).toBeVisible();
  await expect.poll(() => covered(page)).toEqual([]);
  await expect(notice(page, "Draft deleted")).toBeVisible();
  // The links of the sidebar scroll there, and what is under them stays.
  await page
    .getByRole("button", { name: /^Account/ })
    .click({ trial: true, timeout: 5000 });

  // A dialog is as high as the window, and over the notice.
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Two");
  await channelChoice(page, grace).click();
  await page.getByRole("button", { name: `Customize for ${grace}` }).click();
  await channelChoice(page, grace).click();
  await expect(notice(page, `${grace} left out`)).toBeVisible();
  await channelChoice(page, grace).click();
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await covered(page)).toEqual([]);
  await page.keyboard.press("Escape");
});

test("the Undo of the newest notice stays under the pointer when the pile opens", async ({
  ownPage: page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // The notices are in a strip of their own, and the pointer opens them.
  await page.setViewportSize({ width: 700, height: 390 });
  const texts = ["One", "Two", "Three", "Four"];
  for (const text of texts) await writeDraft(page, true, text);
  for (const text of texts) {
    await draftRow(page, text).click();
    await page.getByRole("button", { name: "Delete draft" }).click();
    await expect(draftRow(page, text)).toHaveCount(0);
  }
  const notices = page.locator("[data-sonner-toast]");
  await expect(notices).toHaveCount(4);
  const newest = page.locator("[data-sonner-toast][data-front=true]");
  await newest.getByRole("button", { name: "Undo" }).hover();
  await expect(newest).toHaveAttribute("data-expanded", "true");
  // Three are shown, and the one beyond them takes no room.
  await expect(notices.filter({ visible: true })).toHaveCount(3);
  // A press where the pointer is brings back the newest, and opens it.
  await page.mouse.down();
  await page.mouse.up();
  await expect(editor(page)).toHaveValue("Four");
});

/** Where the header, the bar and what `rows` finds are on the screen. */
async function places(page: Page, ...rows: Locator[]): Promise<number[]> {
  const boxes = await Promise.all(
    [
      page.getByRole("heading", { level: 1 }),
      page.getByRole("navigation", { name: "Main" }),
      ...rows,
    ].map((locator) => locator.boundingBox()),
  );
  return boxes.map((box) => {
    if (!box) throw new Error("Something is not on the screen");
    return box.y;
  });
}

test("on a phone nothing moves under a finger when a notice comes and goes, nor does an open menu", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(!isMobile, "A desktop has its notices in the sidebar");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await writeDraft(page, isMobile, "Deleted");
  await writeDraft(page, isMobile, "Stays");
  const row = draftRow(page, "Stays");
  const before = await places(page, row);

  await draftRow(page, "Deleted").click();
  // From here on by hand: a notice with an Undo goes after ten seconds.
  await page.clock.install();
  await page.getByRole("button", { name: "Delete draft" }).click();
  await expect(notice(page, "Draft deleted")).toBeVisible();
  expect(await places(page, row)).toEqual(before);
  expect(await covered(page)).toEqual([]);
  await page.clock.runFor(11_000);
  await expect(notice(page, "Draft deleted")).toHaveCount(0);
  expect(await places(page, row)).toEqual(before);

  // The menu of a queued post, which has "Send now" next to "Edit".
  await row.click();
  await channelChoice(page, grace).click();
  await publishPanel(page).getByRole("button", { name: "Schedule…" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Schedule", exact: true })
    .click();
  const queued = page.locator("[data-sonner-toast]");
  await expect(queued).toBeVisible();
  await openScreen(page, "Queue");
  await page.getByRole("button", { name: "Actions for “Stays”" }).click();
  // Where it is once it has opened, which it does in a short animation.
  await page
    .getByRole("menu")
    .evaluate((menu) =>
      Promise.all(menu.getAnimations().map(({ finished }) => finished)),
    );
  const item = page.getByRole("menuitem").first();
  // The menu hides the rest of the page from a screen reader and so from
  // `getByRole`: only its own place is looked at.
  const open = (await item.boundingBox())?.y;
  expect(open).toBeDefined();
  await expect(queued).toBeVisible();
  await page.clock.runFor(11_000);
  await expect(queued).toHaveCount(0);
  expect((await item.boundingBox())?.y).toBeCloseTo(open ?? 0, 1);
});

test("a notice behind a shorter one has nothing that can be pressed, and an open pile covers nothing", async ({
  ownPage: page,
  otherDevice,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // The size of a phone on the desktop too, whose pointer opens the pile.
  await page.setViewportSize({ width: 390, height: 844 });
  const connection = await connectionOf(page);
  await page.reload();
  await writeDraft(page, true, "Gone elsewhere");
  await writeDraft(page, true, "Deleted here");
  await expectSync(page, "Synced");

  // The tall one: an edit that is refused, and that the notice quotes.
  await draftRow(page, "Gone elsewhere").click();
  await expect(editor(page)).toHaveValue("Gone elsewhere");
  await connection.cut();
  await editor(page).fill("The ferry leaves the small harbour. ".repeat(3));
  const other = await otherDevice();
  await draftRow(other, "Gone elsewhere").click();
  await other.getByRole("button", { name: "Delete draft" }).click();
  await expectSync(other, "Synced");
  await connection.restore();
  const tall = notice(page, "An edit was not saved");
  await expect(tall).toBeVisible();
  // And a short one in front of it.
  await draftRow(page, "Deleted here").click();
  await page.getByRole("button", { name: "Delete draft" }).click();
  const short = notice(page, "Draft deleted");
  await expect(short).toBeVisible();
  await expect(tall).toHaveAttribute("data-front", "false");

  /** Whether a press reaches a button of a notice that is behind another. */
  const reachesHidden = () =>
    page.evaluate(() => {
      for (let x = 1; x < window.innerWidth; x += 3) {
        for (let y = 1; y < window.innerHeight; y += 3) {
          const button = document.elementFromPoint(x, y)?.closest("button");
          if (button?.closest("[data-front=false]")) return true;
        }
      }
      return false;
    });
  expect(await reachesHidden()).toBe(false);
  expect(await covered(page)).toEqual([]);

  await short.hover({ position: { x: 100, y: 10 } });
  await expect(tall).toHaveAttribute("data-expanded", "true");
  expect(await reachesHidden()).toBe(true);
  expect(await covered(page)).toEqual([]);
});
