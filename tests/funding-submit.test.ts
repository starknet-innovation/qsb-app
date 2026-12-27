import { inspect } from "node:util";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { Conflict, MemoryStore } from "../server/store";
import { ChainError, ChainNotFound, Esplora } from "../server/chain";
import { submitFunding } from "../server/submit-funding";
import { createApp } from "../server/app";
import { SubmitDisabled } from "../server/submit-exact";
import { MinerAuthenticationError, MinerHttpError, MinerRejection, Slipstream, MinerCredential, parseMinerSecret } from "../server/providers";
import { issueExactSubmitPermit } from "../server/exact-submit-permit";
import { transactionId } from "../server/miner-inclusion";
import { BITCOIN_NETWORK } from "../src/lib/network";
import type { PublicVault } from "../src/lib/model";
import { pqbVaultFields } from "./pqb-vault-fixture";
/** A real, opaque credential for tests; the placeholder is not a real key. */
const credentialFor = (authorization?: string) =>
  new Slipstream("https://slipstream.mara.com", async () => authorization).credential();

// Unsigned transactions only: the server checks what a deposit pays, never its signatures
// (MARA validates those), so no keys or signatures are needed here.
const opts = { allowUnknownOutputs: true, allowUnknownInputs: true };
const address = btc.Address(BITCOIN_NETWORK).encode({ type: "wpkh", hash: new Uint8Array(20) });
const owner = address;
const scriptHex = pqbVaultFields().scriptHex;

function deposit(value = 50_000n, script = scriptHex, seed = 1) {
  const tx = new btc.Transaction({ ...opts, version: 2 });
  tx.addInput({ txid: new Uint8Array(32).fill(seed), index: 0, sequence: 0xfffffffe });
  tx.addOutput({ amount: value, script: hex.decode(script) });
  tx.addOutputAddress(address, 40_000n, BITCOIN_NETWORK);
  tx.updateInput(0, { finalScriptWitness: [new Uint8Array(72).fill(1), new Uint8Array(33).fill(2)] }, true);
  return hex.encode(tx.toBytes(true, true));
}

async function setup() {
  const store = new MemoryStore();
  const vault = {
    id: crypto.randomUUID(),
    ...pqbVaultFields(),
    paymentAddress: address,
    network: "mainnet",
    status: "unfunded",
  } as PublicVault;
  await store.put({ pk: "OWNER#" + owner, sk: "VAULT#" + vault.id, version: 0, vault });
  const miner = {
    credential: vi.fn((): Promise<MinerCredential> => credentialFor()),
    submitFunding: vi.fn(async (raw: string, _permit?: unknown, _credential?: MinerCredential) => ({ status: "success", message: transactionId(raw) })),
    seen: vi.fn(async (_txid: string, _credential?: MinerCredential) => false),
  };
  const row = () => store.get("OWNER#" + owner, "VAULT#" + vault.id);
  return { store, vault, miner, row, deps: { store, miner, enabled: true } };
}

describe("submitFunding", () => {
  it("records the intent before the POST, then marks it submitted", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.submitFunding.mockImplementationOnce(async (hexTx: string) => {
      const during = await f.row();
      expect((during!.vault as PublicVault).funding?.txid).toBe(transactionId(raw));
      expect(during!.fundingRawTxHex).toBe(raw);
      expect(during!.fundingSubmission).toBe("uncertain");
      return { status: "success", message: transactionId(hexTx) };
    });
    const result = await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    expect(result.submission).toBe("submitted");
    expect(result.vault.status).toBe("submitted");
    expect(result.vault.funding).toEqual({ txid: transactionId(raw), vout: 0, value: "50000" });
    expect((await f.row())!.fundingSubmission).toBe("submitted");
    expect(f.miner.submitFunding).toHaveBeenCalledTimes(1);
  });

  it("refuses a transaction that doesn't pay this vault the stated amount, before any POST", async () => {
    const f = await setup();
    await expect(submitFunding(owner, f.vault.id, deposit(50_000n, "52".repeat(100)), 50_000n, f.deps)).rejects.toThrow("does not pay this vault");
    await expect(submitFunding(owner, f.vault.id, deposit(49_999n), 50_000n, f.deps)).rejects.toThrow("amount does not match");
    await expect(submitFunding(owner, f.vault.id, "zz", 50_000n, f.deps)).rejects.toThrow("Invalid funding transaction");
    expect(f.miner.submitFunding).not.toHaveBeenCalled();
    expect(((await f.row())!.vault as PublicVault).funding).toBeUndefined();
  });

  it("resends a deposit recorded before the shape check, whatever its shape", async () => {
    const f = await setup();
    const unsigned = new btc.Transaction({ ...opts, version: 2 });
    unsigned.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
    unsigned.addOutput({ amount: 50_000n, script: hex.decode(scriptHex) });
    for (let i = 0; i < 3; i++) unsigned.addOutputAddress(address, 10_000n, BITCOIN_NETWORK);
    const raw = hex.encode(unsigned.toBytes(true, false));
    await expect(submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).rejects.toThrow("at most three outputs");
    const row = (await f.row())!;
    await f.store.put({ ...row, version: row.version + 1, fundingRawTxHex: raw, fundingSubmission: "uncertain",
      vault: { ...f.vault, status: "submitted", funding: { txid: transactionId(raw), vout: 0, value: "50000" } } }, row.version);
    const result = await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    expect(result.submission).toBe("submitted");
    expect(f.miner.submitFunding).toHaveBeenCalledWith(raw, expect.anything(), expect.anything());
  });

  it("is refused while miner submission is disabled", async () => {
    const f = await setup();
    await expect(submitFunding(owner, f.vault.id, deposit(), 50_000n, { ...f.deps, enabled: false })).rejects.toBeInstanceOf(SubmitDisabled);
    expect(f.miner.submitFunding).not.toHaveBeenCalled();
  });

  it("clears a fresh intent the miner definitely refused, so nothing is left pending", async () => {
    const f = await setup();
    f.miner.submitFunding.mockRejectedValueOnce(new MinerRejection("min relay fee not met"));
    const result = await submitFunding(owner, f.vault.id, deposit(), 50_000n, f.deps);
    expect(result).toMatchObject({ submission: "rejected", reason: "min relay fee not met" });
    const after = await f.row();
    expect((after!.vault as PublicVault).status).toBe("unfunded");
    expect((after!.vault as PublicVault).funding).toBeUndefined();
    expect(after!.fundingRawTxHex).toBeUndefined();
    expect(after!.lastFundingRejection).toMatchObject({ reason: "min relay fee not met" });
  });

  it("keeps the intent when the outcome is unknown, and a retry resubmits the same bytes", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.submitFunding.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).submission).toBe("uncertain");
    expect(((await f.row())!.vault as PublicVault).funding?.txid).toBe(transactionId(raw));
    const retry = await submitFunding(owner, f.vault.id, raw.toUpperCase(), 50_000n, f.deps);
    expect(retry.submission).toBe("submitted");
    expect(f.miner.seen).toHaveBeenCalledWith(transactionId(raw), expect.any(MinerCredential));
    expect(f.miner.submitFunding).toHaveBeenCalledTimes(2);
    expect(f.miner.submitFunding.mock.calls[1][0]).toBe(raw);
  });

  it("reads the miner credential before recording anything, so a failure leaves the vault unfunded", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.credential.mockRejectedValueOnce(new MinerAuthenticationError("Miner API credential is unavailable."));
    await expect(submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).rejects.toThrow(MinerAuthenticationError);
    expect(f.miner.submitFunding).not.toHaveBeenCalled();
    const after = (await f.row())!;
    expect((after.vault as PublicVault).status).toBe("unfunded");
    expect((after.vault as PublicVault).funding).toBeUndefined();
    expect(after.fundingRawTxHex).toBeUndefined();
    const placeholder = await credentialFor("Bearer placeholder");
    f.miner.credential.mockResolvedValueOnce(placeholder);
    expect((await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).submission).toBe("submitted");
    expect(f.miner.submitFunding.mock.calls[0][2]).toBe(placeholder);
  });

  it("one credential read serves the POST and the refusal check", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.submitFunding.mockRejectedValueOnce(new MinerRejection("min relay fee not met"));
    expect((await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).submission).toBe("rejected");
    expect(f.miner.credential).toHaveBeenCalledOnce();
    expect(f.miner.seen.mock.calls[0][1]).toBe(f.miner.submitFunding.mock.calls[0][2]);
    // A retry reads once too, for both its seen() check and the POST.
    f.miner.submitFunding.mockRejectedValueOnce(new Error("timeout"));
    await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    f.miner.credential.mockClear();
    f.miner.seen.mockClear();
    f.miner.submitFunding.mockClear();
    await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    expect(f.miner.credential).toHaveBeenCalledOnce();
    expect(f.miner.seen.mock.calls[0][1]).toBe(f.miner.submitFunding.mock.calls[0][2]);
  });

  it("reads the credential before touching the row on a retry", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.submitFunding.mockRejectedValueOnce(new Error("timeout"));
    await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    const before = (await f.row())!;
    f.miner.credential.mockRejectedValueOnce(new MinerAuthenticationError("Miner API credential is unavailable."));
    await expect(submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).rejects.toThrow(MinerAuthenticationError);
    expect(f.miner.submitFunding).toHaveBeenCalledTimes(1);
    expect((await f.row())!.version).toBe(before.version);
  });

  it("doesn't POST again when the miner already has the transaction", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.submitFunding.mockRejectedValueOnce(new Error("timeout"));
    await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    f.miner.seen.mockResolvedValueOnce(true);
    expect((await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).submission).toBe("submitted");
    expect(f.miner.submitFunding).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown intent even if a retry is refused", async () => {
    const f = await setup();
    const raw = deposit();
    f.miner.submitFunding.mockRejectedValueOnce(new Error("timeout"));
    await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    f.miner.submitFunding.mockRejectedValueOnce(new MinerRejection("txn-already-known"));
    expect((await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).submission).toBe("uncertain");
    expect(((await f.row())!.vault as PublicVault).funding?.txid).toBe(transactionId(raw));
  });

  it("refuses a second, different deposit once an intent exists", async () => {
    const f = await setup();
    f.miner.submitFunding.mockRejectedValueOnce(new Error("timeout"));
    await submitFunding(owner, f.vault.id, deposit(), 50_000n, f.deps);
    await expect(submitFunding(owner, f.vault.id, deposit(50_000n, scriptHex, 2), 50_000n, f.deps)).rejects.toBeInstanceOf(ChainError);
    expect(f.miner.submitFunding).toHaveBeenCalledTimes(1);
  });

  it("doesn't resubmit a deposit that's already confirmed", async () => {
    const f = await setup();
    const raw = deposit();
    await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    const current = (await f.row())!;
    await f.store.put({ ...current, version: current.version + 1, vault: { ...(current.vault as PublicVault), status: "confirmed" } }, current.version);
    expect((await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps)).submission).toBe("submitted");
    expect(f.miner.submitFunding).toHaveBeenCalledTimes(1);
  });
});

describe("submitFunding refusals and races", () => {
  it("keeps a fresh intent when MARA has the transaction despite refusing a POST", async () => {
    const f = await setup();
    f.miner.submitFunding.mockRejectedValueOnce(new MinerRejection("txn-already-known"));
    f.miner.seen.mockResolvedValueOnce(true);
    expect((await submitFunding(owner, f.vault.id, deposit(), 50_000n, f.deps)).submission).toBe("submitted");
    expect(((await f.row())!.vault as PublicVault).funding).toBeDefined();
  });

  it("keeps a fresh intent when MARA can't be asked after a refusal", async () => {
    const f = await setup();
    f.miner.submitFunding.mockRejectedValueOnce(new MinerRejection("refused"));
    f.miner.seen.mockRejectedValueOnce(new Error("status unavailable"));
    expect((await submitFunding(owner, f.vault.id, deposit(), 50_000n, f.deps)).submission).toBe("uncertain");
    expect(((await f.row())!.vault as PublicVault).funding).toBeDefined();
  });

  it("a first request refused as a duplicate can't clear an intent while a retry's POST is in flight", async () => {
    const f = await setup();
    const raw = deposit();
    let release!: () => void;
    let retryStarted!: () => void;
    const started = new Promise<void>((r) => (retryStarted = r));
    let retry: Promise<unknown> | undefined;
    f.miner.seen.mockResolvedValue(false); // MARA's status lags behind its acceptance
    f.miner.submitFunding
      .mockImplementationOnce(async () => {
        // A resend from another tab starts while this first POST is in flight...
        retry = submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
        await started;
        // ...and this first POST is then refused as a duplicate.
        throw new MinerRejection("txn-already-known");
      })
      .mockImplementationOnce(async (hexTx: string) => {
        retryStarted();
        await new Promise<void>((r) => (release = r));
        return { status: "success", message: transactionId(hexTx) };
      });
    const first = await submitFunding(owner, f.vault.id, raw, 50_000n, f.deps);
    expect(first.submission).toBe("uncertain");
    expect(((await f.row())!.vault as PublicVault).funding?.txid).toBe(transactionId(raw));
    release();
    expect(await retry).toMatchObject({ submission: "submitted" });
    expect((await f.row())!.fundingRawTxHex).toBe(raw);
  });
});

describe("Slipstream deposit transport", () => {
  const env = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, { QSB_NETWORK: "mainnet", QSB_MAINNET_ENABLED: "true", QSB_EXACT_SUBMIT_ENABLED: "true" });
  });
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });
  const miner = () => new Slipstream("https://slipstream.mara.com", async () => undefined);
  const respond = (status: number, body: unknown) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  it("posts the exact bytes and checks the returned txid", async () => {
    const raw = deposit();
    const fetch = respond(200, { status: "success", message: transactionId(raw) });
    await miner().submitFunding(raw, issueExactSubmitPermit(raw));
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://slipstream.mara.com/api/transactions");
    expect(JSON.parse(String(init!.body))).toEqual({ tx_hex: raw });
  });

  it("sends the POST with the credential resolved beforehand, without reading the secret again", async () => {
    const raw = deposit();
    let reads = 0;
    const miner = new Slipstream("https://slipstream.mara.com", async () => {
      if (reads++) throw new Error("secret unavailable");
      return "Bearer placeholder";
    });
    const credential = await miner.credential();
    const fetch = respond(200, { status: "success", message: transactionId(raw) });
    await miner.submitFunding(raw, issueExactSubmitPermit(raw), credential);
    expect(reads).toBe(1);
    expect(new Headers(fetch.mock.calls[0][1]!.headers).get("authorization")).toBe("Bearer placeholder");
  });

  it("sends MARA's client code in the submission body only, never as a header or on reads", async () => {
    const raw = deposit();
    const miner = new Slipstream("https://slipstream.mara.com", async () => ({ clientCode: "PLACEHOLDER-CODE" }));
    const credential = await miner.credential();
    expect(JSON.stringify({ credential })).not.toContain("PLACEHOLDER");
    expect(inspect(credential, { showHidden: true })).not.toContain("PLACEHOLDER");
    const post = respond(200, { status: "success", message: transactionId(raw) });
    await miner.submitFunding(raw, issueExactSubmitPermit(raw), credential);
    const [, init] = post.mock.calls[0];
    expect(JSON.parse(String(init!.body))).toEqual({ client_code: "PLACEHOLDER-CODE", tx_hex: raw });
    expect(new Headers(init!.headers).get("authorization")).toBeNull();
    vi.restoreAllMocks();
    const read = respond(200, { is_success: true, submission_type: "tx_submission" });
    await miner.status(transactionId(raw), credential);
    await expect(miner.rates()).rejects.toThrow(); // this canned body isn't a rates answer
    expect(read).toHaveBeenCalledTimes(2);
    for (const [url, readInit] of read.mock.calls) {
      expect(String(url)).not.toContain("PLACEHOLDER");
      expect(readInit?.body).toBeUndefined();
      // No header of any name carries the code.
      expect([...new Headers(readInit?.headers).values()].join(" ")).not.toContain("PLACEHOLDER");
    }
    // A client code is never resolved for another origin.
    await expect(new Slipstream("https://miner.example", async () => ({ clientCode: "PLACEHOLDER-CODE" })).credential())
      .rejects.toThrow("destination is invalid");
  });

  it("sends both fields where each belongs, and a withdrawal carries the code too", async () => {
    const raw = deposit();
    const miner = new Slipstream("https://slipstream.mara.com", async () => ({
      authorization: "Bearer placeholder",
      clientCode: "PLACEHOLDER-CODE",
    }));
    const post = respond(200, { status: "success", message: transactionId(raw) });
    await miner.submit(raw, issueExactSubmitPermit(raw), await miner.credential());
    const [, init] = post.mock.calls[0];
    expect(JSON.parse(String(init!.body))).toEqual({ client_code: "PLACEHOLDER-CODE", tx_hex: raw });
    const headers = new Headers(init!.headers);
    expect(headers.get("authorization")).toBe("Bearer placeholder");
    expect([...headers.values()].join(" ")).not.toContain("PLACEHOLDER-CODE");
  });

  it("keeps the body exactly {tx_hex} without a client code", async () => {
    const raw = deposit();
    const miner = new Slipstream("https://slipstream.mara.com", async () => ({ authorization: "Bearer placeholder" }));
    const post = respond(200, { status: "success", message: transactionId(raw) });
    await miner.submitFunding(raw, issueExactSubmitPermit(raw), await miner.credential());
    expect(String(post.mock.calls[0][1]!.body)).toBe(JSON.stringify({ tx_hex: raw }));
  });

  it("redacts the credential from the miner's error text before it's stored or shown", async () => {
    const raw = deposit();
    const miner = new Slipstream("https://slipstream.mara.com", async () => ({
      authorization: "Bearer placeholder",
      clientCode: "PLACEHOLDER-CODE",
    }));
    respond(400, { status: "error", message: "bad client_code PLACEHOLDER-CODE with Bearer placeholder" });
    const error = await miner.submitFunding(raw, issueExactSubmitPermit(raw), await miner.credential()).catch((e) => e);
    expect(error).toBeInstanceOf(MinerRejection);
    expect(error.message).toBe("bad client_code [redacted] with [redacted]");
  });

  it("redacts only what a request sent, so a read's error text stays intact", async () => {
    // Reads never send the client code, so their error text keeps it, even at full length.
    const miner = new Slipstream("https://slipstream.mara.com", async () => ({ clientCode: "Transaction" }));
    const credential = await miner.credential();
    respond(400, { is_success: false, message: "Transaction not found" });
    const readError = await miner.status("00".repeat(32), credential).catch((e) => e);
    expect(readError.detail).toBe("Transaction not found");
    respond(400, { is_success: false, message: "Transaction not found" });
    expect(await miner.seen("00".repeat(32), credential)).toBe(false);
    // A submission redacts what it sent, however short, since its refusal text is stored and shown.
    const short = new Slipstream("https://slipstream.mara.com", async () => ({ clientCode: "abc" }));
    const shortRaw = deposit();
    respond(400, { status: "error", message: "unknown client code abc" });
    const refusal = await short.submitFunding(shortRaw, issueExactSubmitPermit(shortRaw), await short.credential()).catch((e) => e);
    expect(refusal).toBeInstanceOf(MinerRejection);
    expect(refusal.message).toBe("unknown client code [redacted]");
    // The same for a short Authorization value, which reads do send.
    const header = new Slipstream("https://slipstream.mara.com", async () => ({ authorization: "n" }));
    respond(400, { is_success: false, message: "Transaction not found" });
    expect(await header.seen("00".repeat(32), await header.credential())).toBe(false);
    // A value inside another leaves no fragment of the longer one.
    const nested = new Slipstream("https://slipstream.mara.com", async () => ({
      authorization: "PLACEHOLDER-CODE-LONGER",
      clientCode: "PLACEHOLDER-CODE",
    }));
    const raw = deposit();
    respond(400, { status: "error", message: "rejected PLACEHOLDER-CODE-LONGER" });
    const error = await nested.submitFunding(raw, issueExactSubmitPermit(raw), await nested.credential()).catch((e) => e);
    expect(error.message).toBe("rejected [redacted]");
  });

  it("keeps the credential opaque and bound to its origin", async () => {
    const credential = await credentialFor("Bearer placeholder");
    expect(JSON.stringify({ credential })).not.toContain("placeholder");
    expect(inspect(credential, { showHidden: true })).not.toContain("placeholder");
    expect(Object.keys(credential)).toEqual([]);
    expect(JSON.stringify({ ...credential })).toBe("{}");
    expect(() => new MinerCredential(Symbol("MinerCredential") as never, "https://slipstream.mara.com", { authorization: "x" })).toThrow(TypeError);
    const fetch = respond(200, {});
    await expect(new Slipstream("https://miner.example", async () => undefined).status("ab".repeat(32), credential))
      .rejects.toThrow("destination is invalid");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never sends a credential to another miner origin", async () => {
    const fetch = respond(200, {});
    // Any origin but Slipstream mainnet refuses before any HTTP, whether the credential is read then or passed in.
    const custom = new Slipstream("https://miner.example", async () => "Bearer placeholder");
    await expect(custom.status("ab".repeat(32))).rejects.toThrow("destination is invalid");
    await expect(custom.rates()).rejects.toThrow("destination is invalid");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps a 400 refusal to MinerRejection with MARA's message", async () => {
    const raw = deposit();
    respond(400, { status: "error", message: "min relay fee not met" });
    await expect(miner().submitFunding(raw, issueExactSubmitPermit(raw))).rejects.toThrow(new MinerRejection("min relay fee not met"));
  });

  it("doesn't treat a 400 without status \"error\" as a refusal", async () => {
    const raw = deposit();
    respond(400, { is_success: false, message: "unexpected" });
    const error = await miner().submitFunding(raw, issueExactSubmitPermit(raw)).catch((e) => e);
    expect(error).toBeInstanceOf(MinerHttpError);
    expect(error).not.toBeInstanceOf(MinerRejection);
  });

  it("leaves other failures unknown", async () => {
    const raw = deposit();
    respond(502, { message: "bad gateway" });
    const error = await miner().submitFunding(raw, issueExactSubmitPermit(raw)).catch((e) => e);
    expect(error).toBeInstanceOf(MinerHttpError);
    expect(error).not.toBeInstanceOf(MinerRejection);
  });

  it("needs a live permit for the exact bytes, and both switches", async () => {
    const raw = deposit();
    const fetch = respond(200, { status: "success", message: transactionId(raw) });
    await expect(miner().submitFunding(raw, { rawHash: "x" })).rejects.toThrow("ExactSubmitPermitRequired");
    await expect(miner().submitFunding(deposit(50_000n, scriptHex, 3), issueExactSubmitPermit(raw))).rejects.toThrow("ExactSubmitBytesChanged");
    process.env.QSB_EXACT_SUBMIT_ENABLED = "false";
    await expect(miner().submitFunding(raw, issueExactSubmitPermit(raw))).rejects.toThrow("ExactSubmitDisabled");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads MARA's pending-submission answer as seen and unconfirmed", async () => {
    // The shape MARA returned on 2026-09-27 for a Slipstream transaction it held but hadn't mined.
    respond(200, { is_success: true, submission_type: "tx_submission", support_email: "foundation@mara.com" });
    const id = "ab".repeat(32);
    expect(await miner().seen(id)).toBe(true);
    expect(await miner().status(id)).toMatchObject({ transaction: { txid: id, status: { confirmed: false } }, pending: true });
  });

  it("still validates a full status answer", async () => {
    const id = "cd".repeat(32);
    respond(200, { message: "Transaction confirmed in block 1", transaction: { txid: id, status: { confirmed: true } } });
    expect(await miner().status(id)).toMatchObject({ transaction: { txid: id, status: { confirmed: true } } });
    respond(200, { message: "x", transaction: { txid: "ef".repeat(32), status: { confirmed: true } } });
    await expect(miner().status(id)).rejects.toThrow("hash mismatch");
    respond(200, { is_success: false, message: "?" });
    await expect(miner().status(id)).rejects.toThrow();
  });

  it("accepts only the observed pending acknowledgement, without transaction details", async () => {
    const id = "ab".repeat(32);
    const pending = { is_success: true, submission_type: "tx_submission" };
    // Any other acknowledgement type fails closed rather than counting as seen.
    for (const submission_type of ["other", ""]) {
      respond(200, { ...pending, submission_type });
      await expect(miner().seen(id)).rejects.toThrow();
    }
    respond(200, { ...pending, transaction: null });
    await expect(miner().seen(id)).rejects.toThrow();
    // With transaction details present, the full answer is validated as before.
    respond(200, { ...pending, transaction: { txid: "ef".repeat(32), status: { confirmed: false } } });
    await expect(miner().status(id)).rejects.toThrow("hash mismatch");
    respond(200, { ...pending, transaction: { txid: id, status: { confirmed: true } } });
    const full = await miner().status(id);
    expect(full).toMatchObject({ transaction: { txid: id, status: { confirmed: true } } });
    expect(full).not.toHaveProperty("pending");
  });

  it("reads MARA's 'Transaction not found' as unseen", async () => {
    respond(400, { is_success: false, message: "Transaction not found" });
    expect(await miner().seen("00".repeat(32))).toBe(false);
  });
});

describe("miner secret", () => {
  it("accepts a client code, an Authorization value or both, and nothing else", () => {
    expect(parseMinerSecret('{"client_code":"PLACEHOLDER-CODE"}')).toEqual({ authorization: undefined, clientCode: "PLACEHOLDER-CODE" });
    expect(parseMinerSecret('{"authorization":"Bearer placeholder"}')).toEqual({ authorization: "Bearer placeholder", clientCode: undefined });
    expect(parseMinerSecret('{"authorization":"a","client_code":"b"}')).toEqual({ authorization: "a", clientCode: "b" });
    for (const bad of ["{}", '{"client_code":""}', '{"client_code":"has space"}', '{"clientCode":"x"}',
      '{"client_code":"x","other":1}', '{"authorization":"\\u0001"}', "not json", "", "{\"client_code\": \"PLACEHOLDER"])
      expect(() => parseMinerSecret(bad), bad).toThrow(/^InvalidConfiguration$/);
  });
});

describe("chain lookup errors", () => {
  // The funding status fallback trusts only a definitive 404, never a provider failure.
  const read = (status: number, path = "/tx/" + "00".repeat(32) + "/status") =>
    (new Esplora("https://chain.test", async (url) =>
      String(url).endsWith("/block-height/0") && path !== "/block-height/0"
        ? new Response("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f")
        : new Response("", { status })) as unknown as {
      read(path: string): Promise<string>;
    }).read(path);
  it("raises ChainNotFound for a 404 from the transaction lookup", async () => {
    await expect(read(404)).rejects.toBeInstanceOf(ChainNotFound);
    await expect(read(404, "/tx/" + "ab".repeat(32) + "/hex")).rejects.toBeInstanceOf(ChainNotFound);
  });
  for (const path of ["/block-height/0", "/block-height/840000", "/blocks/tip/height", "/tx/" + "ab".repeat(32) + "/outspend/0"])
    it(`raises a plain ChainError for a 404 from ${path}`, async () => {
      const error = await read(404, path).catch((e) => e);
      expect(error).toBeInstanceOf(ChainError);
      expect(error).not.toBeInstanceOf(ChainNotFound);
    });
  for (const status of [429, 500, 503])
    it(`raises a plain ChainError for ${status}`, async () => {
      const error = await read(status).catch((e) => e);
      expect(error).toBeInstanceOf(ChainError);
      expect(error).not.toBeInstanceOf(ChainNotFound);
    });
});

describe("deposit routes", () => {
  // A seeded session stands in for sign-in, so no wallet signature is needed.
  const token = "A".repeat(43);
  async function app(chainStatus?: () => Promise<unknown>, chainRaw?: () => Promise<unknown>) {
    const f = await setup();
    await f.store.put({
      pk: `SESSION#${createHash("sha256").update(token).digest("hex")}`,
      sk: "AUTH",
      version: 0,
      owner,
      network: "mainnet",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const chain = new Esplora("https://chain.test", async () => new Response("", { status: 500 }));
    if (chainStatus) vi.spyOn(chain, "status").mockImplementation(chainStatus as never);
    if (chainRaw) vi.spyOn(chain, "raw").mockImplementation(chainRaw as never);
    const miner = new Slipstream("https://slipstream.mara.com", async () => undefined);
    const submit = vi.spyOn(miner, "submitFunding").mockImplementation(async (raw: string) => ({ status: "success" as const, message: transactionId(raw) }));
    const seen = vi.spyOn(miner, "seen").mockResolvedValue(false);
    const server = createApp(f.store, { chain, miner, enabled: true, exactSubmit: true });
    const call = (path: string, body?: unknown) =>
      server.request(new Request("http://localhost/api" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
    return { ...f, call, submit, seen };
  }

  it.each(["fund/signed", "funding"])("protects bytes exported by %s from an in-flight fresh rejection", async (endpoint) => {
    const missing = () => Promise.reject(new ChainNotFound("Transaction not found"));
    const f = await app(missing, missing);
    const raw = deposit();
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(r => started = r);
    f.submit.mockImplementationOnce(async () => {
      started();
      await new Promise<void>(r => release = r);
      throw new MinerRejection("min relay fee not met");
    });
    const first = f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    await ready;
    const exported = await f.call(`/vaults/${f.vault.id}/${endpoint}`);
    expect(exported.status).toBe(200);
    expect(await exported.json()).toMatchObject(endpoint === "funding" ? { previousTxHex: raw } : { rawTxHex: raw });
    release();
    expect(await (await first).json()).toMatchObject({ submission: "uncertain" });
    expect((await f.row())!.fundingRawTxHex).toBe(raw);
    expect((await f.row())!.fundingExportedAt).toEqual(expect.any(String));
    const second = await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: deposit(50_000n, scriptHex, 3), amount: "50000", costAccepted: true });
    expect(second.status).toBe(409);
    expect(f.submit).toHaveBeenCalledTimes(1);
    f.submit.mockRejectedValueOnce(new MinerRejection("min relay fee not met"));
    expect(await (await f.call(`/vaults/${f.vault.id}/fund/resubmit`, {})).json()).toMatchObject({ submission: "uncertain" });
    expect((await f.row())!.fundingRawTxHex).toBe(raw);
  });

  it.each(["fund/signed", "funding"])("does not export stale bytes from %s if cleanup wins the write race", async (endpoint) => {
    const missing = () => Promise.reject(new ChainNotFound("Transaction not found"));
    const f = await app(missing, missing);
    const raw = deposit();
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(r => started = r);
    f.submit.mockImplementationOnce(async () => {
      started();
      await new Promise<void>(r => release = r);
      throw new MinerRejection("min relay fee not met");
    });
    const first = f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    await ready;
    const atomicPut = f.store.atomicPut.bind(f.store);
    vi.spyOn(f.store, "atomicPut").mockImplementation(async (writes) => {
      if (writes[0]?.row.fundingExportedAt) {
        release();
        await first;
      }
      return atomicPut(writes);
    });
    const exported = await f.call(`/vaults/${f.vault.id}/${endpoint}`);
    expect(exported.status).toBe(endpoint === "fund/signed" ? 404 : 409);
    expect(await exported.text()).not.toContain(raw);
    expect((await f.row())!.fundingRawTxHex).toBeUndefined();
  });

  it.each(["fund/signed", "funding"])("retries a harmless concurrent write when exporting through %s", async (endpoint) => {
    const missing = () => Promise.reject(new ChainNotFound("Transaction not found"));
    const f = await app(missing, missing);
    const raw = deposit();
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    const put = f.store.put.bind(f.store);
    const atomicPut = f.store.atomicPut.bind(f.store);
    let exports = 0;
    vi.spyOn(f.store, "atomicPut").mockImplementation(async (writes) => {
      if (writes[0]?.row.fundingExportedAt && ++exports === 1) {
        const current = (await f.row())!;
        await put({ ...current, version: current.version + 1, concurrentNote: "preserved" }, current.version);
      }
      return atomicPut(writes);
    });
    const response = await f.call(`/vaults/${f.vault.id}/${endpoint}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(endpoint === "funding" ? { previousTxHex: raw } : { rawTxHex: raw });
    expect(exports).toBe(2);
    expect((await f.row())!.concurrentNote).toBe("preserved");
  });

  it("bounds export conflicts and never retries a non-conflict storage error", async () => {
    const f = await app();
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true });
    // The export writes with atomicPut, fenced by the script's reservation.
    const put = vi.spyOn(f.store, "atomicPut").mockRejectedValue(new Conflict());
    expect((await f.call(`/vaults/${f.vault.id}/fund/signed`)).status).toBe(409);
    expect(put).toHaveBeenCalledTimes(5);
    put.mockClear().mockRejectedValue(new ChainError("storage unavailable"));
    const response = await f.call(`/vaults/${f.vault.id}/fund/signed`);
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(deposit());
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("rejects a fallback if the funding intent changed during the chain lookup", async () => {
    const replacement = deposit(50_000n, scriptHex, 3);
    const f = await app(async () => {
      const row = (await f.row())!;
      const vault = row.vault as PublicVault;
      await f.store.put({ ...row, version: row.version + 1,
        fundingRawTxHex: replacement,
        vault: { ...vault, funding: { ...vault.funding!, txid: transactionId(replacement) } },
      }, row.version);
      throw new ChainNotFound("Transaction not found");
    });
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true });
    const response = await f.call(`/vaults/${f.vault.id}/funding`);
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(replacement);
    expect((await f.row())!.fundingExportedAt).toBeUndefined();
  });

  it("submits a signed deposit through POST /fund/submit", async () => {
    const f = await app();
    const raw = deposit();
    const response = await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ submission: "submitted", vault: { status: "submitted" } });
    expect(f.submit).toHaveBeenCalledWith(raw, expect.anything(), expect.any(MinerCredential));
  });

  it("resends the stored bytes through POST /fund/resubmit, and refuses without them", async () => {
    const f = await app();
    expect((await f.call(`/vaults/${f.vault.id}/fund/resubmit`, {})).status).toBe(409);
    const raw = deposit();
    f.submit.mockRejectedValueOnce(new Error("timeout"));
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    const response = await f.call(`/vaults/${f.vault.id}/fund/resubmit`, {});
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ submission: "submitted" });
    expect(f.submit).toHaveBeenLastCalledWith(raw, expect.anything(), expect.any(MinerCredential));
  });

  it("GET /fund/signed returns the stored bytes with no chain lookup, and only while deposits are on", async () => {
    // app()'s chain API answers 500 to everything, so any lookup would fail.
    const f = await app();
    expect((await f.call(`/vaults/${f.vault.id}/fund/signed`)).status).toBe(404);
    const raw = deposit();
    f.submit.mockRejectedValueOnce(new Error("timeout"));
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    const response = await f.call(`/vaults/${f.vault.id}/fund/signed`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rawTxHex: raw, txid: transactionId(raw), status: "submitted", submission: "uncertain" });
    const off = createApp(f.store, { enabled: true, exactSubmit: false });
    const token = "A".repeat(43);
    const disabled = await off.request(new Request(`http://localhost/api/vaults/${f.vault.id}/fund/signed`, { headers: { authorization: "Bearer " + token } }));
    expect(disabled.status).toBe(503);
  });

  it("GET /vaults lists only Slipstream deposits the server can resend", async () => {
    const f = await app();
    const list = async () => (await (await f.call("/vaults")).json()) as { vaults: PublicVault[]; resendable: string[] };
    expect((await list()).resendable).toEqual([]);
    f.submit.mockRejectedValueOnce(new Error("timeout"));
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true });
    expect((await list()).resendable).toEqual([f.vault.id]);
    // A deposit recorded without stored bytes (the legacy path) isn't resendable.
    const current = (await f.row())!;
    const { fundingRawTxHex: _drop, ...legacy } = current;
    await f.store.put({ ...legacy, version: current.version + 1 }, current.version);
    expect((await list()).resendable).toEqual([]);
  });

  it("GET /funding falls back to the stored bytes only on a 404, without changing status", async () => {
    const notFound = () => Promise.reject(new ChainNotFound("Chain lookup failed (404). Retry before signing."));
    // A transaction the status lookup didn't find isn't looked up a second time for its bytes.
    const lookup = vi.fn(notFound);
    const f = await app(notFound, lookup);
    const raw = deposit();
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    lookup.mockClear();
    const current = (await f.row())!;
    await f.store.put({ ...current, version: current.version + 1, vault: { ...(current.vault as PublicVault), status: "confirmed" } }, current.version);
    const response = await f.call(`/vaults/${f.vault.id}/funding`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: { confirmed: false }, previousTxHex: raw, submission: "submitted", vault: { status: "confirmed" } });
    expect(lookup).not.toHaveBeenCalled();
    expect(((await f.row())!.vault as PublicVault).status).toBe("confirmed");
  });

  it("GET /funding falls back to the stored bytes when only the lookup of the bytes answers 404", async () => {
    const f = await app(async () => ({ confirmed: false, confirmations: 0 }),
      () => Promise.reject(new ChainNotFound("Chain lookup failed (404). Retry before signing.")));
    const raw = deposit();
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: raw, amount: "50000", costAccepted: true });
    const response = await f.call(`/vaults/${f.vault.id}/funding`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: { confirmed: false }, previousTxHex: raw, vault: { status: "submitted" } });
  });

  it("GET /funding propagates a provider failure and leaves the status alone", async () => {
    const failing = () => Promise.reject(new ChainError("Chain lookup failed (500). Retry before signing."));
    const f = await app(failing, failing);
    await f.call(`/vaults/${f.vault.id}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true });
    const current = (await f.row())!;
    await f.store.put({ ...current, version: current.version + 1, vault: { ...(current.vault as PublicVault), status: "confirmed" } }, current.version);
    expect((await f.call(`/vaults/${f.vault.id}/funding`)).status).toBe(409);
    expect(((await f.row())!.vault as PublicVault).status).toBe("confirmed");
  });
});
