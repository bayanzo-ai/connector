import { defineConfig } from "tsdown";

/**
 * Two builds of the connector (docs/connector-architecture.md §4.1):
 *
 * 1. dist/: the npm package. Bayanzo's internal `core` and `shared` packages are bundled in (they are never
 *    published), together with their types. `mongodb` and `zod` stay normal dependencies, so a Node app
 *    embedding the connector shares its own driver.
 * 2. dist-standalone/bayanzo-connector.cjs: the CLI as one CommonJS file with every dependency inside, for the
 *    Docker image and the single executables (Node's single-executable apps need one CommonJS script).
 *    The driver's optional add-ons (Kerberos, AWS IAM, compression, client-side encryption, SOCKS) stay
 *    out: the driver loads them lazily and works without them.
 */
const internal = [/^@bayanzo\//];
const mongoOptional = ["@aws-sdk/credential-providers", "@mongodb-js/zstd", "gcp-metadata", "kerberos", "mongodb-client-encryption", "snappy", "socks", "aws4"];

export default defineConfig([
  {
    entry: { index: "src/index.ts", cli: "src/cli.ts" },
    format: "esm",
    platform: "node",
    target: "node22",
    outDir: "dist",
    fixedExtension: false,
    clean: true,
    // Types for core/shared come from their sources, which only this tsconfig includes.
    dts: { tsconfig: "tsconfig.build.json" },
    deps: {
      alwaysBundle: internal,
      // Nothing from node_modules may be bundled into the npm build: everything else stays a dependency.
      onlyBundle: [],
      dts: { alwaysBundle: internal },
    },
  },
  {
    entry: { "bayanzo-connector": "src/cli.ts" },
    format: "cjs",
    platform: "node",
    target: "node22",
    outDir: "dist-standalone",
    fixedExtension: false,
    outExtensions: () => ({ js: ".cjs" }),
    clean: true,
    dts: false,
    deps: {
      alwaysBundle: (id) => !mongoOptional.some((m) => id === m || id.startsWith(`${m}/`)),
      neverBundle: mongoOptional,
      onlyBundle: false,
    },
  },
]);
