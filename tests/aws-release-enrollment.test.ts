import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import published from "../src/lib/releases/qsb-solver-aws-v0-1-0.json";
import archived from "../src/lib/releases/qsb-config-a-ranked-v2.json";
import { assertPaidSolverContract, assertSolverPin, externalSolverDescriptorSchema, pinSolver, solverRelease, solverReleases } from "../src/lib/provenance";
import { solverSearchContracts } from "../src/lib/search-contracts.generated";
import { deployedSolver, deployedSolverId, deployedSolverProtocol } from "../server/solver-deployment";
import { buildIdentities } from "../server/build-identities";
import { assertSolverRuntime } from "../server/search-protocol";

/** A Config A vault, as the rows that pinned this release hold one. */
const configAVault = { network: "mainnet", config: "A", scriptHex: "51",
  scriptHash: createHash("sha256").update(Buffer.from("51", "hex")).digest("hex"),
  publicStateJson: JSON.stringify({ config: "A", full_script_hex: "51", n: 150 }) };

afterEach(() => vi.unstubAllEnvs());
it("keeps the enrolled AWS release registered exactly as its descriptor file states it", () => {
  const file = JSON.parse(readFileSync("src/lib/releases/qsb-solver-aws-v0-1-0.json", "utf8"));
  expect(solverRelease(published.id)).toEqual(file);
  expect(solverReleases().filter((release) => release.id === published.id)).toEqual([file]);
  expect(externalSolverDescriptorSchema.parse(file)).toEqual(file);
  expect(file.searchContract).toBe(solverSearchContracts["ranked-v2"]);
  expect(() => assertPaidSolverContract(solverRelease(published.id))).not.toThrow();
});
it("verifies the pins that name it and the archived release, for the jobs that hold them", () => {
  expect(assertSolverPin(pinSolver(configAVault, published.id), configAVault)).toEqual(published);
  expect(assertSolverPin(pinSolver(configAVault, archived.id), configAVault)).toEqual(archived);
  expect(solverRelease(archived.id)).toEqual(archived);
});
it("is never the deployed solver, a build identity or a searched release", () => {
  vi.stubEnv("SOLVER_RELEASE_ID", published.id);
  expect(() => deployedSolver()).toThrow("SolverDeploymentContractRequired");
  expect(() => deployedSolver(published.id)).toThrow("SolverDeploymentContractRequired");
  expect(deployedSolverId()).toBeNull();
  expect(deployedSolverProtocol()).toBeNull();
  expect(() => buildIdentities(published.id)).toThrow("SolverDeploymentContractRequired");
  expect(() => assertSolverRuntime(solverRelease(published.id))).toThrow("SolverRuntimeMismatch");
  expect(() => assertSolverRuntime(solverRelease(archived.id))).toThrow("SolverRuntimeMismatch");
});
