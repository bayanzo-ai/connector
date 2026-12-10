import { createWriteStream, type WriteStream } from "node:fs";
import type { JobSummary } from "./job";

/**
 * The connector's local audit log (docs/connector-architecture.md §4.4): one JSON line per job,
 * written in the customer's network. It is their record of every query Bayanzo asked for and what
 * happened to it. It never contains rows, and the query text only with `includeQueries`.
 */
export interface AuditOptions {
  /** A file path (appended to), "stdout", or "off". */
  target: string;
  /** Also record each query's text (canonical Extended JSON). Off by default: the hash identifies it. */
  includeQueries?: boolean;
}

export interface AuditLine {
  time: string;
  jobId: string;
  runId?: string;
  connectionId?: string;
  collection?: string;
  op?: string;
  queryHash?: string;
  query?: string;
  outcome: string;
  reason?: string;
  rows?: number;
  durationMs?: number;
}

export interface AuditLog {
  write(summary: JobSummary, at: Date): void;
  close(): Promise<void>;
}

export function auditLine(summary: JobSummary, at: Date, includeQueries = false): AuditLine {
  const line: AuditLine = {
    time: at.toISOString(),
    jobId: summary.jobId,
    runId: summary.runId,
    connectionId: summary.connectionId,
    collection: summary.collection,
    op: summary.op,
    queryHash: summary.queryHash,
    query: includeQueries ? summary.query : undefined,
    outcome: summary.outcome === "ok" || summary.outcome === "cancelled" ? summary.outcome : `${summary.outcome}:${summary.reason ?? ""}`,
    rows: summary.rows,
    durationMs: summary.executionMs,
  };
  // Drop unset keys so every line stays short and greppable.
  return Object.fromEntries(Object.entries(line).filter(([, v]) => v !== undefined)) as unknown as AuditLine;
}

export function createAuditLog(options: AuditOptions): AuditLog | undefined {
  if (options.target === "off") return undefined;
  const out: NodeJS.WritableStream | WriteStream =
    options.target === "stdout" ? process.stdout : createWriteStream(options.target, { flags: "a", mode: 0o600 });
  if (out !== process.stdout) (out as WriteStream).on("error", (err) => console.error(`[bayanzo-connector] audit log: ${err.message}`));
  return {
    write(summary, at) {
      out.write(`${JSON.stringify(options.target === "stdout" ? { audit: auditLine(summary, at, options.includeQueries) } : auditLine(summary, at, options.includeQueries))}\n`);
    },
    close() {
      if (out === process.stdout) return Promise.resolve();
      return new Promise((resolve) => (out as WriteStream).end(() => resolve()));
    },
  };
}
