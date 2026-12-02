import { afterEach, expect, it, vi } from "vitest";
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture] };
});
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { Signer } from "bip322-js";
import { createApp } from "../server/app";
import { MemoryStore } from "../server/store";
import type { Job, SearchSlot } from "../src/lib/model";
import { pinSolver } from "../src/lib/provenance";
import { RETIRED_PROVIDER, UNKNOWN_SUBMISSION } from "../server/parallel-search";
import { reconcileUnknownSubmission } from "../server/reconcile-submission";
import { fixtureVault, servedFixture } from "./solver-fixture";

const key = new Uint8Array(32).fill(7),
  pub = secp256k1.getPublicKey(key);
const address = btc.p2wpkh(pub).address!;
const post = (path: string, body: unknown, token?: string) =>
  new Request("https://qsb.invalid/api" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const pk = `OWNER#${address}`;
/** A chunk saved before a paid POST whose outcome was never recorded. */
const unknownChunk: SearchSlot = {
  stage: "pinning",
  attempt: 0,
  providerSubmission: {
    endpointId: "ep0synthetic01",
    requestToken: "00000000-0000-4000-8000-000000000001",
    inputSha256: "a".repeat(64),
    executionTimeoutMs: 420_000,
    ttlMs: 2_220_000,
  },
  submissionStartedAt: "2026-09-24T00:00:00.000Z",
};
async function session() {
  const store = new MemoryStore();
  const app = createApp(store, { enabled: true });
  const challenge = await (await app.request(post("/auth/challenge", { address }))).json();
  const signature = Signer.sign(btc.WIF().encode(key), address, challenge.message);
  const { token } = await (
    await app.request(post("/auth/verify", { id: challenge.id, signature }))
  ).json();
  const resume = (jobId: string) => app.request(post(`/jobs/${jobId}/resume`, {}, token));
  return { store, resume };
}
const pausedJob = (id: string, extra: Partial<Job>) =>
  ({
    id,
    owner: address,
    vaultId: "v",
    createdAt: "2026-09-24T00:00:00.000Z",
    updatedAt: "2026-09-24T00:00:00.000Z",
    status: "paused",
    stage: "pinning",
    manifest: {},
    manifestHash: "a".repeat(64),
    attempt: 0,
    computeSeconds: 0,
    revision: 0,
    ...extra,
  }) as Job;

// A paid submission is never repeated: an unknown one blocks resume until an operator records
// that nothing was submitted, and an allowance alone isn't that record.
it("refuses to resume an unknown submission even when an allowance is set without a decision", async () => {
  const { store, resume } = await session();
  const jobId = "unknown-job";
  const job = pausedJob(jobId, {
    error: UNKNOWN_SUBMISSION,
    computeProvider: "runpod-serverless",
    parallelSlots: [unknownChunk],
  });
  await store.put({ pk: `OWNER#${address}`, sk: `JOB#${jobId}`, version: 0, job });
  expect((await resume(jobId)).status).toBe(409);
  await store.put(
    { pk: `OWNER#${address}`, sk: `JOB#${jobId}`, version: 1, job: { ...job, oneSubmissionAllowed: true } },
    0,
  );
  const resumed = await resume(jobId);
  expect(resumed.status).toBe(409);
  expect(await resumed.json()).toEqual({
    error: "Reconcile the unknown compute provider submission before retrying.",
    code: "reconcile_required",
  });
  const kept = (await store.get(`OWNER#${address}`, `JOB#${jobId}`))?.job as Job;
  expect(kept.status).toBe("paused");
  expect(kept.oneSubmissionAllowed).toBe(true);
  const row = (await store.get(`OWNER#${address}`, `JOB#${jobId}`))!;
  await store.put(
    {
      ...row,
      version: row.version + 1,
      job: {
        ...kept,
        // The decision returns the chunk to the pool.
        parallelSlots: [],
        submissionReconciliation: {
          kind: "not-submitted",
          reason: "rejected-before-acceptance",
          operator: "operator@example",
          evidence: "audit://incident/1",
          at: new Date().toISOString(),
          revision: kept.revision,
        },
      },
    },
    row.version,
  );
  const allowed = await resume(jobId);
  expect(allowed.status).toBe(202);
  const queued = (await store.get(`OWNER#${address}`, `JOB#${jobId}`))!.job as Job;
  expect(queued.oneSubmissionAllowed).toBeUndefined();
  expect(queued).toMatchObject({ status: "queued", parallelSlots: [], retryRequested: true });
  // The allowance is spent: the same unknown outcome blocks again.
  expect((await resume(jobId)).status).toBe(409);
  const again = (await store.get(`OWNER#${address}`, `JOB#${jobId}`))!;
  await store.put(
    { ...again, version: again.version + 1, job: { ...queued, status: "paused", error: job.error } },
    again.version,
  );
  expect((await resume(jobId)).status).toBe(409);
});

it("resumes once after an operator's not-submitted decision, and never again on the same decision", async () => {
  const { store, resume } = await session();
  const jobId = "decided-job";
  const job = pausedJob(jobId, {
    error: UNKNOWN_SUBMISSION,
    computeProvider: "runpod-serverless",
    solver: pinSolver(fixtureVault, servedFixture.id),
    parallelSlots: [unknownChunk],
  });
  await store.put({ pk, sk: `JOB#${jobId}`, version: 0, job });
  await store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
  expect(await (await resume(jobId)).json()).toMatchObject({ code: "reconcile_required" });
  const lookup = {
    status: vi.fn(async (id: string) => ({ id, status: "IN_PROGRESS" })),
    health: vi.fn(async () => ({ jobs: { inQueue: 0, inProgress: 0 } })),
  };
  await reconcileUnknownSubmission({
    store,
    owner: address,
    jobId,
    decision: {
      kind: "not-submitted",
      reason: "rejected-before-acceptance",
      httpStatus: 400,
      operator: "operator@example",
      evidence: "audit://incident/1",
    },
    lookup,
    log: () => {},
    resumePolling: vi.fn(),
    maxActiveJobs: null,
  });
  expect((await resume(jobId)).status).toBe(202);
  const queued = (await store.get(pk, `JOB#${jobId}`))!;
  expect(queued.job).toMatchObject({ status: "queued", parallelSlots: [] });
  expect((queued.job as Job).oneSubmissionAllowed).toBeUndefined();
  // Nothing is left to resume, and a later unknown outcome is not covered by the spent decision.
  expect(await (await resume(jobId)).json()).toMatchObject({ code: "job_state_invalid" });
  await store.put(
    {
      ...queued,
      version: queued.version + 1,
      job: { ...(queued.job as Job), status: "paused", error: UNKNOWN_SUBMISSION, parallelSlots: [{ ...unknownChunk, attempt: 1 }] },
    },
    queued.version,
  );
  const blocked = await resume(jobId);
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ code: "reconcile_required" });
});

const batchIdentity = { jobName: "qsb-test", inputSha256: "a".repeat(64), inputKey: "inputs/test.json", queue: "queue", definition: "definition" };
const decided = {
  oneSubmissionAllowed: true as const,
  submissionReconciliation: {
    kind: "not-submitted" as const,
    reason: "rejected-before-acceptance" as const,
    operator: "operator@example",
    evidence: "audit://incident/1",
    at: "2026-09-24T00:00:00.000Z",
    revision: 0,
  },
};
it.each([
  // Whatever the pause reason says now: the flags, not the message, hold the review.
  ["a held GPU-candidate review", { error: "Paused by owner.", reviewHeld: true }],
  ["a changed grinder image", { error: "Paused by owner.", grinderImageChanged: true }],
  ["chunks an AWS Batch deployment submitted", {
    error: RETIRED_PROVIDER,
    computeProvider: "aws-batch",
    parallelSlots: [{ stage: "pinning", attempt: 0, batchSubmission: batchIdentity, submissionStartedAt: "2026-09-24T00:00:00.000Z", runpodId: "batch-job-1" }],
  }],
  ["a chunk without this provider's request identity", {
    error: "Compute interrupted. Resume will repeat this bounded range without skipping it.",
    computeProvider: "runpod-serverless",
    parallelSlots: [{ ...unknownChunk, runpodId: "provider-1" }, { stage: "pinning", attempt: 1, submissionStartedAt: "2026-09-24T00:00:00.000Z", runpodId: "provider-2" }],
  }],
  ["current chunks on a row that names another provider", {
    error: "Paused by owner.",
    computeProvider: "runpod",
    parallelSlots: [{ ...unknownChunk, runpodId: "provider-1" }],
  }],
  ["a single-submission provider ID", { error: RETIRED_PROVIDER, computeProvider: "aws-batch", runpodId: "batch-job-1", batchSubmission: batchIdentity }],
  ["a single unknown submission with a recorded not-submitted decision", {
    error: UNKNOWN_SUBMISSION,
    computeProvider: "aws-batch",
    batchSubmission: batchIdentity,
    submissionStartedAt: "2026-09-24T00:00:00.000Z",
    ...decided,
  }],
  ["an unknown AWS Batch chunk with a recorded not-submitted decision", {
    error: UNKNOWN_SUBMISSION,
    computeProvider: "aws-batch",
    parallelSlots: [{ stage: "pinning", attempt: 0, batchSubmission: batchIdentity, submissionStartedAt: "2026-09-24T00:00:00.000Z" }],
    ...decided,
  }],
] as [string, Partial<Job>][])("refuses to resume a job holding %s, and writes nothing", async (_name, extra) => {
  const { store, resume } = await session();
  const jobId = "retired-job";
  await store.put({ pk, sk: `JOB#${jobId}`, version: 0, job: pausedJob(jobId, extra) });
  await store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
  const before = structuredClone([...store.rows].filter(([name]) => name.startsWith(pk)));
  const refused = await resume(jobId);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "This failure needs operator review.", code: "operator_review_required" });
  expect([...store.rows].filter(([name]) => name.startsWith(pk))).toEqual(before);
});
