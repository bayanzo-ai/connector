import type { CompiledQuery } from "./compiled-query";
import { MAX_OUTPUT_ROWS } from "../limits";
import {
  ALLOWED_STAGES,
  BLOCKED_OPERATORS,
  EXPR_OPS,
  FIELD_QUERY_OPS,
  LOGICAL_QUERY_OPS,
  LOOKUP_KEYS,
  LOOKUP_SUB_STAGES,
  MAX_LOOKUP_STAGES,
  MAX_LOOKUP_SUB_LIMIT,
  MAX_LOOKUP_SUB_STAGES,
} from "./query-policy";
import { isPlainObject } from "../util";

/** Room for the stages the compiler adds (RLS $match, $unset/$set masking, $limit, joins). */
export const MAX_COMPILED_STAGES = 24;

/** Any `$`-prefixed key the guard accepts somewhere in a compiled query. */
const KNOWN_OPERATORS = new Set([
  ...LOGICAL_QUERY_OPS, ...FIELD_QUERY_OPS, ...EXPR_OPS, ...ALLOWED_STAGES, "$expr",
  // option keys inside stages/operators
  "$each",
]);

export type GuardResult = { ok: true } | { ok: false; reason: string };

/**
 * Structural safety check of a compiled query before it runs: read-only op, sane collection
 * name, allowlisted stages only, no blocked or unknown operators anywhere (recursive), bounded
 * size. It repeats the server validator's rules without needing the schema, so the connector
 * in the customer's backend never trusts the server blindly.
 */
export function guardCompiledQuery(q: CompiledQuery): GuardResult {
  const fail = (reason: string): GuardResult => ({ ok: false, reason });
  if (!q || typeof q !== "object") return fail("query must be an object");
  if (!["find", "count", "distinct", "aggregate"].includes(q.op)) return fail(`operation "${String((q as { op: unknown }).op)}" is not read-only`);
  if (!validCollectionName(q.collection)) return fail("invalid collection name");

  const scan = (value: unknown, where: string, depth = 0): string | undefined => {
    if (depth > 40) return `${where}: nested too deeply`;
    if (Array.isArray(value)) {
      for (const v of value) {
        const r = scan(v, where, depth + 1);
        if (r) return r;
      }
      return undefined;
    }
    if (!isPlainObject(value)) return undefined; // scalars, Date, ObjectId, Decimal128, …
    for (const [key, v] of Object.entries(value)) {
      if (key.startsWith("$")) {
        if (BLOCKED_OPERATORS.has(key)) return `${where}: ${key} is not allowed`;
        if (!KNOWN_OPERATORS.has(key)) return `${where}: unknown operator ${key}`;
      }
      const r = scan(v, where, depth + 1);
      if (r) return r;
    }
    return undefined;
  };

  switch (q.op) {
    case "find": {
      if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > MAX_OUTPUT_ROWS) return fail(`find limit must be 1–${MAX_OUTPUT_ROWS}`);
      const r = scan(q.filter, "filter") ?? scan(q.projection, "projection") ?? scan(q.sort, "sort");
      return r ? fail(r) : { ok: true };
    }
    case "count": {
      const r = scan(q.filter, "filter");
      return r ? fail(r) : { ok: true };
    }
    case "distinct": {
      if (typeof q.field !== "string" || q.field.startsWith("$")) return fail("invalid distinct field");
      const r = scan(q.filter, "filter");
      return r ? fail(r) : { ok: true };
    }
    case "aggregate": {
      if (!Array.isArray(q.pipeline) || q.pipeline.length > MAX_COMPILED_STAGES) return fail(`pipeline must have at most ${MAX_COMPILED_STAGES} stages`);
      let lookups = 0;
      for (const [i, stage] of q.pipeline.entries()) {
        if (!isPlainObject(stage) || Object.keys(stage).length !== 1) return fail(`stage ${i + 1} must have exactly one operator`);
        const name = Object.keys(stage)[0]!;
        if (name === "$lookup") {
          if (++lookups > MAX_LOOKUP_STAGES) return fail(`at most ${MAX_LOOKUP_STAGES} $lookup stages`);
          const r = checkLookup(stage.$lookup, `stage ${i + 1} ($lookup)`, scan);
          if (r) return fail(r);
          continue;
        }
        if (!ALLOWED_STAGES.has(name)) return fail(`stage ${name} is not allowed`);
        const r = scan(stage[name], `stage ${i + 1} (${name})`);
        if (r) return fail(r);
      }
      return { ok: true };
    }
  }
}

function validCollectionName(name: unknown): name is string {
  return typeof name === "string" && /^[^$\0]{1,120}$/.test(name) && !name.startsWith("system.");
}

const plainPath = (v: unknown) => typeof v === "string" && /^[^$\0]{1,200}$/.test(v);

/**
 * Accepts only the $lookup shape the server compiler emits: an equality join plus a short
 * sub-pipeline of allowlisted stages (no `let`, no nested joins, bounded output).
 */
function checkLookup(
  spec: unknown,
  where: string,
  scan: (value: unknown, where: string) => string | undefined,
): string | undefined {
  if (!isPlainObject(spec)) return `${where} must be an object`;
  const keys = Object.keys(spec).sort();
  const expected = [...LOOKUP_KEYS].sort();
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) {
    return `${where} must have exactly the keys ${LOOKUP_KEYS.join(", ")}`;
  }
  if (!validCollectionName(spec.from)) return `${where}: invalid collection name`;
  if (!plainPath(spec.localField) || !plainPath(spec.foreignField)) return `${where}: invalid join field`;
  if (typeof spec.as !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.as)) return `${where}: invalid "as" name`;
  const pipeline = spec.pipeline;
  if (!Array.isArray(pipeline) || pipeline.length > MAX_LOOKUP_SUB_STAGES) {
    return `${where}: pipeline must have at most ${MAX_LOOKUP_SUB_STAGES} stages`;
  }
  for (const [j, sub] of pipeline.entries()) {
    if (!isPlainObject(sub) || Object.keys(sub).length !== 1) return `${where} sub-stage ${j + 1} must have exactly one operator`;
    const name = Object.keys(sub)[0]!;
    if (!LOOKUP_SUB_STAGES.has(name)) return `${where}: sub-stage ${name} is not allowed`;
    if (name === "$limit") {
      if (!Number.isInteger(sub.$limit) || (sub.$limit as number) < 1 || (sub.$limit as number) > MAX_LOOKUP_SUB_LIMIT) {
        return `${where}: $limit must be 1–${MAX_LOOKUP_SUB_LIMIT}`;
      }
    }
    const r = scan(sub[name], `${where} sub-stage ${j + 1} (${name})`);
    if (r) return r;
  }
  const last = pipeline[pipeline.length - 1] as Record<string, unknown> | undefined;
  if (!last || !("$limit" in last || "$count" in last)) return `${where}: pipeline must end in a $limit or $count`;
  return undefined;
}
