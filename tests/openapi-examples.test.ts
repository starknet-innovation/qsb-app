import { createHash } from "node:crypto";
import { hex } from "@scure/base";
import * as btc from "@scure/btc-signer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../server/app";
import { BITCOIN_NETWORK } from "../src/lib/network";
import { outputScript } from "../src/lib/transactions";
import type { PublicVault, Withdrawal } from "../src/lib/model";
import { withVaultConfiguration } from "../src/lib/provenance";
import { settingMessage } from "../src/lib/signed-withdrawals";
import { grinderRelease } from "../src/lib/releases/registry.generated";
import { apiRoutes, shortenExample, stableJobFields, type ApiExamples } from "../server/openapi";
import { pqbVaultFields } from "./pqb-vault-fixture";
import { API, localQsb, solve, wallet, world } from "./sdk-fixture";
import { SERVICE_FEE_KEY } from "./service-fee-fixture";
import { loopbackTestSigner } from "./test-signer";

// Records one real exchange with createApp for every documented route and compares them with
// docs/api/examples.json, which server/openapi.ts puts in the document. After changing a route:
//   npx vitest run tests/openapi-examples.test.ts -u && npm run openapi
// The chain, miner and GPU search are the in-memory doubles of tests/sdk-fixture.ts.

type Json = Record<string, any>;
const START = Date.parse("2026-01-15T09:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.stubEnv("SOLVER_RELEASE_ID", grinderRelease.id);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Addresses of made-up key hashes: nobody holds a key for them. */
const address = (byte: number) =>
  btc.Address(BITCOIN_NETWORK).encode({ type: "wpkh", hash: new Uint8Array(20).fill(byte) });
const owner = address(1);
const destination = address(2);
const token = "A".repeat(43);
const opts = { allowUnknownInputs: true, allowUnknownOutputs: true };
const bearer = (value: string) => ({ "x-qsb-authorization": `Bearer ${value}` });

/** A miner quote with every field the server requires; the numbers are made up. */
const QUOTE = {
  submit_fee_rate: 1, market_rate: 2, slipstream_rate: 4, effective_rate: 4,
  multiplier: 2, discounted_multiplier: 2, multiplier_discount_percent: 0,
};

/** Random or test-only values in an exchange, each with the placeholder the examples show for it. */
const placeholders = new Map<string, string>([[API, "https://qsbvault.app"]]);
const present = (value: unknown) => {
  let text = JSON.stringify(value);
  for (const [actual, shown] of placeholders) text = text.replaceAll(actual, shown);
  // A job record also carries operational fields that can change; the document lists the stable ones.
  return JSON.parse(text, (_, item) =>
    item && typeof item === "object" && "manifestHash" in item && "attempt" in item
      ? Object.fromEntries(stableJobFields.filter((field) => field in item).map((field) => [field, item[field]]))
      : item,
  );
};

const recorded: ApiExamples = {};
async function setup(options: Parameters<typeof world>[0] = {}, key = token) {
  const w = world(options);
  await w.store.put({
    pk: `SESSION#${createHash("sha256").update(key).digest("hex")}`,
    sk: "AUTH", version: 0, owner, network: "mainnet",
    expiresAt: Math.floor(START / 1000) + 3600,
  });
  const source = new btc.Transaction(opts);
  source.addInput({ txid: new Uint8Array(32).fill(3), index: 0 });
  for (const value of [300_000n, 50_000n]) source.addOutputAddress(owner, value, BITCOIN_NETWORK);
  const fundingTxid = w.chain.add(hex.encode(source.toBytes(true, false)));
  w.chain.mine(fundingTxid);
  /** Call the route documented as `operationId` and record the exchange. */
  const call = async (operationId: string, status: number, input: {
    params?: Record<string, string>; query?: Record<string, string>; body?: unknown;
    app?: ReturnType<typeof createApp>; key?: string;
  } = {}): Promise<Json> => {
    const route = apiRoutes.find((r) => r.operationId === operationId)!;
    const path = route.path.replace(/:(\w+)/g, (_, name) => input.params![name]);
    const query = input.query ? `?${new URLSearchParams(input.query)}` : "";
    const response = await (input.app ?? w.app).request(`http://localhost${path}${query}`, {
      method: route.method.toUpperCase(),
      headers: { "content-type": "application/json", ...(route.auth ? bearer(input.key ?? key) : {}) },
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    });
    const body = await response.json();
    expect({ operationId, status: response.status, body }).toMatchObject({ status });
    if (input.body !== undefined) route.body!.parse(input.body);
    route.responses[status as 200]!.schema.parse(body);
    const example = (recorded[operationId] ??= { responses: {} });
    if (input.params) example.params = input.params;
    if (input.query) example.query = input.query;
    if (input.body !== undefined) example.request = input.body;
    example.responses[status] = body;
    return body;
  };
  return { ...w, fundingTxid, call };
}

function newVault(id: string, seed: number): PublicVault {
  return withVaultConfiguration({
    id, name: "Cold storage 1", createdAt: "2026-01-15T09:00:00.000Z", network: "mainnet",
    ...pqbVaultFields(seed), paymentAddress: owner, status: "unfunded",
  }) as PublicVault;
}
function signedDeposit(vault: PublicVault, input: string, change: bigint) {
  const tx = new btc.Transaction({ ...opts, version: 2 });
  tx.addInput({ txid: input, index: 0 });
  tx.addOutput({ amount: 200_000n, script: hex.decode(vault.scriptHex) });
  tx.addOutputAddress(owner, change, BITCOIN_NETWORK);
  tx.updateInput(0, { finalScriptWitness: [Uint8Array.of(0x30, 1), new Uint8Array(33).fill(2)] }, true);
  return hex.encode(tx.toBytes(true, true));
}

async function signIn() {
  const w = await setup();
  await w.call("createChallenge", 200, { body: { address: owner } }).then(({ id }) =>
    placeholders.set(id, "0b9f6a52-6c1e-4f0d-9a53-3d1c7e5b2a10"));
  // Verification needs a real signature, so a throwaway wallet signs its own challenge.
  const signer = wallet(w.chain);
  const other = await (await w.app.request("http://localhost/api/auth/challenge", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: signer.address }),
  })).json();
  const signature = await loopbackTestSigner(signer.wif, API).signMessage(signer.address, other.message);
  const { token: issued } = await w.call("verifyChallenge", 200, { body: { id: other.id, signature } });
  placeholders.set(other.id, "0b9f6a52-6c1e-4f0d-9a53-3d1c7e5b2a10");
  placeholders.set(signature, "<base64 BIP-322 signature>");
  placeholders.set(issued, "<session token>");
  // The setting takes the same wallet's signature of the change.
  placeholders.set(signer.address, owner);
  const { nextChange } = await w.call("getSignedWithdrawals", 200, { key: issued });
  const consent = await loopbackTestSigner(signer.wif, API).signMessage(signer.address, settingMessage(API, signer.address, true, nextChange));
  placeholders.set(consent, "<base64 BIP-322 signature>");
  await w.call("setSignedWithdrawals", 200, { key: issued, body: { required: true, change: nextChange, signature: consent } });
}

async function publicRoutes() {
  const w = await setup();
  Object.assign(w.rates, QUOTE);
  for (const operationId of ["getHealth", "getConfig", "getRates"]) await w.call(operationId, 200);
  const fee = createApp(w.store, { serviceFee: { publicKey: SERVICE_FEE_KEY, price: async () => "100000.00" } });
  const quote = await w.call("getServiceFee", 200, { app: fee });
  // The fixture's fee key is a published test key: show an address nobody holds.
  placeholders.set(quote.address, address(3));
}

async function depositAndWithdraw() {
  const w = await setup();
  const vaultId = "11111111-1111-4111-8111-111111111111", jobId = "22222222-2222-4222-8222-222222222222";
  const id = { params: { id: vaultId } }, job = { params: { id: jobId } };
  const vault = newVault(vaultId, 1);
  await w.call("createVault", 201, { body: vault });
  await w.call("listPaymentUtxos", 200);
  await w.call("checkPaymentInput", 200, { body: { txid: w.fundingTxid, vout: 0, value: "300000" } });
  vi.advanceTimersByTime(60_000);
  const rawTxHex = signedDeposit(vault, w.fundingTxid, 99_000n);
  const { vault: { funding } } = await w.call("submitFunding", 201, { ...id, body: { rawTxHex, amount: "200000", costAccepted: true } });
  await w.call("getSignedFunding", 200, id);
  await w.call("resubmitFunding", 201, { ...id, body: {} });
  vi.advanceTimersByTime(1_800_000);
  w.chain.mine(funding.txid);
  const { status: mined } = await w.call("getVaultFunding", 200, id);
  placeholders.set(mined.blockHash, `${"0".repeat(20)}${"a1".repeat(22)}`);
  await w.call("listVaults", 200);
  const manifest: Withdrawal = {
    vaultId, funding, helper: { txid: w.fundingTxid, vout: 1, value: "50000" },
    destination, outputScript: hex.encode(outputScript(destination)),
    outputValue: "235000", fee: "15000", idempotencyKey: jobId, costAccepted: true,
  };
  await w.call("cancelJob", 200, { params: { id: "55555555-5555-4555-8555-555555555555" } });
  await w.call("createJob", 201, { body: manifest });
  await w.call("createJob", 200, { body: manifest });
  await w.call("listJobs", 200);
  vi.advanceTimersByTime(60_000);
  await w.call("pauseJob", 200, job);
  vi.advanceTimersByTime(60_000);
  await w.call("resumeJob", 202, job);
  const solution = await solve(w.store, owner, jobId);
  await w.call("getSolvedResult", 200, job);
  const unsigned = await localQsb().qsb.assembleQsb("", manifest, solution);
  const tx = btc.Transaction.fromRaw(hex.decode(unsigned), opts);
  tx.updateInput(0, { finalScriptWitness: [Uint8Array.of(0x30, 1), new Uint8Array(33).fill(2)] }, true);
  const { txid } = await w.call("submitWithdrawal", 200, { ...job, body: { rawTxHex: hex.encode(tx.toBytes(true, true)) } });
  vi.advanceTimersByTime(900_000);
  w.chain.mine(txid);
  const { chain } = await w.call("getTransactionStatus", 200, { params: { id: txid } });
  placeholders.set(chain.blockHash, `${"0".repeat(20)}${"b2".repeat(22)}`);
  await w.call("getJobStatus", 200, job);
  vi.advanceTimersByTime(60_000);
  const first = await w.call("listEvents", 200, { query: { limit: "2" } });
  await w.call("listEvents", 200, { query: { after: first.next, limit: "2" } });
}

async function broadcastDeposit() {
  const w = await setup();
  const id = "33333333-3333-4333-8333-333333333333";
  const vault = newVault(id, 2);
  await w.app.request("http://localhost/api/vaults", {
    method: "POST", headers: { "content-type": "application/json", ...bearer(token) }, body: JSON.stringify(vault),
  });
  const txid = w.chain.add(signedDeposit(vault, w.fundingTxid, 99_000n));
  await w.call("recordFunding", 201, { params: { id }, body: { txid, amount: "200000", costAccepted: true } });
}

async function accountRoutes() {
  const w = await setup({ apiKeys: true });
  const minted = await w.call("createApiKey", 201, {
    body: { name: "Reporting", scopes: ["read"], expiresInDays: 30 },
  });
  placeholders.set(minted.key, "qsb_mainnet_<43 base64url characters>");
  placeholders.set(minted.apiKey.id, "44444444-4444-4444-8444-444444444444");
  await w.call("listApiKeys", 200);
  await w.call("revokeApiKey", 200, { params: { id: minted.apiKey.id }, body: {} });

  const hooks = createApp(w.store, {
    webhooks: {
      resolve: async () => [{ address: "93.184.215.14", family: 4 }],
      transport: async () => ({ status: 204 }),
    },
  });
  const created = await w.call("createWebhook", 201, {
    app: hooks, body: { url: "https://custodian.example/qsb-events", events: ["withdrawal.awaiting_authorization", "withdrawal.confirmed"] },
  });
  placeholders.set(created.secret, "whsec_<43 base64url characters>");
  placeholders.set(created.webhook.id, "wh_0123456789abcdef01234567");
  await w.call("listWebhooks", 200, { app: hooks });
  await w.call("deleteWebhook", 200, { app: hooks, params: { id: created.webhook.id } });
  // Last: it ends the session the other calls use.
  await w.call("signOut", 200, { body: {} });
}

it("matches docs/api/examples.json, one accepted exchange per route", async () => {
  await signIn();
  await publicRoutes();
  await depositAndWithdraw();
  await broadcastDeposit();
  await accountRoutes();
  expect(Object.keys(recorded).sort()).toEqual(apiRoutes.map((r) => r.operationId).sort());
  for (const route of apiRoutes)
    expect({ route: route.operationId, statuses: Object.keys(recorded[route.operationId].responses) }).toEqual({
      route: route.operationId, statuses: Object.keys(route.responses),
    });
  const shown = shortenExample(present(recorded));
  await expect(`${JSON.stringify(shown, null, 2)}\n`).toMatchFileSnapshot("../docs/api/examples.json");
});
