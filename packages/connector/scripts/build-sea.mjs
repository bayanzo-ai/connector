#!/usr/bin/env node
// Builds a single executable (Node.js single executable application) for the platform this runs on:
// dist-sea/bayanzo-connector-<os>-<arch>. It embeds dist-standalone/bayanzo-connector.cjs (run `pnpm build`
// first) in a copy of the running `node` binary, so the release workflow runs it once per platform with the
// official Node.js build. Then it smoke-tests the result.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(fileURLToPath(import.meta.url), "../..");
const bundle = join(pkgDir, "dist-standalone/bayanzo-connector.cjs");
const outDir = join(pkgDir, "dist-sea");
const os = { darwin: "darwin", linux: "linux", win32: "win" }[process.platform] ?? process.platform;
const name = `bayanzo-connector-${os}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
const exe = join(outDir, name);
const blob = join(outDir, "sea-prep.blob");
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", cwd: pkgDir });

if (!existsSync(bundle)) {
  console.error("dist-standalone/bayanzo-connector.cjs is missing: run `pnpm build` first");
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
rmSync(exe, { force: true });

const config = join(outDir, "sea-config.json");
writeFileSync(config, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: true, useSnapshot: false }, null, 2));
run(process.execPath, ["--experimental-sea-config", config]);

copyFileSync(process.execPath, exe);
chmodSync(exe, 0o755);
if (process.platform === "darwin") run("codesign", ["--remove-signature", exe]);
const postject = join(pkgDir, "node_modules/.bin/postject");
run(postject, [exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", FUSE, ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : [])]);
// macOS refuses to run an unsigned binary on Apple silicon; an ad-hoc signature is enough to run it.
// Releases are signed with build provenance (see the release workflow), not with an Apple certificate.
if (process.platform === "darwin") run("codesign", ["--sign", "-", exe]);
rmSync(blob, { force: true });
rmSync(config, { force: true });

// Smoke test: prints its version, and explains missing settings instead of crashing.
const version = spawnSync(exe, ["--version"], { encoding: "utf8" });
const expected = JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify(require('./package.json').version)"], { cwd: pkgDir, encoding: "utf8" }));
if (version.status !== 0 || version.stdout.trim() !== expected) {
  console.error(`smoke test failed: --version printed "${version.stdout.trim()}" (exit ${version.status}), expected ${expected}\n${version.stderr}`);
  process.exit(1);
}
const bare = spawnSync(exe, [], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
if (bare.status !== 1 || !/Missing environment variables/.test(bare.stderr)) {
  console.error(`smoke test failed: without settings it exited ${bare.status}\n${bare.stdout}${bare.stderr}`);
  process.exit(1);
}

const hash = createHash("sha256");
await new Promise((ok, fail) => createReadStream(exe).on("data", (d) => hash.update(d)).on("end", ok).on("error", fail));
console.log(`built ${name} (${expected}) sha256:${hash.digest("hex")}`);
