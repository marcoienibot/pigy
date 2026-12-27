import type { ReactNode } from "react";
import { useTitle } from "@/lib/title";

/**
 * A screen for people who are not signed in, without the app's navigation:
 * the logo, a heading and whatever the screen is for. In a file of its own,
 * apart from `Page`, which brings the menus of the app: what is imported
 * here is loaded before anybody has signed in.
 */
export function PublicPage({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  useTitle(title);

  return (
    <main className="flex min-h-dvh items-center justify-center p-4">
      <div className="w-full max-w-xs text-center">
        <img src="/icon.svg" alt="" className="mx-auto size-10 rounded-lg" />
        <h1 className="mt-4 text-lg font-semibold tracking-tight">{title}</h1>
        {children}
      </div>
    </main>
  );
}
