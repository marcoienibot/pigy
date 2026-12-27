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
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  acceptedTypes,
  attachFiles,
  imageNotes,
  isVideo,
  type PartImage,
  selectMediaIds,
  selectUploading,
  thumbnailUrl,
  uploadsFor,
} from "@/lib/media";
import { useOnline } from "@/lib/online";
import type { Uploads } from "@/lib/uploads";
import { cn } from "@/lib/utils";
import { chosenWorkspace } from "@/lib/workspace";
import { useHasSnapshot, useMutate } from "@/sync/react";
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
export function useAttach(partId: string, has: readonly PartImage[]) {
  const { workspace, workspaces } = useRouteContext({ from: "/_app" });
  const uploads = useUploads();
  const mutate = useMutate();
  return useEffectEvent(async (files: readonly File[]) => {
    if (files.length === 0) return;
    const refusals = await attachFiles(
      files,
      partId,
      has,
      workspace.id,
      mutate,
      uploads,
      (warning) => {
        // It is about this workspace, which the person can have left while
        // the file was read.
        if (chosenWorkspace(workspaces).id !== workspace.id) return;
        // Longer than a notice usually stays, for its three sentences.
        toast.warning(warning, { duration: 10_000 });
      },
    );
    for (const refusal of refusals) toast.error(refusal);
  });
}

/**
 * The files among what was dropped or pasted that may be images or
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
function usePicture(image: PartImage, uploads: Uploads): string | undefined {
  const { workspace } = useRouteContext({ from: "/_app" });
  // A video has no picture: its tile says how long it plays.
  const video = isVideo(image);
  const local = useSyncExternalStore(uploads.subscribe, () =>
    image.media && !video ? uploads.url(image.media.id) : undefined,
  );
  const [fetched, setFetched] = useState<string>();
  const ready = image.media?.status === "ready" && !video;
  const mediaId = image.media?.id;
  useEffect(() => {
    if (!ready || !mediaId) return;
    let shown = true;
    thumbnailUrl(workspace.id, mediaId).then(
      (url) => {
        if (shown) setFetched(url);
      },
      // Without a connection: the tile says what the image is.
      () => {},
    );
    return () => {
      shown = false;
    };
  }, [ready, mediaId, workspace.id]);
  return (ready && fetched) || local || fetched;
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

function Tile({
  image,
  index,
  count,
  label,
  onMove,
}: {
  image: PartImage;
  index: number;
  count: number;
  /** What the part is called, for the names of the buttons. */
  label: string;
  /** Moves the image by one place: earlier for -1, later for 1. */
  onMove: (step: -1 | 1) => void;
}) {
  const uploads = useUploads();
  const mutate = useMutate();
  const picture = usePicture(image, uploads);
  const status = useStatus(image, uploads);
  const failed = image.media?.status === "failed" || !image.media;
  const video = isVideo(image);
  const name = video ? `video of ${label}` : `image ${index + 1} of ${label}`;
  const duration = video ? image.media?.duration : null;
  return (
    <li
      data-image={image.id}
      className="flex w-full gap-2 rounded-md border p-2 sm:w-[calc(50%-0.25rem)]"
    >
      <div className="relative size-20 shrink-0 overflow-hidden rounded bg-muted">
        {picture && (
          // Described by the field next to it, which is where the
          // description is written.
          <img src={picture} alt="" className="size-full object-cover" />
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
          aria-label={`Description of ${name}`}
          placeholder={`Describe the ${video ? "video" : "image"} for people who cannot see it`}
          value={image.alt}
          maxLength={maxAltLength}
          rows={2}
          className="min-h-12 w-full flex-1 resize-none rounded border bg-transparent px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onChange={(event) =>
            mutate("media.setAlt", { id: image.id, alt: event.target.value })
          }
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
            onClick={() => mutate("media.detach", { id: image.id })}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
    </li>
  );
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
}) {
  const mutate = useMutate();
  const attach = useAttach(partId, images);
  const input = useRef<HTMLInputElement>(null);
  const notes = imageNotes(images, limits, hasLink, { parts, joinedCard });
  const video = images.some(isVideo);
  const full = video || images.length >= maxImagesPerPart;

  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    // So that the same file can be chosen again.
    event.target.value = "";
    void attach(files);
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

  return (
    <div className="flex flex-col gap-2 px-4 pb-1 md:px-6">
      {images.length > 0 && (
        <ul
          aria-label={video ? `Video of ${label}` : `Images of ${label}`}
          className="flex flex-wrap gap-2"
        >
          {images.map((image, index) => (
            <Tile
              key={image.id}
              image={image}
              index={index}
              count={images.length}
              label={label}
              onMove={(step) => move(index, step)}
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
          variant="ghost"
          size="sm"
          disabled={full}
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
