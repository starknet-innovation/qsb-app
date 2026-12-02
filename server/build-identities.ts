import { assertPaidSolverContract, fingerprint, solverRelease } from "../src/lib/provenance";

/** Build output identities: the solver release is named explicitly, never defaulted. */
export function buildIdentities(solverId: string) {
  const descriptor = solverId ? solverRelease(solverId) : null;
  if (descriptor && (!("schemaVersion" in descriptor) || descriptor.schemaVersion !== 4))
    throw new Error("SolverDeploymentContractRequired");
  if (descriptor) assertPaidSolverContract(descriptor);
  return {
    solver: descriptor && "grinderCommit" in descriptor ? {
      id: descriptor.id,
      grinderCommit: descriptor.grinderCommit,
      descriptorHash: fingerprint(descriptor),
    } : null,
  };
}
