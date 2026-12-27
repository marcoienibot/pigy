import { expect, it } from "vitest";
import { mastodonServerIn, networkInfo } from "./networks.ts";

it("finds the server in the handle of a Mastodon account and in the address of its profile", () => {
  for (const typed of [
    "@grace@mastodon.example",
    "grace@mastodon.example",
    "https://mastodon.example/@grace",
    "HTTPS://mastodon.example/@grace",
    "  @grace.b-h_1@mastodon.example\n",
  ]) {
    expect(mastodonServerIn(typed), typed).toBe("mastodon.example");
  }
  // The host that is asked, and not how it is written: an "а" of the
  // Cyrillic alphabet looks like the Latin one, and shows here.
  expect(mastodonServerIn("@Grace@Mastodon.Example")).toBe("mastodon.example");
  expect(mastodonServerIn("@grace@m\u0430stodon.example")).toBe(
    "xn--mstodon-2fg.example",
  );
});

it("leaves everything else to the check of the server", () => {
  for (const typed of [
    // The server alone, which is sent as it is.
    "mastodon.example",
    "https://mastodon.example/",
    // An account of another server, seen on this one: either could be meant.
    "https://mastodon.example/@grace@other.example",
    // A post, and other pages.
    "https://mastodon.example/@grace/1234",
    "https://mastodon.example/about",
    "http://mastodon.example/@grace",
    // Credentials, a port and a query of an address.
    "https://grace@mastodon.example",
    "grace:secret@mastodon.example",
    "grace@mastodon.example:8443",
    "https://mastodon.example:8443/@grace",
    "https://mastodon.example/@grace?a=b",
    "grace@mastodon.example#a",
    // Not finished, or no handle with a server.
    "@grace",
    "@grace@",
    "@grace@mastodon",
    "@grace@mastodon.",
    "@@mastodon.example",
    // No host at all.
    "@grace@mast<odon.example",
    "me @grace@mastodon.example",
    "",
  ]) {
    expect(mastodonServerIn(typed), typed).toBeNull();
  }
});

it("takes the handle of a Bluesky account as it is typed", () => {
  // It says where the account is by itself, and has no server to take out.
  expect(networkInfo.bluesky.connect?.identifier?.serverIn).toBeUndefined();
});
