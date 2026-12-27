import {
  backToList,
  channelChoice,
  connectSimulated,
  connectSimulatedBluesky,
  connectSimulatedLinkedIn,
  connectSimulatedThreads,
  deliveryTo,
  editor,
  feedOf,
  grace,
  graceOnBluesky,
  graceOnLinkedIn,
  graceOnThreads,
  openScreen,
  overflowOf,
  publishPanel,
  sentPost,
  switchTo,
} from "../app.ts";
import { expect, type Locator, type Page, test } from "../fixtures.ts";
import { file, png } from "../images.ts";
import { mp4 } from "../videos.ts";

// Videos in the editor of a draft, with the built Worker behind the page:
// attaching one to a part of its own, describing it, what an account
// would refuse, and publishing to each of the four networks. Each test is somebody of their
// own, in their own sandbox: `ownPage`. The Worker tests cover what the
// server makes of a file.
//
// What these cannot show: a video that plays. The files are made here,
// byte by byte, and their frames hold no picture, so Chromium has nothing
// to draw. What a page does with a video, that it loads it from the API in
// ranges under the policy of the app, they show.

/** The video of the one part of the open draft. */
const videoOf = (page: Page, of = "the post"): Locator =>
  page.getByRole("list", { name: `Video of ${of}` });

/** Chooses `files` with the picker of the part, as a person does. */
async function choose(
  page: Page,
  files: ReturnType<typeof file>[],
  of = "the post",
) {
  await page.getByLabel(`Image or video files for ${of}`).setInputFiles(files);
}

/** A video file of two seconds, as a person chooses it. */
const pier = () => file("pier.mp4", mp4(640, 360, { seconds: 2 }), "video/mp4");

/**
 * Has `video` load what it shows of itself, as a player does before it
 * plays, and returns the status of every answer of the server to it.
 */
async function loaded(page: Page, video: Locator): Promise<number[]> {
  const src = (await video.getAttribute("src")) ?? "";
  const statuses: number[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === src) {
      statuses.push(response.status());
    }
  });
  // Nothing of a video is fetched before somebody plays it. What the
  // browser makes of the bytes does not matter here: they hold no
  // picture, and the player may give up on them.
  await video.evaluate((element) => {
    const player = element as HTMLVideoElement;
    player.preload = "metadata";
    player.load();
  });
  await expect.poll(() => statuses.length).toBeGreaterThan(0);
  return statuses;
}

test("a video goes into a part of its own, is described, and goes out to a simulated Mastodon and Bluesky account, which the Sent screen and the feeds play from the server", async ({
  ownPage: page,
}) => {
  // Both consent flows and the upload come before the two networks
  // process the video. The default 30 seconds can end during that wait.
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulated(page, grace);
  await connectSimulatedBluesky(page, graceOnBluesky);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  const text = "The pier, in motion";
  await editor(page).fill(text);
  await choose(page, [pier()]);

  const tile = videoOf(page).getByRole("listitem");
  // How long it plays, read on the device before anything was sent.
  await expect(tile).toContainText("0:02");
  // The server reads the video again, which takes its time on a machine
  // that runs other tests.
  await expect(tile.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  await expect(
    page.getByText("A video must be the only attachment."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Add more" })).toBeDisabled();
  await expect(page.getByText("The video has no description.")).toBeVisible();
  await tile
    .getByRole("textbox", { name: "Description of video of the post" })
    .fill("Waves at dawn");
  await expect(page.getByText("The video has no description.")).toHaveCount(0);

  await channelChoice(page, grace).click();
  await channelChoice(page, graceOnBluesky).click();
  const publish = publishPanel(page).getByRole("button", {
    name: "Publish now",
  });
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(editor(page)).toHaveCount(0);

  await openScreen(page, "Sent");
  const post = sentPost(page, text);
  // Each delivery waits, by the clock of the server, for its network to
  // work on the video: Mastodon for its processing, Bluesky for the job of
  // its video service. The post says "Sent" only once both are.
  for (const handle of [grace, graceOnBluesky]) {
    await expect(deliveryTo(post, handle)).toContainText("Sent", {
      timeout: 90_000,
    });
  }
  // A <video> has no role of its own: it is found by its name.
  const player = post.locator('video[aria-label="Video: Waves at dawn"]');
  await expect(player).toHaveAttribute("preload", "none");
  await expect(player).toHaveAttribute(
    "src",
    /^\/api\/workspaces\/[^/]+\/media\/[^/]+\/original$/,
  );
  // Asked for in a range, as a player asks, with the cookie of the
  // session, and allowed by the policy of the app: a refusal fails the
  // test by itself.
  expect(await loaded(page, player)).toContain(206);

  await openScreen(page, "Simulator");
  for (const handle of [grace, graceOnBluesky]) {
    const published = feedOf(page, handle)
      .getByRole("article")
      .filter({ hasText: text });
    const video = published.locator('video[aria-label="Video: Waves at dawn"]');
    await expect(video).toHaveAttribute("src", /^\/api\/sandbox\/videos\//);
    await expect(published).toContainText("0:02");
    expect(await loaded(page, video)).toContain(206);
    // A feed entry can outlive the file. Point this player to a missing
    // file so that the browser gets the same 404 as after eviction.
    const missing = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/sandbox/videos/blob999999",
    );
    await video.evaluate((element) => {
      const player = element as HTMLVideoElement;
      player.src = "/api/sandbox/videos/blob999999";
      player.load();
    });
    expect((await missing).status()).toBe(404);
    await expect(published).toContainText(
      "The sandbox keeps only recent files.",
    );
    await expect(published).toContainText("Waves at dawn");
  }
  expect(await overflowOf(page)).toBe(0);
});

test("LinkedIn and Threads publish a video with the descriptions each supports, and Sent and the feeds play it in ranges", async ({
  ownPage: page,
}) => {
  test.setTimeout(90_000);
  await openScreen(page, "Channels");
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await connectSimulatedThreads(page, graceOnThreads);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  const text = "The morning tide";
  await editor(page).fill(text);
  await choose(page, [
    file(
      "tide.mp4",
      mp4(640, 360, { seconds: 3, frameBytes: 1024 }),
      "video/mp4",
    ),
  ]);
  const tile = videoOf(page).getByRole("listitem");
  await expect(tile).toContainText("0:03");
  await expect(tile.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  await tile
    .getByRole("textbox", { name: "Description of video of the post" })
    .fill("Rising water");
  await channelChoice(page, graceOnLinkedIn).click();
  await channelChoice(page, graceOnThreads).click();
  await expect(
    page.getByText(/LinkedIn does not receive the video description/),
  ).toBeVisible();
  await publishPanel(page).getByRole("button", { name: "Publish now" }).click();
  await expect(editor(page)).toHaveCount(0);
  await openScreen(page, "Sent");
  const post = sentPost(page, text);
  for (const handle of [graceOnLinkedIn, graceOnThreads]) {
    await expect(deliveryTo(post, handle)).toContainText("Sent", {
      timeout: 60_000,
    });
  }
  expect(
    await loaded(page, post.locator('video[aria-label="Video: Rising water"]')),
  ).toContain(206);
  await openScreen(page, "Simulator");
  for (const [handle, label] of [
    [graceOnLinkedIn, "Video"],
    [graceOnThreads, "Video: Rising water"],
  ] as const) {
    const published = feedOf(page, handle)
      .getByRole("article")
      .filter({ hasText: text });
    const video = published.locator(`video[aria-label="${label}"]`);
    await expect(video).toHaveAttribute("src", /^\/api\/sandbox\/videos\//);
    await expect(published).toContainText("0:03");
    expect(await loaded(page, video)).toContain(206);
  }
  expect(await overflowOf(page)).toBe(0);
});

test("a video whose sound is switched off is attached, and the person is told that the sound goes along", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  const muted = mp4(640, 360, { mutedSound: true });
  await choose(page, [file("muted.mp4", muted, "video/mp4")]);
  await expect(
    page.getByRole("listitem").filter({
      hasText:
        "The sound of muted.mp4 is switched off but still in the file. A network may play it. To post it silent, export it without sound.",
    }),
  ).toBeVisible();
  await expect(videoOf(page).getByRole("listitem")).toHaveCount(1);
  expect(await overflowOf(page)).toBe(0);
});

test("the notice about the sound of a video is not shown in the workspace that the person went to meanwhile", async ({
  ownPage: page,
  isMobile,
}) => {
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  // A device that takes its time to read the file, until the test says.
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    const held = new Promise<void>((release) => {
      Object.assign(window, { release });
    });
    Blob.prototype.arrayBuffer = async function () {
      await held;
      return read.call(this);
    };
  });
  const muted = mp4(640, 360, { mutedSound: true });
  await choose(page, [file("muted.mp4", muted, "video/mp4")]);
  // On a phone the open draft covers the switch.
  await backToList(page, isMobile);
  await switchTo(page, "Live");
  // The upload begins after the notice would have come.
  const upload = page.waitForRequest(
    (request) =>
      request.method() !== "GET" && request.url().includes("/media/"),
  );
  await page.evaluate(() =>
    (window as unknown as { release(): void }).release(),
  );
  await upload;
  await expect(page.getByText("The sound of muted.mp4")).toHaveCount(0);
});

test("a part takes a video or images, never both, and LinkedIn refuses a short clip", async ({
  ownPage: page,
}) => {
  await openScreen(page, "Channels");
  await connectSimulatedLinkedIn(page, graceOnLinkedIn);
  await openScreen(page, "Drafts");
  await page.getByRole("button", { name: "New draft" }).click();
  await editor(page).fill("One or the other");
  // Chosen first: the notices of the refusals below lie over the panel on
  // a phone for as long as they are on screen.
  await channelChoice(page, graceOnLinkedIn).click();
  await choose(page, [pier()]);
  await expect(videoOf(page).getByRole("listitem")).toHaveCount(1);

  // Both the duration and the byte count are too small for LinkedIn.
  await expect(publishPanel(page)).toContainText(
    "LinkedIn takes 75,000 bytes at least",
  );
  await expect(
    publishPanel(page).getByRole("button", { name: "Publish now" }),
  ).toBeDisabled();

  // An image after the video is not taken, and neither is a second video.
  await choose(page, [file("boats.png", png(64, 48)), pier()]);
  await expect(
    page.getByRole("listitem").filter({
      hasText: "boats.png was not added. This part already has a video.",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("listitem").filter({
      hasText: "pier.mp4 was not added. This part already has a video.",
    }),
  ).toBeVisible();
  await expect(videoOf(page).getByRole("listitem")).toHaveCount(1);
  await expect(
    page.getByRole("list", { name: "Images of the post" }),
  ).toHaveCount(0);

  // Removed, the video makes room for images.
  await videoOf(page)
    .getByRole("button", { name: "Remove video of the post" })
    .click();
  await expect(videoOf(page)).toHaveCount(0);
  await choose(page, [file("boats.png", png(64, 48))]);
  await expect(
    page
      .getByRole("list", { name: "Images of the post" })
      .getByRole("listitem"),
  ).toHaveCount(1);
  expect(await overflowOf(page)).toBe(0);
});
