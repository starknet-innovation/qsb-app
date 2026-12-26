import { assertSolverRuntime, referenceInput as protocolReferenceInput, parseParameters, workerRequest, checkedOutput } from "./search-protocol";
import { deployedSolver } from "./solver-deployment";
import { assertPaidSolverContract, assertSolverPin, type GrinderDescriptor } from "../src/lib/provenance";
import { NETWORK_ID } from "../src/lib/network";
import { transactionsEnabled } from "./network";
import { checkSearchNetwork, type SearchEvent } from "./search-network";
import { configuredCompute, computeConfigured } from "./compute-provider";
import {
  COMPUTE_PROVIDER,
  type Job,
  type PublicVault,
  type SearchSlot,
} from "../src/lib/model";
import { workRange } from "./pqb-search";
import { assertGpuPrice, frozenGpuSecondsCap, gpuSpendLimits, jobGpuSecondsCap, nextGpuReservation } from "./gpu-spend";
import {
  EndpointAdmissionChanged,
  GpuAccountingInvalid,
  OwnerLimitsInvalid,
  OWNER_GPU_BUDGET_REACHED,
  ownerGpuCharge,
  ownerAllowed,
  saveGpuReservation,
  deploymentGpuCharge,
} from "./owner-limits";
import { endpointClaim, releaseEndpointClaim } from "./endpoint-admission";
import { applyVerifiedHit } from "./candidate-output";
import { meterChunk } from "./gpu-usage";
import {
  ProviderJobPending,
  ProviderRateLimited,
  ProviderUnavailable,
  UnreadableOutput,
  type ComputeStatus,
  type ProviderHealth,
  type PreparedRun,
  type ProviderConfirmation,
} from "./compute";
import { RUNPOD_REQUEST_TIMEOUT_MS, RUNPOD_RESULT_RETENTION_MS } from "./runpod";
import { Conflict, type Row, type Store } from "./store";
import {
  applyWithdrawal,
  acceptsNewGpuWork,
  COMPUTE_INTERRUPTED,
  INCOMPLETE_UNIT,
  isTerminalStatus,
  pausedForUnknownSubmission,
  readStatus,
} from "../src/lib/withdrawal-machine";

type Event = SearchEvent;
type Cpu = (payload: unknown) => Promise<any>;
/** Operator-only evidence, outside the Job returned by the public API. */
type GpuReviewEvidence = {
  stage: SearchSlot["stage"];
  attempt: number;
  runpodId: string;
  grinderSha256: string;
  candidates: string[];
  solution?: Job["solution"];
};

export {
  GRINDER_IMAGE_CHANGED,
  PROVIDER_UNCONFIRMED,
  RETIRED_PROVIDER,
  REVIEW,
  SOLVER_NOT_SERVED,
  UNKNOWN_SUBMISSION,
} from "../src/lib/withdrawal-machine";

const ACTIVE = ["IN_QUEUE", "IN_PROGRESS"];
const STOPPED = ["FAILED", "CANCELLED", "TIMED_OUT"];

/** The single-submission fields of a job, as a slot, or none. Pure: never mutates. */
function singleSlot(job: Job): SearchSlot | undefined {
  if (job.stage === "verification") return undefined;
  const base = {
    stage: job.stage,
    attempt: job.attempt,
    batchSubmission: job.batchSubmission,
    submissionStartedAt: job.submissionStartedAt ?? "",
  };
  if (job.runpodId) return { ...base, runpodId: job.runpodId };
  // Searching without a provider ID: the outcome of a paid POST is unknown.
  const unknown = job.status === "searching" || pausedForUnknownSubmission(job);
  return unknown ? base : undefined;
}

/** In-flight paid submissions, whichever way the job stores them. */
export function searchSlots(job: Job): SearchSlot[] {
  return job.parallelSlots ?? [singleSlot(job)].filter((slot) => slot !== undefined);
}

/**
 * Whether the job holds in-flight submissions this deployment's provider didn't make: a row of
 * another provider, or a slot without this provider's request identity. Such a job is never
 * polled, cancelled or given new work.
 */
export function retiredProviderWork(job: Job): boolean {
  // Once found, the job keeps the finding: a later change of its status or error can't clear it.
  if (job.retiredProviderWork) return true;
  const slots = searchSlots(job);
  return slots.length > 0 &&
    (job.computeProvider !== COMPUTE_PROVIDER || slots.some((slot) => !slot.providerSubmission));
}

function remove(slots: SearchSlot[], slot: SearchSlot) {
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
}

/** The time a tick has left before its deadline, when the coordinator ends its process (server/cloud-run.ts). */
export type TickClock = { remainingMs(): number };
/**
 * What a tick has done so far, for the coordinator (parallelTick):
 * - `postStarted`: it has started a paid POST;
 * - `chainReadFailures`: the chain-read count its chain check reached, 0 once it passed, or the
 *   failure count it was saving a chain pause for;
 * - `chainWait`: it ended at its chain check without polling: on a chain-read wait, or with the
 *   chain-provider pause it saved on a last failure;
 * - `fillSuppressed`: it reached the point of sending new paid work and, being the tick right after a
 *   conflict retry or a workflow restart (`event.afterConflict`), sent none.
 */
export type TickProgress = { postStarted: boolean; chainReadFailures?: number; chainWait?: boolean; fillSuppressed?: boolean };
/** What one conditional database write may take, with the store client's retries. */
export const WRITE_ALLOWANCE_MS = 5_000;
/** What a tick keeps for its end: its final save, then the coordinator's event settle and margin. */
export const TICK_END_RESERVE_MS = 13_000;
/**
 * The paid POST itself is sent only with this much time left, checked again just before it: the
 * POST, the save of the provider's ID and the tick's end. The coordinator's process ends at its
 * handler deadline (server/cloud-run.ts), so a tick that would overrun this never sends.
 */
export const SEND_NEEDS_MS = RUNPOD_REQUEST_TIMEOUT_MS + WRITE_ALLOWANCE_MS + TICK_END_RESERVE_MS;
/**
 * A paid submission starts only with this much time left: its reservation write, then what the
 * POST needs (SEND_NEEDS_MS). A tick never times out between them on its own.
 */
export const POST_NEEDS_MS = WRITE_ALLOWANCE_MS + SEND_NEEDS_MS;
/**
 * A status read starts only with time left for it and then a POST. It takes up to two provider
 * requests, one after the other: a status read the provider answers with 404 also reads the
 * endpoint's health (server/runpod.ts).
 */
export const READ_NEEDS_MS = 2 * RUNPOD_REQUEST_TIMEOUT_MS + POST_NEEDS_MS;
/**
 * The provider configuration read starts only with time left for it and then a POST. It sends its
 * requests (the endpoint, the GPU catalog and the endpoint's health) at once: one request's time.
 */
export const CONFIG_READ_NEEDS_MS = RUNPOD_REQUEST_TIMEOUT_MS + POST_NEEDS_MS;
/** The longest the chain network check of an unpaused tick may take (server/chain.ts). */
export const NETWORK_CHECK_MS = 15_000;
/**
 * The network check gets what is left of NETWORK_CHECK_MS once the tick's first read is budgeted.
 * With less than this, the tick skips it: it polls its chunks and sends nothing new.
 */
export const NETWORK_CHECK_MIN_MS = 1_000;
/** A chunk newly seen finished is acted on only with time left to save its GPU time and end the tick. */
export const METER_NEEDS_MS = WRITE_ALLOWANCE_MS + TICK_END_RESERVE_MS;
/** A completed unit's image read leaves time to save its review hold if the CPU refuses it. */
const IMAGE_READ_NEEDS_MS = RUNPOD_REQUEST_TIMEOUT_MS + METER_NEEDS_MS;
/** A cancellation starts only with time left for it and the tick's end. */
export const CANCEL_NEEDS_MS = RUNPOD_REQUEST_TIMEOUT_MS + TICK_END_RESERVE_MS;
/** Status reads, and cancellations, in flight at once. */
export const STATUS_CONCURRENCY = 16;
/** Wait before the next tick after the provider asked for fewer requests. */
const RATE_LIMIT_WAIT_SECONDS = 15;
/** Wait before the next tick after the provider left a read or a cancellation unanswered. */
const PROVIDER_UNAVAILABLE_WAIT_SECONDS = 15;
/**
 * How long a withdrawal's ticks wait for a provider that doesn't answer (ProviderUnavailable). After it,
 * an unanswered status read, cancellation or image read fails the tick for an operator, and an unanswered
 * configuration or health read pauses the withdrawal. It leaves an operator at most 10 minutes before Runpod
 * deletes the result of a chunk that finished as the outage began: less, or none, for a chunk that waited before
 * it ran, since Runpod also deletes a job RUNPOD_JOB_TTL_MS after its submission. The
 * workflow's restarts of the failed tick can take longer than that.
 */
export const PROVIDER_OUTAGE_LIMIT_MS = RUNPOD_RESULT_RETENTION_MS - 10 * 60_000;
/** Wait before the next tick after the endpoint had no room for another job. */
const ENDPOINT_FULL_WAIT_SECONDS = 15;

/**
 * Status reads of `slots`, up to STATUS_CONCURRENCY at a time, started only while the tick has
 * READ_NEEDS_MS left and none has been rate limited. The order starts at `offset`, so a tick
 * cut short polls the others first next time. Slots not read this tick are absent from the map.
 */
async function readStatuses(
  slots: SearchSlot[],
  read: (slot: SearchSlot) => Promise<ComputeStatus>,
  clock: TickClock,
  offset: number,
) {
  const order = slots.map((_, i) => slots[(i + offset) % slots.length]);
  const results = new Map<SearchSlot, PromiseSettledResult<ComputeStatus>>();
  let next = 0, limited = false;
  const lane = async () => {
    while (next < order.length && !limited && clock.remainingMs() >= READ_NEEDS_MS) {
      const slot = order[next++];
      try {
        results.set(slot, { status: "fulfilled", value: await read(slot) });
      } catch (reason) {
        if (reason instanceof ProviderRateLimited) limited = true;
        results.set(slot, { status: "rejected", reason });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, order.length) }, lane));
  return { order: order.filter((slot) => results.has(slot)), results, complete: results.size === order.length, limited };
}

/**
 * Cancels the provider jobs `ids`, up to STATUS_CONCURRENCY at a time, each started only while
 * the tick has CANCEL_NEEDS_MS left. A job not cancelled this tick is still running and is polled,
 * and cancelled, on a later one. A rate limit stops further calls this tick. A call the provider
 * didn't answer is reported in `unavailable`. Any other failure is thrown once every started call
 * has settled.
 */
async function cancelJobs(ids: string[], cancel: (id: string) => Promise<void>, clock: TickClock) {
  let next = 0, rateLimited = false, unavailable: ProviderUnavailable | undefined, failure: { error: unknown } | undefined;
  const lane = async () => {
    while (next < ids.length && !failure && !rateLimited && clock.remainingMs() >= CANCEL_NEEDS_MS) {
      const id = ids[next++];
      try {
        await cancel(id);
      } catch (error) {
        if (error instanceof ProviderRateLimited) rateLimited = true;
        else if (error instanceof ProviderUnavailable) unavailable ??= error;
        else failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, ids.length) }, lane));
  if (failure) throw failure.error;
  return { rateLimited, unavailable, cutShort: next < ids.length && !rateLimited };
}

/**
 * Cancels the jobs a poll found running, even when the poll then failed: the poll's error, not a
 * cancellation's, is the one that propagates.
 */
async function cancelAfterPoll(failed: { error: unknown } | undefined, ids: string[], cancel: (id: string) => Promise<void>, clock: TickClock) {
  let cancelled: Awaited<ReturnType<typeof cancelJobs>> = { rateLimited: false, unavailable: undefined, cutShort: false };
  try {
    cancelled = await cancelJobs(ids, cancel, clock);
  } catch (error) {
    if (!failed) throw error;
  }
  if (failed) throw failed.error;
  return cancelled;
}

/**
 * One coordinator tick for a withdrawal, which may use several GPUs at once. Each chunk is
 * its own paid submission: its intent (slot) and GPU-time reservation are saved before
 * its POST, a slot without a provider ID is an unknown outcome for an operator to
 * reconcile, and nothing is ever resubmitted automatically. Only chunks of one stage run
 * side by side. `progress.postStarted` is set just before the tick's first paid POST is sent, and
 * stays set whatever the POST's outcome (TickProgress).
 */
export async function parallelTick(
  event: Event,
  row: Row,
  store: Store,
  cpu: Cpu,
  clock: TickClock,
  progress: TickProgress,
) {
  const job = row.job as Job;
  const pk = `OWNER#${event.owner}`;
  let version = row.version;
  // The job as last saved: metering saves from it (see `meter` below).
  let saved = structuredClone(job);
  const persist = async () => {
    await store.put({ ...row, version: version + 1, job }, version);
    version += 1;
    saved = structuredClone(job);
  };
  // Save a safety decision without saving any of this tick's unsettled progress.
  const persistSaved = async () => {
    await store.put({ ...row, version: version + 1, job: saved }, version);
    version += 1;
  };
  const next = (done: boolean, waitSeconds = 5) => ({
    ...event,
    done,
    ...(done ? {} : { waitSeconds }),
    polls: (event.polls || 0) + 1,
  });

  if (retiredProviderWork(job)) {
    if (applyWithdrawal(job, { type: "retired_provider" })) await persist();
    return { ...event, done: true };
  }
  const slots = (job.parallelSlots ??= []);
  const terminal = isTerminalStatus(job.status);
  // A chunk held for review is never polled or dropped: only an operator's decision moves it.
  if (terminal && slots.every((slot) => slot.heldForReview)) return { ...event, done: true };

  const unknown = () => slots.some((s) => !s.runpodId);
  if (
    !terminal &&
    (!transactionsEnabled || !ownerAllowed(event.owner))
  ) {
    // Running chunks are not cancelled; resume polls them.
    applyWithdrawal(job, {
      type: "deployment_blocked",
      which: !transactionsEnabled ? "mainnet" : "owner",
      unknownNow: job.status === "searching" && unknown(),
    });
    await persist();
    return { ...event, done: true };
  }
  if (!computeConfigured()) {
    if (terminal) return { ...event, done: true };
    applyWithdrawal(job, {
      type: "deployment_blocked",
      which: "compute",
      unknownNow: job.status === "searching" && unknown(),
    });
    await persist();
    return { ...event, done: true };
  }
  const pauseForImageChange = async () => {
    const unknownNow = unknown();
    for (const state of [job, saved]) {
      applyWithdrawal(state, { type: "grinder_image", unknownNow });
      state.updatedAt = new Date().toISOString();
    }
    await persistSaved();
  };
  // An image hold stays in force after the old image returns or a stale writer marked the job active.
  // Catch a new deployment image change before either path can settle a result.
  const imageDrift = job.grinderImage !== undefined && job.grinderImage !== process.env.QSB_GRINDER_IMAGE;
  if (!terminal && (job.grinderImageChanged ? job.status !== "paused" : imageDrift)) {
    await pauseForImageChange();
  }
  // A resumed job may already own paid submissions: persist polling state first.
  if (job.status === "queued" && slots.some((s) => s.runpodId)) {
    applyWithdrawal(job, { type: "searching" });
    await persist();
  }
  const provider = await configuredCompute();
  // The first read or cancellation of this tick the provider left unanswered, and whether it answered
  // any; a rate limit is an answer. An unanswered one decides nothing: its chunk stays, nothing new is
  // sent, and a later tick asks again, for at most PROVIDER_OUTAGE_LIMIT_MS.
  // A refused image read counts too: it holds finished results back just as an unanswered one does.
  let unavailable: Error | undefined, answered = false;
  // Decided once, so the whole tick agrees on it.
  const outageOver = typeof event.providerUnavailableSince === "string" &&
    Date.now() - Date.parse(event.providerUnavailableSince) >= PROVIDER_OUTAGE_LIMIT_MS;
  // Called once the tick has saved its progress.
  const trackOutage = () => {
    if (unavailable) {
      if (outageOver) throw unavailable;
      const since = event.providerUnavailableSince ?? new Date().toISOString();
      console.error(JSON.stringify({ coordinator: "provider_unavailable", error: unavailable.message, since }));
      event = { ...event, providerUnavailableSince: since };
    } else if ((answered || rateLimited) && !outOfTime) {
      // A tick too short for every call it had to make may have skipped the unanswered one, so it can't end the outage.
      const { providerUnavailableSince: _since, ...rest } = event;
      event = rest;
    }
  };
  // A chunk newly seen finished is metered on the job and on its last-saved copy, and that copy
  // is saved at once. So a failure later in the tick (a status call, a rejected or unreadable
  // output, a timeout) can't lose its GPU time, and none of the tick's unfinished changes, such
  // as a dropped slot whose range isn't recorded as done yet, are saved with it.
  // Whether metering `r` needs a save the tick has no time left for. A chunk in that case is left
  // unread, for a later tick to meter and act on.
  const noTimeToMeter = (slot: SearchSlot, r: ComputeStatus) =>
    !slot.metered && !ACTIVE.includes(r.status) && clock.remainingMs() < METER_NEEDS_MS;
  const meter = async (slot: SearchSlot, r: ComputeStatus) => {
    if (!meterChunk(job, slot, r)) return;
    const copy = saved.parallelSlots?.find((s) => s.runpodId === slot.runpodId);
    if (!copy || !meterChunk(saved, copy, r)) return;
    await persistSaved();
  };
  // A Runpod-side image change may precede the coordinator's own image change. Check at most once per
  // tick, before settling its first eligible completion. Read failures leave it uncredited.
  let endpointImage: "checked" | "defer" | undefined;
  // Every chunk's status, read side by side and bounded by the tick's time. Each read status is
  // metered before the caller acts on it. A rate-limited read leaves its chunk for a later tick.
  // `outOfTime`: the tick skipped a provider call, or a finished chunk, for lack of time.
  let rateLimited = false, unread = false, outOfTime = false;
  const poll = async (polled: SearchSlot[]) => {
    const read = await readStatuses(
      polled,
      (slot) => provider.status(slot.runpodId!, slot.providerSubmission, slot.submissionStartedAt),
      clock,
      (event.polls ?? 0) % Math.max(polled.length, 1),
    );
    if (read.limited) rateLimited = true;
    if (!read.complete) unread = true;
    if (!read.complete && !read.limited) outOfTime = true;
    return { order: read.order, observe: async (slot: SearchSlot): Promise<ComputeStatus | undefined> => {
      const result = read.results.get(slot)!;
      if (result.status === "fulfilled") {
        answered = true;
        if (noTimeToMeter(slot, result.value)) {
          unread = outOfTime = true;
          return undefined;
        }
        await meter(slot, result.value);
        if (slot.providerSubmission && !ACTIVE.includes(result.value.status) && clock.remainingMs() >= METER_NEEDS_MS) {
          // A failed cleanup only delays reuse of capacity until the claim's deadline.
          await releaseEndpointClaim(store, slot.providerSubmission).catch(() =>
            console.error(JSON.stringify({ gpuAdmission: "release_failed" })));
        }
        return result.value;
      }
      const error = result.reason;
      if (error instanceof ProviderRateLimited) {
        unread = true;
        return undefined;
      }
      if (error instanceof ProviderUnavailable) {
        unavailable ??= error;
        unread = true;
        return undefined;
      }
      // The provider no longer knows a job whose request hasn't settled: nothing is decided, the
      // chunk stays and is read again on a later tick, until it reads as expired.
      if (error instanceof ProviderJobPending) {
        answered = true;
        unread = true;
        return undefined;
      }
      // Finished, but its output can't be read or checked: it still used the GPU. The original
      // error is what stops the tick for the operator, so a failed save is logged, not thrown.
      // The store client has already retried throttling and transient errors, and a conflict
      // means another write won: the slot stays on the job without `metered` until it's polled
      // again.
      if (error instanceof UnreadableOutput && !noTimeToMeter(slot, error.finished))
        await meter(slot, error.finished).catch((failure) =>
          console.error(
            JSON.stringify({ gpuUsage: "record_failed", error: (failure as Error)?.name ?? "Error" }),
          ),
        );
      throw error;
    } };
  };
  const readyToSettle = async () => {
    if (!job.grinderImageChanged && job.grinderImage !== undefined && endpointImage === undefined) {
      endpointImage = "defer";
      if (clock.remainingMs() >= IMAGE_READ_NEEDS_MS) {
        let current: string | undefined;
        try {
          current = await provider.endpointImage();
        } catch (error) {
          if (error instanceof ProviderRateLimited) rateLimited = true;
          else unavailable ??= error instanceof Error ? error : new Error("ProviderImageUnconfirmed");
        }
        if (current === job.grinderImage) endpointImage = "checked";
        else if (current !== undefined) await pauseForImageChange();
      } else outOfTime = true;
    }
    // A unit's parse and CPU check precede a possible write. Leave the slot for the
    // next tick if there is no time for that write or the endpoint image was unreadable.
    if (endpointImage === "defer" || clock.remainingMs() < METER_NEEDS_MS) {
      unread = true;
      return false;
    }
    return true;
  };

  const isCurrent = (slot: SearchSlot) => slot.stage === job.stage && job.status !== "failed"
    && (slot.searchEpoch ?? 0) === (job.searchEpoch ?? 0);
  // Reconstruct the high-water mark for retained pinning state, before polling can
  // remove slots or change stages. New intents advance it durably below.
  const notePinAttempts = () => {
    if (job.stage !== "pinning") return;
    job.pqbNextPinAttempt = Math.max(job.pqbNextPinAttempt ?? 0, job.attempt,
      ...slots.filter(s => s.stage === "pinning").map(s => s.attempt + 1),
      ...(job.completedAttempts ?? []).map(attempt => attempt + 1));
  };
  const holdForReview = async (slot: SearchSlot, candidates: string[], grinderSha256: string) => {
    const sameSlot = (candidate: SearchSlot) => candidate.runpodId === slot.runpodId &&
      candidate.providerSubmission?.requestToken === slot.providerSubmission?.requestToken;
    const markHeld = (state: Job, held: SearchSlot) => {
      applyWithdrawal(state, { type: "review" });
      state.updatedAt = new Date().toISOString();
      held.heldForReview = true;
    };
    const evidence: GpuReviewEvidence = {
      stage: slot.stage,
      attempt: slot.attempt,
      runpodId: slot.runpodId!,
      grinderSha256,
      candidates, // checkedOutput bounds the batch and validates each line.
      ...(job.solution ? { solution: structuredClone(job.solution) } : {}),
    };
    const addEvidence = (record: Row) => {
      const previous = record.gpuReviewEvidence as GpuReviewEvidence[] | undefined;
      record.gpuReviewEvidence = [...(previous ?? []), evidence];
    };
    const savedSlot = saved.parallelSlots?.find(sameSlot);
    if (!savedSlot) throw new Error("ReviewSlotMissing");
    markHeld(job, slot);
    markHeld(saved, savedSlot);
    addEvidence(row);
    try {
      await persistSaved();
    } catch (error) {
      if (!(error instanceof Conflict) || clock.remainingMs() < METER_NEEDS_MS) throw error;
      // The owner may have paused while the CPU was checking. Save just the hold on the
      // latest version of the same paid slot, then stop this tick before any stale writes.
      const current = await store.get(row.pk, row.sk);
      const currentJob = current?.job as Job | undefined;
      const currentSlot = currentJob?.parallelSlots?.find(sameSlot);
      if (current && currentJob && currentSlot && !currentSlot.heldForReview) {
        markHeld(currentJob, currentSlot);
        addEvidence(current);
        await store.put({ ...current, version: current.version + 1 }, current.version);
      }
      throw error;
    }
  };
  /**
   * Checks a current chunk's completed output and credits it: a verified hit is applied, an empty
   * finished range counts towards `attempt`. The chunk leaves the slots, except one whose candidates
   * the CPU doesn't accept, which stays, with its provider ID, for the operator review it needs; the
   * job then records `reviewHeld`, which the app never clears.
   */
  const settle = async (slot: SearchSlot, r: ComputeStatus, selected: GrinderDescriptor, vault: PublicVault, completed: Set<number>) => {
    const { output, range: expectedRange } = checkedOutput(r.output, selected, job, slot.attempt, slot.providerSubmission);
    // Every unit of a withdrawal must come from the grinder binary its first completed unit reported.
    if (job.grinderSha256 !== undefined && output.grinderSha256 !== job.grinderSha256)
      throw new Error("GrinderBinaryMismatch");
    // Once the endpoint's image has changed, a chunk drained after it may have run on the new one:
    // its binary is trusted only if it matches one recorded before. Without one, its candidates
    // are still CPU-checked, but an empty range isn't credited and its binary isn't recorded.
    const binaryUnverified = job.grinderSha256 === undefined && job.grinderImageChanged === true;
    job.computeSeconds += (r.executionTime || 0) / 1000;
    // Every candidate is one the worker classed as a full solution, so a candidate the CPU
    // doesn't accept means the worker and the CPU disagree. A CPU check that throws on a
    // candidate counts as not accepting it.
    let checked: Record<string, unknown> | undefined;
    try {
      checked = await cpu({
        ...protocolReferenceInput(vault, job),
        action: "verify",
        candidates: output.candidates,
      });
    } catch (error) {
      if (!output.candidates.length) throw error;
    }
    if (checked?.valid === true) {
      if (!binaryUnverified) job.grinderSha256 = output.grinderSha256;
      remove(slots, slot);
      applyVerifiedHit(job, checked, expectedRange, slot.attempt);
      job.attempt = 0;
      completed.clear();
      return "hit";
    }
    if (output.candidates.length) {
      // Never credited, never resubmitted, and never polled again.
      await holdForReview(slot, output.candidates, output.grinderSha256);
      return "review";
    }
    if (!binaryUnverified) job.grinderSha256 = output.grinderSha256;
    remove(slots, slot);
    if (!binaryUnverified && output.status === "completed" && output.checkpoint === "range-complete") {
      // Chunks finish out of order: `attempt` only moves past contiguous completed ones.
      completed.add(slot.attempt);
      while (completed.has(job.attempt)) {
        completed.delete(job.attempt);
        job.attempt++;
      }
      return "credited";
    }
    return "incomplete";
  };
  // While paused, whatever paused it, the ticks go on until no slot holds a provider ID: the provider
  // deletes a finished job's result 30 minutes after it finishes (RUNPOD_RESULT_RETENTION_MS).
  const holdsJobIds = () => slots.some((slot) => slot.runpodId && !slot.heldForReview);

  // Finished: stop and drop leftover chunks (a later stage no longer needs them).
  // Paused: drain. Each tick stops the running chunks and checks and credits each finished one as an
  // unpaused tick would, sending nothing new; a stopped or superseded chunk is dropped, so resume
  // repeats its range. A verified hit is recorded and the pause stays, unless the hit finishes the
  // search with no review held: the withdrawal then awaits authorization, as it would unpaused. A
  // failed CPU check, now or on an earlier tick, holds the pause with its reason, so resume,
  // authorization and submission are refused until an operator has reviewed it. A pin this
  // deployment doesn't serve, or a submission of unknown outcome, leaves finished chunks unchecked
  // with their provider IDs for the operator, and its ticks end once nothing is running.
  if (job.status === "paused" || terminal) {
    let changed = false;
    const active: string[] = [];
    let verifier: { vault: PublicVault; selected: GrinderDescriptor } | undefined;
    if (!terminal && holdsJobIds() && !unknown()) {
      const vault = (await store.get(pk, `VAULT#${job.vaultId}`))?.vault as PublicVault | undefined;
      try {
        if (!vault || vault.network !== NETWORK_ID || !job.solver) throw new Error("SolverNotServed");
        const selected = assertSolverPin(job.solver, vault);
        assertSolverRuntime(selected);
        verifier = { vault, selected };
      } catch {
        verifier = undefined;
      }
    }
    if (verifier) notePinAttempts();
    const completed = new Set(job.completedAttempts ?? []);
    const polled = await poll(slots.filter((slot) => slot.runpodId && !slot.heldForReview));
    let failed: { error: unknown } | undefined;
    try {
      for (const slot of polled.order) {
        const r = await polled.observe(slot);
        if (!r) continue;
        // A cancellation acknowledgement is not terminal: keep polling the ID.
        if (ACTIVE.includes(r.status)) active.push(slot.runpodId!);
        else if (terminal) {
          remove(slots, slot);
          changed = true;
        } else if (verifier) {
          if (!isCurrent(slot) || r.status !== "COMPLETED") {
            changed = true;
            remove(slots, slot);
            continue;
          }
          if (!(await readyToSettle())) continue;
          changed = true;
          const found = await settle(slot, r, verifier.selected, verifier.vault, completed);
          if (found === "hit") applyWithdrawal(job, { type: "paused_hit" });
        }
      }
    } catch (error) {
      failed = { error };
    }
    // The chunks seen running before a failed status read are still stopped.
    const cancelled = await cancelAfterPoll(failed, active, (id) => provider.cancel(id), clock);
    if (cancelled.rateLimited) rateLimited = true;
    unavailable ??= cancelled.unavailable;
    if (cancelled.cutShort) outOfTime = true;
    if (verifier) {
      job.completedAttempts = [...completed].sort((a, b) => a - b);
      applyWithdrawal(job, { type: "show_review" });
    }
    if (changed) {
      job.updatedAt = new Date().toISOString();
      await persist();
    }
    const pending = verifier ? holdsJobIds() : active.length > 0;
    trackOutage();
    // Chunks not read this tick are read on the next.
    return pending || unread
      ? next(false, rateLimited ? RATE_LIMIT_WAIT_SECONDS : unavailable ? PROVIDER_UNAVAILABLE_WAIT_SECONDS : 5)
      : { ...event, done: true };
  }

  const vaultRow = await store.get(pk, `VAULT#${job.vaultId}`);
  if (!vaultRow) throw new Error("VaultNotFound");
  const vault = vaultRow.vault as PublicVault;
  if (vault.network !== NETWORK_ID) throw new Error("VaultNetworkMismatch");
  // The network check gets only the time the tick's first read leaves it, so polling still happens.
  // Skipped for lack of time, the tick polls and sends nothing new.
  const pollable = slots.some(slot => Boolean(slot.runpodId));
  const networkMs = Math.min(NETWORK_CHECK_MS, clock.remainingMs() - (pollable ? READ_NEEDS_MS : CONFIG_READ_NEEDS_MS));
  const networkChecked = networkMs >= NETWORK_CHECK_MIN_MS;
  if (!networkChecked) outOfTime = true;
  if (networkChecked) {
    // The pause it saves on a last failure is recorded with that failure's count, so a retry of a
    // tick whose pause was refused still pauses on the next failed check.
    const savePause = async () => {
      progress.chainReadFailures = (event.chainReadFailures ?? 0) + 1;
      await persist();
    };
    const networkWait = await checkSearchNetwork(event, job, savePause,
      pollable, job.status === "searching" && unknown(), AbortSignal.timeout(networkMs));
    if (networkWait) {
      progress.chainWait = true;
      return networkWait;
    }
    event = { ...event, chainReadFailures: 0 };
    progress.chainReadFailures = 0;
  }
  // A slot saved before a POST that never recorded its ID: never replay it, whatever else
  // would pause the withdrawal.
  if (unknown()) {
    applyWithdrawal(job, { type: "unknown_submission" });
    await persist();
    // The paused ticks after stop its other chunks in flight.
    return holdsJobIds() ? next(false) : { ...event, done: true };
  }
  // A pin that doesn't match its release or vault is an error. One that names a release this
  // deployment no longer registers or searches, or no pin at all, pauses the withdrawal with
  // nothing submitted; its chunks in flight are polled and cancelled by the paused ticks after.
  let selected: GrinderDescriptor;
  try {
    if (!job.solver) throw new Error("SolverPinRequired");
    const pinned = assertSolverPin(job.solver, vault);
    assertSolverRuntime(pinned);
    selected = pinned;
  } catch (error) {
    if (error instanceof Error && ["SolverReleaseMismatch", "SolverVaultProtocolMismatch", "SolverVaultMismatch"].includes(error.message))
      throw error;
    applyWithdrawal(job, { type: "solver_not_served" });
    await persist();
    return slots.some((slot) => slot.runpodId) ? next(false) : { ...event, done: true };
  }
  notePinAttempts();
  const referenceInput = () => protocolReferenceInput(vault, job);

  // An explicit resume allows each chunk it found in flight to be repeated once if it turns
  // out to have stopped, however many ticks that takes. Chunks sent later never inherit it.
  if (job.retryRequested) {
    for (const s of slots) s.retryOnStop = true;
    delete job.retryRequested;
  }
  // Poll every chunk. A result is credited only after its output and CPU checks.
  let stop: { stage: string; error: string } | undefined;
  const completed = new Set(job.completedAttempts ?? []);
  const polled = await poll(slots.filter((slot) => slot.runpodId));
  // Chunks seen running while still current: a verified hit later in this tick supersedes them.
  const running = new Set<SearchSlot>();
  // Superseded chunks seen running: stopped after the poll, never credited.
  const superseded: SearchSlot[] = [];
  let failed: { error: unknown } | undefined;
  try {
    for (const slot of polled.order) {
      const r = await polled.observe(slot);
      if (!r) continue;
      if (!isCurrent(slot)) {
        // Superseded by a verified hit or a failed job: stop it, never credit it.
        if (ACTIVE.includes(r.status)) superseded.push(slot);
        else remove(slots, slot);
        continue;
      }
      if (ACTIVE.includes(r.status)) running.add(slot);
      if (STOPPED.includes(r.status)) {
        remove(slots, slot);
        if (!slot.retryOnStop)
          stop ??= { stage: slot.stage, error: COMPUTE_INTERRUPTED };
        continue;
      }
      if (r.status !== "COMPLETED") continue;
      if (!(await readyToSettle())) continue;
      const found = await settle(slot, r, selected, vault, completed);
      if (found === "hit") applyWithdrawal(job, { type: "search_hit" });
      // A chunk held for review stays with its provider ID; the job's reviewHeld pauses it below.
      else if (found === "incomplete" && !slot.retryOnStop)
        stop ??= { stage: slot.stage, error: INCOMPLETE_UNIT };
    }
  } catch (error) {
    failed = { error };
  }
  // A hit in this tick also supersedes the chunks seen running before it. Each stays a slot until
  // it is seen stopped, so one not cancelled this tick, for lack of time, is cancelled on the next.
  if (!failed) for (const slot of running) if (slots.includes(slot) && !isCurrent(slot)) superseded.push(slot);
  const cancelled = await cancelAfterPoll(failed, superseded.map((slot) => slot.runpodId!), (id) => provider.cancel(id), clock);
  if (cancelled.rateLimited) rateLimited = true;
  unavailable ??= cancelled.unavailable;
  if (cancelled.cutShort) outOfTime = true;
  job.completedAttempts = [...completed].sort((a, b) => a - b);
  // A held review, from this tick or an earlier one, outranks any other reason and any hit: the
  // withdrawal stays paused, even with its search finished, until an operator has reviewed it.
  // A reason in a stage that a verified hit has already finished no longer matters.
  applyWithdrawal(job, { type: "after_search", stop });

  // Fill free GPUs with the lowest chunks not yet done or running. Superseded chunks
  // still occupy a GPU until they stop, so they count against workersMax. A rate-limited
  // status read means no new work this tick, as does a provider that left a read or a cancellation
  // unanswered, and so does a tick right after one the coordinator retried for a store Conflict
  // (server/coordinator.ts) or the workflow restarted: it may not have seen a hit that tick found.
  let endpointFull = false;
  if (event.afterConflict) progress.fillSuppressed = true;
  if (acceptsNewGpuWork(job.status) && !rateLimited && !unavailable && endpointImage !== "defer" && networkChecked &&
    !event.afterConflict) {
    const assigned = new Set(
      slots.filter((s) => s.stage === job.stage && (s.searchEpoch ?? 0) === (job.searchEpoch ?? 0)).map((s) => s.attempt),
    );
    let attempt = job.attempt;
    let parameters: ReturnType<typeof parseParameters> | undefined;
    // Nothing is sent unless the provider's configuration, this withdrawal's price and cap, and its
    // grinder image are confirmed. The configuration is read once, when the tick first has a chunk
    // to send, and serves the price check and every submission of the tick.
    let confirmation: ProviderConfirmation | undefined;
    let usdPerHour = job.gpuUsdPerHour, priceReadAt = job.gpuPriceReadAt;
    let capSeconds = 0;
    // The health check bounds work Runpod already sees. Shared admission also counts
    // committed submissions whose POSTs may not appear in that snapshot yet.
    let endpointRoom = 0;
    while (slots.length < (confirmation?.parallelism ?? gpuSpendLimits.workersMax)) {
      if (clock.remainingMs() < POST_NEEDS_MS) {
        if (!confirmation) outOfTime = true;
        break;
      }
      while (assigned.has(attempt) || completed.has(attempt)) attempt++;
      try {
        workRange(job.stage, attempt);
      } catch {
        if (job.stage !== "pinning" && assigned.size === 0) {
          // A superseded chunk can still be draining after the current round ends.
          if (slots.length > 0) break;
          job.searchEpoch = (job.searchEpoch ?? 0) + 1;
          job.stage = "pinning";
          job.attempt = job.pqbNextPinAttempt!;
          delete job.solution;
          delete job.parameterHashes;
          job.completedAttempts = [];
          completed.clear();
          applyWithdrawal(job, { type: "queued" });
          break;
        }
        if (assigned.size === 0) applyWithdrawal(job, { type: "range_exhausted" });
        break;
      }
      if (!confirmation) {
        if (clock.remainingMs() < CONFIG_READ_NEEDS_MS) {
          outOfTime = true;
          break;
        }
        try {
          const [read, health] = await Promise.allSettled([provider.confirm(), provider.health()]);
          const failures = [read, health].flatMap((r) => r.status === "rejected" ? [r.reason] : []);
          if (failures.some((failure) => failure instanceof ProviderRateLimited)) throw new ProviderRateLimited();
          if (read.status === "rejected") throw read.reason;
          if (health.status === "rejected") throw health.reason;
          answered = true;
          confirmation = read.value;
          if (!Number.isInteger(confirmation.parallelism) || confirmation.parallelism < 1 ||
            confirmation.parallelism > gpuSpendLimits.workersMax)
            throw new Error("ProviderLimitsUnconfirmed");
          endpointRoom = confirmation.parallelism - endpointJobs(health.value);
          // Every slot the endpoint allows is taken: nothing to price or check this tick.
          if (slots.length >= confirmation.parallelism) break;
          if (usdPerHour === undefined) {
            usdPerHour = assertGpuPrice(confirmation.usdPerHour);
            priceReadAt = new Date().toISOString();
          }
        } catch (error) {
          // The provider asked for fewer requests: nothing is wrong, read again next tick.
          if (error instanceof ProviderRateLimited) {
            rateLimited = true;
            break;
          }
          // No answer this time: the withdrawal stays as it is and the next tick reads again, until the
          // outage has lasted too long.
          if (error instanceof ProviderUnavailable && !outageOver) {
            unavailable = error;
            break;
          }
          // Chunks already running are drained by the paused ticks after.
          applyWithdrawal(job, { type: "provider_unconfirmed" });
          break;
        }
        try {
          // The cap is frozen with the price at the first paid submission: a later change of
          // maxJobUsd doesn't move it. Only an audited operator raise (server/raise-gpu-cap.ts) does.
          capSeconds = job.gpuUsdPerHour === undefined
            ? jobGpuSecondsCap(usdPerHour!)
            : frozenGpuSecondsCap({
              gpuUsdPerHour: job.gpuUsdPerHour,
              gpuCapSeconds: job.gpuCapSeconds,
              gpuCapRaisedUsd: job.gpuCapRaisedUsd,
            });
        } catch (error) {
          applyWithdrawal(job, {
            type: "gpu_limit",
            message: error instanceof Error ? error.message : "GPU-time accounting invalid.",
          });
          break;
        }
        // The grinder image is frozen at the first paid submission.
        if (job.grinderImage !== undefined && job.grinderImage !== confirmation.image) {
          applyWithdrawal(job, { type: "grinder_image", unknownNow: false });
          break;
        }
      }
      if (endpointRoom <= 0) {
        endpointFull = true;
        break;
      }
      let reservation: number;
      try {
        reservation = nextGpuReservation(job);
        if (reservation > capSeconds)
          throw new Error(
            "GPU-time budget reached. Further GPU work needs a reviewed budget change.",
          );
      } catch (error) {
        // Let running chunks finish; pause once nothing else is in flight.
        if (slots.length === 0) {
          applyWithdrawal(job, {
            type: "gpu_limit",
            message: error instanceof Error ? error.message : "GPU-time accounting invalid.",
          });
        }
        break;
      }
      // The owner's daily budget, when set, only adds a refusal; the per-job cap above still applies.
      // A bad setting or record pauses; a store failure is left to the workflow's retries. One date
      // serves both daily charges of this submission.
      const chargeDay = new Date();
      let ownerCharge: Awaited<ReturnType<typeof ownerGpuCharge>>;
      try {
        ownerCharge = await ownerGpuCharge(store, event.owner, chargeDay);
      } catch (error) {
        if (!(error instanceof OwnerLimitsInvalid || error instanceof GpuAccountingInvalid)) throw error;
        if (slots.length === 0) applyWithdrawal(job, { type: "gpu_limit", message: error.message });
        break;
      }
      if (ownerCharge === undefined) {
        // Today's owner budget is used up: let running chunks finish, then pause until the owner resumes.
        if (slots.length === 0) applyWithdrawal(job, { type: "owner_gpu_budget", message: OWNER_GPU_BUDGET_REACHED });
        break;
      }
      if (!parameters) {
        parameters = parseParameters(await cpu({ ...referenceInput(), action: "export" }));
        const key = JSON.stringify([job.searchEpoch ?? 0, job.stage, job.solution]);
        if (job.parameterHashes?.[key] && job.parameterHashes[key] !== parameters.problemSha256)
          throw new Error("SolverParametersChanged");
        job.parameterHashes = { ...job.parameterHashes, [key]: parameters.problemSha256 };
      }
      let submit: PreparedRun;
      try {
        deployedSolver(selected.id);
        assertPaidSolverContract(selected);
        // The deployment's image is built from the commit of the release it serves.
        if (process.env.QSB_GRINDER_COMMIT !== selected.grinderCommit) throw new Error("GrinderCommitMismatch");
        submit = await provider.prepareRun(workerRequest(selected, job, attempt, parameters), confirmation);
      } catch {
        applyWithdrawal(job, { type: "solver_unconfirmed" });
        break;
      }
      // Preparation can be slow: nothing is reserved or sent unless the tick still has time for
      // the reservation, the POST and the save of its ID.
      if (clock.remainingMs() < POST_NEEDS_MS) break;
      // The slot and its shared endpoint claim commit with the price, cap, image, nonrefundable
      // reservation, and optional owner's charge, before the paid POST.
      const slot: SearchSlot = {
        stage: job.stage as SearchSlot["stage"],
        attempt,
        searchEpoch: job.searchEpoch ?? 0,
        providerSubmission: submit.identity,
        submissionStartedAt: new Date().toISOString(),
      };
      const claim = await endpointClaim(store, submit.identity, confirmation.parallelism, slot.submissionStartedAt);
      if (!claim) {
        endpointFull = true;
        break;
      }
      // The deployment's daily GPU cap, when set, is charged in the same transaction. A full day
      // waits like a full endpoint; a bad setting or record pauses, like the per-job cap. A store
      // failure is left to the workflow's retries.
      let dayCharge: Awaited<ReturnType<typeof deploymentGpuCharge>>;
      try {
        dayCharge = await deploymentGpuCharge(store, chargeDay);
      } catch (error) {
        if (!(error instanceof OwnerLimitsInvalid || error instanceof GpuAccountingInvalid)) throw error;
        if (slots.length === 0) applyWithdrawal(job, { type: "gpu_limit", message: error.message });
        break;
      }
      if (dayCharge === undefined) {
        console.warn(JSON.stringify({ deploymentGpuBudget: "day_full" }));
        endpointFull = true;
        break;
      }
      if (clock.remainingMs() < POST_NEEDS_MS) break;
      const image = confirmation.image;
      const reserved = await saveGpuReservation(
        store,
        row,
        version,
        job,
        (next) => {
          next.gpuBudgetReservedSeconds = reservation;
          next.gpuSubmissions = (next.gpuSubmissions ?? 0) + 1;
          applyWithdrawal(next, { type: "searching" });
          next.computeProvider = COMPUTE_PROVIDER;
          next.gpuUsdPerHour = usdPerHour;
          next.gpuPriceReadAt = priceReadAt;
          next.gpuCapSeconds = capSeconds;
          next.grinderImage = image;
          next.parallelSlots!.push(slot);
          if (slot.stage === "pinning")
            next.pqbNextPinAttempt = Math.max(next.pqbNextPinAttempt ?? 0, slot.attempt + 1);
          delete next.oneSubmissionAllowed;
        },
        [claim, ...(dayCharge ? [dayCharge] : []), ...(ownerCharge ? [ownerCharge] : [])],
      ).then(() => true, (error: unknown) => {
        // Another withdrawal wrote a shared row first: wait, and check again on the next tick.
        if (error instanceof EndpointAdmissionChanged) return false;
        throw error;
      });
      if (!reserved) {
        endpointFull = true;
        break;
      }
      version += 1;
      saved = structuredClone(job);
      assigned.add(attempt);
      endpointRoom -= 1;
      // The reservation's writes may have taken the client's retries. Without time left for the
      // POST, its save and the tick's end, nothing is sent: the slot stays without a provider ID,
      // which the next tick pauses as an unknown submission for an operator. Identifiers only.
      if (clock.remainingMs() < SEND_NEEDS_MS) {
        console.error(JSON.stringify({ runpod: "submission_not_sent", requestToken: submit.identity.requestToken }));
        break;
      }
      progress.postStarted = true;
      let result: { id: string };
      try {
        result = await submit();
      } catch (error) {
        // Refused or unknown, it is never sent again. The slot stays without a provider ID, and the
        // next tick pauses the withdrawal for reconciliation and stops its other chunks.
        console.error(JSON.stringify({ runpod: "submission_unconfirmed",
          error: error instanceof Error ? error.message : "Error", requestToken: submit.identity.requestToken }));
        break;
      }
      slot.runpodId = result.id;
      await persist();
    }
  }
  job.updatedAt = new Date().toISOString();
  await persist();
  trackOutage();
  const draining = slots.length > 0;
  // A pause with chunks still in flight is drained by the paused ticks after (see above).
  const status = readStatus(job);
  const done =
    (status === "paused" && !holdsJobIds()) ||
    ((status === "failed" || status === "awaiting_authorization") && !draining);
  return done
    ? { ...event, done: true, polls: (event.polls || 0) + 1 }
    : next(false, rateLimited ? RATE_LIMIT_WAIT_SECONDS
      : unavailable ? PROVIDER_UNAVAILABLE_WAIT_SECONDS : endpointFull ? ENDPOINT_FULL_WAIT_SECONDS
      : status === "queued" && !draining ? 0 : 5);
}

/** The endpoint's queued and running jobs, refused (ProviderHealthUnavailable) unless counts. */
function endpointJobs(health: ProviderHealth): number {
  const { inQueue, inProgress } = health?.jobs ?? {};
  if (![inQueue, inProgress].every((n) => Number.isSafeInteger(n) && (n as number) >= 0))
    throw new Error("ProviderHealthUnavailable");
  return inQueue + inProgress;
}
