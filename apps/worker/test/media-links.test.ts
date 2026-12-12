import { env } from "cloudflare:workers";
import { fromBase64Url, toBase64Url } from "@pigy/core";
import { pngFile, videoFile } from "@pigy/core/test-images";
import { expect, test } from "vitest";
import { contentImageId, mediaKeys } from "../src/media/keys.ts";
import {
  linkedMedia,
  mediaLinkLifetimeMs,
  mediaLinkPath,
  mediaLinks,
} from "../src/media/links.ts";
import { imagePolicy } from "../src/security-headers.ts";
import { credentialKey, credentialKeys, setup } from "./helpers.ts";
import { newId } from "./sync-client.ts";

const origin = "https://pigy.example";
const workspaceId = "0f4ad6c1-3a0e-4c42-9d2b-6b1a2f0e9c11";

/** An image in the bucket, as an upload leaves one, and a link to it. */
async function linked(now = new Date("2026-03-01T12:00:00Z")) {
  const mediaId = newId();
  const file = await pngFile(8, 8);
  await env.MEDIA.put(mediaKeys(workspaceId, mediaId).original, file, {
    httpMetadata: { contentType: "image/png" },
  });
  const links = mediaLinks(credentialKeys);
  const image = contentImageId(mediaId, "original");
  const link = await links.sign(origin, workspaceId, image, now);
  return { mediaId, file, links, image, link: new URL(link), now };
}

const later = (time: Date, milliseconds: number) =>
  new Date(time.getTime() + milliseconds);

test("a link leads to the image that it was signed for, until it expires", async () => {
  const { mediaId, links, link, now } = await linked();
  const key = mediaKeys(workspaceId, mediaId).original;
  expect(link.pathname.startsWith(`${mediaLinkPath}/`)).toBe(true);
  expect(await links.check(link, now)).toBe(key);
  expect(await links.check(link, later(now, mediaLinkLifetimeMs - 1))).toBe(
    key,
  );
  // At its time and after it, the link is nothing.
  expect(
    await links.check(link, later(now, mediaLinkLifetimeMs)),
  ).toBeUndefined();
});

test("a link that was changed leads nowhere", async () => {
  const { links, link, now, image } = await linked();
  const other = await linked();
  const changed = (change: (url: URL) => void) => {
    const url = new URL(link);
    change(url);
    return links.check(url, now);
  };
  // A later end, under the signature of the earlier one.
  expect(
    await changed((url) => {
      url.searchParams.set(
        "expires",
        String(Number(url.searchParams.get("expires")) + 1),
      );
    }),
  ).toBeUndefined();
  // The image of another post, another workspace, another file of the
  // same image: each is another link, which this signature is not for.
  expect(
    await changed((url) => {
      url.pathname = other.link.pathname;
    }),
  ).toBeUndefined();
  expect(
    await changed((url) => {
      url.pathname = `${mediaLinkPath}/${newId()}/${image}`;
    }),
  ).toBeUndefined();
  expect(
    await changed((url) => {
      url.pathname = url.pathname.replace(/original$/, "thumbnail");
    }),
  ).toBeUndefined();
  // A signature that is one bit off, one that says the same bytes with
  // bits after them that stand for nothing, one that is cut short, and
  // none.
  const signature = link.searchParams.get("signature") ?? "";
  const bytes = fromBase64Url(signature) ?? new Uint8Array();
  expect(bytes.length).toBeGreaterThan(0);
  const offByOne = Uint8Array.from(bytes);
  offByOne[offByOne.length - 1] = (offByOne.at(-1) ?? 0) ^ 1;
  // The bits of the last character after the last byte: two, for a
  // signature of 32 bytes.
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(signature.at(-1) ?? "");
  const samePadded = `${signature.slice(0, -1)}${alphabet[last ^ 1]}`;
  for (const forged of [
    toBase64Url(offByOne),
    samePadded,
    signature.slice(0, 10),
    "",
    "not base64url!",
  ]) {
    expect(
      await changed((url) => {
        url.searchParams.set("signature", forged);
      }),
    ).toBeUndefined();
  }
  // And unchanged, it still leads to its image: the checks above did
  // not fail for something else.
  expect(await changed(() => {})).toBeDefined();
});

test("a link that another deployment signed leads nowhere", async () => {
  const { link, now } = await linked();
  const others = mediaLinks(`1:${credentialKey(7)}`);
  expect(await others.check(link, now)).toBeUndefined();
});

test("a signature does not make a link to what is not published", async () => {
  // Signed by this pigy for a name that is no file of an image: the
  // check of the name stands behind the signature.
  const links = mediaLinks(credentialKeys);
  const now = new Date();
  for (const image of [
    `${newId()}/thumbnail`,
    `${newId()}/upload`,
    `${newId()}/variants/../original`,
    "../other/original",
  ]) {
    const link = await links.sign(origin, workspaceId, image, now);
    expect(await links.check(new URL(link), now)).toBeUndefined();
  }
});

test("the app serves an image at its link without a session, and nothing at a link that is wrong", async () => {
  const app = setup();
  const { file, link } = await linked(app.clock.time);
  const stranger = app.browser();
  const path = (url: URL) => `${url.pathname}${url.search}`;

  const response = await stranger.fetch(path(link));
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  // A network fetches it, and a browser that is sent to the link gets
  // nothing that it could run.
  expect(response.headers.get("Content-Security-Policy")).toBe(imagePolicy);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(file);

  // The same answer whatever is wrong: no signature, a wrong one, an
  // image that is not there, a listing.
  const unsigned = new URL(link);
  unsigned.search = "";
  const forged = new URL(link);
  forged.searchParams.set("signature", "AAAA");
  for (const wrong of [
    path(unsigned),
    path(forged),
    `${mediaLinkPath}/${workspaceId}/`,
    mediaLinkPath,
  ]) {
    const refused = await stranger.fetch(wrong);
    expect(refused.status).toBe(404);
  }

  app.advance(mediaLinkLifetimeMs);
  expect((await stranger.fetch(path(link))).status).toBe(404);
});

test("the world of a sandbox reads a link only to an image of its own workspace", async () => {
  const { links, link, now, file } = await linked();
  const read = async (of?: string) => {
    const found = await linkedMedia(
      env.MEDIA,
      links,
      link,
      now,
      of ? { workspaceId: of } : {},
    );
    return found && new Uint8Array(await found.arrayBuffer());
  };
  // As the route reads it, for whoever has the link, and as the world of
  // the workspace reads it.
  expect(await read()).toEqual(file);
  expect(await read(workspaceId)).toEqual(file);
  // The world of another workspace is handed no link of this one's by
  // pigy, and reads nothing at one if it were.
  expect(await read("7c2b1f9e-5d3a-4e8b-9a0c-1f2e3d4c5b6a")).toBeNull();
});

test("a signed video serves ranges of just its original, until expiry", async () => {
  const app = setup();
  const now = app.clock.time;
  const id = newId();
  const bytes = videoFile();
  await env.MEDIA.put(mediaKeys(workspaceId, id).original, bytes, {
    httpMetadata: { contentType: "video/mp4" },
  });
  const links = mediaLinks(credentialKeys);
  const url = new URL(
    await links.sign(origin, workspaceId, contentImageId(id, "original"), now),
  );
  const path = url.pathname + url.search;
  const stranger = app.browser();
  const get = (at = path, range = "bytes=4-11") =>
    stranger.fetch(at, { headers: { Range: range } });
  const part = await get();
  expect(part.status).toBe(206);
  expect(Object.fromEntries(part.headers)).toMatchObject({
    "content-type": "video/mp4",
    "content-range": `bytes 4-11/${bytes.length}`,
    "accept-ranges": "bytes",
    "content-length": "8",
    "cache-control": "no-store",
  });
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(4, 12));
  expect((await get(path, `bytes=${bytes.length}-`)).status).toBe(416);
  expect((await get(path.replace(id, newId()))).status).toBe(404);
  expect((await get(path.replace(workspaceId, newId()))).status).toBe(404);
  expect(
    await linkedMedia(env.MEDIA, links, url, now, { workspaceId: newId() }),
  ).toBeNull();
  app.advance(mediaLinkLifetimeMs);
  expect((await get()).status).toBe(404);
});
