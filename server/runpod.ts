import { z } from "zod";
import { COMPUTE_PROVIDER, type ProviderSubmissionIdentity } from "../src/lib/model";
import {
  ProviderJobPending,
  ProviderRateLimited,
  ProviderUnavailable,
  UnreadableOutput,
  type ChunkTiming,
  type ComputeProvider,
  type ComputeStatus,
  type PreparedRun,
  type ProviderConfirmation,
  type WorkerRequest,
} from "./compute";
import { gpuSpendLimits, MAX_EXECUTION_TIMEOUT_MS } from "./gpu-spend";
import grinderIdentifiers from "./grinder-identifiers.json";

/** The only GPU type the endpoint may run, by Runpod's GPU type ID. */
export const RUNPOD_GPU_TYPE = "NVIDIA GeForce RTX 4090";
/** How long a queued job may wait for a worker before Runpod deletes it. */
const QUEUE_ALLOWANCE_MS = 30 * 60_000;
/**
 * `policy.ttl` of every job: Runpod deletes a job this long after its submission, whatever its
 * state. It bounds how long a request whose POST outcome is unknown can still start.
 */
export const RUNPOD_JOB_TTL_MS = QUEUE_ALLOWANCE_MS + gpuSpendLimits.executionTimeoutMs;
/** Runpod keeps an async job's result this long after it completes, then deletes it. */
export const RUNPOD_RESULT_RETENTION_MS = 30 * 60_000;
const SETTLE_MARGIN_MS = 5 * 60_000;
/**
 * How long after its saved intent a request can neither start nor still be executing: its TTL
 * has passed, and a worker that took it just before runs at most one execution timeout. Both are
 * the values the request was sent with, as its identity records them; a recorded value no
 * deployment could have sent is refused.
 */
export function runpodSettledAfterMs(identity: Pick<ProviderSubmissionIdentity, "executionTimeoutMs" | "ttlMs">): number {
  const valid = (value: unknown, max: number) => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= max;
  if (!valid(identity.executionTimeoutMs, MAX_EXECUTION_TIMEOUT_MS) || !valid(identity.ttlMs, QUEUE_ALLOWANCE_MS + MAX_EXECUTION_TIMEOUT_MS))
    throw new Error("ProviderRequestIdentityInvalid");
  return identity.ttlMs + identity.executionTimeoutMs + SETTLE_MARGIN_MS;
}

/**
 * A response body as text, refused (ComputeOutputTooLarge) once it declares or delivers more than
 * `max` bytes: nothing beyond the cap is read.
 */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= max)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("ComputeOutputTooLarge");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error("ComputeOutputTooLarge");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const JOBS = "https://api.runpod.ai/v2";
const MANAGEMENT = "https://api.runpod.io/v2";
/** The longest one HTTP exchange with Runpod may take. */
export const RUNPOD_REQUEST_TIMEOUT_MS = 20_000;
const MAX_REQUEST_BYTES = 1_000_000;
const MAX_RESPONSE_BYTES = 600_000;
// server/grinder-identifiers.json is the one source of both patterns (Terraform and the plan check read it too).
const ENDPOINT_ID = new RegExp(grinderIdentifiers.endpointIdPattern);
const IMAGE = new RegExp(grinderIdentifiers.grinderImagePattern);
/** Whether `image` is a grinder image reference by digest, as the deployment's QSB_GRINDER_IMAGE must be. */
export const isGrinderImage = (image: string) => IMAGE.test(image);
const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const API_KEY = /^[\x21-\x7e]{16,512}$/;
const STATES = ["IN_QUEUE", "IN_PROGRESS", "COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"] as const;

const endpointSchema = z.object({
  id: z.string(),
  type: z.string(),
  image: z.string(),
  gpu: z.object({
    pools: z.array(z.string()).min(1),
    excludedTypes: z.array(z.string()).optional(),
    count: z.number(),
  }),
  cpu: z.unknown().optional(),
  workers: z.object({
    min: z.number(),
    max: z.number(),
    idleTimeout: z.number().optional(),
    initTimeout: z.number().nullable().optional(),
  }),
  timeout: z.number(),
  // Container overrides and storage: the image's own command and environment are what must run.
  args: z.string().nullable().optional(),
  cmd: z.array(z.string()).nullable().optional(),
  entrypoint: z.array(z.string()).nullable().optional(),
  env: z.record(z.string(), z.unknown()).nullable().optional(),
  registry: z.string().nullable().optional(),
  networkVolumes: z.array(z.string()).nullable().optional(),
  mounts: z.object({
    network: z.array(z.unknown()).nullable().optional(),
    global: z.array(z.unknown()).nullable().optional(),
  }).nullable().optional(),
});
const catalogSchema = z.object({
  gpus: z.array(z.object({
    id: z.string(),
    pool: z.string().nullable(),
    price: z.object({ serverless: z.unknown().optional() }),
  })).min(1),
});
const jobSchema = z.object({
  id: z.string(),
  status: z.string(),
  delayTime: z.unknown().optional(),
  executionTime: z.unknown().optional(),
  output: z.unknown().optional(),
});
const count = z.number().int().nonnegative();
const healthSchema = z.object({
  jobs: z.object({ inQueue: count, inProgress: count, completed: count.optional(), failed: count.optional(), retried: count.optional() }),
  workers: z.record(z.string(), count).optional(),
});

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Reply = { status: number; body: unknown };
/** The error for a reply that isn't the one asked for: ProviderUnavailable for a timeout or a failure on Runpod's side. */
const refusal = (failure: string, ...replies: Reply[]) =>
  replies.some(({ status }) => status === 408 || status >= 500) ? new ProviderUnavailable(failure) : new Error(failure);

function timing(job: z.infer<typeof jobSchema>): ChunkTiming {
  const ms = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  return Object.fromEntries(
    ([["delayMs", ms(job.delayTime)], ["executionMs", ms(job.executionTime)]] as const)
      .filter(([, value]) => value !== undefined),
  );
}

/**
 * A Runpod serverless queue endpoint running the grinder worker image. The API key is read
 * through `readKey` when a request first needs it and is held only by this instance: it is
 * sent as the Authorization header and never appears in an error, a log line or a job row.
 * Reading it counts towards each waiting request's RUNPOD_REQUEST_TIMEOUT_MS: a request whose time
 * runs out first is refused (ProviderCredentialUnavailable) with nothing sent.
 */
export class RunpodServerless implements ComputeProvider {
  private key?: Promise<string>;
  /** Confirmations this instance made: prepareRun accepts no other. */
  private confirmations = new WeakSet<ProviderConfirmation>();
  constructor(
    private endpointId: string,
    private image: string,
    private readKey: () => Promise<string | undefined>,
    private fetcher: Fetch = fetch,
    private now: () => number = Date.now,
  ) {
    if (!ENDPOINT_ID.test(endpointId) || !isGrinderImage(image))
      throw new Error("ComputeConfigurationRequired");
  }

  /**
   * The bearer header, read once. A caller whose `signal` ends before the read does is refused
   * (ProviderCredentialUnavailable) before anything is sent; the read goes on for later callers.
   */
  private async authorization(signal: AbortSignal): Promise<string> {
    const read = (this.key ??= (async () => {
      let key: string | undefined;
      try {
        key = (await this.readKey())?.trim();
      } catch {
        // A secret reader's error can name the secret; it never propagates.
        throw new ProviderUnavailable("ProviderCredentialUnavailable");
      }
      if (!key || !API_KEY.test(key)) throw new Error("ProviderCredentialUnavailable");
      return `Bearer ${key}`;
    })());
    if (signal.aborted) throw new ProviderUnavailable("ProviderCredentialUnavailable");
    let ended: () => void = () => undefined;
    const timedOut = new Promise<never>((_, reject) => {
      ended = () => reject(new ProviderUnavailable("ProviderCredentialUnavailable"));
      signal.addEventListener("abort", ended, { once: true });
    });
    try {
      return await Promise.race([read, timedOut]);
    } finally {
      signal.removeEventListener("abort", ended);
    }
  }

  /**
   * One HTTP exchange, never retried, within RUNPOD_REQUEST_TIMEOUT_MS including the API key's
   * first read. `failure` names a request that got no reply (ProviderUnavailable).
   */
  private async exchange(method: "GET" | "POST", url: string, failure: string, body?: string): Promise<Reply> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error("RunpodRequestTimeout")), RUNPOD_REQUEST_TIMEOUT_MS);
    try {
      return await this.timedExchange(method, url, failure, deadline.signal, body);
    } finally {
      clearTimeout(timer);
    }
  }

  private async timedExchange(method: "GET" | "POST", url: string, failure: string, signal: AbortSignal, body?: string): Promise<Reply> {
    // Nothing is sent without the key.
    const authorization = await this.authorization(signal);
    try {
      const response = await this.fetcher(url, {
        method,
        headers: { authorization, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body }),
        redirect: "error",
        signal,
      });
      const text = await readCapped(response, MAX_RESPONSE_BYTES);
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { parsed = undefined; }
      return { status: response.status, body: parsed };
    } catch (error) {
      // A transport error is reduced to a fixed name: nothing of the request is quoted.
      if (error instanceof Error && error.message === "ComputeOutputTooLarge") throw new Error(error.message);
      throw new ProviderUnavailable(failure);
    }
  }

  /**
   * The endpoint as Runpod's management API reports it now, refused unless it is a queue endpoint
   * running exactly the deployed image with no command, entrypoint, arguments, environment,
   * registry credential or volume of its own; on RTX 4090 only, one GPU per worker, scaling from
   * zero to at most the deployment's slot cap; with the deployment's execution timeout, and idle
   * and start-up timeouts no longer than the deployment allows. A rate-limited read is
   * ProviderRateLimited, and one Runpod didn't answer ProviderUnavailable: the caller reads again later.
   */
  async confirm(): Promise<ProviderConfirmation> {
    const [endpointReply, catalogReply] = await Promise.all([
      this.exchange("GET", `${MANAGEMENT}/serverless/${this.endpointId}`, "ProviderLimitsUnconfirmed"),
      this.exchange("GET", `${MANAGEMENT}/catalog/gpus`, "ProviderLimitsUnconfirmed"),
    ]);
    if (endpointReply.status === 429 || catalogReply.status === 429) throw new ProviderRateLimited();
    const endpoint = endpointSchema.safeParse(endpointReply.body), catalog = catalogSchema.safeParse(catalogReply.body);
    if (endpointReply.status !== 200 || catalogReply.status !== 200 || !endpoint.success || !catalog.success)
      throw refusal("ProviderLimitsUnconfirmed", endpointReply, catalogReply);
    const e = endpoint.data;
    if (e.id !== this.endpointId) throw new Error("ProviderLimitsUnconfirmed");
    if (e.image !== this.image) throw new Error("ProviderImageUnconfirmed");
    const empty = (value: unknown) =>
      value === undefined || value === null || value === "" ||
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0);
    if (![e.args, e.cmd, e.entrypoint, e.env, e.registry, e.networkVolumes, e.mounts?.network, e.mounts?.global].every(empty))
      throw new Error("ProviderContainerUnconfirmed");
    // A pool can hold several GPU types: the endpoint runs every type of its pools it doesn't exclude.
    const excluded = e.gpu.excludedTypes ?? [];
    const runs = catalog.data.gpus.filter((gpu) => gpu.pool !== null && e.gpu.pools.includes(gpu.pool) && !excluded.includes(gpu.id));
    const known = new Set(catalog.data.gpus.map((gpu) => gpu.pool));
    const within = (value: unknown, max: number) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;
    if (
      e.type !== "QUEUE" ||
      e.cpu !== undefined && e.cpu !== null ||
      e.gpu.count !== 1 ||
      e.gpu.pools.some((pool) => !known.has(pool)) ||
      runs.length !== 1 ||
      runs[0].id !== RUNPOD_GPU_TYPE ||
      e.workers.min !== gpuSpendLimits.workersMin ||
      !within(e.workers.max, gpuSpendLimits.workersMax) ||
      // Both timeouts must be set explicitly: an idle timeout Runpod omits (as it does under
      // REQUEST_COUNT scaling) or a null start-up timeout (Runpod's unset default) is refused.
      !within(e.workers.idleTimeout, gpuSpendLimits.maxIdleSeconds) ||
      !within(e.workers.initTimeout, gpuSpendLimits.maxInitSeconds) ||
      e.timeout !== gpuSpendLimits.executionTimeoutMs
    )
      throw new Error("ProviderLimitsUnconfirmed");
    const confirmation = { parallelism: Math.min(e.workers.max, gpuSpendLimits.workersMax), usdPerHour: runs[0].price.serverless, image: this.image };
    this.confirmations.add(confirmation);
    return confirmation;
  }

  async endpointImage(): Promise<string> {
    const reply = await this.exchange("GET", `${MANAGEMENT}/serverless/${this.endpointId}`, "ProviderImageUnconfirmed");
    if (reply.status === 429) throw new ProviderRateLimited();
    const endpoint = endpointSchema.pick({ id: true, image: true }).safeParse(reply.body);
    if (reply.status !== 200 || !endpoint.success || endpoint.data.id !== this.endpointId || !endpoint.data.image)
      throw refusal("ProviderImageUnconfirmed", reply);
    return endpoint.data.image;
  }

  async health() {
    const reply = await this.exchange("GET", `${JOBS}/${this.endpointId}/health`, "ProviderHealthUnavailable");
    if (reply.status === 429) throw new ProviderRateLimited();
    const health = healthSchema.safeParse(reply.body);
    if (reply.status !== 200 || !health.success) throw refusal("ProviderHealthUnavailable", reply);
    return { provider: COMPUTE_PROVIDER, endpointId: this.endpointId, ...health.data };
  }

  async prepareRun(request: WorkerRequest, confirmation: ProviderConfirmation): Promise<PreparedRun> {
    const token = request.input.requestToken;
    if (typeof token !== "string" || !/^[a-f0-9-]{36}$/.test(token) || !/^[a-f0-9]{64}$/.test(request.inputSha256))
      throw new Error("ComputeInputInvalid");
    const policy = { executionTimeout: gpuSpendLimits.executionTimeoutMs, ttl: RUNPOD_JOB_TTL_MS };
    const body = JSON.stringify({ input: request.input, policy });
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new Error("ComputeInputTooLarge");
    if (!this.confirmations.has(confirmation)) throw new Error("ProviderLimitsUnconfirmed");
    const identity: ProviderSubmissionIdentity = {
      endpointId: this.endpointId,
      requestToken: token,
      inputSha256: request.inputSha256,
      executionTimeoutMs: policy.executionTimeout,
      ttlMs: policy.ttl,
    };
    let consumed = false;
    const submit = async () => {
      if (consumed) throw new Error("SubmissionAlreadyAttempted");
      consumed = true;
      // /run has no idempotency key: one attempt, never replayed. Anything but an accepted
      // job with an ID leaves the outcome for an operator.
      const reply = await this.exchange("POST", `${JOBS}/${this.endpointId}/run`, "SubmissionOutcomeUnknown", body)
        // Only reads and cancellations may be asked again: no failure of this POST is ProviderUnavailable.
        .catch((error: Error) => { throw new Error(error.message); });
      const accepted = z.object({ id: z.string().regex(JOB_ID) }).safeParse(reply.body);
      if (reply.status === 200 && accepted.success) return { id: accepted.data.id };
      // The status is what an operator's rejected-before-acceptance decision records.
      console.error(JSON.stringify({ runpod: "submission_not_accepted", httpStatus: reply.status, requestToken: token }));
      throw new Error(reply.status >= 400 && reply.status < 500 ? "SubmissionRejected" : "SubmissionOutcomeUnknown");
    };
    return Object.assign(submit, { identity });
  }

  /**
   * A job's state. A completed job's output must echo the request token and input digest saved
   * before its POST. A job Runpod no longer knows is expired only once it can no longer be queued
   * or running (`runpodSettledAfterMs` of its recorded identity) and the result retention after
   * that has run out, and the endpoint itself still answers. Before that, from its submission on,
   * it is ProviderJobPending: never a stop, read again later. Without a usable past submission
   * time it is an error. A read Runpod didn't answer is ProviderUnavailable: it says nothing of the job.
   */
  async status(id: string, identity: ProviderSubmissionIdentity | undefined, submittedAt?: string): Promise<ComputeStatus> {
    // A missing ID must not read as the job named "undefined": that job is unknown, and would expire.
    if (typeof id !== "string" || !JOB_ID.test(id)) throw new Error("InvalidProviderJobId");
    if (!identity || identity.endpointId !== this.endpointId) throw new Error("ProviderRequestIdentityMismatch");
    const reply = await this.exchange("GET", `${JOBS}/${this.endpointId}/status/${id}`, "ProviderStatusUnavailable");
    if (reply.status === 429) throw new ProviderRateLimited();
    if (reply.status === 404) {
      await this.health();
      const age = this.now() - Date.parse(submittedAt ?? "");
      if (!Number.isFinite(age) || age < 0) throw new Error("ProviderJobUnknown");
      if (age < runpodSettledAfterMs(identity) + RUNPOD_RESULT_RETENTION_MS) throw new ProviderJobPending();
      return { id, status: "TIMED_OUT", expired: true };
    }
    const job = jobSchema.safeParse(reply.body);
    if (reply.status !== 200 || !job.success) throw refusal("ProviderStatusUnavailable", reply);
    const state = STATES.find((s) => s === job.data.status);
    if (job.data.id !== id) throw new Error("ProviderJobIdentityMismatch");
    if (!state) throw new Error("ProviderStatusInvalid");
    if (state === "IN_QUEUE" || state === "IN_PROGRESS") return { id, status: state };
    const finished: ComputeStatus = { id, status: state, timing: timing(job.data) };
    if (state !== "COMPLETED") return finished;
    try {
      const bound = z.object({ requestToken: z.string(), inputSha256: z.string(), status: z.unknown() })
        .safeParse(job.data.output);
      if (!bound.success) throw new Error("ComputeOutputMissing");
      if (bound.data.requestToken !== identity.requestToken) throw new Error("ProviderRequestIdentityMismatch");
      if (bound.data.inputSha256 !== identity.inputSha256) throw new Error("ComputeOutputIdentityMismatch");
      // A failure is stop evidence only after binding the worker output to this request.
      if (bound.data.status === "failed") return { ...finished, status: "FAILED" };
    } catch (error) {
      throw new UnreadableOutput(finished, error);
    }
    return { ...finished, executionTime: finished.timing?.executionMs ?? 0, output: job.data.output };
  }

  async cancel(id: string) {
    if (typeof id !== "string" || !JOB_ID.test(id)) throw new Error("InvalidProviderJobId");
    const reply = await this.exchange("POST", `${JOBS}/${this.endpointId}/cancel/${id}`, "ProviderCancelFailed");
    if (reply.status === 429) throw new ProviderRateLimited();
    // A job that is already gone needs no cancellation.
    if (reply.status !== 200 && reply.status !== 404) throw refusal("ProviderCancelFailed", reply);
  }
}
