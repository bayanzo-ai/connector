import { mkdtemp, readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BSON } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ed25519PublicKey } from "@bayanzo/core";
import type { Job, JobMessage } from "@bayanzo/shared";
import { createAuditLog, ReplayCache, runJob, type JobContext } from "../src";
import { customerDatabase, TestSigner } from "./helpers";

// The job pipeline (docs/connector-architecture.md §6.3) against a real MongoDB: signature, expiry, replay,
// tenant and connection checks, the guard, tighten-only limits, masking, cancel and the audit log.

let db: Awaited<ReturnType<typeof customerDatabase>>;
let reader: Awaited<ReturnType<typeof customerDatabase>>["reader"];
let root: Awaited<ReturnType<typeof customerDatabase>>["root"];
const connectionId = "64b0000000000000000000aa";

beforeAll(async () => {
  db = await customerDatabase();
  reader = db.reader;
  root = db.root;
});
afterAll(async () => {
  await db?.stop();
});

describe("connector job pipeline", () => {
  const signer = new TestSigner();
  const tenantId = "64b0000000000000000000bb";
  let ctx: JobContext;

  beforeAll(() => {
    ctx = {
      tenantId,
      trustedKeys: new Map([[signer.kid, ed25519PublicKey(signer.publicKey)]]),
      connections: new Map([[connectionId, { db: reader.db("shop"), status: "ready" as const }]]),
      replay: new ReplayCache(),
    };
  });

  const job = (query: unknown, over: Partial<Job> = {}): Job => ({
    v: 2,
    jobId: randomBytes(8).toString("hex"),
    runId: "run1",
    tenantId,
    connectionId,
    exp: Date.now() + 10_000,
    source: "mongo",
    query: BSON.EJSON.stringify(query as object, { relaxed: false }),
    fieldPolicy: { deny: ["passwordHash"], mask: ["email"] },
    limits: { maxRows: 100, maxBytes: 256 * 1024, maxTimeMs: 5_000 },
    ...over,
  });
  const msg = (j: unknown, s: TestSigner = signer): JobMessage => {
    const payload = JSON.stringify(j);
    return { t: "job", jobId: (j as Job).jobId, payload, sig: s.sign(payload), kid: s.kid };
  };
  const run = async (m: JobMessage, c: JobContext = ctx) => (await runJob(c, m)).result;
  const rowsOf = (r: Awaited<ReturnType<typeof run>>) => BSON.EJSON.parse((r as { rows: string }).rows) as Record<string, any>[];
  const count = { op: "count", collection: "orders", filter: {} };

  it("runs a correctly signed job", async () => {
    expect(rowsOf(await run(msg(job(count))))).toEqual([{ count: 3 }]);
  });

  it("rejects unknown keys, bad signatures and tampered payloads", async () => {
    const other = new TestSigner();
    expect(await run(msg(job(count), other))).toMatchObject({ ok: false, error: { kind: "rejected", reason: expect.stringMatching(/unknown signing key/) } });
    const good = msg(job(count));
    expect(await run({ ...good, sig: Buffer.alloc(64).toString("base64") })).toMatchObject({ error: { reason: "invalid signature" } });
    expect(await run({ ...good, kid: signer.kid, sig: other.sign(good.payload) })).toMatchObject({ error: { reason: "invalid signature" } });
    const tampered = good.payload.replace("orders", "customers");
    expect(tampered).not.toBe(good.payload);
    expect(await run({ ...good, payload: tampered })).toMatchObject({ error: { reason: "invalid signature" } });
  });

  it("rejects expired, future, replayed, mismatched and foreign jobs", async () => {
    expect(await run(msg(job(count, { exp: Date.now() - 60_000 })))).toMatchObject({ error: { reason: "job expired" } });
    expect(await run(msg(job(count, { exp: Date.now() + 3_600_000 })))).toMatchObject({ error: { reason: "job expired" } });
    expect(await run(msg(job(count, { tenantId: "64b000000000000000000000" })))).toMatchObject({ error: { reason: "job is for another tenant" } });
    expect(await run(msg(job(count, { connectionId: "64b000000000000000000001" })))).toMatchObject({ error: { reason: "unknown connection" } });
    expect(await run(msg({ ...job(count), v: 1 }))).toMatchObject({ error: { reason: "unsupported protocol version 1" } });
    expect(await run({ ...msg(job(count)), jobId: "other" })).toMatchObject({ error: { reason: "job does not match the message" } });

    const once = msg(job(count));
    expect(await run(once)).toMatchObject({ ok: true });
    expect(await run(once)).toMatchObject({ ok: false, error: { reason: "job already used" } });
  });

  it("never runs jobs on an unsafe connection", async () => {
    const unsafe: JobContext = { ...ctx, connections: new Map([[connectionId, { db: root.db("shop"), status: "unsafe" as const }]]) };
    expect(await run(msg(job(count)), unsafe)).toMatchObject({ ok: false, error: { kind: "db_unreachable" } });
  });

  it("guards even correctly signed jobs: no writes, no banned operators", async () => {
    const bad = [
      { op: "deleteMany", collection: "orders", filter: {} },
      { op: "aggregate", collection: "orders", pipeline: [{ $out: "stolen" }] },
      { op: "count", collection: "orders", filter: { $where: "true" } },
      { op: "aggregate", collection: "orders", pipeline: [{ $lookup: { from: "customers", localField: "x", foreignField: "y", as: "c" } }] },
    ];
    for (const q of bad) expect(await run(msg(job(q)))).toMatchObject({ ok: false, error: { kind: "rejected", reason: expect.stringMatching(/^rejected by guard/) } });
    expect(await root.db("shop").listCollections({ name: "stolen" }).toArray()).toHaveLength(0);
  });

  it("runs a compiled join and applies the field policy to joined fields", async () => {
    const q = {
      op: "aggregate",
      collection: "orders",
      pipeline: [
        { $lookup: { from: "customers", localField: "storeId", foreignField: "storeId", as: "customer", pipeline: [{ $limit: 1 }] } },
        { $unwind: { path: "$customer", preserveNullAndEmptyArrays: true } },
        { $limit: 5 },
      ],
    };
    const rows = rowsOf(await run(msg(job(q, { fieldPolicy: { deny: ["customer.passwordHash"], mask: ["customer.email"] } }))));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.customer).not.toHaveProperty("passwordHash");
      expect(String(row.customer.email)).toMatch(/^.\*\*\*@example\.com$/);
    }
  });

  it("applies the job's field policy and lets local limits only tighten the job's", async () => {
    const find = { op: "find", collection: "customers", filter: {}, limit: 5 };
    const rows = rowsOf(await run(msg(job(find))));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).not.toHaveProperty("passwordHash");
      expect(String(row.email)).toMatch(/^.\*\*\*@example\.com$/);
    }
    const capped = await run(msg(job(find)), { ...ctx, localLimits: { maxRows: 1 } });
    expect(rowsOf(capped)).toHaveLength(1);
    expect(capped).toMatchObject({ truncated: true });
    const loose = await run(msg(job(find, { limits: { maxRows: 1, maxBytes: 1024, maxTimeMs: 1000 } })), { ...ctx, localLimits: { maxRows: 50 } });
    expect(rowsOf(loose)).toHaveLength(1);
  });

  it("stops a cancelled job's query", async () => {
    const aborted = AbortSignal.abort();
    const { result, summary } = await runJob(ctx, msg(job(count)), aborted);
    expect(result).toMatchObject({ ok: false, error: { reason: "cancelled" } });
    expect(summary.outcome).toBe("cancelled");
  });

  it("writes one audit line per job: hashes, counts and outcomes, never rows or (by default) queries", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "bz-audit-")), "audit.jsonl");
    const audit = createAuditLog({ target: file })!;
    const find = { op: "find", collection: "customers", filter: {}, limit: 5 };
    audit.write((await runJob(ctx, msg(job(find)))).summary, new Date("2026-12-10T10:00:00Z"));
    audit.write((await runJob(ctx, msg(job({ op: "deleteMany", collection: "orders", filter: {} })))).summary, new Date("2026-12-10T10:00:01Z"));
    await audit.close();
    const text = await readFile(file, "utf8");
    const lines = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ time: "2026-12-10T10:00:00.000Z", runId: "run1", connectionId, collection: "customers", op: "find", outcome: "ok", rows: 2, queryHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) });
    expect(lines[1]).toMatchObject({ outcome: expect.stringMatching(/^rejected:rejected by guard/) });
    expect(text).not.toContain("example.com");
    expect(lines[0]).not.toHaveProperty("query");

    const withQueries = join(await mkdtemp(join(tmpdir(), "bz-audit-")), "audit.jsonl");
    const verbose = createAuditLog({ target: withQueries, includeQueries: true })!;
    verbose.write((await runJob(ctx, msg(job(find)))).summary, new Date());
    await verbose.close();
    expect(JSON.parse(await readFile(withQueries, "utf8")).query).toContain("customers");
  });
});
