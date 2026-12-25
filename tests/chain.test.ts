import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { Esplora } from "../server/chain";
import { MemoryStore } from "../server/store";
import { checkFunding } from "../server/transaction-checks";
import { fundingPsbt } from "../src/lib/transactions";
import type { PublicVault } from "../src/lib/model";

const key = new Uint8Array(32).fill(9),
  pub = secp256k1.getPublicKey(key),
  payment = btc.p2wpkh(pub);
function fixture(mode: "ok" | "spent" | "reorg" | "wrong-raw" = "ok") {
  const prev = new btc.Transaction();
  prev.addInput({ txid: "11".repeat(32), index: 0 });
  prev.addOutputAddress(payment.address!, 100000n);
  const raw = hex.encode(prev.toBytes(true, true)),
    block = "22".repeat(32);
  const chain = new Esplora("https://example.invalid", async (url: any) => {
    const p = new URL(String(url)).pathname;
    let data: any;
    if (p === "/block-height/0")
      return new Response("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
    if (p.endsWith("/hex"))
      return new Response(
        mode === "wrong-raw" ? raw.replace("0100000000", "0200000000") : raw,
      );
    if (p.endsWith("/status"))
      data = { confirmed: true, block_height: 100, block_hash: block };
    else if (p.includes("/outspend/")) data = { spent: mode === "spent" };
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
});
