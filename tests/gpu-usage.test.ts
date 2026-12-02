import { describe, expect, it } from "vitest";
import { meterChunk } from "../server/gpu-usage";
import type { ComputeStatus } from "../server/compute";
import type { Job, SearchSlot } from "../src/lib/model";

const meter = (status: ComputeStatus["status"], timing?: ComputeStatus["timing"], extra: Partial<ComputeStatus> = {}) => {
  const job = {} as Job;
  const slot = {} as SearchSlot;
  const changed = meterChunk(job, slot, { id: "c", status, ...(timing ? { timing } : {}), ...extra });
  return { changed, usage: job.usage, metered: slot.metered };
};

describe("meterChunk", () => {
  it("meters the provider's queue and execution times", () => {
    expect(meter("COMPLETED", { delayMs: 10, executionMs: 60 })).toEqual({
      changed: true, usage: { chunks: 1, failed: 0, runMs: 60, queueMs: 10, unmeasured: 0 }, metered: true,
    });
    // A chunk taken at once, or one that ran for no measurable time, is still measured.
    expect(meter("COMPLETED", { delayMs: 0, executionMs: 0 }).usage).toEqual({
      chunks: 1, failed: 0, runMs: 0, queueMs: 0, unmeasured: 0,
    });
    for (const status of ["FAILED", "CANCELLED", "TIMED_OUT"] as const)
      expect(meter(status, { delayMs: 10, executionMs: 60 }).usage).toEqual({
        chunks: 1, failed: 1, runMs: 60, queueMs: 10, unmeasured: 0,
      });
  });

  it("takes run and queue time independently, and flags a chunk missing either", () => {
    // Queue time is known even though the execution time is missing.
    expect(meter("FAILED", { delayMs: 10 }).usage).toEqual({
      chunks: 1, failed: 1, runMs: 0, queueMs: 10, unmeasured: 1,
    });
    // Execution time is known even though the queue time is missing.
    expect(meter("FAILED", { executionMs: 60 }).usage).toEqual({
      chunks: 1, failed: 1, runMs: 60, queueMs: 0, unmeasured: 1,
    });
    expect(meter("COMPLETED", {}).usage).toEqual({ chunks: 1, failed: 0, runMs: 0, queueMs: 0, unmeasured: 1 });
    expect(meter("COMPLETED").usage).toEqual({ chunks: 1, failed: 0, runMs: 0, queueMs: 0, unmeasured: 1 });
    // The status's own executionTime isn't the metered time.
    expect(meter("COMPLETED", undefined, { executionTime: 5000 }).usage).toEqual({
      chunks: 1, failed: 0, runMs: 0, queueMs: 0, unmeasured: 1,
    });
  });

  it("counts an expired chunk as failed and unmeasured", () => {
    expect(meter("TIMED_OUT", undefined, { expired: true })).toEqual({
      changed: true, usage: { chunks: 1, failed: 1, runMs: 0, queueMs: 0, unmeasured: 1 }, metered: true,
    });
  });

  it("ignores running chunks and chunks already metered", () => {
    for (const status of ["IN_QUEUE", "IN_PROGRESS"] as const)
      expect(meter(status, { delayMs: 10, executionMs: 60 })).toEqual({
        changed: false, usage: undefined, metered: undefined,
      });
    const job = {} as Job;
    const slot = { metered: true } as SearchSlot;
    expect(meterChunk(job, slot, { id: "c", status: "COMPLETED", timing: { delayMs: 1, executionMs: 2 } })).toBe(false);
    expect(job.usage).toBeUndefined();
  });

  it("never counts a chunk twice, and adds chunks up on one job", () => {
    const job = {} as Job;
    const first = {} as SearchSlot, second = {} as SearchSlot;
    expect(meterChunk(job, first, { id: "a", status: "COMPLETED", timing: { delayMs: 5, executionMs: 100 } })).toBe(true);
    expect(meterChunk(job, first, { id: "a", status: "COMPLETED", timing: { delayMs: 5, executionMs: 100 } })).toBe(false);
    expect(meterChunk(job, second, { id: "b", status: "TIMED_OUT", expired: true })).toBe(true);
    expect(meterChunk(job, second, { id: "b", status: "TIMED_OUT", expired: true })).toBe(false);
    expect(job.usage).toEqual({ chunks: 2, failed: 1, runMs: 100, queueMs: 5, unmeasured: 1 });
  });
});
