import { useRouteContext } from "@tanstack/react-router";
import type { ReactNode, Ref } from "react";
import { InboxBell } from "@/components/inbox-bell";
import { SyncIndicator } from "@/components/sync-indicator";
import { UserMenu } from "@/components/user-menu";
import { WorkspaceSwitch } from "@/components/workspace-switch";
import { useTitle } from "@/lib/title";
import { cn } from "@/lib/utils";

/**
 * Header and body shared by every screen of the app. `actions` go to the
 * right of the title, each a `HeaderAction`, which is an icon on a phone.
 * The body scrolls and has a margin, unless the screen asks to `fill` it
 * and lays it out itself.
 *
 * A screen that asks for the `heading` can send the keyboard to it: the
 * title can take the focus then, from code and not with Tab. That is where
 * the focus goes when what had it is gone and nothing else can take it.
 *
 * A screen that lays something over all of itself, as the drafts lay the
 * editor over the list on a phone, says that the header is `covered`: it
 * is taken off the page then, or Tab and a screen reader would still get
 * to what nobody sees.
 */
export function Page({
  title,
  heading,
  actions,
  fill = false,
  covered = false,
  children,
}: {
  title: string;
  heading?: Ref<HTMLHeadingElement>;
  actions?: ReactNode;
  fill?: boolean;
  covered?: boolean;
  children: ReactNode;
}) {
  const { workspace } = useRouteContext({ from: "/_app" });
  // The name of a tab says so too: two tabs can show the two workspaces.
  useTitle(workspace.environment === "sandbox" ? `${title} · Sandbox` : title);

  return (
    <>
      {/* A phone has the bell, the switch, the indicator and the menu
          here, next to what the screen puts in: the header is closer set
          there, and its title gives way before the page grows wider than
          its window. */}
      <header
        className={cn(
          "flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-4",
          covered && "hidden",
        )}
      >
        <h1
          ref={heading}
          tabIndex={heading ? -1 : undefined}
          className="min-w-0 truncate rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {title}
        </h1>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {actions}
          {/* On desktop these are in the sidebar. */}
          <div className="flex items-center gap-0.5 md:hidden">
            <InboxBell />
            <WorkspaceSwitch placement="header" />
            <SyncIndicator placement="header" />
            <UserMenu placement="header" />
          </div>
        </div>
      </header>
      <main
        className={cn("min-h-0 flex-1", fill ? "flex" : "overflow-y-auto p-4")}
      >
        {children}
      </main>
    </>
  );
}

/** Centred message for a screen that has nothing to show. */
export function EmptyState({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="mx-auto max-w-sm py-16 text-center">
      <h2 className="font-medium">{title}</h2>
      <p className="mt-1 text-muted-foreground">{description}</p>
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}
