import { solverSearchContracts } from "../src/lib/search-contracts.generated";
import { PQB_CONSTRUCTION_COMMITS } from "../src/lib/pqb-identity";
import { createHash } from "node:crypto";
// Test-only enrolled releases. No production descriptor or image is created.
/** A grinder release, as a deployment serves one. */
export const servedFixture = {
  schemaVersion: 4, id: "served-test", protocol: "pqb-v1",
  generatorCommit: PQB_CONSTRUCTION_COMMITS.v1, searchVersion: "pqb-grinder-v1",
  searchContract: solverSearchContracts["pqb-grinder-v1"],
  grinderRepository: "https://github.com/fireblocks-labs/pqb",
  grinderCommit: "a".repeat(40), kernelCommit: "a".repeat(40),
};
/** Another grinder release, for a deployment that serves a different one. */
export const otherFixture = { ...servedFixture, id: "external-test", grinderCommit: "b".repeat(40), kernelCommit: "b".repeat(40) };
/** A qsb-solver release: registered, readable on the jobs that pinned it, never served. */
export const retiredFixture = {
  schemaVersion: 3, id: "retired-test", protocol: "pqb-v1",
  generatorCommit: PQB_CONSTRUCTION_COMMITS.v1, searchVersion: "pqb-ranked-v2",
  searchContract: solverSearchContracts["pqb-ranked-v2"],
  solverRepository: "https://github.com/starknet-innovation/qsb-solver",
  solverCommit: "a".repeat(40), kernelCommit: "c".repeat(40),
  image: "ghcr.io/starknet-innovation/qsb-solver@sha256:" + "c".repeat(64),
};
/** The least a vault needs for its configuration: a PQB public state of the first construction. */
export const fixtureVault = { publicStateJson: '{"config":"PQB"}', network: "mainnet", config: "PQB", scriptHex: "51", scriptHash: createHash("sha256").update(Buffer.from("51", "hex")).digest("hex") };
