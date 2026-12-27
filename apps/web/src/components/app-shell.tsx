import {
  Link,
  linkOptions,
  useMatch,
  useRouteContext,
} from "@tanstack/react-router";
import {
  Bell,
  CalendarClock,
  Globe,
  PenLine,
  Send,
  Settings,
  Share2,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useSyncExternalStore,
} from "react";
import {
  CommandPalette,
  useOpenCommandPalette,
} from "@/components/command-palette";
import { unreadLabel } from "@/components/inbox-bell";
import { UploadKeeper } from "@/components/part-images";
import { Rejections } from "@/components/rejections";
import { SyncIndicator } from "@/components/sync-indicator";
import { Kbd } from "@/components/ui/kbd";
import { Toaster } from "@/components/ui/sonner";
import { UserMenu } from "@/components/user-menu";
import { SandboxBanner, WorkspaceSwitch } from "@/components/workspace-switch";
import { selectUnread } from "@/lib/inbox";
import { modKey } from "@/lib/keyboard";
import { dismissWorkspaceNotices } from "@/lib/notices";
import { cn } from "@/lib/utils";
import { hasScreen } from "@/lib/workspace";
import { useSynced } from "@/sync/react";

/**
 * The screens of the navigation. A workspace shows those that it has. The
 * bar of a phone has room for six and has six in the sandbox, so the inbox
 * is in the sidebar alone: on a phone it is the bell in the header of
 * every screen, `InboxBell`.
 */
const allNavItems = linkOptions([
  { to: "/inbox", label: "Inbox", icon: Bell },
  { to: "/", label: "Drafts", icon: PenLine },
  { to: "/queue", label: "Queue", icon: CalendarClock },
  { to: "/sent", label: "Sent", icon: Send },
  { to: "/channels", label: "Channels", icon: Share2 },
  { to: "/simulator", label: "Simulator", icon: Globe },
  { to: "/settings", label: "Settings", icon: Settings },
]);

/** The screens that the bar of a phone leaves to the header. */
const sidebarOnly: ReadonlySet<string> = new Set(["/inbox"]);

/** Opens the command palette, and says which keys do the same. */
function CommandsButton() {
  const open = useOpenCommandPalette();
  return (
    <button
      type="button"
      onClick={open}
      className="ml-auto flex h-6 items-center gap-1 rounded-md px-1 text-xs text-muted-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring"
    >
      <span className="sr-only">Commands</span>
      <Kbd>{modKey}</Kbd>
      <Kbd>K</Kbd>
    </button>
  );
}

/**
 * Sidebar on desktop, bottom tab bar on phones, and what every screen has
 * around it: the banner of the sandbox, the command palette and the
 * notices.
 */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <CommandPalette>
      <Shell>{children}</Shell>
      {/* The uploads of the workspace go on whatever screen is shown. */}
      <UploadKeeper />
    </CommandPalette>
  );
}

/**
 * Whether the sidebar is there, `md` in Tailwind, and has room between its
 * links and what it has at the bottom for a refusal that quotes a text,
 * and for the edges of two notices behind it. A phone on its side is wide
 * enough for the sidebar and too low for that. A few notices are longer,
 * the ones that say how to take pigy's access back at a network: those can
 * lie over a link, until somebody closes them.
 */
const sidebarRoom = window.matchMedia(
  "(min-width: 48rem) and (min-height: 39rem)",
);
const hasSidebarRoom = () => sidebarRoom.matches;
function onSidebarRoom(listener: () => void): () => void {
  sidebarRoom.addEventListener("change", listener);
  return () => sidebarRoom.removeEventListener("change", listener);
}

/**
 * The notices of the workspace on screen: where they are shown, and those
 * of its refused changes.
 *
 * A notice is about the workspace that it was made in, and so is what it
 * offers to do: the undo of a deleted draft would bring the draft back
 * into that workspace. So this is made anew for every workspace, like the
 * screens, with the workspace as its key. The notices of the one before
 * leave the page in the step in which the shell changes its name: none of
 * them is on screen under the name of the other, not for a moment, and
 * none can be pressed there. Taking them off through the notice library
 * would not do that. It removes a notice over several frames.
 *
 * A few notices are not about a workspace but for the person, and say
 * which workspace they are about: `lib/notices.ts`. Those are on screen
 * again in the next list, until the person closes them.
 *
 * A notice covers nothing that somebody could want to press while it
 * shows, which with an Undo is ten seconds. On a desktop it is in the part
 * of the sidebar that is empty. A phone has no such place: there the
 * notice gets a strip of its own, and the screen is that much shorter for
 * as long. The strip is at the lower end of the screen, above the bar, so
 * that nothing moves under a finger when it comes and goes. The editor of
 * a draft has its buttons there, and gets the strip at the top.
 *
 * Several notices are a pile with the newest in front, which opens under
 * the pointer. In the strip an open pile takes the room that it needs, away
 * from the edge of the screen that the strip is at, so that the newest
 * stays under the pointer. In the sidebar it can lie over the links, as
 * two long refusals do.
 */
function Notices({ inEditor }: { inEditor: boolean }) {
  // The library keeps its notices outside of React, and hands the ones
  // that nobody has dismissed to every list that is new. The next list is
  // that of another workspace, so the notices of this one end with it.
  // What is left is handed on: the notices of the person.
  useEffect(() => dismissWorkspaceNotices, []);

  const inSidebar = useSyncExternalStore(onSidebarRoom, hasSidebarRoom);
  return (
    <div className={cn("shrink-0", !inEditor && "order-1")}>
      {inSidebar ? (
        <Toaster
          position="bottom-left"
          // Above the sync indicator and the menu of the person, and as
          // wide as the sidebar with a margin.
          offset={{
            bottom: "calc(5.25rem + env(safe-area-inset-bottom))",
            left: "calc(0.5rem + env(safe-area-inset-left))",
          }}
          style={{ "--width": "13rem" } as CSSProperties}
        />
      ) : (
        <Toaster
          position="bottom-right"
          // The newest notice is in the flow and gives the strip its
          // height, and so are the others while the pile is open. How far
          // one shows behind the newest, the margin has room for.
          className={cn(
            "flex gap-2",
            inEditor ? "flex-col" : "flex-col-reverse",
            "**:data-[front=true]:relative! **:data-[front=true]:h-auto!",
            "**:data-[expanded=false]:data-[front=false]:h-full!",
            "**:data-[expanded=true]:data-[visible=true]:relative! **:data-[expanded=true]:h-auto! **:data-[expanded=true]:[--y:translateY(0)]!",
            // A low window has no room for a dialog beside the strip: there
            // the dialog, whose layer is 50, is over it.
            "[@media(max-height:36rem)]:z-40!",
          )}
          gap={8}
          mobileOffset={0}
          style={
            {
              "--width": "100%",
              position: "relative",
              inset: 0,
              width: "auto",
              margin: 8,
            } as CSSProperties
          }
        />
      )}
      <Rejections />
    </div>
  );
}

function Shell({ children }: { children: ReactNode }) {
  // From the same place as the screens, so that the navigation changes
  // with them and with the name of the workspace.
  const { workspace } = useRouteContext({ from: "/_app" });
  const navItems = allNavItems.filter(({ to }) =>
    hasScreen(workspace.environment, to),
  );
  const barItems = navItems.filter(({ to }) => !sidebarOnly.has(to));
  const unread = useSynced(selectUnread);
  // As the drafts screen has it: a draft in its address is open.
  const inEditor = useMatch({
    from: "/_app/",
    shouldThrow: false,
    select: ({ search }) => Boolean(search.draft),
  });
  return (
    // The bottom of a phone's screen is the tab bar's, below.
    <div className="flex h-dvh flex-col px-safe pt-safe md:pb-safe">
      <SandboxBanner />
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside className="hidden w-56 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground md:flex">
          <div className="flex h-11 shrink-0 items-center gap-2 px-4">
            <img
              src="/icon.svg"
              draggable={false}
              alt=""
              className="size-5 rounded-sm"
            />
            <span className="font-semibold tracking-tight">pigy</span>
            <CommandsButton />
          </div>
          <div className="px-2 pb-1.5">
            <WorkspaceSwitch placement="sidebar" />
          </div>
          {/* In a low window the links scroll, and what is under them stays
              in sight. */}
          <nav
            aria-label="Main"
            className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-0.5"
          >
            {navItems.map(({ label, icon: Icon, ...link }) => (
              <Link
                key={link.to}
                {...link}
                className={cn(
                  "flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-sidebar-foreground/70 outline-none",
                  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  "focus-visible:ring-2 focus-visible:ring-sidebar-ring",
                  "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium aria-[current=page]:text-sidebar-accent-foreground",
                )}
              >
                <Icon className="size-4 shrink-0" aria-hidden="true" />
                {label}
                {link.to === "/inbox" && unread > 0 && (
                  <span className="ml-auto rounded-full bg-destructive px-1.5 text-[11px] leading-4 font-medium text-background">
                    <span aria-hidden="true">{unreadLabel(unread)}</span>
                    <span className="sr-only">{unread} unread</span>
                  </span>
                )}
              </Link>
            ))}
          </nav>
          <div className="flex flex-col gap-0.5 p-2">
            <SyncIndicator placement="sidebar" />
            <UserMenu placement="sidebar" />
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Positioned, for the editor of a draft, which covers all of the
              screen on a phone and leaves the notices in sight. */}
          <div className="relative order-1 flex min-h-0 flex-1 flex-col">
            {children}
          </div>
          <Notices key={workspace.id} inEditor={inEditor ?? false} />
        </div>

        <nav
          aria-label="Main"
          className={cn(
            "flex shrink-0 border-t bg-background pb-safe md:hidden",
            // On a phone the editor takes this place too.
            inEditor && "hidden",
          )}
        >
          {barItems.map(({ label, icon: Icon, ...link }) => (
            <Link
              key={link.to}
              {...link}
              className={cn(
                "flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 text-xs text-muted-foreground outline-none",
                "focus-visible:bg-accent",
                "aria-[current=page]:font-medium aria-[current=page]:text-foreground",
              )}
            >
              <Icon className="size-5 shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </Link>
          ))}
        </nav>
      </div>
    </div>
  );
}
