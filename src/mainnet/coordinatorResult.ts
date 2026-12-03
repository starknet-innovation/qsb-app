import { solutionSchema } from "../lib/solution";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { z } from "zod";
import { canonicalManifest, withdrawalSchema, type Job } from "../lib/model";
import { awaitingAuthorization } from "../lib/withdrawal-machine";

/** Public coordinator output only. Recovery state, passphrases and keys are not fields. */
export const coordinatorSolvedResultSchema = z
  .object({
    format: z.literal("qsb-coordinator-public-solved-result-v1"),
    network: z.literal("mainnet"),
    jobId: z.string().uuid(),
    vaultId: z.string().uuid(),
    manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
    manifest: withdrawalSchema,
    solution: solutionSchema,
  })
  .strict();

export type CoordinatorSolvedResult = z.infer<
  typeof coordinatorSolvedResultSchema
>;

export const coordinatorSignedResultSchema = z
  .object({
    format: z.literal("qsb-coordinator-public-signed-result-v1"),
    network: z.literal("mainnet"),
    jobId: z.string().uuid(),
    vaultId: z.string().uuid(),
    manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
    rawTxHex: z.string().regex(/^(?:[a-f0-9]{2})+$/),
    txid: z.string().regex(/^[a-f0-9]{64}$/),
    /** Present together for a two-input withdrawal; absent when the vault is the only input. */
    helperSighash: z.literal("SIGHASH_ALL").optional(),
    helperSignatureVerified: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (r) => (r.helperSighash === undefined) === (r.helperSignatureVerified === undefined),
    "Helper signature fields go together.",
  );

export type CoordinatorSignedResult = z.infer<
  typeof coordinatorSignedResultSchema
>;

const digest = (value: string) =>
  hex.encode(sha256(new TextEncoder().encode(value)));

/**
 * Project the job record the withdrawal workflow's coordinator writes at
 * awaiting_authorization. The projection drops operational fields.
 */
export function coordinatorPublicSolvedResult(
  job: Job,
): CoordinatorSolvedResult {
  // A held GPU-candidate review withholds the result whatever the status says.
  if (!awaitingAuthorization(job) || job.stage !== "verification")
    throw new Error("Coordinator has not published a solved result.");
  if (!job.solution) throw new Error("Coordinator solved result is incomplete.");
  const manifest = canonicalManifest(job.manifest);
  const manifestHash = digest(JSON.stringify(manifest));
  if (
    manifestHash !== job.manifestHash ||
    job.id !== manifest.idempotencyKey ||
    job.vaultId !== manifest.vaultId
  )
    throw new Error("Coordinator manifest binding differs.");
  return coordinatorSolvedResultSchema.parse({
    format: "qsb-coordinator-public-solved-result-v1",
    network: "mainnet",
    jobId: job.id,
    vaultId: job.vaultId,
    manifestHash,
    manifest,
    solution: {
      sequence: job.solution.sequence,
      locktime: job.solution.locktime,
      round1: job.solution.round1,
      round2: job.solution.round2,
      ...(job.solution.pqb ? { pqb: job.solution.pqb } : {}),
    },
  });
}
