import type { Tables } from "@pigy/core";
import { needsReconnecting } from "@/lib/channels";
import { keysOf, type Store } from "@/lib/was-scheduled";

/**
 * The accounts that somebody last sent a post to on this device: what a
 * new draft begins with.
 *
 * It is a memory of the device, in `localStorage`, one entry for each
 * workspace with the IDs of its channels. The editor of a draft writes it
 * when the person publishes, schedules or queues the draft there, and
 * nothing else does. The posts themselves do not say it: one that goes
 * out by its time, that is tried again or that the public API made is
 * later than the last choice of the person, and is no choice of theirs.
 */
const prefix = "pigy-last-accounts/";

/** Notes that the person has sent a post to `channelIds`. */
export function noteLastAccounts(
  workspaceId: string,
  channelIds: readonly string[],
  store: Store = localStorage,
): void {
  try {
    store.setItem(prefix + workspaceId, JSON.stringify(channelIds));
  } catch {
    // On a device that has no room for it, a new draft begins with none.
    // The ones from before are not those of the last post.
    store.removeItem(prefix + workspaceId);
  }
}

/**
 * The channels that a new draft begins with: the ones that were noted, as
 * far as they are still there and can be posted to.
 */
export function lastAccounts(
  workspaceId: string,
  channels: Tables["channel"],
  now: number,
  store: Store = localStorage,
): string[] {
  let noted: unknown;
  try {
    noted = JSON.parse(store.getItem(prefix + workspaceId) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(noted)) return [];
  return [...channels.values()]
    .filter(
      (channel) =>
        noted.includes(channel.id) && !needsReconnecting(channel, now),
    )
    .map(({ id }) => id);
}

/**
 * Keeps what was noted in the workspaces `workspaceIds` and forgets the
 * rest, as `keepWasScheduled` does with its own, and in the same places.
 */
export function keepLastAccounts(
  workspaceIds: readonly string[],
  store: Store = localStorage,
): void {
  for (const key of keysOf(store)) {
    if (!key.startsWith(prefix)) continue;
    if (!workspaceIds.includes(key.slice(prefix.length))) store.removeItem(key);
  }
}
