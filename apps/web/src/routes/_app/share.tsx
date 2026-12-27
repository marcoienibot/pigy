import { formatDuration, uuidv7 } from "@pigy/core";
import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Page } from "@/components/page";
import { Button } from "@/components/ui/button";
import { keepOnDeviceOnce } from "@/lib/device-storage";
import { beginWith, focusWhenOpened } from "@/lib/drafts";
import { lastAccounts } from "@/lib/last-accounts";
import { attachCheckedFile, checkFiles, uploadsFor } from "@/lib/media";
import {
  dropShared,
  forgetFiles,
  keptShared,
  type SharedMedia,
  sharedFiles,
  sharedFrom,
  sharedMedia,
  sharedText,
  sharesSomething,
  showingFiles,
  textLeftOut,
} from "@/lib/share";
import { environmentLabels } from "@/lib/workspace";
import {
  useMutate,
  useSyncedNow,
  useSyncState,
  useTogether,
} from "@/sync/react";

/**
 * Where what another app shares to pigy arrives: the share target of the
 * manifest, `apps/web/public/manifest.webmanifest`. The system posts what
 * was shared to `/share`, the service worker keeps the files of it on the
 * device and sends the browser on to `/share?title=…&text=…&url=…&files=…`,
 * sw/shares.ts, and this screen shows what came and asks what to do with
 * it.
 *
 * Nothing is stored before the person says so. The address is one that
 * any website can send a browser to, with a text of its choosing, and a
 * form that any website can post: a draft that was made by the visit
 * alone would be written into the workspace, and synced to every device,
 * by whoever made the link. So what came is shown, as text and as
 * pictures or video details, and "Save as draft" makes the draft: a
 * change like any other, made on the device, also without a connection.
 * The files are uploaded then, as the editor uploads them.
 *
 * It is under the route that needs a session, so somebody who is signed
 * out signs in first and is brought back here. What was shared waits in
 * the tab meanwhile and not in the address that the sign-in comes back
 * to, which the server does not keep at any length: `keepShared` of
 * lib/share.ts. The files wait where the service worker keeps them, for
 * an hour, and are the person's whom this screen first shows them to:
 * `sharedFiles`. The address is a path of the app's own, and not one of
 * the Worker's: the service worker answers it with the app shell.
 */
export const Route = createFileRoute("/_app/share")({
  component: Share,
});

function Share() {
  const { workspace, me, store } = Route.useRouteContext();
  const navigate = useNavigate();
  const mutate = useMutate();
  const together = useTogether();
  const tablesNow = useSyncedNow();
  const { unsaved } = useSyncState();
  // From the address as the browser has it: see `sharedFrom`. Read once,
  // when the screen is made, which it is anew in the other workspace when
  // the person changes to that one: the address stays as it is then.
  const [shared] = useState(() => {
    const fromAddress = sharedFrom(window.location.search);
    if (!sharesSomething(fromAddress)) {
      // What was shared before the sign-in, which the tab has kept. It
      // stays kept until the person has decided, so that a reload and a
      // change of workspace show it again, as they do for an address.
      return sharedFrom(keptShared());
    }
    // A share that has come since takes the place of one that was kept.
    // Its own files stay: the screen is made anew for the other
    // workspace with the same address.
    dropShared(fromAddress.files);
    return fromAddress;
  });
  const text = sharedText(shared);
  const leftOut = textLeftOut(shared);
  // The attachments, once the files that the service worker kept have been
  // read. None to wait for in a share without files.
  const [loaded] = useState(() =>
    shared.files === undefined
      ? Promise.resolve<SharedMedia>({ files: [], notes: [] })
      : sharedFiles(shared.files, me.user.id).then((share) =>
          sharedMedia(share, checkFiles),
        ),
  );
  const [media, setMedia] = useState<SharedMedia | undefined>();
  const [saving, setSaving] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  useEffect(() => {
    showingFiles(shared.files);
    let current = true;
    void loaded.then((read) => {
      if (current) setMedia(read);
    });
    return () => {
      current = false;
      transfer.current?.abort();
    };
  }, [loaded, shared.files]);

  // Nothing was shared: an address that somebody typed, or a share of
  // nothing.
  if (!sharesSomething(shared)) return <Navigate to="/" replace />;
  const files = media?.files ?? [];
  // A decision about files waits until the person can see what was
  // accepted. Never queue a save that could outlive a later Discard.
  const canSave =
    !saving &&
    (shared.files === undefined || media !== undefined) &&
    (text !== "" || files.length > 0);

  const save = async () => {
    if (!canSave || transfer.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setSaving(true);
    setStorageFailed(false);
    const pending = files.map((item) => ({
      ...item,
      mediaId: uuidv7(new Date()),
    }));
    if (pending.length) {
      // Do not discard the only copy on the device if the upload
      // store cannot accept it. A reload can then retry this share.
      try {
        await uploadsFor(me.user.id).keepShared(
          workspace.id,
          pending,
          controller.signal,
        );
      } catch {
        if (!controller.signal.aborted) {
          transfer.current = null;
          setStorageFailed(true);
          setSaving(false);
        }
        return;
      }
      if (controller.signal.aborted) return;
    }
    const id = uuidv7(new Date());
    const partId = uuidv7(new Date());
    together(() => {
      mutate("post.create", { id, partId, text });
      beginWith(
        mutate,
        id,
        lastAccounts(workspace.id, tablesNow().channel, Date.now()),
      );
      for (const file of pending) {
        attachCheckedFile(file, partId, file.mediaId, mutate);
      }
    });
    // Files and draft live in separate databases. Keep the original
    // share while the workspace retries a failed write, even offline.
    // Leaving the screen must not redirect a different workspace.
    await store.whenStored();
    if (controller.signal.aborted) return;
    if (shared.files !== undefined) await forgetFiles(shared.files);
    if (controller.signal.aborted) return;
    dropShared();
    keepOnDeviceOnce();
    // The button that had the keyboard goes with this screen.
    focusWhenOpened(id);
    // In the place of this address, so that going back does not offer
    // the same thing again.
    void navigate({ to: "/", search: { draft: id }, replace: true });
  };

  return (
    <Page title="Shared to pigy">
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        <p className="text-muted-foreground">
          This was shared to pigy. It is not saved yet.
        </p>
        {text === "" ? null : (
          // As text: nothing in it is a link or anything else to press.
          <blockquote
            aria-label="What was shared"
            dir="auto"
            className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/30 px-3 py-2"
          >
            {text}
          </blockquote>
        )}
        {leftOut && (
          <p
            id="share-left-out"
            className="flex items-start gap-1.5 text-sm text-amber-700 dark:text-amber-400"
          >
            <TriangleAlert
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0"
            />
            <span className="min-w-0">{leftOut}</span>
          </p>
        )}
        {shared.files === undefined ? null : (
          <SharedAttachments media={media} />
        )}
        {saving && unsaved > 0 && (
          <p role="alert" className="text-sm text-destructive">
            The draft could not be saved on this device. Free up space and pigy
            will try again automatically.
          </p>
        )}
        {storageFailed && (
          <p role="alert" className="text-sm text-destructive">
            The files could not be saved. Free up space on this device and try
            again.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {/* Enter saves a text share immediately. */}
          <Button
            autoFocus
            // The button has the keyboard first: what it does not save is
            // said with it.
            aria-describedby={leftOut ? "share-left-out" : undefined}
            disabled={!canSave}
            onClick={() => void save()}
          >
            Save as draft
          </Button>
          <Button
            variant="outline"
            disabled={saving}
            onClick={() => {
              dropShared();
              void navigate({ to: "/", replace: true });
            }}
          >
            Discard
          </Button>
          <span className="text-muted-foreground text-xs">
            The draft is saved in {environmentLabels[workspace.environment]}.
          </span>
        </div>
      </div>
    </Page>
  );
}

/** Show video details without asking a player to open an unsolicited file. */
function SharedAttachments({ media }: { media: SharedMedia | undefined }) {
  // Addresses of the files, which the page holds: no request is made.
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    const made = (media?.files ?? []).flatMap(({ file, facts }) =>
      "duration" in facts ? [] : [URL.createObjectURL(file)],
    );
    setUrls(made);
    return () => {
      for (const url of made) URL.revokeObjectURL(url);
    };
  }, [media]);
  if (!media) {
    return <p className="text-muted-foreground text-sm">Reading the files…</p>;
  }
  const first = media.files[0];
  return (
    <>
      {first && "duration" in first.facts && (
        <fieldset
          aria-label="Video that was shared"
          className="rounded-lg border p-3"
        >
          <p className="break-all font-medium">{first.file.name || "Video"}</p>
          <p className="text-muted-foreground text-sm tabular-nums">
            {first.facts.type === "video/mp4" ? "MP4" : "QuickTime"} ·{" "}
            {formatDuration(first.facts.duration)} · {first.facts.width} ×{" "}
            {first.facts.height} · {first.facts.size.toLocaleString()} bytes
          </p>
        </fieldset>
      )}
      {urls.length === 0 ? null : (
        <ul
          aria-label="Images that were shared"
          className="grid grid-cols-2 gap-2 sm:grid-cols-4"
        >
          {urls.map((url, index) => (
            <li key={url}>
              <img
                src={url}
                alt={`Shared ${index + 1} of ${urls.length}`}
                className="aspect-square w-full rounded-lg border object-cover"
              />
            </li>
          ))}
        </ul>
      )}
      {media.notes.map((note) => (
        <p key={note} className="text-muted-foreground text-sm">
          {note}
        </p>
      ))}
    </>
  );
}
