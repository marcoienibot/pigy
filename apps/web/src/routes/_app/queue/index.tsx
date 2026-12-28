import { type Seen, seenIn } from "@pigy/core";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  CalendarClock,
  ChevronDown,
  ListPlus,
  MoreHorizontal,
  PenLine,
  Send,
  Trash2,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { Avatar } from "@/components/avatar";
import { EmptyState } from "@/components/page";
import { Versions } from "@/components/post-versions";
import { ScheduleDialog } from "@/components/schedule-dialog";
import { ShowMore } from "@/components/show-more";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { focusWhenOpened, useNewDraft } from "@/lib/drafts";
import { takeFocus, useShortcuts } from "@/lib/keyboard";
import { useLongList } from "@/lib/long-list";
import { networkInfo } from "@/lib/networks";
import { undoMs } from "@/lib/notices";
import { emptyPost } from "@/lib/post-name";
import {
  claimTimeZone,
  deleteForGood,
  elsewhere,
  type Moves,
  movesIn,
  putAside,
  type QueueItem,
  restore,
  type Schedule,
  selectQueue,
  selectSchedule,
  undoNotice,
  whenDue,
} from "@/lib/queue";
import { useNow } from "@/lib/time";
import { cn } from "@/lib/utils";
import { versionsLabel } from "@/lib/versions";
import { forgetWasScheduled, noteWasScheduled } from "@/lib/was-scheduled";
import { useMutate, useSynced, useSyncedNow, useSyncState } from "@/sync/react";

type QueueSearch = {
  /** The ID of a post to bring into view, such as one of the calendar. */
  post?: string;
};

export const Route = createFileRoute("/_app/queue/")({
  validateSearch: (search): QueueSearch =>
    typeof search.post === "string" ? { post: search.post } : {},
  component: QueueList,
});

/**
 * Takes the keyboard to the row of a post in the list that is on the page,
 * for what outlives the list that made it: the Undo of a notice, which can
 * be pressed after the person has left the Queue, and has come back.
 */
let toRowOfList: ((id: string) => void) | undefined;

const titleOf = ({ title }: Pick<QueueItem, "title">) => title || emptyPost;

/**
 * The scheduled posts, soonest first: those with a time that somebody
 * chose and those of the queue together, each with its text, where it
 * goes and when, and what can be done with it. Everything is a mutation,
 * made on this device at once: nothing here waits for the server.
 */
function QueueList() {
  const { post: wanted } = Route.useSearch();
  const { workspace } = Route.useRouteContext();
  const items = useSynced(selectQueue);
  const schedule = useSynced(selectSchedule);
  const now = useNow();
  const mutate = useMutate();
  const tablesNow = useSyncedNow();
  const navigate = Route.useNavigate();
  const newDraft = useNewDraft();
  const offline = useSyncState().connection === "offline";
  const list = useRef<HTMLUListElement>(null);
  /**
   * The post that is given another time, while the dialog asks for it, as
   * it was when the dialog was opened: the list is behind it.
   */
  const [rescheduling, setRescheduling] = useState<
    (QueueItem & { seen: Seen }) | null
  >(null);
  /** Its ID, also once the dialog is closed. */
  const rescheduled = useRef<string>(null);
  const reschedule = (item: QueueItem) => {
    rescheduled.current = item.id;
    setRescheduling({ ...item, seen: seen(item.id) });
  };
  const long = useLongList(items, wanted);
  // Where each post of the queue can move, worked out once for the list.
  const moves = useMemo(() => movesIn(items), [items]);

  // The post that the address names is brought into view and given the
  // focus, once, as on the Sent screen: the person came here for it. And
  // again when the address has named another post since, or none.
  const found = items.some(({ id }) => id === wanted);
  const [shown, setShown] = useState<string>();
  const [handled, setHandled] = useState(false);
  useEffect(() => {
    if (found || shown !== wanted) setHandled(false);
    if (shown === wanted) return;
    setShown(found ? wanted : undefined);
    if (!found) return;
    const row = list.current?.querySelector<HTMLElement>(
      `[data-post="${wanted}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
    // Also from the "View" of a notice.
    takeFocus(row);
  }, [wanted, found, shown]);
  // One that is not here, or not any more: this device can have been
  // behind when the address was opened. What the person does with it on
  // this screen needs no word about it, until it is there again or the
  // address is opened anew.
  const away = wanted && !found && !handled && <Away id={wanted} />;
  const handle = (id: string) => {
    if (id === wanted) setHandled(true);
  };

  const rowOf = (id: string) =>
    list.current?.querySelector<HTMLElement>(`[data-post="${id}"]`);
  const focusRow = (id: string) => rowOf(id)?.focus();

  // A post that leaves the list takes the button that was pressed with
  // it. The keyboard goes on to the post next to it, or, after the last
  // one, to what the empty screen offers, and not to the page.
  const leaving = useRef<{ id: string; next: string | undefined }>(undefined);
  const writeButton = useRef<HTMLButtonElement>(null);
  /** `item` leaves the list by what the person has just asked for. */
  const leave = ({ id }: QueueItem) => {
    handle(id);
    const index = items.findIndex((item) => item.id === id);
    const next = (items[index + 1] ?? items[index - 1])?.id;
    if (next) long.reveal(next);
    leaving.current = { id, next };
  };
  useLayoutEffect(() => {
    const left = leaving.current;
    if (!left || items.some(({ id }) => id === left.id)) return;
    leaving.current = undefined;
    takeFocus((left.next && rowOf(left.next)) || writeButton.current);
  });
  // A post that comes back gets the keyboard, by the notice that can be
  // pressed when this list is gone, or another one is there.
  useLayoutEffect(() => {
    const toRow = (id: string) => {
      long.reveal(id);
      // It can have left the list meanwhile, by another device.
      const first = list.current?.querySelector<HTMLElement>("[data-post]");
      takeFocus(rowOf(id) ?? first ?? writeButton.current);
    };
    toRowOfList = toRow;
    return () => {
      if (toRowOfList === toRow) toRowOfList = undefined;
    };
  });
  /** The post whose row has the keyboard, if one has. */
  const focused = (event: KeyboardEvent) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-post]",
    );
    return items.find((item) => item.id === row?.dataset.post);
  };

  const edit = (item: QueueItem) => {
    // Only a draft is edited: the post leaves the queue for the drafts,
    // and is scheduled again from its editor, which says what it was and
    // offers to put it back.
    noteWasScheduled(workspace.id, item.id, tablesNow());
    handle(item.id);
    mutate("post.unschedule", { id: item.id });
    focusWhenOpened(item.id);
    void navigate({ to: "/", search: { draft: item.id } });
  };

  const backToDrafts = (item: QueueItem) => {
    // On purpose, so its editor offers nothing, also not what it was the
    // last time that it was edited.
    forgetWasScheduled(workspace.id, item.id);
    leave(item);
    mutate("post.unschedule", { id: item.id });
    toast("Back in the drafts", {
      action: {
        label: "Open",
        onClick: () => {
          focusWhenOpened(item.id);
          void navigate({ to: "/", search: { draft: item.id } });
        },
      },
    });
  };

  // A scheduled post cannot be edited, but another device can have taken it
  // back meanwhile, and be in the middle of a sentence.
  const seen = (id: string) => seenIn(tablesNow(), id);

  const sendNow = (item: QueueItem) => {
    leave(item);
    mutate("post.publish", { id: item.id, seen: seen(item.id) });
    toast(
      offline ? "Publishing when this device is back online" : "Publishing now",
      {
        id: item.id,
        // Not the one of a notice before, such as that the queue is paused.
        description: undefined,
        action: {
          label: "View",
          onClick: () =>
            void navigate({ to: "/sent", search: { post: item.id } }),
        },
      },
    );
  };

  const remove = (item: QueueItem) => {
    const { id } = item;
    // Put aside first: the post is gone from every screen and goes out
    // nowhere, and the Undo takes that back. It is deleted when the Undo
    // is no longer offered, and by the server a day later if this
    // window is gone before then.
    leave(item);
    putAside(mutate, id);
    let undone = false;
    const forGood = () => {
      if (!undone) deleteForGood(mutate, id);
    };
    toast("Scheduled post deleted", {
      duration: undoMs,
      onAutoClose: forGood,
      onDismiss: forGood,
      action: {
        label: "Undo",
        onClick: () => {
          undone = true;
          // Drawn at once: the post has a row again to go to, if it is
          // back in the queue.
          const back = flushSync(() => restore(mutate, tablesNow, id));
          const open = (label: string, to: "/" | "/sent") => ({
            label,
            onClick: () => {
              if (to === "/") {
                focusWhenOpened(id);
                void navigate({ to, search: { draft: id } });
              } else {
                void navigate({ to, search: { post: id } });
              }
            },
          });
          const said = undoNotice(back);
          if (!said) {
            toRowOfList?.(id);
            return;
          }
          toast(said.title, {
            description: said.description,
            ...(said.leadsTo && {
              action: open(
                said.leadsTo === "drafts" ? "Open" : "View",
                said.leadsTo === "drafts" ? "/" : "/sent",
              ),
            }),
          });
        },
      },
    });
  };

  useShortcuts((event) => {
    const key = event.key.toLowerCase();
    const item = focused(event);
    if (key === "j" || key === "k") {
      const index = item ? items.indexOf(item) : -1;
      const step = key === "j" ? 1 : -1;
      const next =
        items[
          index < 0 ? 0 : Math.min(items.length - 1, Math.max(0, index + step))
        ];
      if (!next) return;
      event.preventDefault();
      long.reveal(next.id);
      focusRow(next.id);
      return;
    }
    if (!item) return;
    if (key === "e") {
      event.preventDefault();
      edit(item);
    } else if (key === "s") {
      event.preventDefault();
      reschedule(item);
    }
  });

  const noSlots = schedule.slots.length === 0;
  const waiting = items.some((item) => item.mode === "queue");

  if (items.length === 0) {
    const empty = noSlots ? (
      <EmptyState
        title="Nothing scheduled"
        description="Set the times at which the queue posts, then add drafts to it. Or schedule a draft for a time of its own, from its editor."
      >
        <div className="flex flex-wrap justify-center gap-2">
          <Link
            to="/settings/schedule"
            className={buttonVariants({ variant: "default" })}
          >
            Set posting times
          </Link>
          <Button
            ref={writeButton}
            variant="outline"
            onClick={() => newDraft()}
          >
            Write a draft
          </Button>
        </div>
      </EmptyState>
    ) : (
      <EmptyState
        title="Nothing scheduled"
        description="Write a draft, choose where it goes, and press “Add to queue” or “Schedule…” under its text."
      >
        <Button ref={writeButton} onClick={() => newDraft()}>
          Write a draft
        </Button>
      </EmptyState>
    );
    return (
      <>
        {away}
        {empty}
      </>
    );
  }

  return (
    <>
      {away}
      {noSlots && waiting && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2"
        >
          <p className="min-w-0 flex-1 basis-56">
            <span className="font-medium">The queue has no posting times.</span>{" "}
            Its posts have no time, and go nowhere until it has some.
          </p>
          <Link
            to="/settings/schedule"
            className={buttonVariants({ size: "sm" })}
          >
            Set posting times
          </Link>
        </div>
      )}
      <ShowMore above list={long} what="scheduled posts" focus={focusRow} />
      <ul
        ref={list}
        aria-label="Scheduled posts"
        className="flex flex-col gap-3"
        // A row can move a long way, as when the queue is paused.
        {...long.keeps}
      >
        {long.shown.map((item, index) => (
          <QueueRow
            key={item.id}
            item={item}
            place={long.start + index + 1}
            total={items.length}
            schedule={schedule}
            now={now}
            moves={moves.get(item.id) ?? {}}
            wanted={item.id === wanted}
            onEdit={() => edit(item)}
            onReschedule={() => reschedule(item)}
            onSendNow={() => sendNow(item)}
            onBackToDrafts={() => backToDrafts(item)}
            onDelete={() => remove(item)}
            onMove={(afterId) => mutate("post.move", { id: item.id, afterId })}
            onEnqueue={() => {
              claimTimeZone(mutate, tablesNow());
              mutate("post.enqueue", {
                id: item.id,
                first: false,
                seen: seen(item.id),
              });
            }}
          />
        ))}
      </ul>
      <ShowMore list={long} what="scheduled posts" focus={focusRow} />
      <p className="mt-4 hidden flex-wrap items-center gap-1 text-xs text-muted-foreground md:flex">
        <Kbd>J</Kbd>
        <Kbd>K</Kbd>
        move between posts.
        <Kbd>E</Kbd>
        edits the post, <Kbd>S</Kbd> gives it another time.
      </p>
      <ScheduleDialog
        open={rescheduling !== null}
        onOpenChange={(open) => {
          if (!open) setRescheduling(null);
        }}
        title="Schedule for another time"
        schedule={schedule}
        initial={rescheduling?.dueAt ?? null}
        onSchedule={(dueAt) => {
          if (!rescheduling) return;
          claimTimeZone(mutate, tablesNow());
          const { id, seen } = rescheduling;
          mutate("post.schedule", { id, dueAt, seen });
        }}
        otherwiseFocus={() => {
          const id = rescheduled.current;
          // Once the row has moved to the place of its new time.
          if (id) queueMicrotask(() => toRowOfList?.(id));
          return false;
        }}
      />
    </>
  );
}

/** Says where the post `id` is, which the address names, and leads there. */
function Away({ id }: { id: string }) {
  const post = useSynced(useCallback((tables) => tables.post.get(id), [id]));
  const { words, leadsTo } = elsewhere(post);
  const link = "font-medium underline underline-offset-4";
  return (
    <p role="status" className="mb-4 rounded-lg border px-3 py-2">
      {words}{" "}
      {leadsTo === "drafts" && (
        <Link to="/" search={{ draft: id }} className={link}>
          Open the draft
        </Link>
      )}
      {leadsTo === "sent" && (
        <Link to="/sent" search={{ post: id }} className={link}>
          See it on the Sent screen
        </Link>
      )}
    </p>
  );
}

/** When a post goes out, in words. */
function timeWords(item: QueueItem, schedule: Schedule, now: number): string {
  if (item.dueAt !== null) return whenDue(item.dueAt, now, schedule.timeZone);
  return schedule.paused ? "Paused" : "No posting time";
}

function QueueRow({
  item,
  place,
  total,
  schedule,
  now,
  moves,
  wanted,
  onEdit,
  onReschedule,
  onSendNow,
  onBackToDrafts,
  onDelete,
  onMove,
  onEnqueue,
}: {
  item: QueueItem;
  /** Its place in the list, of `total`: not every row is on the page. */
  place: number;
  total: number;
  schedule: Schedule;
  now: number;
  moves: Moves;
  /** The address names this post. */
  wanted: boolean;
  onEdit: () => void;
  onReschedule: () => void;
  onSendNow: () => void;
  onBackToDrafts: () => void;
  onDelete: () => void;
  onMove: (afterId: string | null) => void;
  onEnqueue: () => void;
}) {
  const title = titleOf(item);
  const reconnect = item.channels.filter(
    (channel) => channel.status === "needs_reconnect",
  );
  const { up, down, top } = moves;
  const versions = versionsLabel(item.versions.length);
  const parts = item.versions[0].parts.length;
  const [open, setOpen] = useState(false);
  const wholeId = useId();
  const snippetId = useId();

  return (
    <li
      data-post={item.id}
      aria-posinset={place}
      aria-setsize={total}
      tabIndex={-1}
      className={cn(
        "rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-ring",
        wanted && "border-primary/50",
      )}
    >
      <article aria-label={title} className="flex flex-col gap-2 px-3 py-2.5">
        <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p
            className={cn(
              "font-medium tabular-nums",
              item.held && "text-amber-700 dark:text-amber-400",
            )}
          >
            {item.held ? "Missed" : timeWords(item, schedule, now)}
          </p>
          <span className="rounded-full border px-2 py-px text-xs text-muted-foreground">
            {item.mode === "queue"
              ? `Queue · ${(item.position ?? 0) + 1}`
              : "Scheduled"}
          </span>
          <div className="ml-auto flex items-center gap-1">
            {item.mode === "queue" && (
              <>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Move “${title}” up`}
                  disabled={up === undefined}
                  onClick={() => up !== undefined && onMove(up)}
                >
                  <ArrowUp aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Move “${title}” down`}
                  disabled={down === undefined}
                  onClick={() => down !== undefined && onMove(down)}
                >
                  <ArrowDown aria-hidden="true" />
                </Button>
              </>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={`Actions for “${title}”`}
                className={buttonVariants({
                  variant: "ghost",
                  size: "icon-sm",
                })}
              >
                <MoreHorizontal aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem onClick={onEdit}>
                  <PenLine aria-hidden="true" />
                  Edit
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onReschedule}>
                  <CalendarClock aria-hidden="true" />
                  {item.mode === "queue"
                    ? "Schedule for a time…"
                    : "Reschedule…"}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onSendNow}>
                  <Send aria-hidden="true" />
                  Send now
                </DropdownMenuItem>
                {item.mode === "queue" ? (
                  top !== undefined && (
                    <DropdownMenuItem onClick={() => onMove(top)}>
                      <ArrowUpToLine aria-hidden="true" />
                      Move to the top
                    </DropdownMenuItem>
                  )
                ) : (
                  <DropdownMenuItem onClick={onEnqueue}>
                    <ListPlus aria-hidden="true" />
                    Add to queue
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onBackToDrafts}>
                  <Undo2 aria-hidden="true" />
                  Back to drafts
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={onDelete}>
                  <Trash2 aria-hidden="true" />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {item.held && item.dueAt !== null && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-amber-700 dark:text-amber-400">
            <p className="flex min-w-0 flex-1 basis-56 items-start gap-1.5 text-sm">
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0"
              />
              <span>
                It was due{" "}
                {whenDue(item.dueAt, now, schedule.timeZone, undefined, true)},
                and pigy could not send it within an hour of that. It waits for
                you: send it now, give it another time, or take it back.
              </span>
            </p>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={onReschedule}>
                Reschedule…
              </Button>
              <Button size="sm" onClick={onSendNow}>
                Send now
              </Button>
            </div>
          </div>
        )}

        {/* What the post begins with, and on a press all that goes out:
            nothing of it is on the page before that, its pictures least. */}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? wholeId : undefined}
          // The same whether it is open or not, with the words on it.
          aria-label={`What goes out: ${title}`}
          aria-describedby={!open && item.snippet ? snippetId : undefined}
          onClick={() => setOpen(!open)}
          className="-mx-1.5 flex min-w-0 items-start gap-2 rounded-md px-1.5 py-0.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1">
            {open ? (
              <span className="text-muted-foreground">What goes out</span>
            ) : (
              <>
                <span
                  dir="auto"
                  className={cn(
                    "block truncate text-left",
                    !item.title && "text-muted-foreground",
                  )}
                >
                  {title}
                </span>
                {item.snippet && (
                  <span
                    id={snippetId}
                    dir="auto"
                    className="block truncate text-left text-muted-foreground"
                  >
                    {item.snippet}
                  </span>
                )}
              </>
            )}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "mt-0.5 size-4 shrink-0 text-muted-foreground",
              open && "rotate-180",
            )}
          />
        </button>
        {open && (
          <div id={wholeId}>
            <Versions versions={item.versions} />
          </div>
        )}

        <ul
          aria-label="Goes to"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground"
        >
          {versions && <li>{versions}</li>}
          {parts > 1 && <li>{parts} parts</li>}
          {item.channels.map((channel) => (
            <li key={channel.id} className="flex min-w-0 items-center gap-1.5">
              <Avatar
                name={channel.name}
                src={channel.avatarUrl}
                network={channel.network}
                className="mr-1.5 size-6 text-[0.5625rem]"
              />
              <span className="truncate">{channel.handle}</span>
              <span className="sr-only">
                {" "}
                on {networkInfo[channel.network].label}
              </span>
            </li>
          ))}
        </ul>

        {reconnect.map((channel) => (
          <p
            key={channel.id}
            className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400"
          >
            <TriangleAlert
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0"
            />
            <span>
              {channel.handle} has to be connected again, or this post fails
              there when its time comes.{" "}
              <Link
                to="/channels"
                search={{ reconnect: channel.id }}
                className="font-medium underline underline-offset-4"
              >
                Reconnect {channel.handle}
              </Link>
            </span>
          </p>
        ))}
      </article>
    </li>
  );
}
