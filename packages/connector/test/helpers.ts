import { randomBytes } from "node:crypto";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { ed25519PrivateKey, ed25519PublicKeyBase64, signingKeyId, signJobPayload } from "@bayanzo/core";

/** Plays Bayanzo's side of job signing (the API's JobSigner does the same with CONNECTOR_SIGNING_KEY). */
export class TestSigner {
  readonly kid: string;
  readonly publicKey: string;
  private readonly key = ed25519PrivateKey(randomBytes(32).toString("base64"));
  constructor() {
    this.publicKey = ed25519PublicKeyBase64(this.key);
    this.kid = signingKeyId(this.publicKey);
  }
  sign(payload: string): string {
    return signJobPayload(this.key, payload);
  }
}

/** A customer MongoDB with sample data, a root user (can write) and a read-only user. */
export async function customerDatabase() {
  const server = await MongoMemoryServer.create({
    auth: {
      enable: true,
      customRootName: "root",
      customRootPwd: "rootpw",
      extraUsers: [{ createUser: "reader", pwd: "readerpw", roles: [{ role: "read", db: "shop" }], database: "admin" }],
    },
  });
  const host = `127.0.0.1:${server.instanceInfo!.port}`;
  const readerUri = `mongodb://reader:readerpw@${host}/?authSource=admin`;
  const root = await MongoClient.connect(`mongodb://root:rootpw@${host}/?authSource=admin`);
  await root.db("shop").collection("orders").insertMany([
    { storeId: "s1", status: "completed", amount: 10 },
    { storeId: "s1", status: "completed", amount: 20 },
    { storeId: "s2", status: "completed", amount: 30 },
  ]);
  await root.db("shop").collection("customers").insertMany([
    { storeId: "s1", name: "Asha Rao", email: "asha@example.com", passwordHash: "$argon2id$secret" },
    { storeId: "s2", name: "Ben Ode", email: "ben@example.com", passwordHash: "$argon2id$other" },
  ]);
  const reader = await MongoClient.connect(readerUri);
  return {
    root,
    reader,
    readerUri,
    async stop() {
      await reader.close();
      await root.close();
      await server.stop();
    },
  };
}
