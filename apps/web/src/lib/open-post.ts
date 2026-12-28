import type { Row } from "@pigy/core";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import { focusWhenOpened } from "@/lib/drafts";
import { takeFocus } from "@/lib/keyboard";

/**
 * Returns the function that leads to a post, on the screen that has it by
 * its status, and takes the keyboard to it: for what leaves the page with
 * the press, a dialog or a notice.
 */
export function useOpenPost() {
  const navigate = useNavigate();
  const router = useRouter();
  return useCallback(
    async ({ id, status }: Pick<Row<"post">, "id" | "status">) => {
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
        // The editor is there. A dialog has to let go of the keyboard first.
        requestAnimationFrame(() =>
          takeFocus(document.querySelector<HTMLElement>("textarea[data-part]")),
        );
      } else {
        focusWhenOpened(id);
        void navigate({ to: "/", search: { draft: id } });
      }
    },
    [navigate, router],
  );
}
