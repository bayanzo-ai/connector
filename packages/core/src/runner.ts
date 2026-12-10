import type { CollectionInfo } from "./schema-types";
import type { CompiledQuery } from "./mongo/compiled-query";
import type { DiscoveryProgress } from "./mongo/discover";
import type { ExecutionResult } from "./mongo/execute";

/**
 * Where compiled queries run. Hosted mode connects to the customer DB itself;
 * connector mode sends signed jobs to the Bayanzo Connector in the customer's network. The agent doesn't know which.
 * `Q` is the source's compiled query type (MongoDB by default).
 */
export interface QueryRunner<Q = CompiledQuery> {
  /**
   * `policy` describes the result rows' fields (the root collection plus joined `as.*` paths)
   * so a runner whose rows are masked elsewhere (connector mode) applies every deny/mask rule.
   */
  run(q: Q, policy?: CollectionInfo): Promise<ExecutionResult>;
  discover(onProgress?: DiscoveryProgress): Promise<CollectionInfo[]>;
}
