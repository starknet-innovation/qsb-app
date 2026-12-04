import { z } from "zod";
import type { Job } from "../src/lib/model";
import {
  pausedForUnknownSubmission,
  resumeRefusal,
  withdrawalPhase,
} from "../src/lib/withdrawal-machine";
import { frozenGpuSecondsCap, gpuSpendLimits, jobGpuSecondsCap, nextGpuReservation } from "./gpu-spend";
import { OWNER_GPU_BUDGET_REACHED } from "./owner-limits";
import { retiredProviderWork, searchSlots } from "./parallel-search";
import { auditText } from "./reconcile-submission";
import { raiseCapEnvironmentError } from "./reconciliation-environment";
import { Conflict, store as defaultStore, type Store } from "./store";

export class RaiseCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RaiseCapError";
  }
}
export const raiseCapDecisionSchema = z
  .object({ operator: auditText, evidence: auditText })
  .strict();
export type RaiseCapDecision = z.infer<typeof raiseCapDecisionSchema>;
export type RaiseCapResult = {
  outcome: "raised";
  fromCapSeconds: number;
  toCapSeconds: number;
  toUsd: number;
  revision: number;
  submitted: false;
};

/**
 * Operator-only: raises one paused withdrawal's frozen GPU cap to what `maxUsd` buys at its frozen
 * price, when the withdrawal paused at that cap and no paid work of it can still return. `maxUsd`
 * is at most the bundled `maxRaisedJobUsd`. The withdrawal stays paused, so its owner's resume
 * continues the search. Reservations, `computeSeconds`, the owner's GPU budget charges, the frozen
 * price and outpoint reservations are left exactly as they are, and nothing is refunded. Never
 * submits, polls or cancels provider work and never starts a workflow.
 */
export async function raiseGpuCap(input: {
  store: Store;
  owner: string;
  jobId: string;
  maxUsd: number;
  decision: RaiseCapDecision;
  now?: string;
  log: (entry: Record<string, unknown>) => void;
}): Promise<RaiseCapResult> {
  const { store, owner, jobId, maxUsd } = input;
  const decision = raiseCapDecisionSchema.parse(input.decision);
  if (typeof maxUsd !== "number" || !Number.isFinite(maxUsd) || maxUsd <= 0) throw new RaiseCapError("MaxUsdInvalid");
  if (maxUsd > gpuSpendLimits.maxRaisedJobUsd) throw new RaiseCapError("MaxUsdAboveLimit");
  const now = input.now ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) throw new RaiseCapError("InvalidTime");
  const pk = `OWNER#${owner}`,
    sk = `JOB#${jobId}`;
  const row = await store.get(pk, sk),
    job = row?.job as Job | undefined;
  if (!row || !job) throw new RaiseCapError("JobNotFound");
  if (job.owner !== owner || job.id !== jobId) throw new RaiseCapError("JobIdentityMismatch");
  if (job.status !== "paused") throw new RaiseCapError("JobNotPaused");
  if (retiredProviderWork(job)) throw new RaiseCapError("RetiredProviderWork");
  if (job.reviewHeld) throw new RaiseCapError("ReviewHeld");
  if (pausedForUnknownSubmission(job)) throw new RaiseCapError("UnknownSubmissionPending");
  if (job.oneSubmissionAllowed) throw new RaiseCapError("ReplacementPending");
  // No paid work can still return: no chunk in flight, with or without a provider ID.
  if (searchSlots(job).length > 0 || job.runpodId !== undefined || job.batchSubmission !== undefined)
    throw new RaiseCapError("SubmissionsInFlight");
  // Only the per-withdrawal cap: an owner's GPU budget is the deployment's setting, not this job's.
  // The coordinator records an owner budget refusal before a submission as a gpu_limit pause too.
  const phase = withdrawalPhase(job);
  if (phase.status !== "paused" || phase.cause.kind !== "gpu_limit" || job.error?.includes(OWNER_GPU_BUDGET_REACHED))
    throw new RaiseCapError("NotGpuCapPause");
  if (job.gpuUsdPerHour === undefined) throw new RaiseCapError("GpuPriceNotFrozen");
  let fromCapSeconds: number, reservation: number, toCapSeconds: number;
  try {
    fromCapSeconds = frozenGpuSecondsCap({
      gpuUsdPerHour: job.gpuUsdPerHour,
      gpuCapSeconds: job.gpuCapSeconds,
      gpuCapRaisedUsd: job.gpuCapRaisedUsd,
    });
    reservation = nextGpuReservation(job);
    toCapSeconds = jobGpuSecondsCap(job.gpuUsdPerHour, maxUsd);
  } catch {
    throw new RaiseCapError("GpuAccountingInvalid");
  }
  // The withdrawal really reached its own cap: one more submission would exceed it.
  if (reservation <= fromCapSeconds) throw new RaiseCapError("NotGpuCapPause");
  // The new cap must cover at least one more submission, or the resume would pause again unspent.
  if (toCapSeconds <= fromCapSeconds || toCapSeconds < reservation) throw new RaiseCapError("RaiseTooSmall");
  // The owner's resume must be accepted, as for any ordinary pause.
  if (resumeRefusal(job, { retiredWork: retiredProviderWork(job) }) !== undefined)
    throw new RaiseCapError("PauseNotResumable");
  const fromUsd = job.gpuCapRaisedUsd;
  job.gpuCapSeconds = toCapSeconds;
  job.gpuCapRaisedUsd = maxUsd;
  const priorRevision = job.revision;
  job.revision += 1;
  job.updatedAt = now;
  try {
    await store.atomicPut([
      { row: { ...row, job, version: row.version + 1 }, expected: row.version },
      {
        row: {
          pk,
          sk: `CAPRAISE#${jobId}#${priorRevision}`,
          version: 0,
          capRaise: {
            fromCapSeconds,
            toCapSeconds,
            ...(fromUsd === undefined ? {} : { fromUsd }),
            toUsd: maxUsd,
            gpuUsdPerHour: job.gpuUsdPerHour,
            ...decision,
            at: now,
            revision: job.revision,
          },
        },
      },
    ]);
  } catch (error) {
    // The job changed since it was read, or this revision was already raised: nothing was written.
    if (error instanceof Conflict) throw new RaiseCapError("RaiseConflict");
    throw error;
  }
  input.log({ action: "raise_gpu_cap", owner, jobId, fromCapSeconds, toCapSeconds, toUsd: maxUsd, revision: job.revision });
  return { outcome: "raised", fromCapSeconds, toCapSeconds, toUsd: maxUsd, revision: job.revision, submitted: false };
}

export async function raiseGpuCapCli(args: string[]): Promise<void> {
  try {
    const environmentError = raiseCapEnvironmentError(process.env);
    if (environmentError) throw new RaiseCapError(environmentError);
    const [owner, jobId, ...flags] = args;
    if (!owner || !jobId || !/^[\x21-\x7e]{1,200}$/.test(owner) || !/^[\x21-\x7e]{1,200}$/.test(jobId))
      throw new RaiseCapError("OwnerAndJobRequired");
    const options: Record<string, string> = {};
    for (let i = 0; i < flags.length; i += 2) {
      const key = flags[i],
        value = flags[i + 1];
      if (!key || !value || !["--max-usd", "--operator", "--evidence"].includes(key) || key in options)
        throw new RaiseCapError("InvalidOptions");
      options[key] = value;
    }
    const maxUsd = options["--max-usd"];
    if (maxUsd === undefined || !/^\d{1,6}(\.\d{1,2})?$/.test(maxUsd)) throw new RaiseCapError("MaxUsdInvalid");
    const decision = raiseCapDecisionSchema.safeParse({
      operator: options["--operator"],
      evidence: options["--evidence"],
    });
    if (!decision.success) throw new RaiseCapError("OperatorAndEvidenceRequired");
    // The job stays paused: no status change, so no owner event or webhook.
    const result = await raiseGpuCap({
      store: defaultStore,
      owner,
      jobId,
      maxUsd: Number(maxUsd),
      decision: decision.data,
      log: (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const reason = error instanceof RaiseCapError ? error.message : "RaiseFailed";
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason })}\n`);
    process.exitCode = 1;
  }
}
