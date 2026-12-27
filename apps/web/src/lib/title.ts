import { useEffect } from "react";

/** Names the tab after the screen that it shows. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · pigy`;
  }, [title]);
}
