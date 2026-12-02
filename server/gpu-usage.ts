import type { Job, JobUsage, SearchSlot } from "../src/lib/model";
import type { ComputeStatus } from "./compute";

const FINISHED: ComputeStatus["status"][] = ["COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"];

/**
 * Add a finished chunk's provider-reported time to the job's `usage`, once: the slot is marked,
 * so a chunk kept for operator review, or observed again by a later tick, isn't counted twice.
 * Returns whether it changed the job. Measurement only: it never decides what is submitted,
 * credited or cancelled, so a chunk without usable times is counted as unmeasured, not refused.
 *
 * Execution time and queue time are taken independently, as the provider reported them. A chunk
 * is unmeasured when either is missing; whatever it does have still counts. An expired chunk has
 * neither.
 */
export function meterChunk(job: Job, slot: SearchSlot, result: ComputeStatus): boolean {
  if (slot.metered || !FINISHED.includes(result.status)) return false;
  const usage: JobUsage = (job.usage ??= { chunks: 0, failed: 0, runMs: 0, queueMs: 0, unmeasured: 0 });
  usage.chunks += 1;
  if (result.status !== "COMPLETED") usage.failed += 1;
  const { delayMs, executionMs } = result.timing ?? {};
  if (executionMs !== undefined) usage.runMs += executionMs;
  if (delayMs !== undefined) usage.queueMs += delayMs;
  if (executionMs === undefined || delayMs === undefined) usage.unmeasured += 1;
  slot.metered = true;
  return true;
}
