import { createHash, randomUUID } from "node:crypto";
import { parseHit, type Packet } from "../src/pqb-core/grind";
import { z } from "zod";
import type { Job, ProviderSubmissionIdentity, PublicVault } from "../src/lib/model";
import { isPqbGeneratorCommit, PQB_PROTOCOL, PQB_SEARCH_VERSION } from "../src/lib/pqb-identity";
import { canonical, type GrinderDescriptor, type SolverDescriptor } from "../src/lib/provenance";
import type { WorkerRequest } from "./compute";
import { grindSeconds, pqbWorkerStage, trialsPerNonce, workRange, type WorkRange, type WorkerStage } from "./pqb-search";
import { candidateOutput } from "./candidate-output";

/** Only a grinder release under the current search contract is ever searched. */
export function assertSolverRuntime(selected: SolverDescriptor): asserts selected is GrinderDescriptor {
  if (!("schemaVersion" in selected) || selected.schemaVersion !== 4 || selected.protocol !== PQB_PROTOCOL
    || selected.searchVersion !== PQB_SEARCH_VERSION || !isPqbGeneratorCommit(selected.generatorCommit))
    throw new Error("SolverRuntimeMismatch");
}

export function referenceInput(vault: PublicVault, job: Job) {
  return { publicStateJson: vault.publicStateJson, manifest: job.manifest, stage: job.stage,
    ...(job.solution ? { solution: job.solution } : {}) };
}

export function parseParameters(value: unknown) {
  return z.object({ problemBase64: z.string().max(140000), problemSha256: z.string().regex(/^[a-f0-9]{64}$/),
    packetJson: z.string().min(1).max(200000) }).strict().parse(value);
}

/** The digest both sides compute over a unit's identifying fields (contracts/pqb-grinder-v1.json `inputDigest`). */
export function inputDigest(unit: { requestToken: string; manifestHash: string; stage: WorkerStage; attempt: number;
  problemSha256: string; workRange: WorkRange; grindSeconds: number }) {
  return createHash("sha256").update([unit.requestToken, unit.manifestHash, unit.stage, unit.attempt,
    unit.problemSha256, unit.workRange.start, unit.workRange.count, unit.grindSeconds].join("\n")).digest("hex");
}

/** The public worker input for one unit, under a new request token. No secret enters it. */
export function workerRequest(selected: GrinderDescriptor, job: Job, attempt: number,
  parameters: ReturnType<typeof parseParameters>): WorkerRequest {
  const stage = pqbWorkerStage(job.stage);
  const input = { protocol: selected.protocol, searchVersion: selected.searchVersion, kernelCommit: selected.kernelCommit,
    manifestHash: job.manifestHash, stage, attempt, workRange: workRange(job.stage, attempt),
    requestToken: randomUUID(), grindSeconds: grindSeconds(stage), ...parameters };
  return { input, inputSha256: inputDigest(input) };
}

/**
 * A worker output, accepted only for the unit and request it was sent for. A round's candidates
 * must lie in its range, and a completed round must account for every trial of that range with a
 * plausible number of gate hits. A pinning unit is a time-bounded random search: its candidates
 * are bound to no range, and only the CPU check accepts one.
 */
export function checkedOutput(raw: unknown, selected: GrinderDescriptor, job: Job, attempt: number,
  identity: ProviderSubmissionIdentity | undefined) {
  const output = candidateOutput.parse(raw);
  const stage = pqbWorkerStage(job.stage), range = workRange(job.stage, attempt);
  if (output.kernelCommit !== selected.kernelCommit || output.manifestHash !== job.manifestHash
    || output.stage !== stage || output.attempt !== attempt)
    throw new Error("CandidateContextMismatch");
  if (!identity || output.requestToken !== identity.requestToken || output.inputSha256 !== identity.inputSha256)
    throw new Error("CandidateRequestMismatch");
  if (canonical(output.workRange) !== canonical(range)) throw new Error("CandidateRangeMismatch");
  const pin = stage === "pinning", picks = stage === "round0" ? 8 : 9;
  const packet = { kind: pin ? "pinning" : "round", t: picks,
    live_slots: Array.from({ length: stage === "round0" ? 109 : 101 }, (_, i) => i) } as Packet;
  const pattern = pin ? /^[0-9]{1,10} [0-9]{1,10}( [0-9]{1,3}){4}$/
    : new RegExp(`^[0-9]{1,3}(,[0-9]{1,3}){${picks - 1}}( [0-9]{1,3}){4}$`);
  for (const candidate of output.candidates) {
    if (!pattern.test(candidate)) throw new Error("Invalid PQB candidate");
    const rank = parseHit(packet, candidate).nonce;
    if (!pin && (rank < BigInt(range.start) || rank >= BigInt(range.start) + BigInt(range.count)))
      throw new Error("CandidateOutsideAssignedRange");
  }
  if (output.status === "completed") {
    if (output.gateHits > output.trials || output.gateHits < output.candidates.length
      || (pin ? output.trials < 1 : output.trials !== range.count * trialsPerNonce(stage)))
      throw new Error("CandidateAccountingMismatch");
    // Detects grossly incomplete round work; a statistical sanity check, not proof of complete enumeration.
    const expectedGateHits = output.trials / 2 ** 24;
    if (!pin && Math.abs(output.gateHits - expectedGateHits) > 6 * Math.sqrt(expectedGateHits) + 6)
      throw new Error("CandidateGateCountMismatch");
  }
  return { output, range };
}
