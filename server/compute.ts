import type { ProviderSubmissionIdentity } from "../src/lib/model";

export type ComputeStatus = {
  id: string;
  status:
    | "IN_QUEUE"
    | "IN_PROGRESS"
    | "COMPLETED"
    | "FAILED"
    | "CANCELLED"
    | "TIMED_OUT";
  /** Milliseconds the provider reports the job executed. */
  executionTime?: number;
  output?: unknown;
  /** A finished chunk's provider times, for metering (server/gpu-usage.ts). */
  timing?: ChunkTiming;
  /** The provider no longer holds the job or its result: it stopped and what it found is lost. */
  expired?: true;
};
/** Milliseconds the provider reports a job waited for a worker and then executed. */
export type ChunkTiming = { delayMs?: number; executionMs?: number };
/**
 * A job the provider reports as completed whose output couldn't be read or bound to its request.
 * It keeps the original error's message and name, and carries the finished status with its
 * provider times, so the chunk's GPU time can still be metered before the error stops the tick.
 */
export class UnreadableOutput extends Error {
  constructor(readonly finished: ComputeStatus, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (cause instanceof Error) this.name = cause.name;
  }
}
/** One chunk's public worker input, with the digest that binds its result to it. */
export type WorkerRequest = {
  input: { requestToken: string } & Record<string, unknown>;
  inputSha256: string;
};
/** A checked, not yet sent paid request. Calling it sends it, once. */
export type PreparedRun = (() => Promise<{ id: string }>) & {
  identity: ProviderSubmissionIdentity;
};
/** The provider refused a read for its rate limit: wait and read again on a later tick. Nothing was sent. */
export class ProviderRateLimited extends Error {
  constructor() {
    super("ProviderRateLimited");
    this.name = "ProviderRateLimited";
  }
}
/**
 * The provider no longer knows a job that may still be queued, running or holding its result: its
 * request hasn't settled (server/runpod.ts). It decides nothing about the job: the caller reads it
 * again later, and a read once the request has settled reports it expired. The message is
 * "ProviderJobUnknown", as for a job the provider doesn't know at an unusable submission time.
 */
export class ProviderJobPending extends Error {
  constructor() {
    super("ProviderJobUnknown");
    this.name = "ProviderJobPending";
  }
}
/**
 * The provider didn't answer a read or a cancellation this time: the request failed or timed out, or
 * the provider, or the store of its API key, reported a temporary failure. It decides nothing: the
 * caller asks again on a later tick. Never the outcome of a paid submission.
 */
export class ProviderUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderUnavailable";
  }
}
/** The endpoint's queued and running jobs, as its health read reports them. */
export type ProviderHealth = { jobs: { inQueue: number; inProgress: number } };
/**
 * The provider's configuration as one read confirmed it. A tick reads it at most once and uses
 * it for its price check and every submission it prepares.
 */
export type ProviderConfirmation = {
  /** Slots the configuration allows, never above the deployment's cap. */
  parallelism: number;
  /** The provider's hourly USD price of its one GPU type, as read; checked by the caller before use. */
  usdPerHour: unknown;
  /** The worker image the endpoint runs: the deployment's, by digest. */
  image: string;
};
export interface ComputeProvider {
  /**
   * Reads and checks the provider's configuration. Throws ProviderRateLimited or
   * ProviderUnavailable when the caller should read again later, and any other error when the
   * configuration is unconfirmed.
   */
  confirm(): Promise<ProviderConfirmation>;
  /** Reads the endpoint's currently configured image before crediting a completed unit. */
  endpointImage(): Promise<string>;
  /**
   * The endpoint's job counts now, over every withdrawal it serves. Throws ProviderRateLimited
   * or ProviderUnavailable when the caller should read again later.
   */
  health(): Promise<ProviderHealth>;
  /** Returns the request ready to send under a confirmation this provider made. Sends and reads nothing. */
  prepareRun(request: WorkerRequest, confirmation: ProviderConfirmation): Promise<PreparedRun>;
  /** `submittedAt` is when the request's intent was saved; it decides whether a missing job has expired. */
  status(
    id: string,
    identity: ProviderSubmissionIdentity | undefined,
    submittedAt?: string,
  ): Promise<ComputeStatus>;
  cancel(id: string): Promise<unknown>;
}
