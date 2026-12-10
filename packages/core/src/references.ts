import { primaryType, type CollectionInfo, type FieldInfo, type SchemaContext } from "./schema-types";

const squash = (s: string) => s.toLowerCase().replace(/[_\-\s]/g, "");

function candidates(base: string): string[] {
  const b = squash(base);
  const out = [b, `${b}s`, `${b}es`];
  if (b.endsWith("y")) out.push(`${b.slice(0, -1)}ies`);
  return out;
}

/** True when the field holds ObjectIds (directly or as an array of them). */
export function isObjectIdField(field: Pick<FieldInfo, "types">): boolean {
  const t = primaryType(field);
  return t === "objectId" || t === "array<objectId>";
}

/**
 * Guesses which `_id` an ObjectId field points at from its name: `workOrderId` → `workorders`,
 * `customer_id` → `customers`, `items.productId` → `products`. Only a hint for the prompt; joins
 * are still validated (and scoped) on their own. Returns field path → target collection name.
 */
export function inferReferences(coll: CollectionInfo, schema: SchemaContext): Map<string, string> {
  const byName = new Map(schema.collections.filter((c) => c.enabled).map((c) => [squash(c.name), c.name]));
  const refs = new Map<string, string>();
  for (const f of coll.fields) {
    if (f.path === "_id" || f.access === "deny" || !isObjectIdField(f)) continue;
    const last = f.path.split(".").pop()!;
    const base = last.replace(/(_id|Id|ID|_ids|Ids|IDs)$/, "");
    if (!base || base === last) continue;
    const target = candidates(base).map((c) => byName.get(c)).find((n) => n !== undefined);
    if (target) refs.set(f.path, target);
  }
  return refs;
}
