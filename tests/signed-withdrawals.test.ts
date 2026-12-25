// An owner who requires signed withdrawals: only their wallet's signature starts one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { grinderRelease } from "../src/lib/releases/registry.generated";
import { settingMessage, withdrawalMessage } from "../src/lib/signed-withdrawals";
import { QsbClient } from "../sdk/index";
import { API, fundedVault } from "./sdk-fixture";
vi.mock("../sdk/public-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("./sdk-planner-double");
  return { publicRuntime: () => publicPlannerDouble(actual.publicRuntime()) };
});
beforeEach(() => vi.stubEnv("SOLVER_RELEASE_ID", grinderRelease.id));
afterEach(() => vi.unstubAllEnvs());
type Funded = Awaited<ReturnType<typeof fundedVault>>;
const input = (f: Funded) => ({ vaultId: f.vault.id, helper: { txid: f.owner.fundingTxid, vout: 1 }, destination: f.destination,
  feeRate: "3", costAccepted: true as const });
const jobs = (f: Funded) => [...f.w.store.rows.values()].filter(r => r.sk.startsWith("JOB#") || r.sk.startsWith("JOBID#") || r.pk.startsWith("OUTPOINT#"));
/** The service's answer to a raw request with this owner's session. */
const call = async (f: Funded, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await f.w.fetch(`${API}/v1${path}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", "x-qsb-authorization": `Bearer ${f.session.currentToken()}`, ...headers } });
  return { status: r.status, body: await r.json() };
};

it("is off by default, and a session alone can't switch it either way", async () => {
  const f = await fundedVault("");
  expect(await f.client.account.signedWithdrawals()).toEqual({ required: false, nextChange: 0 });
  expect((await call(f, "/account/signed-withdrawals", { required: true, change: 0, signature: "AA==" })).body).toMatchObject({ code: "setting_signature_invalid" });
  expect(await f.client.account.requireSignedWithdrawals(true)).toEqual({ required: true, nextChange: 1 });
  // A signature of the change that turned it on can't turn it off, nor be replayed.
  const on = await f.signer.signMessage(f.owner.address, settingMessage(API, f.owner.address, true, 0));
  expect((await call(f, "/account/signed-withdrawals", { required: true, change: 0, signature: on })).body).toMatchObject({ code: "setting_changed" });
  expect((await call(f, "/account/signed-withdrawals", { required: false, change: 1, signature: on })).body).toMatchObject({ code: "setting_signature_invalid" });
  expect(await f.client.account.requireSignedWithdrawals(false)).toEqual({ required: false, nextChange: 2 });
}, 180000);

it("creates nothing without the owner's signature of that withdrawal, then signs and creates it", async () => {
  const f = await fundedVault("");
  await f.client.account.requireSignedWithdrawals(true);
  // A signer that can't sign messages: the intent is journaled, nothing is reserved.
  const { signMessage: _, ...psbtOnly } = f.signer;
  const blind = new QsbClient({ baseUrl: API, fetch: f.w.fetch, ...f.providers, signer: psbtOnly });
  await expect(blind.withdrawals.create(input(f))).rejects.toMatchObject({ code: "withdrawal_signature_required" });
  const intent = JSON.parse(f.rows.get(`qsb-intent:mainnet:${f.vault.scriptHash}`)!);
  expect(jobs(f)).toHaveLength(0);
  // Someone holding only the session: no signature, or one of other terms, creates nothing.
  expect((await call(f, "/jobs", intent)).body).toMatchObject({ code: "withdrawal_signature_required" });
  const other = await f.signer.signMessage(f.owner.address, withdrawalMessage(API, f.owner.address, { ...intent, destination: f.owner.address }));
  expect((await call(f, "/jobs", intent, { "x-qsb-withdrawal-signature": other })).body).toMatchObject({ code: "withdrawal_signature_invalid" });
  // Nor does the owner's signature of these terms for another deployment, or of a setting change.
  for (const message of [withdrawalMessage("https://other.example", f.owner.address, intent), settingMessage(API, f.owner.address, false, 1)]) {
    const signature = await f.signer.signMessage(f.owner.address, message);
    expect((await call(f, "/jobs", intent, { "x-qsb-withdrawal-signature": signature })).body).toMatchObject({ code: "withdrawal_signature_invalid" });
  }
  // A wallet that declines: still nothing created, and the intent stays.
  const declining = new QsbClient({ baseUrl: API, fetch: f.w.fetch, ...f.providers,
    signer: { ...psbtOnly, signMessage: async () => { throw new Error("declined"); } } });
  await expect(declining.withdrawals.create({ vaultId: f.vault.id, costAccepted: true })).rejects.toMatchObject({ code: "withdrawal_signature_required" });
  expect(jobs(f)).toHaveLength(0);
  // The owner's own client resumes the saved intent and signs it.
  const sign = vi.spyOn(f.signer, "signMessage");
  const { job } = await f.client.withdrawals.create({ vaultId: f.vault.id, costAccepted: true });
  expect(job.id).toBe(intent.idempotencyKey);
  expect(sign).toHaveBeenCalledWith(f.owner.address, withdrawalMessage(API, f.owner.address, intent));
  // Returning the existing withdrawal needs no signature.
  sign.mockClear();
  expect((await call(f, "/jobs", intent)).body.job.id).toBe(job.id);
  expect((await f.client.withdrawals.create({ vaultId: f.vault.id, costAccepted: true })).job.id).toBe(job.id);
  expect(sign).not.toHaveBeenCalled();
}, 180000);

it("asks for no signature while the setting is off", async () => {
  const f = await fundedVault("");
  const sign = vi.spyOn(f.signer, "signMessage");
  await f.client.withdrawals.create(input(f));
  expect(sign).not.toHaveBeenCalled();
  expect(jobs(f).filter(r => r.sk.startsWith("JOB#"))).toHaveLength(1);
}, 180000);

it("refuses a setting signature made for another deployment", async () => {
  const f = await fundedVault("");
  const elsewhere = await f.signer.signMessage(f.owner.address, settingMessage("https://other.example", f.owner.address, true, 0));
  expect((await call(f, "/account/signed-withdrawals", { required: true, change: 0, signature: elsewhere })).body).toMatchObject({ code: "setting_signature_invalid" });
}, 180000);

it("fails a creation already past the check when the setting is turned on meanwhile", async () => {
  const f = await fundedVault("");
  // Turn it on after the creation's signature check, just before its write.
  let turned = false;
  const store = f.w.store;
  const atomicPut = store.atomicPut.bind(store);
  vi.spyOn(store, "atomicPut").mockImplementation(async (writes) => {
    if (!turned && writes.some(w => w.row.sk.startsWith("JOB#"))) {
      turned = true;
      await f.client.account.requireSignedWithdrawals(true);
    }
    return atomicPut(writes);
  });
  await expect(f.client.withdrawals.create(input(f))).rejects.toThrow();
  expect(turned).toBe(true);
  expect([...store.rows.values()].filter(r => r.sk.startsWith("JOB#"))).toHaveLength(0);
}, 180000);

it("writes no setting row for an owner who never chose one, so their creations share no write", async () => {
  const f = await fundedVault("");
  const setting = () => f.w.store.rows.get(`OWNER#${f.owner.address}|SETTINGS#SIGNED_WITHDRAWALS`);
  await f.client.withdrawals.create(input(f));
  expect(setting()).toBeUndefined();
  expect(await f.client.account.signedWithdrawals()).toEqual({ required: false, nextChange: 0 });
}, 180000);
