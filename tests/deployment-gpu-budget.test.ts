import { describe, expect, it } from "vitest";
import type { Job } from "../src/lib/model";
import { DEPLOYMENT_GPU_PK, EndpointAdmissionChanged, deploymentGpuCharge, deploymentGpuSecondsPerDay, saveGpuReservation } from "../server/owner-limits";
import { MemoryStore } from "../server/store";

const day = new Date("2026-12-26T10:00:00Z");

describe("the deployment's daily GPU cap", () => {
  it("is off when unset, and refuses a value it can't use", () => {
    expect(deploymentGpuSecondsPerDay({})).toBeNull();
    expect(deploymentGpuSecondsPerDay({ QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY: "1000000" })).toBe(1000000);
    expect(() => deploymentGpuSecondsPerDay({ QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY: "544" })).toThrow("at least 545");
    expect(() => deploymentGpuSecondsPerDay({ QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY: "1.5" })).toThrow("positive integer");
  });

  it("charges one submission's reservation to the UTC day, until the day is full", async () => {
    const store = new MemoryStore();
    expect(await deploymentGpuCharge(store, day, null)).toBeNull();
    const first = await deploymentGpuCharge(store, day, 1000);
    expect(first).toMatchObject({ row: { pk: DEPLOYMENT_GPU_PK, sk: "DAY#2026-12-26", version: 0, reservedSeconds: 545 }, expected: undefined });
    await store.put(first!.row);
    expect(await deploymentGpuCharge(store, day, 1000)).toBeUndefined();
    expect(await deploymentGpuCharge(store, new Date("2026-12-27T00:00:00Z"), 1000))
      .toMatchObject({ row: { sk: "DAY#2026-12-27", reservedSeconds: 545 } });
    await store.put({ ...first!.row, version: 1, reservedSeconds: -1 }, 0);
    await expect(deploymentGpuCharge(store, day, 1000)).rejects.toThrow("accounting invalid");
  });

  it("lets only one of two withdrawals racing for the day's row commit", async () => {
    const store = new MemoryStore();
    const jobs = await Promise.all(["a", "b"].map(async (owner) => {
      const job = { gpuBudgetReservedSeconds: 0 } as Job;
      const row = { pk: `OWNER#${owner}`, sk: "JOB#x", version: 0, job };
      await store.put(row);
      return { job, row, charge: (await deploymentGpuCharge(store, day, 10_000))! };
    }));
    const outcomes = await Promise.allSettled(jobs.map(({ job, row, charge }) =>
      saveGpuReservation(store, row, 0, job, 545, null, (next) => { next.gpuBudgetReservedSeconds = 545; }, [charge])));
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({ reason: expect.any(EndpointAdmissionChanged) });
    expect(await store.get(DEPLOYMENT_GPU_PK, "DAY#2026-12-26")).toMatchObject({ reservedSeconds: 545 });
  });
});
