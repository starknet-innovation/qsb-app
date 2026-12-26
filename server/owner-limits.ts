import type { Job } from "../src/lib/model";
import { SUBMISSION_RESERVATION_SECONDS } from "./gpu-spend";
import { Conflict, type AtomicWrite, type Row, type Store } from "./store";

/**
 * Per-owner switches for the partner phase (#85). Each one is off when unset or empty, which keeps
 * today's behaviour. They come from the deployment environment, never from a request, and they only
 * add refusals: the per-job GPU cap and every other check still apply.
 */
export type OwnerLimits = {
  /** QSB_OWNER_ALLOWLIST: when set, only these owners may register vaults, deposit, create or resume withdrawals, or register webhooks. */
  allowlist: ReadonlySet<string> | null;
  /** QSB_OWNER_MAX_ACTIVE_JOBS: withdrawals one owner may have queued or searching at once. */
  maxActiveJobs: number | null;
  /** QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: GPU seconds one owner's withdrawals may reserve in one UTC day. Never refunded. */
  maxGpuSeconds: number | null;
};
type Env = Record<string, string | undefined>;

export class OwnerLimitsInvalid extends Error {}

/** A GPU budget record that doesn't add up: it refuses, like a malformed limit, until reconciled. */
export class GpuAccountingInvalid extends Error {}

function positive(env: Env, name: string): number | null {
  const value = env[name]?.trim();
  if (!value) return null;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new OwnerLimitsInvalid(`${name} must be a positive integer.`);
  return Number(value);
}

/** One submission's reservation. A smaller owner budget could never admit a withdrawal. */
export const MIN_OWNER_GPU_SECONDS = SUBMISSION_RESERVATION_SECONDS;

function gpuSeconds(env: Env): number | null {
  const max = positive(env, "QSB_OWNER_MAX_GPU_SECONDS_PER_DAY");
  if (max !== null && max < MIN_OWNER_GPU_SECONDS)
    throw new OwnerLimitsInvalid(
      `QSB_OWNER_MAX_GPU_SECONDS_PER_DAY must be at least ${MIN_OWNER_GPU_SECONDS}, one submission's reservation.`,
    );
  return max;
}

export function ownerAllowlist(env: Env = process.env): ReadonlySet<string> | null {
  const owners = (env.QSB_OWNER_ALLOWLIST ?? "")
    .split(",")
    .map((owner) => owner.trim())
    .filter(Boolean);
  return owners.length ? new Set(owners) : null;
}

/** True unless an allowlist is set and doesn't list this owner, exactly as signed in. */
export function ownerAllowed(owner: string, env: Env = process.env): boolean {
  return ownerAllowlist(env)?.has(owner) ?? true;
}

/** A malformed number throws: a bad deployment value refuses instead of lifting a limit. */
export function ownerLimits(env: Env = process.env): OwnerLimits {
  return {
    allowlist: ownerAllowlist(env),
    maxActiveJobs: positive(env, "QSB_OWNER_MAX_ACTIVE_JOBS"),
    maxGpuSeconds: gpuSeconds(env),
  };
}

/**
 * Statuses that hold no slot. A withdrawal holds its owner's slot only while queued or searching.
 * Pausing frees it; the only ways back, resume and an operator's provider-id reconciliation,
 * claim a slot again. The other statuses are final for the GPU search.
 */
export const SLOT_RELEASED: readonly string[] = [
  "paused",
  "failed",
  "awaiting_authorization",
  "submitted",
  "confirmed",
];
export const ACTIVE_JOBS_SK = "LIMIT#ACTIVE_JOBS";

/**
 * A conditional write on the owner's fence row that claims a withdrawal slot, for the same
 * transaction as the write that makes `jobId` queued or searching (creation, resume or an
 * operator's reconciliation); undefined when the owner holds `max` slots. `jobVersion` is the
 * version that job write commits. The fence is read before the jobs are counted, so of two
 * claims racing for the last slot one fails its transaction. A slot is released by the job's
 * own status write.
 */
export async function claimWithdrawalSlot(
  store: Store,
  owner: string,
  jobId: string,
  max: number,
  jobVersion: number,
): Promise<AtomicWrite | undefined> {
  const pk = `OWNER#${owner}`;
  const fence = await store.get(pk, ACTIVE_JOBS_SK);
  const rows = await store.list(pk, "JOB#");
  const held = (row: Row) =>
    !SLOT_RELEASED.includes((row.job as Job | undefined)?.status as string);
  let active = rows.filter(held).length;
  // The fence read and the job query can show a committing transaction's fence write but not its job write:
  // the job missing, or still at its pre-claim version (paused, for a resume or a
  // reconciliation). Only the last claimant can be caught like that; earlier ones held the
  // fence until they finished. So it counts as active unless the query shows its job at the
  // version its claim committed, or later.
  if (typeof fence?.jobId === "string") {
    const claimant = rows.find((row) => row.sk === `JOB#${fence.jobId}`);
    const since = typeof fence.jobVersion === "number" ? fence.jobVersion : 0;
    if (!(claimant && (claimant.version >= since || held(claimant)))) active++;
  }
  if (active >= max) return undefined;
  return {
    row: {
      pk,
      sk: ACTIVE_JOBS_SK,
      version: (fence?.version ?? -1) + 1,
      jobId,
      jobVersion,
      updatedAt: new Date().toISOString(),
    },
    expected: fence?.version,
  };
}

/** The refusal message for a creation or resume over the limit. */
export function activeWithdrawalLimitMessage(max: number): string {
  return `This wallet already has ${max} active withdrawal${max === 1 ? "" : "s"}, the most this deployment allows. Queued and searching withdrawals count; pausing one frees its slot.`;
}

export const OWNER_GPU_BUDGET_REACHED =
  "Owner GPU-time budget for today (UTC) reached. Resume after midnight UTC.";
const OWNER_GPU_INVALID = "Owner GPU-time accounting invalid; reconcile before resuming.";

const seconds = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/**
 * One paid submission's charge to a daily GPU budget row: its reservation (a worker start-up, the
 * execution timeout and the idle wait), added to the row for today (UTC), as a conditional write for
 * the same transaction as the job's own reservation. Undefined when today's budget can't cover it.
 * A budget is at least one submission, so a new day always admits one.
 */
async function dayCharge(
  store: Store,
  pk: string,
  sk: string,
  max: number,
  now: Date,
  invalid: string,
): Promise<AtomicWrite | undefined> {
  const row = await store.get(pk, sk);
  const used = row?.reservedSeconds ?? 0;
  if (!seconds(used)) throw new GpuAccountingInvalid(invalid);
  const total = (used as number) + SUBMISSION_RESERVATION_SECONDS;
  if (total > max) return undefined;
  return {
    row: { pk, sk, version: (row?.version ?? -1) + 1, reservedSeconds: total, updatedAt: now.toISOString() },
    expected: row?.version,
  };
}

/** The owner's GPU budget row for one UTC day. */
export const ownerGpuDaySk = (now: Date) => `LIMIT#GPU_SECONDS#DAY#${utcDay(now)}`;

/**
 * The owner's daily GPU budget charge for one paid submission. Null when no owner budget is set;
 * undefined when today's budget can't cover it. A malformed setting or record throws, so it refuses
 * instead of lifting the budget.
 */
export async function ownerGpuCharge(
  store: Store,
  owner: string,
  now = new Date(),
  max?: number | null,
): Promise<AtomicWrite | null | undefined> {
  if (max === undefined)
    try {
      max = gpuSeconds(process.env);
    } catch (error) {
      // Refuse every reservation, like invalid per-job accounting.
      throw new OwnerLimitsInvalid(`${(error as Error).message} Nothing was submitted.`);
    }
  if (max === null) return null;
  return dayCharge(store, `OWNER#${owner}`, ownerGpuDaySk(now), max, now, OWNER_GPU_INVALID);
}

/**
 * For job creation: undefined when today's owner budget can't cover a first submission; otherwise a
 * write that fails the creation if another withdrawal charges the budget after this read.
 */
export async function ownerGpuCreationFence(
  store: Store,
  owner: string,
  max: number,
): Promise<AtomicWrite | undefined> {
  const now = new Date();
  const pk = `OWNER#${owner}`, sk = ownerGpuDaySk(now);
  const row = await store.get(pk, sk);
  const used = row?.reservedSeconds ?? 0;
  if (!seconds(used)) throw new GpuAccountingInvalid(OWNER_GPU_INVALID);
  if ((used as number) + SUBMISSION_RESERVATION_SECONDS > max) return undefined;
  if (row) return { row, expected: row.version, conditionOnly: true };
  return { row: { pk, sk, version: 0, reservedSeconds: 0, updatedAt: now.toISOString() } };
}

/** A shared row (an endpoint claim or a daily GPU budget) that another withdrawal wrote first. */
export class EndpointAdmissionChanged extends Error {}

/**
 * Save a paid submission's intent before its POST: `reserve` records the per-job reservation and the
 * never-resubmit marker. The shared writes (the endpoint claim and any daily deployment and owner
 * charges) commit with it. A shared row another withdrawal wrote first throws EndpointAdmissionChanged.
 */
export async function saveGpuReservation(
  store: Store,
  row: Row,
  version: number,
  job: Job,
  reserve: (job: Job) => void,
  shared: AtomicWrite[],
): Promise<void> {
  const next = structuredClone(job);
  reserve(next);
  try {
    await store.atomicPut([{ row: { ...row, version: version + 1, job: next }, expected: version }, ...shared]);
  } catch (error) {
    if (error instanceof Conflict && (await store.get(row.pk, row.sk))?.version === version)
      throw new EndpointAdmissionChanged();
    throw error;
  }
  reserve(job);
}

export const DEPLOYMENT_GPU_PK = "SYSTEM#GPU_BUDGET";
const DEPLOYMENT_GPU_INVALID = "Deployment GPU-time accounting invalid; reconcile before resuming.";

/**
 * QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY: GPU seconds all withdrawals together may reserve in one
 * UTC day. Null when unset. A malformed value throws, so it refuses instead of lifting the cap.
 */
export function deploymentGpuSecondsPerDay(env: Env = process.env): number | null {
  const max = positive(env, "QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY");
  if (max !== null && max < MIN_OWNER_GPU_SECONDS)
    throw new OwnerLimitsInvalid(
      `QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY must be at least ${MIN_OWNER_GPU_SECONDS}, one submission's reservation.`,
    );
  return max;
}

/**
 * The deployment's daily charge for one paid submission (see dayCharge). Null when no daily cap is
 * set; undefined when today's cap can't cover it, so the submission waits, like a full endpoint, and
 * the next day starts a new row.
 */
export async function deploymentGpuCharge(
  store: Store,
  now = new Date(),
  max = deploymentGpuSecondsPerDay(),
): Promise<AtomicWrite | null | undefined> {
  if (max === null) return null;
  return dayCharge(store, DEPLOYMENT_GPU_PK, `DAY#${utcDay(now)}`, max, now, DEPLOYMENT_GPU_INVALID);
}
