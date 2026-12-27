import {
  backToList,
  draftRows,
  editor,
  expectSync,
  expectWorkspace,
  overflowOf,
  serviceWorkerAnswersFor,
  switchTo,
} from "../app.ts";
import {
  type BrowserContext,
  expect,
  type Page,
  signIn,
  test,
} from "../fixtures.ts";
import { file, png } from "../images.ts";
import { mp4 } from "../videos.ts";

// Sharing to pigy: the manifest registers the app as a share target, and
// Android then posts what another app shares to `/share`, as a form with
// the files, in the installed app. The service worker keeps the files on
// the device and sends the browser on to
// `/share?title=…&text=…&url=…&files=…`. No test has an Android to share
// from: what these show is what the app does with that address, and with
// a form posted to it, which is all that is the app's. That Android
// offers pigy in its share sheet is to be seen on a phone: PLAN.md
// section 19.
//
// The address is one that any website can send a browser to, and the form
// one that any website can post, so neither stores anything: the app shows
// what came and asks.

/** The address that Android opens for a share of `shared`. */
const shareAddress = (shared: Record<string, string>) =>
  `/share?${new URLSearchParams(shared)}`;

/** What the screen says was shared. */
const shared = (page: Page) => page.getByLabel("What was shared");

/** The pictures of the images that were shared. */
const pictures = (page: Page) =>
  page.getByRole("list", { name: "Images that were shared" }).getByRole("img");

/**
 * Posts a share to the app as the share target of the manifest has the
 * browser do: a form of `multipart/form-data` to `/share`, with `fields`
 * and `files` as `images`, from a page of a context whose service worker
 * answers for the app. The page is blank and of nobody, as one of another
 * site is: the form is what such a site could post. Returns the page,
 * which the service worker sends on to the share screen.
 */
async function postShare(
  context: BrowserContext,
  origin: string,
  fields: Record<string, string>,
  files: ReturnType<typeof file>[],
): Promise<Page> {
  const sender = await context.newPage();
  await sender.setContent(
    `<form method="post" enctype="multipart/form-data" action="${origin}/share">${Object.keys(
      fields,
    )
      .map((name) => `<input type="hidden" name="${name}">`)
      .join("")}<input type="file" name="images" multiple></form>`,
  );
  for (const [name, value] of Object.entries(fields)) {
    await sender.locator(`input[name="${name}"]`).evaluate((input, value) => {
      (input as HTMLInputElement).value = value;
    }, value);
  }
  await sender.locator('input[type="file"]').setInputFiles(files);
  await sender.locator("form").evaluate((form) => {
    (form as HTMLFormElement).submit();
  });
  await sender.waitForURL(({ pathname }) => pathname !== "blank");
  return sender;
}

/** How many shares wait on the device of `page` for the share screen. */
const waitingShares = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const request = indexedDB.open("pigy-shares", 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("shares", { keyPath: "id" });
        };
        request.onsuccess = () => {
          const db = request.result;
          const count = db.transaction("shares").objectStore("shares").count();
          count.onsuccess = () => {
            db.close();
            resolve(count.result);
          };
          count.onerror = () => reject(count.error);
        };
        request.onerror = () => reject(request.error);
      }),
  );

/** The images of the part of the open draft, once each has its picture. */
async function uploadedImages(page: Page, count: number) {
  const images = page.getByRole("list", { name: "Images of the post" });
  await expect(images.getByRole("listitem")).toHaveCount(count);
  // The server reads each file and makes a small picture of it, which
  // takes its time on a machine that runs other tests.
  await expect(images.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  await expect(images.locator("img")).toHaveCount(count);
}

const save = (page: Page) =>
  page.getByRole("button", { name: "Save as draft" });

test("the manifest registers pigy for text, links, images and videos at an address of the app's own", async ({
  page,
}) => {
  const response = await page.request.get("/manifest.webmanifest");
  const manifest = await response.json();

  // A share with files is a form that is posted: Chrome on Android asks
  // for the method and the encoding of one, and for the types of file.
  expect(manifest.share_target).toEqual({
    action: "/share",
    method: "POST",
    enctype: "multipart/form-data",
    params: {
      title: "title",
      text: "text",
      url: "url",
      files: [
        {
          name: "images",
          accept: [
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif",
            "video/mp4",
            "video/quicktime",
            ".jpg",
            ".jpeg",
            ".png",
            ".webp",
            ".gif",
            ".mp4",
            ".mov",
          ],
        },
      ],
    },
  });
  // Not a path of the Worker: the answer is the app shell, which the
  // service worker also has without a connection. No session is needed
  // to be given it.
  const shell = await page.request.get(shareAddress({ text: "Hello" }));
  expect(shell.headers()["content-type"]).toContain("text/html");
  expect(await shell.text()).toContain('<div id="root">');
});

test("what is shared is shown with the text and the link put together, and becomes a draft when the person says so", async ({
  ownPage: page,
  isMobile,
}) => {
  await page.goto(
    shareAddress({
      title: "A fine article",
      text: "",
      url: "https://example.com/article",
    }),
  );

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Shared to pigy",
  );
  // Read without its line breaks here: the draft below has them.
  await expect(shared(page)).toHaveText(
    "A fine article https://example.com/article",
  );
  // As text: the address in it is nothing to press.
  await expect(shared(page).getByRole("link")).toHaveCount(0);

  // Saving is the main thing to do there, and has the keyboard.
  await expect(save(page)).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(editor(page)).toHaveValue(
    "A fine article\n\nhttps://example.com/article",
  );
  // The button is gone. Left on the page, the keyboard would publish with
  // the next Ctrl+Enter and nobody would have heard where the draft goes.
  await expect(editor(page)).toBeFocused();
  // In the sandbox, which this device showed last, and on to the draft:
  // the address of the share is gone from the history.
  await expect(page).toHaveURL(/\/\?draft=/);

  // Loading the page again shares nothing a second time: one draft. On a
  // phone the editor covers the list.
  await page.reload();
  await expect(editor(page)).toHaveValue(
    "A fine article\n\nhttps://example.com/article",
  );
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(1);
});

test("a shared text that is longer than a draft holds says before it is saved that its end is left out", async ({
  ownPage,
  context,
}) => {
  await serviceWorkerAnswersFor(ownPage);
  const text = `Begins. ${"word ".repeat(2_400)}The end.`;
  // Through the service worker, which cuts what it puts into the address.
  const origin = new URL(ownPage.url()).origin;
  const page = await postShare(context, origin, { text }, []);

  await expect(shared(page)).toContainText("Begins.");
  await expect(shared(page)).not.toContainText("The end.");
  // Next to the text and with the button, which has the keyboard.
  await expect(
    page.getByText("The text is too long for a draft."),
  ).toBeVisible();
  await expect(save(page)).toBeFocused();
  await expect(save(page)).toHaveAccessibleDescription(
    /10,000 characters: the rest is left out/,
  );
  expect(await overflowOf(page)).toBe(0);
  await save(page).click();
  await expect(editor(page)).toHaveValue(text.slice(0, 10_000));
});

test("opening the address of a share stores nothing: the person can discard what came", async ({
  ownPage: page,
  otherDevice,
}) => {
  // As a website does that sends a signed-in browser here, with a text
  // of its own.
  await page.goto(shareAddress({ text: "Written by somebody else" }));
  await expect(shared(page)).toHaveText("Written by somebody else");
  // The page has nothing to sync, and says so once it has heard from the
  // server: the check below is about a server that was reached.
  await expectSync(page, "Synced");

  // Nothing has reached the other devices of the person.
  const other = await otherDevice();
  await expectSync(other, "Synced");
  await expect(draftRows(other)).toHaveCount(0);

  await page.getByRole("button", { name: "Discard" }).click();

  // And nothing is on this one, where the drafts are read from the copy.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Drafts");
  await expect(page).toHaveURL(/\/$/);
  await expect(draftRows(page)).toHaveCount(0);
});

test("a text that holds its link is not given the link twice", async ({
  ownPage: page,
}) => {
  await page.goto(
    shareAddress({
      text: "Look at this https://example.com/a",
      url: "https://example.com/a",
    }),
  );

  await expect(shared(page)).toHaveText("Look at this https://example.com/a");
});

for (const text of [
  "null",
  "[1,2]",
  '{"a":1}',
  "9007199254740993",
  '"quoted"',
]) {
  test(`a shared text that reads like JSON is the text that it is: ${text}`, async ({
    ownPage: page,
  }) => {
    // A router reads such a value of an address as what it reads like:
    // as nothing, as a list or an object, as a number that it rounds, as
    // a text without its quotation marks.
    await page.goto(shareAddress({ text }));

    await expect(shared(page)).toHaveText(text);
    await save(page).click();
    await expect(editor(page)).toHaveValue(text);
  });
}

test("a share of nothing leads to the drafts and makes none", async ({
  ownPage: page,
}) => {
  await page.goto(shareAddress({ title: " ", text: "" }));

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Drafts");
  await expect(page).toHaveURL(/\/$/);
  await expect(draftRows(page)).toHaveCount(0);
});

test("what is shared can be saved in the other workspace: it stays when the person changes to that one", async ({
  ownPage: page,
}) => {
  // In quotation marks, which the address loses if it is written anew
  // the way the router reads it.
  await page.goto(shareAddress({ text: '"For real"' }));
  await expect(shared(page)).toHaveText('"For real"');
  await expect(page.getByText("The draft is saved in Sandbox.")).toBeVisible();

  await switchTo(page, "Live");

  await expectWorkspace(page, "Live");
  await expect(shared(page)).toHaveText('"For real"');
  await expect(page.getByText("The draft is saved in Live.")).toBeVisible();
  await save(page).click();
  await expect(editor(page)).toHaveValue('"For real"');
  // By the title of the tab, which would name the sandbox: on a phone the
  // editor covers the header with the switch.
  await expect(page).toHaveTitle("Drafts · pigy");
});

test("somebody who is signed out signs in first, and what was shared is there then, as it came", async ({
  page,
  ownEmail,
  isMobile,
}) => {
  // In quotation marks: the way back from signing in must not change it.
  await page.goto(shareAddress({ text: '"Shared while signed out"' }));

  // The app has them sign in, and keeps where they were going.
  await page.waitForURL(({ pathname }) => pathname === "/sign-in");
  await signIn(page, ownEmail);

  // Nothing was saved on the way: they are asked like anybody.
  await expect(shared(page)).toHaveText('"Shared while signed out"');
  await save(page).click();
  await expect(editor(page)).toHaveValue('"Shared while signed out"');
  await backToList(page, isMobile);
  await expect(draftRows(page)).toHaveCount(1);
});

// The server keeps where somebody was going through the sign-in, and no
// address of more than 1,000 characters: a longer one leads to the first
// screen. An address is written in ASCII, so a text in another script is
// several times as long in it as it reads. What was shared does not take
// that way: it stays on the device.
for (const [what, text] of [
  [
    "a long text",
    // 1,500 characters, each of them one of the address.
    `${"Shared while signed out, and long. ".repeat(43).trim()} End.`,
  ],
  [
    "a text in a script that an address has to encode",
    // 200 characters, each of them nine of the address.
    `${"分享到小猪的文字，登录之后还在。".repeat(12)}完完完完完完完完`,
  ],
] as const) {
  test(`${what} that is shared to somebody who is signed out is there after the sign-in, whole`, async ({
    page,
    ownEmail,
    isMobile,
  }) => {
    // The address as Android would open it is longer than the server
    // keeps: the test is about nothing otherwise.
    expect(shareAddress({ text }).length).toBeGreaterThan(1000);
    await page.goto(shareAddress({ text }));
    await page.waitForURL(({ pathname }) => pathname === "/sign-in");

    await signIn(page, ownEmail);

    await expect(shared(page)).toHaveText(text);
    await save(page).click();
    await expect(editor(page)).toHaveValue(text);
    await backToList(page, isMobile);
    await expect(draftRows(page)).toHaveCount(1);

    // Saved, it is no longer kept: the address of a share that names
    // nothing has nothing to offer a second time.
    await page.goto("/share");
    await page.waitForURL(({ pathname }) => pathname === "/");
    // No draft is open, so this is the list, also on a phone.
    await expectSync(page, "Synced");
    await expect(draftRows(page)).toHaveCount(1);
  });
}

test("what was shared to somebody who is signed out and left unsaved after the sign-in is not offered again later", async ({
  page,
  ownEmail,
}) => {
  await page.goto(shareAddress({ text: "Shared, and then left alone" }));
  await page.waitForURL(({ pathname }) => pathname === "/sign-in");
  await signIn(page, ownEmail);
  await expect(shared(page)).toHaveText("Shared, and then left alone");
  // A reload is no decision: the text is still there, as it is for a
  // share that the address holds.
  await page.reload();
  await expect(shared(page)).toHaveText("Shared, and then left alone");

  // They go elsewhere in the app without saying what to do with it.
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");

  // The address of a share that names nothing, typed or kept: a share of
  // nothing, and not the text from before.
  await page.goto("/share");
  await page.waitForURL(({ pathname }) => pathname === "/");
  await expect(shared(page)).toHaveCount(0);
});

test("what is shared without a connection is shown, saved as a draft on the device, and synced later", async ({
  ownPage: page,
  context,
  otherDevice,
}) => {
  // The app is on the device once its service worker answers for it.
  await serviceWorkerAnswersFor(page);
  await context.setOffline(true);

  await page.goto(shareAddress({ text: "Shared on the train" }));

  await expect(shared(page)).toHaveText("Shared on the train");
  await save(page).click();
  await expect(editor(page)).toHaveValue("Shared on the train");

  await context.setOffline(false);
  const other = await otherDevice();
  await expect(draftRows(other)).toContainText("Shared on the train");
});

test("images that are shared are kept on the device, shown, and become a draft with them when the person says so", async ({
  ownPage: page,
  context,
}) => {
  // The service worker takes the form in.
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;

  const screen = await postShare(
    context,
    origin,
    { text: "From the gallery" },
    [
      file("boats.png", png(320, 240)),
      file("pier.png", png(240, 320, { color: [20, 90, 200] })),
      // Said to be a picture, and a page: what a file is, its bytes say.
      file("note.png", Buffer.from("<!doctype html><p>Not a picture</p>")),
      // The first accepted image leaves no room for a video in this part.
      file("clip.png", mp4(320, 240)),
    ],
  );

  // On to the screen, with the files on the device and nothing saved.
  await expect(screen).toHaveURL(/\/share\?text=From\+the\+gallery&files=/);
  await expect(shared(screen)).toHaveText("From the gallery");
  await expect(pictures(screen)).toHaveCount(2);
  await expect(
    screen.getByText(
      "note.png is not a JPEG, PNG, WebP or GIF image, or an MP4 or QuickTime video.",
    ),
  ).toBeVisible();
  await expect(screen.getByText("clip.png was not added")).toBeVisible();
  expect(await waitingShares(screen)).toBe(1);

  await save(screen).click();

  // A draft with the text and the two images, which are uploaded as the
  // editor uploads them, and the files of the share are gone from where
  // they waited.
  await expect(editor(screen)).toHaveValue("From the gallery");
  await uploadedImages(screen, 2);
  expect(await waitingShares(screen)).toBe(0);
  await expectSync(screen, "Synced");
  await screen.close();
});

test("a video share waits for a decision offline and uploads after saving and reconnecting", async ({
  ownPage: page,
  context,
  otherDevice,
}) => {
  test.slow();
  await serviceWorkerAnswersFor(page);
  const uploads: string[] = [];
  await context.route("**/api/workspaces/*/media/**", async (route) => {
    uploads.push(route.request().method());
    await route.continue();
  });
  await context.setOffline(true);
  const screen = await postShare(
    context,
    new URL(page.url()).origin,
    { text: "The sea" },
    [
      file("waves.mp4", mp4(640, 360, { seconds: 2 }), "video/mp4"),
      file("pier.png", png(64, 64)),
    ],
  );
  const details = screen.getByRole("group", { name: "Video that was shared" });
  await expect(details).toContainText("waves.mp4");
  await expect(details).toContainText("MP4 · 0:02 · 640 × 360");
  await expect(screen.getByText("pier.png was not added")).toBeVisible();
  await expect(pictures(screen)).toHaveCount(0);
  await expect(draftRows(page)).toHaveCount(0);
  expect(uploads).toEqual([]);

  await save(screen).click();
  await expect(editor(screen)).toHaveValue("The sea");
  const video = screen.getByRole("list", { name: "Video of the post" });
  await expect(video).toContainText("0:02");
  expect(await waitingShares(screen)).toBe(0);
  await screen.reload();
  await expect(video).toContainText("0:02");
  await context.setOffline(false);
  await expect(video.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  expect(uploads).toContain("PUT");
  const other = await otherDevice();
  await expect(draftRows(other)).toContainText("The sea");
  await screen.close();
});

test("an offline share survives a failed workspace write after the video was stored", async ({
  ownPage: page,
  context,
}) => {
  test.slow();
  await serviceWorkerAnswersFor(page);
  await context.setOffline(true);
  const screen = await postShare(
    context,
    new URL(page.url()).origin,
    { text: "Across the sound" },
    [file("waves.mp4", mp4(640, 360, { seconds: 2 }), "video/mp4")],
  );
  const video = screen.getByRole("group", { name: "Video that was shared" });
  await expect(video).toContainText("waves.mp4");
  // The files store and the share still work. Only the workspace cannot
  // commit the draft and its attachments, even on an automatic retry.
  await screen.evaluate(() => {
    const { transaction } = IDBDatabase.prototype;
    IDBDatabase.prototype.transaction = function (names, mode, options) {
      if (mode === "readwrite" && this.objectStoreNames.contains("outbox"))
        throw new DOMException("No room left", "QuotaExceededError");
      return transaction.call(this, names, mode, options);
    };
  });
  await save(screen).click();
  await expectSync(screen, /Not saved/);
  await expect(screen.getByRole("alert")).toContainText(
    "try again automatically",
  );
  expect(await waitingShares(screen)).toBe(1);
  await expect(save(screen)).toBeDisabled();
  // Reload without giving the in-memory draft a chance to retry.
  await screen.reload();
  await expect(video).toContainText("waves.mp4");
  await save(screen).click();
  await expect(editor(screen)).toHaveValue("Across the sound");
  expect(await waitingShares(screen)).toBe(0);
  await context.setOffline(false);
  await expectSync(screen, "Synced");
  await expect(draftRows(page)).toHaveCount(1);
  await expect(
    screen.getByRole("list", { name: "Video of the post" }),
  ).toContainText("0:02");
  await screen.close();
});

test("switching workspaces as the upload files commit leaves only the original share", async ({
  ownPage: page,
  context,
}) => {
  test.slow();
  await serviceWorkerAnswersFor(page);
  const screen = await postShare(
    context,
    new URL(page.url()).origin,
    { text: "Another workspace" },
    [file("pier.png", png(64, 64))],
  );
  await expect(pictures(screen)).toHaveCount(1);
  // Complete the actual transaction first. It is now too late to abort
  // it, but the share screen has not heard that it can create a draft.
  await screen.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "files") {
        const tx = this.transaction;
        const complete = tx.oncomplete;
        tx.oncomplete = (event) => {
          document.body.dataset.committed = tx.db.name;
          window.addEventListener(
            "finish-transfer",
            () => complete?.call(tx, event),
            { once: true },
          );
        };
      }
      return put.call(this, value, key);
    };
  });
  await save(screen).click();
  const body = screen.locator("body");
  await expect(body).toHaveAttribute("data-committed", /\/files$/);
  await switchTo(screen, "Live");
  await expect(pictures(screen)).toHaveCount(1);
  await screen.evaluate(() =>
    window.dispatchEvent(new Event("finish-transfer")),
  );
  const pending = () =>
    screen.evaluate(
      () =>
        new Promise<number>((resolve, reject) => {
          const open = indexedDB.open(document.body.dataset.committed ?? "");
          open.onsuccess = () => {
            const db = open.result;
            const count = db.transaction("files").objectStore("files").count();
            count.onsuccess = () => resolve(count.result);
            count.onerror = () => reject(count.error);
            db.close();
          };
          open.onerror = () => reject(open.error);
        }),
    );
  await expect.poll(pending).toBe(0);
  expect(await waitingShares(screen)).toBe(1);
  await expect(draftRows(page)).toHaveCount(0);
  await expect(pictures(screen)).toHaveCount(1);
  await screen.close();
});

test("a failed transfer to upload storage leaves an offline share available after reload", async ({
  ownPage: page,
  context,
}) => {
  test.slow();
  await serviceWorkerAnswersFor(page);
  await context.setOffline(true);
  const screen = await postShare(
    context,
    new URL(page.url()).origin,
    { text: "Try the crossing again" },
    [file("waves.mp4", mp4(640, 360, { seconds: 2 }), "video/mp4")],
  );
  // A put can succeed even when IndexedDB then aborts the transaction.
  // Fail just the handoff, leaving the share and workspace stores intact.
  await screen.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      if (this.name === "files") {
        request.addEventListener("success", () => this.transaction.abort());
      }
      return request;
    };
  });
  await save(screen).click();
  await expect(screen.getByRole("alert")).toContainText(
    "Free up space on this device",
  );
  expect(await waitingShares(screen)).toBe(1);
  await expect(draftRows(page)).toHaveCount(0);

  await screen.reload();
  await expect(
    screen.getByRole("group", { name: "Video that was shared" }),
  ).toContainText("waves.mp4");
  await save(screen).click();
  await expect(editor(screen)).toHaveValue("Try the crossing again");
  expect(await waitingShares(screen)).toBe(0);
  await context.setOffline(false);
  const video = screen.getByRole("list", { name: "Video of the post" });
  await expect(video).toContainText("0:02");
  await expect(video.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  await expectSync(screen, "Synced");
  await expect(draftRows(page)).toHaveCount(1);
  await screen.close();
});

test("a video above the share limit leaves the text available on its own", async ({
  ownPage: page,
  context,
}) => {
  test.slow();
  await serviceWorkerAnswersFor(page);
  const screen = await postShare(
    context,
    new URL(page.url()).origin,
    { text: "Keep these words" },
    [file("large.mp4", Buffer.alloc(21 * 1024 * 1024), "video/mp4")],
  );
  await expect(
    screen.getByText(/20 MiB per file.*Add images or a video/),
  ).toBeVisible();
  await save(screen).click();
  await expect(editor(screen)).toHaveValue("Keep these words");
  await expect(
    screen.getByRole("list", { name: "Video of the post" }),
  ).toHaveCount(0);
  await screen.close();
});

test("the share screen that a share is sent on to has the policy of the app, with where a browser reports what it refuses", async ({
  ownPage: page,
  context,
  request,
}) => {
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;
  const screenAnswer = context.waitForEvent(
    "response",
    (response) =>
      new URL(response.url()).pathname === "/share" &&
      response.request().method() === "GET",
  );

  const screen = await postShare(context, origin, { text: "Policed" }, [
    file("boats.png", png(320, 240)),
  ]);
  await expect(pictures(screen)).toHaveCount(1);

  // The service worker took the form in and sent the browser on, and it
  // answered the screen from the device, with the headers that the app
  // shell came with: the policy of `_headers`, which ends with where a
  // browser reports a refusal, as security-headers.spec.ts has it, and the
  // endpoint that `report-to` names.
  const answer = await screenAnswer;
  expect(answer.fromServiceWorker()).toBe(true);
  const shell = (await request.get("/queue")).headers();
  expect(shell["content-security-policy"]).toBeTruthy();
  expect(answer.headers()["content-security-policy"]).toBe(
    shell["content-security-policy"],
  );
  expect(answer.headers()["reporting-endpoints"]).toBe(
    'csp="/api/policy-reports"',
  );
  // The pictures of the files are addresses of the page, `blob:`, which
  // the policy lets through: the `test` of fixtures.ts fails a test whose
  // page did what it refuses.
  await expect(pictures(screen).first()).toHaveAttribute("src", /^blob:/);
  await screen.getByRole("button", { name: "Discard" }).click();
  await expect.poll(() => waitingShares(screen)).toBe(0);
  await screen.close();
});

test("two forms posted together leave only one share in IndexedDB", async ({
  ownPage: page,
  context,
}) => {
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;
  const screens = await Promise.all(
    ["first.png", "second.png"].map((name) =>
      postShare(context, origin, {}, [file(name, png(36, 24))]),
    ),
  );
  for (const screen of screens)
    await expect(screen).toHaveURL(/\/share\?files=/);
  // Both redirects came after the service worker finished storing the
  // files. Which form arrived last is up to the browser.
  expect(await waitingShares(page)).toBe(1);
  await expect(draftRows(page)).toHaveCount(0);
  for (const screen of screens) await screen.close();
});

test("a share cannot be saved while its files are being checked and can still be discarded", async ({
  ownPage: page,
  context,
}) => {
  await serviceWorkerAnswersFor(page);
  // Hold the first read until after Discard. An early Enter must not
  // queue a save that outlives the share screen.
  await context.addInitScript(() => {
    const stream = File.prototype.stream;
    File.prototype.stream = function () {
      if (this.name !== "held.png") return stream.call(this);
      return new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          window.addEventListener("finish-file", () => controller.close(), {
            once: true,
          });
        },
      });
    };
  });
  const screen = await postShare(context, new URL(page.url()).origin, {}, [
    file("held.png", png(20, 20)),
  ]);
  await expect(screen.getByText("Reading the files…")).toBeVisible();
  await expect(save(screen)).toBeDisabled();
  await screen.keyboard.press("Enter");
  await screen.getByRole("button", { name: "Discard" }).click();
  await expect(screen).toHaveURL(/\/$/);
  await screen.evaluate(() => window.dispatchEvent(new Event("finish-file")));
  await expect.poll(() => waitingShares(screen)).toBe(0);
  await expectSync(screen, "Synced");
  await expect(draftRows(screen)).toHaveCount(0);
  await expect(editor(screen)).toHaveCount(0);
  await screen.close();
});

test("a form that a site posts to the share address saves nothing and uploads nothing, and its files go when the person discards them", async ({
  ownPage: page,
  context,
  otherDevice,
}) => {
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;
  const uploads: string[] = [];
  await context.route("**/api/workspaces/*/media/**", async (route) => {
    uploads.push(route.request().url());
    await route.continue();
  });

  // As a site of somebody else's could post it, to a browser that is
  // signed in to pigy.
  const screen = await postShare(context, origin, {}, [
    file("planted.png", png(64, 64)),
  ]);
  await expect(pictures(screen)).toHaveCount(1);
  // Nothing has a text: the share is the image alone.
  await expect(shared(screen)).toHaveCount(0);
  await expectSync(screen, "Synced");
  const other = await otherDevice();
  await expectSync(other, "Synced");
  await expect(draftRows(other)).toHaveCount(0);

  await screen.getByRole("button", { name: "Discard" }).click();
  await expect(screen.getByRole("heading", { level: 1 })).toHaveText("Drafts");
  await expect(draftRows(screen)).toHaveCount(0);
  expect(uploads).toEqual([]);
  await expect.poll(() => waitingShares(screen)).toBe(0);
  await screen.close();
});

test("images that are shared to somebody who is signed out wait on the device while they sign in", async ({
  page,
  context,
  ownEmail,
}) => {
  // The service worker is there once the app has been opened: here, on
  // the sign-in page.
  await page.goto("/");
  await page.waitForURL(({ pathname }) => pathname === "/sign-in");
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;

  const screen = await postShare(context, origin, { title: "A view" }, [
    file("view.png", png(200, 120)),
  ]);
  await screen.waitForURL(({ pathname }) => pathname === "/sign-in");
  await signIn(screen, ownEmail);

  await expect(shared(screen)).toHaveText("A view");
  await expect(pictures(screen)).toHaveCount(1);
  await save(screen).click();
  await expect(editor(screen)).toHaveValue("A view");
  await uploadedImages(screen, 1);
  await screen.close();
});

test("images that were shared to one person are not shown to whoever signs in next on the device, through the address in the history", async ({
  ownPage: page,
  context,
  otherEmail,
  baseURL,
}) => {
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;
  const screen = await postShare(context, origin, {}, [
    file("mine.png", png(64, 64)),
  ]);
  // The share screen has shown the image to the person, who closes the
  // tab without deciding: the files wait for their hour.
  await expect(pictures(screen)).toHaveCount(1);
  const address = screen.url();
  await screen.close();
  expect(await waitingShares(page)).toBe(1);

  // The session ends without the app having a say, as one that runs out
  // does, and the window is closed before the app hears of it.
  const signOut = await page.request.post("/api/auth/sign-out", {
    headers: { Origin: new URL(baseURL ?? "").origin },
  });
  expect(signOut.status()).toBe(204);
  await page.close();

  // Somebody else signs in on the device, and opens the address of the
  // share from the history of the browser.
  const theirs = await context.newPage();
  await signIn(theirs, otherEmail);
  await expect(theirs.getByRole("heading", { level: 1 })).toHaveText("Drafts");
  await expect.poll(() => waitingShares(theirs)).toBe(0);
  await theirs.goto(address);
  await expect(
    theirs.getByText(
      "The files of this share are no longer on this device. Share them again.",
    ),
  ).toBeVisible();
  await expect(pictures(theirs)).toHaveCount(0);
  await expect(save(theirs)).toBeDisabled();
});

test("signing out deletes the images that were shared and not saved", async ({
  ownPage: page,
  context,
}) => {
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;
  const screen = await postShare(context, origin, {}, [
    file("mine.png", png(64, 64)),
  ]);
  await expect(pictures(screen)).toHaveCount(1);
  await screen.close();
  expect(await waitingShares(page)).toBe(1);

  await page
    .getByRole("button", { name: "Account" })
    .filter({ visible: true })
    .click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL(({ pathname }) => pathname === "/sign-in");
  expect(await waitingShares(page)).toBe(0);
});

test("a share of images that are all too large says so, and saves nothing", async ({
  ownPage: page,
  context,
}) => {
  await serviceWorkerAnswersFor(page);
  const origin = new URL(page.url()).origin;
  // Larger than an image may be: what it holds is not looked at.
  const screen = await postShare(context, origin, {}, [
    file("large.png", Buffer.alloc(21 * 1024 * 1024)),
  ]);
  // The screen, and not the drafts without a word.
  await expect(screen.getByText("1 file was too large.")).toBeVisible();
  await expect(save(screen)).toBeDisabled();
  await screen.close();
});
