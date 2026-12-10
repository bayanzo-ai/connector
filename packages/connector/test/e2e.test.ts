import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BSON } from "mongodb";
import { WebSocketServer, type WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Job } from "@bayanzo/shared";
import { customerDatabase, TestSigner } from "./helpers";

/**
 * Runs a real connector process against a fake Bayanzo API and a real MongoDB, end to end: hello → welcome →
 * discover → signed jobs → drain on SIGTERM. Which build runs is chosen by CONNECTOR_UNDER_TEST:
 *   (unset)            the TypeScript sources, through tsx
 *   bundle             dist-standalone/bayanzo-connector.cjs (run `pnpm build` first)
 *   <path>             a single executable from scripts/build-sea.mjs
 *   docker:<image>     a Docker image (Linux only: it uses host networking)
 * The release workflow runs it against every artifact before publishing.
 */
const pkgDir = resolve(__dirname, "..");
const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version as string;
const target = process.env.CONNECTOR_UNDER_TEST ?? "";

const connectionId = "64b0000000000000000000aa";
const tenantId = "64b0000000000000000000bb";
const connectorKey = `bz_cn_0123abcd_${randomBytes(32).toString("base64url")}`;
const signer = new TestSigner();

let db: Awaited<ReturnType<typeof customerDatabase>>;
let http: Server;
let wss: WebSocketServer;
let proc: ChildProcess;
let stdout = "";
let stderr = "";
let socket: WebSocket;
const inbox: any[] = [];
let waiters: (() => void)[] = [];

function next<T = any>(pred: (m: any) => boolean, ms = 30_000): Promise<T> {
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`no matching message in ${ms} ms; got ${JSON.stringify(inbox.map((m) => m.t))}\n${stderr}`)), ms);
    const check = () => {
      const i = inbox.findIndex(pred);
      if (i < 0) return false;
      clearTimeout(timer);
      ok(inbox.splice(i, 1)[0]);
      return true;
    };
    if (!check()) waiters.push(() => void check());
  });
}

function command(env: Record<string, string>): [string, string[]] {
  if (!target) return [process.execPath, ["--import", "tsx", join(pkgDir, "src/cli.ts")]];
  if (target === "bundle") return [process.execPath, [join(pkgDir, "dist-standalone/bayanzo-connector.cjs")]];
  if (target.startsWith("docker:")) {
    return ["docker", ["run", "--rm", "--network", "host", ...Object.keys(env).flatMap((k) => ["-e", k]), target.slice("docker:".length)]];
  }
  return [resolve(target), []];
}

function sendJob(query: unknown, over: Partial<Job> = {}) {
  const job: Job = {
    v: 2,
    jobId: randomBytes(8).toString("hex"),
    runId: "run-e2e",
    tenantId,
    connectionId,
    exp: Date.now() + 20_000,
    source: "mongo",
    query: BSON.EJSON.stringify(query as object, { relaxed: false }),
    fieldPolicy: { deny: ["passwordHash"], mask: ["email"] },
    limits: { maxRows: 100, maxBytes: 256 * 1024, maxTimeMs: 5_000 },
    ...over,
  };
  const payload = JSON.stringify(job);
  socket.send(JSON.stringify({ t: "job", jobId: job.jobId, payload, sig: signer.sign(payload), kid: signer.kid }));
  return job.jobId;
}

beforeAll(async () => {
  db = await customerDatabase();
  http = createServer();
  wss = new WebSocketServer({ server: http, path: "/connector" });
  const connected = new Promise<void>((ok) =>
    wss.on("connection", (ws) => {
      socket = ws;
      ws.on("message", (d) => {
        inbox.push(JSON.parse(String(d)));
        const w = waiters;
        waiters = [];
        for (const f of w) f();
      });
      ok();
    }),
  );
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const port = (http.address() as { port: number }).port;

  const env = {
    BAYANZO_ENDPOINT: `ws://localhost:${port}/connector`,
    BAYANZO_CONNECTOR_KEY: connectorKey,
    BAYANZO_CONNECTION_ID: connectionId,
    BAYANZO_TRUSTED_KEYS: `${signer.kid}=${signer.publicKey}`,
    MONGODB_URI: db.readerUri,
    MONGODB_DATABASE: "shop",
  };
  const [cmd, args] = command(env);
  proc = spawn(cmd, args, { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout!.on("data", (d) => (stdout += d));
  proc.stderr!.on("data", (d) => (stderr += d));
  await connected;
}, 180_000);

afterAll(async () => {
  if (proc && proc.exitCode === null) proc.kill("SIGKILL");
  wss?.close();
  http?.close();
  await db?.stop();
});

describe(`connector process (${target || "sources"})`, () => {
  it("says hello with its key, version and a ready, read-only connection", async () => {
    const hello = await next((m) => m.t === "hello");
    expect(hello).toMatchObject({
      key: connectorKey,
      protocol: 2,
      version,
      policyMode: "standard",
      connections: [{ id: connectionId, type: "mongo", status: "ready" }],
    });
    socket.send(JSON.stringify({ t: "welcome", tenantId, connections: [connectionId], minVersion: version, serverTime: Date.now() }));
  });

  it("scans the schema when asked, uploading metadata only", async () => {
    socket.send(JSON.stringify({ t: "discover", requestId: "r1", connectionId }));
    const schema = await next((m) => m.t === "schema" || m.t === "discovery-failed");
    expect(schema).toMatchObject({ t: "schema", requestId: "r1", connectionId });
    const customers = schema.collections.find((c: any) => c.name === "customers");
    expect(customers.fields.find((f: any) => f.path === "passwordHash").access).toBe("deny");
    expect(JSON.stringify(schema)).not.toContain("asha@example.com");
    expect(JSON.stringify(schema)).not.toContain("$argon2id$secret");
  });

  it("runs signed jobs and masks rows before they leave", async () => {
    const countId = sendJob({ op: "count", collection: "orders", filter: { status: "completed" } });
    const count = await next((m) => m.t === "result" && m.jobId === countId);
    expect(BSON.EJSON.parse(count.rows)).toEqual([{ count: 3 }]);

    const findId = sendJob({ op: "find", collection: "customers", filter: {}, projection: { name: 1, email: 1, passwordHash: 1 }, limit: 5 });
    const found = await next((m) => m.t === "result" && m.jobId === findId);
    expect(found.ok).toBe(true);
    expect(found.rows).not.toContain("asha@example.com");
    expect(found.rows).not.toContain("argon2");
    expect(found.rows).toContain("a***@example.com");
  });

  it("refuses forged and unsafe jobs", async () => {
    const forger = new TestSigner();
    const job = { v: 2, jobId: "forged1", runId: "r", tenantId, connectionId, exp: Date.now() + 20_000, source: "mongo", query: "{}", fieldPolicy: { deny: [], mask: [] }, limits: { maxRows: 1, maxBytes: 1, maxTimeMs: 1 } };
    const payload = JSON.stringify(job);
    socket.send(JSON.stringify({ t: "job", jobId: "forged1", payload, sig: forger.sign(payload), kid: signer.kid }));
    expect(await next((m) => m.t === "result" && m.jobId === "forged1")).toMatchObject({ ok: false, error: { kind: "rejected", reason: "invalid signature" } });

    const writeId = sendJob({ op: "aggregate", collection: "orders", pipeline: [{ $out: "stolen" }] });
    expect(await next((m) => m.t === "result" && m.jobId === writeId)).toMatchObject({ ok: false, error: { kind: "rejected" } });
  });

  it("writes an audit line per job on stdout, without rows", async () => {
    const lines = () => stdout.split("\n").filter((l) => l.startsWith('{"audit"'));
    // stdout and the socket are separate pipes: give the last line a moment to arrive.
    for (let i = 0; i < 40 && lines().length < 4; i++) await new Promise((r) => setTimeout(r, 50));
    const audit = lines().map((l) => JSON.parse(l).audit);
    expect(audit.length).toBeGreaterThanOrEqual(4);
    expect(audit).toContainEqual(expect.objectContaining({ op: "count", collection: "orders", outcome: "ok", rows: 1 }));
    expect(stdout).not.toContain("asha@example.com");
  });

  it("stops cleanly on SIGTERM", async () => {
    const exited = new Promise<number | null>((ok) => proc.once("exit", (code) => ok(code)));
    proc.kill("SIGTERM");
    expect(await exited).toBe(0);
  });
});
