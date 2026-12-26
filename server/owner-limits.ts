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
  /** QSB_OWNER_MAX_GPU_SECONDS: GPU seconds reserved across all of one owner's withdrawals. Never refunded. */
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
  const max = positive(env, "QSB_OWNER_MAX_GPU_SECONDS");
  if (max !== null && max < MIN_OWNER_GPU_SECONDS)
    throw new OwnerLimitsInvalid(
      `QSB_OWNER_MAX_GPU_SECONDS must be at least ${MIN_OWNER_GPU_SECONDS}, one submission's reservation.`,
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

export const GPU_SECONDS_SK = "LIMIT#GPU_SECONDS";
export const OWNER_GPU_BUDGET_REACHED =
  "Owner GPU-time budget reached. Further GPU work needs a reviewed budget change.";
const OWNER_GPU_INVALID = "Owner GPU-time accounting invalid; reconcile before resuming.";

const seconds = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * One owner's GPU-seconds budget. Each paid submission charges the owner what the job has reserved
 * beyond `ownerGpuChargedSeconds`, in the same conditional write as the per-job reservation, so the
 * owner row always equals the sum of its jobs' `ownerGpuChargedSeconds`. A job that started before
 * the limit was set is charged its earlier reservations at its next paid submission.
 */
export class OwnerGpuBudget {
  private constructor(
    private readonly store: Store,
    private readonly pk: string,
    private readonly max: number,
    private readonly invalid?: string,
    private row?: Row,
  ) {}

  /** Null when no owner budget is set, so reservations are saved exactly as before. */
  static async open(
    store: Store,
    owner: string,
    max?: number | null,
  ): Promise<OwnerGpuBudget | null> {
    const pk = `OWNER#${owner}`;
    if (max === undefined)
      try {
        max = gpuSeconds(process.env);
      } catch (error) {
        // Refuse every reservation, like invalid per-job accounting.
        return new OwnerGpuBudget(store, pk, 0, `${(error as Error).message} Nothing was submitted.`);
      }
    if (max === null) return null;
    return new OwnerGpuBudget(store, pk, max, undefined, await store.get(pk, GPU_SECONDS_SK));
  }

  private total(job: Job, reservedSeconds: number): number {
    if (this.invalid) throw new Error(this.invalid);
    const used = this.row?.reservedSeconds ?? 0,
      charged = job.ownerGpuChargedSeconds ?? 0;
    if (!seconds(used) || !seconds(charged) || !seconds(reservedSeconds) || reservedSeconds < charged)
      throw new Error(OWNER_GPU_INVALID);
    const total = (used as number) + reservedSeconds - charged;
    if (!seconds(total)) throw new Error(OWNER_GPU_INVALID);
    return total;
  }

  /** Whether reserving `reservedSeconds` for this job would take its owner past the budget. */
  exceeds(job: Job, reservedSeconds: number): boolean {
    return this.total(job, reservedSeconds) > this.max;
  }

  /** For job creation: fails the transaction if the owner's budget changes after this read. */
  creationFence(): AtomicWrite {
    if (this.row) return { row: this.row, expected: this.row.version, conditionOnly: true };
    return {
      row: { pk: this.pk, sk: GPU_SECONDS_SK, version: 0, reservedSeconds: 0, updatedAt: new Date().toISOString() },
    };
  }

  /** Throws like the per-job check, for the same pause. */
  check(job: Job, reservedSeconds: number): void {
    if (this.exceeds(job, reservedSeconds)) throw new Error(OWNER_GPU_BUDGET_REACHED);
  }

  /**
   * Write the job row and the owner row in one transaction. `reserve` runs on a copy until it
   * commits. If another withdrawal of this owner reserved first, re-read the budget and check again.
   * Returns false, having written nothing, when the budget no longer allows it.
   */
  async save(
    row: Row,
    version: number,
    job: Job,
    reservedSeconds: number,
    reserve: (job: Job) => void,
    shared: AtomicWrite[],
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const total = this.total(job, reservedSeconds);
      if (total > this.max) return false;
      const next = structuredClone(job);
      reserve(next);
      next.ownerGpuChargedSeconds = reservedSeconds;
      const budget: Row = {
        pk: this.pk,
        sk: GPU_SECONDS_SK,
        version: (this.row?.version ?? -1) + 1,
        reservedSeconds: total,
        updatedAt: new Date().toISOString(),
      };
      try {
        await this.store.atomicPut([
          { row: { ...row, version: version + 1, job: next }, expected: version },
          { row: budget, expected: this.row?.version },
          ...shared,
        ]);
      } catch (error) {
        // A changed job row (a pause, say) fails as a plain save would.
        if (!(error instanceof Conflict)) throw error;
        if ((await this.store.get(row.pk, row.sk))?.version !== version) throw error;
        if (await sharedRowChanged(this.store, shared)) throw new EndpointAdmissionChanged();
        const latest = await this.store.get(this.pk, GPU_SECONDS_SK);
        // The store may report a transaction conflict before the other write commits.
        if (latest?.version === this.row?.version) throw new EndpointAdmissionChanged();
        this.row = latest;
        continue;
      }
      this.row = budget;
      reserve(job);
      job.ownerGpuChargedSeconds = reservedSeconds;
      return true;
    }
    throw new Conflict("Owner GPU-time budget kept changing; nothing was submitted.");
  }
}

/** A deployment-wide row (an endpoint claim or the day's GPU budget) that another withdrawal wrote first. */
export class EndpointAdmissionChanged extends Error {}

async function sharedRowChanged(store: Store, shared: AtomicWrite[]) {
  for (const write of shared)
    if ((await store.get(write.row.pk, write.row.sk))?.version !== write.expected) return true;
  return false;
}

/**
 * Save a paid submission's intent before its POST: `reserve` records the per-job reservation and the
 * never-resubmit marker. The shared writes (the endpoint claim and any deployment charge) and any
 * owner charge commit with it.
 */
export async function saveGpuReservation(
  store: Store,
  row: Row,
  version: number,
  job: Job,
  reservedSeconds: number,
  budget: OwnerGpuBudget | null,
  reserve: (job: Job) => void,
  shared: AtomicWrite[],
): Promise<boolean> {
  if (budget) return budget.save(row, version, job, reservedSeconds, reserve, shared);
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
  return true;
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
 * The day's deployment-wide charge for one paid submission: its reservation (a worker start-up, the
 * execution timeout and the idle wait), added to today's row (UTC), as a conditional write for the
 * same transaction as the job's own reservation. Null when no daily cap is set; undefined when
 * today's cap can't cover it, so the submission waits, like a full endpoint, and the next day
 * starts a new row. The cap is at least one submission, so a new day always admits one.
 */
export async function deploymentGpuCharge(
  store: Store,
  now = new Date(),
  max = deploymentGpuSecondsPerDay(),
): Promise<AtomicWrite | null | undefined> {
  if (max === null) return null;
  const sk = `DAY#${now.toISOString().slice(0, 10)}`;
  const row = await store.get(DEPLOYMENT_GPU_PK, sk);
  const used = row?.reservedSeconds ?? 0;
  if (!seconds(used)) throw new GpuAccountingInvalid(DEPLOYMENT_GPU_INVALID);
  const total = (used as number) + SUBMISSION_RESERVATION_SECONDS;
  if (total > max) return undefined;
  return {
    row: { pk: DEPLOYMENT_GPU_PK, sk, version: (row?.version ?? -1) + 1, reservedSeconds: total, updatedAt: now.toISOString() },
    expected: row?.version,
  };
}
