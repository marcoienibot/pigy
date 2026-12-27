import { environments, type Row } from "@pigy/core";
import {
  useNavigate,
  useRouteContext,
  useRouter,
} from "@tanstack/react-router";
import { defaultFilter } from "cmdk";
import {
  Bell,
  CalendarClock,
  Download,
  Globe,
  ListPlus,
  ListStart,
  Monitor,
  Moon,
  Pause,
  PenLine,
  Play,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Share2,
  Sun,
  UserPlus,
  Zap,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  use,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { type Theme, useTheme } from "@/components/theme-provider";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";
import { Kbd } from "@/components/ui/kbd";
import { environmentIcons } from "@/components/workspace-switch";
import { overChannels } from "@/lib/channels";
import { focusWhenOpened, useNewDraft } from "@/lib/drafts";
import { useEditorCommands } from "@/lib/editor-commands";
import { findPosts, postLabel, selectPostTexts } from "@/lib/find-posts";
import { useInstall } from "@/lib/install";
import {
  dialogIsOpen,
  modKey,
  takeFocus,
  useKeyDown,
  useShortcuts,
  withMod,
} from "@/lib/keyboard";
import { namedScreen } from "@/lib/palette";
import { selectQueuePaused, selectSchedule } from "@/lib/queue";
import { useReloadToUpdate, useUpdateOffer } from "@/lib/reload-to-update";
import { useSwitchWorkspace } from "@/lib/switch-workspace";
import { useNow } from "@/lib/time";
import { environmentLabels, hasScreen } from "@/lib/workspace";
import { useMutate, useSynced } from "@/sync/react";

const screens = [
  { to: "/inbox", label: "Inbox", icon: Bell },
  { to: "/", label: "Drafts", icon: PenLine },
  { to: "/queue", label: "Queue", icon: CalendarClock },
  { to: "/sent", label: "Sent", icon: Send },
  { to: "/channels", label: "Channels", icon: Share2 },
  { to: "/simulator", label: "Simulator", icon: Globe },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

const themes: { theme: Theme; label: string; icon: typeof Sun }[] = [
  { theme: "light", label: "Light", icon: Sun },
  { theme: "dark", label: "Dark", icon: Moon },
  { theme: "system", label: "System", icon: Monitor },
];

const PaletteContext = createContext<(() => void) | null>(null);

// Posts have matched already. Give them all the same, last score so
// cmdk keeps their order and counts them for "Nothing found." too.
// forceMount would show them without counting them.
const filter: typeof defaultFilter = (value, search, keywords) =>
  value.startsWith("post:")
    ? Number.MIN_VALUE
    : defaultFilter(value, search.trim(), keywords);

/** Returns the function that opens the command palette. */
export function useOpenCommandPalette(): () => void {
  const open = use(PaletteContext);
  if (!open) throw new Error("The command palette is not mounted");
  return open;
}

/**
 * The command palette: what the app can do on every screen, to search by
 * name. It opens with ⌘K or Ctrl+K, also while typing, and from whatever
 * calls `useOpenCommandPalette()` below it. The shortcuts that work on
 * every screen are here too.
 *
 * It does not open over another dialog. What that dialog asks comes
 * first, and a command would change the app behind it: going to another
 * screen or to the other workspace takes away the screen that a request
 * of the dialog is to answer on. The shortcuts keep to the same rule, the
 * one below and those of the screens: `useShortcuts` hands out no key
 * press while a dialog is open.
 */
export function CommandPalette({ children }: { children: ReactNode }) {
  const [open, setOpenState] = useState(false);
  // What is typed into the palette, which begins empty every time.
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const setOpen = useCallback((open: boolean) => {
    setOpenState(open);
    if (!open) {
      setSearch("");
      setSelected("");
    }
  }, []);
  const navigate = useNavigate();
  const router = useRouter();
  const newDraft = useNewDraft();
  const { theme: current, setTheme } = useTheme();
  const { workspace } = useRouteContext({ from: "/_app" });
  const switchWorkspace = useSwitchWorkspace();
  // What is offered only when there is something to do: see the same two
  // in Settings.
  const install = useInstall();
  const update = useUpdateOffer();
  const { reload } = useReloadToUpdate();
  // What the editor offers for the draft that is open, if one is and it
  // can go out.
  const editor = useEditorCommands();
  const paused = useSynced(selectQueuePaused);
  const mutate = useMutate();
  /** The screens that the workspace has. */
  const shown = screens.filter(({ to }) =>
    hasScreen(workspace.environment, to),
  );
  const named = namedScreen(search, shown);

  useKeyDown((event) => {
    if (withMod(event) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (open) setOpen(false);
      else if (!dialogIsOpen()) setOpen(true);
    }
  });
  // The one command with a key of its own on every screen.
  useShortcuts((event) => {
    if (event.key.toLowerCase() === "c") {
      event.preventDefault();
      newDraft();
    }
  });

  /** Closes the palette, then does what was chosen. */
  const run = (command: () => void) => () => {
    setOpen(false);
    command();
  };
  const show = useMemo(() => () => setOpen(true), [setOpen]);
  const openPost = async ({ id, status }: Row<"post">) => {
    setOpen(false);
    const { pathname, search } = router.state.location;
    const draft = status === "draft";
    const to = draft ? "/" : status === "scheduled" ? "/queue" : "/sent";
    const again =
      pathname === to && (draft ? search.draft : search.post) === id;
    if (!draft) {
      // The screens lead to the post when the address begins to name it.
      // For the same post again, the address first names none: the list may
      // have gone elsewhere since, and the post may not be on the page.
      if (again) await navigate({ to, search: {}, replace: true });
      void navigate({ to, search: { post: id }, replace: again });
    } else if (again) {
      // The editor is there. The dialog has to let go of the keyboard first.
      requestAnimationFrame(() =>
        takeFocus(document.querySelector<HTMLElement>("textarea[data-part]")),
      );
    } else {
      focusWhenOpened(id);
      void navigate({ to: "/", search: { draft: id } });
    }
  };

  return (
    <PaletteContext value={show}>
      {children}
      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        title="Commands"
        description="Find a command, a screen or a post in this workspace."
      >
        <Command
          label="Search commands, screens and posts"
          filter={filter}
          value={selected}
          onValueChange={setSelected}
        >
          <CommandInput
            placeholder="Search commands, screens and posts…"
            value={search}
            onValueChange={setSearch}
          />
          <CommandList>
            <CommandEmpty>Nothing found.</CommandEmpty>
            {/* A screen whose name is typed in full, before everything
                else that matches: Enter takes the first of the list, and
                somebody who types "queue" means the Queue screen, not
                the command that pauses the queue. The palette library
                lists its groups in the order that they are written in,
                whatever matches best, so the screen is written first. */}
            {named && (
              <CommandGroup heading="Go to">
                <CommandItem
                  value={`Go to ${named.label}`}
                  onSelect={run(() => void navigate({ to: named.to }))}
                >
                  <named.icon aria-hidden="true" />
                  {named.label}
                </CommandItem>
              </CommandGroup>
            )}
            <CommandGroup heading="Drafts">
              <CommandItem onSelect={run(() => newDraft())}>
                <Plus aria-hidden="true" />
                New draft
                <CommandShortcut>
                  <Kbd>C</Kbd>
                </CommandShortcut>
              </CommandItem>
            </CommandGroup>
            <CommandGroup heading="Schedule">
              {editor && (
                <>
                  <CommandItem
                    keywords={["time", "date", "later"]}
                    onSelect={run(editor.schedule)}
                  >
                    <CalendarClock aria-hidden="true" />
                    Schedule…
                    <CommandShortcut>
                      <Kbd>{modKey}</Kbd>
                      <Kbd>⇧</Kbd>
                      <Kbd>S</Kbd>
                    </CommandShortcut>
                  </CommandItem>
                  <CommandItem
                    keywords={["slot", "later"]}
                    onSelect={run(editor.enqueue)}
                  >
                    <ListPlus aria-hidden="true" />
                    Add to queue
                  </CommandItem>
                  <CommandItem
                    keywords={["queue", "first", "slot"]}
                    onSelect={run(editor.shareNext)}
                  >
                    <ListStart aria-hidden="true" />
                    Share next
                  </CommandItem>
                </>
              )}
              <CommandItem
                keywords={["hold", "stop", "resume", "continue"]}
                onSelect={run(() =>
                  mutate("queue.setPaused", { paused: !paused }),
                )}
              >
                {paused ? (
                  <Play aria-hidden="true" />
                ) : (
                  <Pause aria-hidden="true" />
                )}
                {paused ? "Resume the queue" : "Pause the queue"}
              </CommandItem>
              <CommandItem
                keywords={["slots", "times", "time zone", "timezone"]}
                onSelect={run(
                  () => void navigate({ to: "/settings/schedule" }),
                )}
              >
                <Settings aria-hidden="true" />
                Posting schedule
              </CommandItem>
              <CommandItem
                keywords={["key", "token", "script", "rest"]}
                onSelect={run(() => void navigate({ to: "/settings/api" }))}
              >
                <Settings aria-hidden="true" />
                API keys
              </CommandItem>
              <CommandItem
                keywords={["audit", "history", "log", "published"]}
                onSelect={run(() => void navigate({ to: "/settings/record" }))}
              >
                <Settings aria-hidden="true" />
                Publishing record
              </CommandItem>
              <CommandItem
                keywords={["month", "agenda"]}
                onSelect={run(() => void navigate({ to: "/queue/calendar" }))}
              >
                <CalendarClock aria-hidden="true" />
                Calendar
              </CommandItem>
            </CommandGroup>
            <CommandGroup heading="Channels">
              <CommandItem
                onSelect={run(
                  () =>
                    void navigate({
                      to: "/channels",
                      search: { add: true },
                      // On the Channels screen the dialog opens over the
                      // screen, as its own button opens it, and closing
                      // it leads back to the screen: the entry says so.
                      // The palette does not open over a dialog, so the
                      // screen is there without one.
                      ...(router.history.location.pathname === "/channels" && {
                        state: overChannels,
                      }),
                    }),
                )}
              >
                <UserPlus aria-hidden="true" />
                Connect an account
              </CommandItem>
            </CommandGroup>
            {/* The simulator is the sandbox's: live has none. */}
            {hasScreen(workspace.environment, "/simulator") && (
              <CommandGroup heading="Simulator">
                <CommandItem
                  keywords={["sandbox", "feed", "published"]}
                  onSelect={run(() => void navigate({ to: "/simulator" }))}
                >
                  <Globe aria-hidden="true" />
                  Simulated feeds
                </CommandItem>
                <CommandItem
                  keywords={["sandbox", "fault", "failure", "error"]}
                  onSelect={run(
                    () => void navigate({ to: "/simulator/failures" }),
                  )}
                >
                  <Zap aria-hidden="true" />
                  Make the next publish fail
                </CommandItem>
              </CommandGroup>
            )}
            <CommandGroup heading="Workspace">
              {environments
                .filter((environment) => environment !== workspace.environment)
                .map((environment) => {
                  const Icon = environmentIcons[environment];
                  return (
                    <CommandItem
                      key={environment}
                      keywords={["workspace"]}
                      onSelect={run(() => switchWorkspace(environment))}
                    >
                      <Icon aria-hidden="true" />
                      Switch to {environmentLabels[environment].toLowerCase()}
                    </CommandItem>
                  );
                })}
            </CommandGroup>
            <CommandGroup heading="Go to">
              {shown
                // Not a second time, where it is listed first.
                .filter((screen) => screen !== named)
                .map(({ to, label, icon: Icon }) => (
                  <CommandItem
                    key={to}
                    value={`Go to ${label}`}
                    onSelect={run(() => void navigate({ to }))}
                  >
                    <Icon aria-hidden="true" />
                    {label}
                  </CommandItem>
                ))}
            </CommandGroup>
            <CommandGroup heading="Theme">
              {themes.map(({ theme, label, icon: Icon }) => (
                <CommandItem
                  key={theme}
                  value={`Theme ${label}`}
                  data-checked={theme === current}
                  onSelect={run(() => setTheme(theme))}
                >
                  <Icon aria-hidden="true" />
                  {label}
                </CommandItem>
              ))}
            </CommandGroup>
            {(install || update) && (
              <CommandGroup heading="App">
                {install && (
                  <CommandItem onSelect={run(install)}>
                    <Download aria-hidden="true" />
                    Install pigy
                  </CommandItem>
                )}
                {update && (
                  <CommandItem onSelect={run(reload)}>
                    <RefreshCw aria-hidden="true" />
                    Reload to update pigy
                  </CommandItem>
                )}
              </CommandGroup>
            )}
            {open && search.trim() !== "" && (
              <MatchingPosts
                search={search}
                openPost={openPost}
                selected={selected}
                select={setSelected}
              />
            )}
          </CommandList>
          <div className="flex items-center justify-end gap-3 border-t px-3 py-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> to move
            </span>
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd> to run
            </span>
            <span className="flex items-center gap-1">
              <Kbd>{modKey}</Kbd>
              <Kbd>K</Kbd> to close
            </span>
          </div>
        </Command>
      </CommandDialog>
    </PaletteContext>
  );
}

/** Only while the palette is open and there is something to look for. */
function MatchingPosts({
  search,
  openPost,
  selected,
  select,
}: {
  search: string;
  openPost: (post: Row<"post">) => void;
  selected: string;
  select: (value: string) => void;
}) {
  const texts = useSynced(selectPostTexts);
  const schedule = useSynced(selectSchedule);
  const now = useNow();
  const { posts, more } = useMemo(
    () => findPosts(texts, search),
    [texts, search],
  );
  // Typing picks the first match as usual. If a change on another
  // device takes away the selected post, Enter must not run a command
  // in its place. Let cmdk finish removing the items and choosing its
  // default before giving the choice to another post, or to nothing.
  const previous = useRef(search);
  useLayoutEffect(() => {
    const same = previous.current === search;
    previous.current = search;
    if (
      same &&
      selected.startsWith("post:") &&
      !posts.some(({ post }) => `post:${post.id}` === selected)
    ) {
      // With an empty value cmdk picks a command when a post comes
      // back. "post:" names no item but keeps the choice here.
      const next = `post:${posts[0]?.post.id ?? ""}`;
      if (next === selected) return;
      queueMicrotask(() => {
        // The next key can be Enter, before another render.
        flushSync(() => select(next));
        document
          .querySelector('[cmdk-item][aria-selected="true"]')
          ?.scrollIntoView({ block: "nearest" });
      });
    }
  }, [posts, search, selected, select]);
  if (!posts.length) return null;
  return (
    <CommandGroup
      heading={more ? `Posts · More than ${posts.length} matches` : "Posts"}
    >
      {posts.map((entry) => {
        const { post, snippet } = entry;
        const { id, status } = post;
        const Icon =
          status === "draft"
            ? PenLine
            : status === "scheduled"
              ? CalendarClock
              : Send;
        return (
          <CommandItem
            key={id}
            value={`post:${id}`}
            onSelect={() => openPost(post)}
          >
            <Icon aria-hidden="true" />
            <span className="min-w-0">
              <span className="block text-xs text-muted-foreground">
                {postLabel(entry, schedule, now)}
              </span>
              <span dir="auto" className="line-clamp-3 text-left wrap-anywhere">
                {snippet.map(({ start, text, match }) =>
                  match ? (
                    <mark
                      key={start}
                      className="rounded-xs bg-amber-200/70 font-medium text-inherit dark:bg-amber-400/25"
                    >
                      {text}
                    </mark>
                  ) : (
                    text
                  ),
                )}
              </span>
            </span>
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}
