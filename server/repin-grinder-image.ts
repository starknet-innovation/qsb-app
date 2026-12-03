import { z } from "zod";
import { COMPUTE_PROVIDER, type Job, type PublicVault } from "../src/lib/model";
import { NETWORK_ID } from "../src/lib/network";
import { assertPaidSolverContract, assertSolverPin } from "../src/lib/provenance";
import {
  applyWithdrawal,
  pausedForUnknownSubmission,
  resumeRefusal,
} from "../src/lib/withdrawal-machine";
import { recordOwnerEvents } from "./owner-events";
import { retiredProviderWork, searchSlots } from "./parallel-search";
import { auditText } from "./reconcile-submission";
import { repinEnvironmentError } from "./reconciliation-environment";
import { isGrinderImage } from "./runpod";
import { assertSolverRuntime } from "./search-protocol";
import { deployedSolver } from "./solver-deployment";
import { Conflict, store as defaultStore, type Store } from "./store";

export class RepinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepinError";
  }
}
export const repinDecisionSchema = z
  .object({ operator: auditText, evidence: auditText })
  .strict();
export type RepinDecision = z.infer<typeof repinDecisionSchema>;
export type RepinResult = {
  outcome: "repinned";
  fromImage: string;
  toImage: string;
  revision: number;
  submitted: false;
};

/**
 * Whether GPU work of the withdrawal ever produced a result it relies on. Only a checked, completed
 * unit does: a verified hit sets `solution` and moves `stage` on; an empty range credited moves
 * `attempt` or fills `completedAttempts`; a round that ran empty advances `searchEpoch`; a unit whose
 * binary was trusted records `grinderSha256`; and every checked unit adds its execution time to
 * `computeSeconds`. A new withdrawal has none of these.
 */
function gpuResultRecorded(job: Job): boolean {
  return (
    job.grinderSha256 !== undefined ||
    job.solution !== undefined ||
    job.stage !== "pinning" ||
    job.attempt !== 0 ||
    (job.searchEpoch ?? 0) !== 0 ||
    (job.completedAttempts ?? []).length > 0 ||
    job.computeSeconds !== 0
  );
}

/**
 * Operator-only: moves one paused withdrawal from the grinder image its first paid submission ran
 * on to the deployment's current image, when the old image provably produced nothing the
 * withdrawal relies on and no paid work of it can still return. The withdrawal stays paused, its
 * image hold cleared, so its owner's resume starts the search on the new image. Spend accounting,
 * reservations and the solver pin are left exactly as they are. Never submits, polls or cancels
 * provider work and never starts a workflow.
 */
export async function repinGrinderImage(input: {
  store: Store;
  owner: string;
  jobId: string;
  decision: RepinDecision;
  /** The deployment's QSB_GRINDER_IMAGE and QSB_GRINDER_COMMIT. */
  image: string | undefined;
  grinderCommit: string | undefined;
  now?: string;
  log: (entry: Record<string, unknown>) => void;
}): Promise<RepinResult> {
  const { store, owner, jobId, image } = input;
  const decision = repinDecisionSchema.parse(input.decision);
  if (!image || !isGrinderImage(image)) throw new RepinError("GrinderImageInvalid");
  const now = input.now ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) throw new RepinError("InvalidTime");
  const pk = `OWNER#${owner}`,
    sk = `JOB#${jobId}`;
  const row = await store.get(pk, sk),
    job = row?.job as Job | undefined;
  if (!row || !job) throw new RepinError("JobNotFound");
  if (job.owner !== owner || job.id !== jobId) throw new RepinError("JobIdentityMismatch");
  if (job.status !== "paused") throw new RepinError("JobNotPaused");
  if (retiredProviderWork(job)) throw new RepinError("RetiredProviderWork");
  if (job.reviewHeld) throw new RepinError("ReviewHeld");
  if (pausedForUnknownSubmission(job)) throw new RepinError("UnknownSubmissionPending");
  if (job.oneSubmissionAllowed) throw new RepinError("ReplacementPending");
  // No paid work can still return: no chunk in flight, with or without a provider ID.
  if (searchSlots(job).length > 0 || job.runpodId !== undefined || job.batchSubmission !== undefined)
    throw new RepinError("SubmissionsInFlight");
  if (job.computeProvider !== COMPUTE_PROVIDER) throw new RepinError("ComputeProviderMismatch");
  if (gpuResultRecorded(job)) throw new RepinError("GpuResultRecorded");
  const fromImage = job.grinderImage;
  if (fromImage === undefined) throw new RepinError("GrinderImageNotRecorded");
  if (fromImage === image) throw new RepinError("GrinderImageUnchanged");
  // The pin must be the release this deployment serves, and the new image built from its commit.
  const vault = (await store.get(pk, `VAULT#${job.vaultId}`))?.vault as PublicVault | undefined;
  if (!vault || vault.network !== NETWORK_ID) throw new RepinError("VaultNetworkMismatch");
  if (vault.config !== "PQB") throw new RepinError("PqbWithdrawalRequired");
  if (!job.solver) throw new RepinError("SolverPinRequired");
  let selected: ReturnType<typeof assertSolverPin>;
  try {
    selected = assertSolverPin(job.solver, vault);
  } catch (error) {
    const known = ["UnsupportedSolverRelease", "SolverReleaseMismatch", "SolverVaultProtocolMismatch", "SolverVaultMismatch"];
    if (error instanceof Error && known.includes(error.message)) throw new RepinError(error.message);
    throw error;
  }
  try {
    assertSolverRuntime(selected);
  } catch {
    throw new RepinError("SolverRuntimeMismatch");
  }
  try {
    deployedSolver(selected.id);
    assertPaidSolverContract(selected);
  } catch {
    throw new RepinError("SolverNotServed");
  }
  if (input.grinderCommit !== selected.grinderCommit) throw new RepinError("GrinderCommitMismatch");

  applyWithdrawal(job, { type: "grinder_repinned" });
  // The owner's resume must be accepted, as for any ordinary pause.
  if (resumeRefusal(job, { retiredWork: retiredProviderWork(job) }) !== undefined)
    throw new RepinError("PauseNotResumable");
  job.grinderImage = image;
  const priorRevision = job.revision;
  job.revision += 1;
  job.updatedAt = now;
  try {
    await store.atomicPut([
      { row: { ...row, job, version: row.version + 1 }, expected: row.version },
      {
        row: {
          pk,
          sk: `REPIN#${jobId}#${priorRevision}`,
          version: 0,
          repin: { fromImage, toImage: image, ...decision, at: now, revision: job.revision },
        },
      },
    ]);
  } catch (error) {
    // The job changed since it was read, or this revision was already re-pinned: nothing was written.
    if (error instanceof Conflict) throw new RepinError("RepinConflict");
    throw error;
  }
  input.log({ action: "repin", owner, jobId, fromImage, toImage: image, revision: job.revision });
  return { outcome: "repinned", fromImage, toImage: image, revision: job.revision, submitted: false };
}

export async function repinGrinderImageCli(args: string[]): Promise<void> {
  try {
    const environmentError = repinEnvironmentError(process.env);
    if (environmentError) throw new RepinError(environmentError);
    const [owner, jobId, ...flags] = args;
    if (!owner || !jobId || !/^[\x21-\x7e]{1,200}$/.test(owner) || !/^[\x21-\x7e]{1,200}$/.test(jobId))
      throw new RepinError("OwnerAndJobRequired");
    const options: Record<string, string> = {};
    for (let i = 0; i < flags.length; i += 2) {
      const key = flags[i],
        value = flags[i + 1];
      if (!key || !value || !["--operator", "--evidence"].includes(key) || key in options)
        throw new RepinError("InvalidOptions");
      options[key] = value;
    }
    const decision = repinDecisionSchema.safeParse({
      operator: options["--operator"],
      evidence: options["--evidence"],
    });
    if (!decision.success) throw new RepinError("OperatorAndEvidenceRequired");
    // Records an owner event and queues its webhooks only when the job's status changes; a re-pin
    // leaves it paused.
    const store = recordOwnerEvents(defaultStore);
    const result = await repinGrinderImage({
      store,
      owner,
      jobId,
      decision: decision.data,
      image: process.env.QSB_GRINDER_IMAGE,
      grinderCommit: process.env.QSB_GRINDER_COMMIT,
      log: (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`),
    }).finally(() => store.settle());
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const reason = error instanceof RepinError ? error.message : "RepinFailed";
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason })}\n`);
    process.exitCode = 1;
  }
}
