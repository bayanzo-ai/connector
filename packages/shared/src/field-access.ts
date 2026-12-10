/** How a field reaches the AI model and end users: as is, masked, or not at all. */
export type FieldAccess = "allow" | "mask" | "deny";
/** Personal-data level detected for a field during discovery. */
export type PiiLevel = "none" | "pii" | "sensitive";
