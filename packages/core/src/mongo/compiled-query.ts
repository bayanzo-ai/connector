import type { Document } from "mongodb";

/** A validated, compiled query ready to run with read-only driver methods. */
export type CompiledQuery =
  | { op: "find"; collection: string; filter: Document; projection?: Document; sort?: Document; limit: number }
  | { op: "count"; collection: string; filter: Document }
  | { op: "distinct"; collection: string; field: string; filter: Document }
  | { op: "aggregate"; collection: string; pipeline: Document[] };
