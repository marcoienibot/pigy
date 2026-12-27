import { z } from "zod";
import { maxImageBytes } from "../media/image.ts";
import {
  maxWorkspaceMediaBytes,
  maxWorkspaceVideoBytes,
  uploadRequestsPerMinute,
} from "../media/upload.ts";
import { maxVideoBytes } from "../media/video.ts";
import { maxWorldVideoBytes } from "../network/limits.ts";
import { sandboxVideo } from "../sandbox.ts";
import { maxImagesPerPart, maxUploading } from "../sync/tables.ts";
import {
  type ApiOperation,
  apiAssetWeight,
  apiBasePath,
  apiMediaSchema,
  apiOperations,
  apiPostSchema,
  apiSchemaNames,
  assetLimits,
  assetWeight,
  createPostRequestSchema,
  fileArrivalMs,
  maxApiAnswerTextLength,
  maxApiBodyBytes,
  maxApiUploadBytes,
  updatePostRequestSchema,
} from "./v1.ts";

/**
 * The OpenAPI document of the public API, made from the schemas and the
 * list of routes in `./v1.ts`: the ones that the Worker parses with and
 * registers its routes from. Nothing here describes a shape a second time.
 */

/** A JSON value, as a document is one. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type JsonObject = { [key: string]: Json };

/** How many requests a key may make in a minute. */
export const apiRateLimit = { limit: 120, periodSeconds: 60 } as const;

const ref = (name: string) => `#/components/schemas/${name}`;

/** What the document says before its routes. Markdown. */
const introduction = `The API of pigy does what the app does: it writes posts, shares them now, schedules them or puts them into the queue, and reads what became of them.

**Keys.** Make a key in the app, under Settings → API, and send it with every request: \`Authorization: Bearer <key>\`. A key belongs to one workspace. One that begins with \`pigy_live_\` posts to the real networks, one that begins with \`pigy_test_\` to the simulated networks of the sandbox, so a script can be tried without posting for real. A key has scopes, and a request that needs another is refused with a 403.

**Errors.** Every answer that is not a success is \`{ "error": name, "message": text }\`. The name follows from the status: \`UnauthorizedError\` for 401 and 403, \`NotFoundError\` for 404, \`LimitReachedError\` for 429, \`InvalidInputError\` for every other 4xx, \`UnexpectedError\` for 5xx. An \`InvalidInputError\` about one field of the request names it in \`field\`. A 409 says that the post is not in a state for what was asked: it has gone out, is being sent, or is not in the queue.

**Repeating a request.** Send an \`Idempotency-Key\` header of up to 255 visible ASCII characters with a write. Each API key has its own set of keys. For 30 days, repeating a completed write with the same method, path and body returns the original status and the current post, file or posting schedule. A deleted resource gives a 404. Reusing the key for a different request gives a 422. Send a direct upload again so pigy can compare the digest of the bytes.

**Refusals and retries.** A replay has the header \`Idempotent-Replayed: true\`. Once an answer is stored, repeating a post or edit skips URL fetches and upload charges. The workspace also replays refusals when storage is full or a post cannot be edited. A missing file (a 404 from its host) or invalid file at a URL gives a 400 naming the field. Repeating the request returns that same refusal even if the file has changed. Use a fresh key to try a corrected file.

**Temporary failures.** A 408 or 429 from pigy leaves the key available for a retry. The same applies to a 400 for an interrupted or timed-out download, an unreachable host or a host that answered with 408, 429 or 5xx. Request validation before the workspace is asked also leaves no record. If pigy returns a 5xx, retry with the same key. The write may already have succeeded and a retry without the key can make a second post.

**For servers and scripts.** The API sends no CORS headers and answers no preflight, so a page in a browser cannot call it from another site: a key is a secret, and a page has no place to keep one. Call it from a server or a command line.

**Images.** A part of a post has up to ${maxImagesPerPart} images, in \`assets\`: the post's \`assets\` for its first part, and \`assets\` of a part of \`metadata.thread\` for that one. Name an image by its address, \`{ "image": { "url": "https://…", "metadata": { "altText": "…" } } }\`, and pigy fetches it while it takes the request: an address that it cannot read, or a file that is no image, is refused with a 400 that names the field, and nothing of the request is carried out. Or upload the file first, with \`POST /media\`, and name it by the \`id\` of the answer, \`{ "image": { "mediaId": "…" } }\`: for a file that is not on the web, or one that several posts share. Either way the server keeps a copy of the image without what a camera wrote next to the picture, and makes a smaller one for a network that takes no larger, when the post goes out. All four services accept images. LinkedIn combines the images of every part of a thread into one post. Each service has its own limit on the length of an image description.

**Videos.** A part with a video takes one MP4 or QuickTime file and no other attachments. This applies to every thread part and service override. Use \`{ "video": { "url": "https://…", "metadata": { "altText": "…" } } }\` for a file up to ${maxVideoBytes / 1024 / 1024} MiB, or upload it with \`POST /media\` and use \`{ "video": { "mediaId": "…" } }\`. Both kinds accept Buffer's \`id\` in place of \`mediaId\`. The API returns \`mediaId\`, including for uploads in the editor. Only direct uploads require \`media:write\`. Posts and edits use \`posts:write\`. Drafts can refer to an upload in progress. To publish, wait for \`status\` to become \`ready\`. Each account has its own limits. In a sandbox, accounts accept at most ${maxWorldVideoBytes / 1024 / 1024} MiB per video. To try a URL in a sandbox, use \`${sandboxVideo}\` from its simulated web.

**Editing attachments.** In a PATCH, each part of \`metadata.thread\` or a service's \`thread\` keeps its attachments and descriptions at that position when you omit \`assets\`. This applies separately to each account. A new part starts empty. Send \`assets: []\` to clear a part. When you supply a service override, its first part copies any omitted \`text\` or \`assets\` from the post's first part. Include the override's \`thread\` to keep its later parts.

**Limits.** A key may make ${apiRateLimit.limit} requests a minute. Beyond that the answer is a 429 with \`Retry-After\`. JSON bodies can be up to ${maxApiBodyBytes / 1024} KiB. Direct uploads must arrive within ${fileArrivalMs / 60_000} minutes and fit in one request (${maxImageBytes / 1024 / 1024} MiB for images, ${maxApiUploadBytes / 1_000_000} MB for videos). A workspace can have ${maxUploading} uploads in progress and store ${maxWorkspaceMediaBytes / 1024 / 1024 / 1024} GiB of images and ${maxWorkspaceVideoBytes / 1024 / 1024 / 1024} GiB of videos. The app and all keys of one owner share ${uploadRequestsPerMinute} upload requests per minute. A post or edit can name up to ${assetLimits.perRequest} distinct URLs within that budget. Each image URL counts as ${assetWeight("image")} requests and each video URL as ${assetWeight("video")}. Reuse IDs for additional files. An answer carries at most ${maxApiAnswerTextLength} characters of the texts of posts and of the descriptions of their attachments, each attachment counting ${apiAssetWeight} more: a page of posts ends before the post that would take it past that, and one post leaves out the texts that its channels have of their own once there is no room for more. An entry of \`targets\` whose text was left out says so with \`textOmitted\`, and \`GET /posts/{id}/targets/{channelId}\` has it in full.

**Times** are ISO 8601, in UTC in every answer, from \`1970-01-01T00:00:00Z\` on, and in the year 9999 at the latest.

**Pages.** A list is answered a page at a time, with \`pageInfo\`: pass its \`endCursor\` as \`after\` for the next page while \`hasNextPage\` is true. A page can have fewer posts than were asked for.

**Stats.** An entry of \`targets\` that is \`sent\` has \`metrics\`: what people did with the post on its network, which pigy reads by itself, soon after the post was sent and less and less often after, for 30 days. Null until the first read.`;

/** The schemas that have a name, as JSON Schema, by their names. */
function namedSchemas(): { [name: string]: JsonObject } {
  const { schemas } = z.toJSONSchema(z.globalRegistry, {
    target: "draft-2020-12",
    uri: ref,
  }) as unknown as { schemas: { [name: string]: JsonObject } };
  return Object.fromEntries(
    Object.entries(schemas)
      .filter(([name]) => apiSchemaNames.has(name))
      .map(([name, schema]) => {
        // What a schema says of itself as a document of its own, which it
        // is not here.
        const { $schema: _, $id: __, ...rest } = schema;
        return [name, tidy(rest) as JsonObject];
      }),
  );
}

/** `schema` as the document refers to it: by its name if it has one. */
function schemaOf(schema: z.ZodType): JsonObject {
  const id = z.globalRegistry.get(schema)?.id;
  if (id !== undefined && apiSchemaNames.has(id)) return { $ref: ref(id) };
  const { $schema: _, ...rest } = z.toJSONSchema(schema, {
    target: "draft-2020-12",
  }) as JsonObject;
  return tidy(rest) as JsonObject;
}

/**
 * `schema` without the pattern that Zod writes next to the format of a
 * time: the format says it, and the pattern is two lines of noise.
 */
function tidy(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(tidy);
  if (typeof schema !== "object" || schema === null) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !(key === "pattern" && schema.format === "date-time"))
      .map(([key, value]) => [key, tidy(value)]),
  );
}

const errorContent = {
  "application/json": { schema: { $ref: ref("Error") } },
};

const error = (description: string): JsonObject => ({
  description,
  content: errorContent,
});

function operationOf(name: string, operation: ApiOperation): JsonObject {
  const pathParameters = [...operation.path.matchAll(/\{(\w+)\}/g)].map(
    ([, parameter = ""]): JsonObject => ({
      name: parameter,
      in: "path",
      required: true,
      schema: { type: "string" },
    }),
  );
  const queryParameters = Object.entries(operation.query?.shape ?? {}).map(
    ([parameter, schema]): JsonObject => {
      const { description, ...rest } = schemaOf(schema as z.ZodType);
      return {
        name: parameter,
        in: "query",
        required: false,
        ...(typeof description === "string" && { description }),
        schema: rest,
        // A list is written with commas: `status=draft,scheduled`.
        ...(rest.type === "array" && { style: "form", explode: false }),
      };
    },
  );
  const hasBody =
    operation.request !== undefined || operation.upload !== undefined;
  // What changes something can be named, to be carried out once.
  const writes = operation.method !== "get";
  const parameters = [
    ...pathParameters,
    ...queryParameters,
    ...(writes
      ? [
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            description:
              "Names the request, so that it is carried out once however often this API key sends it. A stored answer is returned with `Idempotent-Replayed: true`. See Refusals and retries above for exceptions.",
            schema: { type: "string", maxLength: 255 },
          } satisfies JsonObject,
        ]
      : []),
  ];
  // The same limits apply to direct uploads and files fetched for posts.
  const takesFiles =
    operation.upload !== undefined ||
    operation.request === createPostRequestSchema ||
    operation.request === updatePostRequestSchema;
  const success: JsonObject =
    operation.response === null
      ? { description: "Done" }
      : {
          description: "Success",
          content: {
            "application/json": { schema: schemaOf(operation.response) },
          },
        };
  const replay = writes
    ? {
        headers: {
          "Idempotent-Replayed": {
            description:
              "`true` when this answer replays a completed write or a refusal.",
            schema: { type: "string", enum: ["true"] },
          },
        },
      }
    : {};
  const refusal = (description: string) => ({
    ...error(description),
    ...replay,
  });
  return {
    operationId: name,
    summary: operation.summary,
    ...(operation.description && { description: operation.description }),
    ...(operation.scope && { "x-scope": operation.scope }),
    ...(parameters.length > 0 && { parameters }),
    ...(operation.request && {
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaOf(operation.request) },
        },
      },
    }),
    ...(operation.upload && {
      requestBody: {
        required: true,
        description: `Send the raw bytes with any \`Content-Type\`. Images can be up to ${maxImageBytes / 1024 / 1024} MiB and videos up to ${operation.upload.maxBytes / 1_000_000} MB.`,
        content: Object.fromEntries(
          [...operation.upload.types, "application/octet-stream"].map(
            (type): [string, JsonObject] => [
              type,
              { schema: { type: "string", contentMediaType: type } },
            ],
          ),
        ),
      },
    }),
    responses: {
      [String(operation.status)]: { ...success, ...replay },
      ...((writes || operation.query) && {
        "400": refusal("The request is not what the route takes"),
      }),
      "401": error("The key is missing, unknown, revoked or expired"),
      ...(operation.scope && {
        "403": error(`The key lacks the scope ${operation.scope}`),
      }),
      // A route that names something can find that it is not there. So
      // can the repeat of a write that names nothing and is answered
      // with a post, as `POST /posts`: the repeat is answered with the
      // post that the first request made, which can have been deleted
      // since.
      ...(pathParameters.length > 0
        ? {
            "404": refusal(
              "There is no such thing in the workspace of the key",
            ),
          }
        : writes &&
          operation.response === apiPostSchema && {
            "404": refusal(
              "Only for a repeat, with `Idempotent-Replayed: true`: the post that the request made the first time has been deleted since",
            ),
          }),
      // The file that an upload made is deleted when it is in no post a
      // day later, and its repeat is answered with it.
      ...(writes &&
        operation.response === apiMediaSchema && {
          "404": refusal(
            "Only for a repeat, with `Idempotent-Replayed: true`: the file that the request made the first time has been deleted since",
          ),
        }),
      ...(hasBody && {
        "408": error(
          takesFiles
            ? "The request was interrupted or its files took too long to arrive. Send it again"
            : "The request was interrupted. Send it again",
        ),
      }),
      ...(writes &&
        !operation.upload && {
          "409": refusal("The post is not in a state for this"),
        }),
      ...(hasBody && {
        "413": refusal(
          takesFiles
            ? "The body or a file is too large, or the workspace has no room for more files of this kind"
            : "The body is too large",
        ),
      }),
      ...(writes && {
        "422": error("The idempotency key was used for another request"),
      }),
      "429": {
        ...error(
          takesFiles
            ? "The key has made too many requests, its owner has uploaded too much in a minute, or the workspace has too many files on their way at once"
            : "The key has made too many requests",
        ),
        headers: {
          "Retry-After": {
            description: "After how many seconds to try again.",
            schema: { type: "integer" },
          },
        },
      },
    },
  };
}

/** The OpenAPI 3.1 document of the API. */
export function openApiDocument(): JsonObject {
  const paths: { [path: string]: JsonObject } = {};
  for (const [name, operation] of Object.entries<ApiOperation>(apiOperations)) {
    paths[operation.path] = {
      ...paths[operation.path],
      [operation.method]: operationOf(name, operation),
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "pigy API",
      version: "1",
      description: introduction,
    },
    servers: [{ url: apiBasePath }],
    security: [{ apiKey: [] }],
    paths,
    components: {
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description: "An API key from Settings → API.",
        },
      },
      schemas: namedSchemas(),
    },
  };
}
