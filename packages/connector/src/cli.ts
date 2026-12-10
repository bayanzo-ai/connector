#!/usr/bin/env node
import { MongoClient } from "mongodb";
import { createConnector, ConnectorFatalError } from "./connector";
import { loadConfigFromEnv } from "./config";
import { CONNECTOR_VERSION } from "./version";

/**
 * Standalone connector: `npx @bayanzo/connector` (or the Docker image / single binary, later).
 * Configured by environment variables only; see loadConfigFromEnv.
 */
const HELP = `Bayanzo Connector ${CONNECTOR_VERSION}

Runs Bayanzo queries inside your network on a read-only database connection.
Configured with environment variables (the Bayanzo dashboard shows them filled in):

  BAYANZO_ENDPOINT        wss://…/connector
  BAYANZO_CONNECTOR_KEY   bz_cn_… (secret)
  BAYANZO_CONNECTION_ID   the database's id in the dashboard
  BAYANZO_TRUSTED_KEYS    kid=publicKey[,kid=publicKey]
  MONGODB_URI             a user with the "read" role only
  MONGODB_DATABASE        optional; defaults to the database in the URI

Optional: BAYANZO_CONCURRENCY, BAYANZO_MAX_ROWS, BAYANZO_MAX_TIME_MS, BAYANZO_MAX_BYTES,
BAYANZO_AUDIT (stdout | file path | off), BAYANZO_AUDIT_INCLUDE_QUERIES=true.

Options: --version, --help`;

async function main() {
  const arg = process.argv[2];
  if (arg === "--version" || arg === "-v") {
    console.log(CONNECTOR_VERSION);
    return;
  }
  if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    return;
  }
  const config = loadConfigFromEnv();
  console.log(`[bayanzo-connector] v${CONNECTOR_VERSION} starting`);
  // Not connected yet: createConnector validates the settings first, and the driver connects on first use.
  const client = new MongoClient(config.connection.uri, { appName: `bayanzo-connector/${CONNECTOR_VERSION}` });
  const connector = createConnector({
    endpoint: config.endpoint,
    connectorKey: config.connectorKey,
    trustedKeys: config.trustedKeys,
    connections: [{ id: config.connection.id, client, database: config.connection.database }],
    concurrency: config.concurrency,
    limits: config.limits,
    audit: config.audit,
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("[bayanzo-connector] stopping (finishing jobs in flight; press Ctrl+C again to quit now)");
    await connector.stop();
    await client.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await connector.start();
  } catch (err) {
    console.error(`[bayanzo-connector] ${err instanceof ConnectorFatalError ? "refused by Bayanzo" : "failed to start"}: ${(err as Error).message}`);
    await client.close();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[bayanzo-connector] ${(err as Error).message}`);
  process.exit(1);
});
