import { BSON, type Db, type Document } from "mongodb";
import type { CompiledQuery } from "./compiled-query";
import { MAX_OUTPUT_ROWS, MAX_RESULT_BYTES, QUERY_MAX_TIME_MS } from "../limits";

/** Optional tighter caps for one query (the connector passes them). Values above the built-in caps are ignored. */
export interface ExecutionLimits {
  maxRows?: number;
  maxBytes?: number;
  maxTimeMs?: number;
  /**
   * Aborts the query (the connector passes one per job for `cancel`). Honoured by find, aggregate and
   * filtered counts; distinct and estimated counts are cheap and bounded by maxTimeMS anyway.
   */
  signal?: AbortSignal;
}

export interface ExecutionResult {
  rows: unknown[];
  executionMs: number;
  truncated: boolean;
}

/**
 * Runs a compiled query using read-only driver methods only.
 * The customer connection itself must also be a read-only user (checked on connect).
 */
export async function execute(db: Db, q: CompiledQuery, limits: ExecutionLimits = {}): Promise<ExecutionResult> {
  const coll = db.collection(q.collection);
  const maxRows = Math.max(1, Math.min(MAX_OUTPUT_ROWS, limits.maxRows ?? MAX_OUTPUT_ROWS));
  const maxTimeMS = Math.max(1, Math.min(QUERY_MAX_TIME_MS, limits.maxTimeMs ?? QUERY_MAX_TIME_MS));
  const maxBytes = Math.max(1, Math.min(MAX_RESULT_BYTES, limits.maxBytes ?? MAX_RESULT_BYTES));
  const signal = limits.signal;
  signal?.throwIfAborted();
  const started = performance.now();
  let rows: unknown[];
  let truncated = false;

  switch (q.op) {
    case "find":
      // At the row cap, fetch one extra row so a cut-off result is reported as truncated.
      rows = await coll
        .find(q.filter, {
          projection: q.projection,
          sort: q.sort as Document | undefined,
          limit: q.limit >= maxRows ? maxRows + 1 : q.limit,
          maxTimeMS,
          ...(signal ? { signal } : {}),
        })
        .toArray();
      truncated = rows.length > maxRows;
      rows = rows.slice(0, maxRows);
      break;
    case "count": {
      const count =
        Object.keys(q.filter).length === 0
          ? await coll.estimatedDocumentCount({ maxTimeMS })
          : await coll.countDocuments(q.filter, { maxTimeMS, ...(signal ? { signal } : {}) });
      rows = [{ count }];
      break;
    }
    case "distinct": {
      const values = await coll.distinct(q.field, q.filter, { maxTimeMS });
      truncated = values.length > maxRows;
      rows = values.slice(0, maxRows);
      break;
    }
    case "aggregate":
      rows = await coll.aggregate(probeRowCap(q.pipeline, maxRows), { maxTimeMS, allowDiskUse: false, ...(signal ? { signal } : {}) }).toArray();
      truncated = rows.length > maxRows;
      rows = rows.slice(0, maxRows);
      break;
  }

  const executionMs = Math.round(performance.now() - started);
  const capped = capBySize(rows, maxBytes);
  return { rows: capped.rows, executionMs, truncated: truncated || capped.truncated };
}

/**
 * The validator ends every pipeline with `$limit` ≤ MAX_OUTPUT_ROWS. When that limit reaches the row cap,
 * ask for one row more than the cap so we can tell "exactly 100 rows" from "cut off at 100".
 */
function probeRowCap(pipeline: Document[], maxRows: number): Document[] {
  const last = pipeline.at(-1);
  if (!last || typeof last.$limit !== "number" || last.$limit < maxRows) return pipeline;
  return [...pipeline.slice(0, -1), { $limit: maxRows + 1 }];
}

function capBySize(rows: unknown[], maxBytes: number): { rows: unknown[]; truncated: boolean } {
  let out = rows;
  let truncated = false;
  while (out.length > 1 && Buffer.byteLength(BSON.EJSON.stringify(out as Document[])) > maxBytes) {
    out = out.slice(0, Math.floor(out.length / 2));
    truncated = true;
  }
  return { rows: out, truncated };
}
