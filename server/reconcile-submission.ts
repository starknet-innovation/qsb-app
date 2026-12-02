import { assertSolverRuntime } from "./search-protocol";
import { pqbWorkerStage } from "./pqb-search";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { z } from "zod";
import { reconciliationEnvironmentError } from "./reconciliation-environment";
import type { Job, ProviderSubmissionIdentity, PublicVault, SearchSlot } from "../src/lib/model";
import { NETWORK_ID } from "../src/lib/network";
import { assertSolverPin } from "../src/lib/provenance";
import { transactionsEnabled } from "./network";
import { configuredCompute } from "./compute-provider";
import { workRange } from "./pqb-search";
import { GRINDER_IMAGE_CHANGED, REVIEW, retiredProviderWork } from "./parallel-search";
import { runpodSettledAfterMs } from "./runpod";
import { store as defaultStore, type AtomicWrite, type Store } from "./store";
import { recordOwnerEvents } from "./owner-events";
import { ACTIVE_JOBS_SK, claimWithdrawalSlot } from "./owner-limits";
import { reconcileActiveJobLimit } from "./reconciliation-environment";

export class ReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconciliationError";
  }
}
const evidence = z
  .string()
  .min(1)
  .max(500)
  .regex(/^[\x20-\x7e]+$/);
export const reconciliationDecisionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("provider-id"),
      providerId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      operator: evidence,
      evidence,
    })
    .strict(),
  z
    .object({
      kind: z.literal("not-submitted"),
      reason: z.enum(["rejected-before-acceptance", "ttl-expired"]),
      httpStatus: z.number().int().min(400).max(499).optional(),
      operator: evidence,
      evidence,
    })
    .strict()
    .superRefine((decision, ctx) => {
      if (
        decision.reason === "rejected-before-acceptance" &&
        decision.httpStatus === undefined
      )
        ctx.addIssue({
          code: "custom",
          path: ["httpStatus"],
          message: "Recorded HTTP 4xx required",
        });
      if (
        decision.reason !== "rejected-before-acceptance" &&
        decision.httpStatus !== undefined
      )
        ctx.addIssue({
          code: "custom",
          path: ["httpStatus"],
          message: "HTTP status is only valid for rejected-before-acceptance",
        });
    }),
]);
export type ReconciliationDecision = z.infer<
  typeof reconciliationDecisionSchema
>;
export type SubmissionLookup = {
  status(
    id: string,
    identity: ProviderSubmissionIdentity | undefined,
    submittedAt?: string,
  ): Promise<{ id: string; status: string; output?: unknown; expired?: true }>;
  health(): Promise<{ jobs: { inQueue: number; inProgress: number } }>;
};
export type PollingStart = { started: boolean; reason?: string };
export type ReconciliationLog = {
  action: string;
  jobId: string;
  owner: string;
  reason?: string;
  providerId?: string;
};
export type ReconciliationResult = {
  outcome: "provider-id" | "not-submitted";
  resubmitted: false;
  providerId?: string;
  pollingStarted: boolean;
  reason?: string;
};
export function pollingStartAllowed(_owner: string): boolean {
  return transactionsEnabled;
}
/**
 * Operator-only reconciliation of the one chunk whose paid POST has no recorded outcome, or
 * restart of polling for paid work. Never submits or cancels work. The provider has no lookup
 * by request, so an operator attaching a new ID must show the job exists now. Its output is
 * accepted later only if it echoes the saved request token and input digest.
 */
export async function reconcileUnknownSubmission(input: {
  store: Store;
  owner: string;
  jobId: string;
  decision: ReconciliationDecision;
  lookup: SubmissionLookup;
  log: (entry: ReconciliationLog) => void;
  resumePolling: (job: Job) => Promise<PollingStart>;
  pollingAllowed?: (owner: string) => boolean;
  now?: string;
  /** The deployment's QSB_OWNER_MAX_ACTIVE_JOBS, given explicitly: null only when it is off. */
  maxActiveJobs: number | null;
}): Promise<ReconciliationResult> {
  const { store, owner, jobId, lookup, log } = input;
  const decision = reconciliationDecisionSchema.parse(input.decision);
  if (
    decision.kind === "provider-id" &&
    !(input.pollingAllowed ?? pollingStartAllowed)(owner)
  )
    throw new ReconciliationError("PollingNotAllowed");
  const pk = `OWNER#${owner}`,
    sk = `JOB#${jobId}`;
  const row = await store.get(pk, sk),
    job = row?.job as Job | undefined;
  if (!row || !job) throw new ReconciliationError("JobNotFound");
  if (job.owner !== owner || job.id !== jobId)
    throw new ReconciliationError("JobIdentityMismatch");
  if (retiredProviderWork(job)) throw new ReconciliationError("RetiredProviderWork");
  // Each paid chunk has its own slot. The decision applies to the one slot whose POST
  // outcome is unknown, or the slot already holding the ID.
  const slots = job.parallelSlots ?? [];
  const unknownSlots = slots.filter((s) => !s.runpodId);
  if (unknownSlots.length > 1)
    throw new ReconciliationError("SingleUnknownSubmissionRequired");
  let target: SearchSlot | undefined = unknownSlots[0];
  const recordedSlots =
    decision.kind === "provider-id"
      ? slots.filter((s) => s.runpodId === decision.providerId)
      : [];
  // An active status supplies no request token. Never treat another slot's ID as evidence
  // about the unknown POST, even if Runpod would report that ID as queued or running.
  if (recordedSlots.length > 1 || (target && recordedSlots.length))
    throw new ReconciliationError("ProviderIdAlreadyAssigned");
  const [recordedSlot] = recordedSlots;
  const prior = job.submissionReconciliation;
  const drainRetry = job.status === "paused" && job.grinderImageChanged &&
    decision.kind === "provider-id" && prior?.kind === "provider-id" &&
    prior.providerId === decision.providerId && prior.revision === job.revision;
  const reviewDrain = job.status === "paused" && job.reviewHeld === true;
  const recorded = recordedSlot !== undefined && !recordedSlot.heldForReview &&
    (job.status === "searching" || drainRetry || reviewDrain);
  if (job.reviewHeld && !(reviewDrain && recorded))
    throw new ReconciliationError("ReviewHeldDrainRequiresKnownId");
  if (recorded) target = recordedSlot;
  if (
    !recorded &&
    !(job.status === "paused" && target && job.error?.includes("Submission outcome unknown"))
  )
    throw new ReconciliationError("UnknownSubmissionRequired");
  if (job.oneSubmissionAllowed)
    throw new ReconciliationError("DecisionAlreadyRecorded");
  const vaultRow = await store.get(pk, `VAULT#${job.vaultId}`);
  const vault = vaultRow?.vault as PublicVault | undefined;
  if (!vault || vault.network !== NETWORK_ID)
    throw new ReconciliationError("VaultNetworkMismatch");
  if (!job.solver) throw new ReconciliationError("SolverPinRequired");
  let selected: ReturnType<typeof assertSolverPin>;
  try {
    selected = assertSolverPin(job.solver, vault);
  } catch (error) {
    // UnsupportedSolverRelease: the deployment no longer registers the pinned release, as after
    // a re-pin (docs/GRINDER.md). The pin's other refusals are named too.
    const known = ["UnsupportedSolverRelease", "SolverReleaseMismatch", "SolverVaultProtocolMismatch", "SolverVaultMismatch"];
    if (error instanceof Error && known.includes(error.message)) throw new ReconciliationError(error.message);
    throw error;
  }
  try { assertSolverRuntime(selected); } catch { throw new ReconciliationError("SolverRuntimeMismatch"); }
  const identity = target?.providerSubmission;
  if (!target || !identity) throw new ReconciliationError("RequestIdentityRequired");
  let replacementRequestKey: string | undefined;
  const now = input.now ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now)))
    throw new ReconciliationError("InvalidTime");
  // For a held drain restart the ID is already bound to the slot. The coordinator can
  // poll it even when Runpod has deleted the result and the slot must be drained as expired.
  if (decision.kind === "provider-id" && !reviewDrain) {
    const result = await lookup.status(decision.providerId, identity, target.submissionStartedAt);
    if (result.id !== decision.providerId)
      throw new ReconciliationError("ProviderIdMismatch");
    // A job the provider no longer holds proves nothing about this request.
    if (result.expired) throw new ReconciliationError("ProviderJobExpired");
    if (
      ![
        "IN_QUEUE",
        "IN_PROGRESS",
        "COMPLETED",
        "FAILED",
        "CANCELLED",
        "TIMED_OUT",
      ].includes(result.status)
    )
      throw new ReconciliationError("ProviderStatusInvalid");
    // Completed results must carry the worker's context. CPU validation and range
    // credit still happen only in the coordinator, never in this command.
    if (result.status === "COMPLETED") {
      const output = z
        .object({
          manifestHash: z.string(),
          stage: z.string(),
          attempt: z.number(),
          kernelCommit: z.string(),
          workRange: z.record(z.string(), z.unknown()),
        })
        .parse(result.output);
      const range = workRange(target.stage, target.attempt);
      if (
        output.manifestHash !== job.manifestHash ||
        output.stage !== pqbWorkerStage(target.stage) ||
        output.attempt !== target.attempt ||
        output.kernelCommit !== selected.kernelCommit ||
        Object.entries(range).some(([k, v]) => output.workRange[k] !== v) ||
        Object.keys(output.workRange).some((k) => !(k in range))
      )
        throw new ReconciliationError("ProviderContextMismatch");
    }
  }
  if (decision.kind === "provider-id") {
    // Even an already-recorded provider ID needs a fresh polling revision:
    // STANDARD execution names cannot be reused after the execution closes.
    // Commit that revision and audit row atomically before starting the workflow.
    if (!recorded) {
      target.runpodId = decision.providerId;
    }
    if (job.grinderImageChanged || reviewDrain) {
      job.status = "paused";
      job.error = job.reviewHeld ? REVIEW : GRINDER_IMAGE_CHANGED;
    } else if (!recorded) {
      job.status = "searching";
      delete job.error;
    }
  } else {
    // "ttl-expired": the provider deletes a job, in any state, once its TTL has passed, and a
    // worker that took it just before runs at most one execution timeout, both as this request
    // was sent with them. After that the request can't start or still be running, whether or
    // not it was ever accepted. The chunk may be replaced once per request token.
    if (decision.reason === "ttl-expired") {
      const elapsed = Date.parse(now) - Date.parse(target.submissionStartedAt);
      if (!Number.isFinite(elapsed) || elapsed < runpodSettledAfterMs(identity))
        throw new ReconciliationError("SubmissionTtlNotElapsed");
    }
    replacementRequestKey = `RECONCILIATION_REQUEST#${jobId}#${identity.requestToken}`;
    if (await store.get(pk, replacementRequestKey))
      throw new ReconciliationError("ReplacementAlreadyUsed");
    const health = await lookup.health();
    if (health.jobs.inQueue !== 0 || health.jobs.inProgress !== 0)
      throw new ReconciliationError("EndpointNotDrained");
    if (job.grinderImageChanged) job.error = job.reviewHeld ? REVIEW : GRINDER_IMAGE_CHANGED;
    else job.oneSubmissionAllowed = true;
    // Drop the resolved unknown. A withdrawal without an image hold can resume the
    // chunk once more with a new intent.
    slots.splice(slots.indexOf(target), 1);
  }
  // An attachment that resumes search re-claims the owner's withdrawal slot in the same
  // transaction. A paused drain starts no new work and has no active withdrawal slot.
  let slot: AtomicWrite | undefined;
  if (decision.kind === "provider-id" && !recorded && !job.grinderImageChanged) {
    const max = input.maxActiveJobs;
    if (max !== null && !(Number.isSafeInteger(max) && max >= 1))
      throw new ReconciliationError("OwnerMaxActiveJobsInvalid");
    if (max === null) {
      // "off" from a shell that lost the setting must not skip a limit that has been in force.
      if (await store.get(pk, ACTIVE_JOBS_SK))
        throw new ReconciliationError("OwnerActiveJobLimitRecorded");
    } else {
      slot = await claimWithdrawalSlot(store, owner, jobId, max, row.version + 1);
      if (!slot) throw new ReconciliationError("OwnerActiveWithdrawalLimit");
    }
  }
  const priorRevision = job.revision;
  job.revision += 1;
  job.updatedAt = now;
  if (!recorded) delete job.retryRequested;
  job.submissionReconciliation = {
    ...decision,
    at: now,
    revision: job.revision,
  };
  await store.atomicPut([
    ...(replacementRequestKey
      ? [{ row: {
          pk,
          sk: replacementRequestKey,
          version: 0,
          request: identity,
          decision: job.submissionReconciliation,
        } }]
      : []),
    { row: { ...row, job, version: row.version + 1 }, expected: row.version },
    {
      row: {
        pk,
        sk: `RECONCILIATION#${jobId}#${priorRevision}`,
        version: 0,
        decision: job.submissionReconciliation,
      },
    },
    ...(slot ? [slot] : []),
  ]);
  log({
    action: decision.kind,
    owner,
    jobId,
    ...(decision.kind === "provider-id"
      ? { providerId: decision.providerId }
      : { reason: decision.reason }),
  });
  const polling =
    decision.kind === "provider-id"
      ? await input.resumePolling(job)
      : { started: false };
  return {
    outcome: decision.kind,
    resubmitted: false,
    pollingStarted: polling.started,
    ...(decision.kind === "provider-id" && !polling.started
      ? { reason: polling.reason ?? "polling-not-started" }
      : {}),
    ...(decision.kind === "provider-id"
      ? { providerId: decision.providerId }
      : {}),
  };
}

async function startPolling(job: Job): Promise<PollingStart> {
  if (!job.parallelSlots?.some((s) => s.runpodId)) return { started: false, reason: "provider-id-missing" };
  if (!pollingStartAllowed(job.owner))
    return { started: false, reason: "transactions-disabled" };
  const arn = process.env.WORKFLOW_ARN;
  if (!arn) return { started: false, reason: "workflow-unconfigured" };
  try {
    await new SFNClient({ region: process.env.AWS_REGION }).send(
      new StartExecutionCommand({
        stateMachineArn: arn,
        name: `${job.id}-r${job.revision}`,
        input: JSON.stringify({
          owner: job.owner,
          jobId: job.id,
          revision: job.revision,
        }),
      }),
    );
  } catch (error) {
    if ((error as Error).name === "ExecutionAlreadyExists")
      return { started: false, reason: "execution-already-exists" };
    throw new ReconciliationError("WorkflowStartFailed");
  }
  return { started: true };
}

export async function reconcileSubmissionCli(args: string[]): Promise<void> {
  try {
    const environmentError = reconciliationEnvironmentError(process.env);
    if (environmentError) throw new ReconciliationError(environmentError);
    const [owner, jobId, ...flags] = args;
    if (
      !owner ||
      !jobId ||
      !/^[\x21-\x7e]{1,200}$/.test(owner) ||
      !/^[\x21-\x7e]{1,200}$/.test(jobId)
    )
      throw new ReconciliationError("OwnerAndJobRequired");
    const options: Record<string, string> = {};
    for (let i = 0; i < flags.length; i += 2) {
      const key = flags[i],
        value = flags[i + 1];
      if (
        !key ||
        !value ||
        ![
          "--provider-id",
          "--not-submitted",
          "--operator",
          "--evidence",
          "--http-status",
        ].includes(key) ||
        key in options
      )
        throw new ReconciliationError("InvalidOptions");
      options[key] = value;
    }
    if (
      Boolean(options["--provider-id"]) === Boolean(options["--not-submitted"])
    )
      throw new ReconciliationError("ExplicitDecisionRequired");
    const decision = reconciliationDecisionSchema.parse({
      ...(options["--provider-id"]
        ? { kind: "provider-id", providerId: options["--provider-id"] }
        : { kind: "not-submitted", reason: options["--not-submitted"] }),
      ...(options["--http-status"] !== undefined
        ? {
            httpStatus: /^\d{3}$/.test(options["--http-status"])
              ? Number(options["--http-status"])
              : NaN,
          }
        : {}),
      operator: options["--operator"],
      evidence: options["--evidence"],
    });
    if (decision.kind === "provider-id" && !pollingStartAllowed(owner))
      throw new ReconciliationError("PollingNotAllowed");
    const maxActiveJobs = reconcileActiveJobLimit(process.env);
    if (maxActiveJobs === undefined) throw new ReconciliationError("OwnerMaxActiveJobsRequired");
    const endpoint = await configuredCompute();
    // Records the owner event and queues its webhooks; the API or coordinator delivers them.
    const store = recordOwnerEvents(defaultStore);
    const result = await reconcileUnknownSubmission({
      store,
      owner,
      jobId,
      decision,
      maxActiveJobs,
      lookup: {
        status: (id, identity, submittedAt) => endpoint.status(id, identity, submittedAt),
        health: () => endpoint.health(),
      },
      log: (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`),
      resumePolling: startPolling,
    }).finally(() => store.settle());
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.outcome === "provider-id" && !result.pollingStarted)
      process.exitCode = 1;
  } catch (error) {
    const reason =
      error instanceof ReconciliationError
        ? error.message
        : "ReconciliationFailed";
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason })}\n`);
    process.exitCode = 1;
  }
}
