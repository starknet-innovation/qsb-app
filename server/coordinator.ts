import { pqbReference } from "./pqb-reference";
import { type SearchEvent } from "./search-network";
import { Conflict, store as records, type Store } from "./store";
import { recordOwnerEvents } from "./owner-events";
import { httpsTransport, systemResolver } from "./webhook-transport";
import type { Job } from "../src/lib/model";
import { resumeRefusal, withdrawalPhase } from "../src/lib/withdrawal-machine";
import { OWNER_GPU_BUDGET_REACHED } from "./owner-limits";
import { parallelTick, retiredProviderWork, type TickClock, type TickProgress } from "./parallel-search";
import handlerBudgets from "./handler-budgets.json";
type Event = SearchEvent;
/**
 * Webhook work after a tick stays short, since ticks share the coordinator's few instances:
 * deliveries only with ample request time left, within a small budget.
 */
const TICK_DELIVERY_BUDGET_MS = 2000;
const TICK_REQUEST_TIMEOUT_MS = 1000;
const TICK_DELIVERY_NEEDS_MS = 30_000;
/** Writing this tick's event rows and queuing their webhooks: bounded, and done this long
 * before the handler's deadline, so it can't turn a tick into a timeout. */
export const TICK_SETTLE_LIMIT_MS = 3000;
export const TIMEOUT_MARGIN_MS = 5000;
/** Without a request clock (local runs, tests) a tick gets what a deployed tick gets: the coordinator's handler budget (server/handler-budgets.json, which terraform/compute.tf deploys as QSB_HANDLER_BUDGET_SECONDS). */
export const LOCAL_TICK_MS = handlerBudgets.coordinator * 1000;
/**
 * A tick whose write the store refused (Conflict) before any paid POST answers with the workflow's
 * state and a short wait, so the next tick starts again from the stored job. The refused write stored
 * nothing (a tick writes no remove-only row, the one write a Conflict can't vouch for), and what the
 * tick saved, before it or after it, is read back: whatever it polled or CPU-checked, the next tick
 * polls and checks again. (After it: a held review whose save is refused is saved again on the latest
 * version of the job before the Conflict is rethrown, when the tick still has METER_NEEDS_MS and that
 * version's slot isn't held yet; when the tick lacks that time, the next tick checks the chunk again and holds it; when that version already holds the slot or no longer has it, nothing is saved again and the chunk isn't polled again.) With no
 * paid POST, retrying creates nothing new
 * for an operator; what the stored job already needs, it still gets. In particular an intent the tick
 * saved without sending its POST (no time left, `submission_not_sent`) pauses on the next tick as an
 * unknown submission, for an operator's reconciliation, as it would have without the Conflict.
 *
 * The tick right after a retried one, or after a failed one the workflow restarted (terraform/workflow.tf),
 * carries `afterConflict` and sends no new paid work: it polls and settles,
 * so it can't fill a range ahead of a hit the earlier tick found but didn't save, and the tick after it
 * fills as usual. If that tick ends at its chain check before polling (a chain-read wait, or the
 * chain-provider pause it saves on a last failure), the suppression moves to the next tick. A workflow
 * continuation (every 1,000 polls) carries neither the suppression nor the count, so a new execution's
 * first tick may fill. The count is reset by a tick that completes, except one that reached the point
 * of sending new paid work with it suppressed, or that ended at its chain check: so a Conflict that
 * recurs on every tick allowed to fill still reaches the limit. A tick after a retry that ends before
 * that point otherwise (a paused drain, or a pause it saves earlier) resets it. More than this many
 * retried ticks without a reset, or a Conflict once a paid POST has started, fails the tick: the workflow
 * restarts it a few times, and then it needs an operator.
 *
 * Provider calls a refused tick made aren't undone. In particular, cancellations of chunks a verified
 * hit superseded: the hit wasn't saved, so the next tick still sees them as current chunks of the old
 * stage. If that tick leaves the hit unsettled (for example readyToSettle refused it for lack of time
 * or a deferred endpoint-image read, or the hit's status read was rate limited or answered
 * ProviderJobPending), a chunk it reads as cancelled pauses the withdrawal as "Compute interrupted". The paused drain then CPU-checks and records the hit, and the owner resumes.
 * A cancelled chunk that a resume marked `retryOnStop` is dropped for a repeat of its range instead,
 * as that resume allowed; if the hit stays unsettled past the tick after the retry, a later tick may
 * send that range again as new paid work within the usual caps, and cancels it once the hit is
 * recorded. A hit whose result can't be read fails the tick for an operator, as on any tick. Nothing
 * is resubmitted, and nothing credited without a CPU check.
 */
export const CONFLICT_RETRY_LIMIT = 3;
const CONFLICT_WAIT_SECONDS = 5;
/**
 * One coordinator request: one tick of the withdrawal workflow. `request` is the time left before
 * the handler's deadline, when the service ends its process (server/cloud-run.ts).
 */
// Only identifiers enter workflow history. Recovery secrets never reach Google Cloud.
export async function handler(event: Event, request?: TickClock) {
  // Transactional status changes commit their event rows with the change. Deferred events and
  // webhook delivery run only after the tick's work and POSTs, within their own budget.
  const store = recordOwnerEvents(records);
  const started = Date.now();
  // Paid POSTs and status reads are started only with time left for them (server/parallel-search.ts).
  const clock = {
    remainingMs: () => request?.remainingMs() ?? LOCAL_TICK_MS - (Date.now() - started),
  };
  const conflictRetries = event.conflictRetries ?? 0;
  const chainReadFailures = event.chainReadFailures ?? 0;
  const progress: TickProgress = { postStarted: false };
  try {
    const { conflictRetries: _count, afterConflict: _after, ...next } =
      await coordinate({ ...event, chainReadFailures }, store, clock, progress);
    // A tick that completes resets the count, except one that made no progress the count is about:
    // a tick that ended at its chain check before polling carries the count to the next, and one that
    // reached the point of sending new paid work with it suppressed does too. So a Conflict that recurs
    // on every tick allowed to fill still reaches the limit. The suppression itself is carried by a tick
    // that ended at its chain check, whether a Conflict or a workflow restart set it.
    return {
      ...next,
      ...(conflictRetries > 0 && (progress.chainWait || progress.fillSuppressed) ? { conflictRetries } : {}),
      ...(event.afterConflict && progress.chainWait ? { afterConflict: true } : {}),
    };
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    const retry = !progress.postStarted && conflictRetries < CONFLICT_RETRY_LIMIT;
    logConflict(error, { postStarted: progress.postStarted, conflictRetries: conflictRetries + 1, retry });
    if (!retry) throw error;
    // The state the workflow sent, unchanged but for the counts, the suppression of new paid work on
    // the next tick, and a short wait: the next tick reads the job again from the store, and exits as
    // any tick does if its revision has moved on. The chain-read count is the one this tick reached: 0
    // if its check passed, the failure count if the pause it saved for it was refused.
    return {
      ...event,
      chainReadFailures: progress.chainReadFailures ?? chainReadFailures,
      conflictRetries: conflictRetries + 1,
      afterConflict: true,
      polls: (event.polls ?? 0) + 1,
      done: false,
      waitSeconds: CONFLICT_WAIT_SECONDS,
    };
  } finally {
    const remaining = request?.remainingMs() ?? Infinity;
    await store.settle({
      delivery: { transport: httpsTransport, resolve: systemResolver },
      owners: [event.owner],
      limitMs: Math.min(TICK_SETTLE_LIMIT_MS, remaining - TIMEOUT_MARGIN_MS),
      deliveryMs: remaining >= TICK_DELIVERY_NEEDS_MS ? TICK_DELIVERY_BUDGET_MS : 0,
      requestTimeoutMs: TICK_REQUEST_TIMEOUT_MS,
    });
  }
}
/**
 * A pause at the withdrawal's own GPU cap, or for GPU accounting that doesn't add up: a resume is accepted but
 * pauses again until an operator raises the cap (server/raise-gpu-cap.ts) or repairs the accounting.
 */
function pausedAtGpuCap(job: Job) {
  const phase = withdrawalPhase(job);
  return phase.status === "paused" && phase.cause.kind === "gpu_limit" && !job.error?.includes(OWNER_GPU_BUDGET_REACHED);
}
async function coordinate(event: Event, store: Store, clock: TickClock, progress: TickProgress) {
  const pk = `OWNER#${event.owner}`,
    sk = `JOB#${event.jobId}`,
    row = await store.get(pk, sk);
  if (!row) throw new Error("JobNotFound");
  const job = row.job as Job;
  if (event.revision !== job.revision) return { ...event, done: true };
  // Every hit and every exported problem comes from this process's own PQB reference.
  const next = await parallelTick(event, row, store, async (payload) => pqbReference(payload), clock, progress);
  // Only an operator can get the withdrawal past this pause, whichever write recorded it: this tick, one retried for a
  // Conflict, or the owner's pause of an unknown submission. The execution ends without failing, so this
  // line is what raises the alert (terraform/workflow.tf). It names the job, never its owner.
  const reason = resumeRefusal(job, { retiredWork: retiredProviderWork(job) }) ??
    (pausedAtGpuCap(job) ? "gpu_limit" : undefined);
  if (!reason || reason === event.operatorNeeded) return next;
  console.error(JSON.stringify({ severity: "ERROR", operatorNeeded: { jobId: job.id, reason } }));
  return { ...next, operatorNeeded: reason };
}
/**
 * One line for a tick that ended in a store Conflict: which check refused (`version`: the store read
 * a version other than the one expected; `duplicate`: one write named the same row twice; `commit`:
 * Firestore refused the commit with `grpcCode` and the write hadn't landed; `unknown`: a Conflict
 * without details), the kinds of the rows involved, the versions where known, whether a paid POST had
 * started, the retry count including this tick, and whether the tick
 * is retried or left for an operator. Identifiers and versions only: no owner, key or witness data.
 */
function logConflict(error: Conflict, tick: { postStarted: boolean; conflictRetries: number; retry: boolean }) {
  const details = error.details;
  console.error(
    JSON.stringify({
      coordinator: "store_conflict",
      check: details?.check ?? "unknown",
      rows: details?.rows ?? [],
      ...(details?.expected !== undefined ? { expected: details.expected } : {}),
      ...(details?.stored !== undefined ? { stored: details.stored } : {}),
      ...(details?.grpcCode !== undefined ? { grpcCode: details.grpcCode } : {}),
      paidPostStarted: tick.postStarted,
      conflictRetries: tick.conflictRetries,
      outcome: tick.retry ? "retried" : "operator",
    }),
  );
}
