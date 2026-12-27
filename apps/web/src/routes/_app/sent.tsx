import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ChevronDown,
  CopyPlus,
  ExternalLink,
  Eye,
  Heart,
  LoaderCircle,
  type LucideIcon,
  MessageCircle,
  Quote,
  Repeat2,
  Trash2,
} from "lucide-react";
import {
  createContext,
  memo,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Avatar } from "@/components/avatar";
import { PostImages } from "@/components/image-strip";
import { MarkedText } from "@/components/marked-text";
import { EmptyState, Page } from "@/components/page";
import { VersionParts } from "@/components/post-versions";
import { ShowMore } from "@/components/show-more";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { Channel } from "@/lib/channels";
import { contentToReuse, makeDraft } from "@/lib/copy-post";
import { focusWhenOpened } from "@/lib/drafts";
import { takeFocus, useShortcuts } from "@/lib/keyboard";
import { useLongList } from "@/lib/long-list";
import { marksOf } from "@/lib/markup";
import { networkInfo } from "@/lib/networks";
import { undoMs } from "@/lib/notices";
import { emptyPost } from "@/lib/post-name";
import {
  canDelete,
  compactCount,
  ownTextHeading,
  partsJoined,
  postStatusWords,
  postTimeWord,
  publishedPosts,
  type SentPost,
  type SentStats,
  type SentTarget,
  type StatCount,
  type StatName,
  type StatusWords,
  selectSent,
  serverHas,
  takesLong,
  targetExplanation,
  targetStatusWords,
} from "@/lib/sent";
import { timeAgo, useNow, whenAgo } from "@/lib/time";
import { cn } from "@/lib/utils";
import { versionsLabel } from "@/lib/versions";
import {
  useConfirmed,
  useMutate,
  useSynced,
  useSyncedNow,
  useSyncState,
  useTogether,
} from "@/sync/react";

type SentSearch = {
  /** The ID of a post to bring into view, such as one just published. */
  post?: string;
};

export const Route = createFileRoute("/_app/sent")({
  validateSearch: (search): SentSearch =>
    typeof search.post === "string" ? { post: search.post } : {},
  component: Sent,
});

/**
 * One clock for every time that the list shows, read by `Ago` and
 * `Explanation` alone: its tick renders those and not the items around them.
 */
const Now = createContext(0);

/** How long ago `time` was: `whenAgo` in a sentence, `timeAgo` by itself. */
function Ago({ time, say }: { time: number; say: typeof timeAgo }) {
  return say(time, use(Now));
}

/**
 * The posts that were published, newest first, each with where it went and
 * how that went: in words, with links to what was published, and "Retry"
 * where a delivery failed. Read from the local copy, where the server
 * reports each delivery as it goes on, so the progress shows as it happens.
 */
function Sent() {
  const { workspace } = Route.useRouteContext();
  const { post: wanted } = Route.useSearch();
  const sandbox = workspace.environment === "sandbox";
  const posts = useSynced(selectSent);
  const long = useLongList(posts, wanted);
  const offline = useSyncState().connection === "offline";
  // The post that the person is asked about before it is deleted, and the
  // one next to it, where the keyboard goes when it is gone.
  const [deleting, setDeleting] = useState<SentPost | null>(null);
  const next = useRef<string>(undefined);
  const tablesNow = useSyncedNow();
  // The same function on every render, which every item is handed.
  const askToDelete = useCallback(
    (post: SentPost) => {
      const posts = selectSent(tablesNow());
      const index = posts.indexOf(post);
      next.current = (posts[index + 1] ?? posts[index - 1])?.id;
      setDeleting(post);
    },
    [tablesNow],
  );
  const mutate = useMutate();
  const together = useTogether();
  const navigate = Route.useNavigate();
  // The screen goes with the first press, and a second one that comes
  // before that would make another draft.
  const reused = useRef(false);
  const reuse = useCallback(
    ({ id }: SentPost) => {
      if (reused.current) return;
      reused.current = true;
      const tables = tablesNow();
      const { content, missing } = contentToReuse(tables, id);
      const draft = together(() => makeDraft(mutate, content, tables.channel));
      if (missing) {
        toast("Not everything could be copied", {
          description: missing,
          // As long as an Undo is offered: it has to be read.
          duration: undoMs,
        });
      }
      // The button goes with the screen, and the keyboard into the text.
      focusWhenOpened(draft);
      void navigate({ to: "/", search: { draft } });
    },
    [mutate, together, tablesNow, navigate],
  );
  const list = useRef<HTMLOListElement>(null);
  const now = useNow();

  const itemOf = (id: string) =>
    list.current?.querySelector<HTMLElement>(`[data-post="${id}"]`);
  const focusItem = (id: string) => itemOf(id)?.focus();
  /** Takes the keyboard to a post, which may not be on the page yet. */
  const goTo = (post: SentPost | undefined) => {
    if (!post) return;
    long.reveal(post.id);
    focusItem(post.id);
  };

  // The post that the address names is brought into view and given the
  // focus, once: the person came here for it.
  const found = posts.some(({ id }) => id === wanted);
  const shown = useRef<string>(undefined);
  useEffect(() => {
    if (!wanted || !found) {
      shown.current = undefined;
      return;
    }
    if (shown.current === wanted) return;
    shown.current = wanted;
    const item = list.current?.querySelector<HTMLElement>(
      `[data-post="${wanted}"]`,
    );
    item?.scrollIntoView({ block: "nearest" });
    // Also from the "View" of a notice.
    takeFocus(item);
  }, [wanted, found]);

  /** The post whose item has the focus, or holds it. */
  const focused = (event: KeyboardEvent) => {
    const item = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-post]",
    );
    return posts.find((post) => post.id === item?.dataset.post);
  };

  useShortcuts((event) => {
    const current = focused(event);
    const index = current ? posts.indexOf(current) : -1;
    switch (event.key.toLowerCase()) {
      case "j":
      case "arrowdown":
        goTo(posts[Math.min(posts.length - 1, index + 1)]);
        break;
      case "k":
      case "arrowup":
        goTo(posts[Math.max(0, index - 1)]);
        break;
      case "backspace":
      case "delete":
        if (!current || !canDelete(current)) return;
        askToDelete(current);
        break;
      default:
        return;
    }
    event.preventDefault();
  });

  return (
    <Page title="Sent">
      <div className="mx-auto flex max-w-2xl flex-col gap-3">
        {offline && (
          <p
            role="status"
            className="rounded-lg border px-3 py-2 text-muted-foreground"
          >
            You are offline. What is shown is what this device knows: what you
            published on it goes out, and the progress of every post shows here,
            when it is back online.
          </p>
        )}
        {posts.length === 0 ? (
          <EmptyState
            title="Nothing sent yet"
            description={
              sandbox
                ? "Posts that you publish appear here, with where each one went. In the sandbox they go to simulated accounts, whose feeds the simulator shows."
                : "Posts that you publish appear here, with where each one went."
            }
          >
            {sandbox && (
              <Link to="/simulator" className="underline underline-offset-4">
                Open the simulator
              </Link>
            )}
          </EmptyState>
        ) : (
          <Now value={now}>
            <ShowMore above list={long} what="posts" focus={focusItem} />
            <ol
              ref={list}
              aria-label="Sent posts"
              className="flex flex-col gap-3"
              {...long.keeps}
            >
              {long.shown.map((post, index) => (
                // A screen reader says how many posts there are, and not
                // how many of them are on the page.
                <li
                  key={post.id}
                  aria-setsize={posts.length}
                  aria-posinset={long.start + index + 1}
                >
                  <SentItem
                    post={post}
                    sandbox={sandbox}
                    wanted={post.id === wanted}
                    onReuse={reuse}
                    onDelete={askToDelete}
                  />
                </li>
              ))}
            </ol>
            <ShowMore list={long} what="posts" focus={focusItem} />
            {/* Where the keys are said: a phone has none. */}
            <p className="hidden items-center justify-center gap-1.5 text-xs text-muted-foreground md:flex">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> move through the posts ·<Kbd>⌫</Kbd> deletes one
            </p>
          </Now>
        )}
      </div>
      <DeleteDialog
        post={deleting}
        onClose={() => setDeleting(null)}
        focusAfter={() => (next.current && itemOf(next.current)) || true}
      />
    </Page>
  );
}

const tones: Record<StatusWords["tone"], string> = {
  busy: "text-muted-foreground",
  good: "text-emerald-700 dark:text-emerald-400",
  bad: "text-destructive",
  unsure: "text-amber-700 dark:text-amber-400",
};

/** A status in words, in its colour. */
function Status({ words }: { words: StatusWords }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
        tones[words.tone],
      )}
    >
      {words.tone === "busy" && (
        <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
      )}
      {words.label}
    </span>
  );
}

/**
 * A post of the list. It renders again when `selectSent` hands out another
 * object for it, which it does when something of the post has changed.
 */
const SentItem = memo(function SentItem({
  post,
  sandbox,
  wanted,
  onReuse,
  onDelete,
}: {
  post: SentPost;
  sandbox: boolean;
  /** The address names this post. */
  wanted: boolean;
  /** Makes a new draft of the post. */
  onReuse: (post: SentPost) => void;
  onDelete: (post: SentPost) => void;
}) {
  const textId = `${post.id}-text`;
  const words = postStatusWords(post);
  const versions = versionsLabel(post.versions);
  // Those that got the text that is shown.
  const networks = post.targets.flatMap(({ channel, ownText }) =>
    channel && !ownText ? [channel.network] : [],
  );
  const joined = partsJoined(post);
  // Whether all parts are shown, and not the first alone.
  const [open, setOpen] = useState(false);

  return (
    <article
      data-post={post.id}
      aria-labelledby={textId}
      // Reached with ↑ and ↓, and from a link that names it.
      tabIndex={-1}
      className={cn(
        "rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-ring",
        wanted && "border-primary/50",
      )}
    >
      <header className="flex items-start gap-2 px-3 pt-2.5">
        <p
          id={textId}
          dir="auto"
          className={
            open
              ? // Its parts take the place, and it goes on being called this.
                "hidden"
              : "line-clamp-6 min-w-0 flex-1 break-words whitespace-pre-wrap"
          }
        >
          {!post.inWords ? (
            // The name of its images, or of a post with nothing in it.
            post.title || (
              <span className="text-muted-foreground">{emptyPost}</span>
            )
          ) : (
            // Its links, mentions and hashtags, as the networks that
            // got this text take them.
            <MarkedText
              text={post.title}
              marks={marksOf(post.title, networks)}
            />
          )}
        </p>
        {open && (
          <VersionParts
            parts={post.parts}
            networks={networks}
            label="All parts"
            joined={joined}
            className="min-w-0 flex-1 gap-3"
          />
        )}
        {/* Not while it is on its way: what comes of it is not known. */}
        {canDelete(post) && (
          <div className="-mt-1 -mr-1.5 flex">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Use as new draft"
                    onClick={() => onReuse(post)}
                  >
                    <CopyPlus aria-hidden="true" />
                  </Button>
                }
              />
              <TooltipContent>Use as new draft</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Delete post"
                    onClick={() => onDelete(post)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                }
              />
              <TooltipContent>
                Delete from pigy
                <Kbd>⌫</Kbd>
              </TooltipContent>
            </Tooltip>
          </div>
        )}
      </header>
      {!open && (
        <div className="px-3">
          <PostImages
            attached={post.parts.flatMap(({ attached }) => attached)}
          />
        </div>
      )}
      <p className="flex flex-wrap items-center gap-x-2 px-3 pt-1 pb-2 text-xs text-muted-foreground">
        <Status words={words} />
        <span aria-hidden="true">·</span>
        <span>
          {postTimeWord(post)} <Ago time={post.publishedAt} say={whenAgo} />
        </span>
        {post.parts.length > 1 && (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="inline-flex items-center gap-0.5 rounded-sm py-0.5 underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {joined
                ? `${post.parts.length} parts as one post`
                : `Thread of ${post.parts.length} parts`}
              <ChevronDown
                aria-hidden="true"
                className={cn("size-3.5", open && "rotate-180")}
              />
            </button>
          </>
        )}
        {versions && (
          <>
            <span aria-hidden="true">·</span>
            <span>{versions}</span>
          </>
        )}
      </p>
      {post.total && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 pb-2 text-xs text-muted-foreground">
          <span>
            {post.total.of < post.targets.length
              ? `Total of ${post.total.of} of ${post.targets.length} accounts`
              : "Total"}
          </span>
          <Counts label="Total stats" counts={post.total.counts} />
        </div>
      )}
      <ul aria-label="Where it went" className="divide-y border-t">
        {post.targets.map((target) => (
          <TargetRow key={target.id} target={target} sandbox={sandbox} />
        ))}
      </ul>
    </article>
  );
});

/** Text that goes with a link, in the style of the links of this screen. */
const linkStyle =
  "inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:underline";

/** What the status of a delivery means, where its word does not say it. */
function Explanation({ target }: { target: SentTarget }) {
  const now = use(Now);
  const { connection, outdated } = useSyncState();
  const confirmed = useConfirmed((tables) => serverHas(target, tables));
  // A window that is too old for the server waits for a reload, as its
  // sync indicator says, and not for a connection.
  const offline = connection === "offline" && !outdated;
  const words = targetExplanation(
    target,
    confirmed ? null : offline ? "offline" : "sending",
    // Said only while this device hears how the delivery goes on: it may
    // have arrived long since. The time counts also without a connection.
    target.status === "sending" &&
      takesLong(target, now) &&
      connection === "online",
  );
  return words && <p className="text-xs text-muted-foreground">{words}</p>;
}

function TargetRow({
  target,
  sandbox,
}: {
  target: SentTarget;
  sandbox: boolean;
}) {
  const mutate = useMutate();
  const { channel, status, error, published, reconnect } = target;
  const handle = channel?.handle ?? "A disconnected account";
  const network = channel && networkInfo[channel.network].label;

  return (
    <li
      // Named by its account, for whoever looks for one target of a post.
      aria-label={handle}
      className="flex items-start gap-3 px-3 py-2"
    >
      <Avatar
        name={channel?.name ?? "?"}
        src={channel?.avatarUrl ?? null}
        network={channel?.network ?? null}
        className="mt-0.5 size-7 text-[0.625rem]"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span
            className={cn(
              "min-w-0 truncate font-medium",
              !channel && "text-muted-foreground",
            )}
          >
            {handle}
          </span>
          <Status words={targetStatusWords[status]} />
          {network && (
            <span className="text-xs text-muted-foreground">
              {network}
              {target.sentAt !== null && (
                <>
                  {" · "}
                  <Ago time={target.sentAt} say={timeAgo} />
                </>
              )}
            </span>
          )}
        </div>
        {target.stats && <Stats stats={target.stats} />}
        {error && (
          <p
            className={
              status === "uncertain"
                ? "text-amber-700 dark:text-amber-400"
                : "text-destructive"
            }
          >
            {error}
          </p>
        )}
        {/* Most of a long list is sent, and has nothing to follow. */}
        {status !== "sent" && <Explanation target={target} />}
        {status === "uncertain" && channel && (
          <p className="text-xs">
            <AccountLink channel={channel} sandbox={sandbox} />
          </p>
        )}
        {reconnect && channel && (
          <p className="text-xs text-muted-foreground">
            The account has to be connected again before this can be tried
            again.{" "}
            <Link
              to="/channels"
              search={{ reconnect: channel.id }}
              className={linkStyle}
            >
              Reconnect {channel.handle}
            </Link>
          </p>
        )}
        {target.ownText && (
          <div className="text-xs">
            <p className="text-muted-foreground">{ownTextHeading(target)}</p>
            <VersionParts
              brief
              parts={target.ownText}
              networks={channel ? [channel.network] : []}
              label={`Text for ${handle}`}
              className="mt-0.5 gap-1 border-l-2 pl-2"
            />
          </div>
        )}
        {published.length > 0 && (
          <PartLinks
            target={target}
            sandbox={sandbox}
            networkLabel={network ?? "the network"}
          />
        )}
      </div>
      {target.canRetry && (
        <Button
          variant="outline"
          size="sm"
          aria-label={`Retry ${handle}`}
          onClick={(event) => {
            // The button goes with the press. The keyboard stays with the
            // post, and is not left on the page.
            event.currentTarget
              .closest<HTMLElement>("[data-post]")
              ?.focus({ preventScroll: true });
            mutate("target.retry", { id: target.id });
          }}
        >
          Retry
        </Button>
      )}
    </li>
  );
}

/** The icon of each kind of count. */
const statIcons: Record<StatName, LucideIcon> = {
  likes: Heart,
  reposts: Repeat2,
  replies: MessageCircle,
  quotes: Quote,
  views: Eye,
};

/**
 * Counts, each with its icon, small enough to fit the row of a phone. The
 * words of each are there for whoever does not see the icons.
 */
function Counts({ label, counts }: { label: string; counts: StatCount[] }) {
  return (
    <ul aria-label={label} className="flex flex-wrap items-center gap-x-3">
      {counts.map(({ name, count, label }) => {
        const Icon = statIcons[name];
        return (
          <li
            key={name}
            title={label}
            className="inline-flex items-center gap-1 tabular-nums"
          >
            <Icon aria-hidden className="size-3.5" />
            <span aria-hidden>{compactCount(count)}</span>
            <span className="sr-only">{label}</span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * What people did with a post that a delivery published, and when that was
 * read.
 */
function Stats({ stats }: { stats: SentStats }) {
  const { counts, countedAt, note, status } = stats;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
      {counts.length > 0 && <Counts label="Stats" counts={counts} />}
      {countedAt !== null && (
        <span>
          Counted <Ago time={countedAt} say={whenAgo} />
        </span>
      )}
      {status === "unavailable" && counts.length === 0 && (
        <span>Stats unavailable</span>
      )}
      {note && <p className="basis-full">{note}</p>}
    </div>
  );
}

/**
 * Where a person looks for a post whose delivery nobody knows the end of:
 * the account at its network, or in the sandbox its simulated feed.
 */
function AccountLink({
  channel: { handle, network, profileUrl },
  sandbox,
}: {
  channel: Channel;
  sandbox: boolean;
}) {
  if (sandbox) {
    return (
      <Link
        to="/simulator"
        search={{ account: handle, network }}
        className={linkStyle}
      >
        Look at {handle} in the simulated feed
      </Link>
    );
  }
  // A network that gives pigy no address of the account has one where
  // everybody finds their own posts.
  const { label, ownPosts } = networkInfo[network];
  if (!profileUrl && ownPosts) {
    return (
      <a href={ownPosts} target="_blank" rel="noreferrer" className={linkStyle}>
        Look at your posts on {label}
        <ExternalLink aria-hidden="true" className="size-3" />
      </a>
    );
  }
  if (!profileUrl) return null;
  return (
    <a href={profileUrl} target="_blank" rel="noreferrer" className={linkStyle}>
      Look at {handle}
      <ExternalLink aria-hidden="true" className="size-3" />
    </a>
  );
}

/**
 * The links to what a delivery has published: one per part, which is one
 * for an ordinary post. In the sandbox a post has no address that a
 * browser can open: the links lead to it in the simulated feed.
 */
function PartLinks({
  target,
  sandbox,
  networkLabel,
}: {
  target: SentTarget;
  sandbox: boolean;
  networkLabel: string;
}) {
  const { channel } = target;
  // A post of the network is one link, however many parts are in it.
  const posts = publishedPosts(target.published);
  const one = posts.length === 1;
  const links: ReactNode[] = posts.map(({ remoteId, url, first, last }) => {
    const label = one
      ? null
      : first === last
        ? `Part ${first}`
        : `Parts ${first}–${last}`;
    if (sandbox) {
      return (
        <Link
          key={remoteId}
          to="/simulator"
          search={{
            ...(channel && {
              account: channel.handle,
              network: channel.network,
            }),
            post: remoteId,
          }}
          className={linkStyle}
        >
          {label ?? "See it in the simulated feed"}
        </Link>
      );
    }
    if (!url) {
      return label ? (
        <span key={remoteId} className="text-muted-foreground">
          {label}
        </span>
      ) : null;
    }
    return (
      <a
        key={remoteId}
        href={url}
        target="_blank"
        rel="noreferrer"
        className={linkStyle}
      >
        {label ?? `View on ${networkLabel}`}
        <ExternalLink aria-hidden="true" className="size-3" />
      </a>
    );
  });
  // A network that gives no link, for a post of one part.
  if (links.every((link) => link === null)) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {!one && (
        <span className="text-muted-foreground">
          {sandbox ? "In the simulated feed:" : "Published:"}
        </span>
      )}
      {links}
    </p>
  );
}

/**
 * Asks before a post is deleted, and says what that means: pigy forgets
 * it, and the networks keep it. There is no undo: a post that is not a
 * draft cannot be made again.
 */
function DeleteDialog({
  post,
  onClose,
  focusAfter,
}: {
  post: SentPost | null;
  onClose: () => void;
  /** Where the keyboard goes once the post is gone. */
  focusAfter: () => HTMLElement | true;
}) {
  const mutate = useMutate();
  // The post that the question is about stays in it while it closes.
  const [asked, setAsked] = useState(post);
  if (post && post !== asked) setAsked(post);
  const deleted = useRef(false);

  return (
    <AlertDialog
      open={post !== null}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <AlertDialogContent
        // The item of the post is gone, and so is the button that opened
        // the question: the keyboard goes to the post next to it.
        finalFocus={() => {
          const gone = deleted.current;
          deleted.current = false;
          return gone ? focusAfter() : true;
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this post from pigy?</AlertDialogTitle>
          <AlertDialogDescription>
            pigy forgets the post and where it went. What it published stays on
            the networks: delete it there to take it down.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (asked) {
                deleted.current = true;
                mutate("post.delete", { id: asked.id });
              }
              onClose();
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
