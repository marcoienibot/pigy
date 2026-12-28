import {
  type ChangeEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

type Field = Pick<
  HTMLTextAreaElement,
  "value" | "selectionStart" | "selectionEnd"
>;

/** The inserts that a browser tells of with their text before it makes them. */
const announced = new Set([
  "insertText",
  "insertLineBreak",
  "insertFromPaste",
  "insertFromYank",
]);

/**
 * How many characters `text` is in a field, in UTF-16 code units: a field
 * holds every line ending as one, also those of a text from Windows, which
 * has two for each.
 */
const lengthIn = (text: string) => text.replace(/\r\n?/g, "\n").length;

/**
 * How long the text of `field` would be with what `event` is about to put
 * into it, in place of what is selected. Null for an event that puts
 * nothing into it, or that cannot be kept from it, as what an input method
 * composes.
 */
export function lengthAfter(
  event: Pick<InputEvent, "inputType" | "data" | "cancelable">,
  field: Field,
): number | null {
  if (!event.cancelable || !announced.has(event.inputType)) return null;
  const text = event.inputType === "insertLineBreak" ? "\n" : event.data;
  if (text === null) return null;
  const selected = field.selectionEnd - field.selectionStart;
  return field.value.length - selected + lengthIn(text);
}

/**
 * How long the text of `field` would be with the text that is dropped on
 * it, which goes in where it is dropped and replaces nothing. Null where
 * the drop makes it no longer: one without a text, as a file is, and with
 * `moves` one that takes the text from another place of the same field.
 */
export function lengthAfterDrop(
  transfer: Pick<DataTransfer, "types" | "getData"> | null,
  field: Field,
  moves: boolean,
): number | null {
  if (moves || !transfer || transfer.types.includes("Files")) return null;
  // A link can come as its address alone.
  const text = transfer.getData("text/plain") || transfer.getData("URL");
  return text === "" ? null : field.value.length + lengthIn(text);
}

const count = (characters: number) => characters.toLocaleString("en-US");

/**
 * Refuses, as a whole and with a notice, what would make the text of a
 * field longer than `max` UTF-16 code units. The field has no `maxLength`:
 * that cuts what is pasted or composed, and tells nobody that the end is
 * gone. `holder` is what the field holds the text of, as a
 * sentence begins with it: "A part".
 *
 * All of it is decided before the browser changes anything, so there is
 * nothing to bring back: a drop when it is dropped, because the browser
 * then takes the text out of the field that it is dragged from before it
 * announces the insert.
 *
 * What an input method composes cannot be refused, and is not to be broken
 * off in its middle: "ka" may not fit where the "仮" that comes of it
 * does. So the field shows it while it is composed, also where it is too
 * long, and it is refused when the composition ends, back to the text and
 * the selection from before it: with the caret anywhere else, the
 * Backspace that is to make room deletes something that nobody is looking
 * at.
 *
 * Returns what the field gets as its `value` and its `onChange`. `keep`
 * is called with every text that fits.
 */
export function useTextLimit(
  ref: RefObject<HTMLTextAreaElement | null>,
  {
    text,
    keep,
    max,
    holder,
  }: {
    text: string;
    keep: (text: string) => void;
    max: number;
    holder: string;
  },
): {
  value: string;
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
} {
  /** The text with what is being composed, while that is too long. */
  const [composed, setComposed] = useState<string | null>(null);
  /** The field before the insert, or the composition, that is under way. */
  const before = useRef<Field | null>(null);
  /** What this field has kept of the composition that is under way. */
  const kept = useRef<string | null>(null);

  /** One notice, however often it is tried. */
  const say = (title: string, more = "") =>
    toast(title, {
      id: "text-too-long",
      description: `${holder} holds ${count(max)} characters.${more}`,
    });
  const refuse = useEffectEvent((event: Event, length: number | null) => {
    if (length === null || length <= max) return;
    event.preventDefault();
    say(
      "Nothing was inserted: the text would be too long",
      ` With this it would have ${count(length)}.`,
    );
  });

  /** Refuses what is in the field already. */
  const takeBack = (field: HTMLTextAreaElement) => {
    const now = {
      value: text,
      selectionStart: text.length,
      selectionEnd: text.length,
    };
    const then = before.current ?? now;
    // The beginning of a composition was kept while it still fitted. Any
    // other text is one that another device has written meanwhile, and
    // stays.
    const own = text === then.value || text === kept.current;
    const { value, selectionStart, selectionEnd } = own ? then : now;
    setComposed(null);
    if (value !== text) keep(value);
    // At once: React sets a value that is there already no second time,
    // which would send the caret to the end.
    field.value = value;
    field.setSelectionRange(selectionStart, selectionEnd);
    say("The text is full");
  };
  const composedAll = useEffectEvent((field: HTMLTextAreaElement) => {
    if (field.value.length > max) takeBack(field);
    before.current = null;
  });

  useEffect(() => {
    const field = ref.current;
    if (!field) return;
    /** A selection of the field itself is being dragged. */
    let dragging = false;
    const controller = new AbortController();
    const { signal } = controller;
    const remember = () => {
      const { value, selectionStart, selectionEnd } = field;
      before.current = { value, selectionStart, selectionEnd };
    };
    field.addEventListener(
      "beforeinput",
      (event) => {
        if (!event.isComposing) remember();
        refuse(event, lengthAfter(event, field));
      },
      { signal },
    );
    field.addEventListener(
      "compositionstart",
      () => {
        remember();
        kept.current = null;
      },
      { signal },
    );
    field.addEventListener("compositionend", () => composedAll(field), {
      signal,
    });
    field.addEventListener("dragstart", () => (dragging = true), { signal });
    field.addEventListener("dragend", () => (dragging = false), { signal });
    field.addEventListener(
      "drop",
      (event) => {
        // With the key that makes a drag a copy, the text stays where it
        // was as well: Alt on a Mac, Ctrl elsewhere.
        const moves = dragging && !event.ctrlKey && !event.altKey;
        refuse(event, lengthAfterDrop(event.dataTransfer, field, moves));
      },
      { signal },
    );
    return () => controller.abort();
  }, [ref]);

  return {
    value: composed ?? text,
    onChange: ({ target, nativeEvent }) => {
      const { isComposing } = nativeEvent as InputEvent;
      if (target.value.length <= max) {
        setComposed(null);
        kept.current = target.value;
        keep(target.value);
      } else if (isComposing) {
        setComposed(target.value);
      } else {
        takeBack(target);
      }
      if (!isComposing) before.current = null;
    },
  };
}
