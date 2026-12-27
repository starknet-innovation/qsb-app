import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { grinderRelease } from "../src/lib/releases/registry.generated";
import { transactionVsize } from "../src/lib/transactions";
import { withVaultConfiguration } from "../src/lib/provenance";
import type { Job, PublicVault } from "../src/lib/model";
import { QsbClient, publicApi, type WithdrawalReview } from "../sdk/index";
import { generatePqb } from "../src/lib/pqb";
import type { PqbPolicy } from "../sdk/index";
import { concat, hash256, u32le } from "../src/pqb-core/primitives";
import { API, createdVault, fundedVault, managedProviders, solve, solvedWithdrawal as solved, wallet, world } from "./sdk-fixture";
vi.mock("../sdk/public-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("./sdk-planner-double");
  return { publicRuntime: () => publicPlannerDouble(actual.publicRuntime()) };
});
beforeEach(() => vi.stubEnv("SOLVER_RELEASE_ID", grinderRelease.id));
afterEach(() => vi.unstubAllEnvs());
const passphrase = "unused compatibility argument";
const opts = { allowUnknownInputs: true, allowUnknownOutputs: true };
const newAddress = () => btc.p2wpkh(secp256k1.getPublicKey(randomBytes(32), true)).address!;
describe("withdrawals.submit approval", () => {
  it("shows the exact values bound to the txid and sends nothing without that approval", async () => {
    const s = await solved(passphrase);
    const signed = await s.client.withdrawals.assemble(s.job.id);
    const submits = () => s.w.requests.filter((r) => r.url.endsWith(`/jobs/${s.job.id}/submit`)).length;
    await expect(s.client.withdrawals.submit(signed, {} as never)).rejects.toThrow("approve callback");
    for (const answer of [undefined, false, true, "ab".repeat(32), signed.txid.toUpperCase()])
      await expect(s.client.withdrawals.submit(signed, { approve: () => answer as string })).rejects.toThrow("not approved");
    expect(submits()).toBe(0);

    // What the callback sees is derived from the signed bytes and the stored job, not from the file.
    const tx = btc.Transaction.fromRaw(hex.decode(signed.rawTxHex), opts);
    const output = tx.getOutput(0);
    const fee = BigInt(s.job.manifest.funding.value) + BigInt(s.job.manifest.helper!.value) - output.amount!;
    const vsize = transactionVsize(signed.rawTxHex);
    const seen: WithdrawalReview[] = [];
    const result = await s.client.withdrawals.submit(signed, {
      approve: async (review) => {
        seen.push(review);
        expect(submits()).toBe(0);
        return review.txid;
      },
    });
    expect(seen).toEqual([
      {
        network: "mainnet",
        jobId: s.job.id,
        vaultId: s.vault.id,
        txid: tx.id,
        destination: btc.Address(btc.NETWORK).encode(btc.OutScript.decode(output.script!)),
        outputValue: output.amount!.toString(),
        fee: fee.toString(),
        vsize,
        feeRate: Number((fee * 1000n) / BigInt(vsize)) / 1000,
        minerMinimumFeeRate: 2,
      },
    ]);
    expect(seen[0].destination).toBe(s.destination);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(result).toEqual({ txid: tx.id, status: "submitted" });
    expect(submits()).toBe(1);
    // A second submit stops before asking: the withdrawal already has its transaction.
    const approve = vi.fn(() => signed.txid);
    await expect(s.client.withdrawals.submit(signed, { approve })).rejects.toThrow("already submitted");
    expect(approve).not.toHaveBeenCalled();
    expect(submits()).toBe(1);
  }, 120000);

  it("refuses a signed result whose transaction was edited, before asking for approval", async () => {
    const s = await solved(passphrase);
    const signed = await s.client.withdrawals.assemble(s.job.id);
    const payout = hex.encode(btc.OutScript.encode(btc.Address(btc.NETWORK).decode(s.destination)));
    const redirected = hex.encode(btc.OutScript.encode(btc.Address(btc.NETWORK).decode(newAddress())));
    expect(signed.rawTxHex.split(payout)).toHaveLength(2);
    const approve = vi.fn(() => signed.txid);
    await expect(
      s.client.withdrawals.submit({ ...signed, rawTxHex: signed.rawTxHex.replace(payout, redirected) }, { approve }),
    ).rejects.toThrow("differs from the approved intent");
    expect(approve).not.toHaveBeenCalled();
  }, 120000);
});


describe("external custody boundary", () => {
  it("requires external providers and rejects secret-bearing descriptors before a request", async () => {
    expect(() => new QsbClient({ baseUrl: API, signer: {} } as never)).toThrow();
    const s = await createdVault();
    const before = s.w.requests.length;
    await expect(s.client.vaults.create({ name: "secret", descriptor: { ...await s.generate("PQB"), seed: "ab".repeat(32) } as never })).rejects.toThrow();
    expect(s.w.requests).toHaveLength(before);
  }, 60000);

  it("requires external recovery confirmation before registering or funding a vault", async () => {
    const s = await createdVault();
    const confirm = vi.spyOn(s.providers.custody, "confirmVault").mockRejectedValue(new Error("Recovery storage is unavailable"));
    const before = s.w.requests.filter(r => r.method === "POST" && r.url.endsWith("/vaults")).length;
    await expect(s.client.vaults.create({ name: "not ready", descriptor: await s.generate("PQB") })).rejects.toThrow("Recovery storage");
    expect(s.w.requests.filter(r => r.method === "POST" && r.url.endsWith("/vaults"))).toHaveLength(before);
    await expect(s.client.deposits.prepare(s.vault.id, { amount: 200000n, feeRate: "2", utxos: [{ txid: s.owner.fundingTxid, vout: 0 }] })).rejects.toThrow("Recovery storage");
    expect(confirm).toHaveBeenCalled();
  }, 60000);

  it("retains an exact intent across an unanswered request and a new client", async () => {
    const s = await fundedVault(passphrase);
    const offline = new QsbClient({ baseUrl: API, ...s.providers, fetch: (async (url, init) => {
      if (String(url).endsWith("/jobs") && init?.method === "POST") throw new Error("Lost answer");
      return s.w.fetch(url, init);
    }) as typeof fetch });
    await expect(offline.withdrawals.create({ vaultId: s.vault.id, helper: { txid: s.owner.fundingTxid, vout: 1 },
      destination: s.destination, feeRate: "3", costAccepted: true })).rejects.toThrow("unconfirmed");
    const key = `qsb-intent:mainnet:${s.vault.scriptHash}`;
    const saved = s.rows.get(key)!;
    const resumed = new QsbClient({ baseUrl: API, ...s.providers, fetch: s.w.fetch });
    await expect(resumed.withdrawals.create({ vaultId: s.vault.id, destination: newAddress(), costAccepted: true })).rejects.toThrow("already authorizes");
    const { job } = await resumed.withdrawals.create({ vaultId: s.vault.id, costAccepted: true });
    expect(job.manifest).toEqual(JSON.parse(saved));
    expect(s.rows.get(key)).toBe(saved);
  }, 60000);

  it("atomically rejects concurrent conflicting intent claims", async () => {
    const s = await fundedVault(passphrase);
    const another = new QsbClient({ baseUrl: API, ...s.providers, fetch: s.w.fetch });
    const args = { vaultId: s.vault.id, helper: { txid: s.owner.fundingTxid, vout: 1 }, feeRate: "3", costAccepted: true as const };
    const outcomes = await Promise.allSettled([
      s.client.withdrawals.create({ ...args, destination: s.destination }),
      another.withdrawals.create({ ...args, destination: newAddress() }),
    ]);
    expect(outcomes.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(s.w.requests.filter(r => r.method === "POST" && r.url.endsWith("/jobs"))).toHaveLength(1);
  }, 60000);

  it("asks the external signer only for the kept assembly, whatever solution the service serves later", async () => {
    const s = await solved(passphrase);
    const authorize = vi.spyOn(s.providers.custody, "authorizeWithdrawal");
    const first = await s.client.withdrawals.assemble(s.job.id);
    const row = (await s.w.store.get(`OWNER#${s.owner.address}`, `JOB#${s.job.id}`))!;
    const changed = structuredClone(row);
    (changed.job as { solution: { sequence: number } }).solution.sequence++;
    await s.w.store.put({ ...changed, version: row.version + 1 }, row.version);
    expect((await s.client.withdrawals.assemble(s.job.id)).rawTxHex).toBe(first.rawTxHex);
    for (const [request] of authorize.mock.calls) expect(request.solved).toEqual(authorize.mock.calls[0][0].solved);
  }, 60000);

  it("refuses redirected external authorizations before helper signing", async () => {
    const s = await solved(passphrase);
    const authorize = s.providers.custody.authorizeWithdrawal;
    s.providers.custody.authorizeWithdrawal = async request => {
      const raw = await authorize(request);
      const tx = btc.Transaction.fromRaw(hex.decode(raw), opts);
      tx.updateOutput(0, { script: hex.decode("0014" + "44".repeat(20)) }, true);
      return hex.encode(tx.toBytes(true, true));
    };
    const sign = vi.spyOn(s.signer, "signPsbt");
    await expect(s.client.withdrawals.assemble(s.job.id)).rejects.toThrow("differs from the approved intent");
    expect(sign).not.toHaveBeenCalled();
  }, 60000);

  it("rotates external credentials and follows no redirects", async () => {
    let credential = "A".repeat(43);
    const seen: RequestInit[] = [];
    const s = await createdVault();
    const client = new QsbClient({ baseUrl: API, ...s.providers, credentials: { get: async () => credential },
      fetch: (async (_url, init) => { seen.push(init!); return new Response(JSON.stringify({ vaults: [] })); }) as typeof fetch });
    await client.vaults.list(); credential = "B".repeat(43); await client.vaults.list();
    expect(seen.map(v => new Headers(v.headers).get("X-Qsb-Authorization"))).toEqual([`Bearer ${"A".repeat(43)}`, `Bearer ${"B".repeat(43)}`]);
    expect(seen.every(v => v.redirect === "error")).toBe(true);
    expect(seen.every(v => v.body === undefined)).toBe(true);
    await expect(publicApi({ baseUrl: API, fetch: (async () => new Response('{"error":"gone","code":"vault_not_found"}', { status: 404 })) as typeof fetch }).config())
      .rejects.toMatchObject({ name: "ApiRequestError", code: "vault_not_found", status: 404 });
  }, 60000);
});

it("normalizes external authorization hex before its durable byte binding", async () => {
  const s = await solved(passphrase);
  const authorize = s.providers.custody.authorizeWithdrawal;
  s.providers.custody.authorizeWithdrawal = async request => (await authorize(request)).toUpperCase();
  const signed = await s.client.withdrawals.assemble(s.job.id);
  await expect(s.client.withdrawals.submit(signed, { approve: review => review.txid })).resolves.toMatchObject({ status: "submitted" });
}, 60000);

describe("Config A vaults", () => {
  type Created = Awaited<ReturnType<typeof createdVault>>;
  const rows = (s: Created, prefix: string) => [...s.w.store.rows.keys()].filter(key => key.startsWith(prefix));
  const posts = (s: Created, suffix: string) => s.w.requests.filter(r => r.method === "POST" && r.url.endsWith(suffix));
  // A Config A vault row with its confirmed deposit is data that predates this deployment: the API registers none.
  async function configAVault(s: Created, state: Partial<PublicVault> = {}) {
    const descriptor = await s.generate("A");
    const deposit = new btc.Transaction(opts);
    deposit.addInput({ txid: randomBytes(32), index: 0 });
    deposit.addOutput({ script: hex.decode(descriptor.scriptHex), amount: 200000n });
    const txid = s.w.chain.add(hex.encode(deposit.toBytes(true, false)));
    s.w.chain.mine(txid);
    const vault: PublicVault = withVaultConfiguration({
      id: crypto.randomUUID(), name: "config a", createdAt: new Date().toISOString(), network: "mainnet",
      ...descriptor, paymentAddress: s.owner.address, status: "confirmed", funding: { txid, vout: 0, value: "200000" }, ...state,
    });
    const pk = `OWNER#${s.owner.address}`;
    await s.w.store.atomicPut([
      { row: { pk, sk: `VAULT#${vault.id}`, version: 0, vault } },
      { row: { pk: `SCRIPT#${vault.scriptHash}`, sk: "RESERVATION", version: 0, owner: s.owner.address, vaultId: vault.id } },
    ]);
    return vault;
  }

  it("refuses to create one before any request or recovery confirmation", async () => {
    const s = await createdVault();
    const confirm = vi.spyOn(s.providers.custody, "confirmVault");
    const before = s.w.requests.length;
    const vaults = rows(s, `OWNER#${s.owner.address}|VAULT#`);
    await expect(s.client.vaults.create({ name: "config a", descriptor: await s.generate("A") }))
      .rejects.toThrow("Only PQB vaults can be created. Nothing was registered.");
    expect(s.w.requests).toHaveLength(before);
    expect(posts(s, "/vaults")).toHaveLength(1); // the PQB vault's own registration
    expect(confirm).not.toHaveBeenCalled();
    expect(rows(s, `OWNER#${s.owner.address}|VAULT#`)).toEqual(vaults);
  }, 60000);

  it("fails a withdrawal closed: no intent journaled, no search created, no outpoint reserved", async () => {
    const s = await createdVault();
    const vault = await configAVault(s);
    const helper = { txid: s.owner.fundingTxid, vout: 1 };
    const destination = newAddress();
    const journal = new Map(s.rows);
    const authorize = vi.spyOn(s.providers.custody, "authorizeWithdrawal");
    await expect(s.client.withdrawals.create({ vaultId: vault.id, helper, destination, feeRate: "3", costAccepted: true }))
      .rejects.toThrow("The deployment serves a different vault protocol. Nothing was created.");
    expect(s.rows).toEqual(journal);
    expect(s.rows.has(`qsb-policy:mainnet:${vault.scriptHash}`)).toBe(false);
    expect(s.rows.has(`qsb-intent:mainnet:${vault.scriptHash}`)).toBe(false);
    expect(posts(s, "/jobs")).toHaveLength(0);
    // The server refuses the same withdrawal from a caller that skips the SDK's check.
    const outputScript = hex.encode(btc.OutScript.encode(btc.Address(btc.NETWORK).decode(destination)));
    const manifest = { vaultId: vault.id, funding: vault.funding!, helper: { ...helper, value: "50000" }, destination, outputScript,
      outputValue: "249000", fee: "1000", idempotencyKey: crypto.randomUUID(), costAccepted: true, solverReleaseId: grinderRelease.id };
    const response = await s.w.fetch(`${API}/v1/jobs`, { method: "POST", body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json", "X-Qsb-Authorization": `Bearer ${s.session.currentToken()}` } });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "solver_not_served" });
    expect(rows(s, "OUTPOINT#")).toEqual([]);
    expect(rows(s, `OWNER#${s.owner.address}|JOB#`)).toEqual([]);
    expect(authorize).not.toHaveBeenCalled();
  }, 60000);

  it("prepares no deposit into one, before recovery confirmation or any payment input is read", async () => {
    const s = await createdVault();
    const { funding: _funding, ...unfunded } = await configAVault(s);
    await s.w.store.put({ pk: `OWNER#${s.owner.address}`, sk: `VAULT#${unfunded.id}`, version: 1,
      vault: { ...unfunded, status: "unfunded" } }, 0);
    const confirm = vi.spyOn(s.providers.custody, "confirmVault");
    const sign = vi.spyOn(s.signer, "signPsbt");
    const before = s.w.requests.length;
    await expect(s.client.deposits.prepare(unfunded.id, { amount: 200000n, feeRate: "2", utxos: [{ txid: s.owner.fundingTxid, vout: 0 }] }))
      .rejects.toThrow("This deployment serves PQB vaults only, so a Config A vault takes no deposit. Nothing was prepared");
    expect(confirm).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(s.w.requests.slice(before).filter(r => r.method === "POST")).toEqual([]);
  }, 60000);

  it("won't resend a deposit into one: the server refuses before anything is sent", async () => {
    const s = await createdVault();
    const vault = await configAVault(s, { status: "submitted" });
    const row = (await s.w.store.get(`OWNER#${s.owner.address}`, `VAULT#${vault.id}`))!;
    await s.w.store.put({ ...row, version: row.version + 1, fundingRawTxHex: "00" }, row.version);
    const before = s.w.requests.length;
    await expect(s.client.deposits.resubmit(vault.id)).rejects.toThrow(
      /refused to resend the deposit \(vault_not_served\).*Nothing was written or sent by this request\. Don't resend it or sign another deposit/);
    expect(s.w.requests.slice(before).map(r => `${r.method} ${new URL(r.url).pathname}`)).toEqual([`POST /v1/vaults/${vault.id}/fund/resubmit`]);
    expect((await s.w.store.get(`OWNER#${s.owner.address}`, `VAULT#${vault.id}`))!.version).toBe(row.version + 1);
  }, 60000);

  it("lists an existing one and its withdrawal", async () => {
    const s = await createdVault();
    const vault = await configAVault(s);
    const now = new Date().toISOString();
    const manifest = { vaultId: vault.id, funding: vault.funding!, helper: { txid: s.owner.fundingTxid, vout: 1, value: "50000" },
      destination: s.owner.address, outputScript: hex.encode(btc.OutScript.encode(btc.Address(btc.NETWORK).decode(s.owner.address))),
      outputValue: "249000", fee: "1000", idempotencyKey: crypto.randomUUID(), costAccepted: true as const };
    // A Config A withdrawal row is data that predates this deployment too.
    const job: Job = { id: manifest.idempotencyKey, owner: s.owner.address, vaultId: vault.id, createdAt: now, updatedAt: now,
      status: "paused", stage: "pinning", manifest, manifestHash: "ab".repeat(32), attempt: 0, computeSeconds: 0, revision: 0 };
    await s.w.store.atomicPut([{ row: { pk: `OWNER#${s.owner.address}`, sk: `JOB#${job.id}`, version: 0, job } }]);
    const listed = await s.client.vaults.list();
    expect(listed.vaults.find(v => v.id === vault.id)).toEqual(vault);
    expect(listed.vaults.map(v => v.config).sort()).toEqual(["A", "PQB"]);
    expect(await s.client.withdrawals.list()).toEqual([job]);
  }, 60000);
});

it.each(["native", "mpc"] as const)("pins the %s policy and sends custody the exact legacy co-signing digest", async kind => {
  const keys = [1, 2, 3].map(n => hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(n)))).sort();
  const policy: PqbPolicy = kind === "native" ? { kind, keys: [keys[0], keys[1], keys[2]] } : { kind, groupKey: keys[0] };
  const w = world(), owner = wallet(w.chain), manager = await managedProviders(w, owner);
  const { stateJson, ...descriptor } = generatePqb(policy);
  manager.state.set(descriptor.scriptHash, stateJson);
  const client = new QsbClient({ baseUrl: API, fetch: w.fetch, ...manager.providers });
  const { vault } = await client.vaults.create({ name: kind, descriptor: { config: "PQB", ...descriptor } });
  const pin = `qsb-policy:mainnet:${vault.scriptHash}`;
  expect(manager.rows.get(pin)).toBe(vault.configuration.publicStateHash);
  const before = w.requests.length;
  const prepared = await client.deposits.prepare(vault.id, {
    amount: 200000n, feeRate: "2", utxos: [{ txid: owner.fundingTxid, vout: 0 }],
  });
  // One vault is read on its own, never the whole list.
  expect(w.requests.slice(before).map(r => r.url).filter(url => /\/vaults(\?|$)/.test(url)))
    .toEqual([expect.stringMatching(new RegExp(`/vaults\\?id=${vault.id}$`))]);
  const signed = await manager.signer.signPsbt(owner.address, prepared.psbt, prepared.signInputs);
  const deposit = await client.deposits.submit(prepared, signed, { costAccepted: true });
  w.chain.mine(deposit.txid);
  const input = { vaultId: vault.id, destination: owner.address, feeRate: "3", costAccepted: true as const,
    ...(kind === "native" ? { helper: { txid: owner.fundingTxid, vout: 1 } } : {}) };
  manager.rows.set(pin, "corrupt");
  await expect(client.withdrawals.create(input)).rejects.toThrow("co-signing descriptor");
  manager.rows.delete(pin);
  const confirm = vi.spyOn(manager.providers.custody, "confirmVault").mockImplementation(async candidate => {
    if (candidate.publicStateJson !== descriptor.publicStateJson) throw new Error("Recovery descriptor mismatch");
  });
  if (kind === "mpc") {
    // A service can strip policy and recompute the configuration without changing the script.
    const state = JSON.parse(descriptor.publicStateJson);
    delete state.policy;
    const stripped = withVaultConfiguration({ ...vault, publicStateJson: JSON.stringify(state) });
    vi.spyOn(client as unknown as { vaultRecord(id: string): Promise<{ vaults: unknown[] }> }, "vaultRecord").mockResolvedValueOnce({ vaults: [stripped] });
    await expect(client.withdrawals.create(input)).rejects.toThrow("Recovery descriptor mismatch");
    expect(confirm).toHaveBeenCalledWith(stripped);
    // Only the deposit's record: nothing about the withdrawal was journaled.
    expect([...manager.rows.keys()]).toEqual([`qsb-deposit:mainnet:${vault.scriptHash}`]);
    expect(w.requests.some(r => r.method === "POST" && r.url.endsWith("/jobs"))).toBe(false);
  }
  confirm.mockClear();
  const { job } = await client.withdrawals.create(input);
  expect(confirm).toHaveBeenCalledOnce();
  expect(manager.rows.get(pin)).toBe(vault.configuration.publicStateHash);
  await solve(w.store, owner.address, job.id);
  const authorize = vi.spyOn(manager.providers.custody, "authorizeWithdrawal").mockRejectedValue(new Error("quorum pending"));
  await expect(client.withdrawals.assemble(job.id)).rejects.toThrow("quorum pending");
  const [request] = authorize.mock.calls[0];
  const tx = btc.Transaction.fromRaw(hex.decode(request.transaction), opts);
  tx.updateInput(input.helper ? 1 : 0, { finalScriptSig: hex.decode(vault.scriptHex) }, true);
  expect(request.pqbCosign).toEqual({ policy, sighashAll: hex.encode(hash256(concat(tx.toBytes(true, false), u32le(1)))) });
  expect(manager.rows.has(`qsb-assembly:mainnet:${vault.scriptHash}`)).toBe(true);
  for (const r of w.requests) expect(r.body).not.toContain(JSON.parse(stateJson).seed);
});

it("reads the vault list a page at a time", async () => {
  const w = world(), manager = await managedProviders(w, wallet(w.chain));
  const client = new QsbClient({ baseUrl: API, fetch: w.fetch, ...manager.providers });
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const vault = (n: number) => ({ id: uuid(n), config: "PQB", scriptHex: "51", scriptHash: "ab".repeat(32), publicStateJson: "{}", status: "unfunded" });
  const pages: Record<string, object> = {
    "/vaults?limit=50": { vaults: [vault(1)], resendable: [uuid(1)], noDeposit: [], strayPayments: [], next: uuid(1) },
    [`/vaults?limit=50&after=${uuid(1)}`]: { vaults: [vault(2)], resendable: [], noDeposit: [uuid(2)], strayPayments: [], next: null },
  };
  vi.spyOn((client as unknown as { session: { api(path: string): Promise<unknown> } }).session, "api").mockImplementation(async (path) => pages[path]);
  expect(await client.vaults.list()).toEqual({
    vaults: [vault(1), vault(2)], resendable: [uuid(1)], noDeposit: [uuid(2)], strayPayments: [],
  });
  // A server without paging answers with every vault and no cursor.
  pages["/vaults?limit=50"] = { vaults: [vault(1), vault(2)] };
  expect((await client.vaults.list()).vaults).toHaveLength(2);
  // An answer the SDK doesn't recognize is refused, not used.
  pages["/vaults?limit=50"] = { vaults: [{ id: uuid(1) }] };
  await expect(client.vaults.list()).rejects.toThrow("GET /vaults was not recognized");
  pages["/vaults?limit=50"] = { vaults: [], next: uuid(1) };
  pages[`/vaults?limit=50&after=${uuid(1)}`] = { vaults: [], next: uuid(1) };
  await expect(client.vaults.list()).rejects.toThrow("don't advance");
});
