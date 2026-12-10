import type { JobLimits } from "@bayanzo/shared";
import type { AuditOptions } from "./audit";

/** Connector settings read from environment variables (docs/connector-architecture.md §4.2). */
export interface ConnectorEnvConfig {
  endpoint: string;
  connectorKey: string;
  trustedKeys: Record<string, string>;
  connection: { id: string; uri: string; database?: string };
  concurrency?: number;
  limits: Partial<JobLimits>;
  audit: AuditOptions;
}

/** "kid=base64,kid2=base64" → { kid: base64, … } */
export function parseTrustedKeys(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error(`BAYANZO_TRUSTED_KEYS: expected kid=publicKey, got "${part.slice(0, 20)}…"`);
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

const positiveInt = (name: string, v: string | undefined): number | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
};

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ConnectorEnvConfig {
  const missing = ["BAYANZO_ENDPOINT", "BAYANZO_CONNECTOR_KEY", "BAYANZO_TRUSTED_KEYS", "BAYANZO_CONNECTION_ID", "MONGODB_URI"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  return {
    endpoint: env.BAYANZO_ENDPOINT!,
    connectorKey: env.BAYANZO_CONNECTOR_KEY!,
    trustedKeys: parseTrustedKeys(env.BAYANZO_TRUSTED_KEYS!),
    connection: { id: env.BAYANZO_CONNECTION_ID!, uri: env.MONGODB_URI!, database: env.MONGODB_DATABASE || undefined },
    concurrency: positiveInt("BAYANZO_CONCURRENCY", env.BAYANZO_CONCURRENCY),
    limits: {
      maxRows: positiveInt("BAYANZO_MAX_ROWS", env.BAYANZO_MAX_ROWS),
      maxTimeMs: positiveInt("BAYANZO_MAX_TIME_MS", env.BAYANZO_MAX_TIME_MS),
      maxBytes: positiveInt("BAYANZO_MAX_BYTES", env.BAYANZO_MAX_BYTES),
    },
    // BAYANZO_AUDIT: a file path to append JSON lines to, "stdout" (default) or "off".
    audit: { target: env.BAYANZO_AUDIT || "stdout", includeQueries: env.BAYANZO_AUDIT_INCLUDE_QUERIES === "true" },
  };
}
