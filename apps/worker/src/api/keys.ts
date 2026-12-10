import {
  type ApiKey,
  type ApiScope,
  apiKeyPrefixes,
  type CreateApiKeyRequest,
  type Environment,
  environments,
  maxApiKeys,
  type Role,
} from "@pigy/core";
import { and, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  allowedEmails,
  apiKeys,
  sessions,
  users,
  workspaces,
} from "../db/schema.ts";
import { randomHex, sha256Hex } from "../digest.ts";
import type { WorkspaceIdentity } from "../workspace/store.ts";

/**
 * The keys of the public API, in D1. A key is "<prefix><id>_<secret>":
 *
 * - The prefix says the environment of the workspace that the key
 *   belongs to, `apiKeyPrefixes`.
 * - The ID names the row, so a key is found without its secret being
 *   compared with anything in the database.
 * - The secret is 256 bits from the system's random source, of which only
 *   a SHA-256 is stored. That is enough for a secret that cannot be
 *   guessed, unlike for a password.
 *
 * The key itself is handed out once, by `createApiKey`, and is in no log:
 * what names a key anywhere else is its ID.
 */

const encoder = new TextEncoder();

/** A key as it is written, in its three parts. */
const keyPattern = new RegExp(
  `^(${environments.map((environment) => apiKeyPrefixes[environment]).join("|")})([0-9a-f]{16})_([0-9a-f]{64})$`,
);

/**
 * How often the last use of a key is written, at most, in milliseconds:
 * not with every request, which would be a write to D1 each.
 */
export const lastUsedEveryMs = 60 * 1000;

const shown = {
  id: apiKeys.id,
  name: apiKeys.name,
  prefix: apiKeys.prefix,
  scopes: apiKeys.scopes,
  createdAt: apiKeys.createdAt,
  lastUsedAt: apiKeys.lastUsedAt,
  expiresAt: apiKeys.expiresAt,
};

type Shown = {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
};

const apiKeyOf = (row: Shown): ApiKey => ({
  ...row,
  createdAt: row.createdAt.getTime(),
  lastUsedAt: row.lastUsedAt?.getTime() ?? null,
  expiresAt: row.expiresAt?.getTime() ?? null,
});

/** The keys of a workspace that are not revoked, the newest first. */
export async function apiKeysOf(
  db: DrizzleD1Database,
  workspaceId: string,
): Promise<ApiKey[]> {
  const rows = await db
    .select(shown)
    .from(apiKeys)
    .where(and(eq(apiKeys.workspaceId, workspaceId), isNull(apiKeys.revokedAt)))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
  return rows.map(apiKeyOf);
}

/**
 * Makes a key for `workspace` and returns it with its secret, which is
 * the key itself: nothing can hand it out again.
 *
 * `sessionId` is the session that the request came with. No key is made
 * unless it is still a session of the owner of the workspace when the key
 * is stored: `signed_out`. A request passes the check of its session and
 * then waits, for its body if for nothing else, and a sign-in elsewhere
 * can end the sessions of the account meanwhile and revoke its keys,
 * `auth/session.ts`. A key that was stored after that would be a new one,
 * good for the identity that was just revoked. Whatever ends the access
 * of an account ends its sessions, so the session is what is asked.
 *
 * `full` if the workspace has as many keys as it can have.
 */
export async function createApiKey(
  db: DrizzleD1Database,
  workspace: WorkspaceIdentity,
  sessionId: string,
  { name, scopes, expiresAt }: CreateApiKeyRequest,
  now: Date,
): Promise<{ apiKey: ApiKey; secret: string } | "full" | "signed_out"> {
  const id = randomHex(8);
  const secret = randomHex(32);
  const prefix = apiKeyPrefixes[workspace.environment];
  const row = {
    id,
    workspaceId: workspace.id,
    name,
    // Enough to tell the keys of a person apart, and nothing of the secret.
    prefix: `${prefix}${id.slice(0, 8)}`,
    secretHash: await sha256Hex(secret),
    scopes,
    createdAt: now,
    lastUsedAt: null,
    expiresAt: expiresAt === null ? null : new Date(expiresAt),
  };
  const session = and(
    eq(sessions.id, sessionId),
    eq(sessions.userId, workspace.ownerId),
  );
  // Counted, checked and stored in one statement. Of the requests that
  // arrive together when there is room for one key, one finds the room,
  // and what ends the session comes before this statement or after it,
  // never between its check and its insert. The values are written as
  // the columns of `apiKeys` store them.
  const stored = await db.run(sql`
    insert into ${apiKeys} (
      ${sql.identifier(apiKeys.id.name)},
      ${sql.identifier(apiKeys.workspaceId.name)},
      ${sql.identifier(apiKeys.name.name)},
      ${sql.identifier(apiKeys.prefix.name)},
      ${sql.identifier(apiKeys.secretHash.name)},
      ${sql.identifier(apiKeys.scopes.name)},
      ${sql.identifier(apiKeys.createdAt.name)},
      ${sql.identifier(apiKeys.expiresAt.name)}
    )
    select ${row.id}, ${row.workspaceId}, ${row.name}, ${row.prefix},
      ${row.secretHash}, ${JSON.stringify(row.scopes)},
      ${row.createdAt.getTime()}, ${row.expiresAt?.getTime() ?? null}
    where (
      select count(*) from ${apiKeys}
      where ${apiKeys.workspaceId} = ${row.workspaceId}
        and ${apiKeys.revokedAt} is null
    ) < ${maxApiKeys}
      and exists (select 1 from ${sessions} where ${session})`);
  if (stored.meta.changes === 0) {
    // Which of the two it was, for the answer alone: nothing is stored
    // by it.
    const [still] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(session);
    return still ? "full" : "signed_out";
  }
  return { apiKey: apiKeyOf(row), secret: `${prefix}${id}_${secret}` };
}

/**
 * Revokes a key of `workspaceId`: it calls nothing from the next request
 * on. Returns whether there was such a key that was not revoked.
 */
export async function revokeApiKey(
  db: DrizzleD1Database,
  workspaceId: string,
  id: string,
  now: Date,
): Promise<boolean> {
  const revoked = await db
    .update(apiKeys)
    .set({ revokedAt: now })
    .where(
      and(
        eq(apiKeys.id, id),
        // The workspace is part of the question: a key of another one is
        // answered like one that does not exist.
        eq(apiKeys.workspaceId, workspaceId),
        isNull(apiKeys.revokedAt),
      ),
    )
    .returning({ id: apiKeys.id });
  return revoked.length > 0;
}

/** Whom a key acts for, and what it may do. */
export type ApiKeyAuth = {
  key: { id: string; name: string; scopes: ApiScope[]; expiresAt: Date | null };
  workspace: WorkspaceIdentity;
  owner: { id: string; email: string; name: string };
  role: Role;
};

/** Why a key was not taken. The words are for whoever sent it. */
export type ApiKeyRefusal = { refused: string };

const unknown = { refused: "This API key is not valid" };

/**
 * The refusal of a key whose owner is no longer let in, which is also what
 * a request is told that finds the workspace of its key frozen on its way:
 * `intakeOf` of routes.ts.
 */
export const ownerWithoutAccess =
  "The owner of this API key no longer has access";

/**
 * Whom `key` acts for, or why it is refused. `key` is what came after
 * "Bearer".
 *
 * The owner of the workspace is looked up with the key, on every request,
 * and has to be invited still: by the row of the allowlist that a session
 * goes by, or by `adminEmails`. So the keys of a person who is removed
 * stop with the next request, whichever way their access ended: a row
 * that an admin removed, or an address that was taken out of
 * `ADMIN_EMAILS`, which no route hears of. The key has to be read anyway,
 * and the owner comes with it in one statement.
 *
 * That lookup goes by the address that is stored for the owner, which
 * says who they were at their last sign-in that succeeded, and an address
 * can become somebody else's. So the keys are also revoked, and do not
 * come back, wherever something says that the address may no longer be
 * the owner's: when Google says at a sign-in that the account no longer
 * has it, or that another account has it, by `auth/session.ts`, and when
 * an admin removes the address from the allowlist, by `admin/routes.ts`,
 * because a new invitation of the address may be meant for somebody else.
 *
 * Until the secret has been found right, every refusal reads the same:
 * whoever has no key learns nothing of the keys that exist.
 */
export async function verifyApiKey(
  db: DrizzleD1Database,
  key: string,
  adminEmails: ReadonlySet<string>,
  now: Date,
): Promise<ApiKeyAuth | ApiKeyRefusal> {
  const [, prefix, id, secret] = keyPattern.exec(key) ?? [];
  if (!prefix || !id || !secret) return unknown;
  const [row] = await db
    .select({
      name: apiKeys.name,
      secretHash: apiKeys.secretHash,
      scopes: apiKeys.scopes,
      lastUsedAt: apiKeys.lastUsedAt,
      expiresAt: apiKeys.expiresAt,
      revokedAt: apiKeys.revokedAt,
      workspaceId: workspaces.id,
      environment: workspaces.environment,
      ownerId: users.id,
      email: users.email,
      ownerName: users.name,
      role: allowedEmails.role,
    })
    .from(apiKeys)
    .innerJoin(workspaces, eq(workspaces.id, apiKeys.workspaceId))
    .innerJoin(users, eq(users.id, workspaces.ownerId))
    .leftJoin(allowedEmails, eq(allowedEmails.email, users.email))
    .where(eq(apiKeys.id, id));
  if (!row) return unknown;

  const expected = encoder.encode(row.secretHash);
  const actual = encoder.encode(await sha256Hex(secret));
  // In constant time, as for the secret of a session: how long a wrong
  // secret takes says nothing about how much of it was right.
  if (
    expected.byteLength !== actual.byteLength ||
    !crypto.subtle.timingSafeEqual(expected, actual)
  ) {
    return unknown;
  }
  // A key says its environment twice, in its prefix and by its workspace.
  // They agree for every key that pigy made.
  if (prefix !== apiKeyPrefixes[row.environment as Environment]) return unknown;
  if (row.revokedAt) return { refused: "This API key was revoked" };
  if (row.expiresAt && now >= row.expiresAt) {
    return { refused: "This API key has expired" };
  }
  const role = adminEmails.has(row.email) ? "admin" : row.role;
  if (!role) {
    return { refused: ownerWithoutAccess };
  }

  if (
    !row.lastUsedAt ||
    now.getTime() - row.lastUsedAt.getTime() >= lastUsedEveryMs
  ) {
    const stale = new Date(now.getTime() - lastUsedEveryMs);
    await db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      // Asked again here: of the requests that arrive together, one writes.
      .where(
        and(
          eq(apiKeys.id, id),
          or(isNull(apiKeys.lastUsedAt), lte(apiKeys.lastUsedAt, stale)),
        ),
      );
  }
  return {
    key: { id, name: row.name, scopes: row.scopes, expiresAt: row.expiresAt },
    workspace: {
      id: row.workspaceId,
      ownerId: row.ownerId,
      environment: row.environment,
    },
    owner: { id: row.ownerId, email: row.email, name: row.ownerName },
    role,
  };
}
