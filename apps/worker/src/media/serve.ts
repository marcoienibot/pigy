import { imagePolicy } from "../security-headers.ts";

/**
 * The headers that every image and every video is served with. `name` is
 * what a browser that saves it calls the file.
 */
export function imageHeaders(file: R2Object, name: string): Headers {
  const type = file.httpMetadata?.contentType ?? "application/octet-stream";
  const extension =
    type === "video/quicktime" ? "mov" : type.slice(type.indexOf("/") + 1);
  return new Headers({
    // What the server found in the bytes when it took the image in, and
    // nothing that a browser may make something else of.
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
    // Shown where a page of pigy puts it, as a picture, and saved by a
    // browser that is sent to the address itself: never a page.
    "Content-Disposition": `attachment; filename="${name}.${extension}"`,
    "Content-Security-Policy": imagePolicy,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Length": String(file.size),
    "Cache-Control": "no-store",
  });
}

/**
 * The bytes that a request asks for of a file of `size` bytes with its
 * `Range` header: one range of bytes, as a `<video>` asks, or null for
 * the whole file, which is also the answer to a header that this does not
 * read, as one of several ranges. "unsatisfiable" for a range that begins
 * beyond the end. The unit, `bytes`, is written in any case. RFC 9110,
 * section 14.
 */
export function rangeOf(
  header: string | undefined,
  size: number,
): { offset: number; length: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? "");
  if (!match) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    // The last bytes of the file.
    const suffix = Number(last);
    if (suffix === 0) return "unsatisfiable";
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const offset = Number(first);
  if (offset >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (end < offset) return null;
  return { offset, length: end - offset + 1 };
}

/** Serve only the requested bytes, for both the owner and a signed link. */
export async function mediaResponse(
  bucket: R2Bucket,
  key: string,
  header?: string,
): Promise<Response | null> {
  const found = await bucket.head(key);
  if (!found) {
    return null;
  }
  const name = found.httpMetadata?.contentType?.startsWith("video/")
    ? "video"
    : "image";
  const range = rangeOf(header, found.size);
  if (range === "unsatisfiable") {
    const headers = imageHeaders(found, name);
    headers.delete("Content-Length");
    headers.set("Content-Range", `bytes */${found.size}`);
    return new Response(null, { status: 416, headers });
  }
  const file = await bucket.get(key, range ? { range } : {});
  if (!file) {
    return null;
  }
  const headers = imageHeaders(file, name);
  headers.set("Accept-Ranges", "bytes");
  if (!range) return new Response(file.body, { headers });
  headers.set("Content-Length", String(range.length));
  headers.set(
    "Content-Range",
    `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`,
  );
  return new Response(file.body, { status: 206, headers });
}
