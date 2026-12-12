import { memoryBytes, scanVideo } from "@pigy/core";
import { videoFile } from "@pigy/core/test-images";
import { createLinkedInSimulator } from "@pigy/simulators/linkedin";
import { answerConsent, createWorld, feed } from "@pigy/simulators/world";
import { expect, it } from "vitest";
import { memoryMedia } from "../../test/media.ts";
import { ProviderError } from "../errors.ts";
import type { PublishProgress } from "../provider.ts";
import { createLinkedInProvider } from "./index.ts";

/** Interrupt only the first upload, after LinkedIn has accepted part one. */
async function movie(refuseSecondPut?: (request: Request) => Response) {
  const world = createWorld({ now: () => new Date("2026-11-15T10:00:00Z") });
  const simulator = createLinkedInSimulator(world);
  const redirectUri = "https://pigy.example/connect/linkedin/callback";
  const client = simulator.addClient({
    name: "pigy",
    redirectUris: [redirectUri],
  });
  const member = simulator.addMember("Ada Lovelace");
  const puts: string[] = [];
  let starts = 0;
  let finishes = 0;
  let posts = 0;
  const provider = createLinkedInProvider({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    now: world.now,
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.method === "PUT") {
        expect(request.headers.has("Authorization")).toBe(false);
        puts.push(request.url);
        if (puts.length === 2 && refuseSecondPut)
          return refuseSecondPut(request);
      }
      if (request.url.endsWith("action=initializeUpload")) starts++;
      if (request.url.endsWith("action=finalizeUpload")) finishes++;
      if (request.method === "POST" && request.url.endsWith("/rest/posts"))
        posts++;
      return simulator.fetch(request);
    },
  });
  const { url, pending } = await provider.beginConnect({ redirectUri });
  const callback = await answerConsent(simulator.fetch, url, {
    account: member.id,
  });
  const { access } = await provider.completeConnect({
    pending,
    params: callback.searchParams,
  });
  const bytes = videoFile({ frames: 90, frameBytes: 50_000 });
  const { facts } = await scanVideo(memoryBytes(bytes));
  const video = { ...facts, id: "clip", alt: "Waves" };
  const media = memoryMedia(new Map([[video.id, bytes]]));
  const step = (progress: PublishProgress | null = null) =>
    provider.publishStep({
      credentials: access.credentials,
      content: { parts: [{ text: "A pier", video }] },
      media,
      progress,
      key: "a-pier",
    });

  async function retry() {
    expect(starts).toBe(1);
    expect(finishes).toBe(0);
    // A repeat needs a new set of signed addresses and both parts.
    const before = puts.length;
    const uploaded = await step();
    expect(starts).toBe(2);
    expect(puts).toHaveLength(before + 2);
    expect(puts[before]).not.toBe(puts[0]);
    expect(finishes).toBe(1);
    const ready = await step(uploaded);
    expect(posts).toBe(0);
    expect((await step(ready)).done).toBe(true);
    expect(posts).toBe(1);
    expect(feed(world)).toHaveLength(1);
  }
  return { world, media, puts, step, retry };
}

it.each([
  [429, "90", "2026-11-15T10:01:30Z"],
  [429, "7200", "2026-11-15T12:00:00Z"],
  [429, undefined, "2026-11-16T00:00:00Z"],
  [503, "90", "2026-11-15T10:01:30Z"],
  [503, "7200", "2026-11-15T12:00:00Z"],
] as const)(
  "keeps the retry time after HTTP %i with Retry-After %s on part two",
  async (status, delay, at) => {
    const test = await movie((request) =>
      // An upload host can echo the entire signed address.
      Response.json(
        { message: request.url },
        {
          status,
          headers: delay ? { "Retry-After": delay } : {},
        },
      ),
    );
    const retryAt = new Date(at);
    await expect(test.step()).rejects.toMatchObject({
      kind: "retry",
      status,
      retryAt,
      message:
        status === 429
          ? "LinkedIn is limiting how often pigy may ask today."
          : "LinkedIn is having trouble (HTTP 503).",
      cause: undefined,
    });
    expect(test.puts).toHaveLength(2);
    test.world.advance(retryAt.getTime() - test.world.now().getTime());
    await test.retry();
  },
);

it("replaces a rejected signed address without asking the member to reconnect", async () => {
  const test = await movie(
    (request) => new Response(request.url, { status: 401 }),
  );
  await expect(test.step()).rejects.toMatchObject({
    kind: "retry",
    status: 401,
    message: "LinkedIn refused part of the video (HTTP 401).",
    cause: undefined,
  });
  await test.retry();
});

it("starts over after the bucket fails to open part two, without keeping the storage error", async () => {
  const test = await movie();
  const stream = test.media.stream;
  test.media.stream = async (id, range) => {
    if (range && "offset" in range && range.offset > 0) {
      test.media.stream = stream;
      throw new Error("Cannot read private storage key");
    }
    return stream(id, range);
  };
  await expect(test.step()).rejects.toMatchObject({
    kind: "retry",
    message: "pigy could not read the video for LinkedIn.",
    cause: undefined,
  });
  expect(test.puts).toHaveLength(1);
  await test.retry();
});

it("keeps a definite failure when the bucket says the video is gone", async () => {
  const test = await movie();
  const gone = new ProviderError("fail", "The video is gone.");
  test.media.stream = async () => {
    throw gone;
  };
  await expect(test.step()).rejects.toBe(gone);
  expect(test.puts).toHaveLength(0);
});
