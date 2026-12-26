import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture, retiredFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture, retiredFixture] };
});
vi.mock("../server/store", async (original) => {
  const actual = await original<typeof import("../server/store")>();
  return { ...actual, store: new actual.MemoryStore() };
});
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { Signer } from "bip322-js";
import { createApp } from "../server/app";
import { MemoryStore, store as globalStore } from "../server/store";
import type { Job, SearchSlot } from "../src/lib/model";
import { pinSolver } from "../src/lib/provenance";
import {
  COMPUTE_INTERRUPTED,
  GRINDER_IMAGE_CHANGED,
  MAINNET_DISABLED,
  REVIEW,
  UNKNOWN_SUBMISSION,
  resumeRefusal,
} from "../src/lib/withdrawal-machine";
import {
  repinGrinderImage,
  repinGrinderImageCli,
  type RepinDecision,
} from "../server/repin-grinder-image";
import { runRepinCli } from "../scripts/repin-grinder-image";
import { fixtureVault, otherFixture, retiredFixture, servedFixture } from "./solver-fixture";
import { ownerGpuDaySk } from "../server/owner-limits";

// Synthetic identifiers and images only: no provider, database or workflow is reached.
const store = globalStore as MemoryStore;
const key = new Uint8Array(32).fill(7);
const owner = btc.p2wpkh(secp256k1.getPublicKey(key)).address!;
const jobId = "job-1",
  pk = `OWNER#${owner}`,
  sk = `JOB#${jobId}`;
const OLD = `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"e".repeat(64)}`;
const NEW = `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"f".repeat(64)}`;
const now = "2026-12-03T12:00:00.000Z";
const decision: RepinDecision = { operator: "operator@example", evidence: "audit://incident/broken-image" };
const identity = {
  endpointId: "ep0synthetic01",
  requestToken: "00000000-0000-4000-8000-000000000001",
  inputSha256: "a".repeat(64),
  executionTimeoutMs: 420_000,
  ttlMs: 2_220_000,
};
const chunk = (extra: Partial<SearchSlot> = {}): SearchSlot => ({
  stage: "pinning", attempt: 0, searchEpoch: 0, providerSubmission: identity,
  submissionStartedAt: "2026-12-03T09:00:00.000Z", ...extra,
});
/** Every submitted chunk expired unread, then the deployment's image changed. */
const heldJob = (): Job => ({
  id: jobId,
  owner,
  vaultId: "v",
  createdAt: "2026-12-03T08:00:00.000Z",
  updatedAt: "2026-12-03T11:00:00.000Z",
  status: "paused",
  phase: { status: "paused", cause: { kind: "grinder_image", unknownSubmission: false, operatorReview: true } },
  error: GRINDER_IMAGE_CHANGED,
  grinderImageChanged: true,
  stage: "pinning",
  manifest: {} as Job["manifest"],
  manifestHash: "a".repeat(64),
  solver: pinSolver(fixtureVault, servedFixture.id),
  parameterHashes: { '[0,"pinning",null]': "b".repeat(64) },
  pqbNextPinAttempt: 4,
  attempt: 0,
  completedAttempts: [],
  gpuSubmissions: 4,
  gpuBudgetReservedSeconds: 4 * 545,
  computeProvider: "runpod-serverless",
  gpuUsdPerHour: 0.69,
  gpuPriceReadAt: "2026-12-03T09:00:00.000Z",
  gpuCapSeconds: 521739,
  grinderImage: OLD,
  parallelSlots: [],
  computeSeconds: 0,
  usage: { chunks: 4, failed: 4, runMs: 0, queueMs: 0, unmeasured: 4 },
  revision: 3,
});
async function seed(extra: Partial<Job> = {}) {
  await store.put({ pk, sk, version: 0, job: { ...heldJob(), ...extra } });
  await store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
  // Rows a re-pin must never touch: an outpoint reservation and the owner's GPU budget.
  await store.put({ pk: `OUTPOINT#${"c".repeat(64)}:0`, sk: "RESERVATION", version: 0, jobId, owner });
  await store.put({ pk, sk: ownerGpuDaySk(new Date(0)), version: 2, reservedSeconds: 4 * 545 });
}
const job = async () => (await store.get(pk, sk))!.job as Job;
const rows = () => structuredClone([...store.rows]);
const run = (extra: Partial<Parameters<typeof repinGrinderImage>[0]> = {}) =>
  repinGrinderImage({
    store, owner, jobId, decision, image: NEW, grinderCommit: servedFixture.grinderCommit, now, log: () => {}, ...extra,
  });

beforeEach(() => {
  store.rows.clear();
  vi.stubEnv("SOLVER_RELEASE_ID", servedFixture.id);
});
afterEach(() => vi.unstubAllEnvs());

describe("re-pinning a withdrawal whose old image produced nothing", () => {
  it("moves the image hold to the deployment's image, leaving the withdrawal paused and resumable", async () => {
    await seed();
    const before = await job();
    expect(resumeRefusal(before)).toBe("operator_review_required");
    expect(await run()).toEqual({ outcome: "repinned", fromImage: OLD, toImage: NEW, revision: 4, submitted: false });
    const after = await job();
    expect(after).toMatchObject({
      status: "paused",
      error: COMPUTE_INTERRUPTED,
      phase: { status: "paused", cause: { kind: "compute_interrupted", unknownSubmission: false, operatorReview: false } },
      grinderImage: NEW,
      revision: 4,
      updatedAt: now,
    });
    expect(after.grinderImageChanged).toBeUndefined();
    expect(resumeRefusal(after)).toBeUndefined();
    // Nothing else on the job changes: spend accounting, the pin and the search position stay.
    const { grinderImage: _a, grinderImageChanged: _b, error: _c, phase: _d, revision: _e, updatedAt: _f, ...kept } = before;
    const { grinderImage: _g, error: _h, phase: _i, revision: _j, updatedAt: _k, ...keptAfter } = after;
    expect(keptAfter).toEqual(kept);
    expect(await store.get(pk, `REPIN#${jobId}#3`)).toEqual({
      pk, sk: `REPIN#${jobId}#3`, version: 0,
      repin: { fromImage: OLD, toImage: NEW, ...decision, at: now, revision: 4 },
    });
    expect((await store.get(pk, sk))!.version).toBe(1);
    expect(await store.get(`OUTPOINT#${"c".repeat(64)}:0`, "RESERVATION")).toMatchObject({ version: 0, jobId });
    expect(await store.get(pk, ownerGpuDaySk(new Date(0)))).toEqual({ pk, sk: ownerGpuDaySk(new Date(0)), version: 2, reservedSeconds: 4 * 545 });
    expect(store.rows.size).toBe(5);
  });

  it("re-pins a withdrawal paused before the image hold was recorded, keeping its cause", async () => {
    await seed({
      grinderImageChanged: undefined,
      error: COMPUTE_INTERRUPTED,
      phase: { status: "paused", cause: { kind: "compute_interrupted", unknownSubmission: false, operatorReview: false } },
    });
    await run();
    expect(await job()).toMatchObject({
      grinderImage: NEW, error: COMPUTE_INTERRUPTED,
      phase: { status: "paused", cause: { kind: "compute_interrupted", unknownSubmission: false, operatorReview: false } },
    });
  });

  it("replaces only the image sentence of a pause another cause reported after it", async () => {
    await seed({
      error: `${MAINNET_DISABLED} ${GRINDER_IMAGE_CHANGED}`,
      phase: { status: "paused", cause: { kind: "deployment_blocked", which: "mainnet", unknownSubmission: false, operatorReview: true } },
    });
    await run();
    expect(await job()).toMatchObject({
      error: `${MAINNET_DISABLED} ${COMPUTE_INTERRUPTED}`,
      phase: { status: "paused", cause: { kind: "deployment_blocked", which: "mainnet", unknownSubmission: false, operatorReview: false } },
    });
  });

  it("refuses a second run: the job is already on the deployment's image", async () => {
    await seed();
    await run();
    const saved = rows();
    await expect(run()).rejects.toThrow("GrinderImageUnchanged");
    expect(rows()).toEqual(saved);
  });

  it("writes its audit row create-only: a recorded re-pin of the same revision refuses the write", async () => {
    await seed();
    await store.put({ pk, sk: `REPIN#${jobId}#3`, version: 0, repin: { fromImage: OLD, toImage: NEW } });
    const saved = rows();
    await expect(run()).rejects.toThrow("RepinConflict");
    expect(rows()).toEqual(saved);
  });

  it("refuses when the job changed after it was read, and writes nothing", async () => {
    await seed();
    const racing = Object.create(store) as MemoryStore;
    racing.atomicPut = async (writes) => {
      const row = (await store.get(pk, sk))!;
      await store.put({ ...row, version: row.version + 1, job: { ...(row.job as Job), status: "queued" } }, row.version);
      return store.atomicPut(writes);
    };
    await expect(run({ store: racing })).rejects.toThrow("RepinConflict");
    expect(await job()).toMatchObject({ status: "queued", grinderImage: OLD, grinderImageChanged: true, revision: 3 });
    expect(await store.get(pk, `REPIN#${jobId}#3`)).toBeUndefined();
  });

  it.each([
    ["a missing job", async () => store.delete(pk, sk, 0), "JobNotFound"],
    ["another job's row", { id: "job-2" }, "JobIdentityMismatch"],
    ["a searching job", { status: "searching", phase: { status: "searching" } }, "JobNotPaused"],
    ["a queued job", { status: "queued", phase: { status: "queued" } }, "JobNotPaused"],
    ["a finished search", { status: "awaiting_authorization", phase: { status: "awaiting_authorization" } }, "JobNotPaused"],
    ["retired provider work", { retiredProviderWork: true }, "RetiredProviderWork"],
    ["a held review", { reviewHeld: true, error: REVIEW }, "ReviewHeld"],
    ["an unknown submission", {
      error: UNKNOWN_SUBMISSION,
      phase: { status: "paused", cause: { kind: "grinder_image", unknownSubmission: true, operatorReview: true } },
    }, "UnknownSubmissionPending"],
    ["a pending replacement", { oneSubmissionAllowed: true }, "ReplacementPending"],
    ["a chunk with a provider ID", { parallelSlots: [chunk({ runpodId: "provider-1" })] }, "SubmissionsInFlight"],
    ["a chunk held for review", { parallelSlots: [chunk({ runpodId: "provider-1", heldForReview: true })] }, "SubmissionsInFlight"],
    ["a chunk without a provider ID", { parallelSlots: [chunk()] }, "SubmissionsInFlight"],
    // A single-submission row carries no request identity: it reads as retired provider work.
    ["a single-submission provider ID", { parallelSlots: undefined, runpodId: "provider-1" }, "RetiredProviderWork"],
    ["a single-submission AWS Batch identity", {
      parallelSlots: undefined,
      batchSubmission: { jobName: "j", inputSha256: "a".repeat(64), inputKey: "k", queue: "q", definition: "d" },
    }, "SubmissionsInFlight"],
    ["a single-submission provider ID beside an empty slot list", { runpodId: "provider-1" }, "SubmissionsInFlight"],
    ["another compute provider", { computeProvider: "aws-batch" }, "ComputeProviderMismatch"],
    ["no compute provider", { computeProvider: undefined }, "ComputeProviderMismatch"],
    ["a recorded grinder binary", { grinderSha256: "d".repeat(64) }, "GpuResultRecorded"],
    ["a verified pinning hit", { stage: "round1", solution: { sequence: 1, locktime: 1, round1: [], round2: [] } }, "GpuResultRecorded"],
    ["a solution alone", { solution: { sequence: 1, locktime: 1, round1: [], round2: [] } }, "GpuResultRecorded"],
    ["a later stage", { stage: "round2" }, "GpuResultRecorded"],
    ["a credited range", { attempt: 1 }, "GpuResultRecorded"],
    ["a range finished out of order", { completedAttempts: [2] }, "GpuResultRecorded"],
    ["a later search epoch", { searchEpoch: 1 }, "GpuResultRecorded"],
    ["a checked unit's execution time", { computeSeconds: 72 }, "GpuResultRecorded"],
    ["no recorded image", { grinderImage: undefined }, "GrinderImageNotRecorded"],
    ["a range-exhausted pause", {
      grinderImageChanged: undefined,
      error: "Search range exhausted; a reviewed new range is required.",
      phase: { status: "paused", cause: { kind: "range_exhausted", unknownSubmission: false, operatorReview: true } },
    }, "PauseNotResumable"],
    ["a vault on another network", async () => {
      await store.put({ pk, sk: "VAULT#v", version: 1, vault: { ...fixtureVault, network: "testnet4" } }, 0);
    }, "VaultNetworkMismatch"],
    ["a missing vault", async () => store.delete(pk, "VAULT#v", 0), "VaultNetworkMismatch"],
    ["a Config A vault", async () => {
      await store.put({ pk, sk: "VAULT#v", version: 1, vault: { ...fixtureVault, config: "A" } }, 0);
    }, "PqbWithdrawalRequired"],
    ["no solver pin", { solver: undefined }, "SolverPinRequired"],
    ["a pin whose release record differs", {
      solver: { ...pinSolver(fixtureVault, servedFixture.id), releaseHash: "0".repeat(64) },
    }, "SolverReleaseMismatch"],
    ["a qsb-solver release", { solver: pinSolver(fixtureVault, retiredFixture.id) }, "SolverRuntimeMismatch"],
    ["a release the deployment doesn't serve", { solver: pinSolver(fixtureVault, otherFixture.id) }, "SolverNotServed"],
  ] as [string, Partial<Job> | (() => Promise<unknown>), string][])("refuses %s, and writes nothing", async (_name, change, reason) => {
    await seed(typeof change === "function" ? {} : change);
    if (typeof change === "function") await change();
    const saved = rows();
    await expect(run()).rejects.toThrow(reason);
    expect(rows()).toEqual(saved);
  });

  it.each([
    ["no configured image", { image: undefined }, "GrinderImageInvalid"],
    ["an image by tag", { image: "ghcr.io/starknet-innovation/qsb-app-grinder:latest" }, "GrinderImageInvalid"],
    ["an image from another repository", { image: `ghcr.io/example/grinder@sha256:${"f".repeat(64)}` }, "GrinderImageInvalid"],
    ["the job's own image", { image: OLD }, "GrinderImageUnchanged"],
    ["another grinder commit", { grinderCommit: otherFixture.grinderCommit }, "GrinderCommitMismatch"],
    ["no grinder commit", { grinderCommit: undefined }, "GrinderCommitMismatch"],
    ["an invalid time", { now: "yesterday" }, "InvalidTime"],
  ] as [string, Partial<Parameters<typeof repinGrinderImage>[0]>, string][])("refuses %s, and writes nothing", async (_name, extra, reason) => {
    await seed();
    const saved = rows();
    await expect(run(extra)).rejects.toThrow(reason);
    expect(rows()).toEqual(saved);
  });

  it("refuses when the deployment serves another release, and writes nothing", async () => {
    await seed();
    vi.stubEnv("SOLVER_RELEASE_ID", otherFixture.id);
    const saved = rows();
    await expect(run({ grinderCommit: otherFixture.grinderCommit })).rejects.toThrow("SolverNotServed");
    expect(rows()).toEqual(saved);
  });

  it.each([
    { operator: "", evidence: "audit://1" },
    { operator: "op", evidence: "" },
    { operator: "op", evidence: "line\nbreak" },
    { operator: "op", evidence: "x".repeat(501) },
  ])("refuses an operator decision that isn't a short printable reference: %j", async (bad) => {
    await seed();
    const saved = rows();
    await expect(run({ decision: bad })).rejects.toThrow();
    expect(rows()).toEqual(saved);
  });
});

describe("the owner's resume after a re-pin", () => {
  const post = (path: string, body: unknown, token?: string) =>
    new Request("https://qsb.invalid/api" + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body),
    });
  async function resume() {
    const app = createApp(store, { enabled: true });
    const challenge = await (await app.request(post("/auth/challenge", { address: owner }))).json();
    const signature = Signer.sign(btc.WIF().encode(key), owner, challenge.message);
    const { token } = await (await app.request(post("/auth/verify", { id: challenge.id, signature }))).json();
    return app.request(post(`/jobs/${jobId}/resume`, {}, token));
  }

  it("is refused before the re-pin and accepted after it, queuing the withdrawal on the new image", async () => {
    await seed();
    const refused = await resume();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "operator_review_required" });
    await run();
    const accepted = await resume();
    expect(accepted.status).toBe(202);
    expect(await job()).toMatchObject({
      status: "queued", grinderImage: NEW, revision: 5, retryRequested: true,
      gpuBudgetReservedSeconds: 4 * 545, gpuUsdPerHour: 0.69, gpuCapSeconds: 521739,
    });
    expect((await job()).grinderImageChanged).toBeUndefined();
  });
});

describe("the CLI", () => {
  const env = {
    RECORDS_COLLECTION: "records",
    GOOGLE_CLOUD_PROJECT: "qsb-test",
    SOLVER_RELEASE_ID: servedFixture.id,
    QSB_GRINDER_COMMIT: servedFixture.grinderCommit,
    QSB_GRINDER_IMAGE: NEW,
    QSB_NETWORK: "mainnet",
  };
  const output = () => {
    const out: string[] = [], err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (err.push(String(s)), true));
    return { out, err };
  };
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it.each([
    ["RECORDS_COLLECTION", "RecordsCollectionRequired"],
    ["GOOGLE_CLOUD_PROJECT", "GoogleCloudProjectRequired"],
    ["SOLVER_RELEASE_ID", "SolverReleaseRequired"],
    ["QSB_GRINDER_COMMIT", "GrinderCommitRequired"],
    ["QSB_GRINDER_IMAGE", "GrinderImageRequired"],
    ["QSB_NETWORK", "QsbNetworkRequired"],
  ])("refuses without %s, before reading or writing any record", async (name, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, k === name ? "" : v);
    await seed();
    const saved = rows();
    const { err } = output();
    await runRepinCli([owner, jobId, "--operator", "op", "--evidence", "audit://1"]);
    expect(err).toEqual([`${JSON.stringify({ action: "refuse", reason })}\n`]);
    expect(process.exitCode).toBe(1);
    expect(rows()).toEqual(saved);
  });

  it.each([
    [[owner, jobId, "--operator", "op"], "OperatorAndEvidenceRequired"],
    [[owner, jobId, "--evidence", "audit://1"], "OperatorAndEvidenceRequired"],
    [[owner, jobId, "--operator", "op", "--evidence", "audit://1", "--force", "yes"], "InvalidOptions"],
    [[owner, jobId, "--operator", "op", "--operator", "op2", "--evidence", "audit://1"], "InvalidOptions"],
    [[owner], "OwnerAndJobRequired"],
  ])("refuses arguments %j, and writes nothing", async (args, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    await seed();
    const saved = rows();
    const { err } = output();
    await repinGrinderImageCli(args);
    expect(err).toEqual([`${JSON.stringify({ action: "refuse", reason })}\n`]);
    expect(process.exitCode).toBe(1);
    expect(rows()).toEqual(saved);
  });

  it("re-pins with the deployment's image and prints the result", async () => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    await seed();
    const { out } = output();
    await runRepinCli([owner, jobId, "--operator", "op", "--evidence", "audit://1"]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(out.join(""))).toEqual({ outcome: "repinned", fromImage: OLD, toImage: NEW, revision: 4, submitted: false });
    expect(await job()).toMatchObject({ grinderImage: NEW, status: "paused" });
    expect((await store.get(pk, `REPIN#${jobId}#3`))?.repin).toMatchObject({ operator: "op", evidence: "audit://1" });
  });
});
