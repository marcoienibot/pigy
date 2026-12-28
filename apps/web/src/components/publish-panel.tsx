import { isAsSeenIn, type Seen, seenIn, uuidv7 } from "@pigy/core";
import { Link, useNavigate, useRouteContext } from "@tanstack/react-router";
import {
  CalendarClock,
  Check,
  ChevronDown,
  Info,
  ListPlus,
  PenLine,
  Send,
  TriangleAlert,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Avatar } from "@/components/avatar";
import { useUploads } from "@/components/part-images";
import { ScheduleDialog } from "@/components/schedule-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { readAlike } from "@/lib/channels";
import { type Draft, restoreOwnText } from "@/lib/drafts";
import { offerEditorCommands } from "@/lib/editor-commands";
import { installOfferOnce } from "@/lib/install";
import {
  dialogIsOpen,
  isBusy,
  modKey,
  takeFocus,
  useKeyDown,
  withMod,
} from "@/lib/keyboard";
import { noteLastAccounts } from "@/lib/last-accounts";
import { selectPartImages } from "@/lib/media";
import { refusedChange } from "@/lib/mutations";
import { accountOn, connectableNetworks, networkInfo } from "@/lib/networks";
import { undoMs } from "@/lib/notices";
import {
  audienceOf,
  blockedReason,
  type Choice,
  type Composer,
  ownTextsOf,
  selectOwnTexts,
} from "@/lib/publish";
import {
  claimTimeZone,
  meantFor,
  noRoom,
  selectSchedule,
  whenInNotice,
} from "@/lib/queue";
import { useNow } from "@/lib/time";
import { cn } from "@/lib/utils";
import {
  dayMeantFor,
  putBackInQueue,
  type WasScheduled,
  wasScheduled,
  wasWords,
  watchWasScheduled,
} from "@/lib/was-scheduled";
import {
  useMutate,
  useSynced,
  useSyncedNow,
  useSyncState,
  useTogether,
} from "@/sync/react";

/**
 * Where a draft goes, and when: "Publish now", "Schedule…" and "Add to
 * queue", under the text of the editor.
 *
 * The channels are chosen with mutators, like every change of a draft, so
 * the choice is saved at once and syncs. What a chosen account would
 * refuse in the text that it gets, the post's or its own, is said next to
 * the choice, part by part, and the post cannot be published while there
 * is any: `validateContent`, which the server checks with too. `composer`
 * has it, from the editor, which counts by the same.
 *
 * Publishing is a mutation like the others: it is made on this device at
 * once, and reaches the server when the device does. Offline, the panel
 * says so, and so does the notice after it.
 *
 * So are scheduling and queueing, and what keeps a draft from being
 * published keeps it from both: the same check, which the server makes
 * again when the time of the post has come. A post that is scheduled
 * leaves the drafts for the Queue screen, and is edited by taking it
 * back. The panel of such a draft says when it was to go out, and puts it
 * back there with one press. The one of a draft that was begun for a day of
 * the calendar says the day, and "Schedule…" begins with it.
 */
export function PublishPanel({
  draft,
  composer,
  onPublished,
}: {
  draft: Draft;
  /** What `compose` makes of the draft and the channels of the workspace. */
  composer: Composer;
  /**
   * The draft has been published or scheduled, and is a draft no more.
   */
  onPublished: () => void;
}) {
  const { workspace } = useRouteContext({ from: "/_app" });
  const sandbox = workspace.environment === "sandbox";
  const mutate = useMutate();
  const together = useTogether();
  const tablesNow = useSyncedNow();
  const navigate = useNavigate();
  const offline = useSyncState().connection === "offline";
  const { choices, blocked } = composer;
  const goesTo = choices.filter(({ chosen }) => chosen);
  // An upload can lose its connection while sync still has one.
  const uploads = useUploads();
  const waiting = useSyncExternalStore(uploads.subscribe, () =>
    composer.uploading.some((id) => {
      const file = tablesNow().part_media.get(id);
      return file && uploads.progress(file.mediaId)?.waiting === "connection";
    }),
  );
  const reason = blockedReason(
    composer,
    draft.parts.length,
    offline || waiting,
  );
  const id = useId();
  const noteId = (channelId: string) => `${id}-${channelId}`;
  const [network] = connectableNetworks;
  /** The choices of this draft, to find the button of one of them in. */
  const chips = useRef<HTMLDivElement>(null);
  const schedule = useSynced(selectSchedule);
  /**
   * While the dialog asks for a time: what the person saw when they opened
   * it. What another device does meanwhile is behind it.
   */
  const [scheduling, setScheduling] = useState<Seen | null>(null);
  /** The same for the menu with more ways to queue, once it was opened. */
  const [queueing, setQueueing] = useState<Seen>();
  const now = useNow();
  // What the draft was before it was taken out of the queue to be edited,
  // read once: the panel is made anew for every draft.
  // The day that it was begun for in the calendar is read in the same way.
  const read = () => ({
    was: wasScheduled(workspace.id, draft.id),
    day: dayMeantFor(workspace.id, draft.id),
  });
  const [{ was, day }, setNoted] = useState(read);
  // And again when "New draft" takes up the open draft, which is empty,
  // here or in another tab.
  const readAgain = useEffectEvent(() => setNoted(read()));
  useEffect(() => watchWasScheduled(() => readAgain()), []);
  const wasDue = was?.mode === "custom" ? was.dueAt : null;
  const meant = day === null ? null : meantFor(day, now, schedule);

  const toggle = ({ channel, chosen }: Choice) => {
    if (!chosen) {
      mutate("target.add", {
        id: uuidv7(new Date()),
        postId: draft.id,
        channelId: channel.id,
      });
      return;
    }
    // The text that was written for the account goes with the choice:
    // read before it does.
    const before = tablesNow();
    const own = ownTextsOf(selectOwnTexts(before), draft.id).get(channel.id);
    // And its images, which come back with it.
    const images = selectPartImages(before);
    mutate("target.remove", { postId: draft.id, channelId: channel.id });
    if (!own) return;
    // One press must not cost a text that somebody wrote. The notice is
    // of this workspace, and leaves with it.
    toast(`${channel.handle} left out, and its own text with it`, {
      duration: undoMs,
      action: {
        label: "Undo",
        onClick: () => {
          const tables = tablesNow();
          // Only into the draft, if it still is one, and for an account
          // that is still connected: the server would refuse the rest.
          if (
            tables.post.get(draft.id)?.status !== "draft" ||
            !tables.channel.has(channel.id)
          ) {
            return;
          }
          const chip = chips.current?.querySelector<HTMLElement>(
            `[data-channel="${channel.id}"]`,
          );
          // The account was chosen again since, and given a text anew:
          // that text stays, and nothing of the earlier one is put into
          // it. The server would do the same, and tell nobody.
          if (ownTextsOf(selectOwnTexts(tables), draft.id).has(channel.id)) {
            toast(`${channel.handle} has a text of its own again`, {
              description: "The text that it had before was not brought back.",
            });
            takeFocus(chip);
            return;
          }
          together(() => {
            mutate("target.add", {
              id: uuidv7(new Date()),
              postId: draft.id,
              channelId: channel.id,
            });
            // All of the text, also where it has grown longer than one
            // step carries.
            restoreOwnText(mutate, draft.id, channel.id, own, images);
          });
          // The notice leaves the page with the press, and the keyboard
          // would be left on the page, where its keys are shortcuts: it
          // goes back to the choice that was taken back, if the draft is
          // still the one that is open.
          takeFocus(chip);
        },
      },
    });
  };

  /** The draft as it is on screen, which is what is to go out. */
  const seen = () => seenIn(tablesNow(), draft.id);

  /** The person has sent the draft on its way, now or for later. */
  const sent = () => {
    noteLastAccounts(
      workspace.id,
      goesTo.map(({ channel }) => channel.id),
    );
    onPublished();
  };

  const publish = () => {
    if (blocked) return;
    mutate("post.publish", { id: draft.id, seen: seen() });
    const audience = audienceOf(choices);
    // A notice of this workspace: it leaves with it, and so does what it
    // offers, which leads to the post in this workspace.
    toast(
      offline
        ? `Publishing to ${audience} when this device is back online`
        : `Publishing to ${audience}`,
      {
        // By which it goes if the server refuses: see `Rejections`.
        id: draft.id,
        // Said also when there is none, or the one of the notice before
        // stays, as that the queue is paused.
        description: offline
          ? "The post waits on this device, and goes out once pigy can reach its server."
          : undefined,
        action: {
          label: "View",
          onClick: () =>
            void navigate({ to: "/sent", search: { post: draft.id } }),
        },
      },
    );
    // On a phone, in a browser, the one time that pigy brings installing
    // up by itself: PLAN.md section 13.
    const offered = installOfferOnce();
    if (offered) {
      toast("Install pigy on this phone", {
        description:
          "It opens like an app, also without a connection, and can tell you when a post could not be sent.",
        // Longer than a notice that only says something: it is read,
        // weighed and reached.
        duration: 20_000,
        action: offered.install
          ? { label: "Install", onClick: offered.install }
          : {
              label: "How",
              onClick: () => void navigate({ to: "/settings" }),
            },
      });
    }
    sent();
  };

  /** A notice of this workspace that leads to the post on the Queue screen. */
  const queueNotice = (message: string, description: string | undefined) =>
    toast(message, {
      id: draft.id,
      description,
      action: {
        label: "View",
        onClick: () =>
          void navigate({ to: "/queue", search: { post: draft.id } }),
      },
    });

  /** Whether the draft cannot be scheduled for want of room, and says so. */
  const isFull = (name: "post.schedule" | "post.enqueue") => {
    const why = noRoom(tablesNow());
    if (why !== null) {
      toast.error(refusedChange(name), { id: "no-room", description: why });
    }
    return why !== null;
  };

  /**
   * Whether another device has changed the draft, perhaps to one that
   * cannot go out, behind the dialog, the menu or the command palette that
   * was opened on what was `seen`, and says so. The server would refuse
   * it, which may be hours away, and the draft is here to be looked at.
   */
  const isChanged = (name: "post.schedule" | "post.enqueue", seen: Seen) => {
    const changed =
      blocked !== null || !isAsSeenIn(tablesNow(), draft.id, seen);
    if (changed) {
      toast.error(refusedChange(name), {
        id: "draft-changed",
        description:
          "It was changed elsewhere meanwhile. Look at it once more, then try again.",
      });
    }
    return changed;
  };

  const scheduleFor = (dueAt: number, as: Seen) => {
    if (isChanged("post.schedule", as) || isFull("post.schedule")) return;
    claimTimeZone(mutate, tablesNow());
    mutate("post.schedule", { id: draft.id, dueAt, seen: as });
    queueNotice(
      // With the zone, where it is not this device's: the drafts have
      // no line that says whose clocks the times of the workspace are on.
      `Scheduled for ${whenInNotice(dueAt, Date.now(), schedule)}`,
      offline
        ? "The post is scheduled on this device, and on the server once pigy can reach it."
        : undefined,
    );
    sent();
  };

  /**
   * Adds the draft to the queue: at its end, at its front with `first`,
   * or where it was, `again`.
   */
  const enqueue = (first: boolean, as = seen(), again?: WasScheduled) => {
    if (isChanged("post.enqueue", as) || isFull("post.enqueue")) return;
    claimTimeZone(mutate, tablesNow());
    if (again) putBackInQueue(mutate, draft.id, again, tablesNow());
    else mutate("post.enqueue", { id: draft.id, first, seen: as });
    // What the mutator gave it: the change is in the local copy at once,
    // and with it the zone that the workspace may just have taken.
    const tables = tablesNow();
    const time = tables.post.get(draft.id)?.dueAt ?? null;
    const where = again
      ? "Back in the queue"
      : first
        ? "Next in the queue"
        : "Added to the queue";
    if (time !== null) {
      queueNotice(
        `${where}: ${whenInNotice(time, Date.now(), selectSchedule(tables))}`,
        undefined,
      );
    } else if (schedule.paused) {
      queueNotice(where, "The queue is paused: nothing of it goes out.");
    } else {
      toast(where, {
        id: draft.id,
        description:
          "The queue has no posting times yet, so the post has no time.",
        action: {
          label: "Set posting times",
          onClick: () => void navigate({ to: "/settings/schedule" }),
        },
      });
    }
    sent();
  };

  /** Puts the draft back to when it was to go out. */
  const putBack = () => {
    if (!was) return;
    if (was.mode === "queue") {
      enqueue(false, seen(), was);
    } else if (was.dueAt !== null && was.dueAt > Date.now()) {
      scheduleFor(was.dueAt, seen());
    } else {
      setScheduling(seen());
    }
  };

  // What the command palette offers for this draft, while it can go out.
  const commands = useEffectEvent(() => ({
    seen,
    schedule: (as: Seen) => {
      if (!isChanged("post.schedule", as)) setScheduling(as);
    },
    enqueue: (as: Seen) => enqueue(false, as),
    shareNext: (as: Seen) => enqueue(true, as),
  }));
  const ready = blocked === null;
  useEffect(() => {
    if (!ready) return;
    offerEditorCommands({
      seen: () => commands().seen(),
      schedule: (seen) => commands().schedule(seen),
      enqueue: (seen) => commands().enqueue(seen),
      shareNext: (seen) => commands().shareNext(seen),
    });
    return () => offerEditorCommands(null);
  }, [ready]);

  useKeyDown((event) => {
    if (!withMod(event)) return;
    // Schedule: with Shift and S, from wherever the publish key works.
    const toSchedule = event.shiftKey && event.key.toLowerCase() === "s";
    if (!toSchedule && event.key !== "Enter") return;
    // Not a key that somebody else has taken, or one that ends the
    // composition of a character, for which Safari says 229 and nothing
    // else, as in the fields of the parts.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
      return;
    }
    // With Shift, Enter adds a part to the text.
    if (event.shiftKey && !toSchedule) return;
    // From the text of the draft, where the person is when they are done
    // with it, and from the page. Not from what a key press is meant for
    // otherwise: a menu, which Enter chooses in, a dialog, another field.
    const fromText =
      event.target instanceof HTMLTextAreaElement &&
      event.target.dataset.part !== undefined &&
      !dialogIsOpen();
    if (!fromText && isBusy(event)) return;
    // The keyboard can be on the row of another draft than the open one:
    // Tab moves it there and opens nothing. Which of the two is meant,
    // nobody can tell, and what is sent cannot be taken back: neither is.
    // Also while the key is held, or the browser would open the row, which
    // is a link, in a new tab.
    const row = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-draft]",
    );
    if (row && row.dataset.draft !== draft.id) {
      event.preventDefault();
      toast(
        `Nothing was ${toSchedule ? "scheduled" : event.altKey ? "queued" : "published"}`,
        {
          // One notice, however often the key is pressed.
          id: "draft-not-open",
          description:
            "The keyboard is on a draft that is not open. Press Enter to open it first.",
        },
      );
      return;
    }
    // Not one that is held down.
    if (event.repeat) return;
    event.preventDefault();
    if (blocked) return;
    if (toSchedule) {
      setScheduling(seen());
    } else if (event.altKey) {
      enqueue(false);
    } else {
      publish();
    }
  });

  // The notes that go with the choice: what keeps an account from taking
  // the post.
  const notes = choices.filter((choice) => choice.troubled);
  // What a network without threads makes of one, said in advance.
  const joined = choices.filter((choice) => choice.joined);
  const alike = readAlike(choices.map(({ channel }) => channel));

  return (
    <section
      aria-label="Publish"
      className="@container relative flex max-h-1/2 shrink-0 flex-col gap-2 overflow-y-auto border-t py-3"
    >
      {/* What there is to say can be long, and scrolls where the window is
          low, over the buttons, which stay in sight. It keeps the height of
          a row of accounts, and on a phone with two rows most of the
          second, which is cut then and says that there is more, or a
          handle of three lines. Where the buttons leave less, as with a
          large text, all of the panel scrolls. */}
      <div
        className={cn(
          "relative flex min-h-9 flex-col gap-2 overflow-y-auto px-4 md:px-6",
          choices.length > 2 && "max-md:min-h-15",
          choices.length > 1 && "@max-[21.75rem]:min-h-18",
        )}
      >
        {goesTo.length > 0 && (
          // For the first field of the editor, which is described by it: a
          // new draft begins with accounts, and the keys that publish it are
          // pressed in the text, before a screen reader gets to the choice.
          <p id={`${draft.id}-goes`} hidden>
            The post goes to{" "}
            {new Intl.ListFormat("en").format(
              goesTo.map(({ channel }) => accountOn(channel)),
            )}
            .
          </p>
        )}
        {was && (
          <div className="flex items-center justify-between gap-3">
            <p
              // The first field of the editor is described by it as well.
              id={`${draft.id}-was`}
              className="flex min-w-0 items-start gap-1.5 text-xs"
            >
              <CalendarClock
                aria-hidden="true"
                className="mt-px size-3.5 shrink-0"
              />
              <span className="min-w-0">
                {wasWords(was, now, schedule)}{" "}
                <span className="text-muted-foreground">
                  As a draft it does not go out.
                </span>
              </span>
            </p>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              aria-describedby={`${draft.id}-was`}
              disabled={blocked !== null}
              onClick={putBack}
            >
              {wasDue !== null && wasDue <= now
                ? "Schedule again…"
                : "Put back"}
            </Button>
          </div>
        )}

        {meant && (
          <p
            id={`${draft.id}-was`}
            className="flex items-start gap-1.5 text-xs"
          >
            <CalendarClock
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0"
            />
            <span className="min-w-0">
              Meant for {meant.name}.
              {meant.time !== null && (
                <span className="text-muted-foreground">
                  {" "}
                  “Schedule…” begins with that day.
                </span>
              )}
            </span>
          </p>
        )}

        {choices.length === 0 ? (
          <p className="text-muted-foreground">
            {sandbox
              ? "Connect a simulated account to publish this draft to."
              : "Connect an account to publish this draft to."}{" "}
            {network && (
              <Link
                to="/channels"
                search={{ add: network }}
                className="font-medium text-foreground underline underline-offset-4"
              >
                Connect {sandbox ? "a simulated" : "an"} account
              </Link>
            )}
          </p>
        ) : (
          <fieldset className="min-w-0">
            <legend className="mb-1.5 text-xs text-muted-foreground [@media(max-height:36rem)]:sr-only">
              Publish to
            </legend>
            {/* On a phone in two columns, whatever the length of a handle:
                every account is in sight, and the text above keeps its
                room. In one, and each in full, where the text is so large
                that two would show too little of a handle: see
                `shownOfCut` of lib/channels.ts. */}
            <div
              ref={chips}
              className="grid grid-cols-1 items-center gap-1.5 py-0.5 @min-[21.75rem]:grid-cols-2 md:flex md:flex-wrap"
            >
              {choices.map((choice) => (
                <ChannelChip
                  key={choice.channel.id}
                  choice={choice}
                  inFull={alike.has(choice.channel.id)}
                  describedBy={
                    choice.troubled ? noteId(choice.channel.id) : undefined
                  }
                  onToggle={() => toggle(choice)}
                />
              ))}
            </div>
          </fieldset>
        )}

        {notes.length > 0 && (
          <ul className="flex flex-col gap-1 text-xs">
            {notes.map(({ channel, needsReconnect, refuses }) => (
              <li
                key={channel.id}
                id={noteId(channel.id)}
                className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400"
              >
                <TriangleAlert
                  aria-hidden="true"
                  className="mt-px size-3.5 shrink-0"
                />
                <span className="min-w-0">
                  {needsReconnect ? (
                    <>
                      {channel.handle} has to be connected again before pigy can
                      post to it.{" "}
                      <Link
                        to="/channels"
                        search={{ reconnect: channel.id }}
                        className="font-medium underline underline-offset-4"
                      >
                        Reconnect {channel.handle}
                      </Link>
                    </>
                  ) : (
                    <>
                      {networkInfo[channel.network].label} would refuse this for{" "}
                      {channel.handle}: {refuses.join(" ")}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}

        {joined.length > 0 && (
          <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
            {joined.map(({ channel }) => (
              <li key={channel.id} className="flex items-start gap-1.5">
                <Info aria-hidden="true" className="mt-px size-3.5 shrink-0" />
                <span className="min-w-0">
                  {networkInfo[channel.network].label} has no threads:{" "}
                  {channel.handle} gets the parts as one post, with an empty
                  line between them.
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 px-4 md:px-6">
        <p
          role="status"
          // It takes no place in the row of the buttons while it is empty,
          // and stays on the page for a screen reader to hear of a change.
          className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground empty:absolute"
        >
          {blocked && blocked !== "no-channels"
            ? reason
            : offline
              ? "You are offline. What you publish now goes out when this device is back online."
              : null}
        </p>
        {/* In one row on a phone, which has no room for their icons. */}
        <div className="flex flex-wrap items-center justify-end gap-1.5 md:gap-2">
          <div className="flex items-center gap-px">
            <Button
              variant="outline"
              className="rounded-r-none max-md:px-2"
              disabled={blocked !== null}
              title={`Add to queue (${modKey}+Alt+Enter)`}
              onClick={() => enqueue(false)}
            >
              <ListPlus aria-hidden="true" className="max-md:hidden" />
              Add to queue
            </Button>
            <DropdownMenu
              onOpenChange={(open) => {
                if (open) setQueueing(seen());
              }}
            >
              <DropdownMenuTrigger
                aria-label="More ways to queue"
                disabled={blocked !== null}
                className={cn(
                  buttonVariants({ variant: "outline", size: "icon" }),
                  "rounded-l-none",
                )}
              >
                <ChevronDown aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuItem onClick={() => enqueue(true, queueing)}>
                  <span>
                    Share next
                    <span className="block text-xs text-muted-foreground">
                      First in the queue: the others move back by one.
                    </span>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <Button
            variant="outline"
            className="max-md:px-2"
            disabled={blocked !== null}
            onClick={() => setScheduling(seen())}
          >
            <CalendarClock aria-hidden="true" className="max-md:hidden" />
            Schedule…
            <span className="hidden items-center gap-0.5 md:inline-flex">
              <Kbd>{modKey}</Kbd>
              <Kbd>⇧</Kbd>
              <Kbd>S</Kbd>
            </span>
          </Button>
          <Button
            className="max-md:px-2"
            disabled={blocked !== null}
            onClick={publish}
          >
            <Send aria-hidden="true" className="max-md:hidden" />
            Publish now
            <span className="hidden items-center gap-0.5 md:inline-flex">
              <Kbd>{modKey}</Kbd>
              <Kbd>↵</Kbd>
            </span>
          </Button>
        </div>
      </div>
      <ScheduleDialog
        open={scheduling !== null}
        onOpenChange={(open) => {
          if (!open) setScheduling(null);
        }}
        title="Schedule this post"
        schedule={schedule}
        initial={wasDue ?? meant?.time ?? null}
        onSchedule={(dueAt) => {
          if (scheduling) scheduleFor(dueAt, scheduling);
        }}
        // Another device may have disconnected the account meanwhile, which
        // disables the button, or removed the part that had the keyboard.
        otherwiseFocus={() => document.querySelector("textarea[data-part]")}
      />
    </section>
  );
}

/**
 * A channel to choose or leave out: a button that is pressed when the
 * draft goes there. One that needs connecting again cannot be chosen, and
 * one that was chosen before can only be left out.
 */
function ChannelChip({
  choice,
  inFull,
  describedBy,
  onToggle,
}: {
  choice: Choice;
  /** Whether its handle cannot be cut: another would read like it. */
  inFull: boolean;
  /** The ID of the note that says what is wrong with the channel. */
  describedBy: string | undefined;
  onToggle: () => void;
}) {
  const { channel, chosen, own, needsReconnect, troubled } = choice;
  return (
    <button
      type="button"
      data-channel={channel.id}
      aria-pressed={chosen}
      aria-describedby={describedBy}
      disabled={needsReconnect && !chosen}
      onClick={onToggle}
      className={cn(
        "inline-flex min-h-8 max-w-full min-w-0 items-center gap-1.5 rounded-2xl border py-0.5 pr-3 pl-1 text-sm outline-none",
        // One that has a row to itself is as long as its handle.
        inFull
          ? "max-md:col-span-full max-md:justify-self-start"
          : "max-md:last:odd:col-span-full max-md:last:odd:justify-self-start",
        "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
        "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent",
        chosen
          ? "border-primary bg-primary/10 font-medium"
          : "text-muted-foreground",
        troubled && "border-amber-500/70",
      )}
    >
      <Avatar
        name={channel.name}
        src={channel.avatarUrl}
        network={channel.network}
        className="mr-1.5 size-6 text-[0.5625rem]"
      />
      <span
        dir="auto"
        className={cn(
          "min-w-0 max-md:flex-1 max-md:text-left max-md:text-[0.8rem]",
          inFull
            ? "text-left wrap-anywhere"
            : "@min-[21.75rem]:truncate @max-[21.75rem]:wrap-anywhere",
        )}
      >
        {channel.handle}
      </span>
      <span className="sr-only"> on {networkInfo[channel.network].label}</span>
      {own && (
        <>
          <PenLine aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only">, with a text of its own</span>
        </>
      )}
      {troubled ? (
        <TriangleAlert
          aria-hidden="true"
          className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400"
        />
      ) : (
        chosen && <Check aria-hidden="true" className="size-3.5 shrink-0" />
      )}
    </button>
  );
}
