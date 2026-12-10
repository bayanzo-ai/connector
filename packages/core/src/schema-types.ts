import type { FieldAccess, PiiLevel } from "@bayanzo/shared";

/** Metadata about one field path (Mongo dot notation, e.g. "items.sku"). */
export interface FieldInfo {
  path: string;
  /** type name → fraction of sampled docs where the field had that type */
  types: Record<string, number>;
  presence: number;
  inArray: boolean;
  stats?: { min?: unknown; max?: unknown; avg?: number };
  enumValues?: unknown[];
  sampleValues?: unknown[];
  description?: string;
  synonyms: string[];
  pii: PiiLevel;
  access: FieldAccess;
  isIndexed: boolean;
  /** Explicit reference target, e.g. a SQL foreign key. Left unset by sources that only guess references. */
  references?: { collection: string; field: string };
  /** The field is unique (a unique index or primary key covers it alone). */
  isUnique?: boolean;
  /**
   * Set when this object is a map with dynamic keys (e.g. item id → answer). Its values are
   * described by `<path>.*` fields, where `*` stands for any key.
   */
  map?: { keyCount: number; keyExample?: string };
}

export interface IndexInfo {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
}

export interface CollectionInfo {
  name: string;
  enabled: boolean;
  description?: string;
  docCountEstimate: number;
  /** Set by access resolution when rows are filtered per end user: collection-wide counts must not be shown. */
  rowScoped?: boolean;
  indexes: IndexInfo[];
  fields: FieldInfo[];
  /** Small, already masked sample documents for planner context. */
  sampleDocs: Record<string, unknown>[];
}

export interface SchemaContext {
  collections: CollectionInfo[];
}

/** Most common non-null type of a field. */
export function primaryType(field: Pick<FieldInfo, "types">): string {
  let best = "null";
  let bestRatio = -1;
  for (const [type, ratio] of Object.entries(field.types)) {
    if (type === "null") continue;
    if (ratio > bestRatio) {
      best = type;
      bestRatio = ratio;
    }
  }
  return best;
}
