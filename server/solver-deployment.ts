import { assertPaidSolverContract, solverRelease, type GrinderDescriptor } from "../src/lib/provenance";

/** Resolve only an enrolled, contract-bound grinder release. No historical fallback. */
export function deployedSolver(requestedId?: string): GrinderDescriptor {
  const id = process.env.SOLVER_RELEASE_ID;
  if (!id) throw new Error("SolverDeploymentRequired");
  const descriptor = solverRelease(id);
  if (!("grinderCommit" in descriptor)) throw new Error("SolverDeploymentContractRequired");
  assertPaidSolverContract(descriptor);
  if (requestedId !== undefined && requestedId !== id)
    throw new Error("SolverDeploymentMismatch");
  return descriptor;
}
export function deployedSolverId(): string | null {
  try { return deployedSolver().id; } catch { return null; }
}

export function deployedSolverProtocol(): string | null {
  try { return deployedSolver().protocol; } catch { return null; }
}
