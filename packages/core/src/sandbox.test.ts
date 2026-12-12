import { expect, it } from "vitest";
import { sandboxPostSchema } from "./sandbox.ts";

it("takes a card picture ID independent of the simulator's numbering, never an address or path", () => {
  const post = (picture: string) =>
    sandboxPostSchema.safeParse({
      id: "post",
      text: "Article",
      createdAt: 1,
      entities: [],
      replies: [],
      card: {
        url: "https://example.test/",
        title: "Article",
        description: "",
        picture,
      },
    });
  expect(post("asset-N_2").success).toBe(true);
  for (const invalid of [
    "",
    "..",
    "a/b",
    "https://example.test/picture",
    "x".repeat(101),
  ]) {
    expect(post(invalid).success).toBe(false);
  }
});
