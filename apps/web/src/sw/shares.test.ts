import { maxImageBytes, maxImagesPerPart, maxPartTextLength } from "@pigy/core";
import { describe, expect, it } from "vitest";
import {
  maxShareBody,
  maxSharedFileBytes,
  maxSharedFiles,
  maxSharedText,
  memoryShares,
  receiveShare,
  type ShareTools,
  sharedFilesField,
  sharedFilesParameter,
} from "./shares.ts";

const origin = "https://pigy.example";

/** A share as the share target of the manifest posts it. */
function share(fields: Record<string, string | File | File[]>): Request {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const one of Array.isArray(value) ? value : [value]) {
      form.append(name, one);
    }
  }
  return new Request(`${origin}/share`, { method: "POST", body: form });
}

const image = (name: string, bytes = 3) =>
  new File([new Uint8Array(bytes)], name, { type: "image/jpeg" });

function tools(now = 10_000) {
  const store = memoryShares();
  let next = 0;
  const shareTools: ShareTools = {
    store,
    now: () => now,
    newId: () => `share-${++next}`,
  };
  return { store, shareTools };
}

/** Where the answer sends the browser, as a path with its query. */
async function whereTo(answer: Response): Promise<string> {
  expect(answer.status).toBe(303);
  const location = new URL(answer.headers.get("Location") ?? "");
  expect(location.origin).toBe(origin);
  return location.pathname + location.search;
}

describe("receiveShare", () => {
  it("sends a share of a text on to the share screen with the text in the address, and keeps nothing", async () => {
    const { store, shareTools } = tools();
    const answer = await receiveShare(
      share({ title: "A page", text: "", url: "https://example.com/a" }),
      origin,
      shareTools,
    );
    // As the share target of a GET sent it, which the screen reads.
    expect(await whereTo(answer)).toBe(
      "/share?title=A+page&url=https%3A%2F%2Fexample.com%2Fa",
    );
    expect(store.all()).toEqual([]);
  });

  it("keeps the redirect from cutting a shared emoji in half", async () => {
    const { shareTools } = tools();
    const prefix = "x".repeat(maxSharedText - 1);
    const response = await receiveShare(
      share({ text: `${prefix}🌊` }),
      origin,
      shareTools,
    );
    const query = new URL(await whereTo(response), origin).searchParams;
    expect(query.get("text")?.slice(-2)).toBe("xx");
    expect(query.get("text")).toHaveLength(prefix.length);
  });

  it("keeps a bounded text fallback when the shared video exceeds the file limit", async () => {
    const { store, shareTools } = tools();
    const text = "t".repeat(maxSharedText + 1);
    const video = new File(
      [new Uint8Array(maxSharedFileBytes + 1)],
      "clip.mp4",
      { type: "video/mp4" },
    );
    const response = await receiveShare(
      share({ text, [sharedFilesField]: video }),
      origin,
      shareTools,
    );
    // Enough for the screen to see that a draft does not hold all of it.
    expect(maxSharedText).toBeGreaterThan(maxPartTextLength);
    expect(await whereTo(response)).toBe(
      `/share?text=${text.slice(0, maxSharedText)}&files=share-1`,
    );
    expect(store.all()).toMatchObject([{ files: [], left: 1 }]);
  });

  it("keeps the files of a share for the screen, and names them in the address", async () => {
    const { store, shareTools } = tools();
    const files = [image("one.jpg"), image("two.jpg")];
    const answer = await receiveShare(
      share({ text: "Two photos", [sharedFilesField]: files }),
      origin,
      shareTools,
    );
    expect(await whereTo(answer)).toBe(
      `/share?text=Two+photos&${sharedFilesParameter}=share-1`,
    );
    const [kept] = store.all();
    expect(kept).toMatchObject({
      id: "share-1",
      at: 10_000,
      left: 0,
      files: [
        { name: "one.jpg", type: "image/jpeg" },
        { name: "two.jpg", type: "image/jpeg" },
      ],
    });
    // As they came: what they are is read on the screen.
    expect(await kept?.files[0]?.file.arrayBuffer()).toEqual(
      await files[0]?.arrayBuffer(),
    );
  });

  it("keeps as many files as a part takes, none larger than an image may be, and counts the others", async () => {
    const { store, shareTools } = tools();
    await receiveShare(
      share({
        [sharedFilesField]: [
          image("large.jpg", maxSharedFileBytes + 1),
          ...Array.from({ length: 5 }, (_, index) => image(`${index}.jpg`)),
          // An empty file is no file.
          image("empty.jpg", 0),
        ],
      }),
      origin,
      shareTools,
    );
    const [kept] = store.all();
    expect(kept?.files.map(({ name }) => name)).toEqual([
      "0.jpg",
      "1.jpg",
      "2.jpg",
      "3.jpg",
    ]);
    expect(kept?.left).toBe(2);
  });

  it("goes by what a part of a post takes, which the service worker cannot load", () => {
    expect(maxSharedFiles).toBe(maxImagesPerPart);
    expect(maxSharedFileBytes).toBe(maxImageBytes);
  });

  it("keeps one share at a time: the one that comes deletes those before it, also those of a moment ago", async () => {
    const { store, shareTools } = tools();
    await store.put({ id: "old", at: 4000, files: [], left: 0 });
    await store.put({ id: "recent", at: 9000, files: [], left: 0 });
    // A page that posts the form again and again fills the device with
    // one share.
    for (let time = 0; time < 3; time++) {
      await receiveShare(
        share({ [sharedFilesField]: image("new.jpg") }),
        origin,
        shareTools,
      );
    }
    expect(store.all().map(({ id }) => id)).toEqual(["share-3"]);
  });

  it("keeps only one share when two arrive together", async () => {
    const { store, shareTools } = tools();
    // Two navigations can reach the same service worker before either
    // has finished storing its files.
    await Promise.all(
      ["one.jpg", "two.jpg"].map((name) =>
        receiveShare(
          share({ [sharedFilesField]: image(name) }),
          origin,
          shareTools,
        ),
      ),
    );
    expect(store.all()).toHaveLength(1);
  });

  it("keeps a share of files that are all too large, with their count, for the screen to say so", async () => {
    const { store, shareTools } = tools();
    const answer = await receiveShare(
      share({
        [sharedFilesField]: [
          image("large.jpg", maxSharedFileBytes + 1),
          image("larger.jpg", maxSharedFileBytes + 2),
        ],
      }),
      origin,
      shareTools,
    );
    // Not a share of nothing, which the screen would leave for the drafts.
    expect(await whereTo(answer)).toBe(
      `/share?${sharedFilesParameter}=share-1`,
    );
    expect(store.all()).toMatchObject([{ id: "share-1", files: [], left: 2 }]);
  });

  it("keeps text at a declared 81 MiB and refuses the entire form one byte above", async () => {
    const { store, shareTools } = tools();
    // Exercise the length check without allocating the full body.
    const request = (length: number) => {
      const form = share({ text: "Crossing" });
      form.headers.set("Content-Length", String(length));
      return form;
    };
    const limit = 81 * 1024 * 1024;
    expect(
      await whereTo(await receiveShare(request(limit), origin, shareTools)),
    ).toBe("/share?text=Crossing");
    expect(
      await whereTo(await receiveShare(request(limit + 1), origin, shareTools)),
    ).toBe("/share?files=share-1");
    expect(store.all()).toMatchObject([{ files: [], tooLarge: true }]);
  });

  it("reads no body that is far larger than a share can be, and keeps a share that says so", async () => {
    const { store, shareTools } = tools();
    await store.put({ id: "before", at: 9000, files: [], left: 0 });
    let read = false;
    const request = new Request(`${origin}/share`, {
      method: "POST",
      headers: { "Content-Length": String(maxShareBody + 1) },
      body: new ReadableStream({
        pull() {
          read = true;
        },
      }),
      duplex: "half",
    } as RequestInit);
    const answer = await receiveShare(request, origin, shareTools);
    expect(await whereTo(answer)).toBe(
      `/share?${sharedFilesParameter}=share-1`,
    );
    expect(read).toBe(false);
    expect(store.all()).toEqual([
      { id: "share-1", at: 10_000, files: [], left: 0, tooLarge: true },
    ]);
  });

  it("stops a share over the limit even when its length is unknown", async () => {
    const { store, shareTools } = tools();
    // Reuse a chunk. Stop on our own if the reader takes too much.
    const piece = new Uint8Array(8 * 1024 * 1024);
    let sent = 0;
    let cancelled = false;
    const request = new Request(`${origin}/share`, {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=example" },
      body: new ReadableStream({
        pull(controller) {
          if (sent > maxShareBody + 3 * piece.length) {
            controller.error(new Error("The reader did not stop"));
            return;
          }
          sent += piece.length;
          controller.enqueue(piece);
        },
        cancel() {
          cancelled = true;
        },
      }),
      duplex: "half",
    } as RequestInit);
    await receiveShare(request, origin, shareTools);
    expect(cancelled).toBe(true);
    expect(store.all()).toMatchObject([{ files: [], tooLarge: true }]);
  });

  it("makes a share of nothing of a form that is none", async () => {
    const { store, shareTools } = tools();
    const answer = await receiveShare(
      new Request(`${origin}/share`, { method: "POST", body: "text=x" }),
      origin,
      shareTools,
    );
    expect(await whereTo(answer)).toBe("/share");
    expect(store.all()).toEqual([]);
  });

  it("sends the text on where the device has no room for the files", async () => {
    const { store, shareTools } = tools();
    store.put = async () => {
      throw new DOMException("No room", "QuotaExceededError");
    };
    const answer = await receiveShare(
      share({ text: "Hello", [sharedFilesField]: image("a.jpg") }),
      origin,
      shareTools,
    );
    expect(await whereTo(answer)).toBe("/share?text=Hello");
  });
});

describe("a kept share", () => {
  const kept = (id: string, at: number, owner?: string) => ({
    id,
    at,
    files: [],
    left: 0,
    ...(owner && { owner }),
  });

  it("is the person's whom it is first shown to, and nobody else's", async () => {
    const store = memoryShares();
    await store.put(kept("share", 5000));
    expect(await store.claim("share", "ada", 1000)).toMatchObject({
      owner: "ada",
    });
    // Theirs again, after a reload.
    expect(await store.claim("share", "ada", 1000)).toMatchObject({
      owner: "ada",
    });
    // Somebody else on the device, through the address in the history:
    // nothing, and it is gone.
    expect(await store.claim("share", "grace", 1000)).toBeUndefined();
    expect(store.all()).toEqual([]);
  });

  it("is nobody's once its time is over", async () => {
    const store = memoryShares();
    await store.put(kept("share", 999));
    expect(await store.claim("share", "ada", 1000)).toBeUndefined();
    expect(store.all()).toEqual([]);
  });

  it("goes when somebody else signs in, unless it is nobody's yet", async () => {
    // An earlier version could leave several shares on the device.
    const store = memoryShares([
      kept("ada's", 5000, "ada"),
      kept("grace's", 5000, "grace"),
      kept("nobody's", 5000),
    ]);
    await store.dropOthers("grace");
    expect(store.all().map(({ id }) => id)).toEqual(["grace's", "nobody's"]);
  });
});
