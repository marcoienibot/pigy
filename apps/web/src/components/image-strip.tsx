import {
  formatDuration,
  mediaFilePath,
  type SandboxImage,
  type SandboxVideo,
  sandboxImagePath,
  sandboxVideoPath,
} from "@pigy/core";
import { useRouteContext } from "@tanstack/react-router";
import { useState } from "react";
import {
  isVideo,
  type PartImage,
  thumbnailPath,
  usePicture,
} from "@/lib/media";
import { cn } from "@/lib/utils";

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

/** A link card in the simulator can only show a file of its own world. */
export function SandboxCardPicture({ id }: { id: string }) {
  const src = usePicture(sandboxImagePath(id));
  return src ? (
    <img
      src={src}
      alt=""
      className="mb-1 max-h-56 self-start rounded object-contain"
    />
  ) : null;
}

/**
 * One picture, once its address is there, and its description until then.
 * With `described` the description stands next to it, for everybody.
 */
function Picture({
  path,
  alt,
  described = false,
}: {
  path: string | undefined;
  alt: string;
  described?: boolean;
}) {
  const src = usePicture(path);
  // Said once: next to the picture, or by the picture.
  const said = described ? "" : alt;
  return (
    <li className={cn(described && "flex w-full items-start gap-2")}>
      <span className="block size-20 shrink-0 overflow-hidden rounded border bg-muted">
        {src ? (
          <img src={src} alt={said} className="size-full object-cover" />
        ) : (
          <span
            dir="auto"
            className="line-clamp-4 p-1 text-[0.65rem] text-muted-foreground"
          >
            {said || "Image"}
          </span>
        )}
      </span>
      {described && (
        <span
          dir="auto"
          className="min-w-0 flex-1 text-xs break-words whitespace-pre-wrap text-muted-foreground"
        >
          {alt.trim() === "" ? "No description" : alt}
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
        <bdi>{alt}</bdi>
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
 * The images and the videos that are attached to a post of the workspace
 * on screen, the images with their descriptions to read if `described`. A
 * video has its own under it in any case.
 */
export function PostImages({
  attached,
  described = false,
}: {
  attached: readonly PartImage[];
  described?: boolean;
}) {
  const { workspace } = useRouteContext({ from: "/_app" });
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
            {alt.trim() === "" ? (
              "A video, which pigy no longer keeps."
            ) : (
              <>
                A video, which pigy no longer keeps: <bdi>{alt}</bdi>
              </>
            )}
          </p>
        ),
      )}
      {images.length > 0 && (
        <PostPictures images={images} described={described} />
      )}
    </>
  );
}

function PostPictures({
  images,
  described,
}: {
  images: readonly PartImage[];
  described: boolean;
}) {
  const { workspace } = useRouteContext({ from: "/_app" });
  return (
    <Strip label="Images of the post">
      {images.map(({ id, alt, media }: PartImage) => (
        <Picture
          key={id}
          alt={alt}
          described={described}
          path={media && thumbnailPath(workspace.id, media.id)}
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
        <Picture key={id} alt={alt} path={sandboxImagePath(id)} />
      ))}
    </Strip>
  );
}
