import type { Network } from "@pigy/core";
import { useState } from "react";
import { NetworkMark } from "@/components/network-mark";
import { cn } from "@/lib/utils";

/** Up to two letters to show in place of a picture. */
function initials(name: string): string {
  const [first = "", second = ""] = name.trim().split(/\s+/);
  return (first.charAt(0) + second.charAt(0)).toUpperCase();
}

/**
 * The picture of a person or an account: the one at `src`, or the initials
 * of `name` where there is none or it does not load, as without a
 * connection. `className` sets the size.
 *
 * An account is shown with the mark of its `network` at the corner: one
 * person often has the same name and picture on all of them. Null is for a
 * person, and for an account that is gone. The mark is on a plate in the
 * colour of the page, so that it reads the same over any picture and on a
 * button that is pressed. It stands out by 10 pixels on the right: what
 * comes next has to leave it that room.
 */
export function Avatar({
  name,
  src,
  network,
  className,
}: {
  name: string;
  src?: string | null;
  network: Network | null;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative flex size-6 shrink-0 text-[0.625rem] font-medium",
        className,
      )}
    >
      <span className="flex size-full items-center justify-center overflow-hidden rounded-full bg-primary text-primary-foreground">
        {src && !failed ? (
          <img
            src={src}
            alt=""
            // The server of the picture is not told where it is shown.
            referrerPolicy="no-referrer"
            // A browser offers a dragged picture as a file, which the
            // editor of a draft would take.
            draggable={false}
            className="size-full object-cover"
            onError={() => setFailed(true)}
          />
        ) : (
          // The initials make room for the plate.
          <span className={cn(network && "pr-0.5")}>{initials(name)}</span>
        )}
      </span>
      {network && (
        <span className="absolute -right-2.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-sm bg-background text-foreground">
          <NetworkMark network={network} className="size-3" />
        </span>
      )}
    </span>
  );
}
