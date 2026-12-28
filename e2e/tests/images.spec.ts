import { writeFile } from "node:fs/promises";
import {
  backToList,
  channelChoice,
  connectionOf,
  connectSimulated,
  connectSimulatedLinkedIn,
  connectSimulatedThreads,
  draftRow,
  editor,
  expectSync,
  feedOf,
  grace,
  graceOnLinkedIn,
  graceOnThreads,
  localData,
  openScreen,
  overflowOf,
  partField,
  publishPanel,
  sentPost,
  serviceWorkerAnswersFor,
} from "../app.ts";
import { expect, type Locator, type Page, test } from "../fixtures.ts";
import { file, png } from "../images.ts";

// Images in the editor of a draft, with the built Worker behind the page:
// attaching, describing, moving and removing them, what an account would
// refuse, an upload that is cut off, and a post that goes out with its
// image. Each test is somebody of its own, in their own sandbox:
// `ownPage`. The Worker tests cover what the server makes of a file.

/** The images of the one part of the open draft, or of part `number`. */
function images(page: Page, of = "the post"): Locator {
  return page.getByRole("list", { name: `Images of ${of}` });
}

/** The image `number`, from 1, of the open draft's part. */
function image(page: Page, number: number, of = "the post"): Locator {
  return images(page, of)
    .getByRole("listitem")
    .nth(number - 1);
}

/** The field for the description of an image. */
const description = (tile: Locator) =>
  tile.getByRole("textbox", { name: /^Description of image/ });

/** Chooses `files` with the picker of the part, as a person does. */
async function choose(
  page: Page,
  files: ReturnType<typeof file>[],
  of = "the post",
) {
  await page.getByLabel(`Image or video files for ${of}`).setInputFiles(files);
}

/** The descriptions of the images of the part, in the order they are shown in. */
const descriptions = (page: Page, of = "the post") =>
  images(page, of)
    .getByRole("textbox")
    .evaluateAll((fields) =>
      fields.map((field) => (field as HTMLTextAreaElement).value),
    );

/** Waits until no image of the part says where its upload stands. */
async function uploaded(page: Page, count: number, of = "the post") {
  await expect(images(page, of).getByRole("listitem")).toHaveCount(count);
  // The server reads each file and makes a small picture of it, which
  // takes its time on a machine that runs other tests.
  await expect(images(page, of).getByRole("status")).toHaveCount(0, {
    timeout: 30_000,
  });
  // Each has its picture.
  await expect(images(page, of).locator("img")).toHaveCount(count);
}

test("images are attached to a draft, described, moved and removed, and all of it is the server's", async ({
  ownPage: page,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("A harbour");
  await choose(page, [
    file("boats.png", png(320, 240)),
    file("pier.png", png(240, 320, { color: [20, 90, 200] })),
  ]);
  await uploaded(page, 2);

  // The editor reminds of the descriptions, and keeps nothing back.
  await expect(page.locator("[data-image-notes]")).toContainText(
    "The images have no description.",
  );
  await description(image(page, 1)).fill("Boats at dusk");
  await description(image(page, 2)).fill("The pier");
  await expect(page.locator("[data-image-notes]")).toHaveCount(0);
  // More than a description holds is refused, and not cut.
  await description(image(page, 2)).focus();
  await page.keyboard.insertText("x".repeat(5_000));
  await expect(
    page.getByText("A description holds 5,000 characters."),
  ).toBeVisible();
  await expect(description(image(page, 2))).toHaveValue("The pier");

  // The second comes first, and back.
  await image(page, 2)
    .getByRole("button", { name: "Move image 2 of the post earlier" })
    .click();
  expect(await descriptions(page)).toEqual(["The pier", "Boats at dusk"]);
  await expect(
    image(page, 1).getByRole("button", { name: /earlier$/ }),
  ).toBeDisabled();
  await image(page, 1)
    .getByRole("button", { name: "Move image 1 of the post later" })
    .click();
  expect(await descriptions(page)).toEqual(["Boats at dusk", "The pier"]);

  await image(page, 1)
    .getByRole("button", { name: "Remove image 1 of the post" })
    .click();
  expect(await descriptions(page)).toEqual(["The pier"]);
  expect(await overflowOf(page)).toBe(0);

  // What the server took: after a reload, the page has what the copy of
  // the device was given back.
  await expectSync(page, "Synced");
  await page.reload();
  await expect(editor(page)).toHaveValue("A harbour");
  expect(await descriptions(page)).toEqual(["The pier"]);
  await uploaded(page, 1);
});

test("a tablet leaves room to describe, move and remove each image", async ({
  ownPage: page,
  isMobile,
}) => {
  test.skip(isMobile, "The test sets the width of the window itself");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("An older draft");
  await editor(page).press("Escape");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("The harbour");
  await choose(page, [file("boats.png", png(80, 60))]);
  await uploaded(page, 1);
  await description(image(page, 1)).fill("Boats");

  for (const width of [768, 820, 1024, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const row = draftRow(page, "The harbour");
    const wide = width === 1280;
    await expect(row).toBeVisible({ visible: wide });
    await expect(page.getByRole("button", { name: "New draft" })).toBeVisible({
      visible: wide,
    });
    // The editor must leave the sidebar in reach.
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Sent" })
      .click({ trial: true });
    await choose(page, [file("pier.png", png(60, 80))]);
    await uploaded(page, 2);
    await description(image(page, 2)).fill("The pier");
    await image(page, 2)
      .getByRole("button", { name: /earlier$/ })
      .click();
    expect(await descriptions(page)).toEqual(["The pier", "Boats"]);
    // At 768 and 820 the second tile used to take this press.
    await image(page, 1)
      .getByRole("button", { name: /^Remove/ })
      .click();
    expect(await descriptions(page)).toEqual(["Boats"]);
    expect(await overflowOf(page)).toBe(0);

    await editor(page).press("Escape");
    await expect(row).toBeFocused();
    await expect(editor(page)).toBeVisible({ visible: wide });
    if (!wide) {
      // Moving down the list must not open the editor over it.
      await page.keyboard.press("ArrowDown");
      await expect(draftRow(page, "An older draft")).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(row).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(editor(page)).toBeFocused();
    }
  }

  // At 1280 the row has the focus. Narrowing the window hides it.
  await page.setViewportSize({ width: 820, height: 900 });
  await expect(editor(page)).toBeFocused();

  // So does a draft that the keys bring back.
  await editor(page).press("Escape");
  await page.keyboard.press("Backspace");
  await expect(draftRow(page, "The harbour")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor(page)).toHaveValue("The harbour");
  await expect(editor(page)).toBeFocused();
  // From the page, Backspace deletes no draft that covers the list
  // either. Escape works from there, so the key press before it was
  // heard.
  await editor(page).evaluate((field) => field.blur());
  await page.keyboard.press("Backspace");
  await expect(editor(page)).toHaveValue("The harbour");
  await page.keyboard.press("Escape");
  await expect(draftRow(page, "The harbour")).toBeFocused();

  // An address can name anything, and Escape still leads to the list.
  await page.goto("/?draft=foo%22bar");
  await expect(page.getByText("Draft not found")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "New draft" })).toBeFocused();
});

test("a file that is no image is not taken, and a part takes four images", async ({
  ownPage: page,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Too much");
  await choose(page, [
    file("script.png", Buffer.from("<script>alert(1)</script>")),
    ...["a", "b", "c", "d", "e"].map((name) =>
      file(`${name}.png`, png(64, 48)),
    ),
  ]);
  await expect(
    page.getByRole("listitem").filter({
      hasText:
        "script.png is not a JPEG, PNG, WebP or GIF image, or an MP4 or QuickTime video.",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("listitem").filter({
      hasText: "e.png was not added: a part has 4 images at most.",
    }),
  ).toBeVisible();
  await uploaded(page, 4);
  await expect(page.getByRole("button", { name: "Add more" })).toBeDisabled();
  expect(await overflowOf(page)).toBe(0);
});

test("what an account would refuse of the images is said next to it, and the draft does not go out until it is cured", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedThreads(page, graceOnThreads);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("With an image");
  await channelChoice(page, grace).click();
  await channelChoice(page, graceOnThreads).click();
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  await expect(publish).toBeEnabled();

  // The upload alone loses its connection. It keeps the draft back
  // once, without a refusal beside either account.
  const chunk = /\/media\/[^/]+\/upload\/1$/;
  await page.route(chunk, (route) => route.abort("connectionfailed"));
  await choose(page, [file("boats.png", png(320, 240))]);
  await expect(publishPanel(page).getByRole("status")).toHaveText(
    "The upload is waiting for a connection.",
  );
  await expect(publishPanel(page)).not.toContainText("would refuse");
  await expect(publish).toBeDisabled();
  await page.unroute(chunk);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await uploaded(page, 1);
  await expect(publish).toBeEnabled();

  // A description that Mastodon takes and Threads does not: said next to
  // that account, and of no other.
  await description(image(page, 1)).fill(
    "A long look at the harbour. ".repeat(40),
  );
  await expect(publishPanel(page)).toContainText("Threads takes 1000.");
  await expect(publishPanel(page)).not.toContainText("Mastodon takes");
  await expect(publish).toBeDisabled();
  expect(await overflowOf(page)).toBe(0);

  // Within what Threads takes, the draft can go to both.
  await description(image(page, 1)).fill("Boats at dusk");
  await expect(publish).toBeEnabled();
});

test("a post goes out with its image, which the Sent screen and the feed of the simulated account show with its description", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  const text = "The harbour, with a picture";
  await editor(page).fill(text);
  await choose(page, [file("boats.png", png(320, 240))]);
  await uploaded(page, 1);
  await description(image(page, 1)).fill("Boats at dusk");
  await channelChoice(page, grace).click();
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Sent");
  const post = sentPost(page, text);
  await expect(post).toContainText("Sent");
  // The small picture that pigy keeps, by its description.
  await expect(post.getByRole("img", { name: "Boats at dusk" })).toBeVisible();

  await openScreen(page, "Simulator");
  const published = feedOf(page, grace)
    .getByRole("article")
    .filter({ hasText: text });
  const shown = published.getByRole("img", { name: "Boats at dusk" });
  await expect(shown).toBeVisible();
  // A picture that was drawn: the simulated network handed back an image.
  expect(
    await shown.evaluate(
      (element) => (element as HTMLImageElement).naturalWidth,
    ),
  ).toBe(320);
  expect(await overflowOf(page)).toBe(0);
});

test("a post does not go out while the image that was chosen for it is still being read", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("The harbour, with a picture");
  await channelChoice(page, grace).click();
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  await expect(publish).toBeEnabled();

  // A slow disk, or a phone that has to fetch the photo first.
  const letRead = await page.evaluateHandle(() => {
    let read = () => {};
    const may = new Promise<void>((resolve) => {
      read = resolve;
    });
    const { stream } = Blob.prototype;
    Blob.prototype.stream = function (this: Blob) {
      const { readable, writable } = new TransformStream();
      void may.then(() => stream.call(this).pipeTo(writable));
      return readable;
    };
    return read;
  });
  await choose(page, [file("boats.png", png(320, 240))]);
  await expect(publish).toBeDisabled();
  await expect(publishPanel(page)).toContainText(
    "The upload needs to finish before you can publish.",
  );
  await expect(images(page).getByRole("listitem")).toHaveCount(0);

  await letRead.evaluate((read) => read());
  await uploaded(page, 1);
  await expect(publish).toBeEnabled();
});

test("a picture missed offline comes back in the open draft and on Sent", async ({
  ownPage: page,
  context,
}) => {
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("The harbour");
  await choose(page, [file("boats.png", png(80, 60))]);
  await uploaded(page, 1);
  await channelChoice(page, grace).click();
  await expectSync(page, "Synced");
  await serviceWorkerAnswersFor(page);

  const picture = images(page).locator("img");
  // A reload leaves the page without the picture it kept in memory.
  const reloadOffline = async () => {
    await context.setOffline(true);
    const missed = page.waitForEvent("requestfailed", (request) =>
      request.url().endsWith("/thumbnail"),
    );
    await page.reload();
    await missed;
    await expectSync(page, "Offline");
    await expect(picture).toHaveCount(0);
  };
  await reloadOffline();
  // On the first return the picture still cannot be fetched. Editing
  // the draft must not start another request.
  let tries = 0;
  await page.route("**/thumbnail", (route) => {
    tries += 1;
    return tries === 1 ? route.abort("connectionfailed") : route.continue();
  });
  await context.setOffline(false);
  await expectSync(page, "Synced");
  await expect.poll(() => tries).toBe(1);
  await description(image(page, 1)).fill("Boats");
  await expectSync(page, "Synced");
  await expect(picture).toHaveCount(0);
  expect(tries).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(picture).toBeVisible();
  expect(tries).toBe(2);
  await page.unroute("**/thumbnail");

  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);
  await openScreen(page, "Sent");
  await expect(sentPost(page, "The harbour")).toContainText("Sent");
  await reloadOffline();
  await context.setOffline(false);
  await expectSync(page, "Synced");
  await expect(picture).toBeVisible();
});

test("sync recovers before a picture fails, and only the request without an answer is repeated", async ({
  ownPage: page,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await choose(page, [
    file("boats.png", png(80, 60)),
    file("pier.png", png(60, 80)),
  ]);
  await uploaded(page, 2);
  await expectSync(page, "Synced");

  const connection = await connectionOf(page);
  await connection.cut({ api: true });
  // One picture gets a 404. The other request is still on its way
  // when the server comes back, and fails only then.
  let pending: string | undefined;
  let missed = 0;
  let gone = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/thumbnail", async (route) => {
    const path = route.request().url();
    pending ??= path;
    if (pending !== path) {
      gone++;
      return route.fulfill({ status: 404 });
    }
    missed++;
    if (missed > 1) return route.continue();
    await held;
    await route.abort("connectionfailed");
  });
  await page.reload();
  await expectSync(page, "Offline");
  await expect.poll(() => [missed, gone]).toEqual([1, 1]);
  await connection.restore({ notify: false });
  await expectSync(page, "Synced");
  release();
  await expect(images(page).locator("img")).toHaveCount(1);
  expect([missed, gone]).toEqual([2, 1]);
});

test("an upload asks nothing until the server has the row of its image", async ({
  ownPage: page,
}) => {
  // What the page asks of the upload, and what the server answers.
  const answers: string[] = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    const step = pathname.split("/upload")[1];
    if (step === undefined || !pathname.includes("/media/")) return;
    answers.push(
      `${response.request().method()} ${step || "/"} ${response.status()}`,
    );
  });
  // The route applies to the sockets that are opened after it.
  const connection = await connectionOf(page);
  await page.reload();
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Held back");
  await expectSync(page, "Synced");

  // The change that makes the row of the image is held back on its way.
  connection.hold();
  await choose(page, [file("boats.png", png(320, 240))]);
  await expect(image(page, 1).getByRole("status")).toHaveText(
    "Waiting to upload",
  );
  // Before, the upload began at once, and the server answered that it has
  // no such image, which the browser writes into the console. The tile
  // said that it waits only after that answer.
  expect(answers).toEqual([]);

  connection.release();
  await uploaded(page, 1);
  expect(answers).toEqual(["POST / 200", "PUT /1 200", "POST /complete 200"]);
});

test("signing out while an image is on its way asks first, and counts the image", async ({
  ownPage: page,
  isMobile,
}) => {
  // The chunks of the upload get no answer: the file waits on the device.
  await page.route(/\/media\/[^/]+\/upload\/\d+$/, (route) =>
    route.abort("connectionfailed"),
  );
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Not uploaded yet");
  await choose(page, [file("boats.png", png(320, 240))]);
  await expect(image(page, 1).getByRole("status")).toHaveText(
    "Waiting for a connection",
    { timeout: 30_000 },
  );
  // Every change is synced: the image alone is not on the server.
  await expectSync(page, "Synced");
  await backToList(page, isMobile);
  const account = page
    .getByRole("button", { name: "Account" })
    .filter({ visible: true });

  await account.click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  // Before, nothing was asked, and the file went with the copies.
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("1 change has not been synced");
  await dialog.getByRole("button", { name: "Stay signed in" }).click();
  await expect(draftRow(page, "Not uploaded yet")).toBeVisible();

  await account.click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await dialog.getByRole("button", { name: "Sign out and delete" }).click();
  await expect(page).toHaveURL("/sign-in");
  expect(await localData(page)).toEqual({ copies: [], session: null });
});

test("a thread with images goes out to a simulated LinkedIn account as one post with the images of every part, which the editor says before", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  const text = "The harbour, in two parts";
  await editor(page).fill(text);
  await choose(page, [file("boats.png", png(320, 240))]);
  await uploaded(page, 1);
  await description(image(page, 1)).fill("Boats at dusk");
  await page.getByRole("button", { name: "Add a part" }).click();
  await partField(page, 2).fill("And the gulls");
  await choose(page, [file("gulls.png", png(240, 320))], "part 2");
  await uploaded(page, 1, "part 2");
  await description(image(page, 1, "part 2")).fill("Gulls on a post");
  await channelChoice(page, graceOnLinkedIn).click();
  // What becomes of the images of a thread there, said under each part.
  await expect(
    page.getByText(
      "LinkedIn gets the parts as one post, with these images and those of the other parts together.",
    ),
  ).toHaveCount(2);
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Simulator");
  const published = feedOf(page, graceOnLinkedIn)
    .getByRole("article")
    .filter({ hasText: text });
  await expect(published).toHaveCount(1);
  await expect(
    published.getByRole("img", { name: "Boats at dusk" }),
  ).toBeVisible();
  await expect(
    published.getByRole("img", { name: "Gulls on a post" }),
  ).toBeVisible();
  expect(await overflowOf(page)).toBe(0);
});

test("a post with two images goes out to a simulated Threads account, which fetched them from pigy, as a carousel", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulatedThreads(page, graceOnThreads);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  const text = "Two pictures of the harbour";
  await editor(page).fill(text);
  await choose(page, [
    file("boats.png", png(320, 240)),
    file("gulls.png", png(240, 320)),
  ]);
  await uploaded(page, 2);
  await description(image(page, 1)).fill("Boats at dusk");
  await description(image(page, 2)).fill("Gulls on a post");
  await channelChoice(page, graceOnThreads).click();
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Sent");
  await expect(sentPost(page, text)).toContainText("Sent");

  await openScreen(page, "Simulator");
  const published = feedOf(page, graceOnThreads)
    .getByRole("article")
    .filter({ hasText: text });
  const shown = published.getByRole("img", { name: "Gulls on a post" });
  await expect(shown).toBeVisible();
  await expect(
    published.getByRole("img", { name: "Boats at dusk" }),
  ).toBeVisible();
  // What Threads fetched at pigy's link was the image.
  expect(
    await shown.evaluate(
      (element) => (element as HTMLImageElement).naturalWidth,
    ),
  ).toBe(240);
});

test("an upload that loses its connection waits, says so, and goes on with what is missing, also after the page was loaded again", async ({
  ownPage: page,
}) => {
  // Noise does not compress: a file of more than one chunk of 5 MiB.
  const large = png(1400, 1300, { noise: true });
  expect(large.length).toBeGreaterThan(5 * 1024 * 1024);

  // What the page sends of the upload, and a connection that fails the
  // second chunk for as long as the test says.
  const sent: string[] = [];
  let cut = true;
  await page.route(/\/media\/[^/]+\/upload(\/|$)/, async (route) => {
    const request = route.request();
    const step = new URL(request.url()).pathname.split("/upload")[1] || "/";
    sent.push(`${request.method()} ${step}`);
    if (cut && step === "/2") return route.abort("connectionfailed");
    return route.continue();
  });

  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("A large picture");
  await choose(page, [file("large.png", large)]);
  const status = image(page, 1).getByRole("status");
  await expect(status).toHaveText("Waiting for a connection", {
    timeout: 30_000,
  });
  // The picture is on the page all the same, from the file itself.
  await expect(image(page, 1).locator("img")).toBeVisible();
  expect(sent).toContain("PUT /1");

  // The page is loaded again while the upload waits: the device has kept
  // the file, and the row of the image says that it is on its way.
  await expectSync(page, "Synced");
  await page.reload();
  await expect(editor(page)).toHaveValue("A large picture");
  await expect(image(page, 1).getByRole("status")).toHaveText(
    "Waiting for a connection",
    { timeout: 30_000 },
  );

  cut = false;
  await uploaded(page, 1);
  // The first chunk went up once: after the reload the page asked what
  // the server has, and sent the rest.
  expect(sent.filter((step) => step === "PUT /1")).toHaveLength(1);
  expect(sent.filter((step) => step === "POST /complete")).toHaveLength(1);
  expect(sent.at(-1)).toBe("POST /complete");
});

test("an offline schema upgrade keeps an interrupted upload until the workspace returns", async ({
  ownPage: page,
  context,
}) => {
  await page.route(/\/media\/[^/]+\/upload\/1$/, (route) =>
    route.abort("connectionfailed"),
  );
  await page.getByRole("button", { name: "New draft" }).click();
  const text = "A photo for later";
  await editor(page).fill(text);
  await choose(page, [file("harbour.png", png(80, 60))]);
  await expect(image(page, 1).getByRole("status")).toHaveText(
    "Waiting for a connection",
  );
  await expectSync(page, "Synced");
  await serviceWorkerAnswersFor(page);

  // The old app closed after confirming the row, before sending the file.
  const copy = (await localData(page)).copies.find(
    (name) => !name.endsWith("/files"),
  );
  if (!copy) throw new Error("Missing local workspace");
  await page.goto("/icon.svg");
  await page.evaluate(
    (name) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("meta", "readwrite");
          const store = tx.objectStore("meta");
          const read = store.get("meta");
          read.onsuccess = () => {
            store.put({ ...read.result, schemaVersion: 12 }, "meta");
          };
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          db.close();
        };
      }),
    copy,
  );
  // Two days later the new app needs a fresh snapshot. Without one it
  // cannot tell an abandoned file from one still attached to a draft.
  await page.clock.setFixedTime(new Date(Date.now() + 2 * 86_400_000));
  await context.setOffline(true);
  await page.goto("/");
  await expectSync(page, "Offline");
  await expect(draftRow(page, text)).toHaveCount(0);

  await page.unroute(/\/media\/[^/]+\/upload\/1$/);
  await context.setOffline(false);
  await expectSync(page, "Synced");
  await draftRow(page, text).click();
  await uploaded(page, 1);
  await expect(image(page, 1).locator("img")).toBeVisible();
});

test("of two tabs, the one that attached an image uploads it, and the other takes the upload over when that one is closed", async ({
  ownPage: page,
  context,
}) => {
  const large = png(1400, 1300, { noise: true });
  /** What a page sends of an upload, and a second chunk that fails while `cut`. */
  let cut = true;
  const watch = async (tab: Page) => {
    const sent: string[] = [];
    await tab.route(/\/media\/[^/]+\/upload(\/|$)/, async (route) => {
      const request = route.request();
      const step = new URL(request.url()).pathname.split("/upload")[1] || "/";
      sent.push(`${request.method()} ${step}`);
      if (cut && step === "/2") return route.abort("connectionfailed");
      return route.continue();
    });
    return sent;
  };
  const sentByFirst = await watch(page);
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("Two tabs");
  await choose(page, [file("large.png", large)]);
  await expect(image(page, 1).getByRole("status")).toHaveText(
    "Waiting for a connection",
    { timeout: 30_000 },
  );
  expect(sentByFirst).toContain("PUT /1");

  // A second tab of the same person opens the draft. The rows and the
  // file that the device keeps reach it too, and before, it uploaded the
  // file as well.
  const second = await context.newPage();
  const sentBySecond = await watch(second);
  await second.goto("/");
  await draftRow(second, "Two tabs").click();
  await expect(image(second, 1).getByRole("status")).toHaveText(
    "Uploading in another window",
    { timeout: 30_000 },
  );
  expect(sentBySecond).toEqual([]);

  // The first tab is closed while its upload waits: the second takes it
  // over, from the chunks that the server has.
  cut = false;
  await page.close();
  await uploaded(second, 1);
  expect(sentBySecond[0]).toBe("POST /");
  expect(sentBySecond).not.toContain("PUT /1");
  expect(sentBySecond.at(-1)).toBe("POST /complete");
});

test("an image that is removed can be brought back, with its description and in its place, while there is room for it", async ({
  ownPage: page,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("A harbour");
  await choose(
    page,
    ["a", "b", "c", "d"].map((name) => file(`${name}.png`, png(64, 48))),
  );
  // Nothing waits for the uploads: an image can go and come back while
  // its own is under way.
  await expect(images(page).getByRole("listitem")).toHaveCount(4);
  for (const [index, alt] of ["One", "Two", "Three", "Four"].entries()) {
    await description(image(page, index + 1)).fill(alt);
  }
  const removed = page
    .getByRole("listitem")
    .filter({ hasText: "Image removed" });
  const undo = removed.getByRole("button", { name: "Undo" });

  await image(page, 2)
    .getByRole("button", { name: /^Remove/ })
    .click();
  expect(await descriptions(page)).toEqual(["One", "Three", "Four"]);
  // The keyboard is on the image in its place, and not on the page, where
  // the next letter is a shortcut.
  await expect(
    image(page, 2).getByRole("button", { name: /^Remove/ }),
  ).toBeFocused();
  // Enter that is held goes on pressing a button, and must not take out
  // one image after another.
  await page.keyboard.down("Enter");
  await expect(images(page).getByRole("listitem")).toHaveCount(2);
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await descriptions(page)).toEqual(["One", "Four"]);

  // The notices are a stack, the newest first.
  await removed.first().hover();
  await expect(undo).toHaveCount(2);
  await undo.last().click();
  await expect.poll(() => descriptions(page)).toEqual(["One", "Two", "Four"]);
  await expect(editor(page)).toBeFocused();
  // The place that the other one had is taken by a new image.
  await choose(page, [file("e.png", png(64, 48))]);
  await expect(images(page).getByRole("listitem")).toHaveCount(4);
  // The notice that was pressed stays on the page while it fades.
  await expect(undo).toHaveCount(1);
  await undo.click();
  await expect(
    page.getByRole("listitem").filter({
      hasText: "The image was not brought back",
    }),
  ).toContainText("A part has 4 images at most.");
  await expect(editor(page)).toBeFocused();

  // And the server has taken all of it.
  await uploaded(page, 4);
  await expectSync(page, "Synced");
  expect(await descriptions(page)).toEqual(["One", "Two", "Four", ""]);

  // The last one leaves the keyboard on the button that adds one.
  for (let left = 4; left > 0; left -= 1) {
    await image(page, left)
      .getByRole("button", { name: /^Remove/ })
      .click();
    await expect(images(page).getByRole("listitem")).toHaveCount(left - 1);
  }
  await expect(
    page.getByRole("button", { name: "Add images or a video" }),
  ).toBeFocused();

  // With the only draft gone there is no text and no row to go to.
  await page.getByRole("button", { name: "Delete draft" }).click();
  // The newest notice, which lies over the others until they spread.
  await page.getByRole("listitem").filter({ hasText: "Draft deleted" }).hover();
  await undo.first().click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "that it was in is gone" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "New draft" })).toBeFocused();
});

test("an image that is dropped on a part of a thread goes into that part, and an Undo brings a removed part back with it", async ({
  ownPage: page,
  isMobile,
}) => {
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("First");
  await page.getByRole("button", { name: "Add a part" }).click();
  await partField(page, 2).fill("Second");

  // Dropped on the second part, as from a folder.
  const transfer = await droppedImage(page);
  await partField(page, 2).dispatchEvent("drop", { dataTransfer: transfer });
  await uploaded(page, 1, "part 2");
  await expect(images(page, "part 1")).toHaveCount(0);
  await description(image(page, 1, "part 2")).fill("Boats");

  await page.getByRole("button", { name: "Remove part 2" }).click();
  await expect(images(page, "part 2")).toHaveCount(0);
  await page
    .getByRole("listitem")
    .filter({ hasText: "Part removed" })
    .getByRole("button", { name: "Undo" })
    .click();
  await expect(partField(page, 2)).toHaveValue("Second");
  expect(await descriptions(page, "part 2")).toEqual(["Boats"]);
  await uploaded(page, 1, "part 2");
  if (isMobile) expect(await overflowOf(page)).toBe(0);
});

/** An image dragged in from a folder. */
function droppedImage(page: Page) {
  return page.evaluateHandle((data) => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const dropped = new DataTransfer();
    dropped.items.add(new File([bytes], "boats.png", { type: "image/png" }));
    return dropped;
  }, png(80, 60).toString("base64"));
}

test("a file goes to the part under it or the last part visited in the editor", async ({
  ownPage: page,
}) => {
  const transfer = await droppedImage(page);
  // The list and the rest of the app take no file. The browser would
  // open it instead unless the drop is cancelled.
  const fellThrough = () =>
    page.evaluate(
      (dataTransfer) =>
        document.body.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        ),
      transfer,
    );
  expect(await fellThrough()).toBe(false);

  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("First");
  const fileDrag = { dataTransfer: transfer };
  const target = page.locator("[data-drop-target]");
  const panel = publishPanel(page);
  await panel.dispatchEvent("dragover", fileDrag);
  await expect(target.getByRole("textbox")).toHaveValue("First");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(target).toHaveCount(0);

  await page.getByRole("button", { name: "Add a part" }).click();
  const first = partField(page, 1);
  const second = partField(page, 2);
  await second.fill("Second");
  const text = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "Boats");
    return data;
  });
  await first.dispatchEvent("dragover", { dataTransfer: text });
  await expect(target).toHaveCount(0);

  // Nobody has been in a part since the thread was opened again: the
  // first part takes the file, and not the one that was written last.
  // Through another draft, since Escape closes the editor on a phone only.
  await second.press("Escape");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).press("Escape");
  await draftRow(page, "First").click();
  await panel.dispatchEvent("dragover", fileDrag);
  await expect(target.getByRole("textbox")).toHaveValue("First");
  await second.focus();

  // Dragged by the browser itself: whether it hands the page a drop goes
  // by what the page said while the file was over it.
  const pdf = test.info().outputPath("map.pdf");
  await writeFile(pdf, "%PDF");
  const box = await first.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const drag = (type: "dragEnter" | "dragOver" | "drop") =>
    cdp.send("Input.dispatchDragEvent", {
      type,
      x: (box?.x ?? 0) + 10,
      y: (box?.y ?? 0) + 10,
      data: { items: [], files: [pdf], dragOperationsMask: 1 },
    });
  await drag("dragEnter");
  await drag("dragOver");
  await expect(target).toHaveCount(0);
  await drag("drop");
  await expect(page.getByText(/^map.pdf is not a JPEG/)).toBeVisible();

  await first.dispatchEvent("dragenter", fileDrag);
  await expect(target).toHaveCount(1);
  await expect(target.getByRole("textbox")).toHaveValue("First");
  // The new child gets dragenter before the old one gets dragleave.
  const add = page.getByRole("button", { name: "Add a part after part 1" });
  await add.dispatchEvent("dragenter", fileDrag);
  await first.dispatchEvent("dragleave", fileDrag);
  await expect(target.getByRole("textbox")).toHaveValue("First");
  await add.dispatchEvent("dragleave", fileDrag);
  await expect(target).toHaveCount(0);

  await panel.dispatchEvent("dragover", fileDrag);
  await expect(target.getByRole("textbox")).toHaveValue("Second");
  await panel.dispatchEvent("drop", fileDrag);
  await expect(target).toHaveCount(0);
  await uploaded(page, 1, "part 2");
  await expect(images(page, "part 1")).toHaveCount(0);

  expect(await fellThrough()).toBe(false);
  // Chromium otherwise offers the thumbnail itself as a new file.
  await expect(image(page, 1, "part 2").locator("img")).toHaveJSProperty(
    "draggable",
    false,
  );

  await choose(
    page,
    ["a", "b", "c"].map((name) => file(name, png(16, 16))),
    "part 2",
  );
  await expect(images(page, "part 2").getByRole("listitem")).toHaveCount(4);
  await second.dispatchEvent("dragover", fileDrag);
  await expect(target).toHaveCount(0);
  await second.dispatchEvent("drop", fileDrag);
  await expect(
    page.getByText("boats.png was not added: a part has 4 images at most."),
  ).toBeVisible();
});
