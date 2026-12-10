import { createHash, type KeyObject } from "node:crypto";
import { BSON, MongoServerError, type Db, type Document } from "mongodb";
import {
  execute,
  guardCompiledQuery,
  processRows,
  verifyJobPayload,
  type CollectionInfo,
  type CompiledQuery,
  type FieldInfo,
} from "@bayanzo/core";
import {
  CONNECTOR_CLOCK_SKEW_MS,
  CONNECTOR_JOB_TTL_MS,
  CONNECTOR_PROTOCOL_VERSION,
  JobSchema,
  type ConnectorErrorKind,
  type Job,
  type JobLimits,
  type JobMessage,
  type ResultMessage,
} from "@bayanzo/shared";

/** Remembers job ids until they expire, so a captured job can't be replayed. */
export class ReplayCache {
  private readonly seen = new Map<string, number>();

  /** False if the id was already used. Otherwise records it until `until` (epoch ms). */
  claim(jobId: string, until: number, now: number): boolean {
    if (this.seen.size > 1000) for (const [id, t] of this.seen) if (t < now) this.seen.delete(id);
    if (this.seen.has(jobId)) return false;
    this.seen.set(jobId, until);
    return true;
  }
}

export interface JobConnection {
  db: Db;
  /** Only "ready" connections run jobs: an unsafe (writable) or unreachable one never does. */
  status: "ready" | "unsafe" | "unreachable";
}

export interface JobContext {
  /** From the API's `welcome`: a job naming any other tenant is refused. */
  tenantId: string;
  /** Bayanzo signing keys this connector trusts, by kid. */
  trustedKeys: ReadonlyMap<string, KeyObject>;
  connections: ReadonlyMap<string, JobConnection>;
  /** Local caps from the connector's own config; can only tighten the job's limits. */
  localLimits?: Partial<JobLimits>;
  replay: ReplayCache;
  now?: () => number;
}

/** What the job ran, for logs and the audit log (never includes rows). */
export interface JobSummary {
  jobId: string;
  runId?: string;
  connectionId?: string;
  collection?: string;
  op?: string;
  /** sha256 of the job's query text: lets an auditor match a line to a query without storing it. */
  queryHash?: string;
  /** The query text itself; only set for signed, well-formed jobs. The audit log keeps it only if asked to. */
  query?: string;
  outcome: "ok" | "cancelled" | ConnectorErrorKind;
  reason?: string;
  rows?: number;
  executionMs?: number;
}

/** A minimal CollectionInfo so the shared masking code can apply the job's field policy. */
function policyCollection(collection: string, policy: Job["fieldPolicy"]): CollectionInfo {
  const field = (path: string, access: "deny" | "mask"): FieldInfo => ({
    path,
    access,
    types: {},
    presence: 1,
    inArray: false,
    synonyms: [],
    pii: access === "deny" ? "sensitive" : "pii",
    isIndexed: false,
  });
  return {
    name: collection,
    enabled: true,
    docCountEstimate: 0,
    indexes: [],
    sampleDocs: [],
    fields: [...policy.deny.map((p) => field(p, "deny")), ...policy.mask.map((p) => field(p, "mask"))],
  };
}

const tighter = (a: number, b: number | undefined) => (b === undefined ? a : Math.min(a, b));

/**
 * Runs one job through the fixed pipeline: verify signature → check the job (version, expiry,
 * tenant, connection, replay) → guard → execute with caps → mask. Never throws: every failure
 * becomes an error result. Order matters: nothing in the payload is trusted before the signature is.
 */
export async function runJob(ctx: JobContext, msg: JobMessage, signal?: AbortSignal): Promise<{ result: ResultMessage; summary: JobSummary }> {
  const now = (ctx.now ?? Date.now)();
  const summary: JobSummary = { jobId: msg.jobId, outcome: "ok" };
  const fail = (kind: ConnectorErrorKind, reason: string, db?: { code?: number; codeName?: string }) => {
    summary.outcome = kind;
    summary.reason = reason;
    const error = { kind, reason, ...(db?.code !== undefined ? { code: db.code } : {}), ...(db?.codeName ? { codeName: db.codeName } : {}) };
    return { result: { t: "result", jobId: msg.jobId, ok: false, error } as ResultMessage, summary };
  };

  const key = ctx.trustedKeys.get(msg.kid);
  if (!key) return fail("rejected", `unknown signing key ${String(msg.kid).slice(0, 40)}`);
  if (typeof msg.payload !== "string" || typeof msg.sig !== "string" || !verifyJobPayload(key, msg.payload, msg.sig)) {
    return fail("rejected", "invalid signature");
  }

  let job: Job;
  try {
    const parsed = JobSchema.safeParse(JSON.parse(msg.payload));
    if (!parsed.success) {
      const v = (JSON.parse(msg.payload) as { v?: unknown }).v;
      return fail("rejected", v !== CONNECTOR_PROTOCOL_VERSION ? `unsupported protocol version ${String(v)}` : "malformed job");
    }
    job = parsed.data;
  } catch {
    return fail("rejected", "malformed job");
  }
  summary.connectionId = job.connectionId;
  summary.runId = job.runId;
  summary.queryHash = `sha256:${createHash("sha256").update(job.query).digest("hex")}`;
  summary.query = job.query;
  if (job.jobId !== msg.jobId) return fail("rejected", "job does not match the message");
  if (job.exp < now - CONNECTOR_CLOCK_SKEW_MS || job.exp > now + CONNECTOR_JOB_TTL_MS + CONNECTOR_CLOCK_SKEW_MS) return fail("rejected", "job expired");
  if (job.tenantId !== ctx.tenantId) return fail("rejected", "job is for another tenant");
  const conn = ctx.connections.get(job.connectionId);
  if (!conn) return fail("rejected", "unknown connection");
  if (conn.status !== "ready") return fail("db_unreachable", `connection is ${conn.status}`);
  if (!ctx.replay.claim(job.jobId, job.exp + CONNECTOR_CLOCK_SKEW_MS, now)) return fail("rejected", "job already used");

  let query: CompiledQuery;
  try {
    // relaxed: numbers come back as JS numbers (the guard checks e.g. find.limit); ObjectId/Date survive.
    query = BSON.EJSON.parse(job.query, { relaxed: true }) as CompiledQuery;
  } catch {
    return fail("rejected", "malformed query");
  }
  summary.collection = typeof query?.collection === "string" ? query.collection : undefined;
  summary.op = typeof query?.op === "string" ? query.op : undefined;
  const guard = guardCompiledQuery(query);
  if (!guard.ok) return fail("rejected", `rejected by guard: ${guard.reason}`);

  const local = ctx.localLimits ?? {};
  const limits = {
    maxRows: tighter(job.limits.maxRows, local.maxRows),
    maxBytes: tighter(job.limits.maxBytes, local.maxBytes),
    maxTimeMs: tighter(job.limits.maxTimeMs, local.maxTimeMs),
  };

  try {
    const res = await execute(conn.db, query, { ...limits, signal });
    const rows = processRows(res.rows, policyCollection(query.collection, job.fieldPolicy), {
      distinctField: query.op === "distinct" ? query.field : undefined,
    });
    summary.rows = rows.length;
    summary.executionMs = res.executionMs;
    return {
      result: {
        t: "result",
        jobId: job.jobId,
        ok: true,
        rows: BSON.EJSON.stringify(rows as Document[], { relaxed: false }),
        truncated: res.truncated,
        executionMs: res.executionMs,
      },
      summary,
    };
  } catch (err) {
    if (signal?.aborted) {
      const r = fail("failed", "cancelled");
      summary.outcome = "cancelled";
      return r;
    }
    const e = err as { name?: string; code?: unknown; codeName?: string };
    if (err instanceof MongoServerError && (e.code === 50 || e.codeName === "MaxTimeMSExpired")) return fail("timeout", "query timed out", { code: 50 });
    if (e?.name === "MongoServerSelectionError" || e?.name === "MongoNetworkError" || e?.name === "MongoNetworkTimeoutError") {
      return fail("db_unreachable", "database unreachable");
    }
    const code = typeof e?.code === "number" ? e.code : undefined;
    const codeName = typeof e?.codeName === "string" ? e.codeName.slice(0, 100) : undefined;
    return fail("failed", `query failed${codeName ? `: ${codeName}` : ""}${code !== undefined ? ` (${code})` : ""}`, { code, codeName });
  }
}
