import { expect, it } from "vitest";
import { memoryWorkspace } from "../../test/memory-transaction.ts";
import type { MutationCall, Tables } from "./client/copy.ts";
import { seenIn, viewOf } from "./client/view.ts";
import {
  MutationRejected,
  type MutatorArgs,
  type MutatorName,
} from "./mutators.ts";
import { tableNames } from "./tables.ts";

const id = (number: number) =>
  `01932c07-0000-7000-8000-${String(number).padStart(12, "0")}`;

const [post, first, second, third] = [id(1), id(2), id(3), id(4)];
const [colleagues, everybody] = [id(11), id(12)];
const [photo, chart] = [id(21), id(22)];

/**
 * The server with two connected accounts, two images that are on their way,
 * and an empty draft that goes to the first account.
 */
function setup() {
  const workspace = memoryWorkspace();
  let now = 1000;
  const run = (
    name: MutatorName,
    args: unknown,
    source: "client" | "server" = "client",
  ) => {
    now += 1;
    workspace.mutate(name, args, now, source);
  };
  for (const channel of [colleagues, everybody]) {
    const account = {
      id: channel,
      network: "mastodon",
      accountId: channel,
      handle: "@ada@mastodon.example",
      name: "Ada",
      avatarUrl: null,
      profileUrl: null,
      expiresAt: null,
      limits: null,
    };
    run("channel.connect", account, "server");
  }
  for (const image of [photo, chart]) {
    run("media.create", { id: image, ...facts, name: "photo.jpg" });
  }
  run("post.create", { id: post, partId: first, text: "" });
  run("target.add", { id: id(31), postId: post, channelId: colleagues });

  return {
    ...workspace,
    run,
    status: () => workspace.rows("post").find((row) => row.id === post)?.status,
    /**
     * A device that has heard of everything up to now, and then of nothing
     * before `back`.
     */
    device() {
      const copy = () =>
        Object.fromEntries(
          tableNames.map((table) => [
            table,
            new Map(workspace.rows(table).map((row) => [row.id, row])),
          ]),
        ) as unknown as Tables;
      const heard = copy();
      const outbox: MutationCall[] = [];
      return {
        change<Name extends MutatorName>(name: Name, args: MutatorArgs<Name>) {
          outbox.push({ name, args, at: now });
        },
        /** What the device shows, `rows` being what it knows of the server's. */
        view: (rows = heard) => viewOf(rows, outbox),
        /** The same once the server has told it what others did. */
        viewOnceItHears: () => viewOf(copy(), outbox),
        /**
         * Sends what was changed and returns what the server refused of it,
         * each as the name of the mutation and the code.
         */
        back() {
          const refused: [string, string][] = [];
          for (const { name, args } of outbox.splice(0)) {
            try {
              run(name as MutatorName, args);
            } catch (error) {
              if (!(error instanceof MutationRejected)) throw error;
              refused.push([name, error.code]);
            }
          }
          return refused;
        },
      };
    },
  };
}

const facts = {
  type: "image/jpeg",
  size: 2_000_000,
  width: 4000,
  height: 3000,
  animated: false,
} as const;

type Server = ReturnType<typeof setup>;
type Device = ReturnType<Server["device"]>;

/** The ways to send a post, each as the editor asks for it, with its name. */
const ways: [string, (device: Device) => void, string][] = [
  [
    "post.publish",
    (device) =>
      device.change("post.publish", {
        id: post,
        seen: seenIn(device.view(), post),
      }),
    "sending",
  ],
  [
    "post.schedule",
    (device) =>
      device.change("post.schedule", {
        id: post,
        dueAt: 1_000_000,
        seen: seenIn(device.view(), post),
      }),
    "scheduled",
  ],
  [
    "post.enqueue",
    (device) =>
      device.change("post.enqueue", {
        id: post,
        first: false,
        seen: seenIn(device.view(), post),
      }),
    "scheduled",
  ],
];
const publish = ways[0]?.[1] ?? (() => {});

it.each(ways)(
  "%s: refuses a draft that another device has given an account meanwhile, and leaves it as it is",
  (name, send) => {
    const server = setup();
    const phone = server.device();
    // "New draft" takes up the empty draft, without a connection.
    phone.change("part.setText", { id: first, text: "For colleagues" });
    send(phone);
    expect(phone.view().post.get(post)?.status).not.toBe("draft");

    server.run("target.add", {
      id: id(32),
      postId: post,
      channelId: everybody,
    });

    // The phone hears of it before its own changes are answered, and shows
    // the draft again at once.
    expect(phone.viewOnceItHears().post.get(post)?.status).toBe("draft");
    expect(phone.back()).toEqual([[name, "post_changed"]]);
    expect(server.status()).toBe("draft");
    expect(server.rows("post_part").map(({ text }) => text)).toEqual([
      "For colleagues",
    ]);
    expect(
      server
        .rows("post_target")
        .map(({ channelId, status }) => [channelId, status]),
    ).toEqual([
      [colleagues, "pending"],
      [everybody, "pending"],
    ]);

    // Seen as it is now, it goes out.
    const laptop = server.device();
    send(laptop);
    expect(laptop.back()).toEqual([]);
    expect(server.status()).not.toBe("draft");
  },
);

it("does not send the parts that somebody removed and another device had split meanwhile", () => {
  const server = setup();
  server.run("part.setText", { id: first, text: "Keep" });
  add(server, second, first, "Drop. This.");
  const phone = server.device();
  phone.change("part.remove", { id: second });
  publish(phone);

  server.run("part.split", {
    id: second,
    text: "Drop. This.",
    parts: [
      { id: id(41), text: "Drop." },
      { id: id(42), text: "This." },
    ],
  });

  // The removal finds no such part, which is no error. The pieces are there.
  expect(phone.back()).toEqual([["post.publish", "post_changed"]]);
  expect(server.status()).toBe("draft");
});

it("does not send a text alone whose image the server has let go of meanwhile", () => {
  const server = setup();
  const phone = server.device();
  phone.change("part.setText", { id: first, text: "Look at this" });
  attach(phone, id(51), photo);
  publish(phone);

  server.run("media.delete", { ids: [photo] }, "server");

  expect(phone.back()).toEqual([
    ["media.attach", "not_found"],
    ["post.publish", "post_changed"],
  ]);
  expect(server.status()).toBe("draft");
});

it("does not send a scheduled post that another device has taken back and is writing in", () => {
  const server = setup();
  server.run("part.setText", { id: first, text: "Done" });
  server.run("post.schedule", { id: post, dueAt: 1_000_000 });
  const phone = server.device();
  // "Publish now" of the Queue screen.
  publish(phone);

  server.run("post.unschedule", { id: post });
  server.run("part.setText", { id: first, text: "Done, but for th" });

  expect(phone.back()).toEqual([["post.publish", "post_changed"]]);
  expect(server.status()).toBe("draft");
});

it("says of a post that another device has sent that it has gone out, and not that it was changed", () => {
  const server = setup();
  const phone = server.device();
  publish(phone);
  server.run("part.setText", { id: first, text: "Faster" });
  server.run("post.publish", { id: post });

  expect(phone.back()).toEqual([["post.publish", "not_a_draft"]]);
});

it("sends a post as it is for somebody who does not say what they saw", () => {
  const server = setup();
  const script = server.device();
  script.change("post.publish", { id: post });
  server.run("part.setText", { id: first, text: "Changed" });

  expect(script.back()).toEqual([]);
  expect(server.status()).toBe("sending");
});

it.each(ways)(
  "%s: takes everything that one device alone did right before it, while the server went on with its own work",
  (_name, send, status) => {
    const server = setup();
    const phone = server.device();
    // Every key is a change of its own.
    for (const text of ["O", "On", "One. Two."]) {
      phone.change("part.setText", { id: first, text });
    }
    attach(phone, id(51), photo);
    attach(phone, id(52), chart, "A ch");
    phone.change("media.setAlt", { id: id(52), alt: "A chart" });
    phone.change("media.move", { id: id(52), afterId: null });
    phone.change("part.split", {
      id: first,
      text: "One. Two.",
      parts: [
        { id: id(41), text: "One." },
        { id: id(42), text: "Two." },
      ],
    });
    add(phone, third, id(41), "Between");
    phone.change("part.move", { id: third, afterId: id(42) });
    // An account that is chosen in the same second, with a text of its own,
    // and one that is left out and chosen again, which is another row.
    phone.change("target.add", {
      id: id(32),
      postId: post,
      channelId: everybody,
    });
    phone.change("target.customize", {
      postId: post,
      channelId: everybody,
      parts: [{ id: id(43), text: "For all" }],
    });
    phone.change("target.remove", { postId: post, channelId: colleagues });
    phone.change("target.add", {
      id: id(33),
      postId: post,
      channelId: colleagues,
    });
    send(phone);

    // The uploads end, one of them badly, and the bytes of an image go.
    server.run("media.ready", { id: photo, ...facts, size: 5 }, "server");
    server.run("media.fail", { id: chart, error: "Broken" }, "server");
    server.run("media.expire", { ids: [photo] }, "server");

    expect(phone.back()).toEqual([]);
    expect(server.status()).toBe(status);
  },
);

it("sends the rest what they were to get when one of the accounts was disconnected meanwhile", () => {
  const server = setup();
  server.run("target.add", { id: id(32), postId: post, channelId: everybody });
  const phone = server.device();
  publish(phone);

  server.run("channel.disconnect", { id: colleagues }, "server");

  expect(phone.back()).toEqual([]);
  expect(
    server
      .rows("post_target")
      .map(({ channelId, status }) => [channelId, status]),
  ).toEqual([[everybody, "queued"]]);
});

it("sends a copy to the accounts that are left when one that it was given without a connection is gone", () => {
  const server = setup();
  const phone = server.device();
  // "Use as new draft" of a post that went to both accounts, one of them
  // with a text of its own.
  phone.change("target.add", {
    id: id(32),
    postId: post,
    channelId: everybody,
  });
  phone.change("target.customize", {
    postId: post,
    channelId: everybody,
    parts: [{ id: id(43), text: "For all" }],
  });
  publish(phone);

  server.run("channel.disconnect", { id: everybody }, "server");

  expect(phone.back()).toEqual([
    ["target.add", "not_found"],
    ["target.customize", "not_found"],
  ]);
  expect(server.status()).toBe("sending");
});

it("says that an account is missing when the only one was disconnected meanwhile", () => {
  const server = setup();
  const phone = server.device();
  publish(phone);

  server.run("channel.disconnect", { id: colleagues }, "server");

  expect(phone.back()).toEqual([["post.publish", "no_channels"]]);
});

it("sees every change of what an account gets, and none of what nobody gets", () => {
  const server = setup();
  server.run("part.setText", { id: first, text: "One" });
  add(server, second, first, "Two");
  server.run("target.add", { id: id(32), postId: post, channelId: everybody });
  server.run("target.customize", {
    postId: post,
    channelId: everybody,
    parts: [{ id: third, text: "Own" }],
  });
  attach(server, id(51), photo, "A photo");
  attach(server, id(52), chart, "A chart");

  /** The accounts that get something else after `change`. */
  const changedFor = (change: (device: Device) => void) => {
    const device = server.device();
    const before = seenIn(device.view(), post);
    change(device);
    const after = seenIn(device.view(), post);
    return [colleagues, everybody].filter(
      (channel) => before[channel] !== after[channel],
    );
  };
  const both = [colleagues, everybody];
  expect(changedFor(() => {})).toEqual([]);
  expect(
    changedFor((device) =>
      device.change("part.setText", { id: first, text: "one" }),
    ),
  ).toEqual([colleagues]);
  expect(
    changedFor((device) =>
      device.change("part.move", { id: second, afterId: null }),
    ),
  ).toEqual([colleagues]);
  // The end of one part and the beginning of the next.
  expect(
    changedFor((device) => {
      device.change("part.setText", { id: first, text: "OneT" });
      device.change("part.setText", { id: second, text: "wo" });
    }),
  ).toEqual([colleagues]);
  expect(
    changedFor((device) =>
      device.change("media.setAlt", { id: id(51), alt: "" }),
    ),
  ).toEqual([colleagues]);
  expect(
    changedFor((device) =>
      device.change("media.move", { id: id(52), afterId: null }),
    ),
  ).toEqual([colleagues]);
  expect(
    changedFor((device) => device.change("media.detach", { id: id(51) })),
  ).toEqual([colleagues]);
  expect(
    changedFor((device) =>
      device.change("part.setText", { id: third, text: "Owned" }),
    ),
  ).toEqual([everybody]);
  expect(
    changedFor((device) =>
      device.change("target.followPost", {
        postId: post,
        channelId: everybody,
      }),
    ),
  ).toEqual([everybody]);
  for (const channelId of both) {
    expect(
      changedFor((device) =>
        device.change("target.remove", { postId: post, channelId }),
      ),
    ).toEqual([channelId]);
  }

  // When the one account that gets the post's text is left out, the text
  // goes nowhere, and neither does what is changed in it.
  server.run("target.remove", { postId: post, channelId: colleagues });
  expect(
    changedFor((device) =>
      device.change("part.setText", { id: first, text: "Unread" }),
    ),
  ).toEqual([]);
});

it("makes the digests that it has always made", () => {
  const server = setup();
  // As it was written: with its spaces, its line ends and its letters of
  // two characters.
  server.run("part.setText", { id: first, text: " Grüße 👋\r\ncafe\u0301\n" });
  add(server, second, first, "Two");
  attach(server, id(51), photo, "A photo ");
  attach(server, id(52), chart);

  // An app that was offline for days sends the digest of its version to the
  // server of another. If this fails, the digest needs another argument,
  // and not another value here: see `seenOf`.
  expect(seenIn(server.device().view(), post)).toEqual({
    [colleagues]: "1538yko",
  });
});

it("takes a text that was cut in the middle of a character for the one that the server has of it", () => {
  const [cut, kept, clean] = [
    "@\ud83dada",
    "@\ufffd\ufffd\ufffdada",
    "@ada",
  ].map((text) => {
    const server = setup();
    server.run("part.setText", { id: first, text });
    return seenIn(server.device().view(), post)[colleagues];
  });
  expect(cut).toBe(kept);
  // But not for one without anything in its place, which can be a mention.
  expect(clean).not.toBe(cut);
});

function add(
  to: Server | Device,
  partId: string,
  afterId: string,
  text: string,
): void {
  const args = { id: partId, postId: post, channelId: null, afterId, text };
  if ("run" in to) to.run("part.add", args);
  else to.change("part.add", args);
}

/** Attaches an image to the first part. */
function attach(
  to: Server | Device,
  attachment: string,
  mediaId: string,
  alt = "",
): void {
  const args = { id: attachment, partId: first, mediaId, alt };
  if ("run" in to) to.run("media.attach", args);
  else to.change("media.attach", args);
}
