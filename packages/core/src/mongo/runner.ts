import type { Db } from "mongodb";
import type { CollectionInfo } from "../schema-types";
import type { QueryRunner } from "../runner";
import type { CompiledQuery } from "./compiled-query";
import { discoverDatabase, type DiscoveryProgress } from "./discover";
import { execute, type ExecutionResult } from "./execute";

/** Runs directly against a driver `Db` handle (must belong to a read-only user). */
export class DirectRunner implements QueryRunner {
  constructor(private readonly db: Db) {}

  run(q: CompiledQuery): Promise<ExecutionResult> {
    return execute(this.db, q);
  }

  discover(onProgress?: DiscoveryProgress): Promise<CollectionInfo[]> {
    return discoverDatabase(this.db, onProgress);
  }
}
