import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Parallel search on a PQB withdrawal. Unsigned fixtures and synthetic provider IDs only.
const mocks = vi.hoisted(() => ({
  parallelism: 4 as unknown,
  price: 1.34 as unknown,
  enabled: true,
  image: `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"e".repeat(64)}`,
  /** The endpoint's slot count, read by each confirmation. */
  parallelismLimit: vi.fn(),
  /** The catalog price, read from a confirmation only when the withdrawal has none frozen. */
  gpuUsdPerHour: vi.fn(),
  confirm: vi.fn(),
  endpointImage: vi.fn(),
  health: vi.fn(),
  run: vi.fn(),
  prepareRun: vi.fn(),
  status: vi.fn(),
  cancel: vi.fn(),
  cpu: vi.fn(),
  // Webhook HTTP and DNS: synthetic, never the network.
  transport: vi.fn(async (): Promise<{ status: number }> => {
    throw Error("Unexpected webhook request");
  }),
  resolve: vi.fn(async () => [{ address: "93.184.215.14", family: 4 }]),
}));
vi.mock("../server/webhook-transport", () => ({
  httpsTransport: mocks.transport,
  systemResolver: mocks.resolve,
}));
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture, retiredFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture, retiredFixture] };
});
vi.mock("../server/network", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, get transactionsEnabled() { return mocks.enabled; } };
});
vi.mock("../server/chain", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const { NETWORK_CONFIG } = await import("../src/lib/network");
  // Answers only the network check, so no test reaches a public Esplora API.
  return {
    ...actual,
    chain: new actual.Esplora("https://chain.test", async (url: any) => {
      if (new URL(String(url)).pathname === "/block-height/0")
        return new Response(NETWORK_CONFIG.genesisHash);
      throw Error(`Unexpected chain lookup ${url}`);
    }),
  };
});
vi.mock("../server/providers", () => ({ slipstream: {} }));
vi.mock("../server/compute-provider", () => ({
  computeConfigured: () => true,
  configuredCompute: async () => ({
    confirm: mocks.confirm,
    endpointImage: mocks.endpointImage,
    health: mocks.health,
    prepareRun: mocks.prepareRun,
    status: mocks.status,
    cancel: mocks.cancel,
  }),
}));
// The CPU reference is stubbed here; tests/pqb-protocol.test.ts runs the real one.
vi.mock("../server/pqb-reference", () => ({ pqbReference: (input: unknown) => mocks.cpu(input) }));
import { fixtureVault, servedFixture } from "./solver-fixture";
import { pinSolver } from "../src/lib/provenance";
import { CONFLICT_RETRY_LIMIT, handler, LOCAL_TICK_MS, TICK_SETTLE_LIMIT_MS, TIMEOUT_MARGIN_MS } from "../server/coordinator";
import handlerBudgets from "../server/handler-budgets.json";
import { store, MemoryStore, Conflict, WriteOutcomeUnknown } from "../server/store";
import type { Job, ProviderSubmissionIdentity, SearchSlot } from "../src/lib/model";
import { pqbWorkerStage, trialsPerNonce, workRange } from "../server/pqb-search";
import { unrankSubset } from "../src/pqb-core/grind";
import { ProviderJobPending, ProviderUnavailable, UnreadableOutput } from "../server/compute";
import { gpuSpendLimits, gpuSpendSchema, SUBMISSION_RESERVATION_SECONDS } from "../server/gpu-spend";
import {
  GRINDER_IMAGE_CHANGED,
  UNKNOWN_SUBMISSION,
  CONFIG_READ_NEEDS_MS,
  NETWORK_CHECK_MIN_MS,
  POST_NEEDS_MS,
  SEND_NEEDS_MS,
  READ_NEEDS_MS,
  REVIEW,
  METER_NEEDS_MS,
  CANCEL_NEEDS_MS,
  PROVIDER_OUTAGE_LIMIT_MS,
  PROVIDER_UNCONFIRMED,
  RETIRED_PROVIDER,
  SOLVER_NOT_SERVED,
  STATUS_CONCURRENCY,
  TICK_END_RESERVE_MS,
  WRITE_ALLOWANCE_MS,
} from "../server/parallel-search";
import { ProviderRateLimited } from "../server/compute";
import { EVENT_SETTLE_MS, listOwnerEvents } from "../server/owner-events";
import { registerWebhook } from "../server/webhooks";
import { coordinatorPublicSolvedResult } from "../src/mainnet/coordinatorResult";
import { ownerGpuDaySk, OWNER_GPU_BUDGET_REACHED } from "../server/owner-limits";
import { repinGrinderImage } from "../server/repin-grinder-image";
import { raiseGpuCap } from "../server/raise-gpu-cap";
import { applyWithdrawal, resumeRefusal } from "../src/lib/withdrawal-machine";

import { CHAIN_WAITS_SECONDS } from "../server/search-network";
const event = { owner: "test", jobId: "test-job", revision: 0 };
const pk = "OWNER#test",
  sk = "JOB#test-job";
/** One paid submission's reservation, and the cap 100 USD buys at the default price of 1.34 USD an hour. */
const UNIT = SUBMISSION_RESERVATION_SECONDS;
const CAP = 268656;
/** A pinning hit line the output checks accept; only the CPU stub decides whether it is a hit. */
const PIN = "2147483648 500000000 0 0 0 1";
const pinned = { sequence: 2147483648, locktime: 500000000, round1: [], round2: [], pqb: { pinning: PIN } };
const slot = (attempt: number, stage: SearchSlot["stage"] = "pinning", id: string | null = `c${attempt}`): SearchSlot => ({
  stage,
  attempt,
  providerSubmission: { endpointId: "endpoint", requestToken: `token-${stage}-${attempt}`, inputSha256: "a".repeat(64), executionTimeoutMs: 420_000, ttlMs: 2_220_000 },
  submissionStartedAt: "2026-09-29T00:00:00.000Z",
  ...(id ? { runpodId: id } : {}),
});
type State = Record<string, unknown> | ((identity: ProviderSubmissionIdentity) => Record<string, unknown>);
/** A finished unit's status, echoing the request identity of the slot it is polled for. */
const output = (stage: SearchSlot["stage"], attempt: number, candidates: string[] = []) =>
  (identity: ProviderSubmissionIdentity) => {
    const range = workRange(stage, attempt);
    const trials = stage === "pinning" ? 1000 : range.count * trialsPerNonce(pqbWorkerStage(stage));
    return {
      status: "COMPLETED",
      executionTime: 72000,
      output: {
        status: "completed",
        checkpoint: "range-complete",
        stage: pqbWorkerStage(stage),
        manifestHash: "a".repeat(64),
        attempt,
        kernelCommit: servedFixture.kernelCommit,
        searchVersion: "pqb-grinder-v1",
        workRange: range,
        requestToken: identity.requestToken,
        inputSha256: identity.inputSha256,
        candidates,
        verified: false,
        trials,
        gateHits: stage === "pinning" ? candidates.length : Math.max(candidates.length, Math.round(trials / 2 ** 24)),
        grinderSha256: "d".repeat(64),
      } as Record<string, unknown>,
    };
  };
async function seed(extra: Partial<Job> = {}, jobId = event.jobId) {
  const job = {
    computeProvider: "runpod-serverless",
    id: jobId,
    owner: event.owner,
    vaultId: "v",
    revision: 0,
    status: "queued",
    stage: "pinning",
    attempt: 0,
    computeSeconds: 0,
    gpuBudgetReservedSeconds: 0,
    // Synthetic slots in flight ran on the deployed image; rows without one have tests of their own.
    grinderImage: mocks.image,
    manifestHash: "a".repeat(64),
    manifest: {},
    solver: pinSolver(fixtureVault, "served-test"),
    ...extra,
  } as Job;
  await store.put({ pk, sk: `JOB#${jobId}`, version: 0, job });
  if (!(await store.get(pk, "VAULT#v"))) await store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
}
const saved = async (jobId = event.jobId) => (await store.get(pk, `JOB#${jobId}`))!.job as Job;
/** What the resume route writes: queued again, with a repeat allowed for stopped chunks. */
async function resume() {
  const row = (await store.get(pk, sk))!;
  const { error, ...job } = row.job as Job;
  await store.put({ ...row, version: row.version + 1, job: { ...job, status: "queued", retryRequested: true } }, row.version);
}
const providerCalls = () =>
  [mocks.confirm, mocks.parallelismLimit, mocks.gpuUsdPerHour, mocks.health, mocks.prepareRun, mocks.run, mocks.status, mocks.cancel];
let states: Record<string, State>;
let submitted: number;
beforeEach(() => {
  mocks.parallelism = 4;
  mocks.price = 1.34;
  mocks.enabled = true;
  (store as MemoryStore).rows.clear();
  vi.clearAllMocks();
  process.env.SOLVER_RELEASE_ID = "served-test";
  states = {};
  submitted = 0;
  process.env.QSB_GRINDER_COMMIT = servedFixture.grinderCommit;
  vi.stubEnv("QSB_GRINDER_IMAGE", mocks.image);
  mocks.endpointImage.mockImplementation(async () => mocks.image);
  mocks.parallelismLimit.mockImplementation(async () => mocks.parallelism);
  mocks.gpuUsdPerHour.mockImplementation(() => mocks.price);
  mocks.confirm.mockImplementation(async () => {
    const parallelism = await mocks.parallelismLimit();
    return { parallelism, image: mocks.image, get usdPerHour() { return mocks.gpuUsdPerHour(); } };
  });
  // An idle endpoint: its health counts only the jobs a test puts in its queue.
  mocks.health.mockImplementation(async () => ({ jobs: { inQueue: 0, inProgress: 0 } }));
  mocks.status.mockImplementation(async (id: string, identity: ProviderSubmissionIdentity) => {
    const state = states[id];
    return typeof state === "function" ? state(identity) : state ?? { id, status: "IN_PROGRESS" };
  });
  mocks.cpu.mockImplementation((input: { action: string }) =>
    input.action === "export"
      ? { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" }
      : { valid: false },
  );
  mocks.run.mockImplementation(async () => ({ id: `compute-${submitted}` }));
  mocks.prepareRun.mockImplementation(async (request) => {
    submitted++;
    return Object.assign(() => mocks.run(request.input), {
      identity: { ...slot(0).providerSubmission, requestToken: request.input.requestToken, inputSha256: request.inputSha256 },
    });
  });
});
afterEach(() => vi.unstubAllEnvs());

it("uses a smaller provider capacity without exceeding the global GPU cap", async () => {
  mocks.parallelism = 2;
  await seed();
  await handler(event);
  expect(mocks.run.mock.calls.map(c => c[0].attempt)).toEqual([0, 1]);
  expect(await saved()).toMatchObject({ gpuSubmissions: 2, gpuBudgetReservedSeconds: 2 * UNIT });
  await handler(event);
  expect(mocks.run).toHaveBeenCalledTimes(2);
});

it("fills every GPU with consecutive chunks, saving each intent and reservation before its POST", async () => {
  await seed();
  mocks.run.mockImplementation(async (input) => {
    const job = await saved();
    const mine = job.parallelSlots!.find((s) => s.attempt === input.attempt)!;
    // The slot, its request identity and its reservation are durable before the paid call.
    expect(mine.runpodId).toBeUndefined();
    expect(mine.providerSubmission).toMatchObject({ endpointId: "endpoint", requestToken: input.requestToken });
    expect(job.status).toBe("searching");
    expect(job.computeProvider).toBe("runpod-serverless");
    expect(job.gpuBudgetReservedSeconds).toBe(UNIT * (input.attempt + 1));
    return { id: `compute-${input.attempt}` };
  });
  expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 5 });
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 1, 2, 3]);
  const job = await saved();
  expect(job.parallelSlots!.map((s) => [s.attempt, s.runpodId])).toEqual([
    [0, "compute-0"], [1, "compute-1"], [2, "compute-2"], [3, "compute-3"],
  ]);
  expect(job).toMatchObject({ gpuSubmissions: 4, gpuBudgetReservedSeconds: 4 * UNIT, attempt: 0 });
  expect(job.runpodId).toBeUndefined();
  // Every chunk has its own request token.
  expect(new Set(job.parallelSlots!.map((s) => s.providerSubmission!.requestToken)).size).toBe(4);
  // Nothing new is sent while all four are running.
  await handler(event);
  expect(mocks.run).toHaveBeenCalledTimes(4);
});

it("polls each chunk with its saved request identity and submission time", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0)] });
  mocks.parallelism = 1;
  await handler(event);
  expect(mocks.status.mock.calls).toEqual([["c0", slot(0).providerSubmission, slot(0).submissionStartedAt]]);
});

it("credits chunks that finish out of order only up to the first unfinished one", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2), slot(3)] });
  states.c2 = output("pinning", 2);
  await handler(event);
  let job = await saved();
  expect(job).toMatchObject({ attempt: 0, completedAttempts: [2], computeSeconds: 72 });
  // The free GPU takes the next unassigned chunk, never a finished or running one.
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([4]);
  states.c0 = output("pinning", 0);
  states.c1 = output("pinning", 1);
  await handler(event);
  job = await saved();
  expect(job).toMatchObject({ attempt: 3, completedAttempts: [] });
  expect(job.parallelSlots!.map((s) => s.attempt).sort()).toEqual([3, 4, 5, 6]);
});

it("a verified hit moves to the next stage and stops the superseded chunks without crediting them", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2), slot(3)] });
  states.c2 = output("pinning", 2, [PIN]);
  mocks.cpu.mockImplementation((input: { action: string }) =>
    input.action === "export"
      ? { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" }
      : { valid: true, sequence: pinned.sequence, locktime: pinned.locktime, candidate: PIN },
  );
  await handler(event);
  let job = await saved();
  expect(job).toMatchObject({ stage: "round1", attempt: 0, solution: pinned });
  expect(mocks.cpu).toHaveBeenCalledWith(expect.objectContaining({ action: "verify", candidates: [PIN] }));
  // Chunk 3 was polled after the hit and is stopped at once; 0 and 1, seen running before it, are
  // stopped in the same tick.
  expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["c3", "c0", "c1"]);
  // Superseded chunks still hold a GPU, so only one round chunk starts now.
  expect(mocks.run.mock.calls.map((c) => [c[0].stage, c[0].attempt])).toEqual([["round0", 0]]);
  await handler(event);
  // A cancellation acknowledgement isn't terminal: still running, they're cancelled again.
  expect(mocks.cancel.mock.calls.map((c) => c[0]).sort()).toEqual(["c0", "c0", "c1", "c1", "c3", "c3"]);
  // Once stopped they're dropped, never credited or counted as an interruption.
  states.c0 = states.c1 = states.c3 = { status: "CANCELLED" };
  await handler(event);
  job = await saved();
  expect(job.status).toBe("searching");
  expect(job.parallelSlots!.every((s) => s.stage === "round1")).toBe(true);
  expect(job.parallelSlots!.map((s) => s.attempt).sort()).toEqual([0, 1, 2, 3]);
  expect(job.completedAttempts).toEqual([]);
});

it("an unknown POST outcome pauses the withdrawal without polling or sending anything", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0), slot(1, "pinning", null)] });
  // The paused ticks after stop the chunk still in flight.
  expect(await handler(event)).toMatchObject({ done: false });
  const job = await saved();
  expect(job).toMatchObject({ status: "paused", error: expect.stringContaining("Submission outcome unknown") });
  expect(job.parallelSlots).toHaveLength(2);
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.status).not.toHaveBeenCalled();
});

const operatorAlerts = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((line) => line.operatorNeeded);

it("alerts an operator when the owner pauses a withdrawal whose POST failed before the next tick does", async () => {
  await seed();
  mocks.parallelism = 1;
  mocks.run.mockImplementationOnce(async () => { throw new Error("SubmissionOutcomeUnknown"); });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const next = await handler(event);
  expect(operatorAlerts(log)).toEqual([]);
  // What POST /api/jobs/:id/pause writes.
  const row = (await store.get(pk, sk))!, job = row.job as Job;
  applyWithdrawal(job, { type: "owner_pause", unknownNow: true });
  await store.put({ ...row, version: row.version + 1, job }, row.version);
  expect(await handler(next)).toMatchObject({ done: true });
  expect(operatorAlerts(log)).toEqual([{ severity: "ERROR", operatorNeeded: { jobId: "test-job", reason: "reconcile_required" } }]);
  expect(mocks.run).toHaveBeenCalledOnce();
  log.mockRestore();
});

it("a POST that throws leaves its slot unknown and it is never resubmitted", async () => {
  await seed();
  mocks.run
    .mockImplementationOnce(async () => ({ id: "compute-0" }))
    .mockImplementationOnce(async () => { throw new Error("SubmissionOutcomeUnknown"); });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  // The tick ends normally, so the next one can pause the withdrawal and stop its other chunk.
  expect(await handler(event)).toMatchObject({ done: false });
  expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    { runpod: "submission_unconfirmed", error: "SubmissionOutcomeUnknown", requestToken: expect.any(String) }]);
  log.mockClear();
  let job = await saved();
  expect(job.parallelSlots!.map((s) => [s.attempt, s.runpodId ?? null])).toEqual([[0, "compute-0"], [1, null]]);
  expect(job.gpuBudgetReservedSeconds).toBe(2 * UNIT);
  const paused = await handler(event);
  expect(paused).toMatchObject({ done: false });
  // The operator is alerted once, by job and reason, never by owner.
  expect(operatorAlerts(log)).toEqual([{ severity: "ERROR", operatorNeeded: { jobId: "test-job", reason: "reconcile_required" } }]);
  await handler(paused);
  expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["compute-0"]);
  expect(operatorAlerts(log)).toHaveLength(1);
  log.mockRestore();
  job = await saved();
  expect(job.status).toBe("paused");
  expect(job.error).toContain("Submission outcome unknown");
  expect(job.parallelSlots!.map((s) => [s.attempt, s.runpodId ?? null])).toEqual([[0, "compute-0"], [1, null]]);
  expect(mocks.run).toHaveBeenCalledTimes(2);
});

it("an interrupted chunk pauses the withdrawal; resume repeats that chunk once", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2), slot(3)] });
  states.c1 = { status: "FAILED" };
  expect(await handler(event)).toMatchObject({ done: false });
  let job = await saved();
  expect(job).toMatchObject({ status: "paused", error: expect.stringContaining("Compute interrupted") });
  expect(job.parallelSlots!.map((s) => s.attempt)).toEqual([0, 2, 3]);
  expect(mocks.run).not.toHaveBeenCalled();
  await resume();
  await handler(event);
  job = await saved();
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1]);
  expect(job.retryRequested).toBeUndefined();
  expect(job.status).toBe("searching");
});

it("pausing stops every running chunk, credits a finished one, and ends once no slot holds a provider ID", async () => {
  await seed({ status: "paused", error: "Compute interrupted.", parallelSlots: [slot(0), slot(1)] });
  states.c1 = output("pinning", 1);
  expect(await handler(event)).toMatchObject({ done: false });
  expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["c0"]);
  expect(await saved()).toMatchObject({ status: "paused", error: "Compute interrupted.", completedAttempts: [1], parallelSlots: [{ runpodId: "c0" }] });
  states.c0 = { status: "CANCELLED" };
  expect(await handler(event)).toMatchObject({ done: true });
  // The cancelled chunk is dropped: resume repeats its range as a new request.
  expect(await saved()).toMatchObject({ status: "paused", error: "Compute interrupted.", attempt: 0, completedAttempts: [1], parallelSlots: [] });
  expect(mocks.run).not.toHaveBeenCalled();
  await resume();
  await handler(event);
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 2, 3, 4]);
});

it("a failed CPU check outranks an interruption in the same tick and keeps that chunk's ID for review", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2)] });
  states.c0 = { status: "FAILED" };
  states.c1 = output("pinning", 1, [PIN]); // The CPU stub answers { valid: false }.
  // c2 is still running: the paused ticks after stop it.
  expect(await handler(event)).toMatchObject({ done: false });
  const job = await saved();
  expect(job).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification." });
  // The rejected chunk stays recorded with its provider ID; the interrupted one is dropped.
  expect(job.parallelSlots!.map((s) => [s.attempt, s.runpodId]).sort()).toEqual([[1, "c1"], [2, "c2"]]);
  expect(job).toMatchObject({ stage: "pinning", attempt: 0 });
  expect(job.solution).toBeUndefined();
  expect(mocks.run).not.toHaveBeenCalled();
});

describe("the CPU check of a finished unit's candidates", () => {
  const ROUND0 = "0,1,2,3,4,5,6,7 0 0 0 1";
  const other = "2147483649 500000001 1 0 0 1";
  // A pinning unit and a round unit, each the only chunk in flight, finished with `lines`.
  const units = [
    { name: "pinning", stage: "pinning" as const, extra: {}, lines: [PIN, other],
      valid: { valid: true, sequence: pinned.sequence, locktime: pinned.locktime, candidate: PIN }, next: "round1" },
    { name: "round", stage: "round1" as const, extra: { stage: "round1", solution: pinned }, lines: [ROUND0],
      valid: { valid: true, candidate: ROUND0, indices: [0, 1, 2, 3, 4, 5, 6, 7] }, next: "round2" },
  ];
  const verify = (answer: (input: unknown) => unknown) =>
    mocks.cpu.mockImplementation((input: { action: string }) =>
      input.action === "export" ? { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" } : answer(input));
  const start = async (unit: (typeof units)[number], lines: string[]) => {
    await seed({ ...unit.extra, status: "searching", parallelSlots: [slot(0, unit.stage)] } as Partial<Job>);
    mocks.parallelism = 1;
    states.c0 = output(unit.stage, 0, lines);
  };
  /** Paused for review: nothing credited, the chunk and its provider ID kept, nothing sent, now or on a later tick. */
  const expectReview = async (unit: (typeof units)[number]) => {
    expect(await handler(event)).toMatchObject({ done: true });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification.",
      stage: unit.stage, attempt: 0, completedAttempts: [] });
    expect(job.parallelSlots!.map((s) => [s.stage, s.attempt, s.runpodId])).toEqual([[unit.stage, 0, "c0"]]);
    expect(job.solution).toEqual(unit.stage === "pinning" ? undefined : pinned);
    await handler(event);
    expect(await saved()).toMatchObject({ status: "paused", attempt: 0, parallelSlots: [{ runpodId: "c0" }] });
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  };

  for (const unit of units) {
    describe(`of a ${unit.name} unit`, () => {
      it("credits a range-complete unit that returned no candidates", async () => {
        await start(unit, []);
        await handler(event);
        expect(mocks.cpu).toHaveBeenCalledWith(expect.objectContaining({ action: "verify", candidates: [] }));
        expect(await saved()).toMatchObject({ stage: unit.stage, attempt: 1, status: "searching" });
      });

      it("sends every candidate to the CPU and pauses for review, crediting nothing, when it accepts none", async () => {
        await start(unit, unit.lines);
        verify(() => ({ valid: false }));
        await expectReview(unit);
        expect(mocks.cpu).toHaveBeenCalledWith(expect.objectContaining({ action: "verify", stage: unit.stage, candidates: unit.lines }));
      });

      it("pauses for review when the CPU check throws on a candidate", async () => {
        await start(unit, unit.lines);
        verify(() => { throw new Error("PQB candidate failed CPU verification"); });
        await expectReview(unit);
      });

      it("never credits a range-complete unit whose candidate the CPU refuses", async () => {
        await seed({ ...unit.extra, status: "searching", parallelSlots: [slot(0, unit.stage), slot(1, unit.stage)] } as Partial<Job>);
        mocks.parallelism = 2;
        // Both units report their whole range done: unit 0 with a candidate the CPU refuses, unit 1 empty.
        states.c0 = output(unit.stage, 0, unit.lines);
        states.c1 = output(unit.stage, 1);
        verify(() => ({ valid: false }));
        await handler(event);
        const job = await saved();
        // Unit 1 is done, but the search can't move past unit 0, which stays for review.
        expect(job).toMatchObject({ status: "paused", attempt: 0, completedAttempts: [1] });
        expect(job.parallelSlots!.map((s) => s.runpodId)).toEqual(["c0"]);
        expect(mocks.run).not.toHaveBeenCalled();
      });

      it("applies a candidate the CPU accepts", async () => {
        await start(unit, unit.lines);
        verify(() => unit.valid);
        await handler(event);
        const job = await saved();
        expect(job).toMatchObject({ stage: unit.next, attempt: 0, status: "searching" });
        expect(job.error).toBeUndefined();
      });

      it("keeps a CPU error with no candidate to blame as a failed tick", async () => {
        await start(unit, []);
        verify(() => { throw new Error("CPU reference unavailable"); });
        await expect(handler(event)).rejects.toThrow("CPU reference unavailable");
        expect(await saved()).toMatchObject({ status: "searching", attempt: 0, parallelSlots: [{ runpodId: "c0" }] });
      });
    });
  }
});

it("a resume repeats chunks found stopped even several ticks later, but never chunks sent after it", async () => {
  // The resume route's effect on a withdrawal whose chunks the pause is still cancelling.
  await seed({ status: "queued", retryRequested: true, parallelSlots: [slot(0), slot(1)] });
  await handler(event);
  let job = await saved();
  expect(job.retryRequested).toBeUndefined();
  expect(job.parallelSlots!.filter((s) => s.retryOnStop).map((s) => s.attempt)).toEqual([0, 1]);
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([2, 3]);
  // Next tick: the cancellations land. Those two chunks are repeated, not a new pause...
  states.c0 = states.c1 = { status: "CANCELLED" };
  await handler(event);
  job = await saved();
  expect(job.status).toBe("searching");
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([2, 3, 0, 1]);
  expect(job.parallelSlots!.some((s) => s.retryOnStop)).toBe(false);
  // ...but a chunk sent after the resume that fails pauses the withdrawal.
  states["compute-1"] = { status: "FAILED" };
  await handler(event);
  expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Compute interrupted") });
  expect(mocks.run).toHaveBeenCalledTimes(4);
});

describe("expired chunk", () => {
  it("drops the chunk and pauses without resubmitting it; an explicit resume sends the unit again as a new request", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    mocks.parallelism = 1;
    states.c0 = { status: "TIMED_OUT", expired: true };
    expect(await handler(event)).toMatchObject({ done: true });
    let job = await saved();
    expect(job).toMatchObject({
      status: "paused",
      error: "Compute interrupted. Resume will repeat this bounded range without skipping it.",
      attempt: 0,
      parallelSlots: [],
      gpuSubmissions: 1,
      gpuBudgetReservedSeconds: UNIT,
    });
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    // Without a resume, further ticks send nothing.
    await handler(event);
    expect(mocks.run).not.toHaveBeenCalled();
    await resume();
    await handler(event);
    job = await saved();
    expect(mocks.run.mock.calls.map((c) => [c[0].stage, c[0].attempt])).toEqual([["pinning", 0]]);
    const again = job.parallelSlots![0].providerSubmission!;
    expect(again.requestToken).toBe(mocks.run.mock.calls[0][0].requestToken);
    expect(again.requestToken).not.toBe(slot(0).providerSubmission!.requestToken);
    expect(again.requestToken).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(job).toMatchObject({ status: "searching", gpuSubmissions: 2, gpuBudgetReservedSeconds: 2 * UNIT });
  });

  it("is repeated without a pause when an explicit resume found it in flight", async () => {
    await seed({ status: "queued", retryRequested: true, parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    mocks.parallelism = 1;
    states.c0 = { status: "TIMED_OUT", expired: true };
    await handler(event);
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0]);
    // That repeat is a chunk sent after the resume: if it expires too, the withdrawal pauses.
    states["compute-1"] = { status: "TIMED_OUT", expired: true };
    await handler(event);
    expect(await saved()).toMatchObject({ status: "paused", parallelSlots: [], gpuBudgetReservedSeconds: 2 * UNIT });
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });
});

describe("tick deadline", () => {
  /** The coordinator request's remaining time, which each test moves as its fake provider works. */
  let remaining: number;
  const context = { remainingMs: () => remaining };
  const tick = (e: typeof event & { polls?: number } = event) => handler(e, context);
  beforeEach(() => {
    remaining = 90_000;
  });

  it("starts a paid POST only with time left for its reservation, the POST and the save of its ID; the next tick continues", async () => {
    await seed();
    mocks.run.mockImplementation(async (input) => {
      remaining -= 20_000; // a slow submission
      return { id: `compute-${input.attempt}` };
    });
    // 90, 70 and 50 seconds left cover a POST (POST_NEEDS_MS); 30 doesn't.
    expect(POST_NEEDS_MS).toBe(43_000);
    expect(await tick()).toMatchObject({ done: false });
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 1, 2]);
    expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: 3 * UNIT });
    expect((await saved()).parallelSlots!.every((slot) => slot.runpodId)).toBe(true);
    remaining = 90_000;
    await tick();
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 1, 2, 3]);
  });

  it("reserves and sends nothing when a slow preparation leaves too little time", async () => {
    await seed();
    mocks.prepareRun.mockImplementation(async (request) => {
      remaining = POST_NEEDS_MS - 1;
      return Object.assign(() => mocks.run(request.input), {
        identity: { ...slot(0).providerSubmission, requestToken: request.input.requestToken, inputSha256: request.inputSha256 },
      });
    });
    expect(await tick()).toMatchObject({ done: false });
    expect(mocks.run).not.toHaveBeenCalled();
    const job = await saved();
    expect(job).toMatchObject({ status: "queued", gpuBudgetReservedSeconds: 0, parallelSlots: [] });
    expect(job).not.toHaveProperty("gpuSubmissions");
  });

  it("sends nothing when a slow reservation write leaves too little time for the POST, and the next tick pauses it", async () => {
    // The POST, the save of its ID and the tick's end; the reservation's write comes before.
    expect(SEND_NEEDS_MS).toBe(POST_NEEDS_MS - 5_000);
    await seed();
    const atomicPut = store.atomicPut.bind(store);
    const slow = vi.spyOn(store, "atomicPut").mockImplementation(async (writes) => {
      await atomicPut(writes);
      // The write that reserves a slot for a paid submission took the client's retries.
      if (writes.some(({ row }) => (row.job as Job | undefined)?.parallelSlots?.some((s) => !s.runpodId)))
        remaining = SEND_NEEDS_MS - 1;
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await tick()).toMatchObject({ done: false });
    expect(mocks.run).not.toHaveBeenCalled();
    const job = await saved();
    expect(job).toMatchObject({ status: "searching", gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    expect(job.parallelSlots).toHaveLength(1);
    expect(job.parallelSlots![0].runpodId).toBeUndefined();
    expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
      runpod: "submission_not_sent",
      requestToken: job.parallelSlots![0].providerSubmission!.requestToken,
    });
    // The slot without an ID is never sent again: the next tick pauses it for an operator.
    remaining = 90_000;
    await tick();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused" });
    slow.mockRestore();
    logged.mockRestore();
  });

  it("reads the provider's configuration only with time left for one request and a POST after it", async () => {
    // Its reads (the endpoint, the catalog and the endpoint's health) go out at once.
    expect(CONFIG_READ_NEEDS_MS).toBe(20_000 + POST_NEEDS_MS);
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.status.mockImplementation(async (id: string) => {
      remaining = CONFIG_READ_NEEDS_MS - 1;
      return { id, status: "IN_PROGRESS" };
    });
    expect(await tick()).toMatchObject({ done: false });
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.health).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.status.mockImplementation(async (id: string) => {
      remaining = CONFIG_READ_NEEDS_MS;
      return { id, status: "IN_PROGRESS" };
    });
    remaining = 90_000;
    await tick();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.health).toHaveBeenCalledOnce();
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1, 2, 3]);
  });

  it("gives the chain network check only the time the first read leaves, so polling still happens", async () => {
    const { chain } = await import("../server/chain");
    const check = vi.spyOn(chain, "assertNetwork");
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    remaining = READ_NEEDS_MS + 5_000;
    await tick();
    // The check is bounded by what is left before the status read's budget, not its own 15 seconds.
    expect(check).toHaveBeenCalledOnce();
    const signal = check.mock.calls[0][0] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(mocks.status).toHaveBeenCalledOnce();
    // Too little time for it: skipped, the chunks are still polled, and nothing new is read or sent.
    for (const fn of [check, mocks.status, mocks.confirm, mocks.health, mocks.run]) fn.mockClear();
    remaining = READ_NEEDS_MS + NETWORK_CHECK_MIN_MS - 1;
    expect(await tick()).toMatchObject({ done: false });
    expect(check).not.toHaveBeenCalled();
    expect(mocks.status).toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    check.mockRestore();
  });

  it("counts a network check its time bound ends as a failed chain read, and pauses after the last", async () => {
    const { chain, ChainError } = await import("../server/chain");
    // A chain provider slower than the time the tick can give it.
    const check = vi.spyOn(chain, "assertNetwork").mockImplementation((signal?: AbortSignal) =>
      new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new ChainError("slow", "chain_unavailable")))));
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    remaining = READ_NEEDS_MS + NETWORK_CHECK_MIN_MS;
    let next: any = await tick({ ...event, polls: 0 });
    expect(next).toMatchObject({ done: false, chainReadFailures: 1, waitSeconds: 15 });
    next = await tick({ ...next, chainReadFailures: CHAIN_WAITS_SECONDS.length });
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Chain provider unavailable") });
    // The paused ticks after poll and cancel the chunk without a chain read.
    check.mockClear();
    await tick(next);
    expect(check).not.toHaveBeenCalled();
    expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["c0"]);
    check.mockRestore();
  }, 15_000);

  it("polls chunks side by side, at most STATUS_CONCURRENCY at once", async () => {
    mocks.parallelism = 30;
    await seed({ status: "searching", parallelSlots: Array.from({ length: 30 }, (_, i) => slot(i)) });
    let open = 0, most = 0;
    mocks.status.mockImplementation(async (id: string) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      open--;
      return { id, status: "IN_PROGRESS" };
    });
    const started = Date.now();
    await tick();
    expect(mocks.status).toHaveBeenCalledTimes(30);
    expect(most).toBe(STATUS_CONCURRENCY);
    // Two rounds of reads, not thirty in a row.
    expect(Date.now() - started).toBeLessThan(30 * 20);
  });

  it("starts no status read without time left for it and a POST, and reads the rest on later ticks", async () => {
    await seed({ status: "searching", parallelSlots: Array.from({ length: 4 }, (_, i) => slot(i)) });
    // Each read takes five seconds of the tick.
    mocks.status.mockImplementation(async (id: string) => {
      remaining -= 5_000;
      return { id, status: "IN_PROGRESS" };
    });
    remaining = READ_NEEDS_MS + 5_000;
    expect(await tick({ ...event, polls: 0 })).toMatchObject({ done: false });
    // Two reads fit. The configuration read, one request's time, still does: it finds every slot
    // the endpoint allows taken, so nothing is sent.
    expect(mocks.status.mock.calls.map((c) => c[0])).toEqual(["c0", "c1"]);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "searching" });
    // The next tick starts its reads one chunk further on.
    mocks.status.mockClear();
    remaining = READ_NEEDS_MS + 5_000;
    await tick({ ...event, polls: 1 });
    expect(mocks.status.mock.calls.map((c) => c[0])).toEqual(["c1", "c2"]);
  });

  it("starts a paused withdrawal's cancellations only with time left for them, and cancels the rest next tick", async () => {
    await seed({ status: "paused", parallelSlots: Array.from({ length: 4 }, (_, i) => slot(i)) });
    expect(CANCEL_NEEDS_MS).toBe(33_000);
    // Each cancellation takes ten seconds of the tick; one more would start below CANCEL_NEEDS_MS.
    mocks.cancel.mockImplementation(async () => {
      remaining -= 10_000;
    });
    // The four reads start side by side and leave time for one or two cancellations.
    let squeezed = true;
    mocks.status.mockImplementation(async (id: string) => {
      await Promise.resolve();
      if (squeezed) remaining = CANCEL_NEEDS_MS + 10_000;
      return { id, status: "IN_PROGRESS" };
    });
    expect(await tick({ ...event, polls: 0 })).toMatchObject({ done: false });
    expect(mocks.status).toHaveBeenCalledTimes(4);
    // Every lane starts at once with time left; then none starts with less than CANCEL_NEEDS_MS.
    const first = mocks.cancel.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(4);
    expect(remaining).toBeLessThan(CANCEL_NEEDS_MS);
    expect((await saved()).parallelSlots).toHaveLength(4);
    // The next tick has time for all of them.
    mocks.cancel.mockClear();
    squeezed = false;
    remaining = 90_000;
    await tick({ ...event, polls: 1 });
    expect(mocks.cancel).toHaveBeenCalledTimes(4);
  });

  it("starts no cancellation of a superseded chunk without time left for it, and stops it on a later tick", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c1 = output("pinning", 1, [PIN]);
    mocks.cpu.mockImplementation((input: { action: string }) => {
      if (input.action === "export") return { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" };
      // The CPU check of the hit leaves too little time for a cancellation.
      remaining = CANCEL_NEEDS_MS - 1;
      return { valid: true, sequence: pinned.sequence, locktime: pinned.locktime, candidate: PIN };
    });
    expect(await tick()).toMatchObject({ done: false });
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    const job = await saved();
    expect(job).toMatchObject({ stage: "round1", status: "queued" });
    // The superseded chunk is kept, so the next tick polls and cancels it.
    expect(job.parallelSlots!.map((s) => s.runpodId)).toEqual(["c0"]);
    remaining = 90_000;
    await tick();
    expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["c0"]);
  });

  it("gives a tick without a request clock the coordinator service's request timeout", async () => {
    await seed();
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(4);
  });
});

describe("provider configuration reads", () => {
  it("reads the configuration once per tick, for the price and every submission", async () => {
    await seed();
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(1);
    const confirmation = await mocks.confirm.mock.results[0].value;
    for (const call of mocks.prepareRun.mock.calls) expect(call[1]).toBe(confirmation);
  });

  it("doesn't read the configuration when every slot is taken or there is nothing to send", async () => {
    await seed({ status: "searching", parallelSlots: Array.from({ length: gpuSpendLimits.workersMax }, (_, i) => slot(i)) });
    await handler(event);
    expect(mocks.status).toHaveBeenCalledTimes(gpuSpendLimits.workersMax);
    expect(mocks.confirm).not.toHaveBeenCalled();
    // A round with every unit assigned has nothing to send either.
    (store as MemoryStore).rows.clear();
    vi.clearAllMocks();
    await seed({ stage: "round1", attempt: 69, solution: pinned, status: "searching", parallelSlots: [slot(69, "round1")] });
    await handler(event);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("waits, without pausing, when the configuration read is rate limited, and keeps polling running chunks", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.confirm.mockRejectedValueOnce(new ProviderRateLimited());
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "searching", parallelSlots: [slot(0)] });
    expect((await saved()).error).toBeUndefined();
    // The next tick reads it again and fills the free slots.
    await handler(event);
    expect(mocks.status).toHaveBeenCalledTimes(2);
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1, 2, 3]);
  });

  it("waits, sending nothing, when a status read is rate limited, and reads that chunk again next tick", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    mocks.status.mockImplementationOnce(async () => { throw new ProviderRateLimited(); });
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    await handler(event);
    expect(mocks.status.mock.calls.slice(-2).map((c) => c[0]).sort()).toEqual(["c0", "c1"]);
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it("keeps cancelling a paused withdrawal's chunks through a rate-limited read", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0), slot(1)] });
    mocks.status.mockImplementationOnce(async () => { throw new ProviderRateLimited(); });
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 5 });
    expect(mocks.cancel).toHaveBeenCalledTimes(3);
  });

  it("retains unresolved slots and defers further cancellation on HTTP 429", async () => {
    const parallelSlots = Array.from({ length: STATUS_CONCURRENCY + 1 }, (_, i) => slot(i));
    await seed({ status: "paused", parallelSlots });
    mocks.cancel.mockRejectedValueOnce(new ProviderRateLimited());
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.cancel).toHaveBeenCalledTimes(STATUS_CONCURRENCY);
    expect((await saved()).parallelSlots).toEqual(parallelSlots);
    mocks.cancel.mockClear();
    expect(await handler({ ...event, polls: 1 })).toMatchObject({ done: false });
    expect(mocks.cancel).toHaveBeenCalledTimes(parallelSlots.length);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("preserves an actual cancellation error even if another cancellation hits HTTP 429", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0), slot(1)] });
    mocks.cancel.mockRejectedValueOnce(new ProviderRateLimited()).mockRejectedValueOnce(new Error("ProviderCancelFailed"));
    await expect(handler(event)).rejects.toThrow("ProviderCancelFailed");
    expect((await saved()).parallelSlots).toMatchObject([{ runpodId: "c0" }, { runpodId: "c1" }]);
  });
});

describe("a provider that doesn't answer", () => {
  type Tick = import("../server/search-network").SearchEvent & { done?: boolean };
  const tick = async (input: Tick) => (await handler(input)) as Tick;
  const down = (name = "ProviderStatusUnavailable") => (): never => { throw new ProviderUnavailable(name); };
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T12:00:00.000Z") });
    log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.cancel.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); mocks.cancel.mockReset(); vi.restoreAllMocks(); });

  it("keeps a chunk whose status read goes unanswered, credits the others, sends nothing, and goes on once it answers", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c1 = output("pinning", 1);
    const status = mocks.status.getMockImplementation()!;
    mocks.status.mockImplementation(async (id: string, ...rest: unknown[]) =>
      id === "c0" ? down()() : status(id, ...rest));
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, providerUnavailableSince: "2026-12-01T12:00:00.000Z" });
    expect(await saved()).toMatchObject({ status: "searching", completedAttempts: [1], parallelSlots: [slot(0)] });
    expect((await saved()).error).toBeUndefined();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([[JSON.stringify({ coordinator: "provider_unavailable",
      error: "ProviderStatusUnavailable", since: "2026-12-01T12:00:00.000Z" })]]);
    // The start of the outage is kept while it lasts.
    vi.setSystemTime(Date.now() + 60_000);
    expect(await tick(waiting)).toMatchObject({ providerUnavailableSince: "2026-12-01T12:00:00.000Z" });
    mocks.status.mockImplementation(status);
    const resumed = await tick(waiting);
    expect(resumed).toMatchObject({ done: false });
    expect(resumed).not.toHaveProperty("providerUnavailableSince");
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([2, 3, 4]);
  });

  it("fails a tick for an operator once the outage has lasted PROVIDER_OUTAGE_LIMIT_MS, with its progress saved", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c0 = down();
    const waiting = await tick(event);
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS - 1);
    await tick(waiting);
    vi.setSystemTime(Date.now() + 1);
    states.c1 = output("pinning", 1);
    await expect(tick(waiting)).rejects.toThrow("ProviderStatusUnavailable");
    expect(await saved()).toMatchObject({ status: "searching", completedAttempts: [1], parallelSlots: [slot(0)] });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("saves a paused drain's progress before failing for an operator", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0), slot(1)] });
    states.c0 = down();
    const waiting = await tick(event);
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS);
    states.c1 = output("pinning", 1);
    await expect(tick(waiting)).rejects.toThrow("ProviderStatusUnavailable");
    expect(await saved()).toMatchObject({ status: "paused", completedAttempts: [1], parallelSlots: [slot(0)] });
  });

  it("counts a paused drain's unanswered cancellation as an outage on its own", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0)] });
    mocks.cancel.mockImplementation(down("ProviderCancelFailed"));
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, providerUnavailableSince: "2026-12-01T12:00:00.000Z" });
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS);
    await expect(tick(waiting)).rejects.toThrow("ProviderCancelFailed");
  });

  const since = "2026-12-01T11:50:00.000Z";
  it("starts an outage after a workflow continuation that carried none", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    states.c0 = down();
    expect(await tick({ ...event, providerUnavailableSince: null })).toMatchObject({ providerUnavailableSince: "2026-12-01T12:00:00.000Z" });
  });

  it("ends the outage on an answered paused drain", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0)] });
    const drained = await tick({ ...event, providerUnavailableSince: since });
    expect(drained).toMatchObject({ done: false });
    expect(drained).not.toHaveProperty("providerUnavailableSince");
  });

  it("ends the outage when the provider only says a chunk's record isn't there yet", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0)] });
    states.c0 = () => { throw new ProviderJobPending(); };
    expect(await tick({ ...event, providerUnavailableSince: since })).not.toHaveProperty("providerUnavailableSince");
  });

  it("ends the outage on an answered configuration read", async () => {
    await seed();
    expect(await tick({ ...event, providerUnavailableSince: since })).not.toHaveProperty("providerUnavailableSince");
    expect(mocks.run).toHaveBeenCalled();
  });

  it("doesn't end the outage on a tick with no time to read every chunk", async () => {
    await seed({ status: "searching", parallelSlots: Array.from({ length: 17 }, (_, i) => slot(i)) });
    // The 16 side-by-side reads use up the tick's reading time, so one chunk stays unread.
    let remaining = 90_000;
    const status = mocks.status.getMockImplementation()!;
    mocks.status.mockImplementation(async (...args: unknown[]) => { remaining = 60_000; return status(...args); });
    const short = await handler({ ...event, providerUnavailableSince: since }, { remainingMs: () => remaining });
    expect(short).toMatchObject({ done: false, providerUnavailableSince: since });
  });

  it("doesn't end the outage on a tick with no time left for a finished chunk's image read", async () => {
    await seed({ status: "searching", grinderImage: mocks.image, parallelSlots: [slot(0)] });
    let remaining = 90_000;
    mocks.status.mockImplementationOnce(async () => { remaining = 30_000; return output("pinning", 0); });
    expect(await handler({ ...event, providerUnavailableSince: since }, { remainingMs: () => remaining }))
      .toMatchObject({ done: false, providerUnavailableSince: since });
    expect(mocks.endpointImage).not.toHaveBeenCalled();
  });

  it("doesn't end the outage on a tick with no time left to cancel a running chunk", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0)] });
    let remaining = 90_000;
    const status = mocks.status.getMockImplementation()!;
    mocks.status.mockImplementation(async (...args: unknown[]) => { remaining = 20_000; return status(...args); });
    expect(await handler({ ...event, providerUnavailableSince: since }, { remainingMs: () => remaining }))
      .toMatchObject({ done: false, providerUnavailableSince: since });
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("doesn't end the outage on a tick with no time left for the configuration read", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    let remaining = 90_000;
    const status = mocks.status.getMockImplementation()!;
    mocks.status.mockImplementation(async (...args: unknown[]) => { remaining = 50_000; return status(...args); });
    expect(await handler({ ...event, providerUnavailableSince: since }, { remainingMs: () => remaining }))
      .toMatchObject({ done: false, providerUnavailableSince: since });
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("doesn't end the outage on a tick with no time left for the chain check, which reads no configuration", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    expect(await handler({ ...event, providerUnavailableSince: since }, { remainingMs: () => 83_500 }))
      .toMatchObject({ done: false, providerUnavailableSince: since });
    expect(mocks.status).toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("ends the outage on a tick the provider only rate limits", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    states.c0 = down();
    const waiting = await tick(event);
    states.c0 = () => { throw new ProviderRateLimited(); };
    const limited = await tick(waiting);
    expect(limited).not.toHaveProperty("providerUnavailableSince");
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS);
    states.c0 = down();
    expect(await tick(limited)).toMatchObject({ done: false, providerUnavailableSince: new Date().toISOString() });
  });

  it("fails for an operator when a finished result's image read stays refused, crediting nothing", async () => {
    await seed({ status: "searching", grinderImage: mocks.image, parallelSlots: [slot(0)] });
    states.c0 = output("pinning", 0);
    mocks.endpointImage.mockImplementation(async () => { throw new Error("ProviderImageUnconfirmed"); });
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, providerUnavailableSince: expect.any(String) });
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS);
    await expect(tick(waiting)).rejects.toThrow("ProviderImageUnconfirmed");
    expect(await saved()).toMatchObject({ status: "searching", completedAttempts: [], parallelSlots: [{ attempt: 0 }] });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("keeps draining a paused withdrawal through unanswered reads and cancellations", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0), slot(1)] });
    states.c0 = down();
    mocks.cancel.mockImplementation(down("ProviderCancelFailed"));
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, providerUnavailableSince: expect.any(String) });
    expect((await saved()).parallelSlots).toHaveLength(2);
    states.c0 = states.c1 = { status: "CANCELLED" };
    expect(await tick(waiting)).toMatchObject({ done: true });
    expect((await saved()).parallelSlots).toEqual([]);
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS);
    states.c2 = down();
    await store.delete(pk, sk, (await store.get(pk, sk))!.version);
    await seed({ status: "paused", parallelSlots: [slot(2)] });
    await expect(tick(waiting)).rejects.toThrow("ProviderStatusUnavailable");
  });

  it("cancels a superseded chunk again after an unanswered cancellation, and sends nothing meanwhile", async () => {
    await seed({ status: "searching", stage: "round1", solution: pinned, parallelSlots: [slot(3)] });
    mocks.cancel.mockImplementationOnce(down("ProviderCancelFailed"));
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.run).not.toHaveBeenCalled();
    await tick(waiting);
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
    expect(mocks.run).toHaveBeenCalledTimes(3);
  });

  it.each(["confirm", "health"] as const)("waits, without pausing, when the %s read goes unanswered, and pauses only after the limit", async (read) => {
    await seed();
    mocks[read].mockImplementation(down("ProviderLimitsUnconfirmed"));
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, providerUnavailableSince: expect.any(String) });
    expect(await saved()).toMatchObject({ status: "queued", gpuBudgetReservedSeconds: 0 });
    vi.setSystemTime(Date.now() + PROVIDER_OUTAGE_LIMIT_MS);
    expect(await tick(waiting)).toMatchObject({ done: true });
    expect(await saved()).toMatchObject({ status: "paused", error: PROVIDER_UNCONFIRMED, gpuBudgetReservedSeconds: 0 });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("leaves a completed chunk unsettled while the endpoint's image can't be read", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    states.c0 = output("pinning", 0);
    mocks.endpointImage.mockImplementationOnce(down("ProviderImageUnconfirmed"));
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, providerUnavailableSince: expect.any(String) });
    expect(await saved()).toMatchObject({ attempt: 0, parallelSlots: [{ runpodId: "c0" }] });
    expect(await tick(waiting)).not.toHaveProperty("providerUnavailableSince");
    expect(await saved()).toMatchObject({ attempt: 1 });
  });
});

describe("work units", () => {
  it("waits for superseded work to stop before repinning after an empty round", async () => {
    await seed({ status: "searching", stage: "round1", attempt: 70, solution: pinned,
      pqbNextPinAttempt: 7, parallelSlots: [slot(0)] });
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "searching", stage: "round1", attempt: 70,
      parallelSlots: [{ runpodId: "c0" }] });
    expect(mocks.cancel).toHaveBeenCalledWith("c0");
    expect(mocks.run).not.toHaveBeenCalled();
    states.c0 = { status: "CANCELLED" };
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "queued", stage: "pinning", attempt: 7,
      parallelSlots: [], searchEpoch: 1 });
  });

  it("pinning units never run out", async () => {
    const far = 2 ** 31;
    await seed({ attempt: far });
    await handler(event);
    expect(mocks.run.mock.calls.map((c) => [c[0].attempt, c[0].workRange])).toEqual(
      [0, 1, 2, 3].map((i) => [far + i, { version: "pqb-grinder-v1", start: String(far + i), count: 1 }]),
    );
    expect(await saved()).toMatchObject({ status: "searching", pqbNextPinAttempt: far + 4 });
  });

  it("a round's last unit is the last one sent, and pinning starts again only once it has finished empty", async () => {
    await seed({ stage: "round1", attempt: 69, solution: pinned, pqbNextPinAttempt: 7 });
    await handler(event);
    expect(mocks.run.mock.calls.map((c) => [c[0].stage, c[0].attempt])).toEqual([["round0", 69]]);
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(await saved()).toMatchObject({ status: "searching", stage: "round1" });
    states["compute-1"] = output("round1", 69);
    await handler(event);
    const job = await saved();
    expect(job).toMatchObject({ status: "queued", stage: "pinning", attempt: 7, searchEpoch: 1, gpuBudgetReservedSeconds: UNIT });
    expect(job.solution).toBeUndefined();
  });
});

describe("retired provider state", () => {
  const batchSubmission = { jobName: "qsb-1", inputSha256: "a".repeat(64), inputKey: "inputs/1.json", queue: "queue", definition: "definition" };
  const at = "2026-09-29T00:00:00.000Z";
  const rows: [string, Partial<Job>][] = [
    ["AWS Batch slots", {
      computeProvider: "aws-batch", status: "searching", gpuSubmissions: 2, gpuBudgetReservedSeconds: 1800,
      parallelSlots: [
        { stage: "pinning", attempt: 0, batchSubmission, submissionStartedAt: at, runpodId: "batch-0" },
        { stage: "pinning", attempt: 1, batchSubmission, submissionStartedAt: at },
      ],
    }],
    ["a single AWS Batch submission", {
      computeProvider: "aws-batch", status: "searching", attempt: 5, runpodId: "batch-5", batchSubmission,
      submissionStartedAt: at, gpuSubmissions: 6, gpuBudgetReservedSeconds: 5400,
    }],
    ["a single submission from before providers were recorded", {
      computeProvider: undefined, status: "searching", attempt: 5, runpodId: "pod-5", gpuSubmissions: 6,
    }],
    ["a queued single submission from before providers were recorded", {
      computeProvider: undefined, status: "queued", retryRequested: true, runpodId: "pod-5",
    }],
    ["a search with no provider ID and no slots", { status: "searching", attempt: 3, oneSubmissionAllowed: true }],
    ["slots of this provider's name without a request identity", {
      status: "searching", parallelSlots: [{ stage: "pinning", attempt: 0, submissionStartedAt: at, runpodId: "c0" }],
    }],
  ];

  it.each(rows)("pauses %s for the operator without calling the provider or sending anything", async (_, legacy) => {
    await seed(legacy);
    const before = await saved();
    expect(await handler(event)).toEqual({ ...event, chainReadFailures: 0, operatorNeeded: "operator_review_required", done: true });
    const { oneSubmissionAllowed, ...kept } = before;
    // Every slot and provider ID is kept exactly as it was recorded.
    expect(await saved()).toEqual({
      ...kept,
      status: "paused",
      error: RETIRED_PROVIDER,
      retiredProviderWork: true,
      phase: {
        status: "paused",
        cause: { kind: "retired_provider", unknownSubmission: false, operatorReview: true },
      },
    });
    for (const call of [...providerCalls(), mocks.cpu]) expect(call).not.toHaveBeenCalled();
    // Later ticks change nothing more.
    const row = await store.get(pk, sk);
    await handler(event);
    expect(await store.get(pk, sk)).toEqual(row);
    for (const call of [...providerCalls(), mocks.cpu]) expect(call).not.toHaveBeenCalled();
  });

  it.each(rows)("stays paused when mainnet is disabled or the wallet isn't allowed: %s", async (_, legacy) => {
    mocks.enabled = false;
    await seed(legacy);
    await handler(event);
    expect(await saved()).toMatchObject({ status: "paused", error: RETIRED_PROVIDER });
    for (const call of providerCalls()) expect(call).not.toHaveBeenCalled();
  });

  it.each(["failed", "awaiting_authorization", "submitted", "confirmed"] as const)(
    "leaves a %s withdrawal with such slots untouched",
    async (status) => {
      await seed({ ...rows[0][1], status });
      const row = await store.get(pk, sk);
      expect(await handler(event)).toMatchObject({ done: true });
      expect(await store.get(pk, sk)).toEqual(row);
      for (const call of providerCalls()) expect(call).not.toHaveBeenCalled();
    },
  );
});

describe("solver release", () => {
  it.each([
    ["pinned to a release of another search contract", () => pinSolver(fixtureVault, "retired-test")],
    ["without a pin", () => undefined],
  ])("pauses a withdrawal %s without any GPU work", async (_, solver) => {
    await seed({ solver: solver() });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(await saved()).toMatchObject({ status: "paused", error: SOLVER_NOT_SERVED, gpuBudgetReservedSeconds: 0, parallelSlots: [] });
    expect(await saved()).not.toHaveProperty("gpuSubmissions");
    for (const call of [mocks.parallelismLimit, mocks.gpuUsdPerHour, mocks.prepareRun, mocks.run, mocks.cpu])
      expect(call).not.toHaveBeenCalled();
  });

  it("refuses a pin that doesn't match its enrolled release", async () => {
    const pin = pinSolver(fixtureVault, "served-test");
    await seed({ solver: { ...pin, descriptor: { ...pin.descriptor, kernelCommit: "f".repeat(40) } } as Job["solver"] });
    await expect(handler(event)).rejects.toThrow("SolverReleaseMismatch");
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

describe("frozen GPU price", () => {
  /** Every job row written, in order, whichever store call wrote it. */
  function jobWrites() {
    const memory = store as MemoryStore;
    const writes: Job[] = [];
    const put = MemoryStore.prototype.put.bind(memory), atomicPut = MemoryStore.prototype.atomicPut.bind(memory);
    vi.spyOn(memory, "put").mockImplementation(async (row, expected, options) => {
      await put(row, expected, options);
      if (row.sk === sk) writes.push(structuredClone(row.job as Job));
    });
    vi.spyOn(memory, "atomicPut").mockImplementation(async (all) => {
      await atomicPut(all);
      for (const { row } of all) if (row.sk === sk) writes.push(structuredClone(row.job as Job));
    });
    return writes;
  }
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["no owner budget", "an owner budget"])(
    "is read once and saved in the same write as the first slot and reservation, with %s",
    async (mode) => {
      if (mode === "an owner budget") vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
      await seed();
      const writes = jobWrites();
      mocks.run.mockImplementation(async (input) => {
        // Durable before the paid POST.
        expect(await saved()).toMatchObject({ gpuUsdPerHour: 1.34, gpuCapSeconds: CAP, gpuPriceReadAt: expect.any(String) });
        return { id: `compute-${input.attempt}` };
      });
      await handler(event);
      expect(mocks.run).toHaveBeenCalledTimes(4);
      expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(1);
      const first = writes.findIndex((job) => job.parallelSlots?.length);
      expect(writes.slice(0, first).every((job) => job.gpuUsdPerHour === undefined)).toBe(true);
      expect(writes[first]).toMatchObject({
        gpuUsdPerHour: 1.34,
        gpuCapSeconds: CAP,
        gpuBudgetReservedSeconds: UNIT,
        gpuSubmissions: 1,
        parallelSlots: [{ attempt: 0 }],
      });
      expect(writes[first].parallelSlots![0].runpodId).toBeUndefined();
      expect(Date.parse(writes[first].gpuPriceReadAt!)).not.toBeNaN();
      // Later writes never change it.
      for (const job of writes.slice(first))
        expect([job.gpuUsdPerHour, job.gpuPriceReadAt, job.gpuCapSeconds]).toEqual([1.34, writes[first].gpuPriceReadAt, CAP]);
    },
  );

  it("is reused on later ticks, whatever the provider's price is by then", async () => {
    await seed();
    await handler(event);
    const frozen = await saved();
    mocks.price = 9.99;
    states["compute-1"] = output("pinning", 0);
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(5);
    expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(1);
    expect(await saved()).toMatchObject({
      gpuUsdPerHour: 1.34, gpuPriceReadAt: frozen.gpuPriceReadAt, gpuCapSeconds: CAP, gpuBudgetReservedSeconds: 5 * UNIT,
    });
  });

  it.each([
    ["unreadable", () => { throw new Error("GpuPriceUnconfirmed"); }],
    ["zero", () => 0],
    ["just below the 0.5 USD floor", () => 0.4999],
    ["negative", () => -1.34],
    ["NaN", () => NaN],
    ["infinite", () => Infinity],
    ["a string", () => "1.34"],
    ["missing", () => undefined],
    ["null", () => null],
  ])("pauses with nothing reserved or sent when the price is %s, and a resume reads it again", async (_, price) => {
    await seed();
    mocks.gpuUsdPerHour.mockImplementationOnce(() => price());
    expect(await handler(event)).toMatchObject({ done: true });
    let job = await saved();
    expect(job).toMatchObject({
      status: "paused",
      error: "Compute provider configuration or GPU price unconfirmed; nothing was submitted. Resume reads them again.",
      gpuBudgetReservedSeconds: 0,
      parallelSlots: [],
    });
    for (const field of ["gpuUsdPerHour", "gpuPriceReadAt", "gpuCapSeconds", "gpuSubmissions"]) expect(job).not.toHaveProperty(field);
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.cpu).not.toHaveBeenCalled();
    // Paused: nothing happens until an explicit resume.
    await handler(event);
    expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(1);
    await resume();
    await handler(event);
    job = await saved();
    expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(2);
    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(job).toMatchObject({ status: "searching", gpuUsdPerHour: 1.34, gpuCapSeconds: CAP });
  });

  it("sends nothing when the price of a new one can't be read, and leaves running chunks to the paused ticks after", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    mocks.gpuUsdPerHour.mockImplementation(() => { throw new Error("GpuPriceUnconfirmed"); });
    expect(await handler(event)).toMatchObject({ done: false });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", gpuBudgetReservedSeconds: UNIT, parallelSlots: [{ runpodId: "c0" }] });
    expect(job).not.toHaveProperty("gpuUsdPerHour");
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("is read before the next paid submission of a withdrawal that has reservations but no price", async () => {
    await seed({ gpuSubmissions: 3, gpuBudgetReservedSeconds: 3 * UNIT });
    mocks.parallelism = 1;
    mocks.run.mockImplementation(async () => {
      expect(await saved()).toMatchObject({ gpuUsdPerHour: 1.34, gpuCapSeconds: CAP, gpuBudgetReservedSeconds: 4 * UNIT });
      return { id: "compute-1" };
    });
    await handler(event);
    expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(await saved()).toMatchObject({ gpuUsdPerHour: 1.34, gpuSubmissions: 4 });
  });

  it("isn't read while every slot is taken", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    mocks.parallelism = 1;
    await handler(event);
    expect(mocks.gpuUsdPerHour).not.toHaveBeenCalled();
    expect(await saved()).not.toHaveProperty("gpuUsdPerHour");
  });

  it("accepts a price at the 0.5 USD floor, whose cap is what 100 USD buys at it", async () => {
    mocks.price = 0.5;
    await seed();
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(await saved()).toMatchObject({ status: "searching", gpuUsdPerHour: 0.5, gpuCapSeconds: 720000, gpuBudgetReservedSeconds: 4 * UNIT });
  });

  it("gives two withdrawals read at different prices each their own cap", async () => {
    mocks.parallelism = 1;
    await seed();
    await seed({}, "other-job");
    await handler(event);
    states["compute-1"] = { status: "FAILED" };
    await handler(event);
    mocks.price = 2;
    await handler({ ...event, jobId: "other-job" });
    expect(await saved()).toMatchObject({ gpuUsdPerHour: 1.34, gpuCapSeconds: CAP });
    expect(await saved("other-job")).toMatchObject({ gpuUsdPerHour: 2, gpuCapSeconds: 180000 });
    expect(mocks.gpuUsdPerHour).toHaveBeenCalledTimes(2);
  });
});

describe("100 USD cap per withdrawal", () => {
  it("allows exactly the GPU time 100 USD buys at the frozen price", async () => {
    // 100 USD at 1.34 USD an hour is 268656 seconds.
    expect(CAP).toBe(Math.floor((100 / 1.34) * 3600));
    await seed({ gpuBudgetReservedSeconds: CAP - 2 * UNIT });
    await handler(event);
    let job = await saved();
    // Two more reservations reach the cap exactly; a third would exceed it.
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(job).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: CAP, gpuCapSeconds: CAP });
    states["compute-1"] = output("pinning", 0);
    states["compute-2"] = output("pinning", 1);
    await handler(event);
    job = await saved();
    expect(job).toMatchObject({ status: "paused", error: expect.stringContaining("GPU-time budget reached"), attempt: 2, gpuBudgetReservedSeconds: CAP });
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it("refuses a submission whose reservation would pass the cap before preparing or sending it", async () => {
    await seed({ gpuBudgetReservedSeconds: CAP - UNIT + 1 });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    const job = await saved();
    expect(job).toMatchObject({
      status: "paused",
      error: "GPU-time budget reached. Further GPU work needs a reviewed budget change.",
      gpuBudgetReservedSeconds: CAP - UNIT + 1,
      parallelSlots: [],
    });
    expect(job).not.toHaveProperty("gpuSubmissions");
  });

  it("saves the last reservation the cap allows before its POST", async () => {
    await seed({ gpuBudgetReservedSeconds: CAP - UNIT });
    mocks.run.mockImplementationOnce(async () => {
      expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: CAP });
      return { id: "last" };
    });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it("stops a whole search at 100 USD: at 100 USD an hour, six 545-second units and no seventh", async () => {
    mocks.price = 100;
    await seed();
    for (let tick = 0; tick < 4; tick++) {
      await handler(event);
      for (let n = 1; n <= mocks.run.mock.calls.length; n++) states[`compute-${n}`] = output("pinning", n - 1);
    }
    const job = await saved();
    expect(Math.floor(3600 / UNIT)).toBe(6);
    expect(mocks.run).toHaveBeenCalledTimes(6);
    expect(job).toMatchObject({
      status: "paused",
      error: expect.stringContaining("GPU-time budget reached"),
      gpuUsdPerHour: 100,
      gpuCapSeconds: 3600,
      gpuBudgetReservedSeconds: 6 * UNIT,
      gpuSubmissions: 6,
      attempt: 6,
    });
    // What was reserved never costs more than the cap at the frozen price.
    expect((job.gpuBudgetReservedSeconds! / 3600) * job.gpuUsdPerHour!).toBeLessThanOrEqual(gpuSpendLimits.maxJobUsd);
  });

  it("never refunds a reservation, so a short finished chunk frees no budget", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: CAP });
    states.c0 = output("pinning", 0);
    await handler(event);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", computeSeconds: 72, gpuBudgetReservedSeconds: CAP, attempt: 1 });
  });
});

describe("30-slot ceiling", () => {
  it("is the deployment's limit", () => {
    expect(gpuSpendLimits.workersMax).toBe(30);
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, workersMax: 31 })).toThrow();
  });

  it("never holds more than 30 slots for one withdrawal", async () => {
    mocks.parallelism = 30;
    await seed();
    mocks.run.mockImplementation(async () => {
      expect((await saved()).parallelSlots!.length).toBeLessThanOrEqual(30);
      return { id: `compute-${submitted}` };
    });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(30);
    expect((await saved()).parallelSlots).toHaveLength(30);
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(30);
    // Three finish: exactly three more are sent.
    for (const n of [1, 2, 3]) states[`compute-${n}`] = output("pinning", n - 1);
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(33);
    const job = await saved();
    expect(job.parallelSlots).toHaveLength(30);
    expect(job).toMatchObject({ gpuSubmissions: 33, gpuBudgetReservedSeconds: 33 * UNIT, attempt: 3 });
  });

  it.each([
    ["31", () => 31],
    ["0", () => 0],
    ["-1", () => -1],
    ["2.5", () => 2.5],
    ["NaN", () => NaN],
    ["a string", () => "4"],
    ["missing", () => undefined],
    ["unreadable", () => { throw new Error("ProviderLimitsUnconfirmed"); }],
  ])("pauses with nothing sent when the provider's slot limit is %s", async (_, limit) => {
    mocks.parallelismLimit.mockImplementation(async () => limit());
    await seed();
    expect(await handler(event)).toMatchObject({ done: true });
    const job = await saved();
    expect(job).toMatchObject({
      status: "paused",
      error: "Compute provider configuration or GPU price unconfirmed; nothing was submitted. Resume reads them again.",
      gpuBudgetReservedSeconds: 0,
      parallelSlots: [],
    });
    expect(job).not.toHaveProperty("gpuSubmissions");
    for (const call of [mocks.gpuUsdPerHour, mocks.prepareRun, mocks.run, mocks.cpu]) expect(call).not.toHaveBeenCalled();
  });
});

/** The parts of a tick's outcome that don't depend on its random request tokens or the clock. */
async function outcome() {
  const { updatedAt, parallelSlots, gpuPriceReadAt, ...job } = await saved();
  return { job, slots: parallelSlots!.map(({ submissionStartedAt, providerSubmission, ...rest }) => rest), runs: mocks.run.mock.calls.length };
}

it.each(["throws", "hangs"])("a webhook receiver that %s changes nothing in a parallel tick", async (mode) => {
  mocks.transport.mockImplementation(
    mode === "hangs" ? () => new Promise(() => {}) : async () => { throw Error("ECONNRESET"); },
  );
  const tick = async (hooked: boolean) => {
    (store as MemoryStore).rows.clear();
    mocks.run.mockClear();
    submitted = 0;
    await seed();
    if (hooked) await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    const result = await handler(event);
    return { result, ...(await outcome()) };
  };
  const plain = await tick(false);
  const started = Date.now();
  const hooked = await tick(true);
  expect(Date.now() - started).toBeLessThan(2500);
  expect(hooked).toEqual(plain);
  expect(plain.runs).toBe(4);
  expect(mocks.transport).toHaveBeenCalledTimes(1);
  const { events } = await listOwnerEvents(store, event.owner, { limit: 10 }, Date.now() + EVENT_SETTLE_MS + 1000);
  expect(events.map((e) => e.type)).toEqual(["withdrawal.searching"]);
}, 15_000);

it.each(["throws", "hangs"])("a WEBHOOKS row that %s changes nothing in a parallel tick", async (mode) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const tick = async (hooked: boolean) => {
    (store as MemoryStore).rows.clear();
    mocks.run.mockClear();
    submitted = 0;
    await seed();
    if (hooked) await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    const memory = store as MemoryStore;
    const get = MemoryStore.prototype.get.bind(memory);
    const reads = vi.spyOn(memory, "get").mockImplementation((key, sort) =>
      hooked && sort === "WEBHOOKS"
        ? mode === "hangs" ? new Promise<never>(() => {}) : Promise.reject(Error("ThrottlingException"))
        : get(key, sort),
    );
    const started = Date.now();
    const result = await handler(event);
    const elapsed = Date.now() - started;
    reads.mockRestore();
    return { outcome: { result, ...(await outcome()) }, elapsed };
  };
  const plain = await tick(false);
  const faulted = await tick(true);
  expect(faulted.outcome).toEqual(plain.outcome);
  // A tick's webhook work, table faults included, stops within three seconds.
  expect(faulted.elapsed).toBeLessThan(3500);
  vi.restoreAllMocks();
}, 15_000);

it("writes the searching event with the first paid intent and no separate events while filling", async () => {
  await seed();
  const order: string[] = [];
  const memory = store as MemoryStore;
  const put = MemoryStore.prototype.put.bind(memory);
  const puts = vi.spyOn(memory, "put").mockImplementation(async (row, expected, options) => {
    await put(row, expected, options);
    if (row.sk.startsWith("EVENT#")) order.push("event");
  });
  const atomicPut = MemoryStore.prototype.atomicPut.bind(memory);
  const writes = vi.spyOn(memory, "atomicPut").mockImplementation(async (rows) => {
    await atomicPut(rows);
    if (rows.some(({ row }) => row.sk.startsWith("EVENT#"))) {
      expect(rows.some(({ row }) => row.sk.startsWith("JOB#"))).toBe(true);
      order.push("intent and event");
    }
  });
  mocks.run.mockImplementation(async () => {
    order.push("POST");
    return { id: `compute-${submitted}` };
  });
  await handler(event);
  puts.mockRestore();
  writes.mockRestore();
  expect(order).toEqual(["intent and event", "POST", "POST", "POST", "POST"]);
});

describe("owner GPU budget", () => {
  const budgetRow = () => store.get(pk, ownerGpuDaySk(new Date()));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("charges each chunk to the owner in its own conditional write before its POST", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    mocks.run.mockImplementation(async (input) => {
      const job = await saved();
      expect(job.parallelSlots!.find((s) => s.attempt === input.attempt)!.runpodId).toBeUndefined();
      expect(await budgetRow()).toMatchObject({ version: input.attempt, reservedSeconds: UNIT * (input.attempt + 1) });
      return { id: `compute-${input.attempt}` };
    });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(await saved()).toMatchObject({ gpuBudgetReservedSeconds: 4 * UNIT });
    expect(await budgetRow()).toMatchObject({ reservedSeconds: 4 * UNIT });
  });

  it("stops adding chunks at the owner budget and pauses only once nothing is running", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", String(2 * UNIT));
    await seed();
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: 2 * UNIT });
    // Running chunks are polled, never cancelled or resubmitted.
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "searching" });
    states["compute-1"] = output("pinning", 0);
    states["compute-2"] = output("pinning", 1);
    await handler(event);
    expect(await saved()).toMatchObject({ status: "paused", error: OWNER_GPU_BUDGET_REACHED, attempt: 2, parallelSlots: [] });
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(await budgetRow()).toMatchObject({ reservedSeconds: 2 * UNIT });
  });

  it("is shared by the owner's withdrawals", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", String(3 * UNIT));
    await seed();
    await seed({}, "other-job");
    await handler(event);
    await handler({ ...event, jobId: "other-job" });
    expect(mocks.run).toHaveBeenCalledTimes(3);
    expect(await saved()).toMatchObject({ gpuBudgetReservedSeconds: 3 * UNIT });
    expect(await saved("other-job")).toMatchObject({
      status: "paused",
      error: OWNER_GPU_BUDGET_REACHED,
      gpuBudgetReservedSeconds: 0,
    });
    expect(await budgetRow()).toMatchObject({ reservedSeconds: 3 * UNIT });
  });

  it("waits a tick when another withdrawal reserves between chunks, then re-reads the budget", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", String(3 * UNIT));
    await seed();
    const real = store.atomicPut.bind(store);
    let calls = 0;
    vi.spyOn(store, "atomicPut").mockImplementation(async (writes) => {
      // After this job's first chunk, another withdrawal of the owner takes one unit.
      if (++calls === 2) {
        const row = (await budgetRow())!;
        await store.put({ ...row, version: row.version + 1, reservedSeconds: (row.reservedSeconds as number) + UNIT }, row.version);
      }
      return real(writes);
    });
    await handler(event);
    // The second chunk's save met the other withdrawal's charge: nothing more this tick.
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: UNIT });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: 2 * UNIT });
    expect(await budgetRow()).toMatchObject({ reservedSeconds: 3 * UNIT });
  });
});

describe("GPU usage metering", () => {
  /** A status with the provider's queue and execution times in milliseconds. */
  const timed = (state: State, delayMs?: number, executionMs?: number): State => {
    const timing = { ...(delayMs === undefined ? {} : { delayMs }), ...(executionMs === undefined ? {} : { executionMs }) };
    return typeof state === "function" ? (identity) => ({ ...state(identity), timing }) : { ...state, timing };
  };

  it("meters every finished chunk's provider time once, whatever its outcome", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2), slot(3)] });
    states.c0 = timed(output("pinning", 0), 60_000, 600_000);
    states.c1 = timed({ status: "FAILED" }, 30_000, 60_000);
    await handler(event);
    let job = await saved();
    expect(job.usage).toEqual({ chunks: 2, failed: 1, runMs: 660_000, queueMs: 90_000, unmeasured: 0 });
    expect(job.status).toBe("paused");
    // The paused tick stops the two still running; each is metered when seen stopped.
    expect(await handler(event)).toMatchObject({ done: false });
    states.c2 = timed({ status: "FAILED" }, 1_000, 1_000);
    states.c3 = timed({ status: "CANCELLED" }, 2_000);
    expect(await handler(event)).toMatchObject({ done: true });
    job = await saved();
    expect(job.usage).toEqual({ chunks: 4, failed: 3, runMs: 661_000, queueMs: 93_000, unmeasured: 1 });
    // A paused job drops its stopped chunks once metered; resume repeats their ranges.
    expect(job.parallelSlots).toEqual([]);
    await handler(event);
    expect((await saved()).usage).toEqual(job.usage);
  });

  it("counts an expired chunk as failed and unmeasured, once", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c0 = { status: "TIMED_OUT", expired: true };
    await handler(event);
    let job = await saved();
    expect(job.usage).toEqual({ chunks: 1, failed: 1, runMs: 0, queueMs: 0, unmeasured: 1 });
    expect(job.parallelSlots!.map((s) => s.runpodId)).toEqual(["c1"]);
    // The paused tick stops the other chunk; when that one expires too it is counted once.
    await handler(event);
    states.c1 = { status: "TIMED_OUT", expired: true };
    await handler(event);
    await handler(event);
    job = await saved();
    expect(job.usage).toEqual({ chunks: 2, failed: 2, runMs: 0, queueMs: 0, unmeasured: 2 });
    expect(job.parallelSlots).toEqual([]);
  });

  it("counts a chunk held for CPU review once, however often it is seen again", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    states.c0 = timed(output("pinning", 0, [PIN]), 10_000, 60_000); // The CPU stub answers { valid: false }.
    await handler(event);
    await handler(event);
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification." });
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0", metered: true }]);
    expect(job.usage).toEqual({ chunks: 1, failed: 0, runMs: 60_000, queueMs: 10_000, unmeasured: 0 });
  });

  it("leaves running chunks unmetered and counts a chunk without usable times as unmeasured", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c0 = output("pinning", 0); // finished, but no provider times
    await handler(event);
    const job = await saved();
    expect(job.usage).toEqual({ chunks: 1, failed: 0, runMs: 0, queueMs: 0, unmeasured: 1 });
    expect(job.parallelSlots!.find((s) => s.runpodId === "c1")!.metered).toBeUndefined();
  });

  it("saves a finished chunk's time before checking its output, so a rejected output keeps it", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c0 = timed((identity) => {
      const good = output("pinning", 0)(identity);
      return { ...good, output: { ...good.output, kernelCommit: "f".repeat(40) } };
    }, 5_000, 60_000);
    // The mismatch stops the tick for an operator, without the end-of-tick save.
    await expect(handler(event)).rejects.toThrow("CandidateContextMismatch");
    const job = await saved();
    expect(job.usage).toEqual({ chunks: 1, failed: 0, runMs: 60_000, queueMs: 5_000, unmeasured: 0 });
    expect(job.parallelSlots!.map((s) => [s.runpodId, s.metered])).toEqual([["c0", true], ["c1", undefined]]);
    // Nothing else from the tick was saved: the chunk is neither credited nor dropped.
    expect(job).toMatchObject({ attempt: 0, computeSeconds: 0, status: "searching" });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.cpu).not.toHaveBeenCalled();
  });

  it("saves a finished chunk's time before a later status call fails", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    states.c0 = timed({ status: "FAILED" }, 1_000, 30_000);
    mocks.status.mockImplementation(async (id: string) => {
      if (id === "c1") throw Error("ThrottlingException");
      return states[id] ?? { id, status: "IN_PROGRESS" };
    });
    await expect(handler(event)).rejects.toThrow("ThrottlingException");
    const job = await saved();
    expect(job.usage).toEqual({ chunks: 1, failed: 1, runMs: 30_000, queueMs: 1_000, unmeasured: 0 });
    expect(job.parallelSlots!.map((s) => [s.runpodId, s.metered])).toEqual([["c0", true], ["c1", undefined]]);
  });

  it("meters a completed chunk whose output can't be read, then stops for the operator", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.status.mockImplementation(async (id: string) => {
      throw new UnreadableOutput(
        { id, status: "COMPLETED", timing: { delayMs: 2_000, executionMs: 40_000 } },
        Error("ComputeOutputIdentityMismatch"),
      );
    });
    await expect(handler(event)).rejects.toThrow("ComputeOutputIdentityMismatch");
    let job = await saved();
    expect(job.usage).toEqual({ chunks: 1, failed: 0, runMs: 40_000, queueMs: 2_000, unmeasured: 0 });
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0", metered: true }]);
    // Seen again by a later poll, it isn't counted twice.
    await expect(handler(event)).rejects.toThrow("ComputeOutputIdentityMismatch");
    job = await saved();
    expect(job.usage!.chunks).toBe(1);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("still cancels each running chunk as it's polled when a later status call fails", async () => {
    await seed({ status: "paused", parallelSlots: [slot(0), slot(1), slot(2)] });
    states.c1 = timed({ status: "FAILED" }, 1_000, 8_000);
    mocks.status.mockImplementation(async (id: string) => {
      if (id === "c2")
        throw new UnreadableOutput({ id, status: "COMPLETED", timing: { delayMs: 2_000, executionMs: 2_000 } }, Error("ComputeOutputMissing"));
      return states[id] ?? { id, status: "IN_PROGRESS" };
    });
    await expect(handler(event)).rejects.toThrow("ComputeOutputMissing");
    // The running chunk polled before the failure was stopped.
    expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["c0"]);
    const job = await saved();
    expect(job.usage).toEqual({ chunks: 2, failed: 1, runMs: 10_000, queueMs: 3_000, unmeasured: 0 });
    expect(job.parallelSlots!.map((s) => [s.runpodId, s.metered])).toEqual([["c0", undefined], ["c1", true], ["c2", true]]);
  });

  it("logs a failed metering save for an unreadable output and keeps the operator's error", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.status.mockImplementation(async (id: string) => {
      throw new UnreadableOutput({ id, status: "COMPLETED", timing: { delayMs: 1, executionMs: 2 } }, Error("ComputeOutputMissing"));
    });
    const put = vi.spyOn(store, "put").mockRejectedValueOnce(new Conflict("Concurrent update"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(handler(event)).rejects.toThrow("ComputeOutputMissing");
    expect(put).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([line]) => String(line))).toContain(
      JSON.stringify({ gpuUsage: "record_failed", error: "Error" }),
    );
    // Nothing was saved: the chunk stays on the job, visibly unmetered, for a later poll.
    const job = await saved();
    expect(job.usage).toBeUndefined();
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0" }]);
    expect(job.parallelSlots![0].metered).toBeUndefined();
    vi.restoreAllMocks();
  });
});

describe("chain checkpoint recovery", () => {
  afterEach(() => vi.restoreAllMocks());

  const tick = async (input: import("../server/search-network").SearchEvent) => {
    const result = await handler(input);
    if (!result || typeof result !== "object" || !("owner" in result)) throw new Error("Unexpected provider-health result");
    return result;
  };
  const unavailable = async () => {
    const { withApiErrorCode } = await import("../server/api-errors");
    return withApiErrorCode("chain_unavailable", () => { throw new TypeError("fetch failed"); });
  };
  const networkSpy = async () => vi.spyOn((await import("../server/chain")).chain, "assertNetwork");

  it("recovers a transport failure without preparing or repeating a paid submission", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    mocks.parallelism = 1;
    const check = await networkSpy();
    check.mockImplementationOnce(unavailable);
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, waitSeconds: 15, chainReadFailures: 1 });
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "searching", parallelSlots: [expect.objectContaining({ runpodId: "c0" })], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    const resumed = await tick(waiting);
    expect(resumed).toMatchObject({ done: false, chainReadFailures: 0 });
    expect(mocks.status).toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("waits out about five minutes of chain outage, then pauses and drains saved provider IDs without another chain read", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    const check = await networkSpy();
    check.mockImplementation(unavailable);
    let next = await tick(event), waited = 0;
    for (const [i, waitSeconds] of CHAIN_WAITS_SECONDS.entries()) {
      expect(next).toMatchObject({ done: false, chainReadFailures: i + 1, waitSeconds });
      expect(await saved()).toMatchObject({ status: "searching" });
      waited += waitSeconds;
      next = await tick(next);
    }
    expect(waited).toBe(285);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(next).toMatchObject({ done: false, chainReadFailures: CHAIN_WAITS_SECONDS.length + 1 });
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Chain provider unavailable"), parallelSlots: [expect.objectContaining({ runpodId: "c0" })], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.status.mockResolvedValue({ status: "IN_PROGRESS" });
    next = await tick(next);
    expect(next).toMatchObject({ done: false });
    expect(mocks.cancel).toHaveBeenCalled();
    mocks.status.mockResolvedValue({ status: "CANCELLED" });
    expect(await tick(next)).toMatchObject({ done: true });
    expect(check).toHaveBeenCalledTimes(CHAIN_WAITS_SECONDS.length + 1);
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Chain provider unavailable"), parallelSlots: [] });
  });

  it("keeps an uncertain submission fenced when the chain provider stays unavailable", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0, "pinning", null)], oneSubmissionAllowed: true, gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    (await networkSpy()).mockImplementation(unavailable);
    const result = await tick({ ...event, chainReadFailures: CHAIN_WAITS_SECONDS.length });
    expect(result).toMatchObject({ done: true });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", error: expect.stringContaining("Submission outcome unknown"), gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    expect(job).not.toHaveProperty("oneSubmissionAllowed");
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("does not retry a provider identity mismatch", async () => {
    await seed();
    (await networkSpy()).mockRejectedValue(new Error("Chain provider is not Bitcoin mainnet"));
    await expect(tick(event)).rejects.toThrow("not Bitcoin mainnet");
    expect(mocks.prepareRun).not.toHaveBeenCalled();
  });
});

describe("store conflict recovery", () => {
  afterEach(() => vi.restoreAllMocks());

  type Tick = import("../server/search-network").SearchEvent & { done?: boolean; waitSeconds?: number };
  const tick = async (input: Tick) => (await handler(input)) as Tick;
  /** Firestore refusing a commit (ABORTED) that the read-back found hadn't landed, as the store reports it. */
  const aborted = () => new Conflict("Input reserved or concurrent update", { check: "commit", rows: ["OWNER/JOB"], grpcCode: 10 });
  /** Refuses the job writes `refuse` picks, `times` times, with `aborted`; every other write goes through. */
  const refuseJobWrites = (refuse: (job: Job) => boolean, times = Infinity) => {
    const put = store.put.bind(store);
    let left = times;
    return vi.spyOn(store, "put").mockImplementation(async (row, expected, options) => {
      if (left > 0 && row.sk === sk && refuse(row.job as Job)) {
        left -= 1;
        throw aborted();
      }
      return put(row, expected, options);
    });
  };
  const conflictLines = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((line) => line.coordinator === "store_conflict");

  it("answers a refused save with no paid POST with the workflow's state, and the next tick credits the chunk after a new CPU check", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2), slot(3)] });
    // Three slots fill the endpoint once chunk 2 has finished: nothing is sent.
    mocks.parallelism = 3;
    states.c2 = output("pinning", 2);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    refuseJobWrites((job) => (job.completedAttempts ?? []).includes(2), 1);
    const waiting = await tick({ ...event, polls: 7 });
    expect(waiting).toEqual({ ...event, polls: 8, chainReadFailures: 0, conflictRetries: 1, afterConflict: true, done: false, waitSeconds: 5 });
    // One line, with the row's kind, the check, and the gRPC code: no owner, key or job ID.
    const lines = conflictLines(log);
    expect(lines).toEqual([{ coordinator: "store_conflict", check: "commit", rows: ["OWNER/JOB"], grpcCode: 10,
      paidPostStarted: false, conflictRetries: 1, outcome: "retried" }]);
    expect(JSON.stringify(lines)).not.toMatch(/test-job|OWNER#|JOB#/);
    // The chunk's GPU time was saved before the refused write; its credit wasn't.
    let job = await saved();
    expect(job).toMatchObject({ attempt: 0, computeSeconds: 0, usage: { chunks: 1 } });
    expect(job.completedAttempts ?? []).toEqual([]);
    expect(mocks.cpu.mock.calls.filter(([input]) => input.action === "verify")).toHaveLength(1);

    const next = await tick(waiting);
    // The tick after the retry sends no new paid work, so it carries the count on.
    expect(next).toMatchObject({ done: false, polls: 9, conflictRetries: 1 });
    expect(next).not.toHaveProperty("afterConflict");
    job = await saved();
    expect(job).toMatchObject({ attempt: 0, completedAttempts: [2], computeSeconds: 72, usage: { chunks: 1 } });
    // The CPU checked the chunk's output again before crediting it.
    expect(mocks.cpu.mock.calls.filter(([input]) => input.action === "verify")).toHaveLength(2);
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("fails the tick for an operator when the refused save follows a paid POST", async () => {
    mocks.parallelism = 1;
    await seed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // The save of the provider's ID, after the POST.
    refuseJobWrites((job) => (job.parallelSlots ?? []).some((s) => s.runpodId));
    await expect(tick(event)).rejects.toBeInstanceOf(Conflict);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(conflictLines(log)).toEqual([expect.objectContaining({ paidPostStarted: true, conflictRetries: 1, outcome: "operator" })]);
    // The intent stays without its ID, fenced for the operator; the reservation stays.
    const job = await saved();
    expect(job.parallelSlots!.map((s) => s.runpodId ?? null)).toEqual([null]);
    expect(job).toMatchObject({ status: "searching", gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
  });

  it("fails the tick for an operator when any write after the tick's first paid POST is refused", async () => {
    mocks.parallelism = 1;
    await seed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // The tick's last save, after the POST and the save of its ID.
    let withId = 0;
    refuseJobWrites((job) => (job.parallelSlots ?? []).some((s) => s.runpodId) && ++withId === 2);
    await expect(tick(event)).rejects.toBeInstanceOf(Conflict);
    expect(withId).toBe(2);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(conflictLines(log)).toEqual([expect.objectContaining({ paidPostStarted: true, outcome: "operator" })]);
    expect((await saved()).parallelSlots!.map((s) => s.runpodId ?? null)).toEqual([expect.any(String)]);
  });

  it("leaves a conflict that persists for an operator after CONFLICT_RETRY_LIMIT retried ticks", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 1;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    refuseJobWrites(() => true);
    let state: Tick = event;
    for (let n = 1; n <= CONFLICT_RETRY_LIMIT; n++) {
      state = await tick(state);
      expect(state).toMatchObject({ done: false, waitSeconds: 5, conflictRetries: n });
    }
    await expect(tick(state)).rejects.toBeInstanceOf(Conflict);
    expect(conflictLines(log).map((line) => [line.conflictRetries, line.outcome])).toEqual([
      ...Array.from({ length: CONFLICT_RETRY_LIMIT }, (_, i) => [i + 1, "retried"]),
      [CONFLICT_RETRY_LIMIT + 1, "operator"],
    ]);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("still ends the old execution when a newer revision was written after a retried tick", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 1;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refusal = refuseJobWrites(() => true, 1);
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, conflictRetries: 1, revision: 0 });
    refusal.mockRestore();
    // An operator's reconciliation records a new polling revision for a new execution.
    const row = (await store.get(pk, sk))!;
    await store.put({ ...row, version: row.version + 1, job: { ...(row.job as Job), revision: 1 } }, row.version);
    mocks.status.mockClear();
    expect(await tick(waiting)).toMatchObject({ done: true, revision: 0 });
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it("counts a paid POST as started before it is sent, not once it answers", async () => {
    mocks.parallelism = 1;
    await seed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // The POST never answers and the tick's save after it is refused: the tick is the operator's.
    mocks.run.mockImplementationOnce(async () => { throw new Error("lost response"); });
    let sent = 0;
    refuseJobWrites((job) => Boolean(job.parallelSlots?.length) && ++sent === 1);
    await expect(tick(event)).rejects.toBeInstanceOf(Conflict);
    expect(conflictLines(log)).toEqual([expect.objectContaining({ paidPostStarted: true, outcome: "operator" })]);
  });

  it("leaves superseded chunks it cancelled to pause the withdrawal when the next tick can't settle the hit", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1), slot(2), slot(3)] });
    // A full endpoint: the tick sends nothing new.
    mocks.health.mockImplementation(async () => ({ jobs: { inQueue: 4, inProgress: 0 } }));
    states.c2 = output("pinning", 2, [PIN]);
    mocks.cpu.mockImplementation((input: { action: string }) =>
      input.action === "export"
        ? { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" }
        : { valid: true, sequence: pinned.sequence, locktime: pinned.locktime, candidate: PIN },
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The hit's save is refused after the superseded chunks were cancelled.
    const refusal = refuseJobWrites((job) => job.solution !== undefined, 1);
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, conflictRetries: 1 });
    expect(mocks.cancel.mock.calls.map((c) => c[0]).sort()).toEqual(["c0", "c1", "c3"]);
    expect(mocks.run).not.toHaveBeenCalled();
    refusal.mockRestore();
    expect(await saved()).toMatchObject({ status: "searching", stage: "pinning" });
    expect(await saved()).not.toHaveProperty("solution");
    // Next tick: the cancelled chunks read as stopped, and the hit's status read is rate limited.
    states.c0 = states.c1 = states.c3 = { status: "CANCELLED" };
    states.c2 = () => { throw new ProviderRateLimited(); };
    await tick(waiting);
    let job = await saved();
    expect(job).toMatchObject({ status: "paused", error: expect.stringContaining("Compute interrupted"), stage: "pinning" });
    expect(job.parallelSlots!.map((s) => s.runpodId)).toEqual(["c2"]);
    // The paused drain CPU-checks and records the hit; nothing is sent.
    states.c2 = output("pinning", 2, [PIN]);
    await tick(event);
    job = await saved();
    expect(job).toMatchObject({ status: "paused", solution: pinned });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("sends no new paid work on the tick right after a retried one, and fills on the next", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 2;
    // A full endpoint on the refused tick: nothing is sent.
    mocks.health.mockImplementation(async () => ({ jobs: { inQueue: 2, inProgress: 0 } }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refusal = refuseJobWrites(() => true, 1);
    const waiting = await tick(event);
    expect(waiting).toMatchObject({ done: false, conflictRetries: 1, afterConflict: true });
    refusal.mockRestore();
    mocks.health.mockImplementation(async () => ({ jobs: { inQueue: 1, inProgress: 0 } }));
    // The tick after the retry polls and settles only, and carries the count without the suppression.
    const next = await tick(waiting);
    expect(next).toMatchObject({ done: false, conflictRetries: 1 });
    expect(next).not.toHaveProperty("afterConflict");
    expect(mocks.status).toHaveBeenCalled();
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    // The tick after that fills the free GPU, and drops the count.
    const filled = await tick(next);
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1]);
    expect(filled).not.toHaveProperty("conflictRetries");
  });

  it("leaves a Conflict that recurs on every tick allowed to fill for an operator", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 2;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Every reservation is refused: another writer keeps changing the job row.
    const atomicPut = store.atomicPut.bind(store);
    vi.spyOn(store, "atomicPut").mockImplementation(async (writes) => {
      if (writes.some(({ row }) => row.sk === "ADMISSION")) {
        const current = (await store.get(pk, sk))!;
        await store.put({ ...current, version: current.version + 1 }, current.version);
      }
      return atomicPut(writes);
    });
    // Fill (refused), suppressed, fill (refused), ... until the limit fails the tick.
    let state: Tick = event;
    const outcomes: unknown[] = [];
    for (let n = 0; n < 2 * CONFLICT_RETRY_LIMIT + 1; n++) {
      try {
        state = await tick(state);
        outcomes.push([state.conflictRetries ?? 0, state.afterConflict === true]);
      } catch (error) {
        expect(error).toBeInstanceOf(Conflict);
        outcomes.push("operator");
        break;
      }
    }
    expect(outcomes).toEqual([[1, true], [1, false], [2, true], [2, false], [3, true], [3, false], "operator"]);
    expect(conflictLines(log).at(-1)).toMatchObject({ conflictRetries: CONFLICT_RETRY_LIMIT + 1, outcome: "operator" });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([["a retry", { conflictRetries: 1 }], ["a workflow restart", {}]])("carries the count and the suppression through a chain-read wait on the tick after %s", async (_, count) => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 2;
    const { withApiErrorCode } = await import("../server/api-errors");
    const check = vi.spyOn((await import("../server/chain")).chain, "assertNetwork");
    check.mockImplementationOnce(async () =>
      withApiErrorCode("chain_unavailable", () => { throw new TypeError("fetch failed"); }));
    const waited = await tick({ ...event, ...count, afterConflict: true });
    expect(waited).toMatchObject({ done: false, chainReadFailures: 1, ...count, afterConflict: true });
    expect(mocks.status).not.toHaveBeenCalled();
    // The next tick polls and still sends nothing new.
    const next = await tick(waited);
    expect(next).toMatchObject(count);
    expect(next).not.toHaveProperty("afterConflict");
    expect(mocks.status).toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("pauses on the next failed chain check when a last failure's pause was refused", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 1;
    const { withApiErrorCode } = await import("../server/api-errors");
    vi.spyOn((await import("../server/chain")).chain, "assertNetwork").mockImplementation(async () =>
      withApiErrorCode("chain_unavailable", () => { throw new TypeError("fetch failed"); }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refusal = refuseJobWrites((job) => job.status === "paused", 1);
    const waiting = await tick({ ...event, chainReadFailures: CHAIN_WAITS_SECONDS.length });
    expect(waiting).toMatchObject({ done: false, conflictRetries: 1, chainReadFailures: CHAIN_WAITS_SECONDS.length + 1 });
    expect(await saved()).toMatchObject({ status: "searching" });
    refusal.mockRestore();
    await tick(waiting);
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Chain provider unavailable") });
  });

  it("carries the reset of a chain check the refused tick passed", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 1;
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseJobWrites(() => true, 1);
    expect(await tick({ ...event, chainReadFailures: 2 })).toMatchObject({ done: false, conflictRetries: 1, chainReadFailures: 0 });
  });

  it("keeps the sent chain-read count when the refused tick didn't pass a chain check", async () => {
    // A held review drains without a chain check; the hold's save is refused.
    await seed({ status: "paused", error: "Paused by owner.", parallelSlots: [slot(0)] });
    mocks.parallelism = 1;
    states.c0 = output("pinning", 0, [PIN]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseJobWrites((job) => job.reviewHeld === true, 1);
    expect(await tick({ ...event, chainReadFailures: 2 })).toMatchObject({ done: false, conflictRetries: 1, chainReadFailures: 2 });
  });

  it("pauses an intent left unsent as an unknown submission on the tick after a refused save", async () => {
    await seed();
    mocks.parallelism = 1;
    let remaining = 90_000;
    const clock = { remainingMs: () => remaining };
    const atomicPut = store.atomicPut.bind(store);
    vi.spyOn(store, "atomicPut").mockImplementation(async (writes) => {
      await atomicPut(writes);
      // The reservation's write took the client's retries: no time is left to send.
      if (writes.some(({ row }) => (row.job as Job | undefined)?.parallelSlots?.some((s) => !s.runpodId)))
        remaining = SEND_NEEDS_MS - 1;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // The tick's last save, after the intent and its reservation.
    refuseJobWrites(() => true, 1);
    const waiting = (await handler(event, clock)) as Tick;
    expect(waiting).toMatchObject({ done: false, conflictRetries: 1 });
    expect(conflictLines(log)).toEqual([expect.objectContaining({ paidPostStarted: false, outcome: "retried" })]);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({ runpod: "submission_not_sent" }));
    expect(await saved()).toMatchObject({ status: "searching", gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT,
      parallelSlots: [expect.not.objectContaining({ runpodId: expect.anything() })] });
    remaining = 90_000;
    await handler(waiting, clock);
    expect(await saved()).toMatchObject({ status: "paused", error: UNKNOWN_SUBMISSION, gpuBudgetReservedSeconds: UNIT });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("waits, without a store conflict, while another withdrawal of the owner keeps charging the budget", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    mocks.parallelism = 1;
    // Another withdrawal of the owner writes the budget before each of this tick's attempts.
    const atomicPut = store.atomicPut.bind(store);
    vi.spyOn(store, "atomicPut").mockImplementation(async (writes) => {
      if (writes.some(({ row }) => row.sk === ownerGpuDaySk(new Date()))) {
        const budget = await store.get(pk, ownerGpuDaySk(new Date()));
        await store.put({ pk, sk: ownerGpuDaySk(new Date()), version: (budget?.version ?? -1) + 1, reservedSeconds: 0 }, budget?.version);
      }
      return atomicPut(writes);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const next = await tick(event);
    expect(next).toMatchObject({ done: false });
    expect(next).not.toHaveProperty("conflictRetries");
    expect(conflictLines(log)).toEqual([]);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "queued", gpuBudgetReservedSeconds: 0 });
  });

  it("leaves any other store error for an operator, without a conflict line", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    mocks.parallelism = 1;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const put = store.put.bind(store);
    vi.spyOn(store, "put").mockImplementation(async (row, expected, options) => {
      if (row.sk === sk) throw new WriteOutcomeUnknown();
      return put(row, expected, options);
    });
    await expect(tick(event)).rejects.toBeInstanceOf(WriteOutcomeUnknown);
    expect(conflictLines(log)).toEqual([]);
  });
});

describe("grinder image", () => {
  const OTHER = `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"f".repeat(64)}`;

  it("is recorded at the first paid submission, in the same write as its reservation and price", async () => {
    await seed({ grinderImage: undefined });
    mocks.run.mockImplementation(async (input) => {
      // Durable before the paid POST.
      expect(await saved()).toMatchObject({ grinderImage: mocks.image, gpuUsdPerHour: 1.34, gpuBudgetReservedSeconds: UNIT * (input.attempt + 1) });
      return { id: `compute-${input.attempt}` };
    });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(await saved()).toMatchObject({ status: "searching", grinderImage: mocks.image });
  });

  it("lets later submissions on the same image proceed", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    await handler(event);
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1, 2, 3]);
    expect(await saved()).toMatchObject({ status: "searching", grinderImage: mocks.image });
  });

  it.each([
    ["nothing in flight", {}],
    ["a chunk in flight", { status: "searching", parallelSlots: [slot(0)] }],
  ] as [string, Partial<Job>][])("pauses with nothing submitted when the deployed image changed, with %s", async (_, extra) => {
    await seed({ grinderImage: OTHER, gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT, ...extra });
    // A chunk in flight is drained by the paused ticks after.
    expect(await handler(event)).toMatchObject({ done: !extra.parallelSlots });
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true, grinderImage: OTHER, gpuBudgetReservedSeconds: UNIT });
  });

  it("is recorded on a withdrawal with reservations but no image once nothing is in flight", async () => {
    await seed({ grinderImage: undefined, gpuSubmissions: 3, gpuBudgetReservedSeconds: 3 * UNIT, gpuUsdPerHour: 1.34, gpuCapSeconds: CAP });
    mocks.parallelism = 1;
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(await saved()).toMatchObject({ status: "searching", grinderImage: mocks.image, gpuBudgetReservedSeconds: 4 * UNIT });
  });

  it("does not anchor a replacement deployment's binary or credit its empty range", async () => {
    await seed({ grinderImage: OTHER, status: "searching", parallelSlots: [slot(0)] });
    states.c0 = output("pinning", 0);
    expect(await handler(event)).toMatchObject({ done: true });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true,
      grinderImage: OTHER, attempt: 0, completedAttempts: [], parallelSlots: [] });
    expect(job.grinderSha256).toBeUndefined();
    expect(mocks.endpointImage).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("keeps an uncertain submission reconcilable when the deployment image changed", async () => {
    await seed({ grinderImage: OTHER, status: "searching", parallelSlots: [slot(0, "pinning", null)] });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(await saved()).toMatchObject({ status: "paused", error: UNKNOWN_SUBMISSION, grinderImageChanged: true });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("detects endpoint-only drift before a final hit could reach authorization", async () => {
    const solution = { ...pinned, round1: [0, 1, 2, 3, 4, 5, 6, 7], pqb: { pinning: PIN, round0: "0,1,2,3,4,5,6,7 0 0 0 1" } };
    const hit = "0,1,2,3,4,5,6,7,8 0 0 0 1";
    await seed({ status: "searching", stage: "round2", solution, parallelSlots: [slot(0, "round2")] });
    states.c0 = output("round2", 0, [hit]);
    mocks.cpu.mockResolvedValue({ valid: true, candidate: hit, indices: [8, 9, 10, 11, 12, 13, 14, 15, 16] });
    mocks.endpointImage.mockResolvedValue(OTHER);
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true,
      grinderImage: mocks.image, stage: "round2", parallelSlots: [{ runpodId: "c0" }] });
    expect(mocks.endpointImage).toHaveBeenCalledOnce();
    expect(mocks.cpu).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("submits a re-pinned withdrawal, once resumed, on the deployment's image without pausing for it", async () => {
    // Every chunk on the old image ended without a result, then the deployment's image changed.
    await seed({ grinderImage: OTHER, gpuSubmissions: 4, gpuBudgetReservedSeconds: 4 * UNIT, gpuUsdPerHour: 1.34, gpuCapSeconds: CAP,
      parallelSlots: [] });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(await saved()).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true, grinderImage: OTHER });
    await repinGrinderImage({ store, owner: event.owner, jobId: event.jobId, decision: { operator: "op", evidence: "audit://1" },
      image: mocks.image, grinderCommit: servedFixture.grinderCommit, log: () => {} });
    // What the resume route writes once it accepts the job.
    const row = (await store.get(pk, sk))!;
    const job = row.job as Job;
    expect(resumeRefusal(job)).toBeUndefined();
    applyWithdrawal(job, { type: "resume" });
    job.revision++;
    await store.put({ ...row, version: row.version + 1, job }, row.version);
    expect(await handler({ ...event, revision: job.revision })).toMatchObject({ done: false });
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 1, 2, 3]);
    const resumed = await saved();
    expect(resumed).toMatchObject({ status: "searching", grinderImage: mocks.image, gpuBudgetReservedSeconds: 8 * UNIT,
      gpuSubmissions: 8, gpuUsdPerHour: 1.34, gpuCapSeconds: CAP });
    expect(resumed.grinderImageChanged).toBeUndefined();
  });

  it.each([new ProviderRateLimited(), new Error("ProviderImageUnconfirmed")])(
    "defers credit and paid submissions if the endpoint image read fails with %s", async (error) => {
      await seed({ status: "searching", parallelSlots: [slot(0)] });
      states.c0 = output("pinning", 0);
      mocks.endpointImage.mockRejectedValueOnce(error);
      const next = await handler(event);
      expect(next).toMatchObject({ done: false, waitSeconds: 15 });
      expect(await saved()).toMatchObject({ status: "searching", attempt: 0, parallelSlots: [{ runpodId: "c0" }] });
      expect((await saved()).grinderSha256).toBeUndefined();
      expect(mocks.cpu).not.toHaveBeenCalled();
      expect(mocks.run).not.toHaveBeenCalled();
      await handler({ ...event, polls: 1 });
      expect(await saved()).toMatchObject({ attempt: 1, grinderSha256: "d".repeat(64) });
    },
  );
});

describe("start-up time", () => {
  it("is reserved with every submission, and no withdrawal-wide allowance is added", async () => {
    mocks.parallelism = 2;
    expect(UNIT).toBe(gpuSpendLimits.maxInitSeconds + gpuSpendLimits.executionTimeoutMs / 1000 + gpuSpendLimits.maxIdleSeconds);
    await seed();
    await handler(event);
    expect(await saved()).toMatchObject({ gpuBudgetReservedSeconds: 2 * UNIT });
  });
});

describe("frozen cap", () => {
  it("is the one recorded with the price, whatever maxJobUsd is now", async () => {
    // A cap frozen under a smaller maxJobUsd: two units' worth.
    await seed({ gpuUsdPerHour: 1.34, gpuPriceReadAt: "2026-09-29T00:00:00.000Z", gpuCapSeconds: 2 * UNIT, gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(await saved()).toMatchObject({ gpuCapSeconds: 2 * UNIT, gpuBudgetReservedSeconds: 2 * UNIT });
    expect(mocks.gpuUsdPerHour).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["above what 100 USD buys at its price", 268657],
    ["negative", -1],
    ["fractional", 1.5],
  ])("pauses with nothing sent when the recorded cap is %s", async (_, gpuCapSeconds) => {
    await seed({ gpuUsdPerHour: 1.34, gpuPriceReadAt: "2026-09-29T00:00:00.000Z", gpuCapSeconds, gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("GPU-time accounting invalid"), gpuCapSeconds });
  });
});

describe("a cap an operator raised", () => {
  /** What 300 USD buys at 1.34 USD an hour. */
  const RAISED = Math.floor((300 / 1.34) * 3600);
  const frozen = { gpuUsdPerHour: 1.34, gpuPriceReadAt: "2026-09-29T00:00:00.000Z" };

  it("is submitted against after the owner's resume, and pauses the withdrawal again at the raised cap", async () => {
    // Paused at the 100 USD cap with nothing in flight.
    await seed({ ...frozen, gpuCapSeconds: CAP, gpuSubmissions: 1, gpuBudgetReservedSeconds: CAP - UNIT + 1 });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", phase: { status: "paused", cause: { kind: "gpu_limit" } } });
    expect(await raiseGpuCap({ store, owner: event.owner, jobId: event.jobId, maxUsd: 300,
      decision: { operator: "op", evidence: "audit://1" }, log: () => {} })).toMatchObject({ toCapSeconds: RAISED });
    // Two submissions short of the raised cap, then what the resume route writes once it accepts the job.
    const row = (await store.get(pk, sk))!;
    const job = row.job as Job;
    job.gpuBudgetReservedSeconds = RAISED - 2 * UNIT;
    expect(resumeRefusal(job)).toBeUndefined();
    applyWithdrawal(job, { type: "resume" });
    job.revision++;
    await store.put({ ...row, version: row.version + 1, job }, row.version);
    expect(await handler({ ...event, revision: job.revision })).toMatchObject({ done: false });
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(await saved()).toMatchObject({
      status: "searching", gpuBudgetReservedSeconds: RAISED, gpuCapSeconds: RAISED, gpuCapRaisedUsd: 300, gpuUsdPerHour: 1.34,
    });
    states["compute-1"] = output("pinning", 0);
    states["compute-2"] = output("pinning", 1);
    await handler({ ...event, revision: job.revision });
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("GPU-time budget reached"), gpuBudgetReservedSeconds: RAISED });
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["above what the raised USD buys", { gpuCapRaisedUsd: 300, gpuCapSeconds: RAISED + 1 }],
    ["above the 100 USD ceiling without a raised USD", { gpuCapSeconds: RAISED }],
    ["raised above the reviewed raise ceiling", { gpuCapRaisedUsd: 300.01, gpuCapSeconds: CAP }],
    ["raised by a non-finite amount", { gpuCapRaisedUsd: Infinity, gpuCapSeconds: CAP }],
    ["raised by zero", { gpuCapRaisedUsd: 0, gpuCapSeconds: CAP }],
    ["raised by a string", { gpuCapRaisedUsd: "300" as unknown as number, gpuCapSeconds: CAP }],
  ] as [string, Partial<Job>][])("pauses with nothing sent when the recorded cap is %s", async (_, extra) => {
    await seed({ ...frozen, gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT, ...extra });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("GPU-time accounting invalid") });
  });
});

describe("a pin this deployment doesn't serve, with chunks in flight", () => {
  it.each([
    ["a release no longer registered", () => {
      const pin = pinSolver(fixtureVault, "served-test");
      return { ...pin, descriptor: { ...pin.descriptor, id: "gone-test" } } as Job["solver"];
    }],
    ["a release of another search contract", () => pinSolver(fixtureVault, "retired-test")],
  ])("pauses for %s, sends nothing, and the paused ticks cancel its chunks", async (_, solver) => {
    await seed({ solver: solver(), status: "searching", parallelSlots: [slot(0), slot(1)], gpuSubmissions: 2, gpuBudgetReservedSeconds: 2 * UNIT });
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "paused", error: SOLVER_NOT_SERVED, parallelSlots: [{ runpodId: "c0" }, { runpodId: "c1" }] });
    for (const call of [mocks.confirm, mocks.prepareRun, mocks.run]) expect(call).not.toHaveBeenCalled();
    expect(await handler(event)).toMatchObject({ done: false });
    expect(mocks.cancel.mock.calls.map((c) => c[0]).sort()).toEqual(["c0", "c1"]);
    states.c0 = { status: "CANCELLED" };
    states.c1 = { status: "CANCELLED" };
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    // Provider IDs are kept for review.
    expect(await saved()).toMatchObject({ status: "paused", error: SOLVER_NOT_SERVED, parallelSlots: [{ runpodId: "c0" }, { runpodId: "c1" }] });
  });
});

describe("grinder binary", () => {
  it("is recorded from the first finished unit, and a unit from another binary is refused", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)], gpuSubmissions: 2, gpuBudgetReservedSeconds: 2 * UNIT });
    mocks.parallelism = 2;
    states.c0 = output("pinning", 0);
    await handler(event);
    expect(await saved()).toMatchObject({ grinderSha256: "d".repeat(64), attempt: 1 });
    states.c1 = (identity: ProviderSubmissionIdentity) => {
      const finished = output("pinning", 1)(identity);
      return { ...finished, output: { ...finished.output, grinderSha256: "c".repeat(64) } };
    };
    await expect(handler(event)).rejects.toThrow("GrinderBinaryMismatch");
    expect(await saved()).toMatchObject({ grinderSha256: "d".repeat(64), attempt: 1, parallelSlots: expect.arrayContaining([expect.objectContaining({ runpodId: "c1" })]) });
  });
});

describe("grinder commit", () => {
  it("pauses with nothing reserved or sent when the deployment's commit isn't the served release's", async () => {
    process.env.QSB_GRINDER_COMMIT = "f".repeat(40);
    await seed();
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Solver contract"), gpuBudgetReservedSeconds: 0 });
  });
});

it("keeps time at a tick's end for its last save, the event settle and the request's margin", () => {
  expect(TICK_END_RESERVE_MS).toBeGreaterThanOrEqual(WRITE_ALLOWANCE_MS + TICK_SETTLE_LIMIT_MS + TIMEOUT_MARGIN_MS);
});

it("fits a tick's first read, and a network check before it, within the coordinator's handler budget", () => {
  // LOCAL_TICK_MS is the deployed handler budget (server/handler-budgets.json).
  expect(LOCAL_TICK_MS).toBe(handlerBudgets.coordinator * 1000);
  expect(READ_NEEDS_MS + NETWORK_CHECK_MIN_MS).toBeLessThanOrEqual(LOCAL_TICK_MS);
  expect(CONFIG_READ_NEEDS_MS).toBeLessThan(READ_NEEDS_MS);
});

describe("a pause with chunks in flight", () => {
  const verified = (answer: Record<string, unknown>) =>
    mocks.cpu.mockImplementation((input: { action: string }) =>
      input.action === "export" ? { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" } : answer);

  it("keeps ticking, records a verified hit that arrives while paused, sends nothing, and ends once drained", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)], gpuSubmissions: 2, gpuBudgetReservedSeconds: 2 * UNIT, gpuUsdPerHour: 1.34, gpuCapSeconds: CAP });
    mocks.confirm.mockRejectedValue(new Error("ProviderLimitsUnconfirmed"));
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("unconfirmed") });
    // The provider finishes one chunk with a hit; the other is still running and is stopped.
    states.c1 = output("pinning", 1, [PIN]);
    verified({ valid: true, sequence: pinned.sequence, locktime: pinned.locktime, candidate: PIN });
    expect(await handler(event)).toMatchObject({ done: false });
    let job = await saved();
    expect(job).toMatchObject({ status: "paused", error: expect.stringContaining("unconfirmed"), stage: "round1", attempt: 0, solution: pinned });
    expect(job.parallelSlots!.map((s) => s.runpodId)).toEqual(["c0"]);
    expect(mocks.cancel.mock.calls.map((c) => c[0])).toEqual(["c0"]);
    states.c0 = { status: "CANCELLED" };
    expect(await handler(event)).toMatchObject({ done: true });
    job = await saved();
    expect(job).toMatchObject({ status: "paused", stage: "round1", solution: pinned, parallelSlots: [] });
    expect(mocks.confirm).toHaveBeenCalledOnce();
    for (const call of [mocks.prepareRun, mocks.run]) expect(call).not.toHaveBeenCalled();
  });

  it("moves to authorization when a hit that arrives while paused finishes the search", async () => {
    const solution = { ...pinned, round1: [0, 1, 2, 3, 4, 5, 6, 7], pqb: { pinning: PIN, round0: "0,1,2,3,4,5,6,7 0 0 0 1" } };
    const indices = [8, 9, 10, 11, 12, 13, 14, 15, 16];
    await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED, stage: "round2", solution, parallelSlots: [slot(0, "round2"), slot(1, "round2")] });
    const R1 = "0,1,2,3,4,5,6,7,8 0 0 0 1"; // live positions 0-8: indices 8-16
    states.c0 = output("round2", 0, [R1]);
    verified({ valid: true, candidate: R1, indices });
    expect(await handler(event)).toMatchObject({ done: false });
    const job = await saved();
    expect(job).toMatchObject({ status: "awaiting_authorization", stage: "verification", solution: { round2: indices } });
    expect(job.error).toBeUndefined();
    // The superseded chunk is stopped by the finished withdrawal's ticks.
    states.c1 = { status: "CANCELLED" };
    expect(await handler(event)).toMatchObject({ done: true });
    expect((await saved()).parallelSlots).toEqual([]);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("replaces the pause reason with operator review when a finished chunk fails its CPU check, and doesn't poll it again", async () => {
    await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED, parallelSlots: [slot(0), slot(1)] });
    states.c0 = output("pinning", 0, [PIN]); // The CPU stub answers { valid: false }.
    states.c1 = { status: "CANCELLED" };
    expect(await handler(event)).toMatchObject({ done: true });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification." });
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0", heldForReview: true }]);
    mocks.status.mockClear();
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("leaves a chunk whose save of GPU time doesn't fit in the tick for the next tick", async () => {
    await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED, parallelSlots: [slot(0)] });
    states.c0 = { status: "FAILED", timing: { delayMs: 1, executionMs: 1 } };
    let remaining = READ_NEEDS_MS;
    mocks.status.mockImplementation(async (id: string) => {
      remaining = METER_NEEDS_MS - 1;
      return states[id];
    });
    expect(await handler(event, { remainingMs: () => remaining })).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ parallelSlots: [{ runpodId: "c0" }] });
    expect((await saved()).usage).toBeUndefined();
    remaining = 90_000;
    mocks.status.mockImplementation(async (id: string) => states[id]);
    expect(await handler(event, { remainingMs: () => remaining })).toMatchObject({ done: true });
    expect(await saved()).toMatchObject({ parallelSlots: [], usage: { chunks: 1, failed: 1 } });
  });
});

it("budgets a status read for its request and the health read a 404 adds", () => {
  expect(READ_NEEDS_MS).toBe(2 * 20_000 + POST_NEEDS_MS);
});

describe("the endpoint's queue, shared by every withdrawal", () => {
  const busy = (inQueue: number, inProgress = 0) =>
    mocks.health.mockImplementation(async () => ({ jobs: { inQueue, inProgress } }));

  it("sends only as many chunks as the endpoint's workers can take beside the jobs already on it", async () => {
    await seed();
    busy(1, 1); // Another withdrawal's two chunks: two of the four workers are left.
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 1]);
    expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: 2 * UNIT });
  });

  it("sends and reserves nothing while the endpoint has no room, and waits", async () => {
    await seed();
    busy(3, 1);
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    const job = await saved();
    expect(job).toMatchObject({ status: "queued", gpuBudgetReservedSeconds: 0, parallelSlots: [] });
    expect(job.error).toBeUndefined();
    // Room again: the next tick sends.
    busy(0);
    await handler(event);
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([0, 1, 2, 3]);
  });

  it("counts this withdrawal's own chunks, which the endpoint's health includes", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0)] });
    busy(0, 1);
    await handler(event);
    expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1, 2, 3]);
  });

  it("keeps the endpoint slot of an uncertain POST across withdrawals before health reports it", async () => {
    const other = { ...event, jobId: "competing-withdrawal" };
    await seed();
    await seed({}, other.jobId);
    mocks.parallelism = 1;
    mocks.run.mockRejectedValueOnce(new Error("lost submit response"));
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await handler(other)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(await saved()).toMatchObject({ gpuBudgetReservedSeconds: UNIT, parallelSlots: [{ attempt: 0 }] });
    expect(await saved(other.jobId)).toMatchObject({ gpuBudgetReservedSeconds: 0, parallelSlots: [] });
  });

  it("waits, without pausing, when the health read is rate limited", async () => {
    await seed();
    mocks.health.mockImplementation(async () => {
      throw new ProviderRateLimited();
    });
    expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 15 });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "queued" });
  });

  it.each([
    ["an unreadable health", async () => { throw new Error("ProviderHealthUnavailable"); }],
    ["negative counts", async () => ({ jobs: { inQueue: -1, inProgress: 0 } })],
    ["missing counts", async () => ({ jobs: {} })],
  ])("pauses with nothing reserved or sent on %s", async (_name, answer) => {
    await seed();
    mocks.health.mockImplementation(answer);
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: PROVIDER_UNCONFIRMED, gpuBudgetReservedSeconds: 0 });
  });
});

describe("a job the provider no longer knows before its request has settled", () => {
  const pending = (ids: string[]) => {
    const base = mocks.status.getMockImplementation()!;
    mocks.status.mockImplementation(async (id: string, ...rest: unknown[]) => {
      if (ids.includes(id)) throw new ProviderJobPending();
      return base(id, ...rest);
    });
  };

  it("decides nothing: the chunk keeps its slot and GPU, the tick goes on, and it is read again", async () => {
    await seed({ status: "searching", parallelSlots: [slot(0), slot(1)] });
    mocks.parallelism = 2;
    pending(["c0"]);
    expect(await handler(event)).toMatchObject({ done: false });
    const job = await saved();
    expect(job).toMatchObject({ status: "searching", attempt: 0 });
    expect(job.error).toBeUndefined();
    expect(job.parallelSlots!.map((s) => s.runpodId)).toEqual(["c0", "c1"]);
    expect(job.parallelSlots![0].metered).toBeUndefined();
    expect(job.usage).toBeUndefined();
    expect(mocks.run).not.toHaveBeenCalled();
    // Once its request has settled the provider reports it expired: a stopped chunk, as before.
    mocks.status.mockClear();
    states.c0 = { status: "TIMED_OUT", expired: true };
    mocks.status.mockImplementation(async (id: string) => states[id] ?? { id, status: "IN_PROGRESS" });
    await handler(event);
    expect(mocks.status.mock.calls.map((c) => c[0]).sort()).toEqual(["c0", "c1"]);
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("Compute interrupted"),
      usage: { chunks: 1, failed: 1, unmeasured: 1 } });
  });

  it("keeps a paused withdrawal's ticks going until it can be decided", async () => {
    await seed({ status: "paused", error: "Paused by owner.", parallelSlots: [slot(0)] });
    pending(["c0"]);
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "paused", parallelSlots: [{ runpodId: "c0" }] });
    expect(mocks.cancel).not.toHaveBeenCalled();
  });
});

describe("a held GPU-candidate review", () => {
  const solution = { ...pinned, round1: [0, 1, 2, 3, 4, 5, 6, 7], pqb: { pinning: PIN, round0: "0,1,2,3,4,5,6,7 0 0 0 1" } };
  // R1 lies in round2 unit 0 and H1 in unit 1, by the live positions after round1's eight.
  const R1 = "0,1,2,3,4,5,6,7,8 0 0 0 1";
  const positions = unrankSubset(BigInt(workRange("round2", 1).start), 101, 9);
  const H1 = `${positions.join(",")} 0 0 0 1`;
  const indices = positions.map((p) => p + 8);
  /** The CPU refuses the first candidates it is asked about and accepts every later one. */
  const refuseFirst = () => {
    let asked = 0;
    mocks.cpu.mockImplementation((input: { action: string }) =>
      input.action === "export"
        ? { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" }
        : asked++ === 0 ? { valid: false } : { valid: true, candidate: H1, indices });
  };

  it("persists the hold and operator-only evidence before a later slot can fail the tick", async () => {
    await seed({ status: "searching", stage: "round2", solution, parallelSlots: [slot(0, "round2"), slot(1, "round2")] });
    states.c0 = output("round2", 0, [R1]);
    states.c1 = () => { throw new Error("ProviderStatusUnavailable"); };
    await expect(handler(event)).rejects.toThrow("ProviderStatusUnavailable");
    const row = await store.get(pk, sk);
    expect(row?.job).toMatchObject({ status: "paused", reviewHeld: true, error: REVIEW,
      attempt: 0, parallelSlots: [{ runpodId: "c0", heldForReview: true }, { runpodId: "c1" }] });
    expect(row?.job).not.toHaveProperty("gpuReviewEvidence");
    expect(row?.gpuReviewEvidence).toEqual([{ runpodId: "c0", stage: "round2", attempt: 0,
      grinderSha256: "d".repeat(64), candidates: [R1], solution }]);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("saves the hold over a concurrent owner pause of the same paid slot, then ticks again from the stored job", async () => {
    await seed({ status: "searching", stage: "round2", solution, parallelSlots: [slot(0, "round2")] });
    states.c0 = output("round2", 0, [R1]);
    mocks.cpu.mockImplementationOnce(async () => {
      const current = (await store.get(pk, sk))!;
      await store.put({ ...current, version: current.version + 1,
        job: { ...current.job as Job, status: "paused", error: "Paused by owner." } }, current.version);
      return { valid: false };
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // The refused save is a Conflict with no paid POST: the next tick reads the job again.
    const retried = await handler(event);
    expect(retried).toMatchObject({ ...event, done: false, waitSeconds: 5, conflictRetries: 1 });
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
      coordinator: "store_conflict", check: "version", rows: ["OWNER/JOB"], expected: 1, stored: 2, outcome: "retried" }));
    expect(operatorAlerts(log)).toEqual([]);
    const row = await store.get(pk, sk);
    expect(row?.job).toMatchObject({ status: "paused", reviewHeld: true, error: REVIEW,
      parallelSlots: [{ runpodId: "c0", heldForReview: true }] });
    expect(row?.gpuReviewEvidence).toMatchObject([{ candidates: [R1] }]);
    // The next tick finds the hold and alerts the operator.
    expect(await handler(retried)).toMatchObject({ done: true });
    expect(operatorAlerts(log)).toEqual([{ severity: "ERROR", operatorNeeded: { jobId: "test-job", reason: "operator_review_required" } }]);
    log.mockRestore();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("survives a hit that finishes the search on a later tick: never cleared, never polled, never authorized", async () => {
    await seed({ status: "searching", stage: "round2", solution, parallelSlots: [slot(0, "round2"), slot(1, "round2")] });
    mocks.parallelism = 2;
    refuseFirst();
    // Tick 1: c0's candidates fail the CPU check; c1 is still running.
    states.c0 = output("round2", 0, [R1]);
    expect(await handler(event)).toMatchObject({ done: false });
    let job = await saved();
    expect(job).toMatchObject({ status: "paused", error: REVIEW, reviewHeld: true });
    // Tick 2, draining: c1 finishes with a hit the CPU accepts, which finishes the search.
    states.c1 = output("round2", 1, [H1]);
    expect(await handler(event)).toMatchObject({ done: true });
    job = await saved();
    expect(job).toMatchObject({ status: "paused", error: REVIEW, reviewHeld: true, stage: "verification",
      solution: { round2: indices } });
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0", heldForReview: true }]);
    expect(() => coordinatorPublicSolvedResult(job)).toThrow();
    // Later ticks neither poll nor drop the held chunk.
    mocks.status.mockClear();
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.status).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", reviewHeld: true, parallelSlots: [{ runpodId: "c0", heldForReview: true }] });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("outranks a hit that finishes the search in the same tick", async () => {
    await seed({ status: "searching", stage: "round2", solution, parallelSlots: [slot(0, "round2"), slot(1, "round2")] });
    refuseFirst();
    states.c0 = output("round2", 0, [R1]);
    states.c1 = output("round2", 1, [H1]);
    await handler(event, { remainingMs: () => 90_000 });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", error: REVIEW, reviewHeld: true });
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0", heldForReview: true }]);
  });

  it("keeps a held chunk on a job that has already ended, unpolled", async () => {
    await seed({ status: "awaiting_authorization", stage: "verification", reviewHeld: true,
      parallelSlots: [{ ...slot(0, "round2"), heldForReview: true }] });
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.status).not.toHaveBeenCalled();
    const job = await saved();
    expect(job.parallelSlots).toMatchObject([{ runpodId: "c0", heldForReview: true }]);
    // The status alone doesn't publish the result while the review is held.
    expect(() => coordinatorPublicSolvedResult({ ...job, solution } as Job)).toThrow("Coordinator has not published a solved result.");
  });
});

describe("a rate-limited drain without a verifier", () => {
  it.each([
    ["terminal", { status: "confirmed", stage: "verification", parallelSlots: [slot(0)] }],
    ["paused with an unknown submission", {
      status: "paused", error: "Submission outcome unknown.", parallelSlots: [slot(0), slot(1, "pinning", null)],
    }],
  ] as [string, Partial<Job>][])("retries its only known slot when %s", async (_, job) => {
    await seed(job);
    mocks.status.mockRejectedValueOnce(new ProviderRateLimited());
    const next = await handler(event);
    expect(next).toMatchObject({ done: false, waitSeconds: 15 });
    expect((await saved()).parallelSlots).toContainEqual(expect.objectContaining({ runpodId: "c0" }));
    states.c0 = { status: "CANCELLED" };
    expect(await handler({ ...event, polls: 1 })).toMatchObject({ done: true });
    expect(mocks.status).toHaveBeenCalledTimes(2);
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

describe("a chunk drained after the grinder image changed", () => {
  it.each(["queued", "searching"] as const)("drains an inconsistent %s row even after its image is restored", async (status) => {
    await seed({ status, grinderImageChanged: true, parallelSlots: [slot(0)] });
    expect(await handler(event)).toMatchObject({ done: false });
    expect(await saved()).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true });
    expect(mocks.cancel).toHaveBeenCalledWith("c0");
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("is not credited, and its binary isn't recorded, while no binary was recorded before", async () => {
    await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true, parallelSlots: [slot(0)] });
    states.c0 = output("pinning", 0);
    expect(await handler(event)).toMatchObject({ done: true });
    const job = await saved();
    expect(job).toMatchObject({ status: "paused", attempt: 0, completedAttempts: [], parallelSlots: [] });
    expect(job.grinderSha256).toBeUndefined();
  });

  it("still has its candidates CPU-checked, and a refused one held for review", async () => {
    await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true, parallelSlots: [slot(0)] });
    states.c0 = output("pinning", 0, [PIN]); // The CPU stub answers { valid: false }.
    await handler(event);
    expect(await saved()).toMatchObject({ status: "paused", error: REVIEW, reviewHeld: true,
      parallelSlots: [{ runpodId: "c0", heldForReview: true }] });
  });

  it("is credited on the binary recorded before, and stops the tick on another", async () => {
    await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true, grinderSha256: "d".repeat(64),
      parallelSlots: [slot(0), slot(1)] });
    states.c0 = output("pinning", 0);
    await handler(event);
    expect(await saved()).toMatchObject({ attempt: 1, parallelSlots: [{ runpodId: "c1" }] });
    states.c1 = (identity: ProviderSubmissionIdentity) => {
      const done = (output("pinning", 1) as (i: ProviderSubmissionIdentity) => any)(identity);
      return { ...done, output: { ...done.output, grinderSha256: "f".repeat(64) } };
    };
    await expect(handler(event)).rejects.toThrow("GrinderBinaryMismatch");
    expect(await saved()).toMatchObject({ attempt: 1, parallelSlots: [{ runpodId: "c1" }] });
  });
});
