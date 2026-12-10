import type { CollectionInfo, FieldInfo } from "./schema-types";

/** The path segment that stands for any key of a map field (see FieldInfo.map). */
export const MAP_KEY = "*";

/** True if `path` matches `pattern` segment by segment, where "*" matches exactly one segment. */
export function matchesPath(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  if (!pattern.includes(MAP_KEY)) return false;
  const p = pattern.split(".");
  const s = path.split(".");
  return p.length === s.length && p.every((seg, i) => seg === MAP_KEY || seg === s[i]);
}

/** True if `path` is `pattern` or lies under it (e.g. "a.x.b" under "a.*"). */
export function isUnderPath(pattern: string, path: string): boolean {
  const depth = pattern.split(".").length;
  return matchesPath(pattern, path.split(".").slice(0, depth).join("."));
}

/**
 * The schema field describing `path`: the exact field, or else the map-value field whose
 * pattern matches (so "formData.1797910827953_9353.outcome" resolves to "formData.*.outcome").
 * `path` must already be normalized (no array indexes).
 */
export function findSchemaField(coll: Pick<CollectionInfo, "fields">, path: string): FieldInfo | undefined {
  return coll.fields.find((f) => f.path === path) ?? coll.fields.find((f) => f.path.includes(MAP_KEY) && matchesPath(f.path, path));
}
