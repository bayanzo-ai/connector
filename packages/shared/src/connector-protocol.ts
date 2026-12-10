import { z } from "zod";

/**
 * Wire protocol between the Bayanzo API and the Bayanzo Connector, version 2.
 * Design: docs/connector-architecture.md §6.
 *
 * The connector runs in the customer's network and dials OUT to `wss://<api>/connector`.
 * Its first message is `hello`, which carries the connector key: the standard WebSocket API
 * can't set request headers, and a key in the URL would end up in proxy logs.
 * The API answers `welcome` (or `error` and closes), then sends Ed25519-signed `job`s; the
 * connector verifies, guards, runs and masks each one and answers with a `result`.
 */
export const CONNECTOR_PROTOCOL_VERSION = 2;
export const CONNECTOR_PATH = "/connector";
/** A job is valid for this long after it is signed. */
export const CONNECTOR_JOB_TTL_MS = 30_000;
/** Allowed clock difference between the API and the connector. */
export const CONNECTOR_CLOCK_SKEW_MS = 30_000;
/** Both sides send something at least this often… */
export const CONNECTOR_HEARTBEAT_MS = 20_000;
/** …and drop the connection after this long without hearing from the other side. */
export const CONNECTOR_IDLE_TIMEOUT_MS = 60_000;
/** Largest WebSocket message either side accepts. */
export const CONNECTOR_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Time the connector has to send `hello` after the socket opens. */
export const CONNECTOR_HELLO_TIMEOUT_MS = 5_000;

const id = z.string().min(1).max(100);

export const ConnectorCapabilitySchema = z.enum(["mongo", "lookup"]);
export type ConnectorCapability = z.infer<typeof ConnectorCapabilitySchema>;

/**
 * A connection as the connector sees it. Only "ready" connections get jobs.
 * unsafe: the database user can write (or lacks read access), so the connector refuses to use it.
 */
export const ConnectorConnectionStatusSchema = z.object({
  id,
  type: z.literal("mongo"),
  status: z.enum(["ready", "unsafe", "unreachable"]),
  /** Why it isn't ready, safe to show in the dashboard (no credentials). */
  reason: z.string().max(300).optional(),
});
export type ConnectorConnectionStatus = z.infer<typeof ConnectorConnectionStatusSchema>;

/** Upper bounds for one job. The connector applies min(job, its own config, built-in caps). */
export const JobLimitsSchema = z.object({
  maxRows: z.number().int().positive(),
  maxBytes: z.number().int().positive(),
  maxTimeMs: z.number().int().positive(),
});
export type JobLimits = z.infer<typeof JobLimitsSchema>;

/** The signed part of a job. The signature covers the exact JSON string the API sends as `payload`. */
export const JobSchema = z.object({
  v: z.literal(CONNECTOR_PROTOCOL_VERSION),
  jobId: id,
  runId: id,
  tenantId: id,
  connectionId: id,
  /** Expiry, epoch milliseconds. */
  exp: z.number().int(),
  source: z.literal("mongo"),
  /** The compiled query as canonical (relaxed: false) Extended JSON, so ObjectIds and Dates survive. */
  query: z.string().max(256 * 1024),
  /** Second safety net, applied before rows leave the customer's network. */
  fieldPolicy: z.object({ deny: z.array(z.string().max(300)).max(500), mask: z.array(z.string().max(300)).max(500) }),
  limits: JobLimitsSchema,
  /** End user's ES256 token; used by strict mode (phase 5). */
  endUserToken: z.string().max(8192).optional(),
});
export type Job = z.infer<typeof JobSchema>;

export const ConnectorErrorKindSchema = z.enum(["rejected", "timeout", "db_unreachable", "busy", "failed"]);
export type ConnectorErrorKind = z.infer<typeof ConnectorErrorKindSchema>;

// ---------- Connector → API ----------

export const HelloMessageSchema = z.object({
  t: z.literal("hello"),
  /** bz_cn_… connector key. */
  key: z.string().max(200),
  protocol: z.number().int(),
  /** Connector release, e.g. "0.1.0". */
  version: z.string().max(40),
  /** Random per process: tells replicas sharing one key apart. */
  replicaId: z.string().min(1).max(64),
  capabilities: z.array(ConnectorCapabilitySchema).max(20),
  policyMode: z.literal("standard"),
  connections: z.array(ConnectorConnectionStatusSchema).min(1).max(20),
  /** Jobs this replica runs at once. */
  concurrency: z.number().int().min(1).max(64),
});
export type HelloMessage = z.infer<typeof HelloMessageSchema>;

export const HeartbeatMessageSchema = z.object({
  t: z.literal("heartbeat"),
  inFlight: z.number().int().nonnegative(),
  connections: z.array(ConnectorConnectionStatusSchema).max(20),
});

export const ResultMessageSchema = z.union([
  z.object({
    t: z.literal("result"),
    jobId: id,
    ok: z.literal(true),
    /** Result rows as canonical Extended JSON (an array). */
    rows: z.string().max(3 * 1024 * 1024),
    truncated: z.boolean(),
    executionMs: z.number().int().nonnegative(),
  }),
  z.object({
    t: z.literal("result"),
    jobId: id,
    ok: z.literal(false),
    /**
     * `reason` is for logs and the dashboard; it never reaches end users. `code`/`codeName` are the
     * database's error code (never its message, which can quote data) so the API classifies it like a hosted error.
     */
    error: z.object({
      kind: ConnectorErrorKindSchema,
      reason: z.string().max(500),
      code: z.number().int().optional(),
      codeName: z.string().max(100).optional(),
    }),
  }),
]);
export type ResultMessage = z.infer<typeof ResultMessageSchema>;

/** Discovered metadata only (no raw documents); the API validates it field by field. Answers a `discover`. */
export const SchemaMessageSchema = z.object({
  t: z.literal("schema"),
  connectionId: id,
  /** The `discover` request this answers. */
  requestId: id.optional(),
  collections: z.array(z.unknown()).max(50),
});

/** Discovery for a `discover` request failed. `reason` is safe to show in the dashboard (no data, no credentials). */
export const DiscoveryFailedMessageSchema = z.object({
  t: z.literal("discovery-failed"),
  connectionId: id,
  requestId: id.optional(),
  reason: z.string().max(300),
});

/** The replica is shutting down: send it no new jobs. It finishes the ones in flight, then disconnects. */
export const DrainMessageSchema = z.object({ t: z.literal("drain") });

// A plain union: the two `result` shapes share t = "result", which a discriminated union doesn't allow.
export const ConnectorMessageSchema = z.union([
  HelloMessageSchema,
  HeartbeatMessageSchema,
  ResultMessageSchema,
  SchemaMessageSchema,
  DiscoveryFailedMessageSchema,
  DrainMessageSchema,
]);
export type ConnectorMessage = z.infer<typeof ConnectorMessageSchema>;

// ---------- API → connector ----------

export interface WelcomeMessage {
  t: "welcome";
  tenantId: string;
  /** The connections this key may serve; jobs only ever name one of these. */
  connections: string[];
  /** Oldest connector release the API still accepts. */
  minVersion: string;
  serverTime: number;
}

export interface JobMessage {
  t: "job";
  jobId: string;
  /** JSON string of a Job; verify `sig` over these exact bytes before parsing. */
  payload: string;
  /** Base64 Ed25519 signature of `payload`. */
  sig: string;
  /** Which Bayanzo signing key made `sig`. */
  kid: string;
}

export interface SchemaAckMessage {
  t: "schema-ack";
  connectionId: string;
  ok: boolean;
  collections?: number;
  error?: string;
}

/** Run discovery on a connection and answer with `schema` (or `discovery-failed`) carrying this requestId. */
export interface DiscoverMessage {
  t: "discover";
  requestId: string;
  connectionId: string;
}

/** The run that sent this job was aborted (e.g. the end user left): stop the query if it is still running. */
export interface CancelMessage {
  t: "cancel";
  jobId: string;
}

export interface PingMessage {
  t: "ping";
}

/** Sent just before the API closes the socket. `fatal`: retrying with the same config won't help. */
export interface ErrorMessage {
  t: "error";
  code: "unauthorized" | "unsupported_protocol" | "version_too_old" | "bad_hello" | "connection_not_allowed" | "rate_limited" | "replaced";
  message: string;
  fatal: boolean;
}

export type ServerMessage = WelcomeMessage | JobMessage | SchemaAckMessage | DiscoverMessage | CancelMessage | PingMessage | ErrorMessage;

/** Public job-signing keys, served at /.well-known/bayanzo-connector-keys.json. */
export interface ConnectorSigningKeys {
  keys: { kid: string; alg: "EdDSA"; crv: "Ed25519"; publicKey: string }[];
}
