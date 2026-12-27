import { expect, it } from "vitest";
import {
  keepLastAccounts,
  lastAccounts,
  noteLastAccounts,
} from "./last-accounts.ts";
import { channel, id, storage, tablesOf } from "./rows.test-support.ts";

const now = 1000;

it("has the accounts that were noted last in the workspace, and none before", () => {
  const store = storage();
  const [ada, grace] = [channel(), channel()];
  const channels = tablesOf({ channel: [ada, grace] }).channel;
  expect(lastAccounts("live", channels, now, store)).toEqual([]);
  noteLastAccounts("live", [ada.id, grace.id], store);
  noteLastAccounts("live", [grace.id], store);
  expect(lastAccounts("live", channels, now, store)).toEqual([grace.id]);
  expect(lastAccounts("sandbox", channels, now, store)).toEqual([]);
});

it("leaves out an account that is gone, and one that cannot be posted to", () => {
  const store = storage();
  const good = channel({ expiresAt: now + 1 });
  const refused = channel({ status: "needs_reconnect" });
  // As LinkedIn's after 60 days: its channel still says "connected".
  const ended = channel({ expiresAt: now });
  noteLastAccounts("w", [id(), refused.id, ended.id, good.id], store);
  const { channel: channels } = tablesOf({ channel: [good, refused, ended] });
  expect(lastAccounts("w", channels, now, store)).toEqual([good.id]);
});

it("has none where what is kept is no list, or the device had no room for the last ones", () => {
  const ada = channel();
  const channels = tablesOf({ channel: [ada] }).channel;
  for (const kept of ["{", "null", '"text"']) {
    const store = storage();
    store.setItem("pigy-last-accounts/w", kept);
    expect(lastAccounts("w", channels, now, store)).toEqual([]);
  }
  const store = storage();
  noteLastAccounts("w", [ada.id], store);
  const full = {
    ...store,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  noteLastAccounts("w", [ada.id, id()], full);
  // Not those of the post before.
  expect(lastAccounts("w", channels, now, store)).toEqual([]);
});

it("forgets the workspaces that are not kept, and nothing else of the device", () => {
  const store = storage();
  const ada = channel();
  const channels = tablesOf({ channel: [ada] }).channel;
  for (const of of ["mine", "theirs"]) noteLastAccounts(of, [ada.id], store);
  store.setItem("pigy-theme", "dark");
  keepLastAccounts(["mine"], store);
  expect(lastAccounts("mine", channels, now, store)).toEqual([ada.id]);
  expect(lastAccounts("theirs", channels, now, store)).toEqual([]);
  keepLastAccounts([], store);
  expect(store.length).toBe(1);
});
