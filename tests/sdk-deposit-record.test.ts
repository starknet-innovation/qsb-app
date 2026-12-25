// The authorization store records each vault's deposit; withdrawals spend only that output.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { randomBytes } from "node:crypto";
import { grinderRelease } from "../src/lib/releases/registry.generated";
import { createdVault, fundedVault } from "./sdk-fixture";
vi.mock("../sdk/public-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("./sdk-planner-double");
  return { publicRuntime: () => publicPlannerDouble(actual.publicRuntime()) };
});
beforeEach(() => vi.stubEnv("SOLVER_RELEASE_ID", grinderRelease.id));
afterEach(() => vi.unstubAllEnvs());
const opts = { allowUnknownInputs: true, allowUnknownOutputs: true };
type Funded = Awaited<ReturnType<typeof fundedVault>>;
/** Another confirmed output paying this vault's script, which the service row then names. */
async function otherOutput(f: Funded) {
  const tx = new btc.Transaction(opts);
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: hex.decode(f.vault.scriptHex), amount: 1000n });
  const txid = f.w.chain.add(hex.encode(tx.toBytes(true, false)));
  f.w.chain.mine(txid);
  const row = (await f.w.store.get(`OWNER#${f.owner.address}`, `VAULT#${f.vault.id}`))!;
  const vault = row.vault as { funding: { txid: string; vout: number } };
  await f.w.store.put({ ...row, version: row.version + 1, vault: { ...vault, funding: { txid, vout: 0, value: "1000" } } }, row.version);
  return { txid, recorded: vault.funding };
}
const create = (f: Funded, funding?: { txid: string; vout: number }) => f.client.withdrawals.create({
  vaultId: f.vault.id, helper: { txid: f.owner.fundingTxid, vout: 1 }, destination: f.destination, feeRate: "3",
  costAccepted: true, ...(funding ? { funding } : {}),
});
const noJob = (f: Funded) => expect(f.w.requests.some(r => r.method === "POST" && r.url.endsWith("/jobs"))).toBe(false);
it("records the deposit it sent and refuses a withdrawal of any other output of the script", async () => {
  const f = await fundedVault("");
  const key = `qsb-deposit:mainnet:${f.vault.scriptHash}`;
  const { recorded } = await otherOutput(f);
  expect(JSON.parse(f.rows.get(key)!)).toEqual({ txid: recorded.txid.toLowerCase(), vout: recorded.vout });
  const journal = new Map(f.rows);
  await expect(create(f)).rejects.toMatchObject({ code: "funding_mismatch" });
  // Naming the service's output doesn't help: the record wins.
  await expect(create(f, { txid: (await otherOutput(f)).txid, vout: 0 })).rejects.toMatchObject({ code: "funding_mismatch" });
  expect(f.rows).toEqual(journal);
  noJob(f);
}, 180000);
it("asks for the deposit's outpoint when none is recorded, then records and keeps it", async () => {
  const f = await fundedVault("");
  const key = `qsb-deposit:mainnet:${f.vault.scriptHash}`;
  const recorded = f.rows.get(key)!;
  // A store that predates deposit records.
  f.rows.delete(key);
  await expect(create(f)).rejects.toMatchObject({ code: "funding_unrecorded" });
  expect(f.rows.has(key)).toBe(false);
  noJob(f);
  const { txid, vout } = JSON.parse(recorded) as { txid: string; vout: number };
  const { job } = await create(f, { txid: txid.toUpperCase(), vout });
  expect(f.rows.get(key)).toBe(recorded);
  expect(job.manifest.funding).toMatchObject({ txid, vout });
  // A different outpoint later is refused against the record.
  await expect(create(f, { txid, vout: vout + 1 })).rejects.toMatchObject({ code: "funding_mismatch" });
}, 180000);
it("won't prepare a second deposit after the service answers that the first was rejected", async () => {
  let vaultJson: unknown;
  const sent: string[] = [];
  const v = await createdVault("", {
    wrap: (next) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/fund/submit")) {
        sent.push(JSON.parse(String(init!.body)).rawTxHex);
        return new Response(JSON.stringify({ vault: vaultJson, submission: "rejected" }), { status: 201 });
      }
      return next(input, init);
    }) as typeof fetch,
  });
  vaultJson = v.vault;
  const prepared = await v.client.deposits.prepare(v.vault.id, { amount: 200000n, feeRate: "2", utxos: [{ txid: v.owner.fundingTxid, vout: 0 }] });
  const signed = await v.signer.signPsbt(v.signer.address, prepared.psbt, prepared.signInputs);
  expect((await v.client.deposits.submit(prepared, signed, { costAccepted: true })).submission).toBe("rejected");
  await expect(v.client.deposits.prepare(v.vault.id, { amount: 20000n, feeRate: "2", utxos: [{ txid: v.owner.fundingTxid, vout: 1 }] }))
    .rejects.toMatchObject({ code: "deposit_recorded" });
  expect(sent).toHaveLength(1);
}, 180000);
it("records no outpoint that differs from the service's, so a mistyped one can be corrected", async () => {
  const f = await fundedVault("");
  const key = `qsb-deposit:mainnet:${f.vault.scriptHash}`;
  const { txid, vout } = JSON.parse(f.rows.get(key)!) as { txid: string; vout: number };
  f.rows.delete(key);
  await expect(create(f, { txid, vout: vout + 1 })).rejects.toMatchObject({ code: "funding_mismatch" });
  expect(f.rows.has(key)).toBe(false);
  noJob(f);
  await create(f, { txid, vout });
  expect(JSON.parse(f.rows.get(key)!)).toEqual({ txid, vout });
}, 180000);
it("resumes a saved intent with the vault id alone when no deposit is recorded", async () => {
  const f = await fundedVault("");
  const key = `qsb-deposit:mainnet:${f.vault.scriptHash}`;
  const recorded = f.rows.get(key)!;
  const { job } = await create(f);
  f.rows.delete(key);
  const resumed = await f.client.withdrawals.create({ vaultId: f.vault.id, costAccepted: true });
  expect(resumed.job.id).toBe(job.id);
  expect(f.rows.get(key)).toBe(recorded);
}, 180000);
it("records nothing for a deposit refused before sending, so it can be prepared again", async () => {
  const v = await createdVault("");
  const prepared = await v.client.deposits.prepare(v.vault.id, { amount: 200000n, feeRate: "2", utxos: [{ txid: v.owner.fundingTxid, vout: 0 }] });
  const signed = await v.signer.signPsbt(v.signer.address, prepared.psbt, prepared.signInputs);
  v.w.rates.slipstream_rate = 5;
  await expect(v.client.deposits.submit(prepared, signed, { costAccepted: true })).rejects.toThrow("below MARA's current minimum");
  expect(v.rows.has(`qsb-deposit:mainnet:${v.vault.scriptHash}`)).toBe(false);
  await v.client.deposits.prepare(v.vault.id, { amount: 200000n, feeRate: "5", utxos: [{ txid: v.owner.fundingTxid, vout: 0 }] });
}, 180000);
it("reports a failing store as itself, not as another deposit", async () => {
  const v = await createdVault("");
  const prepared = await v.client.deposits.prepare(v.vault.id, { amount: 200000n, feeRate: "2", utxos: [{ txid: v.owner.fundingTxid, vout: 0 }] });
  const signed = await v.signer.signPsbt(v.signer.address, prepared.psbt, prepared.signInputs);
  vi.spyOn(v.providers.authorizations, "claim").mockRejectedValueOnce(new Error("store unavailable"));
  await expect(v.client.deposits.submit(prepared, signed, { costAccepted: true })).rejects.toThrow("store unavailable");
  expect(v.w.requests.some(r => r.url.endsWith("/fund/submit"))).toBe(false);
}, 180000);
