import { z } from "zod";

/**
 * The withdrawal job's state machine. `status` is the public phase. While paused, `cause` is why:
 * resume, reconciliation and the coordinator read `cause`, and `error` is only the sentence shown
 * for it. A stored job with no `phase` is read from its status, its holds and that sentence.
 */
export const JOB_STATUSES = [
  "queued",
  "searching",
  "paused",
  "failed",
  "awaiting_authorization",
  "submitted",
  "confirmed",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_STATUSES = [
  "failed",
  "awaiting_authorization",
  "submitted",
  "confirmed",
] as const satisfies readonly JobStatus[];

export const UNKNOWN_SUBMISSION =
  "Submission outcome unknown. Reconcile compute provider before resuming.";
/** The fence in an error sentence. The full sentence is `UNKNOWN_SUBMISSION`. */
export const UNKNOWN_SUBMISSION_MARK = "Submission outcome unknown";
export const RETIRED_PROVIDER =
  "This withdrawal has GPU work recorded on a retired compute provider. It needs operator reconciliation and can't be resumed.";
export const SOLVER_NOT_SERVED =
  "This withdrawal's vault or pinned solver release isn't served by this deployment. No GPU work was started.";
export const GRINDER_IMAGE_CHANGED =
  "This withdrawal's GPU work ran on another grinder image than this deployment's. Nothing was submitted; it needs operator review.";
export const PROVIDER_UNCONFIRMED =
  "Compute provider configuration or GPU price unconfirmed; nothing was submitted. Resume reads them again.";
export const REVIEW = "GPU candidates failed independent CPU verification.";
export const MAINNET_DISABLED = "Mainnet disabled by deployment.";
export const OWNER_NOT_ALLOWED = "Wallet is not allowed by deployment configuration.";
export const COMPUTE_UNCONFIGURED = "Compute configuration required.";
export const CHAIN_UNAVAILABLE = "Chain provider unavailable. Resume after checking the provider.";
export const COMPUTE_INTERRUPTED =
  "Compute interrupted. Resume will repeat this bounded range without skipping it.";
export const INCOMPLETE_UNIT =
  "Incomplete work unit. Resume repeats this bounded range; it has not been skipped.";
export const RANGE_EXHAUSTED = "Search range exhausted; a reviewed new range is required.";
export const SOLVER_UNCONFIRMED =
  "Solver contract or compute provider configuration unconfirmed; nothing was submitted. Resume after correcting it.";

const DEPLOYMENT_REASON = {
  mainnet: MAINNET_DISABLED,
  owner: OWNER_NOT_ALLOWED,
  compute: COMPUTE_UNCONFIGURED,
} as const;

export type DeploymentBlock = keyof typeof DEPLOYMENT_REASON;

const pauseFlagsSchema = {
  /** A paid POST has no recorded provider id. Resume is `reconcile_required` until an operator records it. */
  unknownSubmission: z.boolean(),
  /** Resume is `operator_review_required`. An unknown submission answers first. */
  operatorReview: z.boolean(),
};

const simpleCause = <Kind extends string>(kind: Kind) =>
  z.object({ kind: z.literal(kind), ...pauseFlagsSchema }).strict();

export const pauseCauseSchema = z.discriminatedUnion("kind", [
  simpleCause("owner"),
  simpleCause("unknown_submission"),
  z.object({
    kind: z.literal("deployment_blocked"),
    which: z.enum(["mainnet", "owner", "compute"]),
    ...pauseFlagsSchema,
  }).strict(),
  simpleCause("chain_unavailable"),
  simpleCause("grinder_image"),
  simpleCause("retired_provider"),
  simpleCause("review"),
  simpleCause("solver_not_served"),
  simpleCause("compute_interrupted"),
  simpleCause("incomplete_unit"),
  simpleCause("range_exhausted"),
  simpleCause("provider_unconfirmed"),
  simpleCause("gpu_limit"),
  simpleCause("solver_unconfirmed"),
  simpleCause("owner_gpu_budget"),
  /** A pause whose sentence is not one this machine writes. */
  simpleCause("legacy"),
]);
export type PauseCause = z.infer<typeof pauseCauseSchema>;
export type PauseKind = PauseCause["kind"];

const statusPhase = (status: Exclude<JobStatus, "paused">) =>
  z.object({ status: z.literal(status) }).strict();

export const withdrawalPhaseSchema = z.discriminatedUnion("status", [
  statusPhase("queued"),
  statusPhase("searching"),
  z.object({ status: z.literal("paused"), cause: pauseCauseSchema }).strict(),
  statusPhase("failed"),
  statusPhase("awaiting_authorization"),
  statusPhase("submitted"),
  statusPhase("confirmed"),
]);
export type WithdrawalPhase = z.infer<typeof withdrawalPhaseSchema>;

/** The job fields the phase is read from. Search events also need `stage`. */
export type WithdrawalView = {
  status: JobStatus;
  error?: string;
  phase?: WithdrawalPhase;
  reviewHeld?: true;
  grinderImageChanged?: true;
  retiredProviderWork?: true;
  oneSubmissionAllowed?: true;
  retryRequested?: boolean;
  revision?: number;
  submissionReconciliation?: { kind: "provider-id" | "not-submitted"; revision: number };
};
export type WithdrawalRecord = WithdrawalView & {
  stage: "pinning" | "round1" | "round2" | "verification";
};

export type WithdrawalEvent =
  | { type: "retired_provider" }
  | { type: "deployment_blocked"; which: DeploymentBlock; unknownNow: boolean }
  | { type: "grinder_image"; unknownNow: boolean }
  | { type: "searching" }
  | { type: "queued" }
  | { type: "review" }
  | { type: "show_review" }
  | { type: "search_hit" }
  | { type: "paused_hit" }
  | { type: "after_search"; stop?: { stage: string; error: string } }
  | { type: "unknown_submission" }
  | { type: "solver_not_served" }
  | { type: "range_exhausted" }
  | { type: "provider_unconfirmed" }
  | { type: "gpu_limit"; message: string }
  | { type: "solver_unconfirmed" }
  | { type: "owner_gpu_budget"; message: string }
  | { type: "chain_unavailable"; unknownNow: boolean }
  | { type: "owner_pause"; unknownNow: boolean }
  | { type: "resume" }
  | { type: "submitted" }
  | { type: "confirmed" }
  | { type: "demote_confirmed" }
  | { type: "reconcile_provider"; recorded: boolean; hold: boolean }
  | { type: "reconcile_absent" }
  | { type: "grinder_repinned" };

/** Re-read `status` after a transition. A local `===` check narrows it and hides later writes. */
export function readStatus(job: { status: JobStatus }): JobStatus {
  return job.status;
}

export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function canPause(job: { status: string }): boolean {
  return job.status === "queued" || job.status === "searching";
}

/** Statuses that may receive a new paid submission. */
export function acceptsNewGpuWork(status: string): boolean {
  return status === "queued" || status === "searching";
}

export function awaitingAuthorization(job: { status: string; reviewHeld?: true }): boolean {
  return job.status === "awaiting_authorization" && job.reviewHeld !== true;
}

export function pauseFlags(
  job: Pick<WithdrawalRecord, "reviewHeld" | "grinderImageChanged" | "retiredProviderWork">,
  error: string | undefined,
): { unknownSubmission: boolean; operatorReview: boolean } {
  return {
    unknownSubmission: Boolean(error?.includes(UNKNOWN_SUBMISSION_MARK)),
    operatorReview: Boolean(
      job.reviewHeld ||
        job.grinderImageChanged ||
        job.retiredProviderWork ||
        error?.includes("range exhausted") ||
        error?.includes("failed independent") ||
        error?.includes(GRINDER_IMAGE_CHANGED),
    ),
  };
}

function phasePaused(job: WithdrawalRecord, cause: PauseCause): WithdrawalPhase {
  const flags = pauseFlags(job, job.error);
  switch (cause.kind) {
    case "deployment_blocked":
      return { status: "paused", cause: { kind: cause.kind, which: cause.which, ...flags } };
    case "owner":
    case "unknown_submission":
    case "chain_unavailable":
    case "grinder_image":
    case "retired_provider":
    case "review":
    case "solver_not_served":
    case "compute_interrupted":
    case "incomplete_unit":
    case "range_exhausted":
    case "provider_unconfirmed":
    case "gpu_limit":
    case "solver_unconfirmed":
    case "owner_gpu_budget":
    case "legacy":
      return { status: "paused", cause: { kind: cause.kind, ...flags } };
    default: {
      const unreachable: never = cause;
      return unreachable;
    }
  }
}

function assignStatus(job: WithdrawalRecord, status: Exclude<JobStatus, "paused">): void {
  job.status = status;
  job.phase = { status };
}

function stopKind(error: string): "compute_interrupted" | "incomplete_unit" | "legacy" {
  if (error === COMPUTE_INTERRUPTED) return "compute_interrupted";
  if (error === INCOMPLETE_UNIT) return "incomplete_unit";
  return "legacy";
}

function legacyCause(job: WithdrawalView): PauseCause {
  const error = job.error ?? "";
  const flags = pauseFlags(job, job.error);
  const kind: PauseKind = job.retiredProviderWork
    ? "retired_provider"
    : job.reviewHeld || error.includes("failed independent")
      ? "review"
      : job.grinderImageChanged || error.includes(GRINDER_IMAGE_CHANGED)
        ? "grinder_image"
        : error.includes("range exhausted")
          ? "range_exhausted"
          : error.startsWith(MAINNET_DISABLED)
            ? "deployment_blocked"
            : error.startsWith(OWNER_NOT_ALLOWED)
              ? "deployment_blocked"
              : error.startsWith(COMPUTE_UNCONFIGURED)
                ? "deployment_blocked"
                : error.includes(CHAIN_UNAVAILABLE)
                  ? "chain_unavailable"
                  : error.includes(UNKNOWN_SUBMISSION_MARK)
                    ? "unknown_submission"
                    : error === SOLVER_NOT_SERVED
                      ? "solver_not_served"
                      : error.includes("Compute interrupted")
                        ? "compute_interrupted"
                        : error.includes("Incomplete work unit")
                          ? "incomplete_unit"
                          : error === PROVIDER_UNCONFIRMED
                            ? "provider_unconfirmed"
                            : error.includes("Owner GPU-time budget")
                              ? "owner_gpu_budget"
                              : error.includes("GPU-time")
                                ? "gpu_limit"
                                : error === SOLVER_UNCONFIRMED
                                  ? "solver_unconfirmed"
                                  : error === ""
                                    ? "owner"
                                    : "legacy";
  if (kind === "deployment_blocked") {
    const which: DeploymentBlock = error.startsWith(OWNER_NOT_ALLOWED)
      ? "owner"
      : error.startsWith(COMPUTE_UNCONFIGURED)
        ? "compute"
        : "mainnet";
    return { kind, which, ...flags };
  }
  return { kind, ...flags };
}

function legacyPhase(job: WithdrawalView): WithdrawalPhase {
  switch (job.status) {
    case "paused":
      return { status: "paused", cause: legacyCause(job) };
    case "queued":
    case "searching":
    case "failed":
    case "awaiting_authorization":
    case "submitted":
    case "confirmed":
      return { status: job.status };
    default: {
      const unreachable: never = job.status;
      return unreachable;
    }
  }
}

/** The phase to act on. A stored phase whose status disagrees with the job is ignored. */
export function withdrawalPhase(job: WithdrawalView): WithdrawalPhase {
  const parsed = job.phase === undefined ? undefined : withdrawalPhaseSchema.safeParse(job.phase);
  if (parsed?.success && parsed.data.status === job.status) return parsed.data;
  return legacyPhase(job);
}

export function pausedForUnknownSubmission(job: WithdrawalView): boolean {
  const phase = withdrawalPhase(job);
  return phase.status === "paused" && phase.cause.unknownSubmission;
}

function unknownPermit(job: WithdrawalView): boolean {
  return (
    job.oneSubmissionAllowed === true &&
    job.submissionReconciliation?.kind === "not-submitted" &&
    job.submissionReconciliation.revision === job.revision
  );
}

/** Why resume refuses a paused job. Undefined when resume may queue it again. */
export function resumeRefusal(
  job: WithdrawalView,
  options?: { retiredWork?: boolean },
): "reconcile_required" | "operator_review_required" | undefined {
  if (job.status !== "paused") return undefined;
  const phase = withdrawalPhase(job);
  if (phase.status !== "paused") return undefined;
  if (phase.cause.unknownSubmission && !unknownPermit(job)) return "reconcile_required";
  if (phase.cause.operatorReview || options?.retiredWork) return "operator_review_required";
  return undefined;
}

function prepend(error: string | undefined, sentence: string): string {
  return `${sentence}${error ? ` ${error}` : ""}`;
}

/**
 * Apply one transition. Returns whether the job's status, error, holds or phase changed.
 * Callers keep their own persist rules: a true result is not by itself a write.
 */
export function applyWithdrawal(job: WithdrawalRecord, event: WithdrawalEvent): boolean {
  const before = JSON.stringify({
    status: job.status,
    error: job.error ?? null,
    phase: job.phase ?? null,
    reviewHeld: job.reviewHeld ?? null,
    grinderImageChanged: job.grinderImageChanged ?? null,
    retiredProviderWork: job.retiredProviderWork ?? null,
    oneSubmissionAllowed: job.oneSubmissionAllowed ?? null,
    retryRequested: job.retryRequested ?? null,
  });
  switch (event.type) {
    case "retired_provider": {
      if (
        isTerminalStatus(job.status) ||
        (job.status === "paused" && job.error === RETIRED_PROVIDER && job.retiredProviderWork)
      )
        break;
      job.status = "paused";
      job.error = RETIRED_PROVIDER;
      job.retiredProviderWork = true;
      delete job.oneSubmissionAllowed;
      job.phase = phasePaused(job, { kind: "retired_provider", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "deployment_blocked": {
      if (event.unknownNow) {
        if (!job.error?.includes(UNKNOWN_SUBMISSION_MARK))
          job.error = prepend(job.error, UNKNOWN_SUBMISSION);
        delete job.oneSubmissionAllowed;
      }
      const reason = DEPLOYMENT_REASON[event.which];
      if (!job.error?.includes(reason)) job.error = prepend(job.error, reason);
      job.status = "paused";
      job.phase = phasePaused(job, {
        kind: "deployment_blocked",
        which: event.which,
        unknownSubmission: false,
        operatorReview: false,
      });
      break;
    }
    case "grinder_image": {
      job.status = "paused";
      if (event.unknownNow) {
        job.error = UNKNOWN_SUBMISSION;
        delete job.oneSubmissionAllowed;
      } else if (!job.reviewHeld) job.error = GRINDER_IMAGE_CHANGED;
      job.grinderImageChanged = true;
      job.phase = phasePaused(job, { kind: "grinder_image", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "searching":
      assignStatus(job, "searching");
      break;
    case "queued":
      assignStatus(job, "queued");
      break;
    case "review": {
      job.error = REVIEW;
      job.reviewHeld = true;
      if (job.status === "submitted" || job.status === "confirmed") assignStatus(job, job.status);
      else {
        job.status = "paused";
        job.phase = phasePaused(job, { kind: "review", unknownSubmission: false, operatorReview: false });
      }
      break;
    }
    case "show_review": {
      if (job.reviewHeld && job.status === "paused" && job.error !== REVIEW) {
        job.error = REVIEW;
        job.phase = phasePaused(job, { kind: "review", unknownSubmission: false, operatorReview: false });
      }
      break;
    }
    case "search_hit": {
      // The active search keeps `error` on the way to authorization. The paused drain clears it.
      if (job.reviewHeld) {
        job.status = "paused";
        job.phase = phasePaused(job, { kind: "review", unknownSubmission: false, operatorReview: false });
      } else if (job.stage === "verification") assignStatus(job, "awaiting_authorization");
      else assignStatus(job, "queued");
      break;
    }
    case "paused_hit": {
      if (job.stage === "verification" && !job.reviewHeld) {
        delete job.error;
        assignStatus(job, "awaiting_authorization");
      }
      break;
    }
    case "after_search": {
      if (
        job.reviewHeld &&
        (job.status === "queued" || job.status === "searching" || job.status === "awaiting_authorization")
      ) {
        job.status = "paused";
        job.error = REVIEW;
        job.phase = phasePaused(job, { kind: "review", unknownSubmission: false, operatorReview: false });
      } else if (
        event.stop &&
        event.stop.stage === job.stage &&
        (job.status === "queued" || job.status === "searching")
      ) {
        job.status = "paused";
        job.error = event.stop.error;
        job.phase = phasePaused(job, {
          kind: stopKind(event.stop.error),
          unknownSubmission: false,
          operatorReview: false,
        });
      }
      break;
    }
    case "unknown_submission": {
      job.status = "paused";
      job.error = UNKNOWN_SUBMISSION;
      delete job.oneSubmissionAllowed;
      job.phase = phasePaused(job, { kind: "unknown_submission", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "solver_not_served": {
      job.status = "paused";
      job.error = SOLVER_NOT_SERVED;
      job.phase = phasePaused(job, { kind: "solver_not_served", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "range_exhausted": {
      job.status = "paused";
      job.error = RANGE_EXHAUSTED;
      job.phase = phasePaused(job, { kind: "range_exhausted", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "provider_unconfirmed": {
      job.status = "paused";
      job.error = PROVIDER_UNCONFIRMED;
      job.phase = phasePaused(job, { kind: "provider_unconfirmed", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "gpu_limit": {
      job.status = "paused";
      job.error = event.message;
      job.phase = phasePaused(job, { kind: "gpu_limit", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "solver_unconfirmed": {
      job.status = "paused";
      job.error = SOLVER_UNCONFIRMED;
      job.phase = phasePaused(job, { kind: "solver_unconfirmed", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "owner_gpu_budget": {
      job.status = "paused";
      job.error = event.message;
      job.phase = phasePaused(job, { kind: "owner_gpu_budget", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "chain_unavailable": {
      if (event.unknownNow) {
        job.error = `${UNKNOWN_SUBMISSION} ${CHAIN_UNAVAILABLE}`;
        delete job.oneSubmissionAllowed;
      } else job.error = prepend(job.error, CHAIN_UNAVAILABLE);
      job.status = "paused";
      job.phase = phasePaused(job, { kind: "chain_unavailable", unknownSubmission: false, operatorReview: false });
      break;
    }
    case "owner_pause": {
      if (event.unknownNow) job.error = UNKNOWN_SUBMISSION;
      job.status = "paused";
      job.phase = phasePaused(job, {
        kind: event.unknownNow ? "unknown_submission" : "owner",
        unknownSubmission: false,
        operatorReview: false,
      });
      break;
    }
    case "resume": {
      delete job.error;
      delete job.oneSubmissionAllowed;
      job.retryRequested = true;
      assignStatus(job, "queued");
      break;
    }
    case "submitted":
      assignStatus(job, "submitted");
      break;
    case "confirmed":
      assignStatus(job, "confirmed");
      break;
    case "demote_confirmed": {
      if (job.status === "confirmed") assignStatus(job, "submitted");
      break;
    }
    case "reconcile_provider": {
      if (event.hold) {
        job.status = "paused";
        job.error = job.reviewHeld ? REVIEW : GRINDER_IMAGE_CHANGED;
        job.phase = phasePaused(job, {
          kind: job.reviewHeld ? "review" : "grinder_image",
          unknownSubmission: false,
          operatorReview: false,
        });
      } else if (!event.recorded) {
        delete job.error;
        assignStatus(job, "searching");
      }
      break;
    }
    case "reconcile_absent": {
      if (job.grinderImageChanged) {
        job.error = job.reviewHeld ? REVIEW : GRINDER_IMAGE_CHANGED;
        job.phase = phasePaused(job, {
          kind: job.reviewHeld ? "review" : "grinder_image",
          unknownSubmission: false,
          operatorReview: false,
        });
      } else {
        job.oneSubmissionAllowed = true;
        if (job.status === "paused") job.phase = phasePaused(job, legacyCause(job));
      }
      break;
    }
    case "grinder_repinned": {
      // An operator re-pinned a withdrawal whose old image produced nothing it relies on
      // (server/repin-grinder-image.ts). The image hold goes; every other cause stays as it was.
      const phase = withdrawalPhase(job);
      if (phase.status !== "paused") break;
      const { cause } = phase;
      delete job.grinderImageChanged;
      if (job.error?.includes(GRINDER_IMAGE_CHANGED))
        job.error = job.error.replace(GRINDER_IMAGE_CHANGED, COMPUTE_INTERRUPTED);
      job.phase = phasePaused(
        job,
        cause.kind === "grinder_image"
          ? { kind: "compute_interrupted", unknownSubmission: false, operatorReview: false }
          : cause,
      );
      break;
    }
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
  const after = JSON.stringify({
    status: job.status,
    error: job.error ?? null,
    phase: job.phase ?? null,
    reviewHeld: job.reviewHeld ?? null,
    grinderImageChanged: job.grinderImageChanged ?? null,
    retiredProviderWork: job.retiredProviderWork ?? null,
    oneSubmissionAllowed: job.oneSubmissionAllowed ?? null,
    retryRequested: job.retryRequested ?? null,
  });
  return before !== after;
}
