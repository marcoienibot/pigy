/**
 * Bytes as text in base64url, RFC 4648 section 5, without padding: how
 * keys travel in a push subscription, in a JWK and in a token. With
 * `btoa` and `atob`, which a browser, the Workers runtime and Node have.
 */

/** `bytes` in base64url. */
export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/**
 * The bytes that `text` stands for, or undefined if it is not base64url as
 * `toBase64Url` writes it. The last character of a text whose bytes do
 * not fill it has bits that stand for nothing, which are zero there:
 * where they are not, `atob` reads the same bytes from several texts, and
 * a text that is compared as text, such as a signature in an address,
 * could be changed and still be read as the same.
 */
export function fromBase64Url(
  text: string,
): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(
      atob(text.replaceAll("-", "+").replaceAll("_", "/")),
      (char) => char.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
  return toBase64Url(bytes) === text ? bytes : undefined;
}
