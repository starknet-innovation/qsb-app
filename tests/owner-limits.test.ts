import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { ExecutionsClient } from "@google-cloud/workflows";
// Hermetic: synthetic keys and outpoints, an injected chain and miner, no network.
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture] };
});
import { createApp } from "../server/app";
import { Conflict, MemoryStore, type AtomicWrite } from "../server/store";
import {
  ACTIVE_JOBS_SK,
  ownerGpuDaySk,
  MIN_OWNER_GPU_SECONDS,
  OwnerLimitsInvalid,
  claimWithdrawalSlot,
  ownerLimits,
  type OwnerLimits,
} from "../server/owner-limits";
import { gpuSpendLimits } from "../server/gpu-spend";
import { fixtureVault, servedFixture } from "./solver-fixture";
import type { Job } from "../src/lib/model";

const payment = btc.p2wpkh(
  hex.decode("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"),
);
const owner = payment.address!;
const outsider = btc.p2wpkh(
  hex.decode("02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"),
).address!;
const pk = `OWNER#${owner}`;
const token = "a".repeat(43);
const off = (): OwnerLimits => ({ allowlist: null, maxActiveJobs: null, maxGpuSeconds: null });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function fixture(limits?: OwnerLimits, store = new MemoryStore()) {
  vi.stubEnv("SOLVER_RELEASE_ID", servedFixture.id);
  vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
  await store.put({
    pk: `SESSION#${createHash("sha256").update(token).digest("hex")}`,
    sk: "AUTH",
    version: 0,
    owner,
    network: "mainnet",
  });
  const chain = { unspent: vi.fn().mockResolvedValue({}), raw: vi.fn(), status: vi.fn() };
  const miner = { submit: vi.fn(), test: vi.fn(), credential: vi.fn(), rates: vi.fn() };
  const app = createApp(store, {
    enabled: true,
    exactSubmit: true,
    chain: chain as any,
    miner: miner as any,
    ...(limits ? { ownerLimits: limits } : {}),
  });
  const workflow = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
  let vaults = 0;
  // A confirmed vault with its own outpoints, and a withdrawal manifest for it.
  async function withdrawal() {
    vaults++;
    const funding = { txid: (0x10 + vaults).toString(16).repeat(32), vout: 0, value: "1000" };
    const vault = { ...fixtureVault, id: crypto.randomUUID(), status: "confirmed", funding };
    await store.put({ pk, sk: `VAULT#${vault.id}`, version: 0, vault });
    return {
      vaultId: vault.id,
      funding,
      helper: { txid: (0x80 + vaults).toString(16).repeat(32), vout: 0, value: "500" },
      destination: owner,
      outputScript: hex.encode(payment.script),
      outputValue: "1200",
      fee: "300",
      idempotencyKey: crypto.randomUUID(),
      costAccepted: true,
    };
  }
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const post = (path: string, body: unknown = {}) =>
    app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const get = (path: string, auth = true) => app.request(path, auth ? { headers } : {});
  const snapshot = () => structuredClone([...store.rows]);
  // Every row but vaults, which the fixture adds for each new manifest.
  const written = () => snapshot().filter(([key]) => !key.includes("|VAULT#"));
  const jobs = () => [...store.rows.values()].filter((r) => r.sk.startsWith("JOB#"));
  const setStatus = async (id: string, status: Job["status"]) => {
    const row = (await store.get(pk, `JOB#${id}`))!;
    await store.put({ ...row, version: row.version + 1, job: { ...(row.job as Job), status } }, row.version);
  };
  return { store, app, chain, miner, workflow, withdrawal, post, get, snapshot, written, jobs, setStatus };
}

describe("configuration", () => {
  it("is off when unset or empty", () => {
    expect(ownerLimits({})).toEqual(off());
    expect(
      ownerLimits({ QSB_OWNER_ALLOWLIST: " , ", QSB_OWNER_MAX_ACTIVE_JOBS: "", QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: " " }),
    ).toEqual(off());
  });
  it("reads the allowlist and positive integer limits", () => {
    expect(
      ownerLimits({
        QSB_OWNER_ALLOWLIST: ` ${owner} ,${outsider}`,
        QSB_OWNER_MAX_ACTIVE_JOBS: "2",
        QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: " 36000 ",
      }),
    ).toEqual({ allowlist: new Set([owner, outsider]), maxActiveJobs: 2, maxGpuSeconds: 36000 });
  });
  it("refuses an owner GPU budget smaller than one submission's reservation", () => {
    // One submission reserves a worker start-up, its execution timeout and the idle wait after it.
    expect(MIN_OWNER_GPU_SECONDS).toBe(545);
    expect(MIN_OWNER_GPU_SECONDS).toBe(
      gpuSpendLimits.maxInitSeconds + Math.ceil(gpuSpendLimits.executionTimeoutMs / 1000) + gpuSpendLimits.maxIdleSeconds,
    );
    expect(() => ownerLimits({ QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: "544" })).toThrow(OwnerLimitsInvalid);
    expect(() => ownerLimits({ QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: "544" })).toThrow(/at least 545/);
    expect(ownerLimits({ QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: "545" }).maxGpuSeconds).toBe(545);
    expect(ownerLimits({ QSB_OWNER_MAX_ACTIVE_JOBS: "1" }).maxActiveJobs).toBe(1);
  });
  it.each(["0", "-1", "1.5", "1e3", "abc", "9007199254740993"])("refuses a malformed limit %s", (value) => {
    expect(() => ownerLimits({ QSB_OWNER_MAX_ACTIVE_JOBS: value })).toThrow(OwnerLimitsInvalid);
    expect(() => ownerLimits({ QSB_OWNER_MAX_GPU_SECONDS_PER_DAY: value })).toThrow(OwnerLimitsInvalid);
  });
});

describe("defaults", () => {
  it("create withdrawals as before and report the limits as off", async () => {
    const f = await fixture();
    for (let i = 0; i < 3; i++) expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    expect([...f.store.rows.keys()].filter((k) => k.includes("LIMIT#"))).toEqual([]);
    expect((await (await f.get("/api/config")).json()).ownerLimits).toEqual({
      allowlist: false,
      allowlisted: null,
      maxActiveJobs: null,
      maxGpuSeconds: null,
    });
  });
});

describe("owner allowlist", () => {
  it("refuses every cost- or funds-moving route for an unlisted owner, writing and starting nothing", async () => {
    const limits = off();
    const f = await fixture(limits);
    const manifest = await f.withdrawal();
    expect((await f.post("/api/jobs", manifest)).status).toBe(201);
    const paused = await f.withdrawal();
    const created = await (await f.post("/api/jobs", paused)).json();
    await f.setStatus(created.job.id, "paused");
    f.workflow.mockClear();
    f.chain.unspent.mockClear();
    limits.allowlist = new Set([outsider]);
    const before = f.written();
    const vaultId = manifest.vaultId;
    for (const [method, path, body] of [
      ["POST", "/api/vaults", { ...fixtureVault, id: crypto.randomUUID(), status: "unfunded", paymentAddress: owner }],
      ["POST", `/api/vaults/${vaultId}/fund`, { txid: "11".repeat(32), amount: "1000", costAccepted: true }],
      ["POST", `/api/vaults/${vaultId}/fund/submit`, { rawTxHex: "00", amount: "1000", costAccepted: true }],
      ["GET", `/api/vaults/${vaultId}/fund/signed`],
      ["POST", `/api/vaults/${vaultId}/fund/resubmit`, {}],
      ["POST", "/api/jobs", await f.withdrawal()],
      ["POST", "/api/jobs", manifest],
      ["POST", `/api/jobs/${created.job.id}/resume`, {}],
    ] as const) {
      const response = method === "GET" ? await f.get(path) : await f.post(path, body);
      expect([path, response.status]).toEqual([path, 403]);
      expect(await response.json()).toEqual({
        error: "This wallet is not on this deployment's allowlist.",
        code: "owner_not_allowlisted",
      });
    }
    expect(f.written()).toEqual(before);
    expect(f.workflow).not.toHaveBeenCalled();
    expect(f.chain.unspent).not.toHaveBeenCalled();
    expect(f.chain.raw).not.toHaveBeenCalled();
    expect(f.miner.submit).not.toHaveBeenCalled();
    expect(f.miner.test).not.toHaveBeenCalled();
  });

  it("keeps sign-in, reads, pause and the withdrawal submit open for an unlisted owner", async () => {
    const limits = off();
    const f = await fixture(limits);
    const created = await (await f.post("/api/jobs", await f.withdrawal())).json();
    limits.allowlist = new Set([outsider]);
    expect((await f.post("/api/auth/challenge", { address: owner })).status).toBe(200);
    expect((await f.get("/api/vaults")).status).toBe(200);
    expect((await f.get("/api/jobs")).status).toBe(200);
    expect((await f.get(`/api/jobs/${created.job.id}/status`)).status).toBe(200);
    expect((await f.post(`/api/jobs/${created.job.id}/pause`)).status).toBe(200);
    // Submitting a solved withdrawal returns the owner's own funds; it is never gated here.
    expect((await f.post(`/api/jobs/${created.job.id}/submit`, { rawTxHex: "00" })).status).not.toBe(403);
  });

  it("lets a listed owner through and reports only the caller's own standing", async () => {
    const limits = { ...off(), allowlist: new Set([owner, "bc1qlisted"]) };
    const f = await fixture(limits);
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    const listed = await (await f.get("/api/config")).text();
    expect(JSON.parse(listed).ownerLimits).toMatchObject({ allowlist: true, allowlisted: true });
    expect((await (await f.get("/api/config", false)).json()).ownerLimits).toMatchObject({ allowlisted: null });
    limits.allowlist = new Set([outsider]);
    const unlisted = await (await f.get("/api/config")).text();
    expect(JSON.parse(unlisted).ownerLimits).toMatchObject({ allowlist: true, allowlisted: false });
    for (const text of [listed, unlisted]) {
      expect(text).not.toContain(outsider);
      expect(text).not.toContain("bc1qlisted");
    }
  });

  it("is read from QSB_OWNER_ALLOWLIST", async () => {
    const f = await fixture();
    vi.stubEnv("QSB_OWNER_ALLOWLIST", outsider);
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(403);
    vi.stubEnv("QSB_OWNER_ALLOWLIST", `${outsider},${owner}`);
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
  });

  it("refuses, writing nothing, when a limit is malformed", async () => {
    const f = await fixture();
    vi.stubEnv("QSB_OWNER_MAX_ACTIVE_JOBS", "two");
    const before = f.written();
    const response = await f.post("/api/jobs", await f.withdrawal());
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("owner_limits_invalid");
    expect(f.jobs()).toHaveLength(0);
    expect(f.written()).toEqual(before);
    expect(f.workflow).not.toHaveBeenCalled();
    // Reads stay open: the config reports no limits rather than failing.
    const config = await f.get("/api/config");
    expect(config.status).toBe(200);
    expect((await config.json()).ownerLimits).toBeNull();
    expect((await f.get("/api/jobs")).status).toBe(200);
  });
});

describe("active withdrawals per owner", () => {
  const limited = (maxActiveJobs: number): OwnerLimits => ({ ...off(), maxActiveJobs });

  it("refuses a withdrawal over the limit without writing a job or reservation", async () => {
    const f = await fixture(limited(1));
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    expect(await f.store.get(pk, ACTIVE_JOBS_SK)).toMatchObject({ version: 0 });
    f.workflow.mockClear();
    const before = f.written();
    const response = await f.post("/api/jobs", await f.withdrawal());
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: "owner_active_withdrawal_limit" });
    expect(f.written()).toEqual(before);
    expect(f.jobs()).toHaveLength(1);
    expect([...f.store.rows.keys()].filter((k) => k.startsWith("OUTPOINT#"))).toHaveLength(2);
    expect(f.workflow).not.toHaveBeenCalled();
  });

  it("replays the same idempotency key without taking a slot", async () => {
    const f = await fixture(limited(1));
    const manifest = await f.withdrawal();
    const created = await (await f.post("/api/jobs", manifest)).json();
    const before = f.snapshot();
    const replay = await f.post("/api/jobs", manifest);
    expect(replay.status).toBe(200);
    expect((await replay.json()).job).toEqual(created.job);
    expect(f.snapshot()).toEqual(before);
  });

  it.each(["paused", "failed", "awaiting_authorization", "submitted", "confirmed"] as const)(
    "releases the slot when a withdrawal is %s",
    async (status) => {
      const f = await fixture(limited(1));
      const created = await (await f.post("/api/jobs", await f.withdrawal())).json();
      await f.setStatus(created.job.id, status);
      expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
      expect(await f.store.get(pk, ACTIVE_JOBS_SK)).toMatchObject({ version: 1 });
    },
  );

  it.each(["queued", "searching"] as const)("keeps the slot while a withdrawal is %s", async (status) => {
    const f = await fixture(limited(1));
    const created = await (await f.post("/api/jobs", await f.withdrawal())).json();
    await f.setStatus(created.job.id, status);
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(429);
  });

  it("frees the slot when the owner pauses, so a paused withdrawal doesn't block a new one", async () => {
    const f = await fixture(limited(1));
    const first = await (await f.post("/api/jobs", await f.withdrawal())).json();
    expect((await f.post(`/api/jobs/${first.job.id}/pause`)).status).toBe(200);
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
  });

  it("refuses to resume into a full owner, writing and starting nothing", async () => {
    const f = await fixture(limited(1));
    const first = await (await f.post("/api/jobs", await f.withdrawal())).json();
    expect((await f.post(`/api/jobs/${first.job.id}/pause`)).status).toBe(200);
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    f.workflow.mockClear();
    const before = f.written();
    const response = await f.post(`/api/jobs/${first.job.id}/resume`);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: "owner_active_withdrawal_limit" });
    expect(f.written()).toEqual(before);
    expect(f.workflow).not.toHaveBeenCalled();
  });

  it("re-claims the slot in the same write as the resume", async () => {
    const f = await fixture(limited(1));
    const first = await (await f.post("/api/jobs", await f.withdrawal())).json();
    expect((await f.post(`/api/jobs/${first.job.id}/pause`)).status).toBe(200);
    const atomicPut = vi.spyOn(f.store, "atomicPut");
    expect((await f.post(`/api/jobs/${first.job.id}/resume`)).status).toBe(202);
    expect(atomicPut).toHaveBeenCalledOnce();
    const [writes] = atomicPut.mock.calls[0];
    expect(writes.filter((w) => !w.row.sk.startsWith("EVENT#")).map((w) => [w.row.sk, w.expected])).toEqual([
      [`JOB#${first.job.id}`, 1],
      [ACTIVE_JOBS_SK, 0],
    ]);
    // The resume's owner event rides in the same transaction.
    expect(writes.filter((w) => w.row.sk.startsWith("EVENT#")).map((w) => (w.row.event as { type: string }).type)).toEqual(["withdrawal.queued"]);
    expect(await f.store.get(pk, ACTIVE_JOBS_SK)).toMatchObject({ version: 1, jobId: first.job.id });
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(429);
  });

  it("counts a resumed job whose claim the query sees only half", async () => {
    const store = new MemoryStore();
    const f = await fixture(limited(1), store);
    const first = await (await f.post("/api/jobs", await f.withdrawal())).json();
    expect((await f.post(`/api/jobs/${first.job.id}/pause`)).status).toBe(200);
    const paused = (await store.get(pk, `JOB#${first.job.id}`))!;
    expect((await f.post(`/api/jobs/${first.job.id}/resume`)).status).toBe(202);
    expect(await store.get(pk, ACTIVE_JOBS_SK)).toMatchObject({ jobId: first.job.id, jobVersion: paused.version + 1 });
    // Separate reads see different moments: the resume's fence write is visible, its job write not yet.
    const list = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (rowPk, prefix) =>
      (await list(rowPk, prefix)).map((row) => (row.sk === paused.sk ? paused : row)),
    );
    const before = f.written();
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(429);
    expect(f.written()).toEqual(before);
    // Once the query shows the claimed version, its real status counts: a later pause frees it.
    const unit = new MemoryStore();
    await unit.put({ pk, sk: ACTIVE_JOBS_SK, version: 5, jobId: "x", jobVersion: 4 });
    await unit.put({ pk, sk: "JOB#x", version: 3, job: { status: "paused" } });
    expect(await claimWithdrawalSlot(unit, owner, "y", 1, 0)).toBeUndefined();
    await unit.put({ pk, sk: "JOB#x", version: 4, job: { status: "queued" } }, 3);
    expect(await claimWithdrawalSlot(unit, owner, "y", 1, 0)).toBeUndefined();
    expect(await claimWithdrawalSlot(unit, owner, "y", 2, 0)).toMatchObject({ expected: 5 });
    await unit.put({ pk, sk: "JOB#x", version: 5, job: { status: "paused" } }, 4);
    expect(await claimWithdrawalSlot(unit, owner, "y", 1, 0)).toMatchObject({ expected: 5, row: { jobId: "y", jobVersion: 0 } });
  });

  it("resumes with a plain write when the limit is off", async () => {
    const f = await fixture(off());
    const first = await (await f.post("/api/jobs", await f.withdrawal())).json();
    expect((await f.post(`/api/jobs/${first.job.id}/pause`)).status).toBe(200);
    const atomicPut = vi.spyOn(f.store, "atomicPut");
    expect((await f.post(`/api/jobs/${first.job.id}/resume`)).status).toBe(202);
    expect(atomicPut).not.toHaveBeenCalled();
    expect(await f.store.get(pk, ACTIVE_JOBS_SK)).toBeUndefined();
  });

  it("gives exactly one of a concurrent resume and creation the last slot", async () => {
    const store = new MemoryStore();
    const f = await fixture(limited(1), store);
    const first = await (await f.post("/api/jobs", await f.withdrawal())).json();
    expect((await f.post(`/api/jobs/${first.job.id}/pause`)).status).toBe(200);
    const next = await f.withdrawal();
    // Both requests read the fence and count before either commits. Without a claim on
    // resume only one reaches the transaction, so a timer lets it go on alone.
    const commit = store.atomicPut.bind(store);
    let arrived = 0;
    let both!: () => void;
    const ready = new Promise<void>((resolve) => {
      both = resolve;
      setTimeout(resolve, 200);
    });
    vi.spyOn(store, "atomicPut").mockImplementation(async (writes: AtomicWrite[]) => {
      if (++arrived === 2) both();
      await ready;
      return commit(writes);
    });
    const [resumed, created] = await Promise.all([
      f.post(`/api/jobs/${first.job.id}/resume`),
      f.post("/api/jobs", next),
    ]);
    expect([resumed.status, created.status].filter((status) => status < 300)).toHaveLength(1);
    expect([resumed.status, created.status].filter((status) => status === 409)).toHaveLength(1);
    const active = f
      .jobs()
      .filter((row) => ["queued", "searching"].includes((row.job as Job).status));
    expect(active).toHaveLength(1);
    if (created.status === 409) {
      expect(await store.get(pk, `JOB#${next.idempotencyKey}`)).toBeUndefined();
      expect(await store.get(`OUTPOINT#${next.funding.txid}:0`, "RESERVATION")).toBeUndefined();
    } else expect((await store.get(pk, `JOB#${first.job.id}`))!.job).toMatchObject({ status: "paused" });
  });

  it("counts withdrawals created before the limit was set", async () => {
    const limits = off();
    const f = await fixture(limits);
    for (let i = 0; i < 2; i++) expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    limits.maxActiveJobs = 2;
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(429);
  });

  it("fails a claim whose count went stale before its write", async () => {
    const store = new MemoryStore();
    const list = store.list.bind(store);
    const queued = (id: string) => ({ row: { pk, sk: `JOB#${id}`, version: 0, job: { status: "queued" } } });
    vi.spyOn(store, "list").mockImplementationOnce(async (rowPk, prefix) => {
      const stale = await list(rowPk, prefix);
      // Another creation takes the last slot between this count and the claim's write.
      await store.atomicPut([queued("other"), (await claimWithdrawalSlot(store, owner, "other", 1, 0))!]);
      return stale;
    });
    const claim = await claimWithdrawalSlot(store, owner, "mine", 1, 0);
    expect(claim).toBeDefined();
    await expect(store.atomicPut([queued("mine"), claim!])).rejects.toThrow(Conflict);
    expect(await store.get(pk, "JOB#mine")).toBeUndefined();
  });

  it("counts the fence's last claimant when the job query misses its half-visible transaction", async () => {
    const store = new MemoryStore();
    const f = await fixture(limited(1), store);
    const first = await f.withdrawal();
    expect((await f.post("/api/jobs", first)).status).toBe(201);
    // Separate reads see different moments: the committing transaction's fence is visible, its job not yet.
    const list = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (rowPk, prefix) =>
      (await list(rowPk, prefix)).filter((row) => row.sk !== `JOB#${first.idempotencyKey}`),
    );
    const before = f.written();
    const response = await f.post("/api/jobs", await f.withdrawal());
    expect(response.status).toBe(429);
    expect(f.written()).toEqual(before);
    // With room for two, the claimant is still counted once, not twice.
    const unit = new MemoryStore();
    await unit.put({ pk, sk: ACTIVE_JOBS_SK, version: 3, jobId: "b" });
    expect(await claimWithdrawalSlot(unit, owner, "c", 1, 0)).toBeUndefined();
    expect(await claimWithdrawalSlot(unit, owner, "c", 2, 0)).toMatchObject({ expected: 3, row: { version: 4, jobId: "c" } });
    await unit.put({ pk, sk: "JOB#b", version: 0, job: { status: "queued" } });
    expect(await claimWithdrawalSlot(unit, owner, "c", 2, 0)).toMatchObject({ expected: 3 });
    expect(await claimWithdrawalSlot(unit, owner, "c", 1, 0)).toBeUndefined();
  });

  it.each([0, 1])("gives exactly one of two concurrent creations the last slot (%s already active)", async (active) => {
    const store = new MemoryStore();
    const f = await fixture(limited(active + 1), store);
    for (let i = 0; i < active; i++) expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    const [a, b] = [await f.withdrawal(), await f.withdrawal()];
    // Both requests read the fence and count before either commits.
    const commit = store.atomicPut.bind(store);
    let arrived = 0;
    let both!: () => void;
    const ready = new Promise<void>((resolve) => (both = resolve));
    vi.spyOn(store, "atomicPut").mockImplementation(async (writes: AtomicWrite[]) => {
      if (++arrived === 2) both();
      await ready;
      return commit(writes);
    });
    const responses = await Promise.all([f.post("/api/jobs", a), f.post("/api/jobs", b)]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = responses[0].status === 201 ? a : b,
      loser = winner === a ? b : a;
    expect(f.jobs()).toHaveLength(active + 1);
    expect(await store.get(pk, `JOB#${loser.idempotencyKey}`)).toBeUndefined();
    for (const point of [loser.funding, loser.helper])
      expect(await store.get(`OUTPOINT#${point.txid}:${point.vout}`, "RESERVATION")).toBeUndefined();
    for (const point of [winner.funding, winner.helper])
      expect(await store.get(`OUTPOINT#${point.txid}:${point.vout}`, "RESERVATION")).toMatchObject({
        jobId: winner.idempotencyKey,
      });
  });
});

describe("owner GPU budget at creation", () => {
  // A budget of two submissions' reservations.
  const twoReservations = 2 * MIN_OWNER_GPU_SECONDS;
  it.each([
    [MIN_OWNER_GPU_SECONDS, 201],
    [MIN_OWNER_GPU_SECONDS + 1, 429],
  ])("with %s seconds already reserved of two reservations' budget", async (reservedSeconds, status) => {
    const f = await fixture({ ...off(), maxGpuSeconds: twoReservations });
    await f.store.put({ pk, sk: ownerGpuDaySk(new Date()), version: 0, reservedSeconds });
    const before = f.written();
    const response = await f.post("/api/jobs", await f.withdrawal());
    expect(response.status).toBe(status);
    if (status === 429) {
      expect(await response.json()).toMatchObject({ code: "owner_gpu_budget_reached" });
      expect(f.written()).toEqual(before);
      expect(f.workflow).not.toHaveBeenCalled();
    }
    // Creation reserves nothing: the coordinator charges the budget before each paid POST.
    expect(await f.store.get(pk, ownerGpuDaySk(new Date()))).toMatchObject({ version: 0, reservedSeconds });
  });

  it("counts only today's budget (UTC)", async () => {
    const f = await fixture({ ...off(), maxGpuSeconds: twoReservations });
    const yesterday = ownerGpuDaySk(new Date(Date.now() - 86_400_000));
    await f.store.put({ pk, sk: yesterday, version: 0, reservedSeconds: twoReservations });
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
  });

  it("creates the owner's budget row at zero with the first withdrawal", async () => {
    const f = await fixture({ ...off(), maxGpuSeconds: twoReservations });
    expect((await f.post("/api/jobs", await f.withdrawal())).status).toBe(201);
    expect(await f.store.get(pk, ownerGpuDaySk(new Date()))).toMatchObject({ version: 0, reservedSeconds: 0 });
  });

  it.each([false, true])(
    "fails the creation when another withdrawal charges the budget after the check (row existed: %s)",
    async (existed) => {
      const store = new MemoryStore();
      const f = await fixture({ ...off(), maxGpuSeconds: twoReservations }, store);
      if (existed) await store.put({ pk, sk: ownerGpuDaySk(new Date()), version: 0, reservedSeconds: 0 });
      const manifest = await f.withdrawal();
      const commit = store.atomicPut.bind(store);
      vi.spyOn(store, "atomicPut").mockImplementationOnce(async (writes: AtomicWrite[]) => {
        // The coordinator charges the rest of the budget for another withdrawal.
        const row = await store.get(pk, ownerGpuDaySk(new Date()));
        await store.put(
          { pk, sk: ownerGpuDaySk(new Date()), version: (row?.version ?? -1) + 1, reservedSeconds: twoReservations },
          row?.version,
        );
        return commit(writes);
      });
      expect((await f.post("/api/jobs", manifest)).status).toBe(409);
      expect(f.jobs()).toHaveLength(0);
      expect([...store.rows.keys()].filter((k) => k.startsWith("OUTPOINT#"))).toEqual([]);
      expect(f.workflow).not.toHaveBeenCalled();
      // A retry sees the spent budget and refuses.
      expect((await f.post("/api/jobs", manifest)).status).toBe(429);
    },
  );

  it("reports the effective limits", async () => {
    const f = await fixture({ ...off(), maxActiveJobs: 2, maxGpuSeconds: 36000 });
    expect((await (await f.get("/api/config")).json()).ownerLimits).toEqual({
      allowlist: false,
      allowlisted: null,
      maxActiveJobs: 2,
      maxGpuSeconds: 36000,
    });
  });
});
