import { describe, expect, it } from "vitest";
import type { Job, ProviderSubmissionIdentity } from "../src/lib/model";
import { endpointClaim, releaseEndpointClaim } from "../server/endpoint-admission";
import { EndpointAdmissionChanged, ownerGpuCharge, saveGpuReservation } from "../server/owner-limits";
import { RUNPOD_JOB_TTL_MS, runpodSettledAfterMs } from "../server/runpod";
import { MemoryStore } from "../server/store";

const sent = Date.parse("2026-01-01T00:00:00Z");
const time = (ms: number) => new Date(ms).toISOString();
const request = (requestToken: string): ProviderSubmissionIdentity => ({
  endpointId: "test-endpoint",
  requestToken,
  inputSha256: "0".repeat(64),
  ttlMs: RUNPOD_JOB_TTL_MS,
  executionTimeoutMs: 420_000,
});

describe("shared Runpod admission", () => {
  it.each([false, true])("charges only the winning withdrawal (owner budget %s)", async (withOwnerBudget) => {
    const store = new MemoryStore();
    const [first, second] = [request("first"), request("second")];
    const [firstClaim, secondClaim] = await Promise.all([
      endpointClaim(store, first, 1, time(sent)),
      endpointClaim(store, second, 1, time(sent)),
    ]);
    expect(firstClaim && secondClaim).toBeTruthy();
    const owners = ["first", "second"];
    const jobs = await Promise.all(owners.map(async (owner) => {
      const job = { gpuBudgetReservedSeconds: 0 } as Job;
      const row = { pk: `OWNER#${owner}`, sk: "JOB#request", version: 0, job };
      await store.put(row);
      const budget = await ownerGpuCharge(store, owner, new Date(), withOwnerBudget ? 1000 : null);
      return { job, row, budget };
    }));
    const outcomes = await Promise.allSettled(jobs.map(({ job, row, budget }, index) =>
      saveGpuReservation(store, row, 0, job, (next) => {
        next.gpuBudgetReservedSeconds = 545;
      }, [[firstClaim!], [secondClaim!]][index].concat(budget ? [budget] : []))));
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const lost = outcomes.findIndex(({ status }) => status === "rejected");
    expect(outcomes[lost]).toMatchObject({ reason: expect.any(EndpointAdmissionChanged) });
    const unseen = await store.get(jobs[lost].row.pk, jobs[lost].row.sk);
    expect(unseen).toMatchObject({ version: 0, job: { gpuBudgetReservedSeconds: 0 } });
    expect(await store.list(jobs[lost].row.pk, "")).toEqual([unseen]);
    expect(await endpointClaim(store, request("third"), 1, time(sent))).toBeUndefined();
  });

  it("holds an uncertain POST until its deadline and releases a confirmed stop early", async () => {
    const store = new MemoryStore();
    const uncertain = request("uncertain");
    const { row } = (await endpointClaim(store, uncertain, 1, time(sent)))!;
    await store.put(row);
    const after = sent + runpodSettledAfterMs(uncertain);
    const next = request("next");
    expect(await endpointClaim(store, next, 1, time(after - 1))).toBeUndefined();
    expect(await endpointClaim(store, next, 1, time(after))).toBeDefined();
    await releaseEndpointClaim(store, uncertain);
    await releaseEndpointClaim(store, uncertain);
    expect(await endpointClaim(store, next, 1, time(sent + 1))).toBeDefined();
  });
});
