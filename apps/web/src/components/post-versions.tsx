import type { Network } from "@pigy/core";
import { PostImages } from "@/components/image-strip";
import { MarkedText } from "@/components/marked-text";
import { NetworkMark } from "@/components/network-mark";
import type { Channel } from "@/lib/channels";
import { marksOf } from "@/lib/markup";
import { joinsParts, networkInfo } from "@/lib/networks";
import type { NamedPart } from "@/lib/post-name";
import { cn } from "@/lib/utils";
import type { Version } from "@/lib/versions";

/**
 * What an account gets, to read: part after part, each with its images,
 * and with its links, mentions and hashtags as `networks` take them.
 * Whole, or cut to a few lines of each part with `brief`. `joined` says
 * that the parts are one post there.
 */
export function VersionParts({
  parts,
  networks,
  label,
  brief = false,
  joined = false,
  className,
}: {
  parts: readonly NamedPart[];
  networks: readonly Network[];
  label: string;
  brief?: boolean;
  joined?: boolean;
  className?: string;
}) {
  return (
    <ol aria-label={label} className={cn("flex flex-col", className)}>
      {parts.map(({ id, text, attached }, index) => (
        <li key={id} className="min-w-0">
          {!brief && parts.length > 1 && (
            <p className="text-xs text-muted-foreground">
              Part {index + 1} of {parts.length}
              {joined && ", in one post"}
            </p>
          )}
          {text.trim() !== "" && (
            <p
              dir="auto"
              className={cn(
                "break-words whitespace-pre-wrap",
                brief && "line-clamp-4",
              )}
            >
              <MarkedText text={text} marks={marksOf(text, networks)} />
            </p>
          )}
          <PostImages attached={attached} described={!brief} />
        </li>
      ))}
    </ol>
  );
}

/**
 * Every version of a post, to read before it goes out, each with the
 * accounts that get it. For one version the accounts are not said: it is
 * what all of them get.
 */
export function Versions({
  versions,
}: {
  versions: readonly Version<{ id: string; channel: Channel }>[];
}) {
  return (
    <ul aria-label="What goes out" className="flex flex-col gap-3">
      {versions.map(({ parts, to }) => {
        const networks = to.map(({ channel }) => channel.network);
        const handles = to.map(({ channel }) => channel.handle).join(", ");
        return (
          <li
            key={parts[0]?.id}
            className="flex min-w-0 flex-col gap-1 border-l-2 pl-3"
          >
            {versions.length > 1 && (
              <p className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
                {to.map(({ id, channel }) => (
                  <span
                    key={id}
                    className="inline-flex min-w-0 items-center gap-1.5"
                  >
                    <NetworkMark
                      network={channel.network}
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate">{channel.handle}</span>
                    <span className="sr-only">
                      on {networkInfo[channel.network].label}
                    </span>
                  </span>
                ))}
              </p>
            )}
            <VersionParts
              parts={parts}
              networks={networks}
              label={`Text for ${handles}`}
              joined={joinsParts(networks)}
              className="gap-3"
            />
          </li>
        );
      })}
    </ul>
  );
}
