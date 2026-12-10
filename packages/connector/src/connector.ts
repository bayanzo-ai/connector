import { randomBytes, type KeyObject } from "node:crypto";
import type { Db, MongoClient } from "mongodb";
import { checkReadOnly, discoverDatabase, ed25519PublicKey } from "@bayanzo/core";
import {
  CONNECTOR_HEARTBEAT_MS,
  CONNECTOR_IDLE_TIMEOUT_MS,
  CONNECTOR_PROTOCOL_VERSION,
  type ConnectorConnectionStatus,
  type ConnectorMessage,
  type JobLimits,
  type DiscoverMessage,
  type JobMessage,
  type ServerMessage,
} from "@bayanzo/shared";
import { createAuditLog, type AuditOptions } from "./audit";
import { ReplayCache, runJob, type JobConnection, type JobSummary } from "./job";
import { CONNECTOR_VERSION } from "./version";

export interface ConnectorConnectionOptions {
  /** The connection id shown in the Bayanzo dashboard. */
  id: string;
  /** A client logged in as a read-only user. The connector checks this and refuses to use a user that can write. */
  client: MongoClient;
  /** Database name; defaults to the client's default database. */
  database?: string;
}

export interface ConnectorLogger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface ConnectorOptions {
  /** wss://…/connector. Plain ws:// is accepted for localhost only. */
  endpoint: string;
  /** bz_cn_… from the Bayanzo dashboard. Keep it secret. */
  connectorKey: string;
  /** Bayanzo job-signing public keys to trust: kid → raw Ed25519 public key (base64). */
  trustedKeys: Record<string, string>;
  connections: ConnectorConnectionOptions[];
  /** Jobs run at once on this replica (default 8). */
  concurrency?: number;
  /** Local caps; they can only make the API's limits stricter. */
  limits?: Partial<JobLimits>;
  /** How often to re-check that each database user is still read-only (default 6 h). */
  readOnlyRecheckMs?: number;
  /** Local audit log, one JSON line per job (default: stdout). */
  audit?: AuditOptions;
  /** On stop, how long to wait for jobs in flight to finish before disconnecting (default 30 s). */
  drainTimeoutMs?: number;
  logger?: ConnectorLogger;
  /** Called for every job, after it ran or was refused. No rows, ever. */
  onJob?: (summary: JobSummary) => void;
  /** For tests. */
  WebSocket?: typeof WebSocket;
  now?: () => number;
}

export interface Connector {
  /**
   * Checks every connection, then connects and keeps reconnecting until `stop()`.
   * Resolves on the first `welcome`; rejects if the API refuses this connector for good (bad key, outdated version…).
   */
  start(): Promise<void>;
  /** Tells Bayanzo to send no new jobs, waits for the ones in flight (up to drainTimeoutMs), then disconnects. */
  stop(): Promise<void>;
  /** Current state of each connection, as reported to Bayanzo. */
  status(): ConnectorConnectionStatus[];
}

export class ConnectorFatalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConnectorFatalError";
  }
}

const READ_ONLY_RECHECK_MS = 6 * 60 * 60 * 1000;
/** An unreachable database (down at startup, network blip) is re-checked this often until it is ready. */
const UNREACHABLE_RECHECK_MS = 30_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const DRAIN_TIMEOUT_MS = 30_000;

const consoleLogger: ConnectorLogger = {
  info: (m, d) => console.log(`[bayanzo-connector] ${m}`, d ?? ""),
  warn: (m, d) => console.warn(`[bayanzo-connector] ${m}`, d ?? ""),
  error: (m, d) => console.error(`[bayanzo-connector] ${m}`, d ?? ""),
};

function checkEndpoint(endpoint: string): void {
  const url = new URL(endpoint);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) {
    throw new Error("The Bayanzo endpoint must use wss:// (plain ws:// is allowed for localhost only)");
  }
}

export function createConnector(options: ConnectorOptions): Connector {
  checkEndpoint(options.endpoint);
  if (!/^bz_cn_[a-f0-9]{8}_[A-Za-z0-9_-]{43}$/.test(options.connectorKey)) throw new Error("Invalid Bayanzo connector key (expected bz_cn_…)");
  if (options.connections.length === 0) throw new Error("Configure at least one connection");
  const trustedKeys = new Map<string, KeyObject>(Object.entries(options.trustedKeys).map(([kid, pk]) => [kid, ed25519PublicKey(pk)]));
  if (trustedKeys.size === 0) throw new Error("Configure at least one trusted Bayanzo signing key");

  const log = options.logger ?? consoleLogger;
  const WS = options.WebSocket ?? globalThis.WebSocket;
  if (!WS) throw new Error("This Node.js has no WebSocket client; use Node 22 or newer");
  const now = options.now ?? Date.now;
  const concurrency = options.concurrency ?? 8;
  const replicaId = randomBytes(8).toString("hex");
  const replay = new ReplayCache();
  const audit = createAuditLog(options.audit ?? { target: "stdout" });

  const conns = new Map<string, JobConnection & { opts: ConnectorConnectionOptions; reason?: string }>();
  for (const c of options.connections) {
    const db: Db = c.database ? c.client.db(c.database) : c.client.db();
    conns.set(c.id, { db, opts: c, status: "unreachable", reason: "not checked yet" });
  }

  let ws: WebSocket | undefined;
  let stopped = false;
  let tenantId: string | undefined;
  let inFlight = 0;
  let draining = false;
  /** Jobs running now, so a `cancel` can abort the query. */
  const running = new Map<string, AbortController>();
  /** Connections with a discovery running, so overlapping `discover` requests don't scan twice. */
  const discovering = new Set<string>();
  let backoff = BACKOFF_MIN_MS;
  let lastServerMessageAt = 0;
  let lastCheckAt = 0;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let recheckTimer: NodeJS.Timeout | undefined;
  let firstWelcome: { resolve: () => void; reject: (e: Error) => void } | undefined;

  const status = (): ConnectorConnectionStatus[] =>
    [...conns].map(([id, c]) => ({ id, type: "mongo" as const, status: c.status, ...(c.reason ? { reason: c.reason } : {}) }));

  const send = (msg: ConnectorMessage) => {
    if (ws?.readyState === WS.OPEN) ws.send(JSON.stringify(msg));
  };

  async function checkConnections(): Promise<void> {
    lastCheckAt = now();
    await Promise.all(
      [...conns].map(async ([id, c]) => {
        try {
          const check = await checkReadOnly(c.opts.client, c.db.databaseName);
          if (check.ok) {
            if (c.status !== "ready") log.info("connection is read-only and ready", { connection: id });
            c.status = "ready";
            c.reason = undefined;
          } else {
            c.status = "unsafe";
            c.reason = check.reason;
            log.error("refusing to use connection: the database user is not read-only", { connection: id, reason: check.reason });
          }
        } catch (err) {
          c.status = "unreachable";
          c.reason = "Could not reach the database";
          log.warn("connection check failed", { connection: id, error: (err as Error).message });
        }
      }),
    );
  }

  /**
   * Bayanzo decides when to scan (first connect, daily, the dashboard's Re-scan) and asks with `discover`;
   * the connector uploads metadata only. One replica answers each request.
   */
  async function handleDiscover(msg: DiscoverMessage): Promise<void> {
    const c = conns.get(msg.connectionId);
    const failed = (reason: string) => send({ t: "discovery-failed", connectionId: msg.connectionId, requestId: msg.requestId, reason });
    if (!c) return failed("This connector doesn't serve that connection.");
    if (c.status !== "ready") return failed(c.reason ?? `The connection is ${c.status}.`);
    if (discovering.has(msg.connectionId)) return failed("A schema scan is already running on this connector.");
    discovering.add(msg.connectionId);
    try {
      const collections = await discoverDatabase(c.db);
      send({ t: "schema", connectionId: msg.connectionId, requestId: msg.requestId, collections });
      log.info("schema uploaded (metadata only)", { connection: msg.connectionId, collections: collections.length });
    } catch (err) {
      const e = err as { name?: string; codeName?: string };
      // The driver's message can quote data; Bayanzo gets the error's name only.
      failed(`Schema scan failed (${e.codeName ?? e.name ?? "error"}). See the connector's log for details.`);
      log.warn("schema discovery failed", { connection: msg.connectionId, error: (err as Error).message });
    } finally {
      discovering.delete(msg.connectionId);
    }
  }

  /** Re-checks every connection and tells Bayanzo the new statuses right away (it then asks for a scan if one is due). */
  async function recheck(): Promise<void> {
    await checkConnections();
    send({ t: "heartbeat", inFlight, connections: status() });
  }

  async function handleJob(msg: JobMessage): Promise<void> {
    if (!tenantId) return;
    if (draining || inFlight >= concurrency) {
      send({ t: "result", jobId: msg.jobId, ok: false, error: { kind: "busy", reason: draining ? "connector is shutting down" : "connector at its concurrency limit" } });
      return;
    }
    inFlight++;
    const abort = new AbortController();
    const jobId = typeof msg.jobId === "string" ? msg.jobId : "";
    running.set(jobId, abort);
    try {
      const { result, summary } = await runJob({ tenantId, trustedKeys, connections: conns, localLimits: options.limits, replay, now }, msg, abort.signal);
      // Audit first: no result leaves without its line in the log.
      audit?.write(summary, new Date(now()));
      send(result);
      const { query: _query, ...logged } = summary;
      options.onJob?.(logged);
      if (summary.outcome !== "ok" && summary.outcome !== "cancelled") log.warn("job not run", { ...logged });
    } finally {
      running.delete(jobId);
      inFlight--;
    }
  }

  function onMessage(raw: unknown): void {
    lastServerMessageAt = now();
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(raw)) as ServerMessage;
    } catch {
      return;
    }
    switch (msg.t) {
      case "welcome":
        tenantId = msg.tenantId;
        backoff = BACKOFF_MIN_MS;
        log.info("connected to Bayanzo", { connections: msg.connections });
        if (versionBelow(CONNECTOR_VERSION, msg.minVersion)) log.warn("this connector is older than Bayanzo recommends; please update", { minVersion: msg.minVersion });
        firstWelcome?.resolve();
        firstWelcome = undefined;
        return;
      case "job":
        void handleJob(msg);
        return;
      case "cancel":
        running.get(msg.jobId)?.abort();
        return;
      case "discover":
        void handleDiscover(msg);
        return;
      case "schema-ack":
        if (!msg.ok) log.warn("Bayanzo rejected the schema upload", { connection: msg.connectionId, error: msg.error });
        return;
      case "error":
        log.error(`Bayanzo closed the connection: ${msg.message}`, { code: msg.code });
        if (msg.fatal) {
          stopped = true;
          firstWelcome?.reject(new ConnectorFatalError(msg.code, msg.message));
          firstWelcome = undefined;
        }
        return;
      case "ping":
        return;
    }
  }

  function connect(): void {
    if (stopped) return;
    const socket = new WS(options.endpoint);
    ws = socket;
    socket.onopen = () => {
      lastServerMessageAt = now();
      socket.send(
        JSON.stringify({
          t: "hello",
          key: options.connectorKey,
          protocol: CONNECTOR_PROTOCOL_VERSION,
          version: CONNECTOR_VERSION,
          replicaId,
          capabilities: ["mongo", "lookup"],
          policyMode: "standard",
          connections: status(),
          concurrency,
        } satisfies ConnectorMessage),
      );
    };
    socket.onmessage = (e) => onMessage(e.data);
    socket.onerror = () => {
      // onclose follows and schedules the reconnect.
    };
    socket.onclose = () => {
      if (ws === socket) ws = undefined;
      tenantId = undefined;
      if (stopped) return;
      const delay = Math.round(backoff * (0.5 + Math.random()));
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      log.warn("disconnected from Bayanzo; reconnecting", { inMs: delay });
      reconnectTimer = setTimeout(connect, delay);
    };
  }

  return {
    status,

    async start() {
      stopped = false;
      draining = false;
      await checkConnections();
      const welcome = new Promise<void>((resolve, reject) => (firstWelcome = { resolve, reject }));
      connect();
      heartbeatTimer = setInterval(() => {
        if (!ws || ws.readyState !== WS.OPEN) return;
        if (now() - lastServerMessageAt > CONNECTOR_IDLE_TIMEOUT_MS) {
          log.warn("no message from Bayanzo for too long; reconnecting");
          ws.close();
          return;
        }
        send({ t: "heartbeat", inFlight, connections: status() });
        if ([...conns.values()].some((c) => c.status === "unreachable") && now() - lastCheckAt >= UNREACHABLE_RECHECK_MS) {
          void recheck();
        }
      }, CONNECTOR_HEARTBEAT_MS);
      heartbeatTimer.unref();
      recheckTimer = setInterval(() => void recheck(), options.readOnlyRecheckMs ?? READ_ONLY_RECHECK_MS);
      recheckTimer.unref();
      await welcome;
    },

    async stop() {
      if (ws?.readyState === WS.OPEN && tenantId && inFlight > 0) {
        draining = true;
        send({ t: "drain" });
        log.info("draining: finishing jobs in flight", { inFlight });
        const until = now() + (options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
        while (inFlight > 0 && now() < until && ws?.readyState === WS.OPEN) await new Promise((r) => setTimeout(r, 50));
      }
      stopped = true;
      for (const a of running.values()) a.abort();
      clearInterval(heartbeatTimer);
      clearInterval(recheckTimer);
      clearTimeout(reconnectTimer);
      const socket = ws;
      ws = undefined;
      if (socket && socket.readyState !== WS.CLOSED) {
        await new Promise<void>((resolve) => {
          socket.addEventListener("close", () => resolve(), { once: true });
          socket.close(1000);
          setTimeout(resolve, 2_000).unref();
        });
      }
      await audit?.close();
    },
  };
}

/** True if semver-like `a` is below `b` (numeric major.minor.patch, anything else ignored). */
export function versionBelow(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  }
  return false;
}
