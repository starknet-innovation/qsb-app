import { afterEach, expect, it, vi } from "vitest";
import { Slipstream } from "../server/providers";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const quote = { market_rate: 2, multiplier: 1, multiplier_discount_percent: 0, discounted_multiplier: 1, submit_fee_rate: 1, slipstream_rate: 4, effective_rate: 4 };
function miner(statuses: number[] = []) {
  const secret = vi.fn(async () => ({ authorization: "Bearer test-credential-value" }));
  let rate = 4;
  const fetcher = vi.fn(async () => {
    const status = statuses.shift() ?? 200;
    return new Response(JSON.stringify(status === 200 ? { ...quote, slipstream_rate: rate++ } : {}), { status });
  });
  vi.stubGlobal("fetch", fetcher);
  return { secret, fetcher, slipstream: new Slipstream("https://slipstream.mara.com", secret) };
}

it("reads the secret once a minute for rates, and a fresh quote every time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { secret, fetcher, slipstream } = miner();
  const first = await slipstream.rates(), second = await slipstream.rates();
  expect(second.slipstream_rate).toBe(first.slipstream_rate + 1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(secret).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 61_000);
  await slipstream.rates();
  expect(secret).toHaveBeenCalledTimes(2);
  await slipstream.credential();
  expect(secret).toHaveBeenCalledTimes(3);
});

it("reads the secret again after the miner refuses it", async () => {
  const { secret, slipstream } = miner([401]);
  await expect(slipstream.rates()).rejects.toThrow();
  await slipstream.rates();
  expect(secret).toHaveBeenCalledTimes(2);
});
