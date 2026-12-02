import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture] };
});
// Reconciling one unknown chunk of a parallel search. Synthetic IDs only.
import { type Job, type ProviderSubmissionIdentity, type SearchSlot } from "../src/lib/model";
import { pinSolver } from "../src/lib/provenance";
import { MemoryStore } from "../server/store";
import { runpodSettledAfterMs } from "../server/runpod";
// The settle time of the test requests, from the time limits their identities record.
const RUNPOD_SETTLED_AFTER_MS = runpodSettledAfterMs({ executionTimeoutMs: 420_000, ttlMs: 2_220_000 });
import {
  reconcileUnknownSubmission,
  type ReconciliationDecision,
  type SubmissionLookup,
} from "../server/reconcile-submission";
import { fixtureVault, servedFixture } from "./solver-fixture";

const owner = "owner-1",
  jobId = "job-1",
  pk = `OWNER#${owner}`,
  sk = `JOB#${jobId}`;
const now = "2026-09-29T01:00:00.000Z";
const before = (ms: number) => new Date(Date.parse(now) - ms).toISOString();
const longAgo = "2026-09-28T00:00:00.000Z";
const identity = (n: number): ProviderSubmissionIdentity => ({
  endpointId: "ep0synthetic01",
  requestToken: `0000000${n}-0000-4000-8000-000000000000`,
  inputSha256: String(n).repeat(64),
  executionTimeoutMs: 420_000,
  ttlMs: 2_220_000,
});
const slot = (attempt: number, id?: string, startedAt = longAgo): SearchSlot => ({
  stage: "pinning",
  attempt,
  providerSubmission: identity(attempt),
  submissionStartedAt: startedAt,
  ...(id ? { runpodId: id } : {}),
});
const expired = { kind: "not-submitted", reason: "ttl-expired", operator: "op", evidence: "audit://2" } as const;
const rejected = { kind: "not-submitted", reason: "rejected-before-acceptance", httpStatus: 400, operator: "op", evidence: "audit://3" } as const;
const attach = (providerId: string) => ({ kind: "provider-id", providerId, operator: "op", evidence: "audit://1" }) as const;
let store: MemoryStore;
let lookup: SubmissionLookup;
const resumePolling = vi.fn(async () => ({ started: true }));
const job = async () => (await store.get(pk, sk))!.job as Job;
const rows = () => structuredClone([...store.rows]);
const run = (decision: ReconciliationDecision) =>
  reconcileUnknownSubmission({
    store, owner, jobId, decision, lookup, now,
    log: () => {}, resumePolling, pollingAllowed: () => true, maxActiveJobs: null,
  });
async function seed(slots: SearchSlot[], extra: Partial<Job> = {}) {
  await store.put({
    pk, sk, version: 0,
    job: {
      id: jobId, owner, vaultId: "v", status: "paused", stage: "pinning", attempt: 0,
      revision: 3, computeSeconds: 0, manifestHash: "a".repeat(64), manifest: {},
      error: "Submission outcome unknown. Reconcile compute provider before resuming.",
      computeProvider: "runpod-serverless", solver: pinSolver(fixtureVault, servedFixture.id),
      parallelSlots: slots, updatedAt: now, createdAt: now, ...extra,
    } as Job,
  });
  await store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
}
beforeEach(() => {
  store = new MemoryStore();
  vi.clearAllMocks();
  lookup = {
    status: vi.fn(async (id) => ({ id, status: "IN_PROGRESS" })),
    health: vi.fn(async () => ({ jobs: { inQueue: 0, inProgress: 0 } })),
  };
});

it("attaches the operator's provider ID to the one unknown chunk, read with that chunk's identity and start time", async () => {
  await seed([slot(0, "c0"), slot(1, undefined, before(60_000)), slot(2, "c2")]);
  expect(await run(attach("found-1")))
    .toMatchObject({ outcome: "provider-id", providerId: "found-1", resubmitted: false });
  expect(lookup.status).toHaveBeenCalledTimes(1);
  expect(lookup.status).toHaveBeenCalledWith("found-1", identity(1), before(60_000));
  const saved = await job();
  expect(saved.status).toBe("searching");
  expect(saved.parallelSlots!.map((s) => [s.attempt, s.runpodId])).toEqual([[0, "c0"], [1, "found-1"], [2, "c2"]]);
  expect(saved.runpodId).toBeUndefined();
  expect(saved.oneSubmissionAllowed).toBeUndefined();
  expect(lookup.health).not.toHaveBeenCalled();
});

it("refuses a provider ID the provider can't bind to that chunk, leaving every chunk as it was", async () => {
  await seed([slot(0, "c0"), slot(1)]);
  const saved = rows();
  for (const reason of ["ProviderJobUnknown", "ProviderRequestIdentityMismatch", "ComputeOutputIdentityMismatch"]) {
    lookup.status = vi.fn(async () => {
      throw Error(reason);
    });
    await expect(run(attach("found-1"))).rejects.toThrow(reason);
  }
  lookup.status = vi.fn(async (id) => ({ id, status: "TIMED_OUT", expired: true as const }));
  await expect(run(attach("found-1"))).rejects.toThrow("ProviderJobExpired");
  expect(rows()).toEqual(saved);
  expect(resumePolling).not.toHaveBeenCalled();
});

it("restarts polling for an ID a chunk already holds, without touching the others", async () => {
  await seed([slot(0, "c0"), slot(1, "c1")], { status: "searching", error: undefined });
  expect(await run(attach("c1"))).toMatchObject({ outcome: "provider-id", providerId: "c1", pollingStarted: true });
  expect(lookup.status).toHaveBeenCalledWith("c1", identity(1), longAgo);
  expect((await job()).parallelSlots).toEqual([slot(0, "c0"), slot(1, "c1")]);
  expect((await job()).revision).toBe(4);
  await expect(run(attach("c9"))).rejects.toThrow("UnknownSubmissionRequired");
});

it("a not-submitted decision returns only that chunk to the pool, measured from its own start time", async () => {
  await seed([slot(0, "c0"), slot(1, undefined, before(RUNPOD_SETTLED_AFTER_MS))]);
  await expect(run(expired)).resolves.toMatchObject({ outcome: "not-submitted", resubmitted: false });
  const saved = await job();
  expect(saved.parallelSlots).toEqual([slot(0, "c0")]);
  expect(saved).toMatchObject({ oneSubmissionAllowed: true, status: "paused" });
  const request = await store.get(pk, `RECONCILIATION_REQUEST#${jobId}#${identity(1).requestToken}`);
  expect(request).toMatchObject({ request: identity(1) });
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(1);
});

it("refuses ttl-expired until that chunk's own request has settled, however old the other chunks are", async () => {
  await seed([slot(0, "c0"), slot(1, undefined, before(RUNPOD_SETTLED_AFTER_MS - 1))]);
  const saved = rows();
  await expect(run(expired)).rejects.toThrow("SubmissionTtlNotElapsed");
  expect(rows()).toEqual(saved);
  expect(lookup.health).not.toHaveBeenCalled();
});

it("a recorded rejection returns that chunk at once, and only once for its request", async () => {
  await seed([slot(1, undefined, now)]);
  await run(rejected);
  expect(await job()).toMatchObject({ oneSubmissionAllowed: true, parallelSlots: [] });
  const granted = (await store.get(pk, sk))!;
  // The same request token in flight again never earns a second replacement.
  await store.put(
    { ...granted, version: granted.version + 1, job: { ...(granted.job as Job), oneSubmissionAllowed: undefined, parallelSlots: [slot(1, undefined, longAgo)] } },
    granted.version,
  );
  await expect(run(rejected)).rejects.toThrow("ReplacementAlreadyUsed");
  await expect(run(expired)).rejects.toThrow("ReplacementAlreadyUsed");
  expect(await store.list(pk, "RECONCILIATION_REQUEST#")).toHaveLength(1);
});

it("refuses while other chunks still run, and when more than one chunk is unknown", async () => {
  await seed([slot(0, "c0"), slot(1)]);
  lookup.health = vi.fn(async () => ({ jobs: { inQueue: 0, inProgress: 1 } }));
  for (const decision of [expired, rejected])
    await expect(run(decision)).rejects.toThrow("EndpointNotDrained");
  expect((await job()).parallelSlots).toHaveLength(2);
  store = new MemoryStore();
  await seed([slot(0), slot(1)]);
  const saved = rows();
  for (const decision of [attach("found-1"), expired, rejected])
    await expect(run(decision)).rejects.toThrow("SingleUnknownSubmissionRequired");
  expect(rows()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
});

it("refuses a job that holds a chunk of a retired provider beside the unknown one", async () => {
  const retired: SearchSlot = {
    stage: "pinning", attempt: 0, submissionStartedAt: longAgo, runpodId: "c0",
    batchSubmission: { jobName: "qsb-test", inputSha256: "a".repeat(64), inputKey: "inputs/0.json", queue: "queue", definition: "definition" },
  };
  await seed([retired, slot(1)]);
  const saved = rows();
  for (const decision of [attach("found-1"), expired, rejected])
    await expect(run(decision)).rejects.toThrow("RetiredProviderWork");
  expect(rows()).toEqual(saved);
  expect(lookup.status).not.toHaveBeenCalled();
  expect(lookup.health).not.toHaveBeenCalled();
});
