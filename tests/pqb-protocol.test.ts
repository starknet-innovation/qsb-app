import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// The pqb-grinder-v1 search contract on a PQB withdrawal: worker requests, output checks, pinning
// units and the stage flow. The CPU reference is the real one unless a test stubs a verdict: no
// public fixture holds a solved stage, so an accepted hit is always a stubbed verdict here.
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), status: vi.fn(), cancel: vi.fn(), cpu: vi.fn(),
  parallelism: 1 }));
const image = `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"e".repeat(64)}`;
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture, retiredFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture, retiredFixture] };
});
vi.mock("../server/network", async original => ({ ...await original<any>(), transactionsEnabled: true }));
vi.mock("../server/chain", () => ({ chain: { assertNetwork: async () => {} } }));
vi.mock("../server/providers", () => ({ slipstream: {} }));
vi.mock("../server/compute-provider", () => ({ computeConfigured: () => true,
  configuredCompute: async () => ({
    confirm: async () => ({ parallelism: mocks.parallelism, usdPerHour: 1.34, image }),
    endpointImage: async () => image,
    health: async () => ({ jobs: { inQueue: 0, inProgress: 0 } }),
    prepareRun: mocks.prepare, status: mocks.status, cancel: mocks.cancel }) }));
import { createHash } from "node:crypto";
import { servedFixture, retiredFixture } from "./solver-fixture";
import fixture from "./fixtures/pqb-reference.json";
import contract from "../contracts/pqb-grinder-v1.json";
import { adoptPqb, checkPqbHit, pqbPacket } from "../src/lib/pqb";
import { comb, PACKET_VERSION } from "../src/pqb-core/grind";
import { canonicalManifest, publicVaultSchema, type Job, type ProviderSubmissionIdentity, type PublicVault } from "../src/lib/model";
import { pinSolver, withVaultConfiguration, solverRegistry } from "../src/lib/provenance";
import { PQB_CONSTRUCTION_COMMITS } from "../src/lib/pqb-identity";
import { hex, sha256 } from "../src/pqb-core/primitives";
import { pinFields, PIN_NONCE_SPACE } from "../src/pqb-core/spend";
import { deployedSolver } from "../server/solver-deployment";
import { MemoryStore, store as records } from "../server/store";
import { parallelTick } from "../server/parallel-search";
import { handler } from "../server/coordinator";
import { grindSeconds, pqbWorkerStage, trialsPerNonce, workRange } from "../server/pqb-search";
import { assertSolverRuntime, checkedOutput, inputDigest } from "../server/search-protocol";
import { pqbReference } from "../server/pqb-reference";
import { coordinatorPublicSolvedResult } from "../src/mainnet/coordinatorResult";
import { buildStoredSpendRecord } from "../server/job-spend-record";
import { solutionSchema } from "../src/lib/solution";
import { SUBMISSION_RESERVATION_SECONDS as UNIT } from "../server/gpu-spend";

const event = { owner: fixture.manifest.destination, jobId: fixture.manifest.idempotencyKey, revision: 0 };
const pk = `OWNER#${event.owner}`, sk = `JOB#${event.jobId}`;
/** A request identity for output checks made outside a tick. */
const ID: ProviderSubmissionIdentity = { endpointId: "endpoint", requestToken: "00000000-0000-4000-8000-000000000000", inputSha256: "c".repeat(64), executionTimeoutMs: 420_000, ttlMs: 2_220_000 };
/** Well-formed hit lines. Whether one is a solution is the CPU's verdict alone. */
const PIN = "2147483648 500000000 0 0 0 1", ROUND0 = "0,1,2,3,4,5,6,7 0 0 0 1", ROUND1 = "0,1,2,3,4,5,6,7,8 0 0 0 1";
let vault: PublicVault, store: MemoryStore, serial: number;
/** Every verify request the CPU received, as it was when asked. */
let verified: unknown[];
beforeAll(() => {
  const g = adoptPqb(JSON.stringify({ config: "PQB", seed: fixture.seed }));
  vault = withVaultConfiguration({ id: fixture.manifest.vaultId, name: "Public synthetic PQB fixture",
    network: "mainnet", config: "PQB", createdAt: "2026-11-11T00:00:00.000Z", paymentAddress: event.owner,
    scriptHex: g.scriptHex, scriptHash: g.scriptHash, publicStateJson: g.publicStateJson,
    status: "confirmed", funding: fixture.manifest.funding });
});
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv("SOLVER_RELEASE_ID", servedFixture.id);
  vi.stubEnv("QSB_GRINDER_COMMIT", servedFixture.grinderCommit);
  vi.stubEnv("QSB_GRINDER_IMAGE", image);
  store = new MemoryStore(); serial = 0; mocks.parallelism = 1;
  (records as MemoryStore).rows.clear();
  mocks.prepare.mockImplementation(async request => {
    const n = serial++;
    return Object.assign(async () => ({ id: `test-${n}` }), { identity: {
      ...ID, requestToken: request.input.requestToken, inputSha256: request.inputSha256 } });
  });
  mocks.status.mockImplementation(async (id: string) => ({ id, status: "IN_PROGRESS" }));
  verified = [];
  mocks.cpu.mockImplementation(async (e: { action: string }) => {
    if (e.action === "verify") verified.push(structuredClone(e));
    return pqbReference(e);
  });
});
afterEach(() => vi.unstubAllEnvs());
async function seed(extra: Partial<Job> = {}, into: MemoryStore = store) {
  const manifest = { ...fixture.manifest, solverReleaseId: servedFixture.id };
  const job = { id: event.jobId, owner: event.owner, vaultId: vault.id, createdAt: vault.createdAt,
    updatedAt: vault.createdAt, status: "queued", stage: "pinning", manifest,
    // The production manifest hash is over schema-ordered JSON, which the solved-result check recomputes.
    manifestHash: hex(sha256(new TextEncoder().encode(JSON.stringify(canonicalManifest(manifest))))),
    computeProvider: "runpod-serverless",
    attempt: 0, revision: 0, computeSeconds: 0, gpuBudgetReservedSeconds: 0,
    solver: pinSolver(vault, servedFixture.id), ...extra } as Job;
  await into.put({ pk, sk: `VAULT#${vault.id}`, version: 0, vault });
  await into.put({ pk, sk, version: 0, job });
  return job;
}
const job = async () => (await store.get(pk, sk))!.job as Job;
/** A tick with all of a coordinator request's time left. */
const tick = async () => parallelTick(event, (await store.get(pk, sk))!, store, mocks.cpu, { remainingMs: () => 90_000 }, { postStarted: false });
const reference = (j: Job, action: "export" | "verify", candidates?: string[]) => ({
  publicStateJson: vault.publicStateJson, manifest: j.manifest, stage: j.stage,
  ...(j.solution ? { solution: j.solution } : {}), action, ...(candidates ? { candidates } : {}) });
/** A completed worker output for the unit `attempt` of the job's stage. */
function output(j: Job, candidates: string[] = [], attempt = j.attempt, identity = ID) {
  const stage = pqbWorkerStage(j.stage), range = workRange(j.stage, attempt);
  const trials = stage === "pinning" ? 4096 : range.count * trialsPerNonce(stage);
  return { status: "completed", stage, manifestHash: j.manifestHash,
    attempt, candidates, kernelCommit: servedFixture.kernelCommit, checkpoint: "range-complete",
    searchVersion: "pqb-grinder-v1", verified: false, workRange: range,
    requestToken: identity.requestToken, inputSha256: identity.inputSha256, trials,
    gateHits: stage === "pinning" ? candidates.length : Math.max(candidates.length, Math.round(trials / 2 ** 24)),
    grinderSha256: "d".repeat(64) };
}
/** The provider reporting `finish(slot identity)` for the provider ID `target` and everything else as still running. */
const finishes = (target: string, finish: (identity: ProviderSubmissionIdentity) => unknown) =>
  mocks.status.mockImplementation(async (id: string, identity: ProviderSubmissionIdentity) =>
    id === target ? { id, status: "COMPLETED", output: finish(identity) } : { id, status: "IN_PROGRESS" });
/** Stubs the CPU's verdict on candidates; problems are still exported by the real reference. */
const verdict = (answer: unknown) =>
  mocks.cpu.mockImplementation(async (e: { action: string }) => {
    if (e.action === "export") return pqbReference(e);
    verified.push(structuredClone(e));
    return answer;
  });
const check = (raw: unknown, j: Job, attempt = 0, identity: ProviderSubmissionIdentity | undefined = ID) =>
  checkedOutput(raw, deployedSolver(), j, attempt, identity);

describe("release and request", () => {
  it("enrolls only a grinder release under the current contract, and searches PQB vaults of every construction with it", () => {
    expect(publicVaultSchema.parse(vault)).toEqual(vault);
    expect(deployedSolver().id).toBe(servedFixture.id);
    for (const change of [{ searchContract: retiredFixture.searchContract }, { generatorCommit: "f".repeat(40) },
      { searchVersion: "pqb-ranked-v2" }, { kernelCommit: "b".repeat(40) }, { image: retiredFixture.image },
      { grinderRepository: "https://github.com/starknet-innovation/qsb-solver" }])
      expect(() => solverRegistry([{ ...servedFixture, ...change }])).toThrow();
    // The synthetic reference vault is of the first construction; the release names the latest.
    expect(vault.configuration.generatorCommit).toBe(PQB_CONSTRUCTION_COMMITS.v0);
    expect(servedFixture.generatorCommit).toBe(PQB_CONSTRUCTION_COMMITS.v1);
    expect(() => assertSolverRuntime(pinSolver(vault, servedFixture.id).descriptor)).not.toThrow();
    // A registered release of another search contract can be pinned and read, never searched.
    expect(() => assertSolverRuntime(pinSolver(vault, retiredFixture.id).descriptor)).toThrow("SolverRuntimeMismatch");
  });

  it("sends exactly the grinder request, with the CPU-derived problem, a bound digest and a durable reservation", async () => {
    const seeded = await seed(); await tick();
    const j = await job(), request = mocks.prepare.mock.calls[0][0], { input } = request;
    // The request, and the provider confirmation this tick read.
    expect(mocks.prepare.mock.calls[0]).toHaveLength(2);
    expect(mocks.prepare.mock.calls[0][1]).toMatchObject({ parallelism: 1, usdPerHour: 1.34 });
    expect(Object.keys(request).sort()).toEqual(["input", "inputSha256"]);
    expect(Object.keys(input).sort()).toEqual(["protocol", "searchVersion", "kernelCommit", "manifestHash", "stage", "attempt",
      "workRange", "requestToken", "grindSeconds", "problemBase64", "problemSha256", "packetJson"].sort());
    const exported = pqbReference(reference(seeded, "export")) as { problemBase64: string; problemSha256: string; packetJson: string };
    expect(input).toEqual({ protocol: "pqb-v1", searchVersion: "pqb-grinder-v1", kernelCommit: servedFixture.kernelCommit,
      manifestHash: j.manifestHash, stage: "pinning", attempt: 0, workRange: { version: "pqb-grinder-v1", start: "0", count: 1 },
      requestToken: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      grindSeconds: contract.shapes.pinning.seconds, ...exported });
    expect(Buffer.from(input.problemBase64, "base64").toString()).toBe(fixture.stages[0].problem);
    expect(createHash("sha256").update(Buffer.from(input.problemBase64, "base64")).digest("hex")).toBe(input.problemSha256);
    expect(JSON.parse(input.packetJson)).toMatchObject({ pqb_packet: 3, kind: "pinning", stage: 0 });
    // The digest is the contract's, over the fields that identify the unit.
    expect(request.inputSha256).toBe(inputDigest(input));
    expect(request.inputSha256).toBe(createHash("sha256").update([input.requestToken, input.manifestHash, "pinning", 0,
      input.problemSha256, "0", 1, input.grindSeconds].join("\n")).digest("hex"));
    // Nothing secret enters the request: the vault's seed stays with its owner.
    expect(JSON.stringify(request)).not.toContain(fixture.seed);
    expect(j.parallelSlots).toEqual([{ stage: "pinning", attempt: 0, searchEpoch: 0, runpodId: "test-0",
      submissionStartedAt: expect.any(String),
      providerSubmission: { ...ID, requestToken: input.requestToken, inputSha256: request.inputSha256 } }]);
    expect(j.computeProvider).toBe("runpod-serverless");
    expect(j.gpuBudgetReservedSeconds).toBe(UNIT); expect(j.gpuSubmissions).toBe(1);
    expect(j.solver!.descriptor.id).toBe(servedFixture.id);
  });

  it("exports each stage's packet in the layout upstream's reader accepts, with its nonce space", async () => {
    const [locktime, sequence] = pinFields(BigInt(fixture.pinNonce));
    const solved = { sequence, locktime, round1: fixture.priorSelection, round2: [] };
    const base = await seed();
    const spaces = [PIN_NONCE_SPACE, comb(109, 8), comb(101, 9)];
    for (const [i, stage] of (["pinning", "round1", "round2"] as const).entries()) {
      const j = { ...base, stage, ...(i ? { solution: solved } : {}) } as Job;
      const exported = pqbReference(reference(j, "export")) as { problemBase64: string; packetJson: string };
      expect(Buffer.from(exported.problemBase64, "base64").toString()).toBe(fixture.stages[i].problem);
      const { pqb_packet, nonce_space, ...packet } = JSON.parse(exported.packetJson);
      // Upstream's reader refuses a packet without its layout number, and its problem check draws from the nonce space.
      expect(pqb_packet).toBe(PACKET_VERSION);
      expect(nonce_space).toBe(spaces[i].toString());
      expect(packet).toEqual(JSON.parse(JSON.stringify(pqbPacket(vault.publicStateJson, j.manifest, i, j.solution))));
      expect(packet).toMatchObject({ stage: i, kind: i ? "round" : "pinning" });
    }
  });

  it("matches the contract's digest cases and ranges", () => {
    for (const c of contract.inputDigestCases)
      expect(inputDigest({ requestToken: c.requestToken, manifestHash: c.manifestHash, stage: c.stage as "pinning", attempt: c.attempt,
        problemSha256: c.problemSha256, workRange: { version: "pqb-grinder-v1", start: c.workRangeStart, count: c.workRangeCount },
        grindSeconds: c.grindSeconds })).toBe(c.inputSha256);
    const stageOf = { pinning: "pinning", round0: "round1", round1: "round2" } as const;
    for (const c of contract.cases)
      expect(workRange(stageOf[c.stage as keyof typeof stageOf], c.attempt)).toEqual(c.range);
    expect(grindSeconds("pinning")).toBe(300); expect(grindSeconds("round0")).toBe(360); expect(grindSeconds("round1")).toBe(360);
  });

  it("the coordinator handler exports each problem from its own in-process PQB reference", async () => {
    const seeded = await seed({}, records as MemoryStore);
    expect(await handler(event)).toMatchObject({ done: false });
    const { input } = mocks.prepare.mock.calls[0][0];
    expect(input).toMatchObject(pqbReference(reference(seeded, "export")) as object);
    expect(Buffer.from(input.problemBase64, "base64").toString()).toBe(fixture.stages[0].problem);
    // Its verdicts are that reference's too: a line that doesn't reproduce on the CPU pauses the
    // withdrawal for operator review, keeping the chunk.
    finishes("test-0", identity => output(seeded, [PIN], 0, identity));
    expect(await handler(event)).toMatchObject({ done: true });
    expect((await (records as MemoryStore).get(pk, sk))!.job).toMatchObject({ status: "paused",
      error: "GPU candidates failed independent CPU verification.", stage: "pinning", attempt: 0,
      parallelSlots: [{ runpodId: "test-0" }] });
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("never resubmits a paid request whose outcome is unknown", async () => {
    await seed(); mocks.prepare.mockImplementationOnce(async request => Object.assign(async () => { throw Error("lost response"); },
      { identity: { ...ID, requestToken: request.input.requestToken, inputSha256: request.inputSha256 } }));
    await expect(tick()).rejects.toThrow("lost response");
    expect((await job()).pqbNextPinAttempt).toBe(1);
    await tick();
    expect((await job()).status).toBe("paused"); expect((await job()).error).toContain("Submission outcome unknown");
    expect((await job()).parallelSlots).toHaveLength(1);
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });
});

describe("stage flow", () => {
  it("advances all three worker stages on CPU verdicts and preserves the PQB hit records for local assembly", async () => {
    await seed(); await tick();
    const lines = [PIN, ROUND0, ROUND1];
    // CPU verdicts are stubbed; every problem sent is the real reference's export for the stage.
    for (const [s, line] of lines.entries()) {
      const j = await job(), currentId = j.parallelSlots![0].runpodId!;
      finishes(currentId, identity => output(j, [line], 0, identity));
      verdict({ valid: true, sequence: 0x80000000, locktime: 500000000, candidate: line,
        ...(s ? { indices: Array.from({ length: s === 1 ? 8 : 9 }, (_, i) => i + (s === 1 ? 0 : 8)) } : {}) });
      await tick();
      expect(verified.at(-1)).toEqual(reference(j, "verify", [line]));
    }
    const j = await job();
    expect(j.status).toBe("awaiting_authorization"); expect(j.stage).toBe("verification");
    expect(j.solution).toEqual({ sequence: 0x80000000, locktime: 500000000, round1: [0, 1, 2, 3, 4, 5, 6, 7],
      round2: [8, 9, 10, 11, 12, 13, 14, 15, 16], pqb: { pinning: lines[0], round0: lines[1], round1: lines[2] } });
    expect(coordinatorPublicSolvedResult(j).solution).toEqual(j.solution);
    expect(buildStoredSpendRecord(j).fee).toBe(fixture.manifest.fee);
    expect(solutionSchema.parse(j.solution)).toEqual(j.solution);
    const inputs = mocks.prepare.mock.calls.map(c => c[0].input);
    expect(inputs.map(i => [i.stage, i.attempt, i.grindSeconds])).toEqual([["pinning", 0, 300], ["round0", 0, 360], ["round1", 0, 360]]);
    expect(inputs.map(i => i.workRange)).toEqual([workRange("pinning", 0), workRange("round1", 0), workRange("round2", 0)]);
    expect(inputs.map(i => JSON.parse(i.packetJson).kind)).toEqual(["pinning", "round", "round"]);
    expect(new Set(inputs.map(i => i.problemSha256)).size).toBe(3);
    expect(new Set(inputs.map(i => i.requestToken)).size).toBe(3);
    expect(j.gpuBudgetReservedSeconds).toBe(3 * UNIT);
  });

  it("credits a unit the real CPU reference finds empty, and sends the next", async () => {
    await seed(); await tick();
    const j = await job();
    finishes("test-0", identity => output(j, [], 0, identity));
    await tick();
    expect(verified).toEqual([reference(j, "verify", [])]);
    expect(await job()).toMatchObject({ stage: "pinning", attempt: 1, parallelSlots: [{ attempt: 1, runpodId: "test-1" }] });
  });

  it("re-pins after a whole round is empty, preserving paid accounting", async () => {
    const solution = { sequence: 0x80000000, locktime: 500000000, round1: [], round2: [], pqb: { pinning: PIN } };
    await seed({ stage: "round1", attempt: 69, solution, pqbNextPinAttempt: 7 }); await tick();
    const j = await job();
    finishes("test-0", identity => output(j, [], 69, identity));
    await tick(); const next = await job();
    expect(next.stage).toBe("pinning"); expect(next.attempt).toBe(7); expect(next.searchEpoch).toBe(1);
    expect(next.solution).toBeUndefined(); expect(next.gpuBudgetReservedSeconds).toBe(UNIT);
    expect(next.completedAttempts).toEqual([]);
    await tick(); expect((await job()).gpuBudgetReservedSeconds).toBe(2 * UNIT);
    expect(mocks.prepare.mock.calls.at(-1)![0].input).toMatchObject({ stage: "pinning", attempt: 7,
      workRange: { version: "pqb-grinder-v1", start: "7", count: 1 } });
  });
});

describe("pinning units", () => {
  it("are counted, not ranged: the work range is the unit counter and never runs out", () => {
    for (const attempt of [0, 1, 123456, 2 ** 31, Number.MAX_SAFE_INTEGER])
      expect(workRange("pinning", attempt)).toEqual({ version: "pqb-grinder-v1", start: String(attempt), count: 1 });
    for (const attempt of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, "0" as unknown as number])
      expect(() => workRange("pinning", attempt)).toThrow("Invalid work unit");
    // Rounds, by contrast, are finite.
    expect(() => workRange("round1", 70)).toThrow("Search range exhausted");
    expect(() => workRange("round2", 174)).toThrow("Search range exhausted");
  });

  // A nonce nowhere near the unit counter: pinning hits are bound to no range.
  const [locktime, sequence] = pinFields(2_000_000_000_000_000_000n);
  const far = `${sequence} ${locktime} 5 1 2 1`;

  it("accept a hit of any nonce, and only on the CPU's verdict", async () => {
    mocks.parallelism = 3;
    await seed({ attempt: 40 }); await tick();
    const j = await job();
    expect(j.parallelSlots!.map(s => s.attempt)).toEqual([40, 41, 42]);
    expect(() => check(output(j, [far], 41), j, 41)).not.toThrow();
    finishes("test-1", identity => output(j, [far], 41, identity));
    verdict({ valid: true, candidate: far, sequence, locktime });
    await tick();
    expect(verified).toEqual([reference(j, "verify", [far])]);
    const next = await job();
    expect(next).toMatchObject({ stage: "round1", attempt: 0, completedAttempts: [],
      solution: { sequence, locktime, round1: [], round2: [], pqb: { pinning: far } } });
    expect(next.pqbNextPinAttempt).toBe(43);
  });

  it("pause for operator review when the CPU rejects a candidate, keeping the chunk and crediting nothing", async () => {
    await seed({ attempt: 40 }); await tick();
    const j = await job();
    finishes("test-0", identity => output(j, [far], 40, identity));
    verdict({ valid: false });
    expect(await tick()).toMatchObject({ done: true });
    const next = await job();
    expect(next).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification.",
      stage: "pinning", attempt: 40, parallelSlots: [{ attempt: 40, runpodId: "test-0" }] });
    expect(next.solution).toBeUndefined();
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("pause for operator review when the real CPU reference can't reproduce a candidate of a range-complete unit", async () => {
    await seed({ attempt: 40 }); await tick();
    const j = await job();
    // The worker classed it a full solution; on the CPU it fails the first gate.
    expect(() => checkPqbHit(pqbPacket(vault.publicStateJson, j.manifest, 0), far)).toThrow("PQB candidate failed CPU verification");
    finishes("test-0", identity => output(j, [far], 40, identity));
    expect(await tick()).toMatchObject({ done: true });
    expect(verified).toEqual([reference(j, "verify", [far])]);
    const next = await job();
    expect(next).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification.",
      stage: "pinning", attempt: 40, completedAttempts: [], parallelSlots: [{ attempt: 40, runpodId: "test-0" }] });
    expect(next.solution).toBeUndefined();
    await tick();
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("refuse a CPU verdict whose fields aren't a usable pin", async () => {
    await seed(); await tick();
    const j = await job();
    finishes("test-0", identity => output(j, [PIN], 0, identity));
    verdict({ valid: true, candidate: PIN, sequence: 1, locktime: 500000000 });
    await expect(tick()).rejects.toThrow("InvalidReferenceResult");
    expect(await job()).toMatchObject({ stage: "pinning", attempt: 0 });
  });

  it("account for a completed unit by trials and gate hits, without a nonce range", async () => {
    const j = await seed(), o = output(j, [PIN, far]);
    expect(() => check(o, j)).not.toThrow();
    // No statistical gate-count check: a pinning unit runs for a fixed time, not over a range.
    for (const [trials, gateHits] of [[1, 0], [2 ** 40, 0], [2 ** 40, 2 ** 20], [5, 5]])
      expect(() => check({ ...o, candidates: [], trials, gateHits }, j)).not.toThrow();
    for (const altered of [{ trials: 0, gateHits: 0, candidates: [] }, { trials: 5, gateHits: 6 }, { gateHits: 1 }])
      expect(() => check({ ...o, ...altered }, j)).toThrow("CandidateAccountingMismatch");
    // An interrupted unit reports what it has; nothing is credited for it.
    expect(() => check({ ...o, status: "interrupted", checkpoint: "requires-verification-or-resume", trials: 0, gateHits: 0 }, j)).not.toThrow();
    // The echoed range is the unit counter of this very unit.
    expect(() => check({ ...o, workRange: { ...o.workRange, start: "1" } }, j)).toThrow("CandidateRangeMismatch");
    expect(() => check({ ...o, workRange: { ...o.workRange, count: 2 } }, j)).toThrow("CandidateRangeMismatch");
    expect(() => check({ ...o, workRange: workRange("round1", 0) }, j)).toThrow("CandidateRangeMismatch");
    expect(() => check(output(j, [], 1), j, 0)).toThrow("CandidateContextMismatch");
    // Lines that aren't pinning hits, or name fields outside the usable pin ranges, are refused.
    for (const line of [ROUND0, "2147483648 500000000 0 0 0", "2147483648 500000000 0 0 0 1 ", "x", "0 0 0 0 0 1", "2147483648 499999999 0 0 0 1"])
      expect(() => check({ ...o, candidates: [line], gateHits: 1 }, j)).toThrow();
  });

  it("re-pin beyond every submitted parallel pinning unit, including earlier completed ones", async () => {
    mocks.parallelism = 3;
    await seed(); await tick();
    expect((await job()).pqbNextPinAttempt).toBe(3);
    let j = await job();
    finishes("test-1", identity => output(j, [], 1, identity));
    await tick();
    j = await job();
    expect(j.completedAttempts).toEqual([1]);
    expect(j.pqbNextPinAttempt).toBe(4);
    mocks.status.mockImplementation(async (id: string, identity: ProviderSubmissionIdentity) => id === "test-0"
      ? { id, status: "COMPLETED", output: output(j, [PIN], 0, identity) } : { id, status: "CANCELLED" });
    verdict({ valid: true, candidate: PIN, sequence: 2147483648, locktime: 500000000 });
    await tick();
    j = await job();
    expect(j.stage).toBe("round1"); expect(j.pqbNextPinAttempt).toBe(4);
    // Simulate the complete round space already exhausted; no real provider is called.
    const row = (await store.get(pk, sk))!;
    await store.put({ ...row, version: row.version + 1, job: { ...j, attempt: 70,
      parallelSlots: j.parallelSlots?.map((slot) => ({ ...slot, retryOnStop: true })), completedAttempts: [] } }, row.version);
    mocks.status.mockImplementation(async (id: string) => ({ id, status: "CANCELLED" }));
    await tick();
    expect((await job()).attempt).toBe(4);
    mocks.status.mockImplementation(async (id: string) => ({ id, status: "IN_PROGRESS" }));
    await tick();
    const pinAttempts = mocks.prepare.mock.calls.map(call => call[0].input)
      .filter(input => input.stage === "pinning").map(input => input.attempt);
    expect(pinAttempts).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("recover the high-water mark from retained slots and completed attempts", async () => {
    const identity = (n: number) => ({ ...ID, requestToken: `token-${n}` });
    const j = await seed({ parallelSlots: [
      { stage: "pinning", attempt: 0, runpodId: "retained-0", providerSubmission: identity(0), submissionStartedAt: vault.createdAt },
      { stage: "pinning", attempt: 9, runpodId: "retained-9", providerSubmission: identity(9), submissionStartedAt: vault.createdAt },
    ], completedAttempts: [7], gpuBudgetReservedSeconds: 2 * UNIT });
    mocks.status.mockImplementation(async (id: string, slot: ProviderSubmissionIdentity) => id === "retained-0"
      ? { id, status: "COMPLETED", output: output(j, [PIN], 0, slot) } : { id, status: "CANCELLED" });
    verdict({ valid: true, candidate: PIN, sequence: 2147483648, locktime: 500000000 });
    await tick();
    expect((await job()).pqbNextPinAttempt).toBe(10);
    expect((await job()).stage).toBe("round1");
  });

  it("keep the high-water mark above the unit of a hit, however the job recorded it before", async () => {
    const j = await seed({ attempt: 12, parallelSlots: [
      { stage: "pinning", attempt: 12, runpodId: "retained-12", providerSubmission: ID, submissionStartedAt: vault.createdAt }],
      gpuBudgetReservedSeconds: UNIT });
    finishes("retained-12", identity => output(j, [PIN], 12, identity));
    verdict({ valid: true, candidate: PIN, sequence: 2147483648, locktime: 500000000 });
    await tick();
    expect(await job()).toMatchObject({ stage: "round1", pqbNextPinAttempt: 13 });
  });
});

describe("round outputs", () => {
  const solution = { sequence: 0x80000000, locktime: 500000000, round1: [], round2: [], pqb: { pinning: PIN } };
  const rounds = async (base?: Job) => {
    base ??= await seed();
    return (["round1", "round2"] as const).map(stage => ({ ...base, stage, solution }) as Job);
  };
  /** The highest-ranked subset of a stage: in its last unit only. */
  const last = (j: Job) => {
    const { slots, picks } = contract.shapes[pqbWorkerStage(j.stage) as "round0" | "round1"];
    return `${Array.from({ length: picks }, (_, i) => slots - picks + i).join(",")} 0 0 0 1`;
  };
  const first = (j: Job) => j.stage === "round1" ? ROUND0 : ROUND1;

  it("must echo the unit's exact range", async () => {
    for (const j of await rounds()) {
      const o = output(j);
      expect(() => check(o, j)).not.toThrow();
      for (const workRange of [{ ...o.workRange, start: "1" }, { ...o.workRange, count: o.workRange.count - 1 },
        { ...o.workRange, prefixStart: "1" }, { ...o.workRange, prefixCount: o.workRange.prefixCount! - 1 },
        { version: o.workRange.version, start: o.workRange.start, count: o.workRange.count }])
        expect(() => check({ ...o, workRange }, j)).toThrow("CandidateRangeMismatch");
      // Another unit's range, and a range of another contract version.
      expect(() => check({ ...o, workRange: output(j, [], 1).workRange }, j)).toThrow("CandidateRangeMismatch");
      expect(() => check({ ...o, workRange: { ...o.workRange, version: "pqb-ranked-v2" } }, j)).toThrow();
    }
  });

  it("may carry only candidates that rank inside the unit's range", async () => {
    for (const j of await rounds()) {
      const final = pqbWorkerStage(j.stage) === "round0" ? 69 : 173;
      expect(() => check(output(j, [first(j)]), j)).not.toThrow();
      expect(() => check(output(j, [last(j)], final), j, final)).not.toThrow();
      // Above the range, below it, and one valid line beside an outside one.
      expect(() => check(output(j, [last(j)]), j)).toThrow("CandidateOutsideAssignedRange");
      expect(() => check(output(j, [first(j)], 1), j, 1)).toThrow("CandidateOutsideAssignedRange");
      expect(() => check(output(j, [first(j), last(j)]), j)).toThrow("CandidateOutsideAssignedRange");
      // An interrupted unit's candidates are bound to the range too.
      expect(() => check({ ...output(j, [last(j)]), status: "interrupted", checkpoint: "requires-verification-or-resume" }, j))
        .toThrow("CandidateOutsideAssignedRange");
      // A line of the other stage's shape, or a pinning line, isn't a candidate of this stage.
      for (const line of [j.stage === "round1" ? ROUND1 : ROUND0, PIN, "0,1,2 0 0 0 1"])
        expect(() => check(output(j, [line]), j)).toThrow("Invalid PQB candidate");
    }
  });

  it("must account for every trial of a completed range", async () => {
    for (const j of await rounds()) {
      const o = output(j);
      expect(o.trials).toBe(o.workRange.count * contract.shapes[pqbWorkerStage(j.stage)].trialsPerNonce);
      for (const trials of [o.trials - 1, o.trials + 1, 0])
        expect(() => check({ ...o, trials }, j)).toThrow("CandidateAccountingMismatch");
      expect(() => check({ ...o, gateHits: o.trials + 1 }, j)).toThrow("CandidateAccountingMismatch");
      // Fewer gate hits than candidates can't be.
      expect(() => check({ ...o, candidates: [first(j)], gateHits: 0 }, j)).toThrow("CandidateAccountingMismatch");
      // An interrupted unit isn't held to the range's trial count: it's never credited as done.
      expect(() => check({ ...o, status: "interrupted", checkpoint: "requires-verification-or-resume", trials: 7, gateHits: 0 }, j)).not.toThrow();
    }
  });

  it("must report a plausible number of gate hits for a completed range, on both sides", async () => {
    for (const j of await rounds()) {
      const o = output(j);
      const mean = o.trials / 2 ** 24, tolerance = 6 * Math.sqrt(mean) + 6;
      for (const gateHits of [Math.ceil(mean - tolerance), Math.floor(mean + tolerance)])
        expect(() => check({ ...o, gateHits }, j)).not.toThrow();
      for (const gateHits of [0, Math.ceil(mean - tolerance) - 1, Math.floor(mean + tolerance) + 1])
        expect(() => check({ ...o, gateHits }, j)).toThrow("CandidateGateCountMismatch");
    }
  });

  it("are accepted only with the request token and input digest saved for the slot", async () => {
    const base = await seed();
    for (const j of [base, ...(await rounds(base))]) {
      const o = output(j);
      expect(() => check(o, j)).not.toThrow();
      for (const altered of [{ requestToken: "11111111-1111-4111-8111-111111111111" }, { requestToken: "" },
        { requestToken: ID.requestToken.toUpperCase() + " " }, { inputSha256: "d".repeat(64) }])
        expect(() => check({ ...o, ...altered }, j)).toThrow("CandidateRequestMismatch");
      // A slot without a saved identity accepts nothing.
      expect(() => checkedOutput(o, deployedSolver(), j, 0, undefined)).toThrow("CandidateRequestMismatch");
      for (const identity of [{ ...ID, requestToken: "other" }, { ...ID, inputSha256: "e".repeat(64) }])
        expect(() => check(o, j, 0, identity)).toThrow("CandidateRequestMismatch");
      // An output that echoes neither is no result of this contract.
      for (const field of ["requestToken", "inputSha256"]) {
        expect(() => check({ ...o, [field]: null }, j)).toThrow();
        const { [field as "requestToken"]: _, ...without } = o;
        expect(() => check(without, j)).toThrow();
      }
    }
  });

  it("are refused for another unit, stage, release, withdrawal or contract, and when they claim verification", async () => {
    for (const j of await rounds()) {
      const o = output(j);
      for (const altered of [{ stage: "pinning" }, { stage: j.stage === "round1" ? "round1" : "round0" }, { attempt: 1 },
        { kernelCommit: "b".repeat(40) }, { manifestHash: "f".repeat(64) }])
        expect(() => check({ ...o, ...altered }, j)).toThrow("CandidateContextMismatch");
      for (const altered of [{ searchVersion: "pqb-ranked-v2" }, { verified: true }, { stage: "round2" }, { status: "done" },
        { trials: -1 }, { gateHits: 1.5 }, { candidates: Array.from({ length: 33 }, () => first(j)) }, { candidates: ["x".repeat(201)] }])
        expect(() => check({ ...o, ...altered }, j)).toThrow();
      // Fields outside the contract are dropped, never read.
      expect(check({ ...o, failure: "x", device: "gpu" }, j).output).toEqual(o);
      // The grinder binary's digest is required: the coordinator pins a withdrawal to it.
      const { grinderSha256: _, ...unhashed } = o;
      for (const altered of [unhashed, { ...o, grinderSha256: "A".repeat(64) }, { ...o, grinderSha256: "a".repeat(63) }])
        expect(() => check(altered, j)).toThrow();
    }
  });

  it("stop the tick before any CPU credit when the result belongs to another request", async () => {
    await seed({ stage: "round1", solution }); await tick();
    const j = await job();
    finishes("test-0", identity => output(j, [ROUND0], 0, { ...identity, requestToken: "11111111-1111-4111-8111-111111111111" }));
    verdict({ valid: true, candidate: ROUND0, indices: [0, 1, 2, 3, 4, 5, 6, 7] });
    await expect(tick()).rejects.toThrow("CandidateRequestMismatch");
    finishes("test-0", identity => output(j, [ROUND0], 0, { ...identity, inputSha256: "d".repeat(64) }));
    await expect(tick()).rejects.toThrow("CandidateRequestMismatch");
    expect(verified).toEqual([]);
    expect(await job()).toMatchObject({ stage: "round1", attempt: 0, computeSeconds: 0, parallelSlots: [{ runpodId: "test-0" }] });
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("credit a range-complete unit the real CPU reference finds empty", async () => {
    for (const stage of ["round1", "round2"] as const) {
      store = new MemoryStore(); serial = 0; verified = [];
      const s = stage === "round2" ? { ...solution, round1: [100, 101, 102, 103, 104, 105, 106, 107] } : solution;
      await seed({ stage, solution: s }); await tick();
      const j = await job();
      finishes(j.parallelSlots![0].runpodId!, identity => output(j, [], 0, identity));
      await tick();
      expect(verified).toEqual([reference(j, "verify", [])]);
      expect(await job()).toMatchObject({ stage, attempt: 1, status: "searching" });
    }
  });

  it("pause for operator review, crediting nothing, when the real CPU reference refuses a candidate", async () => {
    for (const stage of ["round1", "round2"] as const) {
      store = new MemoryStore(); serial = 0; verified = []; mocks.prepare.mockClear();
      const s = stage === "round2" ? { ...solution, round1: [100, 101, 102, 103, 104, 105, 106, 107] } : solution;
      await seed({ stage, solution: s }); await tick();
      const j = await job(), line = first(j);
      finishes("test-0", identity => output(j, [line], 0, identity));
      expect(await tick()).toMatchObject({ done: true });
      expect(verified).toEqual([reference(j, "verify", [line])]);
      expect(await job()).toMatchObject({ status: "paused", error: "GPU candidates failed independent CPU verification.",
        stage, attempt: 0, completedAttempts: [], solution: s, parallelSlots: [{ attempt: 0, runpodId: "test-0" }] });
      await tick();
      expect(mocks.prepare).toHaveBeenCalledOnce();
    }
  });

  it("credit a round hit only when the CPU's selection ranks inside the unit that reported it", async () => {
    await seed({ stage: "round1", solution }); await tick();
    const j = await job();
    finishes("test-0", identity => output(j, [ROUND0], 0, identity));
    // A verdict naming a subset of the stage's last unit, for a hit reported by unit 0.
    verdict({ valid: true, candidate: ROUND0, indices: [101, 102, 103, 104, 105, 106, 107, 108] });
    await expect(tick()).rejects.toThrow("CandidateOutsideAssignedRange");
    expect(await job()).toMatchObject({ stage: "round1", attempt: 0, solution });
  });
});
