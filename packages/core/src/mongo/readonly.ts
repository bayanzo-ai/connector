import type { MongoClient } from "mongodb";

/**
 * Actions that only read data or metadata. Anything else (including actions we don't
 * recognise) makes the connection fail the read-only check — we fail closed.
 */
export const READ_ONLY_ACTIONS = new Set([
  "find",
  "listCollections",
  "listIndexes",
  "listSearchIndexes",
  "listDatabases",
  "collStats",
  "dbStats",
  "dbHash",
  "indexStats",
  "planCacheRead",
  "changeStream",
  "killCursors",
  "validate",
  "useUUID",
  // MongoDB 8+: part of the built-in read roles; lets permitted operations read raw
  // time-series buckets. Grants no write capability by itself.
  "performRawDataOperations",
]);

interface Privilege {
  resource?: { db?: string; collection?: string; cluster?: boolean; anyResource?: boolean };
  actions?: string[];
}

interface ConnectionStatusResult {
  authInfo?: {
    authenticatedUsers?: { user: string; db: string }[];
    authenticatedUserRoles?: { role: string; db: string }[];
    authenticatedUserPrivileges?: Privilege[];
  };
}

export type ReadOnlyCheck =
  | { ok: true; roles: string[] }
  | { ok: false; code: ReadOnlyFailure; reason: string; disallowedActions?: string[] };

/** Why a check failed: no credentials, a user that can write, or a user that can't read the target database. */
export type ReadOnlyFailure = "unauthenticated" | "can_write" | "no_read_access";

/** Pure evaluation of a `connectionStatus` result (unit-testable). */
export function evaluatePrivileges(status: ConnectionStatusResult, databaseName: string): ReadOnlyCheck {
  const info = status.authInfo;
  if (!info?.authenticatedUsers?.length) {
    return {
      ok: false,
      code: "unauthenticated",
      reason: "The connection is not authenticated. Use a dedicated database user with read-only access.",
    };
  }
  const privileges = info.authenticatedUserPrivileges ?? [];
  const disallowed = new Set<string>();
  let canFindTarget = false;

  for (const p of privileges) {
    for (const action of p.actions ?? []) {
      if (!READ_ONLY_ACTIONS.has(action)) disallowed.add(action);
    }
    const r = p.resource ?? {};
    const appliesToTarget = r.anyResource || r.db === databaseName || r.db === "";
    if (appliesToTarget && p.actions?.includes("find")) canFindTarget = true;
  }

  if (disallowed.size > 0) {
    return {
      ok: false,
      code: "can_write",
      reason: "This database user can modify data or settings. Please connect with a read-only user (built-in \"read\" role).",
      disallowedActions: [...disallowed].sort(),
    };
  }
  if (!canFindTarget) {
    return { ok: false, code: "no_read_access", reason: `This user can't read the "${databaseName}" database. Grant it the "read" role on that database.` };
  }
  return { ok: true, roles: (info.authenticatedUserRoles ?? []).map((r) => `${r.role}@${r.db}`) };
}

export async function checkReadOnly(client: MongoClient, databaseName: string): Promise<ReadOnlyCheck> {
  const status = (await client.db("admin").command({ connectionStatus: 1, showPrivileges: true })) as ConnectionStatusResult;
  return evaluatePrivileges(status, databaseName);
}
