import type { Environment } from "@pigy/core";
import { useRouteContext, useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import { toast } from "sonner";
import {
  chooseWorkspace,
  environmentLabels,
  hasScreen,
  keepsAddress,
} from "@/lib/workspace";
import { workspaceSync } from "@/sync/workspace-sync";

/**
 * Returns the function behind the switch between live and sandbox: it
 * makes this tab show the workspace of `environment`, on the screen that
 * it is on, and has the device remember that. A screen that the other
 * workspace does not have, as live has no simulator, is left for the
 * drafts: the person asked for the workspace, and not to be told that
 * there is nothing at an address.
 *
 * The screens are given the other workspace and its data in one step, so
 * nothing of one is ever shown under the name of the other. What the
 * address says beyond the screen goes, such as the draft that is open: it
 * names something of the workspace that is left. Unless it is of no
 * workspace: `keepsAddress`.
 *
 * In a file of its own, apart from the choice in `lib/workspace.ts`, which
 * is loaded before anybody has signed in: this brings the notice library.
 */
export function useSwitchWorkspace(): (environment: Environment) => void {
  const router = useRouter();
  const { me, workspace, workspaces } = useRouteContext({ from: "/_app" });

  return useCallback(
    async (environment: Environment) => {
      const next = workspaces.find(
        (candidate) => candidate.environment === environment,
      );
      if (!next || next.id === workspace.id) return;
      try {
        // Before anything changes: a copy that cannot be opened leaves
        // the tab where it is. Opened here, it is there at once for the
        // screens.
        await workspaceSync(me.user.id, next.id);
      } catch (error) {
        console.error(error);
        toast.error(
          `${environmentLabels[environment]} could not be opened on this device`,
          { description: "It may be out of space. Try again." },
        );
        return;
      }
      chooseWorkspace(next);
      const { pathname } = router.state.location;
      if (keepsAddress(pathname)) {
        // The same address, loaded anew with the other workspace. Not a
        // navigation: that would write the address again as the router
        // reads it, which is not always as it came.
        await router.invalidate();
        return;
      }
      await router.navigate({
        to: hasScreen(environment, router.state.location.pathname) ? "." : "/",
        search: {},
        replace: true,
      });
    },
    [router, me, workspace, workspaces],
  );
}
