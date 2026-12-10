import { Binary, Decimal128, Double, Int32, Long, ObjectId, type Db, type Document } from "mongodb";
import type { CollectionInfo, FieldInfo, IndexInfo } from "../schema-types";
import { processRows } from "./result-processor";
import { classifyField } from "../pii";
import { MAP_KEY, matchesPath } from "../paths";

export const DISCOVERY_LIMITS = {
  maxCollections: 50,
  sampleSize: 1000,
  maxDepth: 5,
  maxFieldsPerCollection: 300,
  maxEnumValues: 25,
  sampleDocsPerCollection: 2,
  sampleTimeMs: 20_000,
};

interface FieldAccumulator {
  path: string;
  inArray: boolean;
  docCount: number;
  typeCounts: Map<string, number>;
  num: { min: number; max: number; sum: number; n: number } | null;
  date: { min: Date; max: Date } | null;
  distinct: Set<string>;
  distinctOverflow: boolean;
  stringSamples: string[];
  scalarCount: number;
}

export function bsonTypeName(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "number" || v instanceof Int32 || v instanceof Double || v instanceof Long || v instanceof Decimal128) return "number";
  if (typeof v === "boolean") return "bool";
  if (v instanceof Date) return "date";
  if (v instanceof ObjectId) return "objectId";
  if (v instanceof Binary) return "binary";
  if (Array.isArray(v)) return "array";
  if (typeof v === "object") return "object";
  return "other";
}

function toNumber(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (v instanceof Int32 || v instanceof Double) return v.valueOf();
  if (v instanceof Long) return v.toNumber();
  if (v instanceof Decimal128) return Number(v.toString());
  return null;
}

// ---------- dynamic-key maps ----------

/** Thresholds for treating an object as a map with dynamic keys (see detectMaps). */
export const MAP_LIMITS = {
  /** Rule A: at least this many distinct generated-looking keys… */
  minIdKeys: 2,
  /** …making up at least this share of all its distinct keys. */
  minIdKeyShare: 0.8,
  /** Rule B: at least this many distinct keys… */
  minSparseKeys: 30,
  /** …of which this share appear in at most `maxKeyPresence` of the object's occurrences. */
  minSparseKeyShare: 0.9,
  maxKeyPresence: 0.1,
  /** Both rules: this share of values must have the same kind (object, array or scalar type). */
  minSameKind: 0.9,
  /** Distinct keys tracked per object path. */
  maxTrackedKeys: 2_000,
};

const GENERATED_KEY = [
  /^\d+$/, // numeric ids / ordinals
  /^\d{10,}[_-][A-Za-z0-9]+$/, // epoch-ms + suffix, e.g. 1797910827953_9353
  /^[a-f0-9]{24}$/i, // ObjectId hex
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
];

/** True if an object key looks machine-generated (an id), not like a field name. */
export function looksGenerated(key: string): boolean {
  if (GENERATED_KEY.some((re) => re.test(key))) return true;
  // nanoid-style: long, url-safe, with several digits (field names rarely have 4+ digits)
  return /^[A-Za-z0-9_-]{16,}$/.test(key) && (key.match(/\d/g)?.length ?? 0) >= 4;
}

export interface DetectedMap {
  rule: "id" | "sparse";
  keyCount: number;
  /** Only for id-like keys: a sample key is an id, never personal data. */
  keyExample?: string;
}

/** Path with generated-looking segments as "*": how detectMaps names object paths. */
function canonicalPath(path: string): string {
  return path
    .split(".")
    .map((s) => (s === MAP_KEY || looksGenerated(s) ? MAP_KEY : s))
    .join(".");
}

/**
 * Finds objects whose keys are data rather than field names (e.g. formData: {"<item id>":
 * {outcome, …}}), keyed by canonical path. Rule A: mostly id-like keys. Rule B: many keys that
 * each appear in few documents. Both need values of one kind. The document root never counts.
 */
export function detectMaps(docs: Document[]): Map<string, DetectedMap> {
  const stats = new Map<string, { occurrences: number; keys: Map<string, number>; kinds: Map<string, number>; values: number }>();

  const visit = (obj: Document, path: string, depth: number) => {
    if (path) {
      let s = stats.get(path);
      if (!s) stats.set(path, (s = { occurrences: 0, keys: new Map(), kinds: new Map(), values: 0 }));
      s.occurrences++;
      for (const [k, v] of Object.entries(obj)) {
        if (s.keys.has(k) || s.keys.size < MAP_LIMITS.maxTrackedKeys) s.keys.set(k, (s.keys.get(k) ?? 0) + 1);
        const kind = bsonTypeName(v);
        if (kind !== "null") {
          s.kinds.set(kind, (s.kinds.get(kind) ?? 0) + 1);
          s.values++;
        }
      }
    }
    if (depth >= DISCOVERY_LIMITS.maxDepth) return;
    for (const [k, v] of Object.entries(obj)) {
      if (!path && k === "_id") continue;
      const child = path ? `${path}.${looksGenerated(k) ? MAP_KEY : k}` : k;
      const type = bsonTypeName(v);
      if (type === "object") visit(v as Document, child, depth + 1);
      else if (type === "array") for (const el of v as unknown[]) if (bsonTypeName(el) === "object") visit(el as Document, child, depth + 1);
    }
  };
  for (const doc of docs) visit(doc, "", 0);

  const maps = new Map<string, DetectedMap>();
  for (const [path, s] of stats) {
    const sameKind = s.values > 0 && Math.max(...s.kinds.values()) / s.values >= MAP_LIMITS.minSameKind;
    if (!sameKind) continue;
    const keys = [...s.keys.keys()];
    const idKeys = keys.filter(looksGenerated);
    if (idKeys.length >= MAP_LIMITS.minIdKeys && idKeys.length / keys.length >= MAP_LIMITS.minIdKeyShare) {
      maps.set(path, { rule: "id", keyCount: s.keys.size, keyExample: idKeys[0] });
      continue;
    }
    const rare = [...s.keys.values()].filter((n) => n / s.occurrences <= MAP_LIMITS.maxKeyPresence).length;
    if (keys.length >= MAP_LIMITS.minSparseKeys && rare / keys.length >= MAP_LIMITS.minSparseKeyShare) {
      maps.set(path, { rule: "sparse", keyCount: s.keys.size });
    }
  }
  return maps;
}

/** Infers field metadata from a set of sampled documents. Pure function (easy to test). */
export function inferFields(collection: string, docs: Document[], indexes: IndexInfo[]): FieldInfo[] {
  const acc = new Map<string, FieldAccumulator>();
  const maps = detectMaps(docs);
  /** The path segment for `key` inside the object at `prefix`: "*" when that object is a map. */
  const segment = (prefix: string, key: string): string => {
    const m = prefix ? maps.get(canonicalPath(prefix)) : undefined;
    return m && (m.rule === "sparse" || looksGenerated(key)) ? MAP_KEY : key;
  };

  const get = (path: string, inArray: boolean): FieldAccumulator | undefined => {
    let a = acc.get(path);
    if (!a) {
      if (acc.size >= DISCOVERY_LIMITS.maxFieldsPerCollection) return undefined;
      a = {
        path, inArray, docCount: 0, typeCounts: new Map(), num: null, date: null,
        distinct: new Set(), distinctOverflow: false, stringSamples: [], scalarCount: 0,
      };
      acc.set(path, a);
    }
    return a;
  };

  const recordScalar = (a: FieldAccumulator, v: unknown, type: string) => {
    a.scalarCount++;
    const n = toNumber(v);
    if (n !== null && Number.isFinite(n)) {
      a.num = a.num
        ? { min: Math.min(a.num.min, n), max: Math.max(a.num.max, n), sum: a.num.sum + n, n: a.num.n + 1 }
        : { min: n, max: n, sum: n, n: 1 };
    }
    if (v instanceof Date && !Number.isNaN(v.getTime())) {
      a.date = a.date
        ? { min: v < a.date.min ? v : a.date.min, max: v > a.date.max ? v : a.date.max }
        : { min: v, max: v };
    }
    if (type === "string" || type === "bool") {
      const key = String(v);
      if (type === "string" && a.stringSamples.length < 200) a.stringSamples.push(key);
      if (!a.distinctOverflow) {
        a.distinct.add(key);
        if (a.distinct.size > DISCOVERY_LIMITS.maxEnumValues) a.distinctOverflow = true;
      }
    }
  };

  for (const doc of docs) {
    // type observed per path for this document
    const seen = new Map<string, string>();

    const walk = (value: Document, prefix: string, inArray: boolean, depth: number) => {
      for (const [key, v] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${segment(prefix, key)}` : key;
        const a = get(path, inArray);
        if (!a) continue;
        const type = bsonTypeName(v);
        if (type === "array") {
          const arr = v as unknown[];
          const elemTypes = new Set(arr.map(bsonTypeName).filter((t) => t !== "null"));
          const elemType = elemTypes.size === 1 ? [...elemTypes][0] : elemTypes.size === 0 ? "unknown" : "mixed";
          if (!seen.has(path)) seen.set(path, `array<${elemType}>`);
          for (const el of arr) {
            const t = bsonTypeName(el);
            if (t === "object" && depth < DISCOVERY_LIMITS.maxDepth) walk(el as Document, path, true, depth + 1);
            else if (t !== "object" && t !== "array" && t !== "null") recordScalar(a, el, t);
          }
        } else if (type === "object") {
          if (!seen.has(path)) seen.set(path, "object");
          if (depth < DISCOVERY_LIMITS.maxDepth) walk(v as Document, path, inArray, depth + 1);
        } else {
          if (!seen.has(path) || seen.get(path) === "null") seen.set(path, type);
          if (type !== "null") recordScalar(a, v, type);
        }
      }
    };
    walk(doc, "", false, 0);

    for (const [path, type] of seen) {
      const a = acc.get(path)!;
      a.docCount++;
      a.typeCounts.set(type, (a.typeCounts.get(type) ?? 0) + 1);
    }
  }

  const indexedPaths = new Set(indexes.flatMap((i) => Object.keys(i.key)));
  const total = Math.max(docs.length, 1);
  const round = (x: number) => Math.round(x * 1000) / 1000;

  return [...acc.values()]
    .filter((a) => a.docCount > 0)
    .map((a): FieldInfo => {
      const types = Object.fromEntries([...a.typeCounts].map(([t, c]) => [t, round(c / a.docCount)]));
      // Only leaf values are classified: masking a container ("shippingAddress") would hide
      // harmless children like "shippingAddress.city". Its PII children are classified individually.
      const isContainer = Object.keys(types).every((t) => t === "object" || t === "array<object>" || t === "null");
      const { pii, access } = isContainer ? { pii: "none" as const, access: "allow" as const } : classifyField(collection, a.path, a.stringSamples);
      const isEnum =
        !a.distinctOverflow &&
        a.distinct.size > 0 &&
        (a.scalarCount < 20 || a.distinct.size <= a.scalarCount / 2);
      const stats: FieldInfo["stats"] = a.num
        ? { min: a.num.min, max: a.num.max, avg: round(a.num.sum / a.num.n) }
        : a.date
          ? { min: a.date.min.toISOString(), max: a.date.max.toISOString() }
          : undefined;
      const field: FieldInfo = {
        path: a.path,
        types,
        presence: round(a.docCount / total),
        inArray: a.inArray,
        stats,
        synonyms: [],
        pii,
        access,
        isIndexed: indexedPaths.has(a.path),
      };
      const m = maps.get(canonicalPath(a.path));
      if (m && types.object) field.map = m.keyExample ? { keyCount: m.keyCount, keyExample: m.keyExample } : { keyCount: m.keyCount };
      // Never keep raw values of PII/sensitive fields.
      if (pii === "none") {
        if (isEnum) field.enumValues = [...a.distinct].sort().slice(0, DISCOVERY_LIMITS.maxEnumValues);
        else if (a.stringSamples.length > 0) field.sampleValues = [...new Set(a.stringSamples)].slice(0, 5).map((s) => truncate(s, 60));
      }
      return field;
    })
    .sort((x, y) => (x.path === "_id" ? -1 : y.path === "_id" ? 1 : x.path.localeCompare(y.path)));
}

function truncate(s: string, max: number) {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Shrinks a (already masked) document so it is cheap to put into a prompt. Objects at a
 * `mapPaths` path (map fields, e.g. "formData") keep their first 2 entries, like arrays.
 */
export function compactDoc(value: unknown, depth = 0, mapPaths: string[] = [], path = ""): unknown {
  if (typeof value === "string") return truncate(value, 80);
  if (Array.isArray(value)) {
    const head = value.slice(0, 2).map((v) => compactDoc(v, depth + 1, mapPaths, path));
    return value.length > 2 ? [...head, `…${value.length - 2} more`] : head;
  }
  if (value && typeof value === "object") {
    if (depth >= 4) return "{…}";
    const isMap = path !== "" && mapPaths.some((p) => matchesPath(p, path));
    const entries = Object.entries(value);
    const kept = isMap ? entries.slice(0, 2) : entries;
    const out = Object.fromEntries(
      kept.map(([k, v]) => [k, compactDoc(v, depth + 1, mapPaths, path ? `${path}.${isMap ? MAP_KEY : k}` : k)]),
    );
    if (isMap && entries.length > 2) out["…"] = `${entries.length - 2} more`;
    return out;
  }
  return value;
}

export interface DiscoveryProgress {
  (done: number, total: number, collection: string): void | Promise<void>;
}

/** Discovers schema for every (non-system) collection in a customer database. Read-only. */
export async function discoverDatabase(db: Db, onProgress?: DiscoveryProgress): Promise<CollectionInfo[]> {
  const listed = await db.listCollections({ type: "collection" }, { nameOnly: true }).toArray();
  const names = listed
    .map((c) => c.name)
    .filter((n) => !n.startsWith("system."))
    .sort()
    .slice(0, DISCOVERY_LIMITS.maxCollections);

  const result: CollectionInfo[] = [];
  for (const [i, name] of names.entries()) {
    const coll = db.collection(name);
    const docCountEstimate = await coll.estimatedDocumentCount();
    const indexes: IndexInfo[] = (await coll.listIndexes().toArray()).map((ix) => ({ name: ix.name as string, key: ix.key as Record<string, unknown> }));

    const docs =
      docCountEstimate <= DISCOVERY_LIMITS.sampleSize
        ? await coll.find({}, { limit: DISCOVERY_LIMITS.sampleSize, maxTimeMS: DISCOVERY_LIMITS.sampleTimeMs }).toArray()
        : await coll
            .aggregate([{ $sample: { size: DISCOVERY_LIMITS.sampleSize } }], { maxTimeMS: DISCOVERY_LIMITS.sampleTimeMs })
            .toArray();

    const fields = inferFields(name, docs, indexes);
    const info: CollectionInfo = { name, enabled: true, docCountEstimate, indexes, fields, sampleDocs: [] };
    info.sampleDocs = buildSampleDocs(info, docs);
    result.push(info);
    await onProgress?.(i + 1, names.length, name);
  }
  return result;
}

/** Picks a few documents, removes restricted fields, masks PII, and compacts them. */
export function buildSampleDocs(info: CollectionInfo, docs: Document[]): Record<string, unknown>[] {
  // processRows converts to plain copies, so the input docs are not mutated.
  const picked = docs.slice(0, DISCOVERY_LIMITS.sampleDocsPerCollection);
  const mapPaths = info.fields.filter((f) => f.map).map((f) => f.path);
  return processRows(picked, info).map((d) => compactDoc(d, 0, mapPaths) as Record<string, unknown>);
}
