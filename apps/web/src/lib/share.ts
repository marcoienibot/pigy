import { maxPartTextLength } from "@pigy/core";
import {
  indexedDbShares,
  type KeptShare,
  keptShareMs,
  limitSharedText,
  maxSharedFileBytes,
  maxSharedFiles,
  type ShareStore,
  sharedFilesParameter,
} from "@/sw/shares";
import type { CheckedFile, checkFiles } from "./media.ts";

/**
 * What another app has shared to pigy, as the text that a new draft
 * would have, and the attachments that it would have. The share target of the
 * manifest posts it to the service worker, which keeps the files on the
 * device and sends the browser to the share screen with the rest in the
 * address, as `title`, `text` and `url`, and with `files`, the name of
 * the kept files: sw/shares.ts. Every app fills the three in its own way:
 * a browser shares a page as its title and its address, many apps put the
 * address at the end of the text and leave `url` empty, some send only a
 * text, and a gallery sends files and nothing else.
 */
export type Shared = {
  title?: string;
  text?: string;
  url?: string;
  /** The name of the files that the service worker keeps for the share. */
  files?: string;
};

/** Whether `text` is an address and nothing else. */
const isAddress = (text: string) => /^https?:\/\/\S+$/i.test(text);

/** What was said, then where it is, each once, at any length. */
function wholeText(shared: Shared): string {
  const title = shared.title?.trim() ?? "";
  const text = shared.text?.trim() ?? "";
  const url = shared.url?.trim() ?? "";
  const parts: string[] = [];
  // The title of a page is what there is to say when no text came, or
  // when the text is only the address. Next to a text of the person's it
  // would be said twice.
  if (title && (text === "" || isAddress(text)) && title !== text) {
    parts.push(title);
  }
  if (text) parts.push(text);
  if (url && !text.includes(url) && !title.includes(url)) parts.push(url);
  return parts.join("\n\n");
}

/**
 * The text of the draft that `shared` becomes. Empty if nothing was
 * shared. No longer than a part of a post may be: the mutator would refuse
 * it. `textLeftOut` says whether that left something out.
 */
export function sharedText(shared: Shared): string {
  return limitSharedText(wholeText(shared), maxPartTextLength);
}

/**
 * What the share screen says when a draft does not hold all of the text
 * that was shared, or null when it does.
 */
export function textLeftOut(shared: Shared): string | null {
  return wholeText(shared).length > maxPartTextLength
    ? `The text is too long for a draft. This is its beginning, ${maxPartTextLength.toLocaleString("en")} characters: the rest is left out.`
    : null;
}

/**
 * What the address of a share holds of `title`, `text` and `url`: `query`
 * is the query of that address as the browser has it, with or without
 * its question mark.
 *
 * Read from the address itself, and not from what the router makes of
 * it: the router reads every value as JSON where it can, and what was
 * shared is text. "null" and "[1,2]" would be nothing at all, a long
 * number another number, and a text in quotation marks would lose them.
 */
export function sharedFrom(query: string): Shared {
  const parameters = new URLSearchParams(query);
  const shared: Shared = {};
  for (const name of ["title", "text", "url"] as const) {
    const value = parameters.get(name);
    if (value !== null) shared[name] = value;
  }
  const files = parameters.get(sharedFilesParameter);
  if (files) shared.files = files;
  return shared;
}

/** Whether `shared` holds anything: a text, or files. */
export const sharesSomething = (shared: Shared) =>
  sharedText(shared) !== "" || shared.files !== undefined;

/**
 * Where a tab keeps what was shared to somebody who is signed out, while
 * they sign in: the query of the share's address, as it came.
 *
 * It does not travel through the sign-in with the address to come back
 * to, as it once did: the server keeps no such address of more than
 * 1,000 characters, which a text of 1,200 letters is, or one of 120
 * Chinese characters, and the person arrived at their drafts without it.
 *
 * In `sessionStorage`: it is the tab's, as the address was, and it goes
 * with the tab. It is nobody's data. It came with an address that this
 * tab was opened at before anybody was signed in, so whoever signs in in
 * the tab next is shown it, as they were when the address carried it:
 * signing in is what the share waited for. It is text that the page of
 * somebody else may have supplied, so it is shown and asked about like
 * every share, and stored nowhere else before "Save as draft".
 */
const keptKey = "pigy-share";

/** The storage of the tab, or undefined where the browser has none. */
function tabStorage(): Storage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * Keeps what the address with the query `query` shares, for after the
 * sign-in, in the place of whatever was kept before. A query that shares
 * nothing leaves nothing kept. False if the tab could not keep it.
 */
export function keepShared(query: string): boolean {
  try {
    const storage = tabStorage();
    if (!storage) return false;
    if (!sharesSomething(sharedFrom(query))) storage.removeItem(keptKey);
    else storage.setItem(keptKey, query);
    return true;
  } catch {
    return false;
  }
}

/** The query that was kept with `keepShared`, or an empty one. */
export function keptShared(): string {
  try {
    return tabStorage()?.getItem(keptKey) ?? "";
  } catch {
    return "";
  }
}

/**
 * Forgets what was kept: it is saved or discarded, another share has
 * come, or the person has gone elsewhere in the app without deciding.
 * The files of the share that the tab kept, or that its share screen
 * showed, go with it, `showingFiles`, unless they are the files `keep` of
 * a share that has just come, which the screen shows from now on.
 */
export function dropShared(keep?: string): void {
  const kept = sharedFrom(keptShared()).files;
  try {
    tabStorage()?.removeItem(keptKey);
  } catch {
    // Nothing was kept where nothing can be.
  }
  for (const id of new Set([kept, shown])) {
    if (id !== undefined && id !== keep) void forgetFiles(id);
  }
  shown = keep;
}

/** The files of the share that the share screen of this tab shows. */
let shown: string | undefined;

/**
 * Notes that the share screen of this tab shows the files `id`, which
 * `dropShared` then deletes: the screen is left by a navigation, which is
 * where that is called, and not when it is made anew for the other
 * workspace, which shows the same share.
 */
export function showingFiles(id: string | undefined): void {
  shown = id;
}

// One connection per page. The store opens it on demand and can open
// it again if the database is closed.
let shares: ShareStore | undefined;

/** Without storage the screen still offers the text that was shared. */
async function withShares<T>(
  use: (store: ShareStore) => Promise<T>,
): Promise<T | undefined> {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    shares ??= indexedDbShares(indexedDB);
    return await use(shares);
  } catch {
    return undefined;
  }
}

/**
 * The files that the service worker keeps for the share `id`, for the
 * person `userId`, whose they are from now on: see sw/shares.ts. Undefined
 * if there are none for them: they were saved or discarded, their time is
 * over, they are somebody else's, whom a share screen of this device
 * showed them to before, or the name is not one of this device's.
 */
export function sharedFiles(
  id: string,
  userId: string,
  now = Date.now(),
): Promise<KeptShare | undefined> {
  return withShares((store) => store.claim(id, userId, now - keptShareMs));
}

/**
 * Deletes the files of every share from the device: the person signs out,
 * and what was shared to them goes with the rest of what the device holds
 * of them.
 */
export function forgetAllShares(): Promise<void> {
  return withShares((store) => store.clear());
}

/**
 * Deletes the files of the shares that a share screen showed to somebody
 * other than `userId`, who is signed in on the device now. A share that no
 * screen has shown yet stays: it came while nobody was signed in, and
 * waits for whoever signs in, `keepShared`.
 */
export function forgetSharesOfOthers(userId: string): Promise<void> {
  return withShares((store) => store.dropOthers(userId));
}

/** Deletes the files of the share `id` from the device. */
export function forgetFiles(id: string): Promise<void> {
  return withShares((store) => store.delete(id));
}

/**
 * Deletes the files of shares that came before `keptShareMs` ago and
 * that no share screen took up: one that was never shown, because nobody
 * signed in, or whose tab was closed on it.
 */
export function forgetOldShares(now = Date.now()): Promise<void> {
  return withShares((store) => store.prune(now - keptShareMs));
}

/** What can be saved, with why anything was left out and what to know of it. */
export type SharedMedia = { files: CheckedFile[]; notes: string[] };

export async function sharedMedia(
  share: KeptShare | undefined,
  check: typeof checkFiles,
): Promise<SharedMedia> {
  if (!share) {
    return {
      files: [],
      notes: [
        "The files of this share are no longer on this device. Share them again.",
      ],
    };
  }
  const limit = `Share up to ${maxSharedFiles} images or one video, up to ${maxSharedFileBytes / 1024 / 1024} MiB per file. For a larger video, open a draft and choose “Add images or a video”.`;
  if (share.tooLarge) {
    return {
      files: [],
      notes: [`What was shared is too large for pigy to read. ${limit}`],
    };
  }
  const files: CheckedFile[] = [];
  const warnings: string[] = [];
  const refusals = await check(
    share.files.map(({ name, type, file }) => new File([file], name, { type })),
    [],
    (file) => {
      files.push(file);
      if (file.warning) warnings.push(file.warning);
    },
  );
  const notes = [...warnings, ...refusals];
  if (share.left > 0) {
    const reason =
      share.files.length === 0
        ? "too large"
        : "too large or beyond the file limit";
    notes.push(
      `${share.left} ${share.left === 1 ? "file was" : "files were"} ${reason}. ${limit}`,
    );
  }
  return { files, notes };
}
