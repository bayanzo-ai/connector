/**
 * The single source of truth for which MongoDB operators and stages may run. Used by the
 * server's IR validator (with field-level checks) and by the connector guard (structural
 * re-check of compiled queries inside the customer's backend).
 */

/** Never allowed, anywhere. */
export const BLOCKED_OPERATORS = new Set([
  "$where", "$function", "$accumulator", "$out", "$merge", "$unionWith", "$graphLookup",
  "$lookup", "$facet", "$currentOp", "$listSessions", "$listLocalSessions", "$planCacheStats",
  "$collStats", "$indexStats", "$documents", "$changeStream", "$changeStreamSplitLargeEvent",
  "$search", "$searchMeta", "$vectorSearch", "$sample", "$setWindowFields", "$densify", "$fill",
  "$redact", "$replaceRoot", "$replaceWith", "$geoNear", "$text", "$jsonSchema",
]);

export const LOGICAL_QUERY_OPS = new Set(["$and", "$or", "$nor"]);

export const FIELD_QUERY_OPS = new Set([
  "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists", "$type",
  "$regex", "$options", "$not", "$elemMatch", "$size", "$all",
]);

export const EXPR_OPS = new Set([
  // comparison / logic
  "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$cmp", "$and", "$or", "$not",
  // arithmetic
  "$add", "$subtract", "$multiply", "$divide", "$mod", "$abs", "$round", "$ceil", "$floor", "$trunc", "$pow", "$sqrt",
  // accumulators (also valid in $group)
  "$sum", "$avg", "$min", "$max", "$first", "$last", "$push", "$addToSet", "$count", "$stdDevPop",
  // dates
  "$year", "$month", "$dayOfMonth", "$dayOfWeek", "$dayOfYear", "$week", "$isoWeek", "$hour", "$minute",
  "$dateTrunc", "$dateToString", "$dateFromString", "$dateDiff", "$dateAdd", "$dateSubtract", "$dateToParts",
  // strings
  "$concat", "$toLower", "$toUpper", "$substrCP", "$strLenCP", "$split", "$trim", "$regexMatch", "$indexOfCP",
  // conditionals
  "$cond", "$ifNull", "$switch",
  // arrays
  "$size", "$arrayElemAt", "$filter", "$map", "$in", "$slice", "$isArray", "$concatArrays", "$reduce",
  // types
  "$toString", "$toInt", "$toLong", "$toDouble", "$toDecimal", "$toDate", "$toBool", "$type", "$convert", "$toObjectId",
  // misc
  "$literal", "$let", "$mergeObjects", "$objectToArray",
  // maps (the compiler uses these to strip denied fields from every value of a map)
  "$arrayToObject", "$unsetField",
]);

export const ACCUMULATORS = new Set([
  "$sum", "$avg", "$min", "$max", "$first", "$last", "$push", "$addToSet", "$count", "$stdDevPop",
]);

export const ALLOWED_SYSTEM_VARS = new Set(["NOW", "ROOT", "CURRENT", "REMOVE"]);

/**
 * Joins. $lookup stays in BLOCKED_OPERATORS, so the model can never write one: only the
 * server's compiler emits it, in one exact shape, with the joined collection's RLS scope,
 * denials and masking first in its sub-pipeline. The guard accepts only that shape.
 */
export const MAX_LOOKUP_STAGES = 3;
export const MAX_LOOKUP_SUB_STAGES = 8;
export const MAX_LOOKUP_SUB_LIMIT = 20;
export const LOOKUP_KEYS = ["from", "localField", "foreignField", "as", "pipeline"] as const;
export const LOOKUP_SUB_STAGES = new Set(["$match", "$unset", "$set", "$project", "$limit", "$count"]);

/** Aggregation stages the model may write; the compiler also adds $match/$unset/$set/$limit. */
export const ALLOWED_STAGES = new Set([
  "$match", "$group", "$project", "$addFields", "$set", "$unset", "$unwind", "$sort", "$limit", "$skip", "$count", "$sortByCount",
]);
