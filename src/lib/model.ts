import { validatePqbPublicState } from "./pqb";
/** What binds a paid Runpod request to its result. Saved before the POST. */
export type ProviderSubmissionIdentity = {
  endpointId: string;
  /** Sent in the worker input and echoed in its output. */
  requestToken: string;
  /** Digest of the request's identifying fields (contracts/pqb-grinder-v1.json `inputDigest`), echoed in the output. */
  inputSha256: string;
  /** The request's `policy.executionTimeout` and `policy.ttl`, as sent. */
  executionTimeoutMs: number;
  ttlMs: number;
};
/** The request identity an AWS Batch submission saved. Read only to recognise such a row. */
export type BatchSubmissionIdentity = {
  jobName: string;
  inputSha256: string;
  inputKey: string;
  queue: string;
  definition: string;
};
/** The provider of every paid submission this deployment makes. */
export const COMPUTE_PROVIDER = "runpod-serverless" as const;
/** One paid chunk submission in a parallel search. Saved before its POST; never replayed. */
export type SearchSlot = {
  stage: "pinning" | "round1" | "round2";
  attempt: number;
  providerSubmission?: ProviderSubmissionIdentity;
  /** Present on a slot an AWS Batch deployment wrote. Such a slot is never polled or repeated. */
  batchSubmission?: BatchSubmissionIdentity;
  submissionStartedAt: string;
  searchEpoch?: number;
  /** The provider's job ID, set once the POST returns. A slot without one has an unknown paid outcome. */
  runpodId?: string;
  /** Stamped from an explicit resume: if this chunk is found stopped, repeat it once. */
  retryOnStop?: true;
  /** Its provider time is already in the job's `usage` (server/gpu-usage.ts). */
  metered?: true;
  /** Finished with candidates the CPU didn't accept: kept for operator review, never polled or dropped. */
  heldForReview?: true;
};
/**
 * The time a withdrawal's GPU chunks took, as the provider reported it for each finished chunk
 * (server/gpu-usage.ts). Measured, unlike `gpuBudgetReservedSeconds`, which is what was reserved.
 * It covers job execution and queueing only: the provider also bills worker start-up and idle time.
 */
export type JobUsage = {
  /** Chunks seen finished, whatever the outcome. */
  chunks: number;
  /** Of those, chunks that failed, timed out, expired or were cancelled. */
  failed: number;
  /** Total execution time the provider reported (`executionTime`). */
  runMs: number;
  /** Total time the provider reported between submission and a worker taking the job (`delayTime`). */
  queueMs: number;
  /** Chunks for which the provider reported no usable execution or queue time. */
  unmeasured: number;
};
import type { SolverPin } from "./provenance";
import type { JobStatus, WithdrawalPhase } from "./withdrawal-machine";
import { NETWORK_ID } from "./network";
import { z } from "zod";
export const hex = z.string().regex(/^(?:[a-f0-9]{2})+$/i);
export const txid = z.string().regex(/^[a-f0-9]{64}$/i);
export const sats = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine(
    (v) => BigInt(v) <= 2100000000000000n,
    "Amount exceeds Bitcoin supply",
  );
export const outpoint = z
  .object({ txid, vout: z.number().int().min(0).max(0xffffffff), value: sats })
  .strict();
export const publicVaultSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(60),
    createdAt: z.string().datetime(),
    network: z.literal(NETWORK_ID),
    config: z.enum(["A", "PQB"]),
    scriptHex: hex.max(20000),
    scriptHash: txid,
    paymentAddress: z.string().min(14).max(100),
    publicStateJson: z.string().max(60000),
    configuration: z
      .object({
        protocol: z.enum(["qsb-config-a-v1", "pqb-v1"]),
        generatorCommit: z.string().regex(/^[a-f0-9]{40}$/),
        network: z.string(),
        config: z.enum(["A", "PQB"]),
        scriptHash: txid,
        scriptBytesHash: txid,
        publicStateHash: txid,
      })
      .strict(),
    funding: outpoint.optional(),
    status: z.enum(["unfunded", "submitted", "confirmed", "spent"]),
  })
  .strict();
export type PublicVault = z.infer<typeof publicVaultSchema>;
/** How many stray outputs a vault's record lists. `count` and `sats` cover all of them. */
export const STRAY_OUTPUTS_LISTED = 20;
export const strayOutputSchema = z
  .object({
    txid,
    vout: z.number().int().min(0).max(0xffffffff),
    value: sats,
    firstSeenAt: z.string().datetime(),
  })
  .strict();
export type StrayOutput = z.infer<typeof strayOutputSchema>;
/**
 * Confirmed payments to a vault's script other than its recorded `funding`, as the server last
 * counted them. A vault takes one deposit: the server flags these, no withdrawal spends them,
 * and the app can't recover them. Anyone can pay the script, so the record has a fixed size:
 * `outputs` lists the first STRAY_OUTPUTS_LISTED by when they were first seen.
 */
export const strayPaymentsSchema = z
  .object({
    vaultId: z.string().uuid(),
    count: z.number().int().min(1),
    sats,
    outputs: z.array(strayOutputSchema).min(1).max(STRAY_OUTPUTS_LISTED),
  })
  .strict();
export type StrayPayments = z.infer<typeof strayPaymentsSchema>;
export const recoverySchema = z
  .object({
    format: z.literal("qsb-recovery-v1"),
    vault: publicVaultSchema,
    stateJson: z.string().max(100000),
    authorization: z
      .object({
        manifestJson: z.string().max(5000),
        manifestHash: txid,
        assembly: z
          .object({
            solutionJson: z.string().max(2000),
            rawTxHash: txid,
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Recovery = z.infer<typeof recoverySchema>;
export const withdrawalSchema = z
  .object({
    vaultId: z.string().uuid(),
    funding: outpoint,
    /** The wallet output spent first. PQB may omit it: the vault is then the only input. */
    helper: outpoint.optional(),
    destination: z.string().min(14).max(100),
    outputScript: hex.max(200),
    outputValue: sats,
    fee: sats,
    idempotencyKey: z.string().uuid(),
    costAccepted: z.literal(true),
    solverReleaseId: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,127}$/)
      .optional(),
  })
  .strict();
export type Withdrawal = z.infer<typeof withdrawalSchema>;
/** A two-input withdrawal: the browser app's, whose helper the wallet signs. */
export const helperWithdrawalSchema = withdrawalSchema.required({ helper: true });
type WithdrawalInputs = Pick<Withdrawal, "funding" | "helper">;
/** The withdrawal's inputs in transaction order: the helper when there is one, then the vault. */
export const withdrawalInputs = (m: WithdrawalInputs) =>
  m.helper ? [m.helper, m.funding] : [m.funding];
/** Index of the vault input: 1 after a helper, 0 when the vault is the only input. */
export const vaultInputIndex = (m: WithdrawalInputs) => (m.helper ? 1 : 0);
/** Sum of the input values: the output and the fee are paid from it. */
export const withdrawalInputValue = (m: WithdrawalInputs) =>
  withdrawalInputs(m).reduce((sum, point) => sum + BigInt(point.value), 0n);
/** A helper that is the vault outpoint itself would spend one output twice. */
export const helperIsFunding = (m: WithdrawalInputs) =>
  m.helper !== undefined &&
  m.helper.txid.toLowerCase() === m.funding.txid.toLowerCase() &&
  m.helper.vout === m.funding.vout;
/**
 * manifestHash is taken over the schema-ordered JSON at creation. Stored
 * copies can come back with keys reordered (a store need not keep key order),
 * so re-parse before hashing a manifest that was read back.
 */
export const canonicalManifest = (manifest: unknown): Withdrawal =>
  withdrawalSchema.parse(manifest);
export type Job = {
  id: string;
  owner: string;
  vaultId: string;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  /**
   * The withdrawal state machine. `status` repeats `phase.status`. While paused, `phase.cause`
   * is why: resume and reconciliation read it, and `error` is the sentence shown for it.
   * Absent on a job stored before it was written; that job is read from its status, holds and error.
   */
  phase?: WithdrawalPhase;
  stage: "pinning" | "round1" | "round2" | "verification";
  manifest: Withdrawal;
  manifestHash: string;
  solver?: SolverPin;
  parameterHashes?: Record<string, string>;
  /** Separates PQB searches after an empty round forces another pinning solution. */
  searchEpoch?: number;
  /** Beyond every PQB pinning intent; advanced in the same durable reservation as the paid POST. */
  pqbNextPinAttempt?: number;
  attempt: number;
  /** Historical paid submission count; not the time budget. */
  gpuSubmissions?: number;
  /** Durable worst-case GPU seconds reserved before paid POSTs; never refunded. */
  gpuBudgetReservedSeconds?: number;
  /** How much of gpuBudgetReservedSeconds the owner's GPU budget has been charged (QSB_OWNER_MAX_GPU_SECONDS). */
  ownerGpuChargedSeconds?: number;
  /** The provider's job ID of a single-submission row; meaningful only with `computeProvider`. */
  runpodId?: string;
  /** Who ran the row's paid submissions. Only `runpod-serverless` state is ever polled. */
  computeProvider?: typeof COMPUTE_PROVIDER | "aws-batch" | "runpod";
  /**
   * The provider's hourly GPU price in USD and when it was read: once, before this withdrawal's
   * first paid submission priced with it. The deployment's per-withdrawal USD cap divided by it
   * is the most `gpuBudgetReservedSeconds` may reach.
   */
  gpuUsdPerHour?: number;
  gpuPriceReadAt?: string;
  /** That cap in GPU seconds, frozen with the price: every paid submission's reservation is checked against it. */
  gpuCapSeconds?: number;
  /**
   * The USD amount an audited operator raise (server/raise-gpu-cap.ts) set the cap to, at the frozen price. Absent
   * unless raised; each raise's `CAPRAISE#` audit row keeps the cap it replaced.
   */
  gpuCapRaisedUsd?: number;
  /**
   * The grinder image (`QSB_GRINDER_IMAGE`, by digest) the withdrawal's paid work runs on. Recorded at the first
   * paid submission, and changed only by an operator re-pin (server/repin-grinder-image.ts), whose `REPIN#` audit
   * row keeps the old image. Every paid submission needs the deployment to serve it.
   */
  grinderImage?: string;
  /** The grinder binary's sha256 the first completed unit reported. Every later unit must report the same. */
  grinderSha256?: string;
  /** Set once the job is found holding GPU work of a retired compute provider. Never cleared. */
  retiredProviderWork?: true;
  /**
   * Set with the pause when a chunk's GPU candidates fail the CPU check (its slot is `heldForReview`).
   * The app never clears it: resume, the solved result, authorization and submission refuse while
   * it is set, and only a reviewed operator decision moves the withdrawal on.
   */
  reviewHeld?: true;
  /**
   * Set with the pause when the endpoint's grinder image differs from `grinderImage`. A chunk drained
   * after it is credited only on a binary `grinderSha256` recorded before. The app never clears it; only
   * an operator re-pin does, and only once no chunk is left on the job and no GPU result was recorded.
   */
  grinderImageChanged?: true;
  txid?: string;
  retryRequested?: boolean;
  /** Audited operator decision allows one replacement, consumed atomically by resume. */
  oneSubmissionAllowed?: true;
  /** Single-submission rows only, as an AWS Batch deployment wrote them. */
  submissionStartedAt?: string;
  batchSubmission?: BatchSubmissionIdentity;
  /** The in-flight paid submissions. When present, the single-submission fields runpodId,
   * batchSubmission and submissionStartedAt are unused. */
  parallelSlots?: SearchSlot[];
  /** Chunks of the current stage finished out of order, above `attempt`. */
  completedAttempts?: number[];
  submissionReconciliation?: {
    kind: "provider-id" | "not-submitted";
    operator: string;
    evidence: string;
    at: string;
    revision: number;
    providerId?: string;
    reason?:
      "rejected-before-acceptance" | "ttl-expired" | "batch-window-elapsed";
    httpStatus?: number;
  };
  error?: string;
  computeSeconds: number;
  usage?: JobUsage;
  solution?: {
    sequence: number;
    locktime: number;
    round1: number[];
    round2: number[];
    pqb?: import("./pqb").PqbHits;
  };
  revision: number;
};
export const release = {
  protocol: "qsb-config-a-v1",
  qsbCommit: "2c9172051d5c150ef0a994ca6b988a08a3ef9e85",
  kernelCommit: "2791ed0588f5014ccd688d48ba5502df2879f2f1",
  mainnetEnabled: false,
  checks: [
    { id: "structure", label: "Script size and opcode budget", passed: true },
    { id: "gpu", label: "Native GPU differential tests", passed: true },
    { id: "funding", label: "Bitcoin Core funding inclusion", passed: true },
    {
      id: "consensus",
      label: "Full withdrawal consensus validation (offline regtest)",
      passed: true,
    },
    { id: "wallet", label: "Xverse transaction compatibility", passed: false },
    { id: "miner", label: "Slipstream mainnet round trip", passed: false },
  ],
} as const;
export function parseBtc(value: string): bigint {
  if (!/^(0|[1-9]\d*)(\.\d{1,8})?$/.test(value))
    throw new Error("Enter BTC with up to 8 decimal places.");
  const [a, b = ""] = value.split(".");
  const n = BigInt(a) * 100000000n + BigInt(b.padEnd(8, "0"));
  sats.parse(n.toString());
  if (n === 0n) throw new Error("Amount must be greater than zero.");
  return n;
}
export function formatBtc(value: string | bigint): string {
  const n = BigInt(value);
  return `${n / 100000000n}.${(n % 100000000n).toString().padStart(8, "0")}`;
}
export function validatePublicState(value: string): void {
  const s = JSON.parse(value) as Record<string, unknown>;
  if (s.config === "PQB") {
    validatePqbPublicState(value);
    return;
  }
  const allowed = [
    "config",
    "hash_mode",
    "n",
    "t1s",
    "t1b",
    "t2s",
    "t2b",
    "hors_commitments",
    "dummy_sigs",
    "pin_r",
    "pin_s",
    "pin_sig",
    "round_sigs",
    "full_script_hex",
  ];
  if (Object.keys(s).some((k) => !allowed.includes(k)))
    throw new Error("Private or unknown state field rejected.");
  if (s.config !== "A" || s.hash_mode !== "sha256" || s.n !== 150)
    throw new Error("Unsupported QSB configuration.");
  for (const rs of s.round_sigs as Record<string, unknown>[])
    if (Object.keys(rs).some((k) => !["r", "s", "sig"].includes(k)))
      throw new Error("Private round state rejected.");
}
