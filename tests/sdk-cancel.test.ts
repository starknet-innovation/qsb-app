// Withdrawals whose creation got no answer, and what a fee or solver change does to them. The
// service is createApp in-process; nothing here is a real search or a mainnet transaction.
import { hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QsbClient, QsbError, type QsbErrorCode } from "../sdk/index";
import { API, fundedVault, managedProviders, solvedWithdrawal, solve, world } from "./sdk-fixture";
import { retiredFixture, servedFixture } from "./solver-fixture";

vi.mock("../src/lib/releases/registry.generated", async () => {
  const { retiredFixture, servedFixture } = await import("./solver-fixture");
  return { default: [servedFixture, retiredFixture] };
});
vi.mock("../sdk/public-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("./sdk-planner-double");
  return { publicRuntime: () => publicPlannerDouble(actual.publicRuntime()) };
});
beforeEach(() => void vi.stubEnv("SOLVER_RELEASE_ID", servedFixture.id));
afterEach(() => vi.unstubAllEnvs());

type Route = "create" | "cancel";
type Loss = "request" | "answer" | undefined;
/** A funded vault behind a transport that can lose a request before the service gets it, or its answer after. */
async function setup() {
  const lose: Record<Route, Loss> = { create: undefined, cancel: undefined };
  const held: (() => Promise<Response>)[] = [];
  const s = await fundedVault("", {
    wrap: (next) => (async (input, init) => {
      const path = new URL(String(input)).pathname;
      const route = init?.method === "POST" && (path === "/v1/jobs" ? "create" : path.endsWith("/cancel") ? "cancel" : undefined);
      if (!route || !lose[route]) return next(input, init);
      if (lose[route] === "answer") await next(input, init);
      // The same bytes can still reach the service later.
      else held.push(() => next(input, { ...init, signal: undefined }));
      throw new Error("Lost");
    }) as typeof fetch,
  });
  const helper = { txid: s.owner.fundingTxid, vout: 1 };
  const create = (feeRate = "3") =>
    s.client.withdrawals.create({ vaultId: s.vault.id, helper, destination: s.destination, feeRate, costAccepted: true });
  const resume = () => s.client.withdrawals.create({ vaultId: s.vault.id, costAccepted: true });
  const cancel = () => s.client.withdrawals.cancel(s.vault.id);
  const jobs = () => s.w.store.list(`OWNER#${s.owner.address}`, "JOB#");
  const key = `qsb-intent:mainnet:${s.vault.scriptHash}`;
  return { ...s, lose, held, create, resume, cancel, jobs, key };
}
async function code(work: Promise<unknown>, expected: QsbErrorCode) {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(QsbError);
  expect((error as QsbError).code).toBe(expected);
  return error as QsbError;
}

describe("a withdrawal request the service never received", () => {
  it("is replaced at a higher fee after the miner's minimum rises", async () => {
    const s = await setup();
    s.lose.create = "request";
    await code(s.create(), "withdrawal_unconfirmed");
    s.lose.create = undefined;
    s.w.rates.slipstream_rate = 5;
    const below = await code(s.resume(), "fee_below_minimum");
    expect(below.details.minimumFeeRate).toBe(5);
    expect(below.details.feeRate).toBeCloseTo(3, 1);
    await code(s.create("6"), "withdrawal_intent_exists");
    const first = s.rows.get(s.key)!;
    expect((await s.cancel()).cancelled).toEqual(JSON.parse(first));
    const { job } = await s.create("6");
    // The journal only grows: the cancelled intent stays, and the replacement takes the next key.
    expect(s.rows.get(s.key)).toBe(first);
    expect(s.rows.get(`${s.key}:1`)).toBe(JSON.stringify(job.manifest));
    expect(job.id).not.toBe(JSON.parse(first).idempotencyKey);
    expect((await s.resume()).job.id).toBe(job.id);
  }, 60000);

  it("is replaced after the service changes solver release", async () => {
    const s = await setup();
    s.lose.create = "request";
    await code(s.create(), "withdrawal_unconfirmed");
    s.lose.create = undefined;
    // The saved intent names a release this deployment doesn't serve.
    const saved = JSON.parse(s.rows.get(s.key)!);
    s.rows.set(s.key, JSON.stringify({ ...saved, solverReleaseId: retiredFixture.id }));
    await code(s.resume(), "withdrawal_solver_changed");
    await s.cancel();
    expect((await s.create()).job.manifest.solverReleaseId).toBe(servedFixture.id);
  }, 60000);

  it("can never be created once cancelled, even when the lost request arrives afterwards", async () => {
    const s = await setup();
    s.lose.create = "request";
    await code(s.create(), "withdrawal_unconfirmed");
    s.lose.create = undefined;
    await s.cancel();
    const late = await s.held[0]();
    expect({ status: late.status, ...(await late.json()) }).toMatchObject({ status: 409, code: "withdrawal_cancelled" });
    expect(await s.jobs()).toEqual([]);
    expect(await s.w.store.reservationRows()).toEqual([]);
    const { job } = await s.create();
    expect((await (await s.held[0]()).json()).code).toBe("withdrawal_cancelled");
    expect((await s.jobs()).map((row) => row.sk)).toEqual([`JOB#${job.id}`]);
  }, 60000);

  it("can be replaced more than once", async () => {
    const s = await setup();
    s.lose.create = "request";
    for (let n = 0; n < 3; n++) {
      await code(s.create(), "withdrawal_unconfirmed");
      await s.cancel();
      await code(s.cancel(), "withdrawal_intent_missing");
    }
    s.lose.create = undefined;
    const { job } = await s.create();
    expect(s.rows.get(`${s.key}:3`)).toBe(JSON.stringify(job.manifest));
  }, 60000);
});

describe("a withdrawal request the service did receive", () => {
  it("can't be cancelled, and resumes whatever the fee minimum and solver release are now", async () => {
    const s = await setup();
    s.lose.create = "answer";
    await code(s.create(), "withdrawal_unconfirmed");
    s.lose.create = undefined;
    const [row] = await s.jobs();
    const journal = new Map(s.rows);
    const refusal = await code(s.cancel(), "withdrawal_exists");
    expect(`JOB#${refusal.details.jobId}`).toBe(row.sk);
    await code(s.create("6"), "withdrawal_exists");
    expect(s.rows).toEqual(journal);
    s.w.rates.slipstream_rate = 50;
    expect(`JOB#${(await s.resume()).job.id}`).toBe(row.sk);
    vi.stubEnv("SOLVER_RELEASE_ID", retiredFixture.id);
    expect(`JOB#${(await s.resume()).job.id}`).toBe(row.sk);
    vi.stubEnv("SOLVER_RELEASE_ID", "");
    expect(`JOB#${(await s.resume()).job.id}`).toBe(row.sk);
    // Naming a release compares it with the withdrawal's own, not with the one served now.
    const named = (solverReleaseId: string) => s.client.withdrawals.create({ vaultId: s.vault.id, solverReleaseId, costAccepted: true });
    vi.stubEnv("SOLVER_RELEASE_ID", retiredFixture.id);
    await code(named(retiredFixture.id), "withdrawal_exists");
    expect(`JOB#${(await named(servedFixture.id)).job.id}`).toBe(row.sk);
    expect(await s.jobs()).toHaveLength(1);
  }, 60000);

  it("can't be cancelled when the service recorded it before ids had their own row", async () => {
    const s = await setup();
    const { job } = await s.create();
    s.w.store.rows.delete(`OWNER#${s.owner.address}|JOBID#${job.id}`);
    await code(s.cancel(), "withdrawal_exists");
    expect(s.w.store.rows.has(`OWNER#${s.owner.address}|JOBID#${job.id}`)).toBe(false);
  }, 60000);

  it("wins or loses against a racing cancellation, never both", async () => {
    for (const cancelFirst of [true, false]) {
      const s = await setup();
      s.lose.create = "request";
      await code(s.create(), "withdrawal_unconfirmed");
      // The other operation commits between this one's checks and its write.
      const put = s.w.store.put.bind(s.w.store), atomicPut = s.w.store.atomicPut.bind(s.w.store);
      const id = JSON.parse(s.rows.get(s.key)!).idempotencyKey;
      let raced = false;
      if (cancelFirst)
        s.w.store.atomicPut = async (writes) => {
          if (!raced && writes.some((w) => w.row.sk === `JOB#${id}`)) {
            raced = true;
            await put({ pk: `OWNER#${s.owner.address}`, sk: `JOBID#${id}`, version: 0, cancelledAt: "2026-01-01T00:00:00.000Z" });
          }
          return atomicPut(writes);
        };
      else
        s.w.store.put = async (row, expected, options) => {
          if (!raced && row.sk === `JOBID#${id}`) {
            raced = true;
            expect((await s.held[0]()).status).toBe(201);
          }
          return put(row, expected, options);
        };
      if (cancelFirst) {
        expect((await s.held[0]()).status).toBe(409);
        expect(await s.jobs()).toEqual([]);
        expect(await s.w.store.reservationRows()).toEqual([]);
        await s.cancel();
      } else {
        await code(s.cancel(), "withdrawal_cancel_unconfirmed");
        await code(s.cancel(), "withdrawal_exists");
        expect(await s.jobs()).toHaveLength(1);
      }
      expect(raced).toBe(true);
    }
  }, 60000);
});

describe("an intent sent to another deployment", () => {
  it("is neither cancelled nor resumed where the service never had it", async () => {
    const s = await setup();
    const { job } = await s.create();
    // The same wallet, descriptor and journal on a second service, which knows the script as another vault.
    const other = world();
    const elsewhere = await managedProviders(other, s.owner);
    const { funding, ...vault } = (await s.client.vaults.list()).vaults[0];
    const id = crypto.randomUUID();
    await other.store.put({ pk: `OWNER#${s.owner.address}`, sk: `VAULT#${id}`, version: 0, vault: { ...vault, funding, id } });
    const client = new QsbClient({ baseUrl: API, ...s.providers, credentials: elsewhere.providers.credentials, fetch: other.fetch });
    const journal = new Map(s.rows);
    await code(client.withdrawals.cancel(id), "withdrawal_intent_elsewhere");
    await code(client.withdrawals.create({ vaultId: id, costAccepted: true }), "withdrawal_intent_elsewhere");
    expect(other.requests.filter((r) => r.url.includes("/jobs/") || (r.method === "POST" && r.url.endsWith("/jobs")))).toEqual([]);
    expect(s.rows).toEqual(journal);
    expect((await s.resume()).job.id).toBe(job.id);
  }, 60000);
});

describe("an unanswered cancellation", () => {
  it.each(["request", "answer"] as const)("releases nothing until it's repeated (lost %s)", async (loss) => {
    const s = await setup();
    s.lose.create = "request";
    await code(s.create(), "withdrawal_unconfirmed");
    s.lose.create = undefined;
    s.lose.cancel = loss;
    await code(s.cancel(), "withdrawal_cancel_unconfirmed");
    expect(s.rows.has(`${s.key}:cancelled`)).toBe(false);
    await code(s.create("6"), "withdrawal_intent_exists");
    if (loss === "answer") await code(s.resume(), "withdrawal_cancelled");
    s.lose.cancel = undefined;
    await s.cancel();
    await s.create("6");
    expect(await s.jobs()).toHaveLength(1);
  }, 60000);

  it("isn't trusted unless the answer names this withdrawal", async () => {
    const s = await setup();
    s.lose.create = "request";
    await code(s.create(), "withdrawal_unconfirmed");
    for (const body of [{}, { id: crypto.randomUUID(), cancelled: true }, { id: JSON.parse(s.rows.get(s.key)!).idempotencyKey, cancelled: false }]) {
      const client = new QsbClient({ baseUrl: API, ...s.providers, fetch: (async (input, init) =>
        String(input).endsWith("/cancel") ? new Response(JSON.stringify(body)) : s.w.fetch(input as string, init)) as typeof fetch });
      await code(client.withdrawals.cancel(s.vault.id), "withdrawal_cancel_unconfirmed");
    }
    expect(s.rows.has(`${s.key}:cancelled`)).toBe(false);
  }, 60000);
});

describe("one-time material", () => {
  it("isn't authorized for a withdrawal whose cancellation the service falsely confirmed", async () => {
    const s = await setup();
    const { job } = await s.create();
    await solve(s.w.store, s.owner.address, job.id);
    const authorize = vi.spyOn(s.providers.custody, "authorizeWithdrawal");
    const lying = new QsbClient({ baseUrl: API, ...s.providers, fetch: (async (input, init) =>
      String(input).endsWith("/cancel") ? new Response(JSON.stringify({ id: job.id, cancelled: true })) : s.w.fetch(input as string, init)) as typeof fetch });
    await lying.withdrawals.cancel(s.vault.id);
    // The cancelled withdrawal is no longer the vault's intent, so nothing is disclosed for it.
    await expect(s.client.withdrawals.assemble(job.id)).rejects.toThrow("externally authorized withdrawal intent");
    expect(authorize).not.toHaveBeenCalled();
  }, 60000);

  it("is never authorized for a second transaction, even if a cancellation lands after the first", async () => {
    const s = await solvedWithdrawal("");
    const authorize = vi.spyOn(s.providers.custody, "authorizeWithdrawal");
    await s.client.withdrawals.assemble(s.job.id);
    expect(authorize).toHaveBeenCalledOnce();
    // Another process read the journal before the assembly was bound, and the service forgot the withdrawal.
    const key = `qsb-intent:mainnet:${s.vault.scriptHash}`;
    s.rows.set(`${key}:cancelled`, hex.encode(sha256(new TextEncoder().encode(s.rows.get(key)!))));
    for (const row of s.w.store.rows.keys())
      if (row.includes(s.job.id) || row.startsWith("OUTPOINT#")) s.w.store.rows.delete(row);
    const { job } = await s.client.withdrawals.create({ vaultId: s.vault.id, helper: { txid: s.owner.fundingTxid, vout: 1 },
      destination: s.destination, feeRate: "4", costAccepted: true });
    await solve(s.w.store, s.owner.address, job.id);
    await expect(s.client.withdrawals.assemble(job.id)).rejects.toThrow("binds this vault's one assembly to another solution");
    expect(authorize).toHaveBeenCalledOnce();
  }, 60000);

  it("keeps the intent when the exit route binds a transaction while the service cancels", async () => {
    const s = await setup();
    s.lose.create = "request";
    await code(s.create(), "withdrawal_unconfirmed");
    const racing = new QsbClient({ baseUrl: API, ...s.providers, fetch: (async (input, init) => {
      const answer = await s.w.fetch(input as string, init);
      if (String(input).endsWith("/cancel")) s.rows.set(`qsb-assembly:mainnet:${s.vault.scriptHash}`, "ab".repeat(32));
      return answer;
    }) as typeof fetch });
    await code(racing.withdrawals.cancel(s.vault.id), "withdrawal_authorized");
    expect(s.rows.has(`${s.key}:cancelled`)).toBe(false);
  }, 60000);

  it("blocks cancelling once it's bound to a transaction", async () => {
    const s = await solvedWithdrawal("");
    await s.client.withdrawals.assemble(s.job.id);
    const before = s.w.requests.filter((r) => r.url.endsWith("/cancel")).length;
    await code(s.client.withdrawals.cancel(s.vault.id), "withdrawal_authorized");
    expect(s.w.requests.filter((r) => r.url.endsWith("/cancel"))).toHaveLength(before);
  }, 60000);
});

describe("a minimum fee that rises after the search", () => {
  it("holds the signed withdrawal, sends nothing, and submits the same bytes once it falls", async () => {
    const s = await solvedWithdrawal("");
    expect(await s.client.withdrawals.feeStatus(s.job.id)).toMatchObject({ minimumFeeRate: 2, sufficient: true });
    const signed = await s.client.withdrawals.assemble(s.job.id);
    // Above the double's rate too: its placeholder scriptSig makes the signed bytes far smaller than a real one.
    s.w.rates.slipstream_rate = 5000;
    const status = await s.client.withdrawals.feeStatus(s.job.id);
    expect(status).toMatchObject({ minimumFeeRate: 5000, sufficient: false });
    const approve = vi.fn((review: { txid: string }) => review.txid);
    const error = await code(s.client.withdrawals.submit(signed, { approve }), "fee_below_minimum");
    expect(error.details.minimumFeeRate).toBe(5000);
    expect(error.details.feeRate).toBeGreaterThanOrEqual(status.feeRate);
    expect(approve).not.toHaveBeenCalled();
    s.w.rates.slipstream_rate = 2;
    // It can also rise while someone is approving.
    await code(s.client.withdrawals.submit(signed, { approve: (review) => {
      s.w.rates.slipstream_rate = 5000;
      return review.txid;
    } }), "fee_below_minimum");
    expect(s.w.requests.filter((r) => r.url.endsWith("/submit") && r.url.includes("/jobs/"))).toEqual([]);
    s.w.rates.slipstream_rate = 2;
    expect(await s.client.withdrawals.submit(signed, { approve })).toMatchObject({ txid: signed.txid, status: "submitted" });
  }, 60000);
});
