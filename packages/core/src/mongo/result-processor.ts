import { Binary, Decimal128, Double, Int32, Long, ObjectId } from "mongodb";
import type { CollectionInfo } from "../schema-types";
import { MAP_KEY } from "../paths";
import { isPlainObject } from "../util";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Masks one value: "john@x.com" → "j***@x.com", "John" → "J***", other values → "***". */
export function maskValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (value.length === 0) return value;
    const at = value.indexOf("@");
    return at > 0 ? `${value[0]}***${value.slice(at)}` : `${value[0]}***`;
  }
  if (Array.isArray(value)) return value.map(maskValue);
  return "***";
}

/** Converts BSON values to plain JSON-friendly values. */
export function toPlain(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof ObjectId) return value.toHexString();
  if (value instanceof Decimal128) return Number(value.toString());
  if (value instanceof Long) return value.toNumber();
  if (value instanceof Double || value instanceof Int32) return value.valueOf();
  if (value instanceof Binary) return "[binary]";
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toPlain(v)]));
  }
  return value;
}

function applyAtPath(doc: unknown, segments: string[], action: "drop" | "mask"): void {
  if (Array.isArray(doc)) {
    doc.forEach((d) => applyAtPath(d, segments, action));
    return;
  }
  if (!isPlainObject(doc) || segments.length === 0) return;
  const [head, ...rest] = segments as [string, ...string[]];
  // "*" is any key of a map field: apply to every entry.
  const keys = head === MAP_KEY ? Object.keys(doc) : head in doc ? [head] : [];
  for (const key of keys) {
    if (rest.length === 0) {
      if (action === "drop") delete doc[key];
      else doc[key] = maskValue(doc[key]);
    } else {
      applyAtPath(doc[key], rest, action);
    }
  }
}

/**
 * Masks any string that looks like an email, wherever it ended up (e.g. renamed by $group),
 * including object keys: a map keyed by email would otherwise expose them.
 */
function maskEmailsDeep(value: unknown): unknown {
  if (typeof value === "string") return EMAIL.test(value) ? maskValue(value) : value;
  if (Array.isArray(value)) return value.map(maskEmailsDeep);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [EMAIL.test(k) ? String(maskValue(k)) : k, maskEmailsDeep(v)]));
  }
  return value;
}

/**
 * Second line of defence after the compiler: removes restricted fields and masks
 * PII fields in results before they are sent to the LLM or the user.
 */
export function processRows(
  rows: unknown[],
  coll: CollectionInfo,
  opts: { distinctField?: string } = {},
): unknown[] {
  const plain = rows.map(toPlain);

  if (opts.distinctField) {
    const field = coll.fields.find((f) => f.path === opts.distinctField);
    const masked = field?.access === "mask" ? plain.map(maskValue) : plain;
    return masked.map(maskEmailsDeep);
  }

  for (const f of coll.fields) {
    if (f.access === "allow") continue;
    for (const doc of plain) applyAtPath(doc, f.path.split("."), f.access === "deny" ? "drop" : "mask");
  }
  return plain.map(maskEmailsDeep);
}
