import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture, retiredFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture, retiredFixture] };
});
import { type Job, type ProviderSubmissionIdentity, type SearchSlot } from "../src/lib/model";
import { pinSolver } from "../src/lib/provenance";
import { MemoryStore } from "../server/store";
import { ACTIVE_JOBS_SK, claimWithdrawalSlot } from "../server/owner-limits";
import { workRange } from "../server/pqb-search";
import { runpodSettledAfterMs } from "../server/runpod";
import { GRINDER_IMAGE_CHANGED, REVIEW, UNKNOWN_SUBMISSION } from "../server/parallel-search";
// The settle time of the test requests, from the time limits their identities record.
const RUNPOD_SETTLED_AFTER_MS = runpodSettledAfterMs({ executionTimeoutMs: 420_000, ttlMs: 2_220_000 });
import {
  reconcileUnknownSubmission,
  reconcileSubmissionCli,
  ReconciliationError,
  reconciliationDecisionSchema,
  type ReconciliationDecision,
  type SubmissionLookup,
} from "../server/reconcile-submission";
import { fixtureVault, retiredFixture, servedFixture } from "./solver-fixture";
// Synthetic IDs only: no provider is called.
const owner = "owner-1",
  jobId = "job-1",
  pk = `OWNER#${owner}`,
  sk = `JOB#${jobId}`;
const now = "2026-09-25T01:00:00.000Z";
const startedAt = "2026-09-24T00:00:00.000Z";
const before = (ms: number) => new Date(Date.parse(now) - ms).toISOString();
const identity = (n = 1): ProviderSubmissionIdentity => ({
  endpointId: "ep0synthetic01",
  requestToken: `00000000-0000-4000-8000-00000000000${n}`,
  inputSha256: "a".repeat(64),
  executionTimeoutMs: 420_000,
  ttlMs: 2_220_000,
});
const decision: ReconciliationDecision = {
  kind: "provider-id",
  providerId: "provider-1",
  operator: "operator@example",
  evidence: "audit://incident/1",
};
const replacement = (
  reason:
    "rejected-before-acceptance" | "ttl-expired" = "rejected-before-acceptance",
): Extract<ReconciliationDecision, { kind: "not-submitted" }> => ({
  kind: "not-submitted",
  reason,
  ...(reason === "rejected-before-acceptance" ? { httpStatus: 429 } : {}),
  operator: "operator@example",
  evidence: "audit://incident/1",
});
let store: MemoryStore;
/** The provider as reconciliation may use it, with the paid and cancelling calls it must never make. */
let lookup: SubmissionLookup & { prepareRun: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
let resumePolling: ReturnType<
  typeof vi.fn<() => Promise<{ started: boolean; reason?: string }>>
>;
async function job() {
  return (await store.get(pk, sk))!.job as Job;
}
const slot = async () => (await job()).parallelSlots![0];
async function change(extra: Partial<Job>) {
  const row = (await store.get(pk, sk))!;
  await store.put(
    {
      ...row,
      version: row.version + 1,
      job: { ...(row.job as Job), ...extra },
    },
    row.version,
  );
}
/** Changes the one unknown chunk. */
const changeSlot = async (extra: Partial<SearchSlot>) =>
  change({ parallelSlots: [{ ...(await slot()), ...extra }] });
const run = (d: ReconciliationDecision = decision) =>
  reconcileUnknownSubmission({
    store,
    owner,
    jobId,
    decision: d,
    lookup,
    now,
    log: () => {},
    resumePolling,
    pollingAllowed: () => true,
    maxActiveJobs: null,
  });
const rows = () => structuredClone([...store.rows]);
beforeEach(async () => {
  store = new MemoryStore();
  const paused = {
    id: jobId,
    owner,
    vaultId: "v",
    status: "paused",
    stage: "pinning",
    attempt: 0,
    revision: 3,
    computeSeconds: 0,
    manifestHash: "a".repeat(64),
    manifest: {},
    error:
      "Submission outcome unknown. Reconcile compute provider before resuming.",
    computeProvider: "runpod-serverless",
    solver: pinSolver(fixtureVault, servedFixture.id),
    parallelSlots: [
      { stage: "pinning", attempt: 0, searchEpoch: 0, providerSubmission: identity(), submissionStartedAt: startedAt },
    ],
    updatedAt: now,
    createdAt: now,
  } as Job;
  await store.put({ pk, sk, version: 0, job: paused });
  await store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
  lookup = {
    status: vi.fn(async (id) => ({ id, status: "IN_PROGRESS" })),
    health: vi.fn(async () => ({ jobs: { inQueue: 0, inProgress: 0 } })),
    prepareRun: vi.fn(async () => {
      throw Error("must not prepare paid work");
    }),
    cancel: vi.fn(async () => {
      throw Error("must not cancel");
    }),
  };
  resumePolling = vi.fn(async () => ({
    started: false,
    reason: "transactions-disabled",
  }));
});
it("attaches an operator-identified live request, read with the chunk's saved identity and start time", async () => {
  expect(await run()).toMatchObject({
    outcome: "provider-id",
    providerId: "provider-1",
    resubmitted: false,
  });
  expect(await job()).toMatchObject({
    status: "searching",
    revision: 4,
    parallelSlots: [{ runpodId: "provider-1", providerSubmission: identity(), submissionStartedAt: startedAt }],
    submissionReconciliation: {
      operator: decision.operator,
      evidence: decision.evidence,
    },
  });
  expect((await job()).error).toBeUndefined();
  expect(lookup.status).toHaveBeenCalledTimes(1);
  expect(lookup.status).toHaveBeenCalledWith("provider-1", identity(), startedAt);
  expect((await store.list(pk, "RECONCILIATION#")).length).toBe(1);
  expect(lookup.health).not.toHaveBeenCalled();
});
it("never submits or cancels work, whatever the decision", async () => {
  await run();
  await change({ status: "paused", error: "Submission outcome unknown.", parallelSlots: [{ ...(await slot()), runpodId: undefined }] });
  await run(replacement());
  await change({ oneSubmissionAllowed: undefined, parallelSlots: [
    { stage: "pinning", attempt: 1, providerSubmission: identity(2), submissionStartedAt: startedAt },
  ] });
  await run(replacement("ttl-expired"));
  expect(lookup.prepareRun).not.toHaveBeenCalled();
  expect(lookup.cancel).not.toHaveBeenCalled();
  for (const audit of await store.list(pk, "RECONCILIATION#"))
    expect(audit.decision).toMatchObject({ operator: "operator@example" });
});
it("restarts polling with a new audited revision after attachment without granting another submission", async () => {
  resumePolling.mockRejectedValueOnce(Error("workflow unavailable"));
  await expect(run()).rejects.toThrow("workflow unavailable");
  await run();
  expect((await store.list(pk, "RECONCILIATION#")).length).toBe(2);
  expect((await job()).revision).toBe(5);
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(0);
});
it.each([false, true])("refuses to assign a live provider ID already recorded on a different chunk (image hold: %s)", async (imageHold) => {
  const pending = await slot();
  await change({ grinderImageChanged: imageHold ? true : undefined, parallelSlots: [pending, {
    ...pending, attempt: 1, providerSubmission: identity(2), runpodId: "provider-1",
  }] });
  const saved = rows();
  await expect(run()).rejects.toThrow("ProviderIdAlreadyAssigned");
  expect(rows()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(resumePolling).not.toHaveBeenCalled();
});
it("attaches and restarts the same reconciled ID under the image hold, for draining only", async () => {
  await change({ grinderImageChanged: true });
  await store.put({ pk, sk: "JOB#other", version: 0, job: { id: "other", status: "searching" } });
  const attach = () => reconcileUnknownSubmission({
    store, owner, jobId, decision, lookup, now, log: () => {}, resumePolling, pollingAllowed: () => true,
    maxActiveJobs: 1,
  });
  resumePolling.mockRejectedValueOnce(Error("workflow unavailable"));
  await expect(attach()).rejects.toThrow("workflow unavailable");
  expect(await job()).toMatchObject({ status: "paused", grinderImageChanged: true, error: GRINDER_IMAGE_CHANGED,
    revision: 4, parallelSlots: [{ runpodId: "provider-1", providerSubmission: identity() }] });
  expect(await attach()).toMatchObject({ outcome: "provider-id", resubmitted: false });
  expect(lookup.status).toHaveBeenCalledExactlyOnceWith("provider-1", identity(), startedAt);
  expect(resumePolling).toHaveBeenLastCalledWith(expect.objectContaining({ status: "paused", revision: 5 }));
  expect(await store.get(pk, ACTIVE_JOBS_SK)).toBeUndefined();
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(2);
});
it("restarts an image-held drain using the ID from an ordinary paid submission", async () => {
  const recorded = { ...(await slot()), runpodId: "provider-1" };
  await change({ grinderImageChanged: true, error: GRINDER_IMAGE_CHANGED, parallelSlots: [recorded] });
  resumePolling.mockResolvedValueOnce({ started: true });

  expect(await run()).toMatchObject({ pollingStarted: true, resubmitted: false });
  expect(await job()).toMatchObject({ status: "paused", grinderImageChanged: true, error: GRINDER_IMAGE_CHANGED,
    revision: 4, parallelSlots: [recorded] });
  expect(resumePolling).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    status: "paused", grinderImageChanged: true, revision: 4,
  }));
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
  expect(await store.get(pk, ACTIVE_JOBS_SK)).toBeUndefined();
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
  expect(lookup.prepareRun).not.toHaveBeenCalled();
});
it("records a non-acceptance under the image hold without allowing a replacement", async () => {
  await change({ grinderImageChanged: true });
  expect(await run(replacement())).toMatchObject({ outcome: "not-submitted", resubmitted: false });
  expect(await job()).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED,
    grinderImageChanged: true, parallelSlots: [] });
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
  expect(resumePolling).not.toHaveBeenCalled();
});
it("restarts a review-held drain using an already recorded unheld ID without a provider lookup", async () => {
  const pending = await slot();
  const held = { ...pending, runpodId: "held-id", heldForReview: true as const };
  const draining = { ...pending, runpodId: "provider-1", attempt: 1, providerSubmission: identity(2) };
  await change({ reviewHeld: true, error: REVIEW, parallelSlots: [held, draining] });
  const row = (await store.get(pk, sk))!;
  const gpuReviewEvidence = [{ runpodId: "held-id", candidates: ["2147483648 500000000 0 0 0 1"] }];
  await store.put({ ...row, version: row.version + 1, gpuReviewEvidence }, row.version);
  resumePolling.mockResolvedValueOnce({ started: true });

  expect(await run()).toMatchObject({ pollingStarted: true, resubmitted: false });
  expect(await job()).toMatchObject({ status: "paused", reviewHeld: true, error: REVIEW, revision: 4,
    parallelSlots: [held, draining] });
  expect((await store.get(pk, sk))?.gpuReviewEvidence).toEqual(gpuReviewEvidence);
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
  expect(await store.get(pk, ACTIVE_JOBS_SK)).toBeUndefined();
  expect(resumePolling).toHaveBeenCalledWith(expect.objectContaining({ status: "paused", reviewHeld: true, revision: 4 }));
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
  expect(lookup.prepareRun).not.toHaveBeenCalled();
});
it("refuses held or unrelated IDs and refuses an unknown attachment or replacement under a review hold", async () => {
  const pending = await slot();
  const held = { ...pending, runpodId: "held-id", heldForReview: true as const };
  await change({ reviewHeld: true, error: REVIEW, parallelSlots: [held] });
  const saved = rows();
  for (const id of ["held-id", "provider-1"])
    await expect(run({ ...decision, providerId: id })).rejects.toThrow("ReviewHeldDrainRequiresKnownId");
  expect(rows()).toEqual(saved);

  await change({ error: UNKNOWN_SUBMISSION, parallelSlots: [held, { ...pending, attempt: 1, providerSubmission: identity(2) }] });
  const unknown = rows();
  for (const input of [decision, replacement()])
    await expect(run(input)).rejects.toThrow("ReviewHeldDrainRequiresKnownId");
  expect(rows()).toEqual(unknown);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
  expect(resumePolling).not.toHaveBeenCalled();
});
it.each(["IN_QUEUE", "FAILED", "CANCELLED", "TIMED_OUT"])(
  "records an attested %s provider id without submitting",
  async (status) => {
    lookup.status = vi.fn(async (id) => ({ id, status }));
    await run();
    expect((await slot()).runpodId).toBe("provider-1");
    expect((await job()).oneSubmissionAllowed).toBeUndefined();
  },
);
it.each(["RUNNING", "completed", ""])("refuses provider state %j", async (status) => {
  lookup.status = vi.fn(async (id) => ({ id, status }));
  const saved = rows();
  await expect(run()).rejects.toThrow("ProviderStatusInvalid");
  expect(rows()).toEqual(saved);
});
it("refuses a job the provider no longer holds: it proves nothing about this request", async () => {
  lookup.status = vi.fn(async (id) => ({ id, status: "TIMED_OUT", expired: true as const }));
  const saved = rows();
  await expect(run()).rejects.toThrow("ProviderJobExpired");
  expect(rows()).toEqual(saved);
  expect(resumePolling).not.toHaveBeenCalled();
});
const output = (stage = "pinning", attempt = 0, workerStage = "pinning") => ({
  manifestHash: "a".repeat(64),
  stage: workerStage,
  attempt,
  kernelCommit: servedFixture.kernelCommit,
  workRange: workRange(stage, attempt),
});
it("binds completed output to the exact assigned range", async () => {
  lookup.status = vi.fn(async (id) => ({
    id,
    status: "COMPLETED",
    output: output(),
  }));
  await run();
  expect((await job()).status).toBe("searching");
});
it("binds a completed round chunk to the worker's name of its stage and its range", async () => {
  await change({ stage: "round1" });
  await changeSlot({ stage: "round1", attempt: 2 });
  lookup.status = vi.fn(async (id) => ({ id, status: "COMPLETED", output: output("round1", 2, "round0") }));
  await run();
  expect((await slot()).runpodId).toBe("provider-1");
  await change({ status: "paused", error: "Submission outcome unknown." });
  await changeSlot({ runpodId: undefined });
  for (const wrong of [output("round1", 2, "round1"), output("round1", 3, "round0"), { ...output("round1", 1, "round0"), attempt: 2 }]) {
    lookup.status = vi.fn(async (id) => ({ id, status: "COMPLETED", output: wrong }));
    await expect(run()).rejects.toThrow("ProviderContextMismatch");
  }
});
it.each([
  ["manifestHash", "b".repeat(64)],
  ["stage", "round0"],
  ["attempt", 9],
  ["kernelCommit", "b".repeat(40)],
  ["workRange", { ...workRange("pinning", 0), count: 2 }],
  ["workRange", { ...workRange("pinning", 0), start: "1" }],
  ["workRange", { ...workRange("pinning", 0), prefixStart: "0" }],
  ["workRange", {}],
])(
  "rejects mismatched completed %s",
  async (field, value) => {
    lookup.status = vi.fn(async (id) => ({
      id,
      status: "COMPLETED",
      output: { ...output(), [field]: value },
    }));
    const saved = rows();
    await expect(run()).rejects.toThrow("ProviderContextMismatch");
    expect(rows()).toEqual(saved);
    expect((await slot()).runpodId).toBeUndefined();
    expect(resumePolling).not.toHaveBeenCalled();
  },
);
it.each(["missing", "read-failure", "unknown-job", "unbound-output"])(
  "rejects incomplete provider evidence: %s",
  async (mode) => {
    lookup.status = vi.fn(async () => {
      if (mode === "read-failure") throw Error("ProviderStatusUnavailable");
      if (mode === "unknown-job") throw Error("ProviderJobUnknown");
      if (mode === "unbound-output") throw Error("ProviderRequestIdentityMismatch");
      return {
        id: "provider-1",
        status: "COMPLETED",
      };
    });
    const saved = rows();
    await expect(run()).rejects.toThrow();
    expect(rows()).toEqual(saved);
    expect((await job()).status).toBe("paused");
    expect(resumePolling).not.toHaveBeenCalled();
  },
);
it("rejects a wrong live provider id specifically at the identity check", async () => {
  lookup.status = vi.fn(async () => ({ id: "wrong", status: "IN_PROGRESS" }));
  await expect(run()).rejects.toThrow("ProviderIdMismatch");
  expect((await job()).status).toBe("paused");
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(0);
  expect(resumePolling).not.toHaveBeenCalled();
});
it("does not overwrite a different provider id on a searching job", async () => {
  await change({ status: "searching" });
  await changeSlot({ runpodId: "other-paid-job" });
  const saved = await job();
  await expect(run()).rejects.toThrow("UnknownSubmissionRequired");
  expect(await job()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(resumePolling).not.toHaveBeenCalled();
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(0);
});
it("treats the word discover as a provider id like any other, which the provider must confirm", async () => {
  const discover = { ...decision, providerId: "discover" };
  lookup.status = vi.fn(async () => {
    throw Error("ProviderJobUnknown");
  });
  const saved = rows();
  await expect(run(discover)).rejects.toThrow("ProviderJobUnknown");
  expect(lookup.status).toHaveBeenCalledWith("discover", identity(), startedAt);
  expect(rows()).toEqual(saved);
  expect(lookup.health).not.toHaveBeenCalled();
  lookup.status = vi.fn(async (id) => ({ id, status: "IN_PROGRESS" }));
  expect(await run(discover)).toMatchObject({ outcome: "provider-id", providerId: "discover" });
  expect((await slot()).runpodId).toBe("discover");
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
});
it("records an attested non-acceptance once with immutable audit evidence", async () => {
  expect(await run(replacement())).toMatchObject({
    outcome: "not-submitted",
    resubmitted: false,
    pollingStarted: false,
  });
  expect(await job()).toMatchObject({
    oneSubmissionAllowed: true,
    status: "paused",
    revision: 4,
    // The chunk is back in the pool: resume submits it once more, with a new intent.
    parallelSlots: [],
  });
  await expect(run(replacement())).rejects.toThrow("UnknownSubmissionRequired");
  expect((await store.list(pk, "RECONCILIATION#")).length).toBe(1);
  expect(await store.get(pk, `RECONCILIATION_REQUEST#${jobId}#${identity().requestToken}`)).toMatchObject({
    request: identity(),
    decision: (await job()).submissionReconciliation,
  });
  expect(resumePolling).not.toHaveBeenCalled();
  expect(lookup.status).not.toHaveBeenCalled();
});
it("refuses a second decision while the first allowance is unspent", async () => {
  await change({ oneSubmissionAllowed: true });
  const saved = rows();
  for (const d of [replacement(), replacement("ttl-expired"), decision]) {
    await expect(run(d)).rejects.toThrow("DecisionAlreadyRecorded");
  }
  expect(rows()).toEqual(saved);
  expect(lookup.health).not.toHaveBeenCalled();
  expect(lookup.status).not.toHaveBeenCalled();
});
it("refuses a second not-submitted decision after resume consumes the flag", async () => {
  await run(replacement());
  const granted = await job();
  await change({
    status: "queued",
    revision: granted.revision + 1,
    oneSubmissionAllowed: undefined,
    error: undefined,
  });
  const resumed = await job();
  vi.mocked(lookup.health).mockClear();
  await expect(run(replacement())).rejects.toThrow("UnknownSubmissionRequired");
  expect(await job()).toEqual(resumed);
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
  expect(lookup.health).not.toHaveBeenCalled();
});
it("grants a replacement once the request can neither start nor still be running", async () => {
  await changeSlot({ submissionStartedAt: before(RUNPOD_SETTLED_AFTER_MS) });
  await change({ computeSeconds: 420, gpuBudgetReservedSeconds: 840, gpuSubmissions: 2 });
  expect(await run(replacement("ttl-expired"))).toMatchObject({ outcome: "not-submitted", resubmitted: false });
  expect(await job()).toMatchObject({
    oneSubmissionAllowed: true,
    status: "paused",
    revision: 4,
    parallelSlots: [],
    // What was reserved for the lost request stays reserved.
    computeSeconds: 420,
    gpuBudgetReservedSeconds: 840,
    gpuSubmissions: 2,
    submissionReconciliation: { reason: "ttl-expired", at: now, revision: 4 },
  });
  expect(lookup.health).toHaveBeenCalledOnce();
  expect(lookup.status).not.toHaveBeenCalled();
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
});
it("measures a request's settle time from the time limits its identity recorded", async () => {
  const limits = { executionTimeoutMs: 60_000, ttlMs: 600_000 };
  const settled = runpodSettledAfterMs(limits);
  expect(settled).toBeLessThan(RUNPOD_SETTLED_AFTER_MS);
  await changeSlot({ providerSubmission: { ...identity(), ...limits }, submissionStartedAt: before(settled - 1) });
  await expect(run(replacement("ttl-expired"))).rejects.toThrow("SubmissionTtlNotElapsed");
  await changeSlot({ submissionStartedAt: before(settled) });
  expect(await run(replacement("ttl-expired"))).toMatchObject({ outcome: "not-submitted", resubmitted: false });
});
it.each([
  undefined,
  "",
  "invalid",
  now,
  "2026-09-26T00:00:00.000Z",
  before(RUNPOD_SETTLED_AFTER_MS - 1),
  before(60_000),
])(
  "refuses ttl-expired before the request has settled: %s",
  async (submissionStartedAt) => {
    await changeSlot({ submissionStartedAt } as Partial<SearchSlot>);
    const saved = rows();
    await expect(run(replacement("ttl-expired"))).rejects.toThrow(
      "SubmissionTtlNotElapsed",
    );
    expect(rows()).toEqual(saved);
    expect((await job()).oneSubmissionAllowed).toBeUndefined();
    expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(0);
    expect(lookup.health).not.toHaveBeenCalled();
  },
);
it("refuses ttl-expired on an invalid decision time", async () => {
  await expect(
    reconcileUnknownSubmission({
      store, owner, jobId, decision: replacement("ttl-expired"), lookup, now: "not a time",
      log: () => {}, resumePolling, pollingAllowed: () => true, maxActiveJobs: null,
    }),
  ).rejects.toThrow("InvalidTime");
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
});
it.each(["2026-09-18T01:00:00Z", "2025-09-18T01:00:00Z"])("permits an older request after drain: %s", async (submissionStartedAt) => {
  await changeSlot({ submissionStartedAt });
  await run(replacement("ttl-expired"));
  expect(lookup.health).toHaveBeenCalledOnce();
  expect((await job()).oneSubmissionAllowed).toBe(true);
});
for (const reason of ["rejected-before-acceptance", "ttl-expired"] as const) {
  it.each([
    { inQueue: 1, inProgress: 0 },
    { inQueue: 0, inProgress: 1 },
  ])(`refuses a ${reason} replacement until actual queue drain %j`, async (jobs) => {
    lookup.health = vi.fn(async () => ({ jobs }));
    const saved = rows();
    await expect(run(replacement(reason))).rejects.toThrow("EndpointNotDrained");
    expect(rows()).toEqual(saved);
  });
  it(`does not treat a failed health read as a drained endpoint for ${reason}`, async () => {
    lookup.health = vi.fn(async () => {
      throw Error("ProviderHealthUnavailable");
    });
    const saved = rows();
    await expect(run(replacement(reason))).rejects.toThrow("ProviderHealthUnavailable");
    expect(rows()).toEqual(saved);
  });
}
it("does not waive drain for old requests", async () => {
  lookup.health = vi.fn(async () => ({ jobs: { inQueue: 0, inProgress: 1 } }));
  await changeSlot({ submissionStartedAt: "2025-09-18T01:00:00Z" });
  await expect(run(replacement("ttl-expired"))).rejects.toThrow("EndpointNotDrained");
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(0);
});
it("never infers permission from an empty health response without an operator decision", async () => {
  await expect(run({} as ReconciliationDecision)).rejects.toThrow();
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
});
it("rejects decisions lacking evidence", async () => {
  await expect(run({ ...replacement(), evidence: "" })).rejects.toThrow();
  await expect(run({ ...replacement(), operator: "" })).rejects.toThrow();
  await expect(run({ ...decision, evidence: "line\nbreak" })).rejects.toThrow();
  expect(lookup.health).not.toHaveBeenCalled();
  expect(lookup.status).not.toHaveBeenCalled();
});
it.each(["batch-window-elapsed", "discover", "", undefined])(
  "has no not-submitted reason %j",
  async (reason) => {
    const d = { ...replacement("ttl-expired"), reason } as unknown as ReconciliationDecision;
    expect(reconciliationDecisionSchema.safeParse(d).success).toBe(false);
    await changeSlot({ submissionStartedAt: "2025-09-18T01:00:00Z" });
    const saved = rows();
    await expect(run(d)).rejects.toThrow();
    expect(rows()).toEqual(saved);
    expect(lookup.health).not.toHaveBeenCalled();
  },
);
it("atomically permits only one competing reconciliation", async () => {
  const results = await Promise.allSettled([
    run(replacement()),
    run(replacement()),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect((await store.list(pk, "RECONCILIATION#")).length).toBe(1);
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(1);
});
it("atomically limits competing settled-request decisions to one allowance", async () => {
  const results = await Promise.allSettled([
    run(replacement("ttl-expired")),
    run(replacement("ttl-expired")),
    run(replacement()),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(1);
});
it("does not overwrite a concurrent pause/revision change", async () => {
  lookup.health = vi.fn(async () => {
    await change({ revision: 99 });
    return { jobs: { inQueue: 0, inProgress: 0 } };
  });
  await expect(run(replacement())).rejects.toThrow();
  expect((await job()).revision).toBe(99);
  expect((await store.list(pk, "RECONCILIATION#")).length).toBe(0);
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(0);
});
it("requires the records collection before opening credentials in the CLI", async () => {
  const old = process.env.RECORDS_COLLECTION;
  delete process.env.RECORDS_COLLECTION;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await reconcileSubmissionCli([owner, jobId]);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("RecordsCollectionRequired"),
    );
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = 0;
    stderr.mockRestore();
    if (old === undefined) delete process.env.RECORDS_COLLECTION;
    else process.env.RECORDS_COLLECTION = old;
  }
});

it.each([400, 429, 499])(
  "grants immediately for recorded HTTP %s and audits the status",
  async (httpStatus) => {
    await changeSlot({ submissionStartedAt: now });
    await run({ ...replacement(), httpStatus });
    expect((await job()).oneSubmissionAllowed).toBe(true);
    expect((await job()).submissionReconciliation).toMatchObject({
      httpStatus,
      operator: "operator@example",
      evidence: "audit://incident/1",
      at: now,
      revision: 4,
    });
    const audit = await store.list(pk, "RECONCILIATION#");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.decision).toEqual((await job()).submissionReconciliation);
  },
);
it.each([399, 500, 503, undefined, 400.5, "timeout", "ECONNRESET", "429"])(
  "refuses immediate recovery with invalid/missing status %s",
  async (httpStatus) => {
    await changeSlot({ submissionStartedAt: now });
    const saved = await job();
    await expect(
      run({ ...replacement(), httpStatus } as ReconciliationDecision),
    ).rejects.toThrow();
    expect(await job()).toEqual(saved);
    expect(lookup.health).not.toHaveBeenCalled();
    expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(0);
  },
);
it("does not let a 4xx field bypass the TTL-expired mode", async () => {
  await changeSlot({ submissionStartedAt: now });
  await expect(
    run({ ...replacement("ttl-expired"), httpStatus: 400 }),
  ).rejects.toThrow();
  await changeSlot({ submissionStartedAt: "2025-09-18T01:00:00Z" });
  await expect(
    run({ ...replacement("ttl-expired"), httpStatus: 400 }),
  ).rejects.toThrow();
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
  expect(lookup.health).not.toHaveBeenCalled();
});

it.each([
  ["a row of the AWS Batch provider", { computeProvider: "aws-batch" }],
  ["a row of the earlier Runpod provider", { computeProvider: "runpod" }],
  ["a row that names no provider", { computeProvider: undefined }],
  ["a chunk without this provider's request identity", {
    parallelSlots: [{ stage: "pinning", attempt: 0, submissionStartedAt: startedAt }],
  }],
  ["a chunk carrying an AWS Batch identity", {
    computeProvider: "aws-batch",
    parallelSlots: [{
      stage: "pinning", attempt: 0, submissionStartedAt: startedAt,
      batchSubmission: { jobName: "qsb-test", inputSha256: "a".repeat(64), inputKey: "inputs/test.json", queue: "queue", definition: "definition" },
    }],
  }],
  ["one such chunk beside a current one", {
    parallelSlots: [
      { stage: "pinning", attempt: 0, providerSubmission: identity(), submissionStartedAt: startedAt },
      { stage: "pinning", attempt: 1, submissionStartedAt: startedAt, runpodId: "provider-1" },
    ],
  }],
  ["a single-submission row with an unknown outcome", { parallelSlots: undefined, submissionStartedAt: startedAt }],
  ["a single-submission row with a provider id", { parallelSlots: undefined, status: "searching", runpodId: "provider-1", error: undefined }],
] as [string, Partial<Job>][])("refuses and leaves untouched %s", async (_name, extra) => {
  await change(extra);
  const saved = rows();
  for (const d of [decision, replacement(), replacement("ttl-expired")])
    await expect(run(d)).rejects.toThrow("RetiredProviderWork");
  expect(rows()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
  expect(resumePolling).not.toHaveBeenCalled();
});
it("refuses a job with no chunk in flight", async () => {
  await change({ parallelSlots: [] });
  const saved = rows();
  for (const d of [decision, replacement(), replacement("ttl-expired")])
    await expect(run(d)).rejects.toThrow("UnknownSubmissionRequired");
  expect(rows()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
});
it("refuses a job without a solver pin, or pinned to a release this deployment doesn't search", async () => {
  await change({ solver: undefined });
  const unpinned = rows();
  await expect(run()).rejects.toThrow("SolverPinRequired");
  await expect(run(replacement())).rejects.toThrow("SolverPinRequired");
  expect(rows()).toEqual(unpinned);
  await change({ solver: pinSolver(fixtureVault, retiredFixture.id) });
  const retired = rows();
  await expect(run()).rejects.toThrow("SolverRuntimeMismatch");
  await expect(run(replacement())).rejects.toThrow("SolverRuntimeMismatch");
  expect(rows()).toEqual(retired);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
});
it("names a pin to a release this deployment no longer registers, as after a re-pin", async () => {
  const pin = pinSolver(fixtureVault, retiredFixture.id);
  await change({ solver: { ...pin, descriptor: { ...pin.descriptor, id: "gone-test" } } as Job["solver"] });
  const saved = rows();
  for (const d of [decision, replacement()]) {
    const refused = run(d);
    await expect(refused).rejects.toBeInstanceOf(ReconciliationError);
    await expect(refused).rejects.toThrow("UnsupportedSolverRelease");
  }
  expect(rows()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
});
it("refuses a vault of another network", async () => {
  const vault = (await store.get(pk, "VAULT#v"))!;
  await store.put({ ...vault, version: 1, vault: { ...fixtureVault, network: "testnet4" } }, 0);
  await expect(run()).rejects.toThrow("VaultNetworkMismatch");
  await expect(run(replacement())).rejects.toThrow("VaultNetworkMismatch");
  expect(lookup.status).not.toHaveBeenCalled();
});

it("permits only one concurrent recorded-ID polling restart", async () => {
  await change({ status: "searching" });
  await changeSlot({ runpodId: "provider-1" });
  const results = await Promise.allSettled([run(), run()]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(resumePolling).toHaveBeenCalledTimes(1);
  expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(1);
  expect(await job()).toMatchObject({ revision: 4, parallelSlots: [{ runpodId: "provider-1" }] });
});
it.each([
  { revision: 99, status: "paused" as const },
  { owner: "different-owner" },
])(
  "does not overwrite a concurrent recorded job change: %j",
  async (update) => {
    await change({ status: "searching" });
    await changeSlot({ runpodId: "provider-1" });
    lookup.status = vi.fn(async (id) => {
      await change(update);
      return { id, status: "IN_PROGRESS" };
    });
    await expect(run()).rejects.toThrow();
    expect(await job()).toMatchObject(update);
    expect(await store.list(pk, "RECONCILIATION#")).toHaveLength(0);
    expect(resumePolling).not.toHaveBeenCalled();
  },
);
it("rejects a recorded job stored under the wrong owner before provider reads", async () => {
  await change({ status: "searching", owner: "different-owner" });
  await changeSlot({ runpodId: "provider-1" });
  await expect(run()).rejects.toThrow("JobIdentityMismatch");
  expect(lookup.status).not.toHaveBeenCalled();
  expect(resumePolling).not.toHaveBeenCalled();
});

it("permits one replacement for each separate uncertain request, never twice for the same request", async () => {
  const original = await slot();
  const second = { ...original, attempt: 1, providerSubmission: identity(2) };
  const reasons = ["ttl-expired", "rejected-before-acceptance"] as const;
  await run(replacement("ttl-expired"));
  // The chunk left the job with the decision: there is nothing unknown to decide again.
  await expect(run(replacement("ttl-expired"))).rejects.toThrow("UnknownSubmissionRequired");
  // Resume consumes the allowance; the next paid intent is a new request with its own token.
  // Its separate lost response needs its own recovery.
  await change({ oneSubmissionAllowed: undefined, parallelSlots: [second], gpuBudgetReservedSeconds: 840 });
  await run(replacement("rejected-before-acceptance"));
  // Either token seen again, under either reason: its one replacement is spent.
  for (const seen of [original, second]) {
    await change({ oneSubmissionAllowed: undefined, parallelSlots: [seen] });
    for (const reason of reasons)
      await expect(run(replacement(reason))).rejects.toThrow("ReplacementAlreadyUsed");
  }
  expect((await job()).gpuBudgetReservedSeconds).toBe(840);
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
  const audits = await store.list(pk, `RECONCILIATION_REQUEST#${jobId}#`);
  expect(audits).toHaveLength(2);
  for (const audit of audits) expect(audit).not.toHaveProperty("expiresAt");
  expect(audits.map((row) => (row.request as ProviderSubmissionIdentity).requestToken).sort()).toEqual(
    [identity(1).requestToken, identity(2).requestToken].sort(),
  );
  expect(audits.map((row) => row.sk).sort()).toEqual(
    [identity(1), identity(2)].map((id) => `RECONCILIATION_REQUEST#${jobId}#${id.requestToken}`).sort(),
  );
});
it("rejects concurrent identity mutation without spending an allowance", async () => {
  lookup.health = vi.fn(async () => {
    await changeSlot({ providerSubmission: identity(2) });
    return { jobs: { inQueue: 0, inProgress: 0 } };
  });
  await expect(run(replacement("ttl-expired"))).rejects.toThrow();
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(0);
  expect((await job()).oneSubmissionAllowed).toBeUndefined();
  expect((await slot()).providerSubmission).toEqual(identity(2));
});

it("re-claims the owner's withdrawal slot when attaching an ID makes a paused job searching", async () => {
  const attach = (maxActiveJobs: number) =>
    reconcileUnknownSubmission({
      store, owner, jobId, decision, lookup, now, log: () => {}, resumePolling, pollingAllowed: () => true, maxActiveJobs,
    });
  await store.put({ pk, sk: "JOB#other", version: 0, job: { id: "other", status: "searching" } });
  const saved = rows();
  await expect(attach(1)).rejects.toThrow("OwnerActiveWithdrawalLimit");
  expect(rows()).toEqual(saved);
  expect(resumePolling).not.toHaveBeenCalled();
  const atomicPut = vi.spyOn(store, "atomicPut");
  expect(await attach(2)).toMatchObject({ outcome: "provider-id" });
  expect(atomicPut.mock.calls[0][0].map((w) => w.row.sk)).toContain(ACTIVE_JOBS_SK);
  expect(await job()).toMatchObject({ status: "searching", parallelSlots: [{ runpodId: "provider-1" }] });
  expect(await store.get(pk, ACTIVE_JOBS_SK)).toMatchObject({ version: 0, jobId });
});
it("claims no slot for a not-submitted decision, which leaves the job paused", async () => {
  await store.put({ pk, sk: "JOB#other", version: 0, job: { id: "other", status: "searching" } });
  await reconcileUnknownSubmission({
    store, owner, jobId, decision: replacement(), lookup, now, log: () => {}, resumePolling, pollingAllowed: () => true, maxActiveJobs: 1,
  });
  expect(await job()).toMatchObject({ status: "paused", oneSubmissionAllowed: true });
  expect(await store.get(pk, ACTIVE_JOBS_SK)).toBeUndefined();
});
it("counts a reconciled job whose claim the query sees only half", async () => {
  const paused = (await store.get(pk, sk))!;
  await reconcileUnknownSubmission({
    store, owner, jobId, decision, lookup, now, log: () => {}, resumePolling, pollingAllowed: () => true, maxActiveJobs: 1,
  });
  expect(await store.get(pk, ACTIVE_JOBS_SK)).toMatchObject({ jobId, jobVersion: paused.version + 1 });
  // Separate reads see different moments: the fence write is visible, the job still at its pre-claim, paused version.
  const list = store.list.bind(store);
  vi.spyOn(store, "list").mockImplementation(async (rowPk, prefix) =>
    (await list(rowPk, prefix)).map((row) => (row.sk === sk ? paused : row)),
  );
  expect(await claimWithdrawalSlot(store, owner, "next", 1, 0)).toBeUndefined();
});
it.each([0, -1, 1.5])("refuses a malformed explicit limit %s before writing", async (maxActiveJobs) => {
  const saved = rows();
  await expect(
    reconcileUnknownSubmission({
      store, owner, jobId, decision, lookup, now, log: () => {}, resumePolling, pollingAllowed: () => true, maxActiveJobs,
    }),
  ).rejects.toThrow("OwnerMaxActiveJobsInvalid");
  expect(rows()).toEqual(saved);
});
