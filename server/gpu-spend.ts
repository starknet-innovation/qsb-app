import { z } from "zod";
import raw from "./gpu-spend.json";

/** The reviewed ceilings of the bundled limits. A change to one is a change to the schema, reviewed with it. */
export const GPU_WORKERS_CEILING = 30;
export const MAX_EXECUTION_TIMEOUT_MS = 420000;
export const MAX_JOB_USD_CEILING = 100;
export const MAX_RAISED_JOB_USD_CEILING = 300;

/** Bundled GPU spend limits, reviewed before deployment. */
export const gpuSpendSchema = z
  .object({
    /** GPUs one withdrawal may use at once, and the most workers the endpoint may scale to. */
    workersMax: z.number().int().min(1).max(GPU_WORKERS_CEILING),
    workersMin: z.literal(0),
    /** One chunk's provider execution timeout. A round unit grinds for this less a minute
     * (server/pqb-search.ts), and the worker accepts at most 360 grind seconds
     * (MAX_GRIND_SECONDS in worker/gpu/handler.py). */
    executionTimeoutMs: z.number().int().positive().max(MAX_EXECUTION_TIMEOUT_MS),
    /** The most seconds a worker may wait for another job before it scales down (the endpoint's
     * `workers.idleTimeout`). Runpod bills that wait; each submission reserves it. */
    maxIdleSeconds: z.number().int().min(1).max(60),
    /** The most seconds a worker may take to start (the endpoint's `workers.initTimeout`): image
     * pull and the worker's self-test. Runpod bills it; each submission reserves it, for the cold
     * start that may run it. */
    maxInitSeconds: z.number().int().min(60).max(600),
    /** The most one withdrawal may reserve, in USD of GPU worker time at its frozen price. */
    maxJobUsd: z.number().positive().max(MAX_JOB_USD_CEILING),
    /** The lowest hourly GPU price a withdrawal may freeze. A lower live price is refused, so a wrong price
     * can never buy more than maxJobUsd / minUsdPerGpuHour hours. */
    minUsdPerGpuHour: z.number().positive(),
    /** The most an audited operator raise (server/raise-gpu-cap.ts) may set one paused
     * withdrawal's cap to, in USD of GPU worker time at its frozen price. */
    maxRaisedJobUsd: z.number().positive().max(MAX_RAISED_JOB_USD_CEILING),
  })
  .strict()
  .refine((limits) => limits.maxRaisedJobUsd >= limits.maxJobUsd, {
    message: "maxRaisedJobUsd must be at least maxJobUsd",
    path: ["maxRaisedJobUsd"],
  });

export const gpuSpendLimits = gpuSpendSchema.parse(raw);

/**
 * What each paid submission reserves: the start-up of a worker that may cold-start for it, its
 * execution timeout and the idle wait of the worker after it.
 */
export const SUBMISSION_RESERVATION_SECONDS =
  gpuSpendLimits.maxInitSeconds + Math.ceil(gpuSpendLimits.executionTimeoutMs / 1000) + gpuSpendLimits.maxIdleSeconds;

/** A provider's hourly GPU price as a withdrawal may freeze it: a finite number no lower than minUsdPerGpuHour. */
export function assertGpuPrice(usdPerHour: unknown): number {
  if (typeof usdPerHour !== "number" || !Number.isFinite(usdPerHour) || usdPerHour < gpuSpendLimits.minUsdPerGpuHour)
    throw new Error("GpuPriceUnconfirmed");
  return usdPerHour;
}

/** The GPU seconds `maxJobUsd` buys at a withdrawal's frozen hourly price. */
export function jobGpuSecondsCap(usdPerHour: number, maxJobUsd = gpuSpendLimits.maxJobUsd): number {
  const cap = Math.floor((maxJobUsd / assertGpuPrice(usdPerHour)) * 3600);
  if (!Number.isSafeInteger(cap) || cap < 0) throw new Error("GpuPriceUnconfirmed");
  return cap;
}

/**
 * A withdrawal's cap as frozen on the job with its price at its first reservation. A price is
 * always frozen with its cap, and the cap must be one some reviewed maxJobUsd could have bought
 * at that price, or, after an audited operator raise, one the raised USD amount recorded with it
 * (`gpuCapRaisedUsd`, at most the reviewed raise ceiling) buys at that price.
 */
export function frozenGpuSecondsCap(job: { gpuUsdPerHour: number; gpuCapSeconds?: number; gpuCapRaisedUsd?: number }): number {
  const invalid = () => new Error("GPU-time accounting invalid; reconcile before resuming.");
  let usd = MAX_JOB_USD_CEILING;
  if (job.gpuCapRaisedUsd !== undefined) {
    const raised: unknown = job.gpuCapRaisedUsd;
    if (typeof raised !== "number" || !Number.isFinite(raised) || raised <= 0 || raised > MAX_RAISED_JOB_USD_CEILING)
      throw invalid();
    usd = raised;
  }
  const ceiling = jobGpuSecondsCap(job.gpuUsdPerHour, usd);
  if (job.gpuCapSeconds === undefined || !Number.isSafeInteger(job.gpuCapSeconds) || job.gpuCapSeconds < 0 || job.gpuCapSeconds > ceiling)
    throw invalid();
  return job.gpuCapSeconds;
}

/**
 * The job's reservation after one more paid submission. Retain worst-case reservations
 * permanently: failure, short execution, retries and stage changes never refund them.
 * computeSeconds is telemetry, not a ledger. Legacy counted
 * submissions used a 900-second timeout; never undercharge them.
 */
export function nextGpuReservation(job: {
  gpuBudgetReservedSeconds?: number;
  gpuSubmissions?: number;
  computeSeconds: number;
}): number {
  const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!Number.isFinite(job.computeSeconds) || job.computeSeconds < 0)
    throw new Error("GPU-time accounting invalid; reconcile before resuming.");
  let reserved = job.gpuBudgetReservedSeconds;
  if (reserved === undefined) {
    if (job.gpuSubmissions !== undefined && nonnegative(job.gpuSubmissions)) {
      reserved = job.gpuSubmissions * 900;
    } else
      throw new Error(
        "GPU-time accounting unavailable; reconcile before resuming.",
      );
  }
  if (
    !nonnegative(reserved) ||
    (job.gpuSubmissions !== undefined && !nonnegative(job.gpuSubmissions))
  )
    throw new Error("GPU-time accounting invalid; reconcile before resuming.");
  const total = Math.max(reserved, Math.ceil(job.computeSeconds)) + SUBMISSION_RESERVATION_SECONDS;
  if (!nonnegative(total))
    throw new Error("GPU-time accounting overflow; reconcile before resuming.");
  return total;
}
