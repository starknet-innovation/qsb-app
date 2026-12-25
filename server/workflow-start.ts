import { ExecutionsClient } from "@google-cloud/workflows";
import { Conflict, type Row, type Store } from "./store";
import type { Job } from "../src/lib/model";

/** What starting a withdrawal's workflow execution needs: one Workflows call. */
export type WorkflowExecutions = Pick<ExecutionsClient, "createExecution">;

/**
 * gRPC codes with which Workflows refuses a request without creating an execution: invalid,
 * unknown workflow, denied, over quota, or not runnable. Any other failure (a timeout, a dropped
 * connection, an internal error) may have created one.
 */
const REFUSED = new Set([3, 5, 7, 8, 9, 16]);

let client: ExecutionsClient | undefined;

export type WorkflowStart = "started" | "already-started";

/**
 * How long a claim may stay without a recorded execution while its request is still starting it:
 * well past the Workflows call and the record write, both bounded by the API's request timeout.
 */
export const START_SETTLE_MS = 5 * 60_000;

/** Another request's claim, with no execution recorded yet: retry later. A Conflict, so the API answers 409. */
export class WorkflowStartInProgress extends Conflict {
  name = "WorkflowStartInProgress";
}

/** A claim with no recorded execution, older than START_SETTLE_MS: an operator must reconcile it. */
export class WorkflowStartUnconfirmed extends Error {
  name = "WorkflowStartUnconfirmed";
}

/**
 * Start the WORKFLOW_NAME execution that runs `job` at its revision, at most once per job and
 * revision. Workflows names its own executions, so the claim is a row: OWNER#<owner> /
 * WORKFLOW#<job>#r<revision>, written create-only before the execution is started. A request
 * that finds the row starts nothing ("already-started") and logs the job ID and revision. A claim
 * write that landed but whose answer was lost is this request's own (the store reads it back), so
 * it goes on to start the execution. A start Workflows refused removes the row again, so a later
 * request (the job's idempotent replay) can start it; a request whose claim write met such a row,
 * gone again when it reads it, writes its claim once more. A start with an unknown outcome keeps the
 * row and throws: the operator checks the workflow's executions for this job and revision before
 * removing it. So does a claim write whose outcome the store couldn't read back (WriteOutcomeUnknown).
 * The row records the execution's name once it has started. The execution's argument carries
 * identifiers only.
 */
export async function startWithdrawalWorkflow(
  store: Pick<Store, "get" | "put" | "delete">,
  workflow: string,
  job: Pick<Job, "owner" | "id" | "revision">,
  executions: WorkflowExecutions = (client ??= new ExecutionsClient()),
): Promise<WorkflowStart> {
  const claim: Row = {
    pk: `OWNER#${job.owner}`,
    sk: `WORKFLOW#${job.id}#r${job.revision}`,
    version: 0,
    jobId: job.id,
    revision: job.revision,
    workflow,
    requestedAt: new Date().toISOString(),
  };
  // A Conflict whose claim is gone again was a claim another request released after Workflows
  // refused its start: write it once more. A second Conflict is another request's claim.
  for (let attempt = 1; ; attempt++) {
    try {
      await store.put(claim);
      break;
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
    }
    const found = await store.get(claim.pk, claim.sk);
    if (!found && attempt === 1) continue;
    // Identifiers only: an operator can match these lines to the claim and the workflow's executions.
    // Only a claim that records its execution reports "already-started".
    if (found && found.execution !== undefined) {
      console.log(JSON.stringify({ workflowStart: "already_started", jobId: job.id, revision: job.revision }));
      return "already-started";
    }
    // Another request's claim with no execution recorded yet. Within START_SETTLE_MS that request
    // may still be starting it, or may be about to release a refused start: this one fails with a
    // Conflict, which the caller may retry, rather than report a start that may never happen. So does
    // a claim released again before this request could write its own. After START_SETTLE_MS it is a
    // start whose outcome was unknown, or whose name couldn't be recorded: the request fails, so an
    // operator checks the workflow's executions (docs/operator/OPERATIONAL-RUNBOOK.md, "Reconcile a workflow
    // start").
    const requested = Date.parse(String(found?.requestedAt));
    if (found && !(Date.now() - requested < START_SETTLE_MS)) {
      console.warn(
        JSON.stringify({ severity: "WARNING", workflowStart: "start_unconfirmed", jobId: job.id, revision: job.revision }),
      );
      throw new WorkflowStartUnconfirmed();
    }
    console.log(JSON.stringify({ workflowStart: "start_in_progress", jobId: job.id, revision: job.revision }));
    throw new WorkflowStartInProgress();
  }
  let name: string | null | undefined;
  try {
    [{ name }] = await executions.createExecution({
      parent: workflow,
      execution: {
        argument: JSON.stringify({ owner: job.owner, jobId: job.id, revision: job.revision }),
      },
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "number" && REFUSED.has(code))
      await store.delete(claim.pk, claim.sk, claim.version).catch((removal) =>
        // The claim stays, as after an unknown outcome. Error class only.
        console.error(JSON.stringify({ workflowStart: "release_failed", error: (removal as Error)?.name ?? "Error" })),
      );
    throw error;
  }
  try {
    await store.put({ ...claim, version: 1, execution: name ?? null }, claim.version);
  } catch (error) {
    // The execution runs; only its name is missing from the claim. Error class only.
    console.error(JSON.stringify({ workflowStart: "record_failed", error: (error as Error)?.name ?? "Error" }));
  }
  return "started";
}
