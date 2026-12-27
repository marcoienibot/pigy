import type {
  MutatorArgs,
  MutatorName,
  StoredRejection,
  SyncState,
  SyncStore,
  Tables,
} from "@pigy/core";
import {
  createContext,
  type ReactNode,
  use,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from "react";
import { keepOnDeviceOnce } from "@/lib/device-storage";

const StoreContext = createContext<SyncStore | null>(null);

/** Gives the screens below it the workspace that `store` holds. */
export function SyncProvider({
  store,
  children,
}: {
  store: SyncStore;
  children: ReactNode;
}) {
  return <StoreContext value={store}>{children}</StoreContext>;
}

function useStore(): SyncStore {
  const store = use(StoreContext);
  if (!store) throw new Error("useStore must be used within SyncProvider");
  return store;
}

/**
 * Reads the workspace: `select` is given the synced tables as they are to
 * be shown, with the changes of this device that the server has not
 * confirmed. The component renders again when a row changes, never for the
 * network.
 *
 * `select` has to be the same function from one render to the next: one
 * that is declared outside the component, or made with `useCallback`.
 */
export function useSynced<Result>(select: (tables: Tables) => Result): Result {
  const store = useStore();
  const tables = useSyncExternalStore(store.subscribe, store.getView);
  return useMemo(() => select(tables), [select, tables]);
}

/**
 * Returns a function that reads the workspace as it is when it is called.
 * For event handlers: unlike `useSynced`, it does not make the component
 * render again when a row changes.
 */
export function useSyncedNow(): () => Tables {
  return useStore().getView;
}

/**
 * Returns the function that changes the workspace, by the name of a
 * mutator and its arguments. The change shows at once, in every tab.
 */
export function useMutate() {
  const store = useStore();
  return useCallback(
    <Name extends MutatorName>(name: Name, args: MutatorArgs<Name>) => {
      store.mutate(name, args);
      // The device now holds a change that may be nowhere else, so the
      // browser is asked to keep what pigy stores: after the change, and
      // without waiting for the answer.
      keepOnDeviceOnce();
    },
    [store],
  );
}

/**
 * Returns `SyncStore.together`: what is changed in the function that it is
 * given shows at once and not change by change, which a long thread would
 * take seconds for.
 */
export function useTogether() {
  const store = useStore();
  return useCallback(
    <Result,>(make: () => Result) => store.together(make),
    [store],
  );
}

/** How sync is getting on. */
export function useSyncState(): SyncState {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getState);
}

/**
 * Whether `holds` is true of the synced tables as the server has them, as
 * far as this device has heard: without the changes that are not confirmed.
 */
export function useConfirmed(holds: (tables: Tables) => boolean): boolean {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, () =>
    holds(store.getConfirmed()),
  );
}

/**
 * Subscribe to the return of the connection without rendering for
 * every change to the copy. A server can come back without a browser
 * event. A short break can leave the socket up throughout: only then
 * do we go by the browser, so the two tell of one return just once.
 */
export function useOnReconnect() {
  const store = useStore();
  return useCallback(
    (back: () => void) => {
      let online = store.getState().connection === "online";
      const stop = store.subscribe(() => {
        const was = online;
        online = store.getState().connection === "online";
        if (!was && online) back();
      });
      const wake = () => {
        if (online) back();
      };
      window.addEventListener("online", wake);
      return () => {
        stop();
        window.removeEventListener("online", wake);
      };
    },
    [store],
  );
}

/**
 * Whether the copy has ever been given what the server has. It has not on
 * a device that has not reached the server since the person signed in on
 * it, or since a new version of the app emptied the copy to fill it again
 * (SYNC.md section 6). Such a copy holds what was made on this device and
 * nothing else, which does not mean that the workspace is empty.
 */
export function useHasSnapshot(store: SyncStore): boolean {
  return useSyncExternalStore(
    store.subscribe,
    () => store.head.meta.cursor !== null,
  );
}

/** Whether the workspace on screen has received a snapshot. */
export function useHasSynced(): boolean {
  return useHasSnapshot(useStore());
}

/** The rejected changes that the person has not dismissed, and how to. */
export function useRejections(): {
  rejections: readonly StoredRejection[];
  dismiss: (key: string) => void;
} {
  const store = useStore();
  const rejections = useSyncExternalStore(store.subscribe, store.getRejections);
  const dismiss = useCallback((key: string) => store.dismiss(key), [store]);
  return { rejections, dismiss };
}
