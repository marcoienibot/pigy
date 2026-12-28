import type { Seen } from "@pigy/core";
import { useSyncExternalStore } from "react";

/**
 * What can be done with the draft that is open, for the command palette,
 * which is not part of the editor: the editor says what it offers while
 * it does, and the palette lists that. The palette lies over the draft, so
 * it says what was `seen` when it opened, and nothing else goes out.
 */
export type EditorCommands = {
  /** What the draft is now. */
  seen: () => Seen;
  /** Opens the dialog that asks for a time. */
  schedule: (seen: Seen) => void;
  /** Adds the draft to the queue. */
  enqueue: (seen: Seen) => void;
  /** Puts the draft at the front of the queue. */
  shareNext: (seen: Seen) => void;
};

let offered: EditorCommands | null = null;
const listeners = new Set<() => void>();

/**
 * Says what the editor offers for the draft that is open, or null when it
 * offers nothing: no draft is open, or the one that is cannot go out yet.
 */
export function offerEditorCommands(commands: EditorCommands | null): void {
  offered = commands;
  for (const listener of listeners) listener();
}

/** What the editor offers now, or null. */
export function useEditorCommands(): EditorCommands | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => offered,
  );
}
