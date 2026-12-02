import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import combinedV2 from "../src/lib/releases/qsb-solver-combined-aws-sm86-v0-2-0.json";
import combinedV3 from "../src/lib/releases/qsb-solver-combined-aws-sm86-v0-3-0.json";
import historicalAws from "../src/lib/releases/qsb-solver-aws-v0-1-0.json";
import archived from "../src/lib/releases/qsb-config-a-ranked-v2.json";
import { assertPaidSolverContract, assertSolverPin, externalSolverDescriptorSchema, pinSolver, solverRelease } from "../src/lib/provenance";
import { solverSearchContracts } from "../src/lib/search-contracts.generated";
import { deployedSolver, deployedSolverId } from "../server/solver-deployment";
import { buildIdentities } from "../server/build-identities";
import { assertSolverRuntime } from "../server/search-protocol";

const combined = [combinedV2, combinedV3];
const files = ["qsb-solver-combined-aws-sm86-v0-2-0.json", "qsb-solver-combined-aws-sm86-v0-3-0.json"];
/** A Config A vault, as the rows that pinned these releases hold one. */
const configAVault = { network: "mainnet", config: "A", scriptHex: "51",
  scriptHash: createHash("sha256").update(Buffer.from("51", "hex")).digest("hex"),
  publicStateJson: JSON.stringify({ config: "A", full_script_hex: "51", n: 150 }) };

afterEach(() => vi.unstubAllEnvs());
it("enrolls both combined sm86 releases beside aws-v0.1.0 with the same search contract", () => {
  expect(solverRelease(historicalAws.id)).toEqual(historicalAws);
  for (const [i, release] of combined.entries()) {
    const file = JSON.parse(readFileSync(`src/lib/releases/${files[i]}`, "utf8"));
    expect(solverRelease(release.id)).toEqual(file);
    expect(externalSolverDescriptorSchema.parse(file)).toEqual(file);
    expect(file.searchContract).toBe(solverSearchContracts["ranked-v2"]);
    expect(() => assertPaidSolverContract(solverRelease(release.id))).not.toThrow();
    // The same vault configuration and ranked-v2 contract as aws-v0.1.0.
    for (const key of ["protocol", "generatorCommit", "searchVersion", "searchContract"] as const)
      expect(release[key]).toBe(historicalAws[key]);
    expect(release.image).not.toBe(historicalAws.image);
  }
  expect(combinedV3.id).not.toBe(combinedV2.id);
  expect(combinedV3.image).not.toBe(combinedV2.image);
});
it("verifies every pin that names one of them, whichever release id the deployment is set to", () => {
  for (const release of combined) {
    vi.stubEnv("SOLVER_RELEASE_ID", release.id);
    for (const pinned of [...combined, historicalAws, archived])
      expect(assertSolverPin(pinSolver(configAVault, pinned.id), configAVault)).toEqual(pinned);
  }
});
it("is never the deployed solver, a build identity or a searched release", () => {
  for (const release of combined) {
    vi.stubEnv("SOLVER_RELEASE_ID", release.id);
    expect(() => deployedSolver()).toThrow("SolverDeploymentContractRequired");
    expect(() => deployedSolver(release.id)).toThrow("SolverDeploymentContractRequired");
    expect(deployedSolverId()).toBeNull();
    expect(() => buildIdentities(release.id)).toThrow("SolverDeploymentContractRequired");
    expect(() => assertSolverRuntime(solverRelease(release.id))).toThrow("SolverRuntimeMismatch");
  }
});
