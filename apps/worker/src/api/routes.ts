import {
  type ApiScope,
  idSchema,
  maxImageBytes,
  maxUploading,
  networks,
  uploadChunks,
  uuidv7,
} from "@pigy/core";
import {
  type ApiOperation,
  type ApiOperationName,
  apiOperations,
  apiRateLimit,
  apiTime,
  createPostRequestSchema,
  fileArrivalMs,
  idempotencyKeySchema,
  listPostsQuerySchema,
  maxApiBodyBytes,
  maxApiUploadBytes,
  movePostRequestSchema,
  openApiDocument,
  putPostingScheduleRequestSchema,
  updatePostRequestSchema,
} from "@pigy/core/api";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { readAdminEmails } from "../auth/config.ts";
import { sha256Hex } from "../digest.ts";
import type { AppDependencies, Bindings } from "../env.ts";
import { InvalidField, parseInput, routeOf } from "../errors.ts";
import { log } from "../log.ts";
import { imagesTransformer } from "../media/transform.ts";
import { countUploads } from "../media/uses.ts";
import { reachOf } from "../network/reach.ts";
import type {
  ApiAnswer,
  ApiCall,
  PostIntake,
  TakenFile,
} from "../workspace/api.ts";
import type { ApiRepeat } from "../workspace/store.ts";
import {
  abandonIntake,
  beginIntake,
  callWorkspaceApi,
  noteIntakeUpload,
} from "../workspace/workspaces.ts";
import { docsPage } from "./docs.ts";
import { type ApiKeyAuth, ownerWithoutAccess, verifyApiKey } from "./keys.ts";
import {
  AddressRefused,
  addressesOf,
  checkAddresses,
  dropFiles,
  FileRefused,
  type Intake,
  interrupted,
  readBody,
  takeAddresses,
  takeFile,
  uploadTooLarge,
} from "./media.ts";

/**
 * The public API, under `/api/v1`. `@pigy/core` has its routes and their
 * shapes, `apiOperations`, and every route here is registered from that
 * list: the OpenAPI document is made from the same one.
 *
 * - A request is authenticated by its key, `Authorization: Bearer`, and by
 *   nothing else. The session cookie is never read here, so no page, of
 *   pigy or of anybody, can call the API as the person who looks at it.
 *   No answer has a CORS header, and a preflight finds no route: a page of
 *   another site cannot send the header that carries a key.
 * - A key reaches the one workspace that it belongs to. Every route takes
 *   the workspace from the key, and nothing in a request names one.
 * - `callWorkspaceApi` commits a write as a whole and once for an
 *   `Idempotency-Key`. A request with files reserves their places first
 *   through `beginIntake`, which can answer a repeat straight away.
 */

/** The Hono environment of the routes of the API. */
type ApiEnv = {
  Bindings: Bindings;
  Variables: {
    /** Whom the key of the request acts for. Set by `withKey`. */
    api: ApiKeyAuth;
  };
};

type ApiContext = Context<ApiEnv>;

/**
 * The body of a request as text, read up to `maxApiBodyBytes` and no
 * further: a 413 for one that is longer.
 */
async function bodyText(c: ApiContext): Promise<string> {
  const tooLarge = () =>
    new HTTPException(413, {
      message: `The body is larger than ${maxApiBodyBytes / 1024} KiB`,
    });
  if (Number(c.req.header("Content-Length") ?? 0) > maxApiBodyBytes) {
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  await readBody(c.req.raw, (value) => {
    length += value.byteLength;
    if (length > maxApiBodyBytes) throw tooLarge();
    chunks.push(value);
  });
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch {
    throw new HTTPException(400, { message: "The body must be JSON" });
  }
}

function parseBody<T>(text: string, schema: z.ZodType<T>): T {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HTTPException(400, { message: "The body must be JSON" });
  }
  return parseInput(body, schema);
}

/**
 * The `Idempotency-Key` of the request, or undefined for a request without
 * one. A header that is no key is refused: a route asks before it fetches
 * or stores anything for the request.
 */
function idempotencyKeyOf(c: ApiContext): string | undefined {
  const header = c.req.header("Idempotency-Key");
  if (header === undefined) return undefined;
  if (!idempotencyKeySchema.safeParse(header).success) {
    throw new HTTPException(400, {
      message:
        "Idempotency-Key must be 1 to 255 characters of ASCII without spaces",
    });
  }
  return header;
}

/**
 * What names the call of a request that came with `Idempotency-Key`, for
 * the workspace to carry it out once, or undefined for a request without
 * the header. The key is the API key's together with the header: two keys
 * that send the same header name two calls. `fingerprint` says which
 * request it was: the same header with another method, path or body is
 * another request, and is refused.
 */
async function repeatOf(
  c: ApiContext,
  body: string,
): Promise<ApiRepeat | undefined> {
  const header = idempotencyKeyOf(c);
  if (header === undefined) return undefined;
  return {
    // The header as a digest: of one length whatever was sent.
    key: `api:${c.var.api.key.id}:${await sha256Hex(header)}`,
    fingerprint: await sha256Hex(
      `${c.req.method} ${new URL(c.req.url).pathname}\n${body}`,
    ),
  };
}

/**
 * The ID in the path, as the parameter `name`, or a 404: no row has an ID
 * that is not one.
 */
function idOf(c: ApiContext, what: string, name = "id"): string {
  const id = idSchema.safeParse(c.req.param(name));
  if (!id.success) {
    throw new HTTPException(404, { message: `There is no such ${what}` });
  }
  return id.data;
}

/**
 * Refuses what the schemas of a post cannot say: which of `mode`, `dueAt`
 * and `saveToDraft` go together.
 */
function checkSharing(
  body: {
    mode?: string | undefined;
    dueAt?: string | undefined;
    saveToDraft?: boolean | undefined;
  },
  modeRequired: boolean,
): void {
  if (modeRequired && !body.saveToDraft && body.mode === undefined) {
    throw new InvalidField(
      "mode",
      "mode: Say how to share the post, or save it as a draft with saveToDraft",
    );
  }
  if (body.mode === "customScheduled" && body.dueAt === undefined) {
    throw new InvalidField(
      "dueAt",
      "dueAt: A post with the mode customScheduled needs a time",
    );
  }
  if (body.dueAt !== undefined && body.mode !== "customScheduled") {
    throw new InvalidField(
      "dueAt",
      "dueAt: Only a post with the mode customScheduled takes a time",
    );
  }
}

/** The query of a request as `listPostsQuerySchema` has it. */
function postsQuery(c: ApiContext) {
  const { status, first, ...rest } = c.req.query();
  return parseInput(
    {
      // What is left is passed on as it is, for the schema to refuse a
      // parameter that the route does not have.
      ...rest,
      ...(status !== undefined && { status: status.split(",") }),
      ...(first !== undefined && {
        first: /^\d{1,6}$/.test(first) ? Number(first) : first,
      }),
    },
    listPostsQuerySchema,
  );
}

/** Reserve all the IDs before taking any of their files into the bucket. */
type FileIntake = {
  ids: string[];
  post?: PostIntake;
  take(intake: Intake): Promise<{
    call: ApiCall;
    /** For a raw file the fingerprint is only available after intake. */
    repeat?: ApiRepeat | undefined;
  }>;
};

/**
 * What a route makes of a request: the call into the workspace, or the
 * way to it for a request that names files by their addresses, which are
 * fetched and taken in first, `take`.
 */
type CallOf = (
  c: ApiContext,
  body: string,
  dependencies: AppDependencies,
) => ApiCall | FileIntake;

/**
 * The call of a post, with the files that its assets name by their
 * addresses fetched and taken in before, by `take`. The workspace
 * reserves their places first. The `fetch` is that of the
 * workspace, `reachOf`: a sandbox fetches from its simulated web, and
 * from nowhere else.
 */
function withFiles(
  c: ApiContext,
  { fetch, now, assetTimeoutMs }: AppDependencies,
  call: Extract<ApiCall, { op: "createPost" | "updatePost" }>,
): ReturnType<CallOf> {
  const { body } = call;
  const { addresses, weight } = addressesOf(body, now());
  if (addresses.length === 0) return call;
  return {
    ids: addresses.map(({ id }) => id),
    post: {
      id: call.op === "updatePost" ? call.id : null,
      channelIds: body.channelIds,
      mode: body.mode,
      saveToDraft: body.saveToDraft,
      services: networks.filter((service) => body.metadata?.[service]),
      kinds: addresses.map(({ kind }) => kind),
    },
    take: async (intake) => {
      // Only a new call fetches files.
      const ownHosts = [new URL(c.req.url).host];
      if (c.env.APP_URL && URL.canParse(c.env.APP_URL)) {
        ownHosts.push(new URL(c.env.APP_URL).host);
      }
      checkAddresses(addresses, ownHosts);
      await countedUploads(c, now(), weight);
      const files = await takeAddresses(
        intake,
        reachOf(c.var.api.workspace, c.env, fetch).fetch,
        addresses,
        assetTimeoutMs,
        ownHosts,
      );
      return { call: { ...call, files } };
    },
  };
}

/**
 * Counts what the person whose key it is uploads, `weight` requests of
 * the app's, and refuses beyond what they may in a minute: the API and
 * the app share it.
 */
async function countedUploads(c: ApiContext, now: Date, weight: number) {
  if (await countUploads(drizzle(c.env.DB), c.var.api.owner.id, now, weight)) {
    return;
  }
  c.header("Retry-After", String(apiRateLimit.periodSeconds));
  throw new HTTPException(429, {
    message:
      "This person has uploaded more files in the last minute than pigy takes, in the app and with their API keys together. Try again later.",
  });
}

/**
 * The routes that do their work in the workspace of the key, by the name
 * of their operation. The compiler asks for every operation of
 * `apiOperations`, here or in `ownRoutes` below.
 */
const workspaceRoutes = {
  listChannels: () => ({ op: "listChannels" }),
  getChannel: (c) => ({ op: "getChannel", id: idOf(c, "channel") }),
  listPosts: (c) => ({ op: "listPosts", query: postsQuery(c) }),
  getPost: (c) => ({ op: "getPost", id: idOf(c, "post") }),
  getPostTarget: (c) => ({
    op: "getPostTarget",
    id: idOf(c, "post"),
    channelId: idOf(c, "channel", "channelId"),
  }),
  createPost: (c, text, dependencies) => {
    const body = parseBody(text, createPostRequestSchema);
    checkSharing(body, true);
    return withFiles(c, dependencies, { op: "createPost", body });
  },
  updatePost: (c, text, dependencies) => {
    const id = idOf(c, "post");
    const body = parseBody(text, updatePostRequestSchema);
    checkSharing(body, false);
    return withFiles(c, dependencies, { op: "updatePost", id, body });
  },
  deletePost: (c) => ({ op: "deletePost", id: idOf(c, "post") }),
  movePost: (c, text) => ({
    op: "movePost",
    id: idOf(c, "post"),
    body: parseBody(text, movePostRequestSchema),
  }),
  getPostingSchedule: () => ({ op: "getPostingSchedule" }),
  putPostingSchedule: (_, text) => ({
    op: "putPostingSchedule",
    body: parseBody(text, putPostingScheduleRequestSchema),
  }),
} satisfies Partial<Record<ApiOperationName, CallOf>>;

/** The routes that are answered without the workspace. */
const ownRoutes = {
  getAccount: (c) => {
    const { key, owner, workspace } = c.var.api;
    return c.json(
      apiOperations.getAccount.response.parse({
        id: owner.id,
        email: owner.email,
        name: owner.name,
        workspace: { id: workspace.id, environment: workspace.environment },
        apiKey: {
          id: key.id,
          name: key.name,
          scopes: key.scopes,
          expiresAt:
            key.expiresAt === null ? null : apiTime(key.expiresAt.getTime()),
        },
      }),
    );
  },
} satisfies Record<
  Exclude<ApiOperationName, keyof typeof workspaceRoutes | "uploadMedia">,
  (c: ApiContext) => Response
>;

let document: ReturnType<typeof openApiDocument> | undefined;

/** Under `/api/v1`. */
export function apiRoutes(dependencies: AppDependencies): Hono<ApiEnv> {
  const { now, simulatedGoogle } = dependencies;
  const app = new Hono<ApiEnv>();

  // What the API is, for anybody: nothing of anybody's is in either.
  app.get("/openapi.json", (c) => {
    document ??= openApiDocument();
    return c.json(document);
  });
  app.get("/docs", (c) => {
    document ??= openApiDocument();
    return c.html(docsPage(document));
  });

  /**
   * Lets a request through that comes with a key which is good and has
   * `scope`, and sets `c.var.api`. A key that has made too many requests
   * is told when to come again.
   */
  const withKey =
    (scope: ApiScope | null): MiddlewareHandler<ApiEnv> =>
    async (c, next) => {
      const [, key] =
        /^Bearer +(\S+)$/i.exec(c.req.header("Authorization") ?? "") ?? [];
      const auth = key
        ? await verifyApiKey(
            drizzle(c.env.DB),
            key,
            readAdminEmails(c.env, simulatedGoogle, new URL(c.req.url).origin),
            now(),
          )
        : { refused: "Send an API key: Authorization: Bearer <key>" };
      if ("refused" in auth) {
        c.header("WWW-Authenticate", "Bearer");
        throw new HTTPException(401, { message: auth.refused });
      }
      // Counted per key, by its ID, which is no secret.
      const { success } = await c.env.API_RATE_LIMITER.limit({
        key: auth.key.id,
      });
      if (!success) {
        c.header("Retry-After", String(apiRateLimit.periodSeconds));
        throw new HTTPException(429, {
          message: `This API key has made more than ${apiRateLimit.limit} requests in a minute. Try again later.`,
        });
      }
      if (scope !== null && !auth.key.scopes.includes(scope)) {
        throw new HTTPException(403, {
          message: `This API key does not have the scope ${scope}`,
        });
      }
      c.set("api", auth);
      await next();
    };

  /** Answers as the workspace has answered `operation`. */
  const respond = (
    c: ApiContext,
    operation: ApiOperation,
    answer: ApiAnswer,
  ) => {
    // What the call was answered with before, said again: it was not
    // carried out now.
    if (answer.replayed) c.header("Idempotent-Replayed", "true");
    if (!answer.ok) {
      const status = answer.status as ContentfulStatusCode;
      throw answer.field === undefined
        ? new HTTPException(status, { message: answer.message })
        : new InvalidField(answer.field, answer.message, status);
    }
    return operation.response === null
      ? c.body(null, 204)
      : c.json(
          operation.response.parse(answer.body),
          answer.status as ContentfulStatusCode,
        );
  };

  /**
   * Takes the files of a request in, with `take`, carries the call that
   * makes their rows out in the workspace of the key, and answers as the
   * workspace says.
   *
   * What the request has put into the bucket is cleaned up afterwards:
   * what the rows of a call that was carried out need of it is kept, and
   * all of it goes when the call was refused or was a repeat, whose rows
   * were made by the request before. Nothing goes when the workspace could
   * not be asked or its answer was lost: the change may have been made.
   * The alarm of the workspace deletes what no row names then, as it does
   * for whatever a request leaves: see `Intake` of media.ts.
   *
   * All of it is one piece of work, which is handed to `waitUntil` before
   * the route waits for it, as the route that disconnects a channel does:
   * the runtime ends a request whose client has gone, and a script that
   * gives up on a slow request would leave the parts of an upload, and
   * files that no row names, with nobody to clean them up for the hour
   * until the alarm does. A client that has gone has `take` begin nothing
   * new, `signal` of the `Intake`.
   */
  const withIntake = async (
    c: ApiContext,
    operation: ApiOperation,
    { ids, post, take }: FileIntake,
    repeat?: ApiRepeat,
  ) => {
    const { workspace, key } = c.var.api;
    const where = { route: routeOf(c), workspaceId: workspace.id };
    const intake: Intake = {
      bucket: c.env.MEDIA,
      transformer: imagesTransformer(c.env.IMAGES),
      workspaceId: workspace.id,
      started: new Set(),
      unfinished: new Set(),
      noteUpload: (id, uploadId) =>
        noteIntakeUpload(c.env.WORKSPACE, workspace, id, uploadId),
      signal: c.req.raw.signal,
    };
    const abandon = async () => {
      const { cleaned, retry } = await dropFiles(intake, ids);
      try {
        await abandonIntake(c.env.WORKSPACE, workspace, cleaned, retry);
      } catch (error) {
        // The alarm still has the reservations if the call did not arrive.
        log.error(
          "media",
          "The reservations of an API request were not released",
          where,
          error,
        );
      }
    };
    const work = (async () => {
      const decision = await beginIntake(
        c.env.WORKSPACE,
        workspace,
        ids,
        repeat,
        post,
      );
      if (decision === "frozen") {
        c.header("WWW-Authenticate", "Bearer");
        throw new HTTPException(401, { message: ownerWithoutAccess });
      }
      if (decision === "full") {
        c.header("Retry-After", String(apiRateLimit.periodSeconds));
        throw new HTTPException(429, {
          message: `At most ${maxUploading} files can be on their way to this workspace at a time. Wait for uploads to finish.`,
        });
      }
      if (decision !== "reserved") return decision;
      let taken: Awaited<ReturnType<typeof take>>;
      try {
        taken = await take(intake);
        // A client can leave after the last byte, while the bucket
        // stores the clean copy or the digest is being computed.
        if (intake.signal.aborted) throw interrupted();
      } catch (error) {
        try {
          if (!repeat || !(error instanceof AddressRefused)) throw error;
          if (intake.signal.aborted) throw interrupted();
          // A concurrent request may have committed while we fetched.
          // Hand over only the safe field refusal and the reservation IDs.
          return await callWorkspaceApi(
            c.env.WORKSPACE,
            workspace,
            {
              op: "refuseFiles",
              ids,
              field: error.field,
              message: error.message,
            },
            key.id,
            repeat,
          );
        } finally {
          // Even a lost reply to a refusal leaves no rows for these files.
          await abandon();
        }
      }
      // Once dispatched the call may have committed even if it throws.
      // Only an explicit refusal or repeat lets us delete these files.
      const answer = await callWorkspaceApi(
        c.env.WORKSPACE,
        workspace,
        taken.call,
        key.id,
        repeat ?? taken.repeat,
      );
      if (!answer.ok || answer.replayed) await abandon();
      return answer;
    })();
    // The route reports errors. Do not have the runtime report them
    // again without passing them through `loggable`.
    c.executionCtx.waitUntil(
      work.then(
        () => {},
        () => {},
      ),
    );
    return respond(c, operation, await work);
  };

  const inWorkspace =
    (operation: ApiOperation, callOf: CallOf) => async (c: ApiContext) => {
      const text = operation.request ? await bodyText(c) : "";
      const prepared = callOf(c, text, dependencies);
      // Before anything is fetched for the request: a key that is refused
      // costs no request to anybody.
      const repeat =
        operation.method === "get" ? undefined : await repeatOf(c, text);
      if ("op" in prepared) {
        return respond(
          c,
          operation,
          await callWorkspaceApi(
            c.env.WORKSPACE,
            c.var.api.workspace,
            prepared,
            c.var.api.key.id,
            repeat,
          ),
        );
      }
      return withIntake(c, operation, prepared, repeat);
    };

  /**
   * `POST /media`: the body is the file. It is written into the bucket as
   * it comes and read there, `takeFile`, and only then is the workspace
   * asked to make its row. The file is whole in one request, so that
   * repeating the request is the way to go on after a broken connection,
   * with the same `Idempotency-Key`: a script has its file, where a page
   * on a phone has to take it up again in chunks, as the app does.
   */
  const uploadMedia = async (c: ApiContext) => {
    const at = now();
    const header = c.req.header("Content-Length");
    const declared =
      header === undefined || !/^\d{1,12}$/.test(header)
        ? undefined
        : Number(header);
    if (declared !== undefined && declared > maxApiUploadBytes) {
      throw new HTTPException(413, {
        message: uploadTooLarge,
      });
    }
    // A key that is refused is refused before the file is read.
    idempotencyKeyOf(c);
    // Keep the existing charge for an image with no Content-Length.
    // Charge for any extra chunks before storing them, even if a length
    // was supplied and understated.
    let charged = uploadChunks(declared ?? maxImageBytes);
    await countedUploads(c, at, charged + 2);
    const id = uuidv7(at);
    // Unlike a JSON post, this request has no fingerprint until the
    // whole file has arrived.
    return withIntake(c, apiOperations.uploadMedia, {
      ids: [id],
      async take(intake) {
        // The request is told by the digest of its file, for its repeats.
        const digest = new crypto.DigestStream("SHA-256");
        const hashing = digest.getWriter();
        let file: TakenFile;
        let received = 0;
        try {
          file = await takeFile(intake, id, (write) =>
            readBody(
              c.req.raw,
              async (piece) => {
                received += piece.byteLength;
                if (received > maxApiUploadBytes)
                  throw new FileRefused(uploadTooLarge, 413);
                const chunks = uploadChunks(received);
                if (chunks > charged) {
                  await countedUploads(c, now(), chunks - charged);
                  charged = chunks;
                }
                await write(piece);
                await hashing.write(piece);
              },
              dependencies.fileArrivalMs ?? fileArrivalMs,
            ),
          );
        } catch (error) {
          if (!(error instanceof FileRefused)) throw error;
          throw new HTTPException(error.status, { message: error.message });
        }
        await hashing.close();
        const hex = [...new Uint8Array(await digest.digest)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        return {
          call: { op: "createMedia", file },
          repeat: await repeatOf(c, `SHA-256 ${hex}`),
        };
      },
    });
  };

  for (const name of Object.keys(apiOperations) as ApiOperationName[]) {
    const operation: ApiOperation = apiOperations[name];
    const handler =
      name === "uploadMedia"
        ? uploadMedia
        : name in workspaceRoutes
          ? inWorkspace(
              operation,
              workspaceRoutes[name as keyof typeof workspaceRoutes],
            )
          : ownRoutes[name as keyof typeof ownRoutes];
    app.on(
      operation.method.toUpperCase(),
      operation.path.replace(/\{(\w+)\}/g, ":$1"),
      withKey(operation.scope),
      handler,
    );
  }

  return app;
}
