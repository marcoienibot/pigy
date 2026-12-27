import { describe, expect, it } from "vitest";
import { lengthAfter, lengthAfterDrop } from "@/lib/text-limit";

const field = (value: string, start = value.length, end = start) => ({
  value,
  selectionStart: start,
  selectionEnd: end,
});
const paste = (data: string | null) => ({
  inputType: "insertFromPaste",
  data,
  cancelable: true,
});

describe("lengthAfter", () => {
  it("counts what is inserted in the place of what is selected", () => {
    expect(lengthAfter(paste("abc"), field("12345"))).toBe(8);
    expect(lengthAfter(paste("abc"), field("12345", 1, 5))).toBe(4);
  });

  it("counts the line endings of Windows and of old Macs as a field keeps them", () => {
    expect(lengthAfter(paste("a\r\nb\rc\nd"), field(""))).toBe(7);
  });

  it("counts an emoji as the code units that the limit is in", () => {
    // Both halves count, so it is never the first half that still fits.
    expect(lengthAfter(paste("👩‍🚀"), field("12"))).toBe(7);
  });

  it("counts a new line, whose event has no text", () => {
    const event = { ...paste(null), inputType: "insertLineBreak" };
    expect(lengthAfter(event, field("ab"))).toBe(3);
  });

  it("says nothing of what puts no text in, and of what cannot be refused", () => {
    const deletion = { ...paste(null), inputType: "deleteContentBackward" };
    expect(lengthAfter(deletion, field("ab"))).toBeNull();
    const composed = {
      inputType: "insertCompositionText",
      data: "あ",
      cancelable: false,
    };
    expect(lengthAfter(composed, field("ab"))).toBeNull();
  });
});

describe("lengthAfterDrop", () => {
  const drag = (data: Record<string, string>) => ({
    types: Object.keys(data),
    getData: (type: string) => data[type] ?? "",
  });
  const text = drag({ "text/plain": "a\r\nb" });

  it("counts what is dropped, which replaces nothing that is selected", () => {
    expect(lengthAfterDrop(text, field("12345", 1, 5), false)).toBe(8);
    expect(
      lengthAfterDrop(drag({ URL: "https://a.b" }), field(""), false),
    ).toBe(11);
  });

  it("says nothing of a move within the field, of a file and of nothing", () => {
    expect(lengthAfterDrop(text, field("12345"), true)).toBeNull();
    const file = drag({ Files: "", "text/plain": "photo.jpg" });
    expect(lengthAfterDrop(file, field("12345"), false)).toBeNull();
    expect(lengthAfterDrop(drag({}), field("12345"), false)).toBeNull();
    expect(lengthAfterDrop(null, field("12345"), false)).toBeNull();
  });
});
