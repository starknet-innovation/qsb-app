import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { attachedApiErrorCode } from "../server/api-errors";
import { Esplora } from "../server/chain";
import { MemoryStore } from "../server/store";
import { checkFunding } from "../server/transaction-checks";
import { fundingPsbt } from "../src/lib/transactions";
import type { PublicVault } from "../src/lib/model";

const key = new Uint8Array(32).fill(9),
  pub = secp256k1.getPublicKey(key),
  payment = btc.p2wpkh(pub);
function fixture(mode: "ok" | "spent" | "reorg" | "wrong-raw" = "ok", second?: "ok" | "spent" | "unmined" | "other-block" | "down") {
  const prev = new btc.Transaction();
  prev.addInput({ txid: "11".repeat(32), index: 0 });
  prev.addOutputAddress(payment.address!, 100000n);
  const raw = hex.encode(prev.toBytes(true, true)),
    block = "22".repeat(32);
  const bases = second ? ["https://example.invalid", "https://second.invalid"] : "https://example.invalid";
  const chain = new Esplora(bases, async (url: any) => {
    const { pathname: p, origin } = new URL(String(url));
    if (origin === "https://second.invalid" && second === "down" && p !== "/block-height/0") return new Response("", { status: 500 });
    let data: any;
    if (p === "/block-height/0")
      return new Response("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
    if (p.endsWith("/hex"))
      return new Response(
        mode === "wrong-raw" ? raw.replace("0100000000", "0200000000") : raw,
      );
    if (p.endsWith("/status"))
      data = origin === "https://second.invalid" && second === "unmined"
        ? { confirmed: false }
        : { confirmed: true, block_height: 100, block_hash: origin === "https://second.invalid" && second === "other-block" ? "44".repeat(32) : block };
    else if (p.includes("/outspend/")) data = { spent: (origin === "https://second.invalid" ? second : mode) === "spent" };
    else if (p.includes("/block-height/"))
      return new Response(mode === "reorg" ? "33".repeat(32) : block);
    else if (p.endsWith("/tip/height")) return new Response("102");
    else throw Error("Unexpected URL " + p);
    return Response.json(data);
  });
  return {
    chain,
    prev,
    raw,
    point: { txid: prev.id, vout: 0, value: "100000" },
  };
}
describe("chain checks and reservations", () => {
  it("requires the exact previous output, unspent status and canonical confirmation block", async () => {
    const f = fixture();
    expect(
      (await f.chain.unspent(f.point, hex.encode(payment.script)))
        .confirmations,
    ).toBe(3);
    await expect(
      f.chain.unspent(
        { ...f.point, value: "99999" },
        hex.encode(payment.script),
      ),
    ).rejects.toThrow("amount or script");
    const spent = fixture("spent");
    await expect(
      spent.chain.unspent(spent.point, hex.encode(payment.script)),
    ).rejects.toThrow("already been spent");
    const reorg = fixture("reorg");
    await expect(
      reorg.chain.unspent(reorg.point, hex.encode(payment.script)),
    ).rejects.toThrow("reorganized");
  });
  it("treats an input as unspent, or spent, only when both providers say so", async () => {
    const script = hex.encode(payment.script);
    expect((await fixture("ok", "ok").chain.unspent(fixture().point, script)).confirmations).toBe(3);
    await expect(fixture("spent", "spent").chain.unspent(fixture().point, script)).rejects.toThrow("already been spent");
    expect(await fixture("ok", "ok").chain.status(fixture().point.txid)).toMatchObject({ confirmed: true });
    await expect(fixture("ok", "unmined").chain.unspent(fixture().point, script)).rejects.toMatchObject({ code: "input_unconfirmed" });
    await expect(fixture("ok", "other-block").chain.unspent(fixture().point, script)).rejects.toMatchObject({ code: "input_unconfirmed" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(fixture("ok", "down").chain.unspent(fixture().point, script)).rejects.toMatchObject({ code: "chain_unavailable" });
    vi.restoreAllMocks();
    for (const [first, second] of [["ok", "spent"], ["spent", "ok"]] as const)
      await expect(fixture(first, second).chain.unspent(fixture().point, script))
        .rejects.toMatchObject({ code: "chain_unavailable", message: expect.stringContaining("disagree") });
  });
  it("accepts exact signed funding intent and rejects a changed fee or vault script", async () => {
    const f = fixture();
    const vault = {
      scriptHex: "51".repeat(100),
      paymentAddress: payment.address!,
    } as PublicVault;
    const tx = fundingPsbt(
      [
        {
          ...f.point,
          value: 100000n,
          previousTxHex: f.raw,
          publicKey: hex.encode(pub),
          address: payment.address!,
        },
      ],
      vault.scriptHex,
      50000n,
      10000n,
      payment.address!,
    );
    tx.sign(key);
    tx.finalize();
    const raw = hex.encode(tx.extract());
    expect(await checkFunding(raw, vault, 50000n, 10000n, f.chain)).toEqual({
      txid: tx.id,
      vout: 0,
      value: "50000",
    });
    await expect(
      checkFunding(raw, vault, 50000n, 11000n, f.chain),
    ).rejects.toThrow("approved intent");
    await expect(
      checkFunding(
        raw,
        { ...vault, scriptHex: "52".repeat(100) },
        50000n,
        10000n,
        f.chain,
      ),
    ).rejects.toThrow("approved intent");
  });
  it("reserves both inputs and job atomically; a racing job leaves no partial rows", async () => {
    const store = new MemoryStore();
    await store.atomicPut([
      {
        row: {
          pk: "OUTPOINT#helper",
          sk: "RESERVATION",
          version: 0,
          job: "first",
        },
      },
    ]);
    await expect(
      store.atomicPut([
        { row: { pk: "OWNER#user", sk: "JOB#second", version: 0 } },
        { row: { pk: "OUTPOINT#funding", sk: "RESERVATION", version: 0 } },
        { row: { pk: "OUTPOINT#helper", sk: "RESERVATION", version: 0 } },
      ]),
    ).rejects.toThrow("reserved");
    expect(await store.get("OWNER#user", "JOB#second")).toBeUndefined();
    expect(await store.get("OUTPOINT#funding", "RESERVATION")).toBeUndefined();
    expect((await store.get("OUTPOINT#helper", "RESERVATION"))?.job).toBe(
      "first",
    );
  });
});
describe("chain provider requests", () => {
  const id = "ab".repeat(32);
  it("refuse redirects", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const chain = new Esplora("https://example.invalid", async (_url, init) => {
      seen.push(init);
      return new Response("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
    });
    await chain.assertNetwork();
    expect(seen.map((init) => init?.redirect)).toEqual(["error"]);
  });
  it("report an unknown transaction the same way for an uppercase txid", async () => {
    const chain = new Esplora("https://example.invalid", async (url) =>
      String(url).endsWith("/block-height/0")
        ? new Response("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f")
        : new Response("Transaction not found", { status: 404 }),
    );
    for (const txid of [id, id.toUpperCase()])
      await expect(chain.raw(txid)).rejects.toMatchObject({ code: "chain_transaction_not_found" });
  });
  describe("a rate-limited provider", () => {
    const genesis = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
    const limited = (after?: string) => new Response("", { status: 429, headers: after === undefined ? {} : { "retry-after": after } });
    /** Answers the first requests with `limits`, then the genesis hash. */
    const provider = (...limits: Response[]) => {
      const request = vi.fn(async () => limits.shift() ?? new Response(genesis));
      return { chain: new Esplora("https://example.invalid", request as unknown as typeof fetch), request };
    };
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("is asked again after a wait, for at least as long as it asks", async () => {
      const { chain, request } = provider(limited(), limited("3"));
      const checked = chain.assertNetwork();
      await vi.advanceTimersByTimeAsync(499);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2999);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(checked).resolves.toBeUndefined();
      expect(request).toHaveBeenCalledTimes(3);
    });

    it("fails as chain_unavailable after three refusals", async () => {
      const { chain, request } = provider(limited(), limited("soon"), limited());
      const checked = expect(chain.assertNetwork()).rejects.toMatchObject({ code: "chain_unavailable", message: expect.stringContaining("(429)") });
      await vi.advanceTimersByTimeAsync(2000);
      await checked;
      expect(request).toHaveBeenCalledTimes(3);
    });

    it.each(["60", "Fri, 01 Jan 2100 00:00:00 GMT"])("isn't asked again when it wants a longer wait (%s)", async (after) => {
      const { chain, request } = provider(limited(after));
      await expect(chain.assertNetwork()).rejects.toMatchObject({ code: "chain_unavailable" });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it("isn't asked again once the caller's time has run out", async () => {
      const { chain, request } = provider(limited("5"));
      const caller = new AbortController();
      const checked = expect(chain.assertNetwork(caller.signal)).rejects.toMatchObject({ code: "chain_unavailable" });
      await vi.advanceTimersByTimeAsync(100);
      caller.abort();
      await checked;
      expect(request).toHaveBeenCalledTimes(1);
    });
  });
  describe("with a second provider", () => {
    const genesis = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
    const FIRST = "https://first.invalid", SECOND = "https://second.invalid";
    const unmined = () => Response.json({ confirmed: false });
    type Answer = (path: string, signal: AbortSignal) => Response | Promise<Response>;
    /** Two providers and the requests they got, in order. */
    const providers = (first: Answer, second: Answer) => {
      const requests: string[] = [];
      const chain = new Esplora([FIRST, SECOND], (async (url: string, init: RequestInit) => {
        const { origin, pathname } = new URL(url);
        requests.push(`${origin === FIRST ? "first" : "second"} ${pathname}`);
        return (origin === FIRST ? first : second)(pathname, init.signal!);
      }) as unknown as typeof fetch);
      return { chain, requests };
    };
    const healthy: Answer = (path) => (path === "/block-height/0" ? new Response(genesis) : unmined());
    beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it.each<[string, Answer]>([
      ["429", () => new Response("", { status: 429 })],
      ["429 asking for an hour", () => new Response("", { status: 429, headers: { "retry-after": "3600" } })],
      ["500", () => new Response("", { status: 500 })],
      ["no answer", () => Promise.reject(new TypeError("fetch failed"))],
    ])("asks it at once when the first fails (%s), and keeps using it", async (_name, first) => {
      const { chain, requests } = providers(first, healthy);
      expect(await chain.status(id)).toEqual({ confirmed: false, confirmations: 0 });
      expect(await chain.status(id)).toEqual({ confirmed: false, confirmations: 0 });
      expect(requests).toEqual([
        "first /block-height/0", "second /block-height/0", `second /tx/${id}/status`, `second /tx/${id}/status`,
      ]);
    });

    it("checks its network before using it part-way through, and never uses another network", async () => {
      let limited = false;
      const first: Answer = (path) => (limited ? new Response("", { status: 429 }) : healthy(path, new AbortController().signal));
      const good = providers(first, healthy);
      await good.chain.assertNetwork();
      limited = true;
      await good.chain.status(id);
      expect(good.requests.slice(1)).toEqual([
        `first /tx/${id}/status`, "second /block-height/0", `second /tx/${id}/status`,
      ]);
      limited = false;
      const wrong = providers(first, () => new Response("ff".repeat(32)));
      await wrong.chain.assertNetwork();
      limited = true;
      // The first one's 429 is what can pass, so it is reported, after its two retries.
      vi.useFakeTimers();
      const checked = expect(wrong.chain.status(id)).rejects.toMatchObject({ code: "chain_unavailable" });
      await vi.advanceTimersByTimeAsync(2000);
      await checked;
      expect(wrong.requests).not.toContain(`second /tx/${id}/status`);
      const both = providers(() => new Response("ff".repeat(32)), () => new Response("ff".repeat(32)));
      await expect(both.chain.status(id)).rejects.toMatchObject({ code: "chain_error", message: expect.stringContaining("not Bitcoin") });
    });

    it("isn't asked about a transaction the first doesn't know, and an unknown transaction counts as an answer", async () => {
      const unknown: Answer = (path) => (path === "/block-height/0" ? new Response(genesis) : new Response("", { status: 404 }));
      const { chain, requests } = providers(unknown, healthy);
      await expect(chain.raw(id)).rejects.toMatchObject({ code: "chain_transaction_not_found" });
      expect(requests).toEqual(["first /block-height/0", `first /tx/${id}/hex`]);
      const moved = providers(() => new Response("", { status: 500 }), unknown);
      await expect(moved.chain.raw(id)).rejects.toMatchObject({ code: "chain_transaction_not_found" });
      await expect(moved.chain.raw(id)).rejects.toMatchObject({ code: "chain_transaction_not_found" });
      expect(moved.requests.filter((r) => r.startsWith("first"))).toHaveLength(1);
    });

    describe("when one hangs", () => {
      const hangs: Answer = (_path, signal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
      beforeEach(() => {
        vi.useFakeTimers();
      });

      it("is asked after three seconds", async () => {
        const { chain, requests } = providers(hangs, healthy);
        const checked = chain.assertNetwork();
        await vi.advanceTimersByTimeAsync(2999);
        expect(requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await checked;
        expect(requests).toEqual(["first /block-height/0", "second /block-height/0"]);
      });

      it("is asked first by the next lookup when the caller's time ran out", async () => {
        const { chain, requests } = providers(hangs, healthy);
        const caller = new AbortController();
        const checked = expect(chain.assertNetwork(caller.signal)).rejects.toThrow("out of time");
        await vi.advanceTimersByTimeAsync(1000);
        caller.abort(new Error("out of time"));
        await checked;
        await chain.assertNetwork();
        expect(requests).toEqual(["first /block-height/0", "second /block-height/0"]);
      });

      it.each([429, 500])("still gets an answer from a slow provider while the other one refuses (%i)", async (status) => {
        const slow: Answer = (_path, signal) => new Promise((resolve, reject) => {
          setTimeout(() => resolve(new Response(genesis)), 4000);
          signal.addEventListener("abort", () => reject(signal.reason));
        });
        const refuses: Answer = () => new Response("", { status });
        for (const { chain } of [providers(slow, refuses), providers(refuses, slow)]) {
          const checked = chain.assertNetwork();
          await vi.advanceTimersByTimeAsync(4000);
          await expect(checked).resolves.toBeUndefined();
        }
      });

      it("still gets an answer from a slow provider while the other one hangs, whichever is asked first", async () => {
        const slow: Answer = (_path, signal) => new Promise((resolve, reject) => {
          setTimeout(() => resolve(new Response(genesis)), 4000);
          signal.addEventListener("abort", () => reject(signal.reason));
        });
        for (const [{ chain }, ms] of [[providers(slow, hangs), 4000], [providers(hangs, slow), 7000]] as const) {
          const checked = chain.assertNetwork();
          await vi.advanceTimersByTimeAsync(ms);
          await expect(checked).resolves.toBeUndefined();
        }
      });

      it("fails after 15 seconds when both hang", async () => {
        const { chain, requests } = providers(hangs, hangs);
        const checked = expect(chain.assertNetwork()).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(15000);
        await checked;
        expect(requests).toHaveLength(2);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("ends the other request once one answers, and doesn't log that as a failure", async () => {
        let hanging: AbortSignal | undefined;
        const { chain } = providers((path, signal) => { hanging = signal; return hangs(path, signal); }, healthy);
        const checked = chain.assertNetwork();
        await vi.advanceTimersByTimeAsync(3000);
        await checked;
        expect(hanging?.aborted).toBe(true);
        expect(console.warn).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it("leaves time to ask a rate-limited first one again", async () => {
        let limited = true;
        const { chain, requests } = providers(() => {
          const answer = limited ? new Response("", { status: 429 }) : new Response(genesis);
          limited = false;
          return answer;
        }, hangs);
        const checked = chain.assertNetwork();
        await vi.advanceTimersByTimeAsync(3500);
        await checked;
        expect(requests).toEqual(["first /block-height/0", "second /block-height/0", "first /block-height/0"]);
      });
    });

    it("is asked first only while it is the one that answered last", async () => {
      vi.useFakeTimers();
      let limited = true;
      const { chain, requests } = providers((path, signal) => {
        const answer = limited ? new Response("", { status: 429 }) : healthy(path, signal);
        limited = false;
        return answer;
      }, () => new Response("", { status: 500 }));
      const checked = chain.assertNetwork();
      await vi.advanceTimersByTimeAsync(500);
      await checked;
      await chain.status(id);
      expect(requests).toEqual([
        "first /block-height/0", "second /block-height/0", "first /block-height/0", `first /tx/${id}/status`,
      ]);
    });

    it("only asks the rate-limited one again, and logs no transaction", async () => {
      vi.useFakeTimers();
      const { chain, requests } = providers(() => new Response("", { status: 500 }), () => new Response("", { status: 429 }));
      const checked = expect(chain.status(id)).rejects.toMatchObject({ code: "chain_unavailable" });
      await vi.advanceTimersByTimeAsync(2000);
      await checked;
      expect(requests.map((r) => r.split(" ")[0])).toEqual(["first", "second", "second", "second"]);
      expect(vi.mocked(console.warn).mock.calls[0]).toEqual([
        JSON.stringify({ chainProvider: "chain_unavailable", host: "first.invalid", httpStatus: 500 }),
      ]);
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(id);
    });
  });
  it.each([new Error("out of time"), undefined])("fail at once when the caller's time is already up (%s)", async (reason) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const chain = new Esplora(["https://first.invalid", "https://second.invalid"], async (_url, init) => {
      init!.signal!.throwIfAborted();
      return new Response("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
    });
    const error = await chain.assertNetwork(AbortSignal.abort(reason)).catch((e: unknown) => e);
    expect(attachedApiErrorCode(error)).toBe("chain_unavailable");
    await expect(chain.assertNetwork()).resolves.toBeUndefined();
    vi.restoreAllMocks();
  }, 2000);
  it("stop at the caller's deadline when an answer stalls part-way, even after a garbage collection", async () => {
    // A real server and real signals: a mocked body would hide a signal that was collected.
    setFlagsFromString("--expose_gc");
    const gc = runInNewContext("gc") as () => void;
    const server = createServer((_request, response) => { response.writeHead(200); response.write("0000"); });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const collect = setInterval(gc, 20);
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const chain = new Esplora(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const started = Date.now();
      await expect(chain.assertNetwork(AbortSignal.timeout(500))).rejects.toMatchObject({ name: "TimeoutError" });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      clearInterval(collect);
      quiet.mockRestore();
      server.closeAllConnections();
      server.close();
    }
  });
});
