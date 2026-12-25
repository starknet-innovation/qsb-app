import type { Job } from "../src/lib/model";
import { applyWithdrawal } from "../src/lib/withdrawal-machine";
import { attachedApiErrorCode } from "./api-errors";
import { chain, ChainError } from "./chain";

export type SearchEvent = {
  owner: string;
  jobId: string;
  revision: number;
  polls?: number;
  chainReadFailures?: number;
  /** Store Conflict ticks retried since a tick last reset the count (server/coordinator.ts). */
  conflictRetries?: number;
  /**
   * When provider reads or cancellations first went unanswered (ISO time), kept until a tick reaches the
   * provider (a rate limit counts as an answer) with nothing unanswered or skipped for lack of time
   * (server/parallel-search.ts, PROVIDER_OUTAGE_LIMIT_MS). A workflow
   * continuation carries it, as null without an outage.
   */
  providerUnavailableSince?: string | null;
  /** Why this execution's withdrawal needs an operator, as last logged (server/coordinator.ts), so each reason is logged once. */
  operatorNeeded?: string;
  /**
   * This tick follows one retried for a store Conflict, or one that failed and the workflow restarted
   * (terraform/workflow.tf): it sends no new paid work.
   */
  afterConflict?: boolean;
};

/**
 * Seconds to wait after each failed network check in a row; the check after the last one pauses the
 * withdrawal. Five to seven minutes in all, with the checks' own time: a pause cancels the running
 * chunks and waits for the owner, while a wait sends no new paid work, and Runpod keeps a finished
 * chunk's result for 30 minutes.
 */
export const CHAIN_WAITS_SECONDS = [15, 30, 60, 60, 60, 60] as const;

/**
 * Retry only this read-only checkpoint, never a coordinator tick or a paid POST. `signal` can end
 * the check sooner than the chain read's own timeout; a check it ends counts as a failed read.
 */
export async function checkSearchNetwork(
  event: SearchEvent,
  job: Job,
  save: () => Promise<unknown>,
  hasProviderJobs: boolean,
  hasUnknownSubmission: boolean,
  signal?: AbortSignal,
) {
  try {
    await chain.assertNetwork(signal);
  } catch (error) {
    const code = error instanceof ChainError ? error.code : attachedApiErrorCode(error);
    if (code !== "chain_unavailable") throw error;
    const failures = (event.chainReadFailures ?? 0) + 1;
    const waitSeconds = CHAIN_WAITS_SECONDS[failures - 1];
    if (waitSeconds !== undefined)
      return {
        ...event,
        chainReadFailures: failures,
        polls: (event.polls ?? 0) + 1,
        done: false,
        waitSeconds,
      };

    // Keep the unknown-outcome fence even when the outage precedes reconciliation.
    applyWithdrawal(job, { type: "chain_unavailable", unknownNow: hasUnknownSubmission });
    job.updatedAt = new Date().toISOString();
    await save();
    // The next paused tick cancels and drains existing IDs without a chain read.
    return {
      ...event,
      chainReadFailures: failures,
      polls: (event.polls ?? 0) + 1,
      done: !hasProviderJobs,
      ...(hasProviderJobs ? { waitSeconds: 5 } : {}),
    };
  }
}
