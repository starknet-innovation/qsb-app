import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The coordinator handler on a PQB withdrawal that uses one GPU slot. Several slots at once are
// covered by tests/parallel-search.test.ts. Unsigned fixtures and synthetic provider IDs only.
const mocks = vi.hoisted(() => ({
  enabled: true,
  configured: true,
  image: `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"e".repeat(64)}`,
  parallelismLimit: vi.fn(),
  gpuUsdPerHour: vi.fn(),
  confirm: vi.fn(),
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
  const { servedFixture, otherFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture] };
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
  computeConfigured: () => mocks.configured,
  configuredCompute: async () => ({
    confirm: mocks.confirm,
    endpointImage: async () => mocks.image,
    health: mocks.health,
    prepareRun: mocks.prepareRun,
    status: mocks.status,
    cancel: mocks.cancel,
  }),
}));
// The CPU reference is stubbed here; tests/pqb-protocol.test.ts runs the real one.
vi.mock("../server/pqb-reference", () => ({ pqbReference: (input: unknown) => mocks.cpu(input) }));
import { createHash } from "node:crypto";
import { fixtureVault, otherFixture, servedFixture } from "./solver-fixture";
import { pinSolver } from "../src/lib/provenance";
import { handler, LOCAL_TICK_MS } from "../server/coordinator";
import { store, MemoryStore } from "../server/store";
import type { Job, ProviderSubmissionIdentity, SearchSlot } from "../src/lib/model";
import { pqbWorkerStage, trialsPerNonce, workRange } from "../server/pqb-search";
import { gpuSpendLimits, SUBMISSION_RESERVATION_SECONDS } from "../server/gpu-spend";
import { GRINDER_IMAGE_CHANGED, RETIRED_PROVIDER, UNKNOWN_SUBMISSION } from "../server/parallel-search";
import { EVENT_SETTLE_MS, listOwnerEvents } from "../server/owner-events";
import { registerWebhook } from "../server/webhooks";
import {
  ACTIVE_JOBS_SK,
  ownerGpuDaySk,
  DEPLOYMENT_GPU_PK,
  MIN_OWNER_GPU_SECONDS,
  OWNER_GPU_BUDGET_REACHED,
  claimWithdrawalSlot,
} from "../server/owner-limits";
const event = { owner: "test", jobId: "test-job", revision: 0 };
const pk = "OWNER#test",
  sk = "JOB#test-job";
/** One paid submission's reservation, and the cap 100 USD buys at this file's price of 1.34 USD an hour. */
const UNIT = SUBMISSION_RESERVATION_SECONDS;
const CAP = 268656;
/** Hit lines the output checks accept; only the CPU stub decides whether one is a hit. */
const PIN = "2147483648 500000000 0 0 0 1";
const exported = { problemBase64: "cHVibGlj", problemSha256: "b".repeat(64), packetJson: "{}" };
const slot = (attempt = 0, id: string | null = "compute-1", stage: SearchSlot["stage"] = "pinning"): SearchSlot => ({
  stage,
  attempt,
  providerSubmission: { endpointId: "endpoint", requestToken: `token-${stage}-${attempt}`, inputSha256: "a".repeat(64), executionTimeoutMs: 420_000, ttlMs: 2_220_000 },
  submissionStartedAt: "2026-09-25T00:00:00.000Z",
  ...(id ? { runpodId: id } : {}),
});
/** A finished unit's status, echoing the request identity of the slot it is polled for. */
const completed = (attempt: number, candidates: string[] = [], stage: SearchSlot["stage"] = "pinning", kernelCommit = servedFixture.kernelCommit) =>
  async (id: string, identity: ProviderSubmissionIdentity) => {
    const range = workRange(stage, attempt);
    const trials = stage === "pinning" ? 1000 : range.count * trialsPerNonce(pqbWorkerStage(stage));
    return {
      id,
      status: "COMPLETED",
      executionTime: 1000,
      output: {
        status: "completed",
        checkpoint: "range-complete",
        stage: pqbWorkerStage(stage),
        manifestHash: "a".repeat(64),
        attempt,
        kernelCommit,
        searchVersion: "pqb-grinder-v1",
        workRange: range,
        requestToken: identity.requestToken,
        inputSha256: identity.inputSha256,
        candidates,
        verified: false,
        trials,
        gateHits: stage === "pinning" ? candidates.length : Math.max(candidates.length, Math.round(trials / 2 ** 24)),
        grinderSha256: "d".repeat(64),
      },
    };
  };
async function seed(extra: Partial<Job> = {}) {
  const job = {
    computeProvider: "runpod-serverless",
    id: event.jobId,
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
  await store.put({ pk, sk, version: 0, job });
  await store.put({
    pk,
    sk: "VAULT#v",
    version: 0,
    vault: fixtureVault,
  });
}
const saved = async () => (await store.get(pk, sk))!.job as Job;
/** What the resume route writes: queued again under the next revision, with a repeat allowed. */
async function resume(revision = 0) {
  const row = (await store.get(pk, sk))!;
  const { error, ...job } = row.job as Job;
  await store.put({ ...row, version: row.version + 1, job: { ...job, status: "queued", retryRequested: true, revision } }, row.version);
}
/** A session for the test owner, as the API's sign-in stores one. */
async function session() {
  const token = "a".repeat(43);
  await store.put({ pk: `SESSION#${createHash("sha256").update(token).digest("hex")}`, sk: "AUTH", version: 0, owner: event.owner, network: "mainnet" });
  return { Authorization: `Bearer ${token}` };
}
beforeEach(() => {
  mocks.enabled = true;
  mocks.configured = true;
  (store as MemoryStore).rows.clear();
  vi.clearAllMocks();
  process.env.SOLVER_RELEASE_ID = "served-test";
  process.env.QSB_GRINDER_COMMIT = servedFixture.grinderCommit;
  vi.stubEnv("QSB_GRINDER_IMAGE", mocks.image);
  mocks.parallelismLimit.mockImplementation(async () => 1);
  mocks.gpuUsdPerHour.mockImplementation(() => 1.34);
  mocks.confirm.mockImplementation(async () => {
    const parallelism = await mocks.parallelismLimit();
    return { parallelism, image: mocks.image, get usdPerHour() { return mocks.gpuUsdPerHour(); } };
  });
  mocks.health.mockImplementation(async () => ({ jobs: { inQueue: 0, inProgress: 0 } }));
  mocks.status.mockImplementation(async (id: string) => ({ id, status: "IN_PROGRESS" }));
  mocks.cpu.mockImplementation((input: { action: string }) => (input.action === "export" ? exported : { valid: false }));
  mocks.run.mockImplementation(async () => ({ id: "compute-1" }));
  mocks.prepareRun.mockImplementation(async (request) =>
    Object.assign(() => mocks.run(request.input), {
      identity: { ...slot().providerSubmission, requestToken: request.input.requestToken, inputSha256: request.inputSha256 },
    }),
  );
});
afterEach(() => vi.unstubAllEnvs());
it("does not submit a paused unknown job that already has one later submission allowed", async () => {
  await seed({
    status: "paused",
    error: UNKNOWN_SUBMISSION,
    oneSubmissionAllowed: true,
    parallelSlots: [slot(0, null)],
  });
  expect(await handler(event)).toMatchObject({ done: true });
  for (const call of [mocks.prepareRun, mocks.run, mocks.status, mocks.cancel]) expect(call).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({
    status: "paused",
    oneSubmissionAllowed: true,
    parallelSlots: [slot(0, null)],
  });
});
it("consumes a one-submission allowance before the paid call and does not replay it", async () => {
  await seed({
    oneSubmissionAllowed: true,
    gpuSubmissions: 7,
    gpuBudgetReservedSeconds: 7 * UNIT,
  });
  mocks.run.mockImplementation(async () => {
    // The allowance is already consumed in the write that saved this intent.
    expect(await saved()).not.toHaveProperty("oneSubmissionAllowed");
    throw Error("timeout");
  });
  expect(await handler(event)).toMatchObject({ done: false });
  expect(await saved()).toMatchObject({
    gpuSubmissions: 8,
    gpuBudgetReservedSeconds: 8 * UNIT,
    parallelSlots: [{ attempt: 0, submissionStartedAt: expect.any(String) }],
  });
  expect((await saved()).oneSubmissionAllowed).toBeUndefined();
  expect((await saved()).parallelSlots![0].runpodId).toBeUndefined();
  expect(await handler(event)).toMatchObject({ done: true });
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(await saved()).toMatchObject({
    status: "paused",
    error: expect.stringContaining("outcome unknown"),
    gpuSubmissions: 8,
    gpuBudgetReservedSeconds: 8 * UNIT,
  });
  expect((await saved()).oneSubmissionAllowed).toBeUndefined();
});
it("rejects a vault that omits its network before any paid request", async () => {
  await seed();
  const row = await store.get(pk, "VAULT#v");
  await store.put(
    { ...row!, vault: { publicStateJson: "{}" }, version: row!.version + 1 },
    row!.version,
  );
  await expect(handler(event)).rejects.toThrow("VaultNetworkMismatch");
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});
it("stops a stale workflow revision before any paid request", async () => {
  await seed({ revision: 1 });
  expect(await handler(event)).toMatchObject({ done: true });
  for (const call of [mocks.parallelismLimit, mocks.gpuUsdPerHour, mocks.prepareRun, mocks.run, mocks.status]) expect(call).not.toHaveBeenCalled();
});
it("records submission intent before an ambiguous timeout and does not replay it", async () => {
  await seed();
  mocks.run.mockRejectedValue(Error("timeout"));
  expect(await handler(event)).toMatchObject({ done: false });
  expect(await saved()).toMatchObject({ status: "searching" });
  expect(await handler(event)).toMatchObject({ done: true });
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(await saved()).toMatchObject({
    status: "paused",
    error: expect.stringContaining("outcome unknown"),
  });
});
it("advances only past a fully checked completed unit, and sends the next one", async () => {
  await seed({ status: "searching", parallelSlots: [slot()] });
  mocks.status.mockImplementation(completed(0));
  expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 5 });
  expect(mocks.cpu).toHaveBeenCalledWith(expect.objectContaining({ action: "verify", candidates: [] }));
  expect(await saved()).toMatchObject({ attempt: 1, status: "searching", computeSeconds: 1, parallelSlots: [{ attempt: 1 }] });
  expect(mocks.run.mock.calls.map((c) => c[0].attempt)).toEqual([1]);
});
it("does not advance past a unit the worker reports as interrupted", async () => {
  await seed({ status: "searching", parallelSlots: [slot()] });
  const done = completed(0);
  mocks.status.mockImplementation(async (id, identity) => {
    const result = await done(id, identity);
    const { trials, gateHits, ...output } = result.output;
    return { ...result, output: { ...output, trials: 5, gateHits: 0, status: "interrupted", checkpoint: "requires-verification-or-resume" } };
  });
  expect(await handler(event)).toMatchObject({ done: true });
  expect(await saved()).toMatchObject({
    attempt: 0,
    status: "paused",
    error: "Incomplete work unit. Resume repeats this bounded range; it has not been skipped.",
  });
  expect(mocks.run).not.toHaveBeenCalled();
});
it("resumes an interrupted range without advancing or replaying a still-running request", async () => {
  await seed({ status: "queued", parallelSlots: [slot()], retryRequested: true });
  await handler(event);
  expect(mocks.run).not.toHaveBeenCalled();
  mocks.status.mockResolvedValue({ status: "TIMED_OUT" });
  await handler(event);
  expect(await saved()).toMatchObject({ attempt: 0, status: "searching" });
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(mocks.run.mock.calls[0][0].attempt).toBe(0);
});

it("credits nothing from an output with more candidates than the contract allows", async () => {
  await seed({ status: "searching", parallelSlots: [slot(3)], attempt: 3 });
  mocks.status.mockImplementation(completed(3, Array.from({ length: 33 }, () => PIN)));
  await expect(handler(event)).rejects.toThrow();
  expect(mocks.cpu).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({ attempt: 3, stage: "pinning", status: "searching", computeSeconds: 0, parallelSlots: [{ runpodId: "compute-1" }] });
});

it("keeps polling a paused provider request until cancellation is confirmed", async () => {
  await seed({ status: "paused", parallelSlots: [slot()] });
  mocks.cancel.mockResolvedValue({ status: "CANCELLED" });
  expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 5 });
  expect(mocks.cancel).toHaveBeenCalledWith("compute-1");
  expect(await handler(event)).toMatchObject({ done: false });
  mocks.status.mockResolvedValue({ status: "CANCELLED" });
  expect(await handler(event)).toMatchObject({ done: true });
  expect(mocks.run).not.toHaveBeenCalled();
});

it.each([
  new Error("403"),
  new Error("ProviderLimitsUnconfirmed"),
  new Error("ProviderImageUnconfirmed"),
  new Error("AbortError"),
])(
  "pauses a failed preparation without a paid claim: %s",
  async (error) => {
    await seed({ gpuSubmissions: 7, gpuBudgetReservedSeconds: 7 * UNIT });
    mocks.prepareRun.mockRejectedValueOnce(error);
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({
      status: "paused",
      gpuSubmissions: 7,
      gpuBudgetReservedSeconds: 7 * UNIT,
      attempt: 0,
      parallelSlots: [],
      error: "Solver contract or compute provider configuration unconfirmed; nothing was submitted. Resume after correcting it.",
    });
    await resume();
    expect(await handler(event)).toMatchObject({ done: false });
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(await saved()).toMatchObject({
      gpuSubmissions: 8,
      gpuBudgetReservedSeconds: 8 * UNIT,
      parallelSlots: [{ runpodId: "compute-1" }],
    });
  },
);
it("retains the time budget across a stage transition", async () => {
  await seed({
    stage: "round2",
    attempt: 100,
    gpuBudgetReservedSeconds: CAP,
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await handler(event)).toMatchObject({ done: true, operatorNeeded: "gpu_limit" });
  // The owner's resume would only pause here again, so an operator is alerted.
  expect(log.mock.calls).toEqual([[JSON.stringify({ severity: "ERROR", operatorNeeded: { jobId: "test-job", reason: "gpu_limit" } })]]);
  log.mockRestore();
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({
    status: "paused",
    gpuBudgetReservedSeconds: CAP,
    error: expect.stringContaining("GPU-time budget reached"),
  });
});
it("counts a failed paid POST as uncertain and never resubmits it", async () => {
  await seed({ gpuSubmissions: 7, gpuBudgetReservedSeconds: 7 * UNIT });
  mocks.run.mockRejectedValueOnce(new Error("lost response"));
  expect(await handler(event)).toMatchObject({ done: false });
  expect(await saved()).toMatchObject({
    status: "searching",
    gpuSubmissions: 8,
    gpuBudgetReservedSeconds: 8 * UNIT,
  });
  await handler(event);
  expect(mocks.run).toHaveBeenCalledOnce();
  expect(await saved()).toMatchObject({
    status: "paused",
    error: expect.stringContaining("outcome unknown"),
    gpuSubmissions: 8,
    gpuBudgetReservedSeconds: 8 * UNIT,
  });
});

it("a restarted tick pauses on a paid POST without a recorded outcome, and never sends it again", async () => {
  await seed();
  // The POST went out, but saving its provider ID fails, as after a crash: the tick fails.
  mocks.run.mockImplementationOnce(async () => {
    vi.spyOn(store, "put").mockRejectedValueOnce(new Error("store unavailable"));
    vi.spyOn(store, "atomicPut").mockRejectedValueOnce(new Error("store unavailable"));
    return { id: "lost" };
  });
  await expect(handler(event)).rejects.toThrow("store unavailable");
  vi.mocked(store.put).mockRestore();
  vi.mocked(store.atomicPut).mockRestore();
  // terraform/workflow.tf restarts with the state it sent to the failed tick, plus afterConflict.
  expect(await handler({ ...event, afterConflict: true })).toMatchObject({ operatorNeeded: "reconcile_required" });
  expect(mocks.run).toHaveBeenCalledOnce();
  expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("outcome unknown"), gpuSubmissions: 1 });
});

it.each(["FAILED", "CANCELLED", "TIMED_OUT"])(
  "exhausts repeated %s retries without refunding time",
  async (terminal) => {
    await seed({ gpuBudgetReservedSeconds: CAP - 2 * UNIT });
    await handler(event);
    mocks.status.mockResolvedValue({ status: terminal, executionTime: 1 });
    for (let i = 0; i < 2; i++) {
      // The stopped chunk pauses the withdrawal and keeps its reservation.
      await handler(event);
      expect(await saved()).toMatchObject({
        status: "paused",
        error: expect.stringContaining("Compute interrupted"),
        gpuBudgetReservedSeconds: CAP - UNIT + i * UNIT,
      });
      expect(mocks.run).toHaveBeenCalledTimes(i + 1);
      await resume();
      // The resume repeats it under a new reservation while the cap allows one.
      await handler(event);
    }
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(await saved()).toMatchObject({
      status: "paused",
      gpuBudgetReservedSeconds: CAP,
      error: expect.stringContaining("GPU-time budget reached"),
    });
  },
);
it("journals the final reservation before the paid POST", async () => {
  await seed({ gpuBudgetReservedSeconds: CAP - UNIT });
  mocks.run.mockImplementationOnce(async () => {
    expect(await saved()).toMatchObject({
      status: "searching",
      gpuBudgetReservedSeconds: CAP,
    });
    return { id: "last-job" };
  });
  await handler(event);
  expect(mocks.run).toHaveBeenCalledOnce();
});
it("rejects a submission one second short of a full reservation before preparing it", async () => {
  await seed({ gpuBudgetReservedSeconds: CAP - UNIT + 1 });
  await handler(event);
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({ status: "paused", gpuBudgetReservedSeconds: CAP - UNIT + 1 });
});
it("does not refund a short successful range", async () => {
  await seed({
    status: "searching",
    parallelSlots: [slot(0, "last-job")],
    gpuBudgetReservedSeconds: CAP,
  });
  mocks.status.mockImplementation(completed(0));
  await handler(event);
  await handler(event);
  expect(mocks.run).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({
    status: "paused",
    computeSeconds: 1,
    gpuBudgetReservedSeconds: CAP,
  });
});

it("preserves the exhausted reservation through the authenticated resume route", async () => {
  const { createApp } = await import("../server/app");
  const { Signer } = await import("bip322-js");
  const btc = await import("@scure/btc-signer");
  const { secp256k1 } = await import("@noble/curves/secp256k1.js");
  const key = new Uint8Array(32).fill(1);
  const owner = btc.p2wpkh(secp256k1.getPublicKey(key)).address!;
  const ownerPk = `OWNER#${owner}`;
  const app = createApp(store, { enabled: true });
  const req = (path: string, body: unknown, token?: string) =>
    new Request(`http://localhost/api${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const challenge = await (
    await app.request(req("/auth/challenge", { address: owner }))
  ).json();
  const login = await app.request(
    req("/auth/verify", {
      id: challenge.id,
      signature: Signer.sign(btc.WIF().encode(key), owner, challenge.message),
    }),
  );
  expect(login.status).toBe(200);
  const { token } = await login.json();
  await seed({ status: "paused", gpuBudgetReservedSeconds: CAP, gpuUsdPerHour: 1.34, gpuCapSeconds: CAP });
  const row = (await store.get(pk, sk))!;
  await store.put({ ...row, pk: ownerPk, job: { ...(row.job as Job), owner } });
  await store.put({ ...(await store.get(pk, "VAULT#v"))!, pk: ownerPk });
  const response = await app.request(
    req(`/jobs/${event.jobId}/resume`, {}, token),
  );
  expect(response.status).toBe(202);
  expect((await store.get(ownerPk, sk))!.job).toMatchObject({
    revision: 1,
    gpuBudgetReservedSeconds: CAP,
  });
  await handler({ ...event, owner, revision: 1 });
  expect(mocks.run).not.toHaveBeenCalled();
  // The price frozen for the withdrawal is the one its cap uses; the provider isn't asked again.
  expect(mocks.gpuUsdPerHour).not.toHaveBeenCalled();
  expect((await store.get(ownerPk, sk))!.job).toMatchObject({
    status: "paused",
    gpuBudgetReservedSeconds: CAP,
    error: expect.stringContaining("GPU-time budget reached"),
  });
});
it("retains the reservation when a verified pin advances to round1", async () => {
  await seed({
    status: "searching",
    parallelSlots: [slot(0, "last-job")],
    gpuBudgetReservedSeconds: CAP,
  });
  mocks.status.mockImplementation(completed(0, [PIN]));
  mocks.cpu.mockImplementation((input: { action: string }) =>
    input.action === "export" ? exported : { valid: true, sequence: 2147483648, locktime: 500000000, candidate: PIN },
  );
  await handler(event);
  expect(await saved()).toMatchObject({
    stage: "round1",
    attempt: 0,
    gpuBudgetReservedSeconds: CAP,
  });
  await handler(event);
  expect(mocks.run).not.toHaveBeenCalled();
});

it("searches and verifies under the release the withdrawal pinned", async () => {
  process.env.SOLVER_RELEASE_ID = "external-test";
  process.env.QSB_GRINDER_COMMIT = otherFixture.grinderCommit;
  const pin = pinSolver(fixtureVault, "external-test");
  await seed({ solver: pin });
  await handler(event);
  const request = mocks.prepareRun.mock.calls[0][0];
  expect(request.input).toMatchObject({
    kernelCommit: otherFixture.kernelCommit,
    searchVersion: "pqb-grinder-v1",
    protocol: "pqb-v1",
    ...exported,
  });
  expect(mocks.run).toHaveBeenCalledWith(request.input);
  mocks.status.mockImplementation(completed(0, [PIN], "pinning", otherFixture.kernelCommit));
  mocks.cpu.mockImplementation((input: { action: string }) =>
    input.action === "export" ? exported : { valid: true, sequence: 2147483648, locktime: 500000000, candidate: PIN },
  );
  await handler(event);
  expect(mocks.cpu).toHaveBeenCalledWith(expect.objectContaining({ action: "verify", candidates: [PIN] }));
  expect(await saved()).toMatchObject({
    stage: "round1",
    solution: { sequence: 2147483648, locktime: 500000000, pqb: { pinning: PIN } },
  });
});
it("rejects worker identity mismatch before invoking the CPU verifier", async () => {
  await seed({ status: "searching", parallelSlots: [slot()] });
  mocks.status.mockImplementation(completed(0, [], "pinning", otherFixture.kernelCommit));
  await expect(handler(event)).rejects.toThrow("CandidateContextMismatch");
  expect(mocks.cpu).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({ attempt: 0, parallelSlots: [{ runpodId: "compute-1" }] });
});

it("rejects a deployment release mismatch before reserving paid time", async () => {
  await seed();
  process.env.SOLVER_RELEASE_ID = "external-test";
  await handler(event);
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({ status: "paused", gpuBudgetReservedSeconds: 0, parallelSlots: [] });
});
it("still polls a paid job after the served release changes", async () => {
  await seed({ status: "searching", parallelSlots: [slot(0, "paid-existing")] });
  process.env.SOLVER_RELEASE_ID = "external-test";
  await handler(event);
  expect(mocks.status).toHaveBeenCalledWith("paid-existing", slot().providerSubmission, slot().submissionStartedAt);
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({ status: "searching", parallelSlots: [{ runpodId: "paid-existing" }] });
});

it.each(["queued", "searching"] as const)("deployment switch pauses %s without losing paid IDs or resubmitting after resume", async (status) => {
  const frozen = {
    status,
    parallelSlots: [slot(3, "already-paid")],
    gpuSubmissions: 7,
    gpuBudgetReservedSeconds: 7 * UNIT,
    parameterHashes: { pinning: "c".repeat(64) },
    attempt: 3,
  };
  await seed(frozen);
  const reservation = { pk: "OUTPOINT#reserved", sk: "RESERVATION", version: 0, jobId: event.jobId };
  await store.put(reservation);
  const before = (await store.get(pk, sk))!;
  mocks.enabled = false;
  expect(await handler(event)).toMatchObject({ done: true });
  expect(await saved()).toEqual({
    ...(before.job as Job),
    status: "paused",
    error: "Mainnet disabled by deployment.",
    phase: {
      status: "paused",
      cause: { kind: "deployment_blocked", which: "mainnet", unknownSubmission: false, operatorReview: false },
    },
  });
  expect(await store.get(reservation.pk, reservation.sk)).toEqual(reservation);
  for (const fn of [mocks.parallelismLimit, mocks.gpuUsdPerHour, mocks.prepareRun, mocks.run, mocks.status, mocks.cancel, mocks.cpu]) expect(fn).not.toHaveBeenCalled();
  // The resume route advances the revision and changes paused to queued.
  await resume(1);
  mocks.enabled = true;
  expect(await handler({ ...event, revision: 1 })).toMatchObject({ done: false, waitSeconds: 5 });
  expect(mocks.status).toHaveBeenCalledWith("already-paid", slot(3).providerSubmission, slot(3).submissionStartedAt);
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(await saved()).toMatchObject({ ...frozen, status: "searching", revision: 1 });
  expect(await store.get(reservation.pk, reservation.sk)).toEqual(reservation);
});
it("deployment pause preserves unknown-submission blockers", async () => {
  await seed({ status: "queued", parallelSlots: [slot(0, null)], error: UNKNOWN_SUBMISSION });
  mocks.enabled = false;
  await handler(event);
  const paused = (await store.get(pk, sk))!;
  expect(paused.job).toMatchObject({ status: "paused", parallelSlots: [slot(0, null)], error: expect.stringContaining("Submission outcome unknown") });
  await handler(event);
  expect(await saved()).toEqual(paused.job);
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
});

it("pauses an unstarted queued job and submits it only after an explicit enabled resume", async () => {
  await seed();
  mocks.enabled = false;
  await handler(event);
  expect(await saved()).toMatchObject({ status: "paused", error: "Mainnet disabled by deployment.", attempt: 0, gpuBudgetReservedSeconds: 0, parallelSlots: [] });
  expect(mocks.run).not.toHaveBeenCalled();
  mocks.enabled = true;
  // Re-enabling alone does not start an intentionally paused job.
  await handler(event);
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  await resume(1);
  await handler({ ...event, revision: 1 });
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(await saved()).toMatchObject({ parallelSlots: [{ runpodId: "compute-1" }], gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
});

it.each(["mainnet disabled", "compute configuration missing"])("marks a searching job with a lost POST response unknown when paused for %s, and refuses resume", async (reason) => {
  await seed({ status: "searching", parallelSlots: [slot(0, null)], gpuSubmissions: 7, gpuBudgetReservedSeconds: 7 * UNIT, oneSubmissionAllowed: true });
  if (reason === "mainnet disabled") mocks.enabled = false;
  else mocks.configured = false;
  await handler(event);
  const paused = await saved();
  expect(paused).toMatchObject({
    status: "paused",
    parallelSlots: [slot(0, null)],
    gpuSubmissions: 7,
    gpuBudgetReservedSeconds: 7 * UNIT,
    error: expect.stringContaining("Submission outcome unknown"),
  });
  expect(paused.error).toContain(reason === "mainnet disabled" ? "Mainnet disabled by deployment." : "Compute configuration required.");
  expect(paused).not.toHaveProperty("oneSubmissionAllowed");
  mocks.enabled = true;
  mocks.configured = true;
  const { createApp } = await import("../server/app");
  const response = await createApp(store).request(`/api/jobs/${event.jobId}/resume`, { method: "POST", headers: await session() });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "Reconcile the unknown compute provider submission before retrying.", code: "reconcile_required" });
  await handler(event);
  for (const call of [mocks.prepareRun, mocks.run, mocks.status, mocks.cancel]) expect(call).not.toHaveBeenCalled();
  expect(await saved()).toEqual(paused);
});

it("refuses to resume a withdrawal whose GPU work is on a retired provider, and never sends it work", async () => {
  await seed({
    computeProvider: "aws-batch",
    status: "searching",
    runpodId: "batch-1",
    batchSubmission: { jobName: "qsb-1", inputSha256: "a".repeat(64), inputKey: "inputs/1.json", queue: "queue", definition: "definition" },
    submissionStartedAt: "2026-09-25T00:00:00.000Z",
  });
  await handler(event);
  const paused = await saved();
  expect(paused).toMatchObject({ status: "paused", error: RETIRED_PROVIDER, runpodId: "batch-1" });
  const { createApp } = await import("../server/app");
  const response = await createApp(store).request(`/api/jobs/${event.jobId}/resume`, { method: "POST", headers: await session() });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "operator_review_required" });
  await handler(event);
  expect(await saved()).toEqual(paused);
  for (const call of [mocks.parallelismLimit, mocks.gpuUsdPerHour, mocks.prepareRun, mocks.run, mocks.status, mocks.cancel]) expect(call).not.toHaveBeenCalled();
});

it("refuses to resume a withdrawal paused because its GPU work ran on another grinder image", async () => {
  await seed({ status: "paused", error: GRINDER_IMAGE_CHANGED });
  const paused = await saved();
  const { createApp } = await import("../server/app");
  const response = await createApp(store).request(`/api/jobs/${event.jobId}/resume`, { method: "POST", headers: await session() });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "operator_review_required" });
  expect(await saved()).toEqual(paused);
});

it("keeps the retired-provider finding across ticks and a resume, even once the row no longer shows it", async () => {
  await seed({
    computeProvider: "aws-batch",
    status: "searching",
    parallelSlots: [{ stage: "pinning", attempt: 0, submissionStartedAt: "2026-09-25T00:00:00.000Z", runpodId: "batch-0" }],
  });
  await handler(event);
  expect(await saved()).toMatchObject({ status: "paused", error: RETIRED_PROVIDER, retiredProviderWork: true });
  // An edit that drops the retired slot and the provider name, as a partial manual cleanup might.
  const row = (await store.get(pk, sk))!;
  const { parallelSlots, computeProvider, ...rest } = row.job as Job;
  await store.put({ ...row, version: row.version + 1, job: { ...rest, computeProvider: "runpod-serverless", parallelSlots: [] } }, row.version);
  await handler(event);
  await handler(event);
  expect(await saved()).toMatchObject({ status: "paused", error: RETIRED_PROVIDER, retiredProviderWork: true });
  const { createApp } = await import("../server/app");
  const response = await createApp(store).request(`/api/jobs/${event.jobId}/resume`, { method: "POST", headers: await session() });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "operator_review_required" });
  await handler(event);
  expect(await saved()).toMatchObject({ status: "paused", retiredProviderWork: true });
  for (const call of [mocks.confirm, mocks.prepareRun, mocks.run, mocks.status, mocks.cancel]) expect(call).not.toHaveBeenCalled();
});

it.each(["IN_QUEUE", "IN_PROGRESS"])("resumed paid job polls %s with a five-second wait", async (status) => {
  await seed({ status: "queued", parallelSlots: [slot(0, "already-paid")], retryRequested: true });
  mocks.status.mockResolvedValue({ status });
  expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 5 });
  expect(await saved()).toMatchObject({ status: "searching", parallelSlots: [{ runpodId: "already-paid" }] });
  expect(mocks.prepareRun).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});
it("persists resumed polling state before a transient provider failure", async () => {
  await seed({ status: "queued", parallelSlots: [slot(0, "already-paid")], retryRequested: true });
  mocks.status.mockRejectedValueOnce(new Error("HTTP 429"));
  await expect(handler(event)).rejects.toThrow("HTTP 429");
  expect(await saved()).toMatchObject({ status: "searching", parallelSlots: [{ runpodId: "already-paid" }] });
  expect(await handler(event)).toMatchObject({ done: false, waitSeconds: 5 });
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.prepareRun).not.toHaveBeenCalled();
});

it("persists the request identity in the same paid intent before the provider POST", async () => {
  await seed();
  let identity: ProviderSubmissionIdentity | undefined;
  mocks.run.mockImplementationOnce(async (input) => {
    const job = await saved();
    identity = job.parallelSlots![0].providerSubmission;
    expect(identity).toEqual({ ...slot().providerSubmission, requestToken: input.requestToken,
      inputSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(job).toMatchObject({ status: "searching", computeProvider: "runpod-serverless", gpuSubmissions: 1, gpuBudgetReservedSeconds: UNIT });
    throw Error("lost response");
  });
  await handler(event);
  expect((await saved()).parallelSlots![0].providerSubmission).toEqual(identity);
  expect(identity!.inputSha256).toBe(mocks.prepareRun.mock.calls[0][0].inputSha256);
});

it("sends the worker only public fields", async () => {
  await seed();
  await handler(event);
  const { input } = mocks.prepareRun.mock.calls[0][0];
  expect(Object.keys(input).sort()).toEqual([
    "attempt", "grindSeconds", "kernelCommit", "manifestHash", "packetJson", "problemBase64", "problemSha256",
    "protocol", "requestToken", "searchVersion", "stage", "workRange",
  ]);
});

it.each(["configuration", "prepare"])("retains a pending one-submission allowance during %s failure before paid intent", async (failure) => {
  await seed({ oneSubmissionAllowed: true });
  if (failure === "configuration") mocks.configured = false;
  else mocks.prepareRun.mockRejectedValue(new Error("preparation failed"));
  await handler(event);
  expect(await saved()).toMatchObject({ status: "paused", oneSubmissionAllowed: true, gpuBudgetReservedSeconds: 0 });
  expect(mocks.run).not.toHaveBeenCalled();
});

describe("owner events and webhooks", () => {
  const events = async () =>
    (await listOwnerEvents(store, event.owner, { limit: 100 }, Date.now() + EVENT_SETTLE_MS + 1000)).events;
  async function tick(hooked: boolean, faults?: () => () => void) {
    (store as MemoryStore).rows.clear();
    mocks.run.mockClear();
    await seed();
    if (hooked) await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    const restore = faults?.();
    const started = Date.now();
    const result = await handler(event).catch((error: Error) => ({ threw: error.message }));
    const elapsed = Date.now() - started;
    restore?.();
    // Without the clock and the random request token.
    const { updatedAt, gpuPriceReadAt, parallelSlots, ...job } = await saved();
    const slots = (parallelSlots ?? []).map(({ submissionStartedAt, providerSubmission, ...rest }) => rest);
    return { outcome: { result, job, slots, runs: mocks.run.mock.calls.length }, elapsed };
  }
  /** The table failing under the webhook work: the WEBHOOKS row or an EVENT# write. */
  const fault = (target: string, mode: string) => () => {
    const memory = store as MemoryStore;
    const get = MemoryStore.prototype.get.bind(memory),
      put = MemoryStore.prototype.put.bind(memory);
    const fail = () =>
      mode === "hangs" ? new Promise<never>(() => {}) : Promise.reject(Error("AccessDeniedException"));
    const reads = vi.spyOn(memory, "get").mockImplementation((key, sort) =>
      target === "WEBHOOKS get" && sort === "WEBHOOKS" ? fail() : get(key, sort),
    );
    const writes = vi.spyOn(memory, "put").mockImplementation((row, expected, options) =>
      (target === "WEBHOOKS put" && row.sk === "WEBHOOKS") ||
      (target === "EVENT put" && row.sk.startsWith("EVENT#"))
        ? fail()
        : put(row, expected, options),
    );
    return () => {
      reads.mockRestore();
      writes.mockRestore();
    };
  };

  it("records the tick's status change once", async () => {
    await seed();
    await handler(event);
    await handler(event);
    expect((await events()).map((e) => [e.type, e.subjectId, e.stage])).toEqual([
      ["withdrawal.searching", event.jobId, "pinning"],
    ]);
  });

  it.each(["throws", "hangs"])("a webhook receiver that %s changes nothing in a tick", async (mode) => {
    mocks.transport.mockImplementation(
      mode === "hangs" ? () => new Promise(() => {}) : async () => { throw Error("ECONNRESET"); },
    );
    const plain = await tick(false);
    const hooked = await tick(true);
    // Coordinator delivery has a two-second budget, less than the API's.
    expect(hooked.elapsed).toBeLessThan(2500);
    expect(hooked.outcome).toEqual(plain.outcome);
    expect(plain.outcome.runs).toBe(1);
    expect(mocks.transport).toHaveBeenCalledTimes(1);
    expect((await events()).map((e) => e.type)).toEqual(["withdrawal.searching"]);
  }, 15_000);

  it("a tick that throws still throws the same error after recording", async () => {
    await seed();
    await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    mocks.transport.mockResolvedValue({ status: 204 });
    // The save of the provider's ID, after the POST and the event committed with its intent.
    const put = MemoryStore.prototype.put.bind(store as MemoryStore);
    const puts = vi.spyOn(store, "put").mockImplementation(async (row, expected, options) => {
      if ((row.job as Job | undefined)?.parallelSlots?.some((s) => s.runpodId)) throw Error("lost write");
      return put(row, expected, options);
    });
    await expect(handler(event)).rejects.toThrow("lost write");
    puts.mockRestore();
    expect(await saved()).toMatchObject({ status: "searching" });
    expect(mocks.transport).toHaveBeenCalledTimes(1);
  });

  // The coordinator's records role (terraform/policies/roles.json) reads by key and writes: no query, no delete.
  it("reads and writes only the owner's and Runpod admission records, by key, with no query or delete", async () => {
    await seed();
    await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    mocks.transport.mockResolvedValue({ status: 500 });
    const memory = store as MemoryStore;
    const puts = vi.spyOn(memory, "put"),
      gets = vi.spyOn(memory, "get");
    const atomicPut = vi.spyOn(memory, "atomicPut");
    const other = [vi.spyOn(memory, "list"), vi.spyOn(memory, "delete")];
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.transport).toHaveBeenCalledTimes(1);
    for (const spy of other) expect(spy).not.toHaveBeenCalled();
    const keys = [...puts.mock.calls.map(([row]) => row.pk), ...gets.mock.calls.map(([key]) => key)];
    const webhooks = `WEBHOOK#${event.owner}`;
    const admission = "SYSTEM#RUNPOD#endpoint";
    expect(new Set(keys)).toEqual(new Set([pk, webhooks, admission]));
    expect(atomicPut).toHaveBeenCalledOnce();
    expect(atomicPut.mock.calls[0][0].map(({ row }) => row.pk)).toEqual([pk, admission, pk]);
    for (const spy of [puts, gets, atomicPut, ...other]) spy.mockRestore();
    const role = JSON.parse(readFileSync("terraform/policies/roles.json", "utf8")).customRoles.qsbCoordinatorRecords;
    for (const permission of ["datastore.entities.list", "datastore.entities.delete"])
      expect(role.permissions).not.toContain(permission);
  });

  it.each(["WEBHOOKS get", "WEBHOOKS put", "EVENT put"])(
    "a failing or hanging %s changes nothing in a tick",
    async (target) => {
      mocks.transport.mockResolvedValue({ status: 204 });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const plain = await tick(false);
      for (const mode of ["throws", "hangs"]) {
        const faulted = await tick(true, fault(target, mode));
        expect(faulted.outcome).toEqual(plain.outcome);
        expect(faulted.elapsed).toBeLessThan(3500);
      }
      // A tick that fails still fails with its own error.
      mocks.cpu.mockImplementationOnce(() => { throw Error("export failed"); });
      const failing = await tick(true, fault(target, "throws"));
      expect(failing.outcome.result).toEqual({ threw: "export failed" });
      vi.restoreAllMocks();
    },
    20_000,
  );

  it("commits the searching event with the paid intent without a separate event write", async () => {
    await seed();
    const order: string[] = [];
    const memory = store as MemoryStore;
    const put = MemoryStore.prototype.put.bind(memory);
    const puts = vi.spyOn(memory, "put").mockImplementation(async (row, expected, options) => {
      await put(row, expected, options);
      if (row.sk.startsWith("EVENT#")) order.push("separate event");
    });
    const atomicPut = MemoryStore.prototype.atomicPut.bind(memory);
    const writes = vi.spyOn(memory, "atomicPut").mockImplementation(async (rows) => {
      await atomicPut(rows);
      if (rows.some(({ row }) => row.sk.startsWith("JOB#"))) {
        expect(rows.some(({ row }) => row.sk.startsWith("EVENT#"))).toBe(true);
        order.push("intent and event");
      }
    });
    mocks.run.mockImplementationOnce(async () => {
      order.push("POST");
      return { id: "compute-1" };
    });
    await handler(event);
    puts.mockRestore();
    writes.mockRestore();
    expect(order).toEqual(["intent and event", "POST"]);
  });

  it("queues webhooks when there's no time to send them, and the next tick sends them", async () => {
    await seed();
    await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    mocks.transport.mockResolvedValue({ status: 204 });
    expect(await handler(event, shortAfterPost())).toMatchObject({ done: false });
    expect(mocks.transport).not.toHaveBeenCalled();
    expect(((await store.get(`WEBHOOK#${event.owner}`, "WEBHOOKS"))!.pending as { event: { type: string } }[]).map((p) => p.event.type)).toEqual(["withdrawal.searching"]);
    await handler(event);
    expect(mocks.transport).toHaveBeenCalledOnce();
    expect((await store.get(`WEBHOOK#${event.owner}`, "WEBHOOKS"))!.pending).toEqual([]);
  });

  it("skips delivery unless the request has ample time left, and still records", async () => {
    await seed();
    await registerWebhook(store, event.owner, { url: "https://hooks.example.com/" }, mocks.resolve);
    expect(await handler(event, shortAfterPost())).toMatchObject({ done: false });
    expect(mocks.transport).not.toHaveBeenCalled();
    expect((await events()).map((e) => e.type)).toEqual(["withdrawal.searching"]);
  });
});

/** A request clock with time for the POST, and too little left after it to deliver webhooks. */
function shortAfterPost() {
  let left = LOCAL_TICK_MS;
  mocks.run.mockImplementationOnce(async () => {
    left = 20_000;
    return { id: "compute-1" };
  });
  return { remainingMs: () => left };
}

describe("owner limits", () => {
  const budgetRow = () => store.get(pk, ownerGpuDaySk(new Date()));
  const withBudget = async (reservedSeconds: number) =>
    store.put({ pk, sk: ownerGpuDaySk(new Date()), version: 0, reservedSeconds });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("writes no owner row and changes nothing when the switches are unset", async () => {
    await seed();
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect([...(store as MemoryStore).rows.keys()].filter((k) => k.includes("LIMIT#"))).toEqual([]);
  });

  it("charges the owner in the same conditional write as the per-job reservation, before the POST", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    const atomicPut = vi.spyOn(store, "atomicPut");
    mocks.run.mockImplementationOnce(async () => {
      expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: UNIT });
      expect(await budgetRow()).toMatchObject({ version: 0, reservedSeconds: UNIT });
      return { id: "compute-1" };
    });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(atomicPut).toHaveBeenCalledOnce();
    const [writes] = atomicPut.mock.calls[0];
    expect(writes.map((w) => [w.row.sk, w.expected])).toEqual([
      [sk, 0],
      ["ADMISSION", undefined],
      [ownerGpuDaySk(new Date()), undefined],
      [expect.stringMatching(/^EVENT#/), undefined],
    ]);
    expect(atomicPut.mock.invocationCallOrder[0]).toBeLessThan(mocks.run.mock.invocationCallOrder[0]);
    expect(await saved()).toMatchObject({ parallelSlots: [{ runpodId: "compute-1" }], gpuSubmissions: 1 });
  });

  it.each(["allowlist", "budget"])("records the pause when the owner %s stops a withdrawal", async (limit) => {
    if (limit === "allowlist") vi.stubEnv("QSB_OWNER_ALLOWLIST", "someone-else");
    else vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    if (limit === "budget") await withBudget(36000 - UNIT + 1);
    expect(await handler(event)).toMatchObject({ done: true });
    expect(await saved()).toMatchObject({ status: "paused" });
    expect(mocks.run).not.toHaveBeenCalled();
    const { events } = await listOwnerEvents(store, event.owner, { limit: 10 }, Date.now() + EVENT_SETTLE_MS + 1000);
    expect(events.map((e) => [e.type, e.subjectId])).toEqual([["withdrawal.paused", event.jobId]]);
  });

  it("pauses before preparing when the owner budget is used, like the per-job cap", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    await withBudget(36000 - UNIT + 1);
    const paused = await handler(event);
    expect(paused).toMatchObject({ done: true });
    // The owner's budget isn't this withdrawal's cap: no operator is alerted.
    expect(paused).not.toHaveProperty("operatorNeeded");
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: OWNER_GPU_BUDGET_REACHED, gpuBudgetReservedSeconds: 0 });
    expect(await budgetRow()).toMatchObject({ version: 0, reservedSeconds: 36000 - UNIT + 1 });
  });

  it("charges the deployment's day in the same write, and waits without pausing once the day is full", async () => {
    vi.stubEnv("QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY", String(2 * UNIT));
    await seed();
    const day = `DAY#${new Date().toISOString().slice(0, 10)}`;
    const atomicPut = vi.spyOn(store, "atomicPut");
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(atomicPut.mock.calls[0][0].map((w) => w.row.sk)).toContain(day);
    expect(await store.get(DEPLOYMENT_GPU_PK, day)).toMatchObject({ version: 0, reservedSeconds: UNIT });
    await store.put({ ...(await store.get(DEPLOYMENT_GPU_PK, day))!, version: 1, reservedSeconds: 2 * UNIT }, 0);
    mocks.run.mockClear();
    const before = (await saved()).gpuBudgetReservedSeconds;
    const next = await handler({ ...event, polls: 1 });
    expect(next).not.toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "searching", gpuBudgetReservedSeconds: before });
  });

  it("pauses on a malformed daily cap instead of lifting it", async () => {
    vi.stubEnv("QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY", "lots");
    await seed();
    expect(await handler(event)).toMatchObject({ done: true });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY") });
  });

  it("leaves a store failure reading the day's row to the workflow's retries, without pausing", async () => {
    vi.stubEnv("QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY", String(2 * UNIT));
    await seed();
    const get = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementation(async (rowPk, rowSk) => {
      if (rowPk === DEPLOYMENT_GPU_PK) throw new Error("Unavailable");
      return get(rowPk, rowSk);
    });
    await expect(handler(event)).rejects.toThrow("Unavailable");
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "queued" });
  });

  it("leaves a store failure reading the owner's day row to the workflow's retries, without pausing", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    const get = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementation(async (rowPk, rowSk) => {
      if (rowSk.startsWith("LIMIT#GPU_SECONDS#DAY#")) throw new Error("Unavailable");
      return get(rowPk, rowSk);
    });
    await expect(handler(event)).rejects.toThrow("Unavailable");
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "queued" });
  });

  it("never loosens the per-job cap", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "1000000000");
    await seed({ gpuBudgetReservedSeconds: CAP - UNIT + 1 });
    await handler(event);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringMatching(/^GPU-time budget reached/) });
    expect(await budgetRow()).toBeUndefined();
  });

  it("charges today's budget one submission for a job started before the limit", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed({ gpuSubmissions: 7, gpuBudgetReservedSeconds: 7 * UNIT });
    await handler(event);
    expect(await saved()).toMatchObject({ gpuBudgetReservedSeconds: 8 * UNIT });
    expect(await budgetRow()).toMatchObject({ reservedSeconds: UNIT });
  });

  it("starts each UTC day with a fresh owner budget", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    await store.put({ pk, sk: ownerGpuDaySk(new Date(Date.now() - 86_400_000)), version: 0, reservedSeconds: 36000 });
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(await budgetRow()).toMatchObject({ version: 0, reservedSeconds: UNIT });
  });

  it.each([
    [1000, 1000 + UNIT, true],
    [35700, 35700, false],
  ])("waits a tick when another withdrawal of the owner reserves first (%s)", async (other, total, submits) => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    const real = store.atomicPut.bind(store);
    vi.spyOn(store, "atomicPut").mockImplementationOnce(async (writes) => {
      await withBudget(other);
      return real(writes);
    });
    // The owner's row changed under the reservation: nothing is sent, and the next tick checks again.
    expect(await handler(event)).toMatchObject({ done: false });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "queued", gpuBudgetReservedSeconds: 0 });
    await handler({ ...event, polls: 1 });
    expect(mocks.run).toHaveBeenCalledTimes(submits ? 1 : 0);
    expect(await budgetRow()).toMatchObject({ reservedSeconds: total });
    expect(await saved()).toMatchObject(
      submits
        ? { status: "searching", parallelSlots: [{ runpodId: "compute-1" }] }
        : { status: "paused", error: OWNER_GPU_BUDGET_REACHED, gpuBudgetReservedSeconds: 0 },
    );
  });

  it("writes neither row when the transaction fails, and sends nothing", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    vi.spyOn(store, "atomicPut").mockRejectedValueOnce(new Error("AccessDenied"));
    await expect(handler(event)).rejects.toThrow("AccessDenied");
    expect(mocks.run).not.toHaveBeenCalled();
    const job = await saved();
    expect(job).toMatchObject({ status: "queued", gpuBudgetReservedSeconds: 0 });
    expect(job).not.toHaveProperty("gpuUsdPerHour");
    expect(await budgetRow()).toBeUndefined();
  });

  it("still polls and credits in-flight work with the budget used, and never resubmits it", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", String(MIN_OWNER_GPU_SECONDS));
    await seed({ status: "searching", parallelSlots: [slot()], gpuBudgetReservedSeconds: UNIT });
    await withBudget(MIN_OWNER_GPU_SECONDS);
    expect(await handler(event)).toMatchObject({ done: false });
    mocks.status.mockImplementation(completed(0));
    await handler(event);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ status: "paused", error: OWNER_GPU_BUDGET_REACHED, attempt: 1, computeSeconds: 1, parallelSlots: [] });
    expect(await budgetRow()).toMatchObject({ version: 0, reservedSeconds: MIN_OWNER_GPU_SECONDS });
  });

  it("keeps the owner's charge for a POST whose outcome is unknown, and never replays it", async () => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", "36000");
    await seed();
    mocks.run.mockRejectedValueOnce(Error("timeout"));
    await handler(event);
    await handler(event);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(await saved()).toMatchObject({ status: "paused", error: expect.stringContaining("outcome unknown") });
    expect(await budgetRow()).toMatchObject({ version: 0, reservedSeconds: UNIT });
  });

  it.each([
    ["36000s", "positive integer"],
    [String(MIN_OWNER_GPU_SECONDS - 1), `at least ${MIN_OWNER_GPU_SECONDS}`],
  ])("pauses before any paid request when the owner budget setting is %s", async (value, reason) => {
    vi.stubEnv("QSB_OWNER_MAX_GPU_SECONDS_PER_DAY", value);
    await seed();
    await handler(event);
    expect(mocks.prepareRun).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({
      status: "paused",
      error: expect.stringMatching(new RegExp(`QSB_OWNER_MAX_GPU_SECONDS_PER_DAY must be .*${reason}.* Nothing was submitted\\.`)),
    });
  });

  it.each([
    ["listed", "someone-else,test", true],
    ["not listed", "someone-else", false],
  ])("submits for an owner %s on the allowlist only", async (_, list, submits) => {
    vi.stubEnv("QSB_OWNER_ALLOWLIST", list);
    await seed({ status: "searching", parallelSlots: [slot()] });
    mocks.status.mockImplementation(completed(0));
    await handler(event);
    if (!submits) {
      for (const call of [mocks.status, mocks.cancel, mocks.prepareRun, mocks.run]) expect(call).not.toHaveBeenCalled();
      expect(await saved()).toMatchObject({ status: "paused", parallelSlots: [{ runpodId: "compute-1" }], error: "Wallet is not allowed by deployment configuration." });
      return;
    }
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it("releases the owner's withdrawal slot when the search pauses", async () => {
    await seed({ status: "searching", parallelSlots: [slot()] });
    expect(await claimWithdrawalSlot(store, "test", "next", 1, 0)).toBeUndefined();
    mocks.status.mockResolvedValue({ status: "FAILED" });
    await handler(event);
    expect(await saved()).toMatchObject({ status: "paused" });
    expect(await claimWithdrawalSlot(store, "test", "next", 1, 0)).toMatchObject({ row: { sk: ACTIVE_JOBS_SK } });
  });

  it("releases the owner's withdrawal slot when the search finishes", async () => {
    const round0 = "0,1,2,3,4,5,6,7 0 0 0 1", round1 = "0,1,2,3,4,5,6,7,8 0 0 0 1";
    await seed({
      status: "searching",
      parallelSlots: [slot(0, "compute-1", "round2")],
      stage: "round2",
      solution: { sequence: 2147483648, locktime: 500000000, round1: [0, 1, 2, 3, 4, 5, 6, 7], round2: [], pqb: { pinning: PIN, round0 } },
    });
    expect(await claimWithdrawalSlot(store, "test", "next", 1, 0)).toBeUndefined();
    mocks.status.mockImplementation(completed(0, [round1], "round2"));
    const indices = [8, 9, 10, 11, 12, 13, 14, 15, 16];
    mocks.cpu.mockImplementation((input: { action: string }) => (input.action === "export" ? exported : { valid: true, candidate: round1, indices }));
    await handler(event);
    expect(await saved()).toMatchObject({
      status: "awaiting_authorization",
      stage: "verification",
      solution: { round2: indices, pqb: { pinning: PIN, round0, round1 } },
    });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(await claimWithdrawalSlot(store, "test", "next", 1, 0)).toMatchObject({ row: { sk: ACTIVE_JOBS_SK } });
  });
});
