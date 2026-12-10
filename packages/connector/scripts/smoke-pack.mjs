#!/usr/bin/env node
// Packs the connector exactly as it would be published, installs the tarball into an empty project with npm,
// and checks that the CLI starts, the library imports, and its types compile. Run after `pnpm build`.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(fileURLToPath(import.meta.url), "../..");
const work = mkdtempSync(join(tmpdir(), "bz-connector-pack-"));
const ok = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => {
  console.error(`  ✗ ${msg}`);
  process.exit(1);
};
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", ...opts });

try {
  console.log("pack");
  run("pnpm", ["pack", "--pack-destination", work], { cwd: pkgDir });
  const tgz = readdirSync(work).find((f) => f.endsWith(".tgz"));
  if (!tgz) fail("pnpm pack produced no tarball");
  const listing = run("tar", ["-tzf", join(work, tgz)]).split("\n").filter(Boolean);
  for (const f of ["package/dist/index.js", "package/dist/index.d.ts", "package/dist/cli.js", "package/LICENSE.md", "package/README.md", "package/package.json"]) {
    if (!listing.includes(f)) fail(`tarball is missing ${f}`);
  }
  if (listing.some((f) => f.startsWith("package/src/") || f.startsWith("package/dist-standalone/"))) fail("tarball contains sources or the standalone bundle");
  ok(`${tgz}: ${listing.length} files`);

  run("tar", ["-xzf", join(work, tgz), "-C", work, "package/package.json"]);
  const manifest = JSON.parse(readFileSync(join(work, "package/package.json"), "utf8"));
  const deps = { ...manifest.dependencies, ...manifest.peerDependencies };
  if (Object.keys(deps).some((d) => d.startsWith("@bayanzo/"))) fail("published manifest depends on internal @bayanzo packages");
  if (Object.values(deps).some((v) => String(v).startsWith("workspace:"))) fail("published manifest has workspace: ranges");
  if (manifest.exports?.["."]?.default !== "./dist/index.js" || manifest.bin?.["bayanzo-connector"] !== "./dist/cli.js") fail("publishConfig exports/bin were not applied");
  if (manifest.license !== "FSL-1.1-ALv2") fail("license field missing");
  ok("manifest: no internal deps, dist exports and bin");

  console.log("install into an empty project");
  const app = join(work, "app");
  run("mkdir", ["-p", app]);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "smoke", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", join(work, tgz), "typescript@^5", "@types/node@^22"], { cwd: app });
  ok("npm install");

  const cli = spawnSync(join(app, "node_modules/.bin/bayanzo-connector"), [], { cwd: app, encoding: "utf8", env: { PATH: process.env.PATH } });
  if (cli.status !== 1 || !/Missing environment variables: BAYANZO_ENDPOINT/.test(cli.stderr)) fail(`CLI without settings: exit ${cli.status}, stderr ${cli.stderr}`);
  ok("CLI starts and explains missing settings");

  writeFileSync(
    join(app, "check.mjs"),
    `import * as m from "@bayanzo/connector";
for (const name of ["createConnector", "runJob", "ReplayCache", "createAuditLog", "loadConfigFromEnv", "CONNECTOR_VERSION"]) {
  if (!(name in m)) throw new Error("missing export " + name);
}
if (m.CONNECTOR_VERSION !== ${JSON.stringify(manifest.version)}) throw new Error("CONNECTOR_VERSION " + m.CONNECTOR_VERSION + " != package version");
try { m.createConnector({ endpoint: "http://x", connectorKey: "", trustedKeys: {}, connections: [] }); throw new Error("accepted a bad endpoint"); }
catch (e) { if (!/wss:\\/\\//.test(e.message)) throw e; }
`,
  );
  run("node", ["check.mjs"], { cwd: app });
  ok("library imports; CONNECTOR_VERSION matches the package version");

  writeFileSync(
    join(app, "check.ts"),
    `import { MongoClient } from "mongodb";
import { createConnector, type ConnectorOptions, type JobSummary } from "@bayanzo/connector";
const opts: ConnectorOptions = { endpoint: "wss://x/connector", connectorKey: "k", trustedKeys: {}, connections: [{ id: "c", client: new MongoClient("mongodb://localhost") }] };
const c = createConnector({ ...opts, onJob: (s: JobSummary) => console.log(s.outcome) });
void c.start;
`,
  );
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ES2023", lib: ["ES2023", "DOM"], strict: true, noEmit: true, types: ["node"] }, files: ["check.ts"] }),
  );
  const tsc = spawnSync(join(app, "node_modules/.bin/tsc"), ["-p", "."], { cwd: app, encoding: "utf8" });
  if (tsc.status !== 0) fail(`types don't compile in a NodeNext project:\n${tsc.stdout}${tsc.stderr}`);
  ok("types compile (NodeNext, skipLibCheck off)");
  console.log("smoke test passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
