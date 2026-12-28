import {
  cardMaker,
  isAsSplit,
  type LinkCard,
  maxOwnTextLength,
  maxParts,
  maxPartTextLength,
  type Network,
  sandboxLink,
  splitText,
  uuidv7,
} from "@pigy/core";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { useFileDrop, usePreventFileNavigation } from "@/components/file-drop";
import { HeaderAction } from "@/components/header-action";
import { MarkLayer } from "@/components/marked-text";
import { NetworkMark } from "@/components/network-mark";
import { EmptyState, Page } from "@/components/page";
import {
  filesOf,
  PartImagesField,
  useAttach,
  useUploads,
} from "@/components/part-images";
import { PublishPanel } from "@/components/publish-panel";
import { ShowMore } from "@/components/show-more";
import { SyncIndicator } from "@/components/sync-indicator";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { fetchLinkCard, fetchMentioned } from "@/lib/api";
import { type Channel, selectChannels, selectNoChannels } from "@/lib/channels";
import { makeDraft } from "@/lib/copy-post";
import {
  type Draft,
  focusWhenOpened,
  ownTextRefused,
  type Part,
  restoreOwnText,
  selectDrafts,
  takeFocusOnOpen,
  threadLabel,
  useNewDraft,
} from "@/lib/drafts";
import {
  isBusy,
  modKey,
  takeFocus,
  useKeyDown,
  useShortcuts,
  withMod,
} from "@/lib/keyboard";
import { type LongList, useLongList } from "@/lib/long-list";
import {
  cardNote,
  lookedUpHandles,
  markNotes,
  marksOf,
  type Preview,
  previewsOf,
  visiblePreviews,
} from "@/lib/markup";
import {
  attachAgain,
  contentImagesOf,
  imagesOf,
  isKept,
  isVideo,
  type PartImage,
  putBack,
  selectPartImages,
} from "@/lib/media";
import { accountOn, connectableNetworks, networkInfo } from "@/lib/networks";
import { undoMs } from "@/lib/notices";
import {
  Answers,
  noLastsMs,
  unaskedNote,
  useAsked,
  useAskedAll,
} from "@/lib/preview";
import {
  compose,
  type Gauge,
  gaugesOf,
  type Meter,
  ownTextsOf,
  partMetersOf,
  readersOf,
  selectDraftTargets,
  selectOwnTexts,
  splitOffer,
  targetsOf,
  unreadNote,
  wholeMetersOf,
} from "@/lib/publish";
import { useTextLimit } from "@/lib/text-limit";
import { timeAgo, useNow } from "@/lib/time";
import { cn } from "@/lib/utils";
import { forgetWasScheduled, moveWasScheduled } from "@/lib/was-scheduled";
import {
  useHasSynced,
  useMutate,
  useSynced,
  useSyncedNow,
  useSyncState,
  useTogether,
} from "@/sync/react";

type DraftsSearch = {
  /** The ID of the draft that is open. */
  draft?: string;
};

export const Route = createFileRoute("/_app/")({
  validateSearch: (search): DraftsSearch =>
    typeof search.draft === "string" ? { draft: search.draft } : {},
  component: Drafts,
});

/**
 * What went with a draft that was deleted: the channels that it was to go
 * to, each with the text that was written for it, if one was.
 */
type Went = { channelId: string; own: readonly Part[] | null }[];

/**
 * The images that went with a draft that was deleted, by the ID of the
 * part that each was in: of the post's own text and of the texts of
 * single accounts.
 */
type Images = ReadonlyMap<string, readonly PartImage[]>;

/**
 * Whether `parts` can become the text of one account in one step, which
 * is how "Customize" begins one: `target.customize` carries no more.
 */
function fitsOwnText(parts: readonly { text: string }[]): boolean {
  return (
    parts.reduce((length, { text }) => length + text.length, 0) <=
    maxOwnTextLength
  );
}

// The sidebar takes 14rem and the list 20rem. Leave the editor at least
// 36rem when it stands next to them, also for the controls of an image.
const sideBySide = window.matchMedia("(min-width: 70rem)");
const isWide = () => sideBySide.matches;

/**
 * The drafts: a list, and the editor of the one that is open. Side by side
 * on a wide screen. Otherwise the list, then the editor in its place.
 *
 * Everything here reads the local copy and changes it through mutators, so
 * nothing waits for the network.
 */
function Drafts() {
  usePreventFileNavigation();
  const { draft: openId } = Route.useSearch();
  const { workspace } = Route.useRouteContext();
  const navigate = Route.useNavigate();
  const drafts = useSynced(selectDrafts);
  const mutate = useMutate();
  const together = useTogether();
  const newDraft = useNewDraft();
  const open = drafts.find((draft) => draft.id === openId);
  const [wide, setWide] = useState(isWide);
  const long = useLongList(drafts);
  const list = useRef<HTMLDivElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const resize = () => {
      // Before hiding a focused row, move the keyboard into the text.
      // It would be left on the page otherwise.
      const beside = isWide();
      if (!beside && list.current?.contains(document.activeElement))
        takeFocus(editor.current);
      setWide(beside);
    };
    sideBySide.addEventListener("change", resize);
    resize();
    return () => sideBySide.removeEventListener("change", resize);
  }, []);

  /**
   * The drafts that were deleted and can still be brought back, each with
   * what went with it and the notice that offers it. The one that was
   * deleted last is at the end. They are those of this workspace: the
   * screen is made anew for the other one, and so are the notices.
   */
  const deleted = useRef<
    { draft: Draft; went: Went; images: Images; notice: string | number }[]
  >([]);
  const tablesNow = useSyncedNow();

  const rowOf = (id: string) =>
    list.current?.querySelector<HTMLElement>(
      `[data-draft="${CSS.escape(id)}"]`,
    );
  /** Takes the keyboard to a row, which may not be on the page yet. */
  const goTo = (id: string) => {
    long.reveal(id);
    rowOf(id)?.focus();
  };

  // The keyboard can go back to a row only once the list is visible.
  const returning = useRef<string>(undefined);
  const show = (id: string | undefined, back = openId) => {
    if (!id) {
      returning.current = back;
      if (back) long.reveal(back);
    }
    void navigate({ search: id ? { draft: id } : {}, replace: true });
  };
  useLayoutEffect(() => {
    if (openId || !returning.current) return;
    takeFocus(rowOf(returning.current) ?? newButton.current);
    returning.current = undefined;
  });

  // A draft that was open and is gone was deleted, here or on another
  // device: the editor closes. One that was never there is another matter,
  // see below.
  const seen = useRef<string>(undefined);
  useEffect(() => {
    if (open) {
      seen.current = open.id;
    } else if (openId && seen.current === openId) {
      seen.current = undefined;
      void navigate({ search: {}, replace: true });
    }
  }, [open, openId, navigate]);

  /** The draft of `notice` can no longer be brought back. */
  const forget = (notice: string | number) => {
    deleted.current = deleted.current.filter(
      (entry) => entry.notice !== notice,
    );
  };

  const restore = (
    draft: Draft,
    went: Went,
    images: Images,
    notice: string | number,
    /** Asked for with the button of the notice, and not with the keys. */
    fromNotice = false,
  ) => {
    forget(notice);
    toast.dismiss(notice);
    // A post that is deleted is gone for every device, so what comes back
    // is a new draft with the same text, part after part in their order,
    // which is to go where the deleted one was. With the images that each
    // part had, which were not deleted with the draft: the server keeps
    // one that is in no part for a day.
    const content = { parts: draft.parts, accounts: went, images };
    const id = together(() => makeDraft(mutate, content, tablesNow().channel));
    moveWasScheduled(workspace.id, draft.id, id);
    // The notice that was pressed leaves the page, and the keyboard with
    // it: it goes into the text of the draft, and not to the page, where
    // the next letter would be a shortcut. So does the row that had the
    // keyboard when the keys were pressed, where the editor takes the
    // place of the list. Next to the list they leave it where it is.
    if (fromNotice || !wide) focusWhenOpened(id);
    show(id);
  };

  const remove = (draft: Draft) => {
    const index = drafts.indexOf(draft);
    const neighbour = drafts[index + 1] ?? drafts[index - 1];
    if (draft.id === openId) {
      // Where to go from here is decided here, not by the effect above.
      seen.current = undefined;
      // Next to the list the editor moves on to the neighbour.
      // Otherwise the list comes back.
      const next = wide ? neighbour?.id : undefined;
      show(next, neighbour?.id);
      if (next) goTo(next);
    } else if (neighbour && rowOf(draft.id) === document.activeElement) {
      // The focus would go with the row, and the next key press would be
      // about the open draft. It stays in the list.
      goTo(neighbour.id);
    }
    // Where the draft was to go, and what was written for single accounts,
    // which go with it: read before they do.
    const tables = tablesNow();
    const own = ownTextsOf(selectOwnTexts(tables), draft.id);
    const went: Went = [...targetsOf(selectDraftTargets(tables), draft.id)].map(
      (channelId) => ({ channelId, own: own.get(channelId) ?? null }),
    );
    // And the images of its parts, of every text.
    const images: Images = new Map(
      [...draft.parts, ...[...own.values()].flat()].map((part) => [
        part.id,
        imagesOf(selectPartImages(tables), part.id),
      ]),
    );
    mutate("post.delete", { id: draft.id });
    // Nothing to bring back of a draft without text and without images.
    if (draft.empty) {
      forgetWasScheduled(workspace.id, draft.id);
      return;
    }
    // Not to be brought back any more, or back under another ID.
    const gone = () => {
      forget(notice);
      forgetWasScheduled(workspace.id, draft.id);
    };
    const notice: string | number = toast("Draft deleted", {
      duration: undoMs,
      // Its own draft, also when others were deleted after it and their
      // notices are on screen next to this one.
      action: {
        label: "Undo",
        onClick: () => restore(draft, went, images, notice, true),
      },
      onDismiss: gone,
      onAutoClose: gone,
    });
    // The notice outlives this screen. It does not outlive the workspace,
    // where there would be nothing to bring the draft back into: the shell
    // sees to that.
    deleted.current.push({ draft, went, images, notice });
  };

  /**
   * `draft` has been published, and is no longer a draft: the editor
   * closes, as for a draft that is deleted, and the list comes back. The
   * notice of the panel leads to the post on the Sent screen.
   */
  const published = (draft: Draft) => {
    const index = drafts.indexOf(draft);
    const neighbour = drafts[index + 1] ?? drafts[index - 1];
    // Where to go from here is decided here, not by the effect above.
    seen.current = undefined;
    show(undefined, neighbour?.id);
  };

  /** The draft whose row in the list has the focus, if one has. */
  const focused = (event: KeyboardEvent) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-draft]",
    );
    return drafts.find((draft) => draft.id === row?.dataset.draft);
  };

  // Where opening a draft hides the list, the arrows just move the
  // keyboard through the rows. Enter opens the one it has reached.
  const move = (step: 1 | -1, event: KeyboardEvent) => {
    // The row with the focus, which "Show more" takes to one that is not
    // open, and otherwise the open draft.
    const from = focused(event) ?? open;
    const index = from ? drafts.indexOf(from) : -1;
    const next =
      drafts[
        index < 0 ? 0 : Math.min(drafts.length - 1, Math.max(0, index + step))
      ];
    if (!next) return;
    if (wide) show(next.id);
    goTo(next.id);
  };

  useShortcuts((event) => {
    switch (event.key.toLowerCase()) {
      case "j":
      case "arrowdown":
        if (!wide && openId) return;
        move(1, event);
        break;
      case "k":
      case "arrowup":
        if (!wide && openId) return;
        move(-1, event);
        break;
      case "enter": {
        // On a link or a button, Enter is theirs. The row of a draft is a
        // link that opens it, and Tab can take the focus to any row. Only
        // on the row of the draft that is open already is there nothing
        // left for the link to do: there Enter goes on into the text.
        const target = event.target as HTMLElement;
        const row = focused(event);
        if (!wide && row) focusWhenOpened(row.id);
        if (!open) return;
        if (target.closest("a, button") && row !== open) return;
        // At the end of the text of the first part, to go on writing.
        const field = editor.current;
        field?.focus();
        field?.setSelectionRange(field.value.length, field.value.length);
        break;
      }
      case "escape":
        if (!openId) return;
        show(undefined);
        break;
      case "backspace":
      case "delete": {
        // Only the draft whose row has the keyboard, which need not be the
        // open one. A key press from the page or from a button of the
        // editor has slipped out of the text, and would delete what is
        // being written.
        const draft = focused(event);
        if (!draft) return;
        remove(draft);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  });

  useKeyDown((event) => {
    // The draft that was deleted last, and with the next press the one
    // before it.
    const last = deleted.current.at(-1);
    if (
      withMod(event) &&
      event.key.toLowerCase() === "z" &&
      last &&
      !isBusy(event)
    ) {
      event.preventDefault();
      restore(last.draft, last.went, last.images, last.notice);
    }
  });

  return (
    <Page
      title="Drafts"
      fill
      // The editor is over all of the screen then: see below.
      covered={!wide && Boolean(openId)}
      actions={
        <HeaderAction
          ref={newButton}
          data-new-draft=""
          icon={Plus}
          label="New draft"
          shortcut="C"
          onClick={() => newDraft()}
        />
      }
    >
      <div
        ref={list}
        className={cn(
          "min-h-0 flex-col overflow-y-auto",
          wide
            ? "flex w-80 shrink-0 border-r"
            : openId
              ? "hidden"
              : "flex w-full",
        )}
      >
        {drafts.length === 0 ? (
          <FirstSteps onWrite={() => newDraft()} />
        ) : (
          <DraftList drafts={long} focus={goTo} />
        )}
      </div>

      <section
        aria-label="Draft"
        data-editor=""
        className={cn(
          // All of it scrolls where the text and the panel under it have no
          // room together, as over the keyboard of a phone held sideways.
          "min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-background",
          // On a phone the tab bar is not there while the editor is open,
          // which keeps the bottom inset itself. From md the shell keeps
          // it. The sidebar, the banner and the notices stay in reach: the
          // shell places this beside them.
          wide
            ? "flex"
            : openId
              ? "absolute inset-0 z-40 flex pb-safe md:pb-0"
              : "hidden",
        )}
      >
        {open ? (
          <Editor
            // A new editor for every draft: nothing of the one before is
            // carried over.
            key={open.id}
            draft={open}
            wide={wide}
            ref={editor}
            onLeave={() => {
              if (wide) goTo(open.id);
              else show(undefined);
            }}
            onDelete={() => remove(open)}
            onPublished={() => published(open)}
          />
        ) : openId ? (
          <EmptyState
            title="Draft not found"
            description="It was deleted, or it has not reached this device yet."
          >
            <Link to="/" className="underline underline-offset-4">
              Back to drafts
            </Link>
          </EmptyState>
        ) : (
          <Shortcuts />
        )}
      </section>
    </Page>
  );
}

/**
 * What the list says while it is empty, which is what somebody new sees
 * first: where they are, and what to do next. Until an account is
 * connected, that is to connect one.
 */
function FirstSteps({ onWrite }: { onWrite: () => void }) {
  const { workspace } = Route.useRouteContext();
  const noChannels = useSynced(selectNoChannels);
  const sandbox = workspace.environment === "sandbox";
  // The first network that can be connected: its form opens at once.
  const [network] = connectableNetworks;
  // An empty copy does not say that there are no drafts, or no channels,
  // on a device that has yet to hear from the server. While it is
  // connecting, the answer is a moment away. While it cannot reach the
  // server, it keeps trying, and the drafts come when it gets through. A
  // window that another one has taken the socket from, or that is too old
  // for the server, does not try again: it has to be loaded again, as its
  // sync indicator says.
  const hasSynced = useHasSynced();
  const { connection, outdated } = useSyncState();
  const stopped = outdated || connection === "replaced";
  const unreached = connection !== "online" && connection !== "connecting";

  if (!hasSynced && (stopped || unreached)) {
    return (
      <EmptyState
        title="Not synced to this device yet"
        description={
          stopped
            ? "This window has stopped syncing, so your drafts are not on this device yet. The sync indicator says how to go on. What you write meanwhile is kept on this device."
            : "Your drafts will appear when pigy is back online. What you write until then is kept on this device."
        }
      >
        <Button variant="outline" onClick={onWrite}>
          Write a draft
        </Button>
      </EmptyState>
    );
  }

  return (
    <EmptyState
      title="No drafts yet"
      description={
        !noChannels
          ? "Posts you are still writing will appear here."
          : sandbox
            ? "This is your sandbox: a place to try pigy on simulated networks, where nothing is posted for real. Connect one of its made-up accounts, then write a post."
            : "Posts you are still writing will appear here. To publish them, connect an account."
      }
    >
      <div className="flex flex-col items-center gap-2">
        {noChannels && network && (
          <Link
            to="/channels"
            search={{ add: network }}
            className={buttonVariants()}
          >
            Connect {sandbox ? "a simulated" : "an"} account
          </Link>
        )}
        <Button variant="outline" onClick={onWrite}>
          Write a draft
        </Button>
      </div>
    </EmptyState>
  );
}

function DraftList({
  drafts,
  focus,
}: {
  drafts: LongList<Draft>;
  /** Takes the keyboard to the row of a draft. */
  focus: (id: string) => void;
}) {
  const now = useNow();

  return (
    <>
      <ShowMore above list={drafts} what="drafts" focus={focus} />
      <ul aria-label="Drafts" {...drafts.keeps}>
        {drafts.shown.map((draft, index) => (
          // A screen reader says how many drafts there are, and not how
          // many of them are on the page.
          <li
            key={draft.id}
            aria-setsize={drafts.total}
            aria-posinset={drafts.start + index + 1}
          >
            <DraftRow draft={draft} ago={timeAgo(draft.updatedAt, now)} />
          </li>
        ))}
      </ul>
      <ShowMore list={drafts} what="drafts" focus={focus} />
    </>
  );
}

/**
 * A row of the list. It renders again when its draft has changed, which
 * `selectDrafts` says with another object, or when the time that it shows
 * has: typing in one draft renders one row, however long the list is.
 */
const DraftRow = memo(function DraftRow({
  draft,
  ago,
}: {
  draft: Draft;
  /** How long ago the draft was edited, as the row words it. */
  ago: string;
}) {
  const thread = threadLabel(draft);
  return (
    <Link
      to="/"
      search={{ draft: draft.id }}
      data-draft={draft.id}
      // Safari gives the keyboard to a link that is clicked only with this,
      // and Backspace deletes the draft of the row that has the keyboard.
      tabIndex={0}
      // The router marks the link of the open draft as the current
      // page: its address is the one in the address bar. That row is
      // filled. The focus of the keyboard is a ring, which Tab moves to
      // other rows: Enter and Backspace go by the ring, so the two must
      // not look the same.
      className={cn(
        "block border-b px-4 py-2 outline-none",
        "hover:bg-accent/60",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        "aria-[current=page]:bg-accent",
      )}
    >
      <span className="flex items-baseline gap-2">
        <span
          dir="auto"
          className={cn(
            "truncate font-medium",
            !draft.title && "text-muted-foreground",
          )}
        >
          {draft.title || "Empty draft"}
        </span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {ago}
        </span>
      </span>
      <span className="flex h-5 items-baseline gap-2 text-muted-foreground">
        <span dir="auto" className="min-w-0 flex-1 truncate text-left">
          {draft.snippet}
        </span>
        {thread && <span className="shrink-0 text-xs">· {thread}</span>}
      </span>
    </Link>
  );
});

const segmenter = new Intl.Segmenter();

/** How many characters a person would count in `text`. */
function countCharacters(text: string): number {
  let count = 0;
  for (const _ of segmenter.segment(text)) count += 1;
  return count;
}

/**
 * Whether the browser sizes a field by what is in it. Where it does not,
 * the field of a part is sized by hand: `PartField`.
 */
const sizesFields =
  typeof CSS !== "undefined" && CSS.supports("field-sizing", "content");

/**
 * How the text of a part is set, and the room around it: for the field
 * and for the layer behind it, whose letters have to stand where the
 * field's do. 16px on a phone, below which iOS zooms into a field.
 */
const partLetters =
  "px-4 pt-4 pb-2 text-base leading-relaxed md:px-6 md:pt-5 md:text-[0.9375rem]";

/**
 * What the server has answered to the questions of one editor about its
 * texts, for every part of them: see `Answers` of lib/preview.ts. The
 * object is the same for as long as the editor is. A screen is made anew
 * when the workspace changes, and its editor with it, so an answer is
 * never that of the other workspace, whose web is another.
 */
type EditorAnswers = {
  /**
   * The card of a link, by its address. Null for a page without one,
   * which is kept for some minutes only: `noLastsMs`.
   */
  cards: Answers<LinkCard | null>;
  /**
   * Whether a handle is an account of Bluesky, by the handle. That it is
   * none is kept for some minutes only. Null where nobody is looked up.
   */
  handles: Answers<boolean | null>;
};

/**
 * Makes the field of a part as high as its text, where the browser does
 * not: see `sizesFields`.
 */
function fit(field: HTMLTextAreaElement) {
  field.style.height = "auto";
  field.style.height = `${field.scrollHeight}px`;
}

/**
 * What the field of a part asks of the editor. The object is the same for
 * as long as the editor is, so that a field renders again only when its
 * part has changed: `PartField` is kept by `memo`.
 */
type PartActions = {
  /** The field of the part `id` is on the page, or with null gone. */
  register(id: string, field: HTMLTextAreaElement | null): void;
  setText(part: Part, text: string): void;
  /** Adds an empty part after `part` and takes the keyboard to it. */
  addAfter(part: Part): void;
  /**
   * Splits `part` into as many as its accounts need whose networks make a
   * thread of parts, or says why it cannot.
   */
  split(part: Part): void;
  /** Removes `part`, and takes the keyboard to a part next to it. */
  remove(part: Part): void;
  /** Takes `image`, or the video, out of `part`. */
  removeImage(part: Part, image: PartImage): void;
  /** Moves `part` one place up or down in its text. */
  move(part: Part, step: 1 | -1): void;
  /**
   * Takes the keyboard to the part before or after `part`. Returns false
   * if there is none.
   */
  go(part: Part, step: 1 | -1): boolean;
  /** The person wants out of the text. */
  leave(): void;
};

/**
 * The editor that is on the page, for what outlives the editor that made
 * it: the Undo of a notice, which can be pressed when another text is
 * shown, another draft is open, or none.
 */
let openEditor:
  | {
      draftId: string;
      /** Shows the text of `channelId`, the post's for null, and takes the keyboard to its part `partId`. */
      reveal(channelId: string | null, partId: string): void;
    }
  | undefined;

/**
 * A part for the editor of its draft to show and give the keyboard once
 * that editor is on the page: the draft was not open when it was asked.
 */
let revealOnOpen:
  | { draftId: string; channelId: string | null; partId: string }
  | undefined;

/**
 * Takes the keyboard to what the screen shows, from the Undo of a notice
 * that has nothing left to bring back: into the text that is open, or to
 * the button for a new draft. Not to a row of the list, where Backspace
 * would delete a draft that has nothing to do with it. It would be left on
 * the page otherwise, where the next letter is a shortcut.
 */
function focusWhatIsShown() {
  const field = document.querySelector<HTMLTextAreaElement>(
    "textarea[data-part]",
  );
  takeFocus(field ?? document.querySelector<HTMLElement>("[data-new-draft]"));
  // At the end of the text, to go on writing.
  field?.setSelectionRange(field.value.length, field.value.length);
}

/**
 * The editor of a draft: its text, part after part, each saved as it is
 * typed, with how long it is for the accounts that get it, and under it
 * where the draft goes. Every change is a mutation, and the fields show
 * what the local copy holds.
 *
 * A draft has a text of its own, and an account can be given another in
 * its place. The editor shows one of them at a time: the post's, or the
 * one of the account that `shown` names.
 */
function Editor({
  draft,
  wide,
  ref,
  onLeave,
  onDelete,
  onPublished,
}: {
  draft: Draft;
  wide: boolean;
  /** The field of the first part of the text that is shown. */
  ref: RefObject<HTMLTextAreaElement | null>;
  /** The person wants out of the field. */
  onLeave: () => void;
  onDelete: () => void;
  onPublished: () => void;
}) {
  const mutate = useMutate();
  const together = useTogether();
  const navigate = Route.useNavigate();
  const tablesNow = useSyncedNow();
  const channels = useSynced(selectChannels);
  const chosen = targetsOf(useSynced(selectDraftTargets), draft.id);
  const own = ownTextsOf(useSynced(selectOwnTexts), draft.id);
  const partImages = useSynced(selectPartImages);
  const contentImages = useMemo(
    () => contentImagesOf(partImages),
    [partImages],
  );
  const { workspace } = Route.useRouteContext();
  const newDraft = useNewDraft();
  const uploads = useUploads();
  const reading = useSyncExternalStore(uploads.subscribe, () =>
    uploads.isReading(draft.id),
  );
  const composer = compose(
    draft.parts,
    channels,
    chosen,
    own,
    contentImages,
    workspace.environment,
    reading,
  );

  // The account whose own text is shown. One that has none, or no longer,
  // because the text was dropped or the account left out, here or on
  // another device, shows the post's text.
  const [asked, setShown] = useState<string | null>(null);
  const written = asked === null ? undefined : own.get(asked);
  const shown = written ? asked : null;
  const parts = written ?? draft.parts;
  const dropTarget = useFileDrop(parts, partImages);
  const reader = composer.choices.find(({ channel }) => channel.id === shown);

  // What the text that is shown has to keep to: the limits of the accounts
  // that get it. Made anew only when those change, and not with every key:
  // they are handed to every field.
  const readers = JSON.stringify(
    readersOf(composer.choices, shown).map(({ handle, limits }) => ({
      handle,
      limits,
    })),
  );
  const gauges = useMemo(
    () => gaugesOf(JSON.parse(readers) as Pick<Channel, "handle" | "limits">[]),
    [readers],
  );

  // The networks of the accounts that get the text, each once: what a
  // link, a mention and a hashtag are is theirs to say. Of every account,
  // also one whose limits are not known yet.
  const readerNetworks = [
    ...new Set(
      readersOf(composer.choices, shown).map(({ network }) => network),
    ),
  ]
    .sort()
    .join(" ");
  const networks = useMemo(
    () => readerNetworks.split(" ").filter(Boolean) as Network[],
    [readerNetworks],
  );

  // The cards that the parts are shown with, for each network by the
  // link that the network leads with, over the whole text: LinkedIn makes
  // one post of the parts, with one card. Each part is handed its own as
  // a text, which is the same from one key to the next unless it has
  // changed: the field of a part renders again only then.
  const texts = parts.map(({ text }) => text);
  const cards = previewsOf(texts, networks);
  // The note under an attachment says when it replaces a card, even
  // when the link is in a different part of a joined post.
  const joinedCard = cards.some((ofPart) =>
    ofPart.some((preview) =>
      preview.networks.some(
        (network) => networkInfo[network].thread === "joined",
      ),
    ),
  );
  const attached = parts.map(({ id }) => imagesOf(partImages, id).length > 0);
  const cardsShown = visiblePreviews(cards, attached);
  const previews = cardsShown.map((ofPart) => JSON.stringify(ofPart));
  const [answers] = useState<EditorAnswers>(() => ({
    cards: new Answers({ lasts: (card) => (card === null ? noLastsMs : null) }),
    handles: new Answers({
      lasts: (found) => (found === false ? noLastsMs : null),
    }),
  }));
  // What the texts ask about now. An answer that says "no" is the
  // editor's only while its link or its handle stands in a text: one
  // that is taken out and typed again is asked about again.
  const links = cardsShown.flatMap((ofPart) => ofPart.map(({ link }) => link));
  const mentioned = networks.includes("bluesky")
    ? texts.flatMap(lookedUpHandles)
    : [];
  // After every render, which is when the texts may have changed: a look
  // through the few answers that have an end.
  useEffect(() => {
    answers.cards.present(links);
    answers.handles.present(mentioned);
  });

  const fields = useRef(new Map<string, HTMLTextAreaElement>());
  /** The place of the part whose field left the page with the keyboard. */
  const left = useRef<number>(null);
  /** Whose text was on the page before this render, as `shown` says it. */
  const was = useRef(shown);
  /** The part that is to get the keyboard once its field is on the page. */
  const awaited = useRef<{ id: string; at: "start" | "end" }>(null);

  const focus = (id: string, at: "start" | "end") => {
    const field = fields.current.get(id);
    if (!field) {
      awaited.current = { id, at };
      return;
    }
    awaited.current = null;
    takeFocus(field);
    const caret = at === "start" ? 0 : field.value.length;
    field.setSelectionRange(caret, caret);
  };

  useLayoutEffect(() => {
    const [first] = parts;
    ref.current = (first && fields.current.get(first.id)) ?? null;
    if (awaited.current) focus(awaited.current.id, awaited.current.at);
    else if (left.current !== null && was.current === shown) {
      // Another device has split the part, or removed it. The keyboard
      // would be left on the page, where the next letter is a shortcut.
      // Not where the text of an account is gone, and the post's is in its
      // place: what is being typed is not meant for whom that goes to.
      const to = parts[Math.min(left.current, parts.length - 1)];
      if (to) focus(to.id, "end");
    }
    left.current = null;
    was.current = shown;
  });

  /**
   * Shows the text that the part `partId` is of, which is the one of
   * `channelId`, or the post's for null, and takes the keyboard to the
   * end of that part, once its field is on the page.
   */
  const reveal = (channelId: string | null, partId: string) => {
    setShown(channelId);
    focus(partId, "end");
  };

  // What outlives this editor finds the one that is on the page here.
  useLayoutEffect(() => {
    const handle = { draftId: draft.id, reveal };
    openEditor = handle;
    // A part that was brought back into this draft while it was not open.
    if (revealOnOpen?.draftId === draft.id) {
      const { channelId, partId } = revealOnOpen;
      revealOnOpen = undefined;
      reveal(channelId, partId);
    }
    return () => {
      if (openEditor === handle) openEditor = undefined;
    };
  });

  // The person has asked for this draft to write in it.
  useEffect(() => {
    if (!takeFocusOnOpen(draft.id)) return;
    // At the end of the text, to go on writing, where the draft has any.
    const field = ref.current;
    takeFocus(field);
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [draft.id, ref]);

  /** Shows the post's text, or the one of the account `channelId`. */
  const show = (channelId: string | null) => {
    setShown(channelId);
    const [first] = (channelId && own.get(channelId)) || draft.parts;
    if (first) awaited.current = { id: first.id, at: "end" };
  };

  /** The parts of the text that `part` is of, as they are now. */
  const textOf = (part: Part) => {
    const tables = tablesNow();
    if (tables.post.get(draft.id)?.status !== "draft") return undefined;
    if (part.targetId === null) {
      return selectDrafts(tables).find(({ id }) => id === draft.id)?.parts;
    }
    const channelId = tables.post_target.get(part.targetId)?.channelId;
    return channelId
      ? ownTextsOf(selectOwnTexts(tables), draft.id).get(channelId)
      : undefined;
  };

  /**
   * Takes the keyboard to the part `partId` of the text of `channelId`,
   * or of the post's for null, from the Undo of a notice. The notice
   * leaves the page with the press, and the keyboard would be left on the
   * page, where the next letter is a shortcut. It can be pressed when
   * the editor shows another text of the draft, or when this editor is
   * gone, because another draft was opened or none: the part is shown
   * first, by the editor that is on the page, or by the one that opens
   * its draft.
   */
  const returnTo = (channelId: string | null, partId: string) => {
    if (openEditor?.draftId === draft.id) {
      openEditor.reveal(channelId, partId);
      return;
    }
    revealOnOpen = { draftId: draft.id, channelId, partId };
    void navigate({ to: "/", search: { draft: draft.id }, replace: true });
  };

  const actions: PartActions = {
    register: () => {},
    setText: (part, text) => mutate("part.setText", { id: part.id, text }),
    addAfter: (part) => {
      if (parts.length >= maxParts) return;
      const id = uuidv7(new Date());
      mutate("part.add", {
        id,
        postId: draft.id,
        channelId: shown,
        afterId: part.id,
        text: "",
      });
      focus(id, "start");
    },
    split: (part) => {
      const pieces = splitText(
        part.text,
        gauges.filter(({ joins }) => !joins).map(({ limits }) => limits),
      );
      const count = parts.length - 1 + (pieces?.length ?? 0);
      if (!pieces || count > maxParts) {
        toast("The text was not split", {
          id: "not-split",
          description: pieces
            ? `The thread would have ${count} parts. It can have ${maxParts}.`
            : "Something in it is too long for a part by itself, most likely a link.",
        });
        return;
      }
      const split = {
        id: part.id,
        text: part.text,
        parts: pieces.map((text) => ({ id: uuidv7(new Date()), text })),
      };
      const [first] = split.parts;
      // `splitOffer` offers no split that leaves one piece.
      if (!first || pieces.length < 2) return;
      const channelId = shown;
      mutate("part.split", split);
      // The button leaves the page with what it was offered for. The
      // parts are read from the first.
      focus(first.id, "end");
      let pressed = false;
      toast(`Split into ${pieces.length} parts`, {
        duration: undoMs,
        action: {
          label: "Undo",
          onClick: () => {
            // The notice can be pressed again while it fades.
            if (pressed) return;
            pressed = true;
            const now = textOf(part);
            const images = selectPartImages(tablesNow());
            if (
              now &&
              isAsSplit(now, split, (id) => imagesOf(images, id).length > 0)
            ) {
              mutate("part.join", split);
              returnTo(channelId, part.id);
              return;
            }
            // The server would refuse it, and without a connection the
            // person would hear of that much later.
            toast("The split was not undone", {
              description: now
                ? "The parts were changed since the split."
                : "The text is no longer there to edit.",
              // A piece that was removed since had words that are nowhere
              // else now.
              action: {
                label: "Keep as new draft",
                onClick: () => newDraft(split.text),
              },
            });
            const to = now?.find(({ id }) => id === first.id) ?? now?.[0];
            if (to) returnTo(channelId, to.id);
            else focusWhatIsShown();
          },
        },
      });
    },
    remove: (part) => {
      const index = parts.indexOf(part);
      const before = parts[index - 1];
      const neighbour = before ?? parts[index + 1];
      if (index < 0 || !neighbour) return;
      // Its images go with it, and come back with it: read before.
      const images = imagesOf(partImages, part.id);
      mutate("part.remove", { id: part.id });
      focus(neighbour.id, before ? "end" : "start");
      // Nothing to bring back of a part without text and without images.
      if (part.text === "" && images.length === 0) return;
      const channelId = shown;
      toast("Part removed", {
        duration: undoMs,
        action: {
          label: "Undo",
          onClick: () => {
            // Into the text that it was removed from, if that is still
            // there to be edited: after the part that it followed, or at
            // the end if that one is gone too.
            const text = textOf(part);
            if (!text || text.length >= maxParts) return;
            const id = uuidv7(new Date());
            together(() => {
              mutate("part.add", {
                id,
                postId: draft.id,
                channelId,
                afterId: before?.id ?? null,
                text: part.text,
              });
              attachAgain(mutate, id, images);
            });
            returnTo(channelId, id);
          },
        },
      });
    },
    removeImage: (part, image) => {
      const images = imagesOf(partImages, part.id);
      const before = images.slice(0, images.indexOf(image));
      mutate("media.detach", { id: image.id });
      // Nothing to bring back of a file that pigy no longer has.
      if (!isKept(image)) return;
      const channelId = shown;
      const kind = isVideo(image) ? "video" : "image";
      toast(isVideo(image) ? "Video removed" : "Image removed", {
        duration: undoMs,
        action: {
          label: "Undo",
          onClick: () => {
            const refused = putBack(
              mutate,
              tablesNow(),
              part.id,
              image,
              before,
            );
            if (refused) {
              toast(`The ${kind} was not brought back`, {
                description: refused,
              });
            }
            // To the part also when it had no room for the image, to see
            // why, unless it is gone or can no longer be edited.
            if (textOf(part)?.some(({ id }) => id === part.id)) {
              returnTo(channelId, part.id);
            } else {
              focusWhatIsShown();
            }
          },
        },
      });
    },
    move: (part, step) => {
      const index = parts.indexOf(part);
      const to = index + step;
      if (index < 0 || to < 0 || to >= parts.length) return;
      mutate("part.move", {
        id: part.id,
        // Down: after the part that follows. Up: after the part before
        // the one before, or to the beginning.
        afterId:
          step === 1 ? (parts[to]?.id ?? null) : (parts[to - 1]?.id ?? null),
      });
      // The button that was pressed moves with its part. At the end of
      // the text it has nothing left to do and is disabled, which would
      // lose the keyboard: it goes to the text of the part.
      if (to === 0 || to === parts.length - 1) focus(part.id, "end");
    },
    go: (part, step) => {
      const next = parts[parts.indexOf(part) + step];
      if (!next) return false;
      focus(next.id, step === 1 ? "start" : "end");
      return true;
    },
    leave: onLeave,
  };
  const latest = useRef(actions);
  useLayoutEffect(() => {
    latest.current = actions;
  });
  const [stable] = useState(
    (): PartActions => ({
      // Not through `latest`: a field is on the page before the effect
      // above has run for the first time.
      register: (id, field) => {
        if (field) {
          fields.current.set(id, field);
          return;
        }
        // Still on the page when this is called.
        const gone = fields.current.get(id);
        if (gone && gone === document.activeElement) {
          left.current = [
            ...document.querySelectorAll("textarea[data-part]"),
          ].indexOf(gone);
        }
        fields.current.delete(id);
      },
      setText: (...args) => latest.current.setText(...args),
      addAfter: (...args) => latest.current.addAfter(...args),
      split: (...args) => latest.current.split(...args),
      remove: (...args) => latest.current.remove(...args),
      removeImage: (...args) => latest.current.removeImage(...args),
      move: (...args) => latest.current.move(...args),
      go: (...args) => latest.current.go(...args),
      leave: () => latest.current.leave(),
    }),
  );

  const customize = (channel: Channel) => {
    if (!fitsOwnText(draft.parts)) return;
    const parts = draft.parts.map(({ text }) => ({
      id: uuidv7(new Date()),
      text,
    }));
    together(() => {
      mutate("target.customize", {
        postId: draft.id,
        channelId: channel.id,
        parts,
      });
      // The text of an account begins as the post's, with its images: they
      // are the account's own from here on, to take out or to add to.
      parts.forEach(({ id }, index) => {
        const from = draft.parts[index];
        if (from) attachAgain(mutate, id, imagesOf(partImages, from.id));
      });
    });
    // The text is there with the next render, and shown then, with the
    // keyboard in its first part. The menu that was chosen from can be gone
    // by then, and the keyboard would be left on the page, where the next
    // letter is a shortcut.
    setShown(channel.id);
    const [first] = parts;
    if (first) awaited.current = { id: first.id, at: "end" };
  };

  const followPost = (channel: Channel) => {
    // The text that was written for the account goes, with its images,
    // which are read before: `partImages` has them as they are now.
    const written = own.get(channel.id);
    mutate("target.followPost", { postId: draft.id, channelId: channel.id });
    show(null);
    if (!written) return;
    let pressed = false;
    toast(`${channel.handle} gets the post's text again`, {
      duration: undoMs,
      action: {
        label: "Undo",
        onClick: () => {
          // The notice can be pressed again while it fades, and the text
          // that is back would be in the way of itself.
          if (pressed) return;
          pressed = true;
          const tables = tablesNow();
          const refused = ownTextRefused(tables, draft.id, channel.id);
          if (!refused) {
            const [first] = together(() =>
              restoreOwnText(mutate, draft.id, channel.id, written, partImages),
            );
            if (first) returnTo(channel.id, first);
            return;
          }
          toast(`The text for ${channel.handle} was not brought back`, {
            description: refused,
          });
          // To the text that the account has now, or else the post's, if
          // the draft is still one.
          const now = selectDrafts(tables).find(({ id }) => id === draft.id);
          if (!now) {
            focusWhatIsShown();
            return;
          }
          const its = ownTextsOf(selectOwnTexts(tables), draft.id).get(
            channel.id,
          );
          const [first] = its ?? now.parts;
          if (first) returnTo(its ? channel.id : null, first.id);
        },
      },
    });
  };

  const customized = composer.choices.filter((choice) => choice.own);
  const customizable = composer.choices.filter(
    (choice) => choice.chosen && !choice.own,
  );
  const alone = parts.length === 1;
  const unread = reader ? null : unreadNote(composer.choices);
  const wholeMeters = wholeMetersOf(gauges, parts);

  return (
    <>
      <header className="flex h-11 shrink-0 items-center gap-1 border-b px-2 md:h-9 md:px-3">
        {!wide && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Back to drafts"
            onClick={onLeave}
          >
            <ArrowLeft aria-hidden="true" />
          </Button>
        )}
        {!alone && (
          <span className="pl-2 text-xs text-muted-foreground md:pl-1">
            Thread of {parts.length} parts
          </span>
        )}
        <span className="ml-auto" />
        {/* Only on a phone is there no sidebar with the indicator. */}
        <div className="md:hidden">
          <SyncIndicator placement="header" />
        </div>
        <Hint label="Delete draft" keys={[]}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Delete draft"
            onClick={onDelete}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </Hint>
      </header>

      <div className="relative flex min-h-20 flex-1 flex-col overflow-y-auto [@media(max-height:15rem)]:min-h-32">
        {/* Above the text and scrolled with it: a phone has little room. */}
        {(customized.length > 0 || customizable.length > 0) && (
          <div className="flex shrink-0 flex-col gap-1.5 border-b px-4 py-2 text-xs md:px-6">
            <div className="flex flex-wrap items-center gap-1.5">
              {customized.length > 0 && (
                // biome-ignore lint/a11y/useSemanticElements: a fieldset would put a second frame around the buttons.
                <div
                  role="group"
                  aria-label="Text to edit"
                  className="flex max-w-full flex-wrap items-center gap-1.5"
                >
                  <TextChoice
                    pressed={shown === null}
                    onClick={() => show(null)}
                  >
                    Post text
                  </TextChoice>
                  {customized.map(({ channel }) => (
                    <TextChoice
                      key={channel.id}
                      pressed={shown === channel.id}
                      onClick={() => show(channel.id)}
                    >
                      <span className="sr-only">Text for </span>
                      <NetworkMark
                        network={channel.network}
                        className="mr-1 inline size-3 align-[-0.125em]"
                      />
                      {channel.handle}
                      <span className="sr-only">
                        {" "}
                        on {networkInfo[channel.network].label}
                      </span>
                    </TextChoice>
                  ))}
                </div>
              )}
              {customizable.length > 0 && (
                <CustomizeMenu
                  channels={customizable.map(({ channel }) => channel)}
                  fits={fitsOwnText(draft.parts)}
                  onCustomize={customize}
                  field={ref}
                />
              )}
            </div>
            {unread && (
              <p role="status" className="break-words text-muted-foreground">
                {unread}
              </p>
            )}
            {reader && (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                <span>
                  Only {reader.channel.handle} gets this text. The post's own
                  text goes to the other accounts.
                </span>
                <button
                  type="button"
                  className="font-medium text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => followPost(reader.channel)}
                >
                  Use the post's text
                </button>
              </p>
            )}
          </div>
        )}

        <ol
          aria-label={
            reader
              ? `Text for ${accountOn(reader.channel)}`
              : "Text of the post"
          }
          className="flex flex-1 flex-col"
        >
          {parts.map((part, index) => (
            <PartField
              key={part.id}
              dropTarget={dropTarget === part.id}
              part={part}
              index={index}
              count={parts.length}
              account={reader ? accountOn(reader.channel) : null}
              customizable={fitsOwnText(draft.parts)}
              gauges={gauges}
              networks={networks}
              previews={previews[index] ?? "[]"}
              joinedCard={joinedCard}
              images={imagesOf(partImages, part.id)}
              answers={answers}
              actions={stable}
            />
          ))}
        </ol>
        {wholeMeters.length > 0 && (
          // Under the last part: a network that makes one post of the
          // parts counts them together, and has no counter under a part.
          // biome-ignore lint/a11y/useSemanticElements: a fieldset would put a frame around a line of text.
          <div
            role="group"
            aria-label="Length of the parts as one post"
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-2 text-xs text-muted-foreground md:px-6"
          >
            {wholeMeters.map((meter) => (
              <Counter key={meter.key} meter={meter} />
            ))}
            <span>
              for the parts together: they go out as one post there, with an
              empty line between them.
            </span>
          </div>
        )}
        {!alone && (
          <p className="hidden shrink-0 flex-wrap items-center gap-1 px-6 pb-3 text-xs text-muted-foreground md:flex">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            at the edge of a part move to the part next to it.
            <Kbd>⌫</Kbd>
            in an empty part removes it.
          </p>
        )}
      </div>
      <PublishPanel
        draft={draft}
        composer={composer}
        onPublished={onPublished}
      />
    </>
  );
}

/**
 * Gives an account a text of its own: one button, however many accounts
 * there are to choose from. They are listed once under the text already,
 * and a phone has no room for a second list.
 */
function CustomizeMenu({
  channels,
  fits,
  onCustomize,
  field,
}: {
  /** The chosen accounts that get the post's text. */
  channels: readonly Channel[];
  /** Whether the post's text can become that of an account: `fitsOwnText`. */
  fits: boolean;
  onCustomize: (channel: Channel) => void;
  /** Where the keyboard goes once an account is chosen. */
  field: RefObject<HTMLElement | null>;
}) {
  // An account was chosen, and the menu was not just closed again.
  const chosen = useRef(false);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) chosen.current = false;
      }}
    >
      <DropdownMenuTrigger
        disabled={!fits}
        title={
          fits
            ? "Write another text for one account, beginning with this one"
            : "This text is too long to begin another from"
        }
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-dashed px-2.5 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-expanded:bg-accent aria-expanded:text-foreground"
      >
        Customize…
        <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="w-auto max-w-[min(20rem,var(--available-width))]"
        // The menu gives the keyboard back to its button. Here it goes on
        // into the text that was asked for.
        finalFocus={() => (chosen.current ? field.current : true)}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Write another text for</DropdownMenuLabel>
          {channels.map((channel) => (
            <DropdownMenuItem
              key={channel.id}
              // As high as a finger needs on a phone.
              className="max-md:py-2"
              onClick={() => {
                chosen.current = true;
                onCustomize(channel);
              }}
            >
              <NetworkMark network={channel.network} className="size-3.5" />
              <span dir="auto" className="min-w-0 text-left break-words">
                {channel.handle}
              </span>
              <span className="sr-only">
                {" "}
                on {networkInfo[channel.network].label}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A button that chooses which text of a draft the editor shows. */
function TextChoice({
  pressed,
  onClick,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 max-w-full items-center rounded-full border px-2.5 outline-none",
        "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
        pressed
          ? "border-primary bg-primary/10 font-medium text-foreground"
          : "text-muted-foreground",
      )}
    >
      <span className="relative truncate">{children}</span>
    </button>
  );
}

/**
 * One part of a text: the field that it is typed into, how long it is,
 * and what can be done with it. It renders again when its part has
 * changed, or its place in the text, and not when another part is typed
 * into.
 */
const PartField = memo(function PartField({
  part,
  dropTarget,
  index,
  count,
  account,
  customizable,
  gauges,
  networks,
  previews,
  joinedCard,
  images,
  answers,
  actions,
}: {
  part: Part;
  dropTarget: boolean;
  /** Its place in the text, counted from 0. */
  index: number;
  /** How many parts the text has. */
  count: number;
  /** The account that the text is written for, or null for the post's. */
  account: string | null;
  /** Whether the text of an account can begin as the post's: `fitsOwnText`. */
  customizable: boolean;
  /** The limits of the accounts that get the text. */
  gauges: readonly Gauge[];
  /** The networks of the accounts that get the text, each once. */
  networks: readonly Network[];
  /**
   * The links whose cards the part is shown with, each with the networks
   * that show it: `Preview[]` of lib/markup.ts, as JSON.
   */
  previews: string;
  /**
   * Whether a network that makes one post of the parts shows the card of
   * a link of the text, in whichever part it is.
   */
  joinedCard: boolean;
  /** The images of the part, in the order they are shown in. */
  images: readonly PartImage[];
  answers: EditorAnswers;
  actions: PartActions;
}) {
  const { text } = part;
  const attach = useAttach();
  const limits = useMemo(() => gauges.map((gauge) => gauge.limits), [gauges]);
  const { workspace } = Route.useRouteContext();
  const field = useRef<HTMLTextAreaElement>(null);
  const typed = useRef(text);
  const limited = useTextLimit(field, {
    text,
    keep: (text) => {
      typed.current = text;
      actions.setText(part, text);
    },
    max: maxPartTextLength,
    holder: "A part",
  });
  const alone = count === 1;
  const number = index + 1;
  const label = alone
    ? account
      ? `Text for ${account}`
      : "Draft text"
    : account
      ? `Part ${number} for ${account}`
      : `Part ${number}`;

  useLayoutEffect(() => {
    actions.register(part.id, field.current);
    return () => actions.register(part.id, null);
  }, [actions, part.id]);

  // When the text changes from elsewhere, another device or another tab,
  // the browser puts the cursor at the end of the field. It is put back
  // where the person had it. What they type is never lost to such a
  // change: an edit that the server has not confirmed stays on top of
  // whatever arrives.
  const selection = useRef<[number, number]>(null);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    // Where the browser does not size a field by its text, as high as
    // the text is.
    if (!sizesFields) fit(element);
    if (text === typed.current) return;
    typed.current = text;
    if (document.activeElement === element && selection.current) {
      const [start, end] = selection.current;
      element.setSelectionRange(
        Math.min(start, text.length),
        Math.min(end, text.length),
      );
    }
  }, [text]);

  // The same when the field gets another width: its text then wraps
  // otherwise, on a phone that is turned or in a window that is made
  // narrower. The field does not scroll, so the lines beyond its old
  // height would be cut off, and the tints behind it would no longer
  // stand behind their words.
  useLayoutEffect(() => {
    const element = field.current;
    if (sizesFields || !element || typeof ResizeObserver === "undefined") {
      return;
    }
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      // Its height changes by what this does, which is no reason to do
      // it again.
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const meters = partMetersOf(gauges, text, count);
  const offer = splitOffer(gauges, meters, text, customizable);
  const characters = countCharacters(text);

  // What Bluesky has to be asked: a mention is marked there only for a
  // handle that is an account, which the server finds out as a post
  // would, for the handles that a post looks up. Each handle is asked
  // about once in the editor, whichever parts mention it and whenever:
  // only those are asked about that have no answer and no question on
  // its way, which another part may have sent a moment ago.
  const handles = networks.includes("bluesky") ? lookedUpHandles(text) : [];
  useAskedAll(answers.handles, handles, async (unknown) => {
    const found = await fetchMentioned(workspace.id, "bluesky", unknown);
    return (handle) => (found === null ? null : found.includes(handle));
  });
  // Until the answer is in, a mention is taken for one of an account. A
  // question that got no answer leaves it at that.
  const asked = handles.filter(
    (handle) => typeof answers.handles.kept(handle)?.answer === "boolean",
  );
  const known =
    asked.length > 0
      ? {
          asked: new Set(asked),
          found: new Set(
            asked.filter((handle) => answers.handles.kept(handle)?.answer),
          ),
        }
      : null;
  const marks = marksOf(text, networks, known);
  const notes = markNotes(text, networks, known);

  // The cards of the links that the part leads with, as far as they can
  // be known before the post goes out: what the pages say now.
  const shown = useMemo(() => JSON.parse(previews) as Preview[], [previews]);

  return (
    <li
      className={cn(
        "flex flex-col",
        // The one part of a post takes the room that there is, to click
        // into. The parts of a thread are as high as their text.
        alone ? "flex-1" : "border-b",
        dropTarget && "bg-primary/10 inset-ring-2 inset-ring-primary",
      )}
      data-drop-part={part.id}
      data-drop-target={dropTarget || undefined}
    >
      {/* The field, and behind it the layer that tints its links,
          mentions and hashtags: the same text in the same letters. */}
      <div className={cn("relative flex flex-col", alone && "flex-1")}>
        <MarkLayer text={text} marks={marks} className={partLetters} />
        <textarea
          ref={field}
          dir="auto"
          data-part={part.id}
          aria-label={label}
          // With what the publish panel says of where the draft goes, and
          // of one that was in the queue, where it does: "New draft" and
          // "Edit" there lead into this field.
          aria-describedby={
            [
              index === 0 && `${part.postId}-goes ${part.postId}-was`,
              notes.length > 0 && `${part.id}-notes`,
            ]
              .filter(Boolean)
              .join(" ") || undefined
          }
          placeholder={index === 0 ? "Write something…" : "Go on…"}
          {...limited}
          rows={alone ? undefined : 2}
          className={cn(
            // Over the layer, and as high as its text: a field that
            // scrolled would move its letters away from their tints.
            "relative field-sizing-content w-full resize-none overflow-hidden bg-transparent outline-none placeholder:text-muted-foreground",
            partLetters,
            alone ? "min-h-24 flex-1" : "min-h-16",
          )}
          onPaste={(event) => {
            // An image that is pasted goes into the part. Text is the
            // field's to take, as ever.
            const files = filesOf(event.clipboardData);
            if (files.length === 0) return;
            event.preventDefault();
            void attach(part.id, images, files);
          }}
          onSelect={(event) => {
            const { selectionStart, selectionEnd } = event.currentTarget;
            selection.current = [selectionStart, selectionEnd];
          }}
          onKeyDown={(event) => {
            // A key that composes a character is the input method's: ↓ and
            // ↑ go through its candidates, ⌫ and Escape take back what it
            // holds, Enter takes a candidate. None of them is for the
            // thread. Safari says 229 for the key that ends a composition,
            // after it has said that the composition is over.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            const { selectionStart, selectionEnd, value } = event.currentTarget;
            const plain =
              !event.shiftKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.ctrlKey;
            if (event.key === "Escape") {
              // The one key that is not for the text.
              event.preventDefault();
              actions.leave();
            } else if (
              event.key === "Enter" &&
              withMod(event.nativeEvent) &&
              event.shiftKey &&
              !event.repeat
            ) {
              event.preventDefault();
              actions.addAfter(part);
            } else if (
              event.key === "ArrowUp" &&
              plain &&
              selectionStart === 0 &&
              selectionEnd === 0
            ) {
              // At the very beginning of a part, up is the part before.
              if (actions.go(part, -1)) event.preventDefault();
            } else if (
              event.key === "ArrowDown" &&
              plain &&
              selectionStart === value.length &&
              selectionEnd === value.length
            ) {
              if (actions.go(part, 1)) event.preventDefault();
            } else if (
              event.key === "Backspace" &&
              plain &&
              value === "" &&
              !alone &&
              !event.repeat
            ) {
              // Nothing left to delete in it: the part itself goes.
              event.preventDefault();
              actions.remove(part);
            }
          }}
        />
      </div>
      {notes.length > 0 && (
        // What the field is described by, for whoever does not see the
        // tints. The list has no name of its own: a name would be read
        // in place of the notes.
        <div
          id={`${part.id}-notes`}
          data-mark-notes=""
          className="px-4 pb-1 text-xs text-muted-foreground md:px-6"
        >
          <span className="sr-only">What a network takes for text: </span>
          <ul className="flex flex-col gap-0.5">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
      )}
      {shown.map((preview) => (
        <LinkPreview
          key={preview.link}
          preview={preview}
          cards={answers.cards}
          workspace={workspace}
        />
      ))}
      <PartImagesField
        partId={part.id}
        images={images}
        label={alone ? "the post" : `part ${number}`}
        limits={limits}
        hasLink={marks.some(({ kind }) => kind === "link")}
        parts={count}
        joinedCard={joinedCard}
        onRemove={(image) => actions.removeImage(part, image)}
      />
      <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-2 text-xs text-muted-foreground md:px-6">
        {!alone && (
          <span className="tabular-nums">
            {number}/{count}
          </span>
        )}
        {meters.length === 0 ? (
          <span className="tabular-nums">
            {characters === 1 ? "1 character" : `${characters} characters`}
          </span>
        ) : (
          meters.map((meter) => <Counter key={meter.key} meter={meter} />)
        )}
        {offer && (
          <Button
            variant="outline"
            size="xs"
            aria-describedby={offer.note ? `${part.id}-split` : undefined}
            onClick={() => actions.split(part)}
          >
            {alone ? "Split into a thread" : `Split part ${number}`}
          </Button>
        )}
        <span className="ml-auto flex items-center gap-0.5">
          {!alone && (
            <>
              <Hint label="Move up" keys={[]}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Move part ${number} up`}
                  disabled={index === 0}
                  onClick={() => actions.move(part, -1)}
                >
                  <ArrowUp aria-hidden="true" />
                </Button>
              </Hint>
              <Hint label="Move down" keys={[]}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Move part ${number} down`}
                  disabled={index === count - 1}
                  onClick={() => actions.move(part, 1)}
                >
                  <ArrowDown aria-hidden="true" />
                </Button>
              </Hint>
              <Hint label="Remove part" keys={[]}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove part ${number}`}
                  onClick={() => actions.remove(part)}
                >
                  <X aria-hidden="true" />
                </Button>
              </Hint>
            </>
          )}
          <Hint label="Add a part below" keys={[modKey, "⇧", "↵"]}>
            <Button
              variant="ghost"
              size={alone ? "sm" : "icon-sm"}
              aria-label={
                alone ? "Add a part" : `Add a part after part ${number}`
              }
              disabled={count >= maxParts}
              onClick={() => actions.addAfter(part)}
            >
              <Plus aria-hidden="true" />
              {alone && "Add part"}
            </Button>
          </Hint>
        </span>
        {offer?.note && (
          <p id={`${part.id}-split`} className="w-full break-words">
            {offer.note}
          </p>
        )}
      </div>
    </li>
  );
});

/**
 * The card of a link that a part leads with, as the page of the link
 * makes it now: what pigy sends with the post where a network shows the
 * card that it is sent, with the networks that show the post with it.
 * Only the Worker reads a picture, at publication. The editor sees
 * whether the page offers one, never its address.
 *
 * It asks for the card itself, through the answers of its editor: a
 * thread whose parts lead to the same page asks once. Until an answer is
 * there it shows nothing. A question that got no answer says so, and not
 * that the page could not be read, which nobody has tried.
 */
function LinkPreview({
  preview: { link, networks },
  cards,
  workspace,
}: {
  preview: Preview;
  cards: Answers<LinkCard | null>;
  workspace: { id: string; environment: "live" | "sandbox" };
}) {
  const asked = useAsked(cards, link, () => fetchLinkCard(workspace.id, link));
  if (asked.state === "waiting") return null;
  let host = link;
  try {
    host = new URL(link).host;
  } catch {
    // Shown as it is written.
  }
  const card = asked.state === "answered" ? asked.answer : null;
  return (
    <section
      aria-label="Link preview"
      className="mx-4 mb-2 flex flex-col gap-1 text-xs text-muted-foreground md:mx-6"
    >
      {card ? (
        <>
          <div className="flex max-w-md flex-col gap-0.5 rounded-md border px-3 py-2">
            <span
              dir="auto"
              className="line-clamp-2 text-sm font-medium break-words text-foreground"
            >
              {card.title}
            </span>
            {card.description && (
              <span dir="auto" className="line-clamp-2 break-words">
                {card.description}
              </span>
            )}
            <span className="truncate">{host}</span>
          </div>
          <p>{cardNote(networks)}</p>
          {card.hasPicture &&
            networks.some((network) => cardMaker[network] === "pigy") && (
              <p>
                pigy will try to include the page’s picture when it publishes
                the preview.
              </p>
            )}
        </>
      ) : asked.state === "unasked" ? (
        <p>
          <span className="break-all">{host}</span>: {unaskedNote[asked.why]}
        </p>
      ) : (
        <p>
          No preview: pigy could not read the page at{" "}
          <span className="break-all">{host}</span>. The post goes out with its
          link all the same.
          {workspace.environment === "sandbox" &&
            ` The sandbox reaches a simulated web only: ${sandboxLink} is a page of it.`}
        </p>
      )}
    </section>
  );
}

/**
 * How long a part is for the accounts of one network, against what they
 * take: plain while it fits, a warning near the limit and an error over
 * it.
 */
function Counter({ meter }: { meter: Meter }) {
  const { label, count, max, tone, description } = meter;
  return (
    <span
      title={description}
      data-tone={tone}
      className={cn(
        "tabular-nums",
        tone === "near" && "text-amber-700 dark:text-amber-400",
        tone === "over" && "font-medium text-destructive",
      )}
    >
      <span aria-hidden="true">
        {label} {count}/{max}
      </span>
      <span className="sr-only">
        {description}
        {tone === "over"
          ? ", over the limit"
          : tone === "near"
            ? ", near the limit"
            : ""}
      </span>
    </span>
  );
}

/** A tooltip that names what a button does and the keys for it. */
function Hint({
  label,
  keys,
  children,
}: {
  label: string;
  keys: string[];
  children: React.ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent>
        {label}
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

function Shortcut({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <>
      <dt className="flex justify-end gap-1">
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
      </dt>
      <dd className="text-muted-foreground">{children}</dd>
    </>
  );
}

/** What the keyboard does on this screen, where the editor would be. */
function Shortcuts() {
  return (
    <div className="m-auto p-6">
      <h2 className="sr-only">Keyboard shortcuts</h2>
      <dl className="grid grid-cols-[auto_auto] items-center gap-x-4 gap-y-2">
        <Shortcut keys={["C"]}>New draft</Shortcut>
        <Shortcut keys={["↑", "↓"]}>Move through the drafts</Shortcut>
        <Shortcut keys={["↵"]}>Write in the open draft</Shortcut>
        <Shortcut keys={[modKey, "⇧", "↵"]}>
          Add a part below, for a thread
        </Shortcut>
        <Shortcut keys={["↑", "↓"]}>
          At the edge of a part: to the part next to it
        </Shortcut>
        <Shortcut keys={["Esc"]}>Leave the text, then close the draft</Shortcut>
        <Shortcut keys={["⌫"]}>Delete the draft of the row</Shortcut>
        <Shortcut keys={[modKey, "↵"]}>Publish the open draft</Shortcut>
        <Shortcut keys={[modKey, "Z"]}>Bring a deleted draft back</Shortcut>
        <Shortcut keys={[modKey, "K"]}>All commands</Shortcut>
      </dl>
    </div>
  );
}
