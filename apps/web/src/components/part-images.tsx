import {
  formatDuration,
  type Limits,
  maxAltLength,
  maxImagesPerPart,
  type SyncStore,
} from "@pigy/core";
import { useRouteContext } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Film, ImagePlus, X } from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { takeFocus } from "@/lib/keyboard";
import {
  acceptedTypes,
  attachFiles,
  imageNotes,
  isVideo,
  type PartImage,
  selectMediaIds,
  selectUploading,
  thumbnailPath,
  uploadsFor,
  usePicture,
} from "@/lib/media";
import { useOnline } from "@/lib/online";
import { useTextLimit } from "@/lib/text-limit";
import type { Uploads } from "@/lib/uploads";
import { cn } from "@/lib/utils";
import { chosenWorkspace } from "@/lib/workspace";
import { useHasSnapshot, useMutate, useSyncedNow } from "@/sync/react";
import { onSyncChange, openStore } from "@/sync/workspace-sync";

/** The uploads of the tab, for whoever is signed in. */
export function useUploads(): Uploads {
  const { me } = useRouteContext({ from: "/_app" });
  return uploadsFor(me.user.id);
}

/**
 * Keeps the uploads of the workspaces that the tab syncs going, whatever
 * screen is shown: it goes on with the images that are on their way and
 * whose file the device has, tries again when the connection is back, and
 * has the files deleted that no upload needs any more. It shows nothing.
 */
export function UploadKeeper() {
  const { me, workspaces } = useRouteContext({ from: "/_app" });
  const uploads = useUploads();
  // The workspace on screen, and the other one once the tab syncs it.
  const open = useSyncExternalStore(onSyncChange, () =>
    workspaces
      .filter(({ id }) => openStore(me.user.id, id))
      .map(({ id }) => id)
      .join(" "),
  );
  useOnline(() => uploads.retry());
  return open
    .split(" ")
    .filter(Boolean)
    .map((workspaceId) => {
      const store = openStore(me.user.id, workspaceId);
      return store ? (
        <WorkspaceUploads
          key={workspaceId}
          workspaceId={workspaceId}
          store={store}
          uploads={uploads}
        />
      ) : null;
    });
}

const words = (text: string) => (text ? text.split(" ") : []);

/** The uploads of one workspace, by what its copy says of its images. */
function WorkspaceUploads({
  workspaceId,
  store,
  uploads,
}: {
  workspaceId: string;
  store: SyncStore;
  uploads: Uploads;
}) {
  const tables = useSyncExternalStore(store.subscribe, store.getView);
  const hasSnapshot = useHasSnapshot(store);
  const uploading = useMemo(() => selectUploading(tables), [tables]);
  const known = useMemo(
    () => (hasSnapshot ? selectMediaIds(tables) : null),
    [hasSnapshot, tables],
  );
  useEffect(() => {
    void uploads.resume(
      workspaceId,
      words(uploading),
      known === null ? null : words(known),
    );
  }, [uploads, workspaceId, uploading, known]);
  return null;
}

/**
 * Puts files into a part, as the editor does for files that were chosen,
 * dropped or pasted, and tells the person of the ones that were not
 * taken, and of a video whose sound is switched off. `has` is what the
 * part has in it already.
 */
export function useAttach() {
  const { workspace, workspaces } = useRouteContext({ from: "/_app" });
  const uploads = useUploads();
  const mutate = useMutate();
  const tablesNow = useSyncedNow();
  return async (
    partId: string,
    has: readonly PartImage[],
    files: readonly File[],
  ) => {
    if (files.length === 0) return;
    // The draft does not go out without them meanwhile. Of a part that is
    // gone by now, the refusal of what is attached to it says so.
    const postId = tablesNow().post_part.get(partId)?.postId ?? "";
    const refusals = await uploads.whileReading(postId, () =>
      attachFiles(
        files,
        partId,
        has,
        workspace.id,
        mutate,
        uploads,
        (warning) => {
          // It is about this workspace, which the person can have left
          // while the file was read.
          if (chosenWorkspace(workspaces).id !== workspace.id) return;
          // Longer than a notice usually stays, for its three sentences.
          toast.warning(warning, { duration: 10_000 });
        },
      ),
    );
    for (const refusal of refusals) toast.error(refusal);
  };
}

/**
 * The files among what was pasted that may be images or
 * videos: what each is, is read from its bytes.
 */
export function filesOf(transfer: DataTransfer | null): File[] {
  return [...(transfer?.files ?? [])].filter(
    (file) => file.type.startsWith("image/") || file.type.startsWith("video/"),
  );
}

/**
 * An address for the picture of an image, once there is one: the file
 * while this tab uploads it, and the small picture once the server has
 * made it, in its place. A file of millions of pixels is not drawn into a
 * tile for longer than it has to be, and its address goes with its
 * upload.
 */
function useTilePicture(
  image: PartImage,
  uploads: Uploads,
): string | undefined {
  const { workspace } = useRouteContext({ from: "/_app" });
  // A video has no picture: its tile says how long it plays.
  const video = isVideo(image);
  const local = useSyncExternalStore(uploads.subscribe, () =>
    image.media && !video ? uploads.url(image.media.id) : undefined,
  );
  const fetched = usePicture(
    image.media?.status === "ready" && !video
      ? thumbnailPath(workspace.id, image.media.id)
      : undefined,
  );
  return fetched ?? local;
}

/** What the tile of an image says of where the image is, or null. */
function useStatus(image: PartImage, uploads: Uploads): string | null {
  const { media } = image;
  const progress = useSyncExternalStore(uploads.subscribe, () =>
    media ? uploads.progress(media.id) : undefined,
  );
  const lacks = useSyncExternalStore(uploads.subscribe, () =>
    media ? uploads.lacks(media.id) : false,
  );
  const elsewhere = useSyncExternalStore(uploads.subscribe, () =>
    media ? uploads.elsewhere(media.id) : false,
  );
  if (!media) return "No longer kept";
  if (media.status === "failed") return media.error ?? "Not uploaded";
  if (media.originalGoneAt !== null) return "No longer kept";
  if (media.status === "ready") return null;
  if (progress?.error) return progress.error;
  if (progress?.waiting === "connection") return "Waiting for a connection";
  if (progress?.waiting === "server") return "Waiting to upload";
  if (progress) {
    return progress.sent >= progress.total
      ? "Checking"
      : `Uploading ${Math.floor((progress.sent / progress.total) * 100)}%`;
  }
  if (elsewhere) return "Uploading in another window";
  return lacks
    ? "Waiting for the device that has the file"
    : "Waiting to upload";
}

/**
 * Keeps a button from being pressed again while Enter is held: for the
 * buttons that the keyboard goes to when an image is removed, which would
 * go on with the next one.
 */
function oncePerPress(event: KeyboardEvent): void {
  if (event.repeat && event.key === "Enter") event.preventDefault();
}

function Tile({
  image,
  index,
  count,
  label,
  onMove,
  onRemove,
}: {
  image: PartImage;
  index: number;
  count: number;
  /** What the part is called, for the names of the buttons. */
  label: string;
  /** Moves the image by one place: earlier for -1, later for 1. */
  onMove: (step: -1 | 1) => void;
  onRemove: () => void;
}) {
  const uploads = useUploads();
  const mutate = useMutate();
  const picture = useTilePicture(image, uploads);
  const status = useStatus(image, uploads);
  const failed = image.media?.status === "failed" || !image.media;
  const video = isVideo(image);
  const name = video ? `video of ${label}` : `image ${index + 1} of ${label}`;
  const duration = video ? image.media?.duration : null;
  const description = useRef<HTMLTextAreaElement>(null);
  const limited = useTextLimit(description, {
    text: image.alt,
    keep: (alt) => mutate("media.setAlt", { id: image.id, alt }),
    max: maxAltLength,
    holder: "A description",
  });
  return (
    <li
      data-image={image.id}
      className="flex min-w-0 gap-2 rounded-md border p-2"
    >
      <div className="relative size-20 shrink-0 overflow-hidden rounded bg-muted">
        {picture && (
          // Described by the field next to it, which is where the
          // description is written.
          // A browser can offer a dragged thumbnail as a new file.
          <img
            src={picture}
            draggable={false}
            alt=""
            className="size-full object-cover"
          />
        )}
        {video && (
          <span className="flex size-full flex-col items-center justify-center gap-0.5 text-muted-foreground">
            <Film aria-hidden="true" className="size-6" />
            {duration != null && (
              <span className="text-xs tabular-nums">
                <span className="sr-only">Plays </span>
                {formatDuration(duration)}
              </span>
            )}
          </span>
        )}
        {status && (
          <span
            role="status"
            className={cn(
              "absolute inset-x-0 bottom-0 bg-background/85 px-1 py-0.5 text-center text-[0.65rem] leading-tight",
              failed && "text-destructive",
            )}
          >
            {status}
          </span>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <textarea
          dir="auto"
          ref={description}
          aria-label={`Description of ${name}`}
          placeholder={`Describe the ${video ? "video" : "image"} for people who cannot see it`}
          {...limited}
          rows={2}
          className="min-h-12 w-full flex-1 resize-none rounded border bg-transparent px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <div className="flex items-center justify-end gap-0.5">
          {/* A video is alone in its part: it has no place to move to. */}
          {!video && (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Move ${name} earlier`}
                disabled={index === 0}
                onClick={() => onMove(-1)}
              >
                <ArrowLeft aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Move ${name} later`}
                disabled={index === count - 1}
                onClick={() => onMove(1)}
              >
                <ArrowRight aria-hidden="true" />
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${name}`}
            data-remove=""
            onKeyDown={oncePerPress}
            onClick={onRemove}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
    </li>
  );
}

/** Whether the part is full, for the picker and a drop. */
export function partIsFull(images: readonly PartImage[]): boolean {
  return images.length >= maxImagesPerPart || images.some(isVideo);
}

/**
 * The images of a part in the editor, or its video: each with its
 * picture, or how long the video plays, where its upload stands, its
 * description, and the buttons that move and remove it, and under them
 * the button that adds more, with what the editor has to say about them.
 */
export function PartImagesField({
  partId,
  images,
  label,
  limits,
  hasLink,
  parts,
  joinedCard,
  onRemove,
}: {
  partId: string;
  images: readonly PartImage[];
  /** What the part is called: "the post", "part 2". */
  label: string;
  /** The limits of the accounts that get the text. */
  limits: readonly Limits[];
  hasLink: boolean;
  /** How many parts the text has. */
  parts: number;
  /**
   * Whether a network that makes one post of the parts shows a card for
   * a link of the text, in whichever part it is.
   */
  joinedCard: boolean;
  /** Takes `image` out of the part. */
  onRemove: (image: PartImage) => void;
}) {
  const mutate = useMutate();
  const attach = useAttach();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const notes = imageNotes(images, limits, hasLink, { parts, joinedCard });
  const video = images.some(isVideo);
  const full = partIsFull(images);

  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    // So that the same file can be chosen again.
    event.target.value = "";
    void attach(partId, images, files);
  };
  /** Moves the image at `index` by one place. */
  const move = (index: number, step: -1 | 1) => {
    const image = images[index];
    const to = index + step;
    if (!image || to < 0 || to >= images.length) return;
    mutate("media.move", {
      id: image.id,
      afterId:
        step === 1 ? (images[to]?.id ?? null) : (images[to - 1]?.id ?? null),
    });
  };

  // The button that removes an image leaves the page with it, and the
  // keyboard would be left on the page, where the next letter is a shortcut:
  // it goes to the image that takes the place, or to the button that adds
  // one. Not into a text, where a phone would open its keyboard over the
  // notice that offers the Undo.
  const removed = useRef<{ id: string; next: string | undefined }>(null);
  const remove = (image: PartImage) => {
    const index = images.indexOf(image);
    const next = images[index + 1] ?? images[index - 1];
    removed.current = { id: image.id, next: next?.id };
    onRemove(image);
  };
  // Once the image is gone: the button that adds one is disabled until
  // then, in a part that is full.
  useLayoutEffect(() => {
    if (!removed.current) return;
    const { id, next } = removed.current;
    if (images.some((image) => image.id === id)) return;
    removed.current = null;
    takeFocus(
      next
        ? list.current?.querySelector<HTMLElement>(
            `[data-image="${next}"] [data-remove]`,
          )
        : add.current,
    );
  }, [images]);

  return (
    <div className="@container flex flex-col gap-2 px-4 pb-1 md:px-6">
      {images.length > 0 && (
        <ul
          ref={list}
          aria-label={video ? `Video of ${label}` : `Images of ${label}`}
          className="grid grid-cols-1 gap-2 @min-[36rem]:grid-cols-2"
        >
          {images.map((image, index) => (
            <Tile
              key={image.id}
              image={image}
              index={index}
              count={images.length}
              label={label}
              onMove={(step) => move(index, step)}
              onRemove={() => remove(image)}
            />
          ))}
        </ul>
      )}
      {notes.length > 0 && (
        <ul
          data-image-notes=""
          className="flex flex-col gap-0.5 text-xs text-muted-foreground"
        >
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <div>
        <input
          ref={input}
          type="file"
          accept={acceptedTypes}
          multiple
          hidden
          aria-label={`Image or video files for ${label}`}
          onChange={choose}
        />
        <Button
          ref={add}
          variant="ghost"
          size="sm"
          disabled={full}
          onKeyDown={oncePerPress}
          onClick={() => input.current?.click()}
        >
          <ImagePlus aria-hidden="true" />
          {images.length === 0 ? "Add images or a video" : "Add more"}
        </Button>
        {full && (
          <span className="text-xs text-muted-foreground">
            {video
              ? "A video must be the only attachment."
              : `A part has ${maxImagesPerPart} images at most.`}
          </span>
        )}
      </div>
    </div>
  );
}
