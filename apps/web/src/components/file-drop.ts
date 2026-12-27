import { imageTypes, isVideoType } from "@pigy/core";
import { useEffect, useEffectEvent, useState } from "react";
import { partIsFull, useAttach } from "@/components/part-images";
import { dialogIsOpen } from "@/lib/keyboard";
import { imagesOf, type PartImages } from "@/lib/media";

/**
 * A file must never open in place of Drafts, even when the editor
 * closes during a drag. The editor can offer a destination afterwards.
 */
export function usePreventFileNavigation() {
  useEffect(() => {
    const guard = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      if (event.type === "dragover") event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", guard, true);
    window.addEventListener("drop", guard, true);
    return () => {
      window.removeEventListener("dragover", guard, true);
      window.removeEventListener("drop", guard, true);
    };
  }, []);
}

/**
 * A file goes into the part under it. Elsewhere in the editor it goes to
 * the part that last had the keyboard, or to the first one if that is not
 * in the text shown.
 */
export function useFileDrop(
  parts: readonly { id: string }[],
  images: PartImages,
) {
  const [target, setTarget] = useState<string>();
  const attach = useAttach();
  const drag = useEffectEvent((event: DragEvent, last: string | undefined) => {
    const { dataTransfer: transfer, target: at } = event;
    if (!transfer?.types.includes("Files")) return;
    event.preventDefault();
    const id = partAt(at) ?? last;
    const part =
      at instanceof Element && at.closest("[data-editor]") && !dialogIsOpen()
        ? (parts.find((part) => part.id === id) ?? parts[0])
        : undefined;
    const has = part && imagesOf(images, part.id);
    if (event.type === "drop") {
      setTarget(undefined);
      // The picker judges the bytes and says why a file was refused,
      // also when the part is full.
      if (part && has) void attach(part.id, has, [...transfer.files]);
      return;
    }
    // While dragging, only the types are available.
    const takes =
      has &&
      !partIsFull(has) &&
      [...transfer.items].some(
        ({ kind, type }) =>
          kind === "file" &&
          (imageTypes.some((image) => image === type) ||
            (!has.length && isVideoType(type))),
      );
    // Also over a part that will refuse the file: with "none" there is
    // no drop, and so nobody to say why.
    transfer.dropEffect = has ? "copy" : "none";
    setTarget(takes ? part.id : undefined);
  });

  useEffect(() => {
    let last = partAt(document.activeElement);
    let over: EventTarget | null = null;
    const focus = (event: FocusEvent) => {
      last = partAt(event.target) ?? last;
    };
    const enter = (event: DragEvent) => {
      over = event.target;
      drag(event, last);
    };
    const clear = () => {
      over = null;
      setTarget(undefined);
    };
    const leave = (event: DragEvent) => {
      // Moving between children enters the new one before leaving the
      // old one. Leaving the window has no such enter, or dragend for
      // a file dragged in from a folder.
      if (event.target === over) clear();
    };
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("focusin", focus, { signal });
    window.addEventListener("dragenter", enter, { signal });
    window.addEventListener("dragover", enter, { signal });
    window.addEventListener("drop", enter, { signal });
    window.addEventListener("dragleave", leave, { signal });
    window.addEventListener("dragend", clear, { signal });
    window.addEventListener("blur", clear, { signal });
    return () => controller.abort();
  }, []);
  return target;
}

function partAt(target: EventTarget | null): string | undefined {
  return target instanceof Element
    ? target.closest<HTMLElement>("[data-drop-part]")?.dataset.dropPart
    : undefined;
}
