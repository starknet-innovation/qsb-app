import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import raw from "../server/gpu-spend.json";
import {
  assertGpuPrice,
  gpuSpendLimits,
  gpuSpendSchema,
  frozenGpuSecondsCap,
  jobGpuSecondsCap,
  nextGpuReservation,
  SUBMISSION_RESERVATION_SECONDS,
} from "../server/gpu-spend";
const fresh = {
  computeSeconds: 0,
  gpuBudgetReservedSeconds: 0,
  stage: "pinning",
  attempt: 0,
};
it("bundles the reviewed limits: 30 GPUs, 420-second chunks, 5-second idle and 120-second start-up, 100 USD a withdrawal and a 0.5 USD hourly price floor", () => {
  expect(raw).toEqual({
    workersMax: 30, workersMin: 0, executionTimeoutMs: 420000, maxIdleSeconds: 5, maxInitSeconds: 120,
    maxJobUsd: 100, maxRaisedJobUsd: 300, minUsdPerGpuHour: 0.5,
  });
  expect(gpuSpendLimits).toEqual(raw);
  expect(gpuSpendLimits).not.toHaveProperty("maxJobGpuSeconds");
});
it("derives each submission's reservation from them: a worker start-up, the execution timeout and the idle wait", () => {
  expect(SUBMISSION_RESERVATION_SECONDS).toBe(120 + 420 + 5);
});
it("accepts only schema-bounded limits: at most 30 GPUs and at most 100 USD a withdrawal", () => {
  expect(gpuSpendSchema.parse({ ...gpuSpendLimits, maxJobUsd: 25 }).maxJobUsd).toBe(25);
  expect(gpuSpendSchema.parse({ ...gpuSpendLimits, workersMax: 1 }).workersMax).toBe(1);
  for (const maxJobUsd of [null, 0, -1, 100.01, 101, Infinity, NaN, "100"])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, maxJobUsd })).toThrow();
  expect(gpuSpendSchema.parse({ ...gpuSpendLimits, workersMax: 30 }).workersMax).toBe(30);
  for (const workersMax of [null, 0, -1, 1.5, 31, 64, 1000, Infinity, NaN])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, workersMax })).toThrow();
  for (const executionTimeoutMs of [0, -1, 1.5, 420001, 900000])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, executionTimeoutMs })).toThrow();
  // The longest chunk leaves the worker's longest grind (worker/gpu/handler.py) a minute to report.
  const maxGrindSeconds = Number(/^MAX_GRIND_SECONDS = (\d+)$/m.exec(readFileSync("worker/gpu/handler.py", "utf8"))![1]);
  expect(gpuSpendSchema.parse({ ...gpuSpendLimits, executionTimeoutMs: (maxGrindSeconds + 60) * 1000 }).executionTimeoutMs).toBe(420000);
  expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, executionTimeoutMs: (maxGrindSeconds + 60) * 1000 + 1 })).toThrow();
  expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, workersMin: 1 })).toThrow();
  // Runpod's own bounds: an idle timeout of at least 1 second, a start-up timeout of at least 60.
  for (const maxIdleSeconds of [null, 0, 0.5, 61, "5"])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, maxIdleSeconds })).toThrow();
  for (const maxInitSeconds of [null, 59, 601, 300.5, "300"])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, maxInitSeconds })).toThrow();
  for (const field of ["maxIdleSeconds", "maxInitSeconds"] as const) {
    const { [field]: _, ...without } = gpuSpendLimits;
    expect(() => gpuSpendSchema.parse(without)).toThrow();
  }
  for (const minUsdPerGpuHour of [null, 0, -0.5, Infinity, NaN, "0.5"])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, minUsdPerGpuHour })).toThrow();
  const { minUsdPerGpuHour, ...withoutFloor } = gpuSpendLimits;
  expect(minUsdPerGpuHour).toBe(0.5);
  expect(() => gpuSpendSchema.parse(withoutFloor)).toThrow();
  // The seconds cap is derived from the price, never configured.
  expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, maxJobGpuSeconds: 36000 })).toThrow();
  const { maxJobUsd, ...withoutCap } = gpuSpendLimits;
  expect(() => gpuSpendSchema.parse(withoutCap)).toThrow();
});
it("derives a withdrawal's GPU-seconds cap as what 100 USD buys at its hourly price, rounded down", () => {
  expect(jobGpuSecondsCap(1.34)).toBe(268656);
  expect(jobGpuSecondsCap(1.34)).toBe(Math.floor((gpuSpendLimits.maxJobUsd / 1.34) * 3600));
  expect(jobGpuSecondsCap(1)).toBe(360000);
  expect(jobGpuSecondsCap(2)).toBe(180000);
  expect(jobGpuSecondsCap(100)).toBe(3600);
  expect(jobGpuSecondsCap(0.69)).toBe(521739);
  // Never more than 100 USD at that price, and less than one second short of it.
  for (const price of [0.5, 0.69, 1.34, 2.99, 7.5, 123.45]) {
    const cap = jobGpuSecondsCap(price);
    expect((cap / 3600) * price).toBeLessThanOrEqual(100);
    expect(((cap + 1) / 3600) * price).toBeGreaterThan(100);
  }
  // A price so high that no chunk fits leaves a cap below one reservation.
  expect(jobGpuSecondsCap(1000)).toBe(360);
  expect(jobGpuSecondsCap(1e9)).toBe(0);
});
it("refuses a price that isn't a finite number at or above the floor", () => {
  for (const price of [0, -0, -1.34, NaN, Infinity, -Infinity, "1.34", null, undefined, true, {}, [1.34], 1n]) {
    expect(() => assertGpuPrice(price)).toThrow("GpuPriceUnconfirmed");
    expect(() => jobGpuSecondsCap(price as number)).toThrow("GpuPriceUnconfirmed");
  }
  // A price below the reviewed floor, however close, would buy more than the floor allows.
  for (const price of [Number.MIN_VALUE, 0.01, 0.49, 0.4999999]) {
    expect(() => assertGpuPrice(price)).toThrow("GpuPriceUnconfirmed");
    expect(() => jobGpuSecondsCap(price)).toThrow("GpuPriceUnconfirmed");
  }
  expect(assertGpuPrice(0.5)).toBe(0.5);
  expect(jobGpuSecondsCap(0.5)).toBe(720000);
  expect(assertGpuPrice(1.34)).toBe(1.34);
});
it("reserves one submission at a time and migrates historical submission counts conservatively", () => {
  expect(nextGpuReservation(fresh)).toBe(545);
  expect(nextGpuReservation({ ...fresh, gpuBudgetReservedSeconds: 545 })).toBe(1090);
  // A row that only counted submissions is charged the 900 seconds each of them reserved.
  expect(nextGpuReservation({ ...fresh, gpuSubmissions: 7, gpuBudgetReservedSeconds: undefined })).toBe(7 * 900 + 545);
  expect(nextGpuReservation({ ...fresh, gpuBudgetReservedSeconds: 172800 })).toBe(172800 + 545);
});
it("never refunds reservations and floors accounting at observed compute", () => {
  expect(nextGpuReservation({ ...fresh, computeSeconds: 1, gpuBudgetReservedSeconds: 900 })).toBe(1445);
  expect(nextGpuReservation({ ...fresh, computeSeconds: 1800.1, gpuBudgetReservedSeconds: 900 })).toBe(1801 + 545);
});
it("freezes a withdrawal's cap with its price, and accepts no frozen cap some reviewed maxJobUsd couldn't buy", () => {
  // A price is never frozen without its cap.
  expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 1.34 })).toThrow(/accounting/);
  // Frozen: whatever maxJobUsd says now, the withdrawal keeps the cap it was given.
  expect(frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: 134328 })).toBe(134328);
  expect(frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: 0 })).toBe(0);
  for (const gpuCapSeconds of [268657, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER])
    expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds })).toThrow(/accounting/);
  expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 0.1, gpuCapSeconds: 1 })).toThrow("GpuPriceUnconfirmed");
});
it("accepts a raised cap only up to what its recorded raised USD buys, within the reviewed raise ceiling", () => {
  const raised = Math.floor((300 / 1.34) * 3600);
  expect(frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: raised, gpuCapRaisedUsd: 300 })).toBe(raised);
  expect(frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: 268657, gpuCapRaisedUsd: 150 })).toBe(268657);
  // Without a recorded raise, the 100 USD ceiling still holds.
  expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: raised })).toThrow(/accounting/);
  expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: raised + 1, gpuCapRaisedUsd: 300 })).toThrow(/accounting/);
  // A raised USD that buys less than the cap, or one outside the ceiling, is invalid.
  expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: 268656, gpuCapRaisedUsd: 50 })).toThrow(/accounting/);
  for (const gpuCapRaisedUsd of [0, -1, 300.01, Infinity, NaN, "300" as unknown as number, null as unknown as number])
    expect(() => frozenGpuSecondsCap({ gpuUsdPerHour: 1.34, gpuCapSeconds: 1, gpuCapRaisedUsd })).toThrow(/accounting/);
});
it("bounds maxRaisedJobUsd by its reviewed ceiling and keeps it at least maxJobUsd", () => {
  expect(gpuSpendSchema.parse({ ...gpuSpendLimits, maxRaisedJobUsd: 100 }).maxRaisedJobUsd).toBe(100);
  for (const maxRaisedJobUsd of [null, 0, -1, 99.99, 300.01, 1000, Infinity, NaN, "300"])
    expect(() => gpuSpendSchema.parse({ ...gpuSpendLimits, maxRaisedJobUsd })).toThrow();
  expect(gpuSpendSchema.parse({ ...gpuSpendLimits, maxJobUsd: 25, maxRaisedJobUsd: 25 }).maxRaisedJobUsd).toBe(25);
  const { maxRaisedJobUsd: _, ...without } = gpuSpendLimits;
  expect(() => gpuSpendSchema.parse(without)).toThrow();
});
it("fails closed on missing historical or invalid accounting", () => {
  for (const extra of [
    { gpuBudgetReservedSeconds: undefined },
    { gpuBudgetReservedSeconds: undefined, computeSeconds: 1 },
    { gpuSubmissions: -1 },
    { gpuSubmissions: 1.5 },
    { gpuBudgetReservedSeconds: NaN },
    { gpuBudgetReservedSeconds: -1 },
    { computeSeconds: Infinity },
    { gpuBudgetReservedSeconds: Number.MAX_SAFE_INTEGER },
  ])
    expect(() => nextGpuReservation({ ...fresh, ...extra })).toThrow(
      /accounting/,
    );
});
