import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture } = await import("./solver-fixture");
  return { default: [servedFixture] };
});
vi.mock("../server/store", async (original) => {
  const actual = await original<typeof import("../server/store")>();
  return { ...actual, store: new actual.MemoryStore() };
});
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { Signer } from "bip322-js";
import { createApp } from "../server/app";
import { gpuSpendLimits, MAX_RAISED_JOB_USD_CEILING, SUBMISSION_RESERVATION_SECONDS as UNIT } from "../server/gpu-spend";
import { MemoryStore, store as globalStore } from "../server/store";
import type { Job, SearchSlot } from "../src/lib/model";
import { pinSolver } from "../src/lib/provenance";
import { REVIEW, UNKNOWN_SUBMISSION, resumeRefusal } from "../src/lib/withdrawal-machine";
import { raiseGpuCap, raiseGpuCapCli, type RaiseCapDecision } from "../server/raise-gpu-cap";
import { runRaiseCapCli } from "../scripts/raise-gpu-cap";
import { OWNER_GPU_BUDGET_REACHED } from "../server/owner-limits";
import { fixtureVault, servedFixture } from "./solver-fixture";

// Synthetic identifiers only: no provider, database or workflow is reached.
const store = globalStore as MemoryStore;
const key = new Uint8Array(32).fill(9);
const owner = btc.p2wpkh(secp256k1.getPublicKey(key)).address!;
const jobId = "job-1",
  pk = `OWNER#${owner}`,
  sk = `JOB#${jobId}`;
const now = "2026-12-03T12:00:00.000Z";
const decision: RaiseCapDecision = { operator: "operator@example", evidence: "audit://incident/gpu-cap" };
const PRICE = 1.34;
/** What 100 USD and 300 USD buy at 1.34 USD an hour. */
const CAP = 268656;
const RAISED = Math.floor((300 / PRICE) * 3600);
const CAP_REACHED = "GPU-time budget reached. Further GPU work needs a reviewed budget change.";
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
/** Its reservations reached the 100 USD cap exactly: one more submission would exceed it. */
const cappedJob = (): Job => ({
  id: jobId,
  owner,
  vaultId: "v",
  createdAt: "2026-12-03T08:00:00.000Z",
  updatedAt: "2026-12-03T11:00:00.000Z",
  status: "paused",
  phase: { status: "paused", cause: { kind: "gpu_limit", unknownSubmission: false, operatorReview: false } },
  error: CAP_REACHED,
  stage: "pinning",
  manifest: {} as Job["manifest"],
  manifestHash: "a".repeat(64),
  solver: pinSolver(fixtureVault, servedFixture.id),
  pqbNextPinAttempt: 490,
  attempt: 480,
  completedAttempts: [],
  gpuSubmissions: 490,
  gpuBudgetReservedSeconds: CAP,
  ownerGpuChargedSeconds: CAP,
  computeProvider: "runpod-serverless",
  gpuUsdPerHour: PRICE,
  gpuPriceReadAt: "2026-12-03T09:00:00.000Z",
  gpuCapSeconds: CAP,
  parallelSlots: [],
  computeSeconds: 100_000,
  usage: { chunks: 490, failed: 0, runMs: 100_000_000, queueMs: 0, unmeasured: 0 },
  revision: 7,
});
async function seed(extra: Partial<Job> = {}) {
  await store.put({ pk, sk, version: 0, job: { ...cappedJob(), ...extra } });
  // Rows a raise must never touch: an outpoint reservation and the owner's GPU budget.
  await store.put({ pk: `OUTPOINT#${"c".repeat(64)}:0`, sk: "RESERVATION", version: 0, jobId, owner });
  await store.put({ pk, sk: "LIMIT#GPU_SECONDS", version: 2, chargedSeconds: CAP });
}
const job = async () => (await store.get(pk, sk))!.job as Job;
const rows = () => structuredClone([...store.rows]);
const run = (extra: Partial<Parameters<typeof raiseGpuCap>[0]> = {}) =>
  raiseGpuCap({ store, owner, jobId, maxUsd: 300, decision, now, log: () => {}, ...extra });

beforeEach(() => store.rows.clear());

describe("the bundled raise ceiling", () => {
  it("is 300 USD, at least maxJobUsd", () => {
    expect(gpuSpendLimits.maxRaisedJobUsd).toBe(300);
    expect(MAX_RAISED_JOB_USD_CEILING).toBe(300);
    expect(gpuSpendLimits.maxRaisedJobUsd).toBeGreaterThanOrEqual(gpuSpendLimits.maxJobUsd);
  });
});

describe("raising a withdrawal's GPU cap", () => {
  it("writes the new cap and the raised USD, leaving the withdrawal paused, resumable and its accounting untouched", async () => {
    await seed();
    const before = await job();
    expect(await run()).toEqual({ outcome: "raised", fromCapSeconds: CAP, toCapSeconds: RAISED, toUsd: 300, revision: 8, submitted: false });
    const after = await job();
    expect(after).toMatchObject({
      status: "paused",
      error: CAP_REACHED,
      phase: before.phase,
      gpuCapSeconds: RAISED,
      gpuCapRaisedUsd: 300,
      revision: 8,
      updatedAt: now,
    });
    expect(resumeRefusal(after)).toBeUndefined();
    // Nothing else on the job changes: reservations, compute seconds, owner charges and the price stay.
    const { gpuCapSeconds: _a, revision: _b, updatedAt: _c, ...kept } = before;
    const { gpuCapSeconds: _d, gpuCapRaisedUsd: _e, revision: _f, updatedAt: _g, ...keptAfter } = after;
    expect(keptAfter).toEqual(kept);
    expect(await store.get(pk, `CAPRAISE#${jobId}#7`)).toEqual({
      pk, sk: `CAPRAISE#${jobId}#7`, version: 0,
      capRaise: { fromCapSeconds: CAP, toCapSeconds: RAISED, toUsd: 300, gpuUsdPerHour: PRICE, ...decision, at: now, revision: 8 },
    });
    expect((await store.get(pk, sk))!.version).toBe(1);
    expect(await store.get(`OUTPOINT#${"c".repeat(64)}:0`, "RESERVATION")).toMatchObject({ version: 0, jobId });
    expect(await store.get(pk, "LIMIT#GPU_SECONDS")).toEqual({ pk, sk: "LIMIT#GPU_SECONDS", version: 2, chargedSeconds: CAP });
    expect(store.rows.size).toBe(4);
  });

  it("raises an already raised cap again, recording the USD it replaced", async () => {
    const cap200 = Math.floor((200 / PRICE) * 3600);
    await seed({ gpuCapSeconds: cap200, gpuCapRaisedUsd: 200, gpuBudgetReservedSeconds: cap200 });
    expect(await run()).toMatchObject({ fromCapSeconds: cap200, toCapSeconds: RAISED, toUsd: 300 });
    expect((await store.get(pk, `CAPRAISE#${jobId}#7`))?.capRaise).toMatchObject({ fromUsd: 200, toUsd: 300 });
  });

  it("raises to a fractional USD amount within the limit", async () => {
    await seed();
    expect(await run({ maxUsd: 150.5 })).toMatchObject({ toCapSeconds: Math.floor((150.5 / PRICE) * 3600), toUsd: 150.5 });
  });

  it("raises a cap paused by legacy accounting with no stored phase", async () => {
    await seed({ phase: undefined });
    expect(await run()).toMatchObject({ outcome: "raised" });
  });

  it("refuses a second run: the withdrawal no longer reaches its raised cap", async () => {
    await seed();
    await run();
    const saved = rows();
    await expect(run()).rejects.toThrow("NotGpuCapPause");
    expect(rows()).toEqual(saved);
  });

  it("writes its audit row create-only: a recorded raise of the same revision refuses the write", async () => {
    await seed();
    await store.put({ pk, sk: `CAPRAISE#${jobId}#7`, version: 0, capRaise: { toUsd: 200 } });
    const saved = rows();
    await expect(run()).rejects.toThrow("RaiseConflict");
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
    await expect(run({ store: racing })).rejects.toThrow("RaiseConflict");
    expect(await job()).toMatchObject({ status: "queued", gpuCapSeconds: CAP, revision: 7 });
    expect((await job()).gpuCapRaisedUsd).toBeUndefined();
    expect(await store.get(pk, `CAPRAISE#${jobId}#7`)).toBeUndefined();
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
      error: `${UNKNOWN_SUBMISSION} ${CAP_REACHED}`,
      phase: { status: "paused", cause: { kind: "gpu_limit", unknownSubmission: true, operatorReview: false } },
    }, "UnknownSubmissionPending"],
    ["a pending replacement", { oneSubmissionAllowed: true }, "ReplacementPending"],
    ["a chunk with a provider ID", { parallelSlots: [chunk({ runpodId: "provider-1" })] }, "SubmissionsInFlight"],
    ["a chunk without a provider ID", { parallelSlots: [chunk()] }, "SubmissionsInFlight"],
    ["a single-submission provider ID beside an empty slot list", { runpodId: "provider-1" }, "SubmissionsInFlight"],
    ["a single-submission AWS Batch identity", {
      parallelSlots: undefined,
      batchSubmission: { jobName: "j", inputSha256: "a".repeat(64), inputKey: "k", queue: "q", definition: "d" },
    }, "SubmissionsInFlight"],
    ["an owner GPU budget pause", {
      error: OWNER_GPU_BUDGET_REACHED,
      phase: { status: "paused", cause: { kind: "owner_gpu_budget", unknownSubmission: false, operatorReview: false } },
    }, "NotGpuCapPause"],
    // What the coordinator writes when the owner budget refuses a submission under the job's own cap.
    ["an owner GPU budget refusal recorded as a cap pause", {
      error: OWNER_GPU_BUDGET_REACHED,
      gpuBudgetReservedSeconds: 100 * UNIT,
      ownerGpuChargedSeconds: 100 * UNIT,
    }, "NotGpuCapPause"],
    ["an owner GPU budget refusal recorded as a cap pause, at the cap", { error: OWNER_GPU_BUDGET_REACHED }, "NotGpuCapPause"],
    ["a cap pause with reservations under the cap", { gpuBudgetReservedSeconds: CAP - UNIT }, "NotGpuCapPause"],
    ["a cap pause that needs operator review", {
      phase: { status: "paused", cause: { kind: "gpu_limit", unknownSubmission: false, operatorReview: true } },
    }, "PauseNotResumable"],
    ["an owner's own pause", { error: undefined, phase: { status: "paused", cause: { kind: "owner", unknownSubmission: false, operatorReview: false } } }, "NotGpuCapPause"],
    ["a provider pause", {
      error: "Compute provider configuration or GPU price unconfirmed; nothing was submitted. Resume reads them again.",
      phase: { status: "paused", cause: { kind: "provider_unconfirmed", unknownSubmission: false, operatorReview: false } },
    }, "NotGpuCapPause"],
    ["no frozen price", { gpuUsdPerHour: undefined, gpuPriceReadAt: undefined, gpuCapSeconds: undefined }, "GpuPriceNotFrozen"],
    ["a price below the floor", { gpuUsdPerHour: 0.1 }, "GpuAccountingInvalid"],
    ["no frozen cap", { gpuCapSeconds: undefined }, "GpuAccountingInvalid"],
    ["a cap above what 100 USD buys without a raise", { gpuCapSeconds: CAP + 1 }, "GpuAccountingInvalid"],
    ["a cap above what its raised USD buys", { gpuCapRaisedUsd: 200, gpuCapSeconds: Math.floor((200 / PRICE) * 3600) + 1 }, "GpuAccountingInvalid"],
    ["a raised USD above the ceiling", { gpuCapRaisedUsd: 301 }, "GpuAccountingInvalid"],
    ["a malformed raised USD", { gpuCapRaisedUsd: NaN }, "GpuAccountingInvalid"],
    ["invalid reservations", { gpuBudgetReservedSeconds: -1 }, "GpuAccountingInvalid"],
    ["missing reservations", { gpuBudgetReservedSeconds: undefined, gpuSubmissions: undefined }, "GpuAccountingInvalid"],
    ["observed seconds beyond the new cap", { computeSeconds: RAISED }, "RaiseTooSmall"],
  ] as [string, Partial<Job> | (() => Promise<unknown>), string][])("refuses %s, and writes nothing", async (_name, change, reason) => {
    await seed(typeof change === "function" ? {} : change);
    if (typeof change === "function") await change();
    const saved = rows();
    await expect(run()).rejects.toThrow(reason);
    expect(rows()).toEqual(saved);
  });

  it.each([
    ["more than maxRaisedJobUsd", { maxUsd: 300.01 }, "MaxUsdAboveLimit"],
    ["zero", { maxUsd: 0 }, "MaxUsdInvalid"],
    ["a negative amount", { maxUsd: -5 }, "MaxUsdInvalid"],
    ["infinity", { maxUsd: Infinity }, "MaxUsdInvalid"],
    ["NaN", { maxUsd: NaN }, "MaxUsdInvalid"],
    ["the current cap's amount", { maxUsd: 100 }, "RaiseTooSmall"],
    ["less than the current cap's amount", { maxUsd: 50 }, "RaiseTooSmall"],
    // Above the current cap, but short of one more submission's reservation.
    ["an amount short of one more submission", { maxUsd: 100.1 }, "RaiseTooSmall"],
    ["an invalid time", { now: "yesterday" }, "InvalidTime"],
  ] as [string, Partial<Parameters<typeof raiseGpuCap>[0]>, string][])("refuses %s, and writes nothing", async (_name, extra, reason) => {
    await seed();
    const saved = rows();
    await expect(run(extra)).rejects.toThrow(reason);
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

describe("the owner's resume after a raise", () => {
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

  it("is accepted, queuing the withdrawal with the raised cap and its reservations as they were", async () => {
    await seed();
    await run();
    const accepted = await resume();
    expect(accepted.status).toBe(202);
    expect(await job()).toMatchObject({
      status: "queued", revision: 9, gpuCapSeconds: RAISED, gpuCapRaisedUsd: 300,
      gpuBudgetReservedSeconds: CAP, ownerGpuChargedSeconds: CAP, gpuUsdPerHour: PRICE, computeSeconds: 100_000,
    });
  });
});

describe("the CLI", () => {
  const env = {
    RECORDS_COLLECTION: "records",
    GOOGLE_CLOUD_PROJECT: "qsb-test",
    QSB_NETWORK: "mainnet",
  };
  const output = () => {
    const out: string[] = [], err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (err.push(String(s)), true));
    return { out, err };
  };
  const args = [owner, jobId, "--max-usd", "300", "--operator", "op", "--evidence", "audit://1"];
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it.each([
    ["RECORDS_COLLECTION", "", "RecordsCollectionRequired"],
    ["GOOGLE_CLOUD_PROJECT", "", "GoogleCloudProjectRequired"],
    ["QSB_NETWORK", "", "QsbNetworkRequired"],
    ["QSB_NETWORK", "testnet4", "QsbNetworkInvalid"],
  ])("refuses with %s set to %j, before reading or writing any record", async (name, value, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, k === name ? value : v);
    await seed();
    const saved = rows();
    const { err } = output();
    await runRaiseCapCli(args);
    expect(err).toEqual([`${JSON.stringify({ action: "refuse", reason })}\n`]);
    expect(process.exitCode).toBe(1);
    expect(rows()).toEqual(saved);
  });

  it.each([
    [[owner, jobId, "--max-usd", "300", "--operator", "op"], "OperatorAndEvidenceRequired"],
    [[owner, jobId, "--max-usd", "300", "--evidence", "audit://1"], "OperatorAndEvidenceRequired"],
    [[owner, jobId, "--operator", "op", "--evidence", "audit://1"], "MaxUsdInvalid"],
    [[owner, jobId, "--max-usd", "1e3", "--operator", "op", "--evidence", "audit://1"], "MaxUsdInvalid"],
    [[owner, jobId, "--max-usd", "-300", "--operator", "op", "--evidence", "audit://1"], "MaxUsdInvalid"],
    [[owner, jobId, "--max-usd", "300.001", "--operator", "op", "--evidence", "audit://1"], "MaxUsdInvalid"],
    [[owner, jobId, "--max-usd", "Infinity", "--operator", "op", "--evidence", "audit://1"], "MaxUsdInvalid"],
    [[owner, jobId, "--max-usd", "400", "--operator", "op", "--evidence", "audit://1"], "MaxUsdAboveLimit"],
    [[...args, "--force", "yes"], "InvalidOptions"],
    [[owner, jobId, "--max-usd", "300", "--max-usd", "200", "--operator", "op", "--evidence", "audit://1"], "InvalidOptions"],
    [[owner], "OwnerAndJobRequired"],
  ])("refuses arguments %j, and writes nothing", async (cliArgs, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    await seed();
    const saved = rows();
    const { err } = output();
    await raiseGpuCapCli(cliArgs);
    expect(err).toEqual([`${JSON.stringify({ action: "refuse", reason })}\n`]);
    expect(process.exitCode).toBe(1);
    expect(rows()).toEqual(saved);
  });

  it("raises the cap and prints the result", async () => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    await seed();
    const { out } = output();
    await runRaiseCapCli(args);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(out.join(""))).toEqual({ outcome: "raised", fromCapSeconds: CAP, toCapSeconds: RAISED, toUsd: 300, revision: 8, submitted: false });
    expect(await job()).toMatchObject({ gpuCapSeconds: RAISED, gpuCapRaisedUsd: 300, status: "paused" });
    expect((await store.get(pk, `CAPRAISE#${jobId}#7`))?.capRaise).toMatchObject({ operator: "op", evidence: "audit://1" });
  });
});
