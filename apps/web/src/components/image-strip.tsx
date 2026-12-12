import {
  formatDuration,
  mediaFilePath,
  type SandboxImage,
  type SandboxVideo,
  sandboxImagePath,
  sandboxVideoPath,
} from "@pigy/core";
import { useRouteContext } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  fetchedUrl,
  imagesOf,
  isVideo,
  type PartImage,
  selectPartImages,
  thumbnailUrl,
} from "@/lib/media";
import { useSynced } from "@/sync/react";

/**
 * Pictures in a row, for reading: the images of a post on the Sent
 * screen, and those of a post of a simulated feed. Each is fetched by the
 * page, as the owner of the workspace, and kept in its memory alone.
 *
 * A video is played from the address of the API where it is served, in
 * the ranges that the player asks for: it can be hundreds of megabytes,
 * which no page fetches to hold. The browser sends the cookie of the
 * session with them, as with every request to the API, and nothing keeps
 * them: the answers say `no-store`, and the service worker leaves the API
 * alone. Nothing is fetched before somebody plays it.
 */

/** The address in memory of one picture, once the page has fetched it. */
function usePicture(url: () => Promise<string>) {
  const [src, setSrc] = useState<string>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `url` is made anew with every render, and fetches the same picture.
  useEffect(() => {
    let shown = true;
    url().then(
      (found) => {
        if (shown) setSrc(found);
      },
      // Not there, or no connection: the frame stays, with what the
      // picture is said to show.
      () => {},
    );
    return () => {
      shown = false;
    };
  }, []);
  return src;
}

/** A link card in the simulator can only show a file of its own world. */
export function SandboxCardPicture({ id }: { id: string }) {
  const src = usePicture(() => fetchedUrl(sandboxImagePath(id)));
  return src ? (
    <img
      src={src}
      alt=""
      className="mb-1 max-h-56 self-start rounded object-contain"
    />
  ) : null;
}

/** One picture, once its address is there, and its description until then. */
function Picture({
  url,
  alt,
}: {
  /** Fetches the picture and returns an address for it. */
  url: () => Promise<string>;
  alt: string;
}) {
  const src = usePicture(url);
  return (
    <li className="size-20 shrink-0 overflow-hidden rounded border bg-muted">
      {src ? (
        <img src={src} alt={alt} className="size-full object-cover" />
      ) : (
        <span className="line-clamp-4 p-1 text-[0.65rem] text-muted-foreground">
          {alt || "Image"}
        </span>
      )}
    </li>
  );
}

function Strip({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <ul aria-label={label} className="my-1 flex flex-wrap gap-1.5">
      {children}
    </ul>
  );
}

/** A video, to play where it is: what it shows, and how long it plays. */
function Video({
  src,
  alt,
  duration,
  width,
  height,
  sandbox = false,
}: {
  src: string;
  alt: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  sandbox?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const name = alt.trim() === "" ? "Video" : `Video: ${alt}`;
  return (
    <figure className="my-1 flex max-w-sm flex-col gap-0.5">
      {/* biome-ignore lint/a11y/useMediaCaption: pigy has no captions of a video to give it; what the video shows is its description, said next to it. */}
      <video
        src={src}
        controls
        onError={() => setFailed(true)}
        onLoadedData={() => setFailed(false)}
        // Nothing of it is fetched before somebody plays it.
        preload="none"
        aria-label={name}
        width={width ?? undefined}
        height={height ?? undefined}
        className="h-auto max-h-64 w-full rounded border bg-muted"
      />
      <figcaption className="text-[0.65rem] text-muted-foreground">
        {duration !== null && (
          <span className="tabular-nums">{formatDuration(duration)}</span>
        )}
        {duration !== null && alt.trim() !== "" && " · "}
        {alt}
        {failed && (
          <span role="status" className="block text-xs">
            This video could not be played.
            {sandbox && " The sandbox keeps only recent files."}
          </span>
        )}
      </figcaption>
    </figure>
  );
}

/**
 * The images or the videos of the parts `partIds` of a post of the
 * workspace on screen.
 */
export function PostImages({ partIds }: { partIds: readonly string[] }) {
  const { workspace } = useRouteContext({ from: "/_app" });
  const all = useSynced(selectPartImages);
  const attached = partIds.flatMap((partId) => imagesOf(all, partId));
  const videos = attached.filter(isVideo);
  const images = attached.filter((image) => !isVideo(image));
  if (attached.length === 0) return null;
  return (
    <>
      {videos.map(({ id, alt, media }) =>
        media && media.originalGoneAt === null ? (
          <Video
            key={id}
            src={mediaFilePath(workspace.id, media.id, "original")}
            alt={alt}
            duration={media.duration}
            width={media.width}
            height={media.height}
          />
        ) : (
          <p key={id} className="my-1 text-xs text-muted-foreground">
            {alt.trim() === ""
              ? "A video, which pigy no longer keeps."
              : `A video, which pigy no longer keeps: ${alt}`}
          </p>
        ),
      )}
      {images.length > 0 && <PostPictures images={images} />}
    </>
  );
}

function PostPictures({ images }: { images: readonly PartImage[] }) {
  const { workspace } = useRouteContext({ from: "/_app" });
  return (
    <Strip label="Images of the post">
      {images.map(({ id, alt, media }: PartImage) => (
        <Picture
          key={id}
          alt={alt}
          url={() =>
            media
              ? thumbnailUrl(workspace.id, media.id)
              : Promise.reject(new Error("The image is gone"))
          }
        />
      ))}
    </Strip>
  );
}

/** The video of a post on a simulated network, if it has one. */
export function SandboxVideoPlayer({
  video,
}: {
  video: SandboxVideo | null | undefined;
}) {
  if (!video) return null;
  return (
    <Video
      key={video.id}
      sandbox
      src={sandboxVideoPath(video.id)}
      alt={video.alt}
      duration={video.duration}
      width={video.width}
      height={video.height}
    />
  );
}

/** The images of a post on a simulated network. */
export function SandboxImages({ images }: { images: readonly SandboxImage[] }) {
  if (images.length === 0) return null;
  return (
    <Strip label="Images of the post">
      {images.map(({ id, alt }) => (
        <Picture
          key={id}
          alt={alt}
          url={() => fetchedUrl(sandboxImagePath(id))}
        />
      ))}
    </Strip>
  );
}
