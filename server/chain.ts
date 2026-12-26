import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { z } from "zod";
import { outputScript } from "../src/lib/transactions";
import {
  outpoint,
  txid,
  withdrawalSchema,
  withdrawalInputs,
  withdrawalInputValue,
  type Withdrawal,
} from "../src/lib/model";

import { NETWORK_ID, NETWORK_CONFIG } from "../src/lib/network";
import { chainBases } from "./network";
import { withApiErrorCode, type ApiErrorCode } from "./api-errors";

const statusSchema = z.object({
  confirmed: z.boolean(),
  block_height: z.number().int().nonnegative().optional(),
  block_hash: txid.optional(),
});
/**
 * `code` is the API error code app.onError returns with the message. `refusal` is a provider's
 * error response, other than a 404 for a transaction it doesn't know.
 */
export class ChainError extends Error {
  constructor(message?: string, readonly code: ApiErrorCode = "chain_error", readonly refusal?: Response) {
    super(message);
  }
}
/** A 404 from the transaction lookup itself: the chain API doesn't know this transaction (yet). */
export class ChainNotFound extends ChainError {
  constructor(message?: string) {
    super(message, "chain_transaction_not_found");
  }
}
/** The lookup that identifies the network. */
const GENESIS_PATH = "/block-height/0";
// Only these lookups can mean "unknown transaction". A 404 from the network check, a block
// height or anything else is a provider failure, not evidence about the transaction.
const transactionLookup = /^\/tx\/[0-9a-f]{64}\/(?:hex|status)$/i;
/** Parse a provider's answer. A malformed one keeps its error and reports chain_error. */
const answer = <T>(parse: () => T): T => withApiErrorCode("chain_error", parse);
/** How long a provider's passed network check is reused. Its address never changes in a process. */
const NETWORK_CHECK_REUSE_MS = 10 * 60_000;
/** How long one provider can take before the next is asked too. */
const FAILOVER_AFTER_MS = 3000;
/** The waits before asking a rate-limited (429) provider again, when it names none. */
const RATE_LIMIT_WAITS_MS = [500, 1500];
/** The longest wait a provider can ask for (`Retry-After`) and still be asked again. */
const RATE_LIMIT_MAX_WAIT_MS = 5000;
/** Milliseconds to wait before asking again after `retry` earlier retries, or undefined to give up. */
function rateLimitWait(response: Response, retry: number): number | undefined {
  const wait = RATE_LIMIT_WAITS_MS[retry];
  if (wait === undefined) return undefined;
  const asked = response.headers.get("retry-after");
  if (asked === null) return wait;
  const ms = /^\d+$/.test(asked.trim()) ? Number(asked) * 1000 : Date.parse(asked) - Date.now();
  if (Number.isNaN(ms)) return wait;
  return ms > RATE_LIMIT_MAX_WAIT_MS ? undefined : Math.max(ms, wait);
}
/** Resolves after `ms`, or as soon as `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
/**
 * A signal that aborts after `ms` or with `outer`. Its own timer and listener hold it: a signal
 * from AbortSignal.any or AbortSignal.timeout can be garbage-collected while a body is being read,
 * and then never aborts it.
 */
function deadline(ms: number, outer?: AbortSignal) {
  const controller = new AbortController();
  const end = () => controller.abort(outer?.reason);
  const timer = setTimeout(() => controller.abort(new DOMException("Chain lookup timed out.", "TimeoutError")), ms);
  outer?.addEventListener("abort", end);
  if (outer?.aborted) end();
  return {
    signal: controller.signal,
    /** Ends whatever still runs with it. */
    finish: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", end);
      controller.abort();
    },
  };
}
/** `work`, or `signal`'s reason as soon as it aborts, even if the work doesn't notice. */
function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return withApiErrorCode("chain_unavailable", () => new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort);
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  }));
}
type Provider = { base: string; networkCheckedAt?: number };
/** Whether the provider passed a network check that can still be reused. */
function networkChecked({ networkCheckedAt }: Provider) {
  const age = networkCheckedAt === undefined ? Infinity : Date.now() - networkCheckedAt;
  return age >= 0 && age < NETWORK_CHECK_REUSE_MS;
}
export class Esplora {
  private providers: Provider[];
  /** The provider to ask first: the one that answered last, or the next one after a failed lookup. */
  private current = 0;
  constructor(
    bases: string | readonly string[] = chainBases,
    private request: typeof fetch = fetch,
  ) {
    this.providers = [bases].flat().map((base) => ({ base }));
  }
  /**
   * One lookup. The next provider is asked too once one fails, refuses, serves another network or
   * takes three seconds, and the first answer wins; the slower one can still give it. An unknown
   * transaction is an answer. Lookups that belong together can get different providers' views, like
   * one provider's view changing between them. Whether an input is confirmed and unspent, before paid work
   * starts, is checked with every provider (`readEach`). `signal` can end the lookup sooner than its own 15
   * seconds, which cover every request and wait.
   */
  private async read(path: string, signal?: AbortSignal) {
    const time = deadline(15000, signal);
    const first = this.current;
    const timers: ReturnType<typeof setTimeout>[] = [];
    try {
      return await new Promise<string>((resolve, reject) => {
        let started = 0, failed = 0;
        let failure: unknown;
        const startNext = () => {
          // The first is started even when the time is already up: its rejection ends the lookup.
          if (started === this.providers.length || (started > 0 && time.signal.aborted)) return;
          const index = (first + started++) % this.providers.length;
          let followed = false;
          const follow = () => {
            if (!followed) startNext();
            followed = true;
          };
          timers.push(setTimeout(follow, FAILOVER_AFTER_MS));
          this.persist(this.providers[index]!, path, time.signal, follow).then(
            (text) => {
              this.current = index;
              resolve(text);
            },
            (error: unknown) => {
              if (error instanceof ChainNotFound) {
                this.current = index;
                return reject(error);
              }
              // A failure that can pass is the one to report: callers retry it.
              if (failure === undefined || (failure instanceof ChainError && failure.code !== "chain_unavailable")) failure = error;
              if (++failed < started) return;
              this.current = (first + 1) % this.providers.length;
              reject(failure);
            },
          );
        };
        startNext();
      });
    } finally {
      timers.forEach(clearTimeout);
      time.finish();
    }
  }
  /**
   * Every provider's answer to `path`, asked together, for a fact one provider alone must not
   * settle. An unknown transaction is `null`. Any other failure fails the lookup, so a caller
   * retries rather than act on one provider's word. Same 15-second bound as `read`.
   */
  private async readEach(path: string, signal?: AbortSignal) {
    const time = deadline(15000, signal);
    try {
      return await Promise.all(this.providers.map((provider) =>
        this.persist(provider, path, time.signal, () => {}).catch((error: unknown) => {
          if (error instanceof ChainNotFound) return null;
          throw error;
        })));
    } finally {
      time.finish();
    }
  }
  /** One provider's answer, asked again up to twice if it answers 429. `failing` is called at each failure. */
  private async persist(provider: Provider, path: string, signal: AbortSignal, failing: () => void) {
    for (let retry = 0; ; retry++) {
      try {
        return await unlessAborted(signal, this.ask(provider, path, signal));
      } catch (error) {
        // Another provider answered, or the caller gave up: not this provider's failure.
        if (error instanceof ChainNotFound || (signal.aborted && signal.reason?.name === "AbortError")) throw error;
        const { code, refusal } = error instanceof ChainError ? error : { code: "chain_unavailable", refusal: undefined };
        // No path: it names a transaction or an address.
        console.warn(JSON.stringify({ chainProvider: code, host: new URL(provider.base).host, httpStatus: refusal?.status ?? null }));
        failing();
        const wait = refusal?.status === 429 ? rateLimitWait(refusal, retry) : undefined;
        if (wait === undefined) throw error;
        await pause(wait, signal);
        if (signal.aborted) throw error;
      }
    }
  }
  /** One provider's answer to `path`, once it is known to serve this network. */
  private async ask(provider: Provider, path: string, signal: AbortSignal) {
    if (!networkChecked(provider)) {
      provider.networkCheckedAt = undefined;
      const genesis = await this.fetchText(provider, GENESIS_PATH, signal);
      if (genesis.trim() !== NETWORK_CONFIG.genesisHash)
        throw new ChainError(
          `Chain provider is not Bitcoin ${NETWORK_ID}. Signing and submission are blocked.`,
        );
      provider.networkCheckedAt = Date.now();
      if (path === GENESIS_PATH) return genesis;
    }
    return this.fetchText(provider, path, signal);
  }
  private async fetchText(provider: Provider, path: string, signal: AbortSignal) {
    // A request that fails before a response (DNS, refused, timeout) keeps its error and
    // reports chain_unavailable, like an error status.
    const r = await withApiErrorCode("chain_unavailable", () =>
      this.request(`${provider.base}${path}`, { redirect: "error", signal }),
    );
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      const message = `Chain lookup failed (${r.status}). Retry before signing.`;
      throw r.status === 404 && transactionLookup.test(path)
        ? new ChainNotFound(message)
        : new ChainError(message, "chain_unavailable", r);
    }
    const text = await withApiErrorCode("chain_unavailable", () => r.text());
    if (text.length > 8000000)
      throw new ChainError("Chain response exceeds limit.");
    return text;
  }
  /** Checks that a provider answers and serves this network. Only a passed check is reused. */
  async assertNetwork(signal?: AbortSignal) {
    if (!networkChecked(this.providers[this.current]!)) await this.read(GENESIS_PATH, signal);
  }
  async raw(id: string) {
    await this.assertNetwork();
    txid.parse(id);
    const raw = (await this.read(`/tx/${id}/hex`)).trim();
    const tx = answer(() =>
      btc.Transaction.fromRaw(hex.decode(raw), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      }),
    );
    if (tx.id !== id.toLowerCase())
      throw new ChainError("Previous transaction hash mismatch.");
    return { tx, raw };
  }
  async status(id: string) {
    await this.assertNetwork();
    txid.parse(id);
    const text = await this.read(`/tx/${id}/status`);
    const s = answer(() => statusSchema.parse(JSON.parse(text)));
    if (!s.confirmed) return { confirmed: false, confirmations: 0 };
    if (s.block_height === undefined || !s.block_hash)
      throw new ChainError("Incomplete block status.");
    const canonical = (
      await this.read(`/block-height/${s.block_height}`)
    ).trim();
    if (canonical !== s.block_hash)
      return { confirmed: false, confirmations: 0 };
    const tip = Number((await this.read("/blocks/tip/height")).trim());
    if (!Number.isSafeInteger(tip) || tip < s.block_height)
      throw new ChainError("Inconsistent chain tip.");
    return {
      confirmed: true,
      confirmations: tip - s.block_height + 1,
      blockHash: s.block_hash,
      blockHeight: s.block_height,
    };
  }
  /**
   * Whether every provider reports the transaction confirmed in this block. For a fact that would
   * start paid work: one provider alone can't make an input look confirmed.
   */
  private async confirmedEverywhere(id: string, hash: string) {
    if (this.providers.length < 2) return true;
    return (await this.readEach(`/tx/${id}/status`)).every((text) => {
      if (text === null) return false;
      const s = answer(() => statusSchema.parse(JSON.parse(text)));
      return s.confirmed && s.block_hash === hash;
    });
  }
  /** Follow the funding outpoint because a valid legacy scriptSig mutation changes txid. */
  async withdrawalInclusion(manifest: Withdrawal) {
    const approved = withdrawalSchema.parse(manifest);
    await this.assertNetwork();
    const text = await this.read(
      `/tx/${approved.funding.txid}/outspend/${approved.funding.vout}`,
    );
    const spent = answer(() =>
      z
        .discriminatedUnion("spent", [
          z.object({ spent: z.literal(false) }),
          z.object({
            spent: z.literal(true),
            txid,
            vin: z.number().int().min(0).max(0xffffffff),
          }),
        ])
        .parse(JSON.parse(text)),
    );
    if (!spent.spent)
      return {
        confirmed: false,
        confirmations: 0,
        outpointMatched: false,
        outputMatched: false,
      };
    // raw() binds the response bytes to the provider's actual spender txid.
    const { tx } = await this.raw(spent.txid);
    const approvedInputs = withdrawalInputs(approved);
    if (tx.inputsLength !== approvedInputs.length || spent.vin >= tx.inputsLength)
      throw new WithdrawalConflict("Withdrawal spender input mismatch.");
    const fundingInput = tx.getInput(spent.vin);
    if (
      !fundingInput.txid ||
      hex.encode(fundingInput.txid) !== approved.funding.txid.toLowerCase() ||
      fundingInput.index !== approved.funding.vout
    )
      throw new WithdrawalConflict("Withdrawal spender input mismatch.");
    const expected = approvedInputs
      .map((point) => `${point.txid.toLowerCase()}:${point.vout}`)
      .sort();
    const actual = approvedInputs
      .map((_, index) => {
        const input = tx.getInput(index);
        return `${input.txid ? hex.encode(input.txid) : ""}:${input.index}`;
      })
      .sort();
    if (
      new Set(expected).size !== expected.length ||
      expected.some((point, index) => point !== actual[index])
    )
      throw new WithdrawalConflict("Withdrawal spender input mismatch.");
    if (tx.outputsLength !== 1)
      throw new WithdrawalConflict("Withdrawal spender output mismatch.");
    const output = tx.getOutput(0);
    if (
      !output.script ||
      hex.encode(output.script) !== approved.outputScript.toLowerCase() ||
      hex.encode(outputScript(approved.destination)) !==
        approved.outputScript.toLowerCase() ||
      output.amount !== BigInt(approved.outputValue) ||
      withdrawalInputValue(approved) - output.amount !== BigInt(approved.fee)
    )
      throw new WithdrawalConflict("Withdrawal spender output mismatch.");
    // Do not accept the outspend endpoint's supplied status: status() separately
    // checks the spender and its canonical block against the current chain tip.
    const status = await this.status(spent.txid);
    return {
      ...status,
      txid: tx.id,
      outpointMatched: true,
      outputMatched: true,
    };
  }
  async unspent(point: z.infer<typeof outpoint>, script: string) {
    outpoint.parse(point);
    const { tx, raw } = await this.raw(point.txid);
    // A vout past the previous transaction's outputs is a missing input.
    const output = withApiErrorCode("input_not_found", () =>
      tx.getOutput(point.vout),
    );
    if (
      output.amount !== BigInt(point.value) ||
      !output.script ||
      hex.encode(output.script) !== script.toLowerCase()
    )
      throw new ChainError(
        "Previous output amount or script mismatch.",
        "input_mismatch",
      );
    const [s, answers] = await Promise.all([
      this.status(point.txid),
      this.readEach(`/tx/${point.txid}/outspend/${point.vout}`),
    ]);
    if (!s.confirmed || !s.blockHash || !(await this.confirmedEverywhere(point.txid, s.blockHash)))
      throw new ChainError(
        "Input is unconfirmed or was reorganized out of the chain.",
        "input_unconfirmed",
      );
    // Every provider must agree: one alone can't make a spent input look unspent, or the reverse.
    const spent = answers.map((text) =>
      text === null ? undefined : answer(() => z.object({ spent: z.boolean() }).parse(JSON.parse(text))).spent);
    if (spent.some((x) => x === undefined || x !== spent[0]))
      throw new ChainError("Chain providers disagree about this input. Retry later.", "chain_unavailable");
    if (spent[0])
      throw new ChainError("Input has already been spent.", "input_spent");
    return { previousTxHex: raw, confirmations: s.confirmations };
  }
  /**
   * Unspent outputs, confirmed or not, that pay the script whose SHA-256 is `scriptHash`: a
   * vault's `scriptHash`, which is what Esplora indexes a bare script by.
   */
  async scriptOutputs(scriptHash: string) {
    await this.assertNetwork();
    txid.parse(scriptHash);
    const text = await this.read(`/scripthash/${scriptHash.toLowerCase()}/utxo`);
    const rows = answer(() =>
      z
        .array(
          z.object({
            txid,
            vout: z.number().int().nonnegative().max(0xffffffff),
            value: z.number().int().nonnegative().max(2100000000000000),
            status: statusSchema,
          }),
        )
        .parse(JSON.parse(text)),
    );
    return rows.map((x) => ({
      txid: x.txid.toLowerCase(),
      vout: x.vout,
      value: String(x.value),
      confirmed: x.status.confirmed,
    }));
  }
  /**
   * Whether any output, confirmed or in the mempool, has ever paid the script whose SHA-256 is
   * `scriptHash`, including outputs spent since. Esplora answers an unseen script with zeros.
   * `signal` bounds both of its reads together.
   */
  async scriptFunded(scriptHash: string, signal?: AbortSignal) {
    await this.assertNetwork(signal);
    txid.parse(scriptHash);
    const text = await this.read(`/scripthash/${scriptHash.toLowerCase()}`, signal);
    const funded = z.object({ funded_txo_count: z.number().int().nonnegative() });
    const stats = answer(() =>
      z.object({ chain_stats: funded, mempool_stats: funded }).parse(JSON.parse(text)),
    );
    return stats.chain_stats.funded_txo_count + stats.mempool_stats.funded_txo_count > 0;
  }
  async paymentUtxos(address: string) {
    await this.assertNetwork();
    outputScript(address); // Configured-network address checksum validation before URL construction.
    const text = await this.read(`/address/${encodeURIComponent(address)}/utxo`);
    const rows = answer(() =>
      z
        .array(
          z.object({
            txid,
            vout: z.number().int().nonnegative(),
            value: z.number().int().nonnegative().max(2100000000000000),
            status: statusSchema,
          }),
        )
        .parse(JSON.parse(text)),
    );
    return rows
      .filter((x) => x.status.confirmed)
      .map((x) => ({ txid: x.txid, vout: x.vout, value: String(x.value) }));
  }
}
export const chain = new Esplora();

/** A known funding spender contradicts the approved withdrawal. */
export class WithdrawalConflict extends ChainError {}
