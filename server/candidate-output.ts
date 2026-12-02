import { rankSubset } from "../src/pqb-core/grind";
import { pinNonceOf } from "../src/pqb-core/spend";
import { z } from "zod";
import type { Job } from "../src/lib/model";
import { PQB_SEARCH_VERSION } from "../src/lib/pqb-identity";
import type { WorkRange } from "./pqb-search";

const count = z.number().int().nonnegative();
/** A GPU worker's result for one work unit (contracts/pqb-grinder-v1.json). Unknown fields are dropped. */
export const candidateOutput = z.object({
  status: z.enum(["completed", "interrupted", "failed"]),
  checkpoint: z.enum(["range-complete", "requires-verification-or-resume"]),
  stage: z.enum(["pinning", "round0", "round1"]),
  manifestHash: z.string(),
  attempt: z.number().int(),
  kernelCommit: z.string().regex(/^[a-f0-9]{40}$/),
  searchVersion: z.literal(PQB_SEARCH_VERSION),
  workRange: z
    .object({
      version: z.literal(PQB_SEARCH_VERSION),
      start: z.string().regex(/^\d+$/),
      count: z.number().int().positive(),
      prefixStart: z.string().regex(/^\d+$/).optional(),
      prefixCount: z.number().int().positive().optional(),
    })
    .strict(),
  requestToken: z.string(),
  inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Hit lines the worker's own re-derivation found to be full solutions. Never trusted: the CPU re-checks each. */
  candidates: z.array(z.string().max(200)).max(32),
  verified: z.literal(false),
  trials: count,
  gateHits: count,
  /** The sha256 of the grinder binary that ran the unit, as the worker's image recorded it. */
  grinderSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/**
 * Record a CPU-verified hit from the unit `attempt` and advance to the next stage. A round hit
 * must lie in the unit's `range`. A pinning unit searches at random, so its hit is bound to no
 * range: the CPU verification that produced `checked` is all that accepts it.
 */
export function applyVerifiedHit(job: Job, checked: Record<string, unknown>, range: WorkRange, attempt: number) {
  const candidate = z.string().max(200).parse(checked.candidate);
  if (job.stage === "pinning") {
    const sequence = z.number().int().parse(checked.sequence), locktime = z.number().int().parse(checked.locktime);
    if (pinNonceOf(locktime, sequence) === null) throw new Error("InvalidReferenceResult");
    job.solution = { sequence, locktime, round1: [], round2: [], pqb: { pinning: candidate } };
    job.stage = "round1";
    job.pqbNextPinAttempt = Math.max(job.pqbNextPinAttempt ?? 0, attempt + 1);
    return;
  }
  const indices = z.array(z.number().int().min(0).max(108)).parse(checked.indices);
  const expected = job.stage === "round1" ? 8 : 9;
  if (!job.solution?.pqb || indices.length !== expected || new Set(indices).size !== expected)
    throw new Error("InvalidReferenceResult");
  const used = job.stage === "round2" ? job.solution.round1 : [];
  const live = Array.from({ length: 109 }, (_, j) => j).filter(j => !used.includes(j));
  const positions = indices.map(i => live.indexOf(i));
  if (positions.some(i => i < 0)) throw new Error("InvalidReferenceResult");
  const rank = rankSubset(positions, live.length);
  if (rank < BigInt(range.start) || rank >= BigInt(range.start) + BigInt(range.count))
    throw new Error("CandidateOutsideAssignedRange");
  if (job.stage === "round1") {
    job.solution.round1 = indices;
    job.solution.pqb.round0 = candidate;
    job.stage = "round2";
  } else if (job.stage === "round2") {
    job.solution.round2 = indices;
    job.solution.pqb.round1 = candidate;
    job.stage = "verification";
  } else throw new Error("UnexpectedStage");
}
