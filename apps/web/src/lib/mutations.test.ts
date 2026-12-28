import { expect, it } from "vitest";
import { lostTexts, unsentPost } from "./mutations.ts";

const id = "01932c07-0000-7000-8000-000000000001";

it("has the text of a refused edit", () => {
  expect(
    lostTexts({ name: "part.setText", args: { id, text: "  Written  " } }),
  ).toEqual(["  Written  "]);
});

it("has the text of a part that was refused with its text, as one that an Undo brings back", () => {
  expect(
    lostTexts({
      name: "part.add",
      args: {
        id,
        postId: id,
        channelId: id,
        afterId: null,
        text: "Brought back",
      },
    }),
  ).toEqual(["Brought back"]);
});

it("has the whole text of a split that was refused, and of one that was not taken back", () => {
  const args = {
    id: "a",
    text: "One. Two.",
    parts: [
      { id: "b", text: "One." },
      { id: "c", text: "Two." },
    ],
  };
  expect(lostTexts({ name: "part.split", args })).toEqual(["One. Two."]);
  // Another device may have removed a piece, and with it the only place
  // that had its words.
  expect(lostTexts({ name: "part.join", args })).toEqual(["One. Two."]);
});

it("has the text of a refused text for an account, part after part", () => {
  expect(
    lostTexts({
      name: "target.customize",
      args: {
        postId: id,
        channelId: id,
        // An empty part between two is a part of the thread all the same.
        parts: [
          { id, text: "One" },
          { id, text: "" },
          { id, text: "Three" },
        ],
      },
    }),
  ).toEqual(["One", "", "Three"]);
});

it("has the description of an image that was refused, which somebody wrote", () => {
  // The image left its part, or the post went out from another device,
  // while the person described it.
  expect(
    lostTexts({ name: "media.setAlt", args: { id, alt: "A dog on a beach" } }),
  ).toEqual(["A dog on a beach"]);
});

it.each([
  // A part that is added with the keys is empty: nothing to keep.
  ["part.add", { id, postId: id, channelId: null, afterId: null, text: "" }],
  ["part.setText", { id, text: " \n " }],
  ["media.setAlt", { id, alt: "" }],
  ["media.setAlt", { id, alt: 5 }],
  [
    "target.customize",
    { postId: id, channelId: id, parts: [{ id, text: "" }] },
  ],
  // A change that carries no text.
  ["target.add", { id, postId: id, channelId: id }],
  // What a copy holds is not checked against this version's mutators.
  ["part.add", null],
  ["part.add", { text: 5 }],
  ["target.customize", { parts: "One" }],
])("has nothing to keep of a refused %s with %j", (name, args) => {
  expect(lostTexts({ name, args })).toEqual([]);
});

it("names the post that was not sent, and none for a change of something else", () => {
  for (const name of ["post.publish", "post.schedule", "post.enqueue"]) {
    expect(unsentPost({ name, args: { id: "post", dueAt: 1 } })).toBe("post");
  }
  expect(unsentPost({ name: "post.move", args: { id: "post" } })).toBeNull();
});
