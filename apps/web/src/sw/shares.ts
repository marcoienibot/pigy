/**
 * What is shared to pigy with files: the share target of the manifest
 * takes images and videos, which a browser can only hand over as the body of a
 * `POST` with `multipart/form-data`. That is a navigation to `/share`,
 * which the service worker answers, `receiveShare`: it keeps the files on
 * the device and sends the browser on to the share screen, with the text
 * in the address as a share without files has it and the name of the kept
 * files beside it. The screen shows them and makes a draft of them only
 * when the person says so, as it does with a text.
 *
 * Any website can make a browser post such a form, so nothing here makes a
 * draft or sends anything anywhere: the files wait on the device for the
 * screen, and go when the person has decided, has left the screen, or
 * after `keptShareMs`, whoever looks first. One share is kept at a time:
 * the next one deletes it, so that a site that posts the form again and
 * again fills the device with one share at most. The form reader gets
 * at most `maxShareBody` bytes. A share is nobody's when it comes,
 * before anybody was asked, as a text in an address is. It is
 * the person's whom the share screen first shows it to, `owner`, and
 * nobody else's from then on: an address of the share screen in the
 * history of the browser leads the next person on the device to nothing.
 * The files go when the person signs out, and when somebody else signs in
 * on the device: lib/session.ts.
 *
 * This module is the service worker's and the page's: the worker writes,
 * the page reads and deletes. The two can be of different versions, so
 * the name of the database, the form of what it holds and the parameter
 * of the address are a contract between the versions, which does not
 * change.
 */

/**
 * The database of the shares that wait for the share screen. Not under
 * `pigy/`, where the copies of a person are: a share is nobody's.
 *
 * A contract between the versions of the app: see the top of the file.
 */
export const sharesDatabase = "pigy-shares";

/**
 * The parameter of the address of the share screen that names the files
 * that wait for it. A contract between the versions of the app.
 */
export const sharedFilesParameter = "files";

/**
 * Keep the original field for both kinds. An older worker already saves
 * these files, and an older page explains why it cannot use a video.
 * See `params.files` of the share target in public/manifest.webmanifest.
 */
export const sharedFilesField = "images";

/** How long the files of a share wait for the screen at most: an hour. */
export const keptShareMs = 60 * 60 * 1000;

/**
 * Keep the image limits even for video. This form arrives before the
 * person decides and must fit on older devices too. The limits match
 * `maxImagesPerPart` and `maxImageBytes` of @pigy/core, which a service
 * worker does not load. A test holds the two to those.
 */
export const maxSharedFiles = 4;
export const maxSharedFileBytes = 20 * 1024 * 1024;

/** A file of a share, as it came. Nothing of it is taken for true yet. */
export type SharedFile = { name: string; type: string; file: Blob };

/**
 * Four full images plus a MiB for text and form framing. The browser
 * buffers the whole form, even when the sender omits Content-Length.
 */
export const maxShareBody = maxSharedFiles * maxSharedFileBytes + 1024 * 1024;

// Keep even a form of only text from making a redirect many MiB long.
// The draft itself is limited to maxPartTextLength of @pigy/core, which
// is less: the screen, which cuts the text for the draft, can then see
// that there was more, and says so. By more than one character, because
// it leaves out the white space at the end.
export const maxSharedText = 11_000;

/** URLs and drafts count UTF-16 code units. Keep the last pair together. */
export function limitSharedText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

/**
 * The files of one share. `owner` and `tooLarge` are optional: a service
 * worker of a version before them writes neither.
 */
export type KeptShare = {
  id: string;
  /** When it came, in milliseconds since the Unix epoch. */
  at: number;
  files: SharedFile[];
  /** How many files came that were not kept: too many, or too large. */
  left: number;
  /**
   * The ID of the person whom the share screen first showed the share
   * to, whose it is from then on. None before that.
   */
  owner?: string;
  /** The body of the share was too large to be read: `maxShareBody`. */
  tooLarge?: boolean;
};

/** Where the shares wait. */
export type ShareStore = {
  /** Replaces every previous share in one transaction. */
  put(share: KeptShare): Promise<void>;
  get(id: string): Promise<KeptShare | undefined>;
  delete(id: string): Promise<void>;
  /** Deletes the shares that came before `time`. */
  prune(time: number): Promise<void>;
  /** Deletes every share. */
  clear(): Promise<void>;
  /**
   * The share `id` for the person `owner`, whose it is from now on if it
   * was nobody's, or undefined if there is no such share for them: it is
   * gone, it came before `since`, or it is somebody else's. A share that
   * is not for them is deleted, all of it in one transaction.
   */
  claim(
    id: string,
    owner: string,
    since: number,
  ): Promise<KeptShare | undefined>;
  /** Deletes the shares of everybody but `owner`, and leaves nobody's. */
  dropOthers(owner: string): Promise<void>;
};

const done = <Result>(request: IDBRequest<Result>) =>
  new Promise<Result>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** The shares in IndexedDB, of the service worker or of a page. */
export function indexedDbShares(factory: IDBFactory): ShareStore {
  let opened: Promise<IDBDatabase> | undefined;
  const database = () => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(sharesDatabase, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("shares", { keyPath: "id" });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Whoever deletes the database is not kept waiting.
        db.onversionchange = () => {
          db.close();
          opened = undefined;
        };
        db.onclose = () => {
          opened = undefined;
        };
        resolve(db);
      };
      request.onerror = () => {
        opened = undefined;
        reject(request.error);
      };
    });
    return opened;
  };
  const store = async (mode: IDBTransactionMode) =>
    (await database()).transaction("shares", mode).objectStore("shares");
  /**
   * Runs `work` on the shares in one transaction that writes, and
   * resolves with what it says once the transaction is over.
   */
  const inOne = async <Result>(
    work: (shares: IDBObjectStore, result: (value: Result) => void) => void,
  ): Promise<Result | undefined> => {
    const shares = await store("readwrite");
    return new Promise<Result | undefined>((resolve, reject) => {
      let result: Result | undefined;
      shares.transaction.oncomplete = () => resolve(result);
      shares.transaction.onerror = () => reject(shares.transaction.error);
      shares.transaction.onabort = () => reject(shares.transaction.error);
      work(shares, (value) => {
        result = value;
      });
    });
  };
  return {
    put: async (share) => {
      // Separate transactions could clear the store twice before either
      // share was written, leaving both sets of files on the device.
      await inOne<never>((shares) => {
        shares.clear();
        shares.put(share);
      });
    },
    get: async (id) => {
      const share: unknown = await done((await store("readonly")).get(id));
      return isKeptShare(share) ? share : undefined;
    },
    delete: async (id) => {
      await done((await store("readwrite")).delete(id));
    },
    prune: async (time) => {
      const shares = await done((await store("readonly")).getAll());
      const old = shares.filter(
        (share) => !isKeptShare(share) || share.at < time,
      );
      if (old.length === 0) return;
      const writable = await store("readwrite");
      await Promise.all(
        old.map((share) =>
          done(writable.delete((share as { id: IDBValidKey }).id)),
        ),
      );
    },
    clear: async () => {
      await done((await store("readwrite")).clear());
    },
    claim: (id, owner, since) =>
      inOne<KeptShare>((shares, result) => {
        const request = shares.get(id);
        request.onsuccess = () => {
          const share: unknown = request.result;
          if (share === undefined) return;
          if (!isKeptShare(share) || !forOwner(share, owner, since)) {
            shares.delete(id);
            return;
          }
          const claimed = { ...share, owner };
          if (share.owner === undefined) shares.put(claimed);
          result(claimed);
        };
      }),
    dropOthers: async (owner) => {
      await inOne<never>((shares) => {
        const request = shares.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const share: unknown = cursor.value;
          if (!isKeptShare(share) || (share.owner ?? owner) !== owner) {
            cursor.delete();
          }
          cursor.continue();
        };
      });
    },
  };
}

/**
 * Whether `share` is for the person `owner`: it came at `since` or after,
 * and is theirs or nobody's.
 */
const forOwner = (share: KeptShare, owner: string, since: number) =>
  share.at >= since && (share.owner ?? owner) === owner;

/** Shares in memory, for a test. */
export function memoryShares(
  initial: KeptShare[] = [],
): ShareStore & { all(): KeptShare[] } {
  const shares = new Map(initial.map((share) => [share.id, share]));
  return {
    put: async (share) => {
      shares.clear();
      shares.set(share.id, share);
    },
    get: async (id) => shares.get(id),
    delete: async (id) => {
      shares.delete(id);
    },
    prune: async (time) => {
      for (const [id, share] of shares) {
        if (share.at < time) shares.delete(id);
      }
    },
    clear: async () => {
      shares.clear();
    },
    claim: async (id, owner, since) => {
      const share = shares.get(id);
      if (!share) return undefined;
      if (!forOwner(share, owner, since)) {
        shares.delete(id);
        return undefined;
      }
      const claimed = { ...share, owner };
      shares.set(id, claimed);
      return claimed;
    },
    dropOthers: async (owner) => {
      for (const [id, share] of shares) {
        if ((share.owner ?? owner) !== owner) shares.delete(id);
      }
    },
    all: () => [...shares.values()],
  };
}

/**
 * Whether `value` is a share as this module writes one. What a database
 * holds was written by some version of the app: one that is not as this
 * version reads it is no share.
 */
function isKeptShare(value: unknown): value is KeptShare {
  if (typeof value !== "object" || value === null) return false;
  const share = value as Partial<KeptShare>;
  return (
    typeof share.id === "string" &&
    typeof share.at === "number" &&
    typeof share.left === "number" &&
    (share.owner === undefined || typeof share.owner === "string") &&
    (share.tooLarge === undefined || typeof share.tooLarge === "boolean") &&
    Array.isArray(share.files) &&
    share.files.every(
      (file) =>
        typeof file?.name === "string" &&
        typeof file.type === "string" &&
        file.file instanceof Blob,
    )
  );
}

/** What `receiveShare` works with. */
export type ShareTools = {
  store: ShareStore;
  now(): number;
  /** A name for the files of a share that nobody can guess. */
  newId(): string;
};

/**
 * The answer of the service worker to a share, `request`: a `POST` of
 * `multipart/form-data` to `/share`. It keeps the files of the share for
 * the share screen and sends the browser there, with what was said as
 * the address of a share without files has it, and `files` naming the
 * kept files. A file is kept as it came: the screen reads its bytes
 * before it shows an image or the details of a video.
 *
 * Every share that was kept before is deleted first: one is kept at a
 * time. A share with files of which none can be kept, because each is too
 * large, is kept as a share of no files that says how many came, and so
 * is one whose body is too large to be read at all, `maxShareBody`: the
 * screen says why nothing was taken, where it would otherwise lead to the
 * drafts without a word.
 *
 * A form that is no share, or that cannot be read, is a share of nothing,
 * whose screen leads to the drafts. Files that cannot be kept, because
 * the device has no room, are as good as not shared: the screen shows
 * what was said, and a share is what can be decided about on the screen,
 * which these are not.
 */
export async function receiveShare(
  request: Request,
  origin: string,
  { store, now, newId }: ShareTools,
): Promise<Response> {
  let tooLarge = Number(request.headers.get("Content-Length")) > maxShareBody;
  let form: FormData | undefined;
  if (tooLarge) {
    await request.body?.cancel().catch(() => {});
  } else if (request.body) {
    // The length can be missing. Bound the bytes that reach the form
    // parser, before it has to hold all the files at once.
    let bytes = 0;
    const body = request.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(piece, controller) {
          bytes += piece.byteLength;
          if (bytes > maxShareBody) {
            tooLarge = true;
            throw new Error("The share is too large");
          }
          controller.enqueue(piece);
        },
      }),
    );
    try {
      form = await new Response(body, { headers: request.headers }).formData();
    } catch {
      // A broken or unreadable form shares nothing.
    }
  }
  if (tooLarge) {
    return redirectToShare(
      origin,
      await keep(store, {
        id: newId(),
        at: now(),
        files: [],
        left: 0,
        tooLarge: true,
      }),
    );
  }
  const query = new URLSearchParams();
  for (const name of ["title", "text", "url"]) {
    const value = form?.get(name);
    if (typeof value === "string" && value !== "")
      query.set(name, limitSharedText(value, maxSharedText));
  }
  const files = (form?.getAll(sharedFilesField) ?? []).filter(
    (value): value is File => typeof value !== "string" && value.size > 0,
  );
  const kept = files
    .filter((file) => file.size <= maxSharedFileBytes)
    .slice(0, maxSharedFiles);
  if (files.length > 0) {
    const id = await keep(store, {
      id: newId(),
      at: now(),
      files: kept.map((file) => ({
        name: file.name,
        type: file.type,
        file,
      })),
      left: files.length - kept.length,
    });
    if (id !== undefined) query.set(sharedFilesParameter, id);
  }
  return redirectToShare(origin, undefined, query);
}

/**
 * Keeps `share` in the place of every share before it, and returns its ID,
 * or undefined where the device has no room for it.
 */
async function keep(
  store: ShareStore,
  share: KeptShare,
): Promise<string | undefined> {
  try {
    await store.put(share);
    return share.id;
  } catch {
    // No room on the device: the text goes on alone.
    return undefined;
  }
}

/**
 * Sends the browser on to the share screen with `query`, and with the
 * kept share `files` where there is one.
 */
function redirectToShare(
  origin: string,
  files: string | undefined,
  query = new URLSearchParams(),
): Response {
  if (files !== undefined) query.set(sharedFilesParameter, files);
  const search = query.toString();
  // A redirect after a POST, which the browser follows with a GET: going
  // back to the screen, or loading it again, sends nothing a second time.
  return Response.redirect(
    new URL(`/share${search ? `?${search}` : ""}`, origin).href,
    303,
  );
}
