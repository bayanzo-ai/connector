# Bayanzo Connector

Runs Bayanzo's database queries **inside your own network**, on your own read-only database connection. It dials out to Bayanzo over a WebSocket (TLS on port 443), so it needs **no inbound access**, and your database credentials never leave your network.

For each question an end user asks, Bayanzo sends the connector a query signed with Bayanzo's Ed25519 key. The connector:

1. checks the signature, a 30-second expiry, the tenant and connection, and that the job was never used before;
2. re-checks the query with the same guard Bayanzo uses: read-only operations, allowlisted stages and operators, row and stage caps;
3. runs it with time, row and size limits (your own limits can only make Bayanzo's stricter);
4. removes denied fields and masks personal data before any row leaves your network;
5. writes a line to its local audit log and sends the rows back.

It refuses to use a database user that can write, checks that again every 6 hours, and uploads schema **metadata** only (statistics and a couple of masked samples per collection), when Bayanzo asks.

Supported database: MongoDB (Atlas or self-hosted).

## Install

Create a connector-mode database in the Bayanzo dashboard. It shows a **connector key** once, with all the settings below filled in. Then pick one of:

### Docker (recommended)

```bash
docker run -d --name bayanzo-connector --restart unless-stopped \
  --env-file bayanzo-connector.env \
  ghcr.io/bayanzo-ai/connector:latest
```

Images are built for `linux/amd64` and `linux/arm64`, run as a non-root user, and contain only Node.js and the connector.

### Single executable (no Node.js needed)

Download the binary for your platform from the [releases page](https://github.com/bayanzo-ai/connector/releases) (`linux-x64`, `linux-arm64`, `darwin-arm64`), then:

```bash
chmod +x bayanzo-connector-linux-x64
set -a; . ./bayanzo-connector.env; set +a
./bayanzo-connector-linux-x64
```

### npm (Node.js 22 or newer)

```bash
npx @bayanzo/connector
```

## Settings

| Variable | Required | |
|---|---|---|
| `BAYANZO_ENDPOINT` | yes | `wss://…/connector`, from the dashboard |
| `BAYANZO_CONNECTOR_KEY` | yes | `bz_cn_…`, shown once in the dashboard. Keep it secret. |
| `BAYANZO_CONNECTION_ID` | yes | The database's id in the dashboard |
| `BAYANZO_TRUSTED_KEYS` | yes | Bayanzo's job-signing public key(s), `kid=publicKey[,kid=publicKey]` |
| `MONGODB_URI` | yes | A user with the `read` role only |
| `MONGODB_DATABASE` | no | Defaults to the database in the URI |
| `BAYANZO_CONCURRENCY` | no | Queries at once (default 8) |
| `BAYANZO_MAX_ROWS`, `BAYANZO_MAX_TIME_MS`, `BAYANZO_MAX_BYTES` | no | Stricter limits than Bayanzo's |
| `BAYANZO_AUDIT` | no | `stdout` (default), a file path to append to, or `off` |
| `BAYANZO_AUDIT_INCLUDE_QUERIES` | no | `true` to also record each query's text |

Run two or more copies with the same settings for availability: Bayanzo spreads queries across them. On `SIGTERM` (or Ctrl+C) a copy stops taking new queries, finishes the ones it is running (up to 30 s), then exits, so restarting copies one at a time doesn't fail a question.

The Docker image and the executables support username/password and X.509 authentication. For AWS IAM, Kerberos or client-side field-level encryption, use the npm package and install the matching optional MongoDB driver add-on next to it.

## Audit log

One JSON line per query: time, job and run ids, connection, collection, operation, a SHA-256 of the query, rows returned, duration, and the outcome (`ok`, `cancelled`, or `<kind>:<reason>` when it was refused or failed). It never contains rows. On stdout each line is wrapped as `{"audit": …}` so it is easy to filter from the other logs.

## Verify a release

Every release is built by GitHub Actions in this repository, with signed build provenance ([Sigstore](https://www.sigstore.dev/)). With the GitHub CLI:

```bash
gh attestation verify bayanzo-connector-linux-x64 --repo bayanzo-ai/connector
gh attestation verify oci://ghcr.io/bayanzo-ai/connector:latest --repo bayanzo-ai/connector
npm audit signatures    # in a project that installed @bayanzo/connector
```

`SHA256SUMS` on each release lists the checksums of the executables.

## Use it as a library

```ts
import { MongoClient } from "mongodb";
import { createConnector } from "@bayanzo/connector";

const client = new MongoClient(process.env.MONGODB_URI!);
const connector = createConnector({
  endpoint: process.env.BAYANZO_ENDPOINT!,
  connectorKey: process.env.BAYANZO_CONNECTOR_KEY!,
  trustedKeys: { [kid]: publicKey },
  connections: [{ id: process.env.BAYANZO_CONNECTION_ID!, client, database: "shop" }],
});
await connector.start();
// …on shutdown:
await connector.stop();
```

## License

[Functional Source License 1.1, ALv2 Future License](LICENSE.md). You may use, read, modify and redistribute the connector for any purpose except offering a competing product. Each release becomes available under the Apache License 2.0 two years after it is published.
