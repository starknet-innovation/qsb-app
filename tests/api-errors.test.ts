import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { z } from "zod";
import { ExecutionsClient } from "@google-cloud/workflows";
import { createApp } from "../server/app";
import type { ServiceFeeDependencies } from "../server/service-fee";
import { SERVICE_FEE_KEY } from "./service-fee-fixture";
import {
  API_ERROR_CODES,
  attachedApiErrorCode,
  attachedCodeStatusOf,
  withApiErrorCode,
  type ApiErrorCode,
} from "../server/api-errors";
import { apiRoutes, routeErrors } from "../server/openapi";
import { Conflict, MemoryStore, scriptReservation } from "../server/store";
import { ChainError, Esplora } from "../server/chain";
import { ConsensusError } from "../server/consensus";
import {
  MinerAuthenticationError,
  MinerHttpError,
  Slipstream,
  type MinerCredential,
} from "../server/providers";
import {
  buildStoredSpendRecord,
  type StoredSpendRecord,
} from "../server/job-spend-record";
import { BITCOIN_NETWORK, NETWORK_CONFIG } from "../src/lib/network";
import { outputScript } from "../src/lib/transactions";
import { canonicalManifest, type Job, type PublicVault, type Withdrawal } from "../src/lib/model";
import { withVaultConfiguration } from "../src/lib/provenance";
import { adoptPqb } from "../src/lib/pqb";
import { GPU_SECONDS_SK, type OwnerLimits } from "../server/owner-limits";
import { grinderRelease as servedRelease } from "../src/lib/releases/registry.generated";
import qsbSolverRelease from "../src/lib/releases/qsb-solver-pqb-aws-sm86-v0-2-0.json";
import { pqbVaultFields } from "./pqb-vault-fixture";

// Hermetic: the chain is a real Esplora over an in-memory fetch, the miner and
// consensus are fakes, and a seeded session stands in for sign-in.
const opts = { allowUnknownInputs: true, allowUnknownOutputs: true };
const owner = btc
  .Address(BITCOIN_NETWORK)
  .encode({ type: "wpkh", hash: new Uint8Array(20).fill(1) });
const pk = `OWNER#${owner}`;
const token = "A".repeat(43);
const vaultId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const { scriptHex } = pqbVaultFields();
const manifest: Withdrawal = {
  vaultId,
  funding: { txid: "33".repeat(32), vout: 0, value: "100000" },
  helper: { txid: "44".repeat(32), vout: 1, value: "10000" },
  destination: owner,
  outputScript: hex.encode(outputScript(owner)),
  outputValue: "90000",
  fee: "20000",
  idempotencyKey: jobId,
  costAccepted: true,
};
const solution = {
  sequence: 0x80000000,
  locktime: 500000000,
  round1: [0, 1, 2, 3, 4, 5, 6, 7, 8],
  round2: [9, 10, 11, 12, 13, 14, 15, 16, 17],
};
function vault(overrides: Partial<PublicVault> = {}): PublicVault {
  return {
    ...withVaultConfiguration({
    id: vaultId,
    name: "cold",
    createdAt: "2026-09-24T00:00:00.000Z",
    network: "mainnet",
    ...pqbVaultFields(),
    paymentAddress: owner,
    status: "unfunded",
    }),
    ...overrides,
  };
}
/** A vault the server would register: its public state passes validation. */
const registrable = vault;
/** A Config A vault: a row that predates this deployment, or a registration it refuses. */
function configAVault(overrides: Partial<PublicVault> = {}): PublicVault {
  const script = "51".repeat(100);
  return {
    ...withVaultConfiguration({
      ...vault(),
      config: "A",
      scriptHex: script,
      scriptHash: createHash("sha256").update(Buffer.from(script, "hex")).digest("hex"),
      publicStateJson: JSON.stringify({ config: "A", hash_mode: "sha256", n: 150, round_sigs: [], full_script_hex: script }),
    }),
    ...overrides,
  };
}
function job(overrides: Partial<Job> & Record<string, unknown> = {}): Job {
  return {
    id: jobId,
    owner,
    vaultId,
    createdAt: "2026-09-24T00:00:00.000Z",
    updatedAt: "2026-09-24T00:00:00.000Z",
    status: "awaiting_authorization",
    stage: "verification",
    manifest,
    manifestHash: "ab".repeat(32),
    attempt: 0,
    computeSeconds: 0,
    revision: 0,
    ...overrides,
  } as Job;
}
/** The withdrawal the stored job approves, with placeholder witness bytes. */
function signedWithdrawal(record: StoredSpendRecord): string {
  const tx = new btc.Transaction({ ...opts, version: 1, lockTime: record.locktime });
  tx.addInput({ txid: record.helper!.txid, index: record.helper!.vout, sequence: 0xfffffffe });
  tx.addInput({ txid: record.funding.txid, index: record.funding.vout, sequence: record.sequence });
  tx.addOutput({ script: hex.decode(record.outputScript), amount: BigInt(record.outputValue) });
  tx.updateInput(0, { finalScriptWitness: [Uint8Array.of(0x30, 0x01), Uint8Array.of(0x02)] }, true);
  tx.updateInput(1, { finalScriptSig: Uint8Array.of(0x01) }, true);
  return hex.encode(tx.toBytes(true, true));
}
const tx = (raw: string) => btc.Transaction.fromRaw(hex.decode(raw), opts);
/** A deposit paying `value` to the vault script at output 0, with a placeholder witness; `extra` outputs follow. */
function deposit(value = 50_000n, extra: Uint8Array[] = []) {
  const tx = new btc.Transaction({ ...opts, version: 2 });
  tx.addInput({ txid: new Uint8Array(32).fill(9), index: 0 });
  tx.addOutput({ amount: value, script: hex.decode(scriptHex) });
  for (const script of extra) tx.addOutput({ amount: 1n, script });
  tx.updateInput(0, { finalScriptWitness: [new Uint8Array(72).fill(1), new Uint8Array(33).fill(2)] }, true);
  return hex.encode(tx.toBytes(true, true));
}

async function setup() {
  const store = new MemoryStore();
  await store.put({
    pk: `SESSION#${createHash("sha256").update(token).digest("hex")}`,
    sk: "AUTH",
    version: 0,
    owner,
    network: "mainnet",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  // Unrouted chain paths answer 500, like a failing provider.
  const routes = new Map<string, () => Response>();
  const chain = new Esplora("https://chain.test", async (input) => {
    const route = routes.get(new URL(String(input)).pathname);
    return route ? route() : new Response("", { status: 500 });
  });
  const miner = {
    rates: vi.fn(async (): Promise<unknown> => ({ submit_fee_rate: 0, slipstream_rate: 0.001 })),
    status: vi.fn(async (): Promise<unknown> => {
      throw new Error("unknown");
    }),
    credential: vi.fn(
      (): Promise<MinerCredential> =>
        new Slipstream("https://slipstream.mara.com", async () => undefined).credential(),
    ),
    submit: vi.fn(async () => ({ status: "success" })),
    submitFunding: vi.fn(async () => ({ status: "success" })),
    seen: vi.fn(async () => false),
  };
  const consensus = { verify: vi.fn(async () => {}) };
  // Webhook DNS and HTTP stay in the process: a public documentation-free address, no sends.
  const webhooks = {
    resolve: vi.fn(async (_host: string, _timeoutMs: number) => [{ address: "93.184.215.14", family: 4 }]),
    transport: vi.fn(async () => ({ status: 204 })),
  };
  const deps = {
    chain,
    miner: miner as unknown as Slipstream,
    consensus,
    enabled: true,
    exactSubmit: true,
    webhooks,
    apiKeys: false,
    ownerLimits: undefined as OwnerLimits | undefined,
    serviceFee: { publicKey: "" } as ServiceFeeDependencies,
  };
  const calls: { method: string; path: string }[] = [];
  const call = (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    // `raw` sends a body as is; `stream` sends it without a length, so bodyLimit counts it.
    options: { auth?: string | null; app?: Partial<typeof deps>; raw?: string; stream?: string; headers?: Record<string, string> } = {},
  ) => {
    calls.push({ method: method.toLowerCase(), path: "/api" + path });
    const auth = options.auth === undefined ? token : options.auth;
    return createApp(store, { ...deps, ...options.app }).request(
      new Request("http://localhost/api" + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(auth ? { authorization: "Bearer " + auth } : {}),
          ...options.headers,
        },
        body:
          options.stream !== undefined
            ? new Blob([options.stream]).stream()
            : (options.raw ?? (body === undefined ? undefined : JSON.stringify(body))),
        ...(options.stream !== undefined ? { duplex: "half" } : {}),
      }),
    );
  };
  const putVault = (overrides: Partial<PublicVault> = {}, extra = {}) =>
    store.put({ pk, sk: `VAULT#${vaultId}`, version: 0, vault: vault(overrides), ...extra });
  const putJob = (overrides: Partial<Job> & Record<string, unknown> = {}, extra = {}) =>
    store.put({ pk, sk: `JOB#${jobId}`, version: 0, job: job(overrides), ...extra });
  return { store, routes, chain, miner, consensus, webhooks, calls, call, putVault, putJob };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
const genesis = (f: Fixture, hash = NETWORK_CONFIG.genesisHash) =>
  f.routes.set("/block-height/0", () => new Response(hash));
const confirmedVault = { status: "confirmed" as const, funding: manifest.funding };
const readyToSubmit = async (f: Fixture, overrides: Partial<Job> = {}) => {
  const stored = job({ solution, ...overrides });
  await f.store.put({ pk, sk: `JOB#${jobId}`, version: 0, job: stored });
  // The stored solution is a Config A one, so its vault is a Config A row.
  await f.putVault(configAVault(confirmedVault));
  vi.spyOn(f.chain, "unspent").mockResolvedValue({ previousTxHex: "00", confirmations: 1 });
  return { rawTxHex: signedWithdrawal(buildStoredSpendRecord(stored)) };
};
const other = "33333333-3333-4333-8333-333333333333";
const keysOn = { app: { apiKeys: true } };
/** Seed an API key's lookup row directly and return the key. */
const seedKey = async (f: Fixture, fields: Record<string, unknown> = {}) => {
  const key = `qsb_mainnet_${"K".repeat(43)}`;
  await f.store.put({
    pk: `APIKEY#${createHash("sha256").update(key).digest("hex")}`,
    sk: "AUTH",
    version: 0,
    owner,
    id: other,
    scopes: ["read"],
    network: "mainnet",
    createdAt: "2026-09-24T00:00:00.000Z",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    revoked: false,
    ...fields,
  });
  return { ...keysOn, auth: key };
};
const ownerOff: OwnerLimits = { allowlist: null, maxActiveJobs: null, maxGpuSeconds: null };
/** A confirmed-looking previous transaction with one 70000 sat output to the owner, served by the chain. */
const previousTx = (f: Fixture) => {
  const previous = new btc.Transaction(opts);
  previous.addInput({ txid: new Uint8Array(32).fill(5), index: 0 });
  previous.addOutputAddress(owner, 70_000n, BITCOIN_NETWORK);
  genesis(f);
  f.routes.set(`/tx/${previous.id}/hex`, () => new Response(hex.encode(previous.toBytes(true, true))));
  return previous.id;
};
/** Serve the previous transaction as confirmed, and its output 0 as spent or not. */
const confirmedPrevious = (f: Fixture, spent: boolean) => {
  const id = previousTx(f);
  f.routes.set(`/tx/${id}/status`, () => Response.json({ confirmed: true, block_height: 10, block_hash: "ee".repeat(32) }));
  f.routes.set("/block-height/10", () => new Response("ee".repeat(32)));
  f.routes.set("/blocks/tip/height", () => new Response("12"));
  f.routes.set(`/tx/${id}/outspend/0`, () => Response.json({ spent }));
  return id;
};
/** A vault holding a submitted deposit whose stored bytes the server can resend. */
const resendable = async (f: Fixture) => {
  const raw = deposit();
  await f.putVault({ status: "submitted", funding: { txid: tx(raw).id, vout: 0, value: "50000" } }, { fundingRawTxHex: raw });
};
/** A real Slipstream whose HTTP answers come from `answer`; the credential needs no secret. */
const slipstreamWith = (answer: () => Response) => {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  return new Slipstream("https://slipstream.mara.com", async () => undefined);
};

// Each case drives one error path. Together they cover every listed code.
const cases: [ApiErrorCode, number, (f: Fixture) => Response | Promise<Response>][] = [
  ["invalid_request", 400, (f) => f.call("POST", "/auth/challenge", {})],
  ["app_origin_unavailable", 503, (f) => {
    // On Cloud Run without APP_ORIGIN. createApp reads both
    // variables when it's built, which f.call does before it returns.
    const saved = { service: process.env.K_SERVICE, origin: process.env.APP_ORIGIN };
    process.env.K_SERVICE = "qsb-api";
    delete process.env.APP_ORIGIN;
    try {
      return f.call("POST", "/auth/challenge", { address: owner });
    } finally {
      if (saved.service === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = saved.service;
      if (saved.origin !== undefined) process.env.APP_ORIGIN = saved.origin;
    }
  }],
  ["request_too_large", 413, (f) => f.call("POST", "/auth/challenge", { address: "x".repeat(200_000) })],
  ["invalid_request", 400, (f) => f.call("POST", "/auth/challenge", undefined, { raw: "{" })],
  ["request_too_large", 413, (f) => f.call("POST", "/auth/challenge", undefined, { stream: JSON.stringify({ address: "x".repeat(200_000) }) })],
  ["internal_error", 500, (f) => {
    vi.spyOn(f.chain, "paymentUtxos").mockRejectedValue(new Error("unexpected"));
    return f.call("GET", "/payment-utxos");
  }],
  ["network_mismatch", 400, (f) => f.call("POST", "/auth/challenge", { address: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx" })],
  ["challenge_expired", 401, (f) => f.call("POST", "/auth/verify", { id: other, signature: "aa" })],
  ["signature_invalid", 401, async (f) => {
    const { id } = await (await f.call("POST", "/auth/challenge", { address: owner })).json();
    return f.call("POST", "/auth/verify", { id, signature: "aa" });
  }],
  ["auth_required", 401, (f) => f.call("GET", "/vaults", undefined, { auth: null })],
  ["session_expired", 401, (f) => f.call("GET", "/vaults", undefined, { auth: "B".repeat(43) })],
  ["api_key_invalid", 401, (f) => f.call("GET", "/vaults", undefined, { ...keysOn, auth: `qsb_mainnet_${"U".repeat(43)}` })],
  ["api_key_revoked", 401, async (f) => f.call("GET", "/vaults", undefined, await seedKey(f, { revoked: true }))],
  ["api_key_not_allowed", 403, async (f) => f.call("GET", "/api-keys", undefined, await seedKey(f))],
  ["api_key_scope_denied", 403, async (f) => f.call("POST", "/vaults", {}, await seedKey(f))],
  ["api_key_limit_reached", 409, async (f) => {
    for (let i = 0; i < 10; i++)
      await f.store.put({ pk, sk: `APIKEY#${i}`, version: 0, revoked: false, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    return f.call("POST", "/api-keys", { name: "ci", scopes: ["read"] }, keysOn);
  }],
  ["api_key_not_found", 404, (f) => f.call("POST", `/api-keys/${other}/revoke`, {}, keysOn)],
  ["api_keys_disabled", 503, (f) => f.call("POST", "/api-keys", { name: "ci", scopes: ["read"] })],
  ["miner_rate_unavailable", 503, (f) => {
    f.miner.rates.mockRejectedValue(new Error("down"));
    return f.call("GET", "/rates");
  }],
  ["service_fee_not_offered", 404, (f) => f.call("GET", "/service-fee")],
  ["service_fee_price_unavailable", 503, (f) =>
    f.call("GET", "/service-fee", undefined, {
      app: { serviceFee: { publicKey: SERVICE_FEE_KEY, price: async () => { throw new Error("down"); } } },
    })],
  ["vault_invalid", 400, (f) => f.call("POST", "/vaults", vault({ paymentAddress: "bc1qunrelatedowner0000" }))],
  ["vault_script_registered", 409, async (f) => {
    genesis(f);
    f.routes.set(`/scripthash/${registrable().scriptHash}`, () =>
      Response.json({ chain_stats: { funded_txo_count: 0 }, mempool_stats: { funded_txo_count: 0 } }),
    );
    await f.store.put(scriptReservation("bc1qanotherowner", { id: other, scriptHash: registrable().scriptHash }));
    return f.call("POST", "/vaults", registrable());
  }],
  ["vault_secrets_reused", 409, async (f) => {
    // One public synthetic seed under v0 (registered) and v1 (refused): the same HORS commitments.
    const pqbVault = (version?: string, id = vaultId) => {
      const g = adoptPqb(JSON.stringify({ config: "PQB", seed: "11".repeat(32), ...(version ? { version } : {}) }));
      return withVaultConfiguration({ ...vault(), id, config: "PQB", scriptHex: g.scriptHex, scriptHash: g.scriptHash,
        publicStateJson: g.publicStateJson });
    };
    await f.putVault(pqbVault());
    const reused = pqbVault("v1", other);
    genesis(f);
    f.routes.set(`/scripthash/${reused.scriptHash}`, () =>
      Response.json({ chain_stats: { funded_txo_count: 0 }, mempool_stats: { funded_txo_count: 0 } }),
    );
    return f.call("POST", "/vaults", reused);
  }],
  ["vault_script_paid", 409, (f) => {
    genesis(f);
    f.routes.set(`/scripthash/${registrable().scriptHash}`, () =>
      Response.json({ chain_stats: { funded_txo_count: 0 }, mempool_stats: { funded_txo_count: 1 } }),
    );
    return f.call("POST", "/vaults", registrable());
  }],
  ["vault_not_served", 409, (f) => f.call("POST", "/vaults", configAVault())],
  ["vault_not_served", 409, async (f) => {
    await f.putVault(configAVault());
    return f.call("POST", `/vaults/${vaultId}/fund`, { txid: "ab".repeat(32), amount: "50000", costAccepted: true });
  }],
  ["vault_not_served", 409, async (f) => {
    await f.putVault(configAVault());
    return f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true });
  }],
  ["vault_not_served", 409, async (f) => {
    await f.putVault(configAVault({ status: "submitted", funding: { txid: "ab".repeat(32), vout: 0, value: "50000" } }), { fundingRawTxHex: "00" });
    return f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {});
  }],
  ["vault_not_served", 409, async (f) => {
    await f.putVault(configAVault({ status: "submitted", funding: { txid: "ab".repeat(32), vout: 0, value: "50000" } }), { fundingRawTxHex: "00" });
    return f.call("GET", `/vaults/${vaultId}/fund/signed`);
  }],
  ["operations_disabled", 503, (f) => f.call("POST", `/vaults/${vaultId}/fund`, {}, { app: { enabled: false } })],
  ["submit_disabled", 503, (f) => f.call("POST", `/vaults/${vaultId}/fund/submit`, {}, { app: { exactSubmit: false } })],
  ["vault_not_found", 404, (f) => f.call("GET", `/vaults/${other}/funding`)],
  ["network_mismatch", 409, async (f) => {
    // A stored row recorded for another network.
    await f.putVault({ network: "testnet4" as never });
    return f.call("GET", `/vaults/${vaultId}/funding`);
  }],
  ["vault_not_funded", 409, async (f) => {
    await f.putVault();
    return f.call("GET", `/vaults/${vaultId}/funding`);
  }],
  ["funding_intent_exists", 409, async (f) => {
    await f.putVault({ status: "submitted" });
    return f.call("POST", `/vaults/${vaultId}/fund`, { txid: "ab".repeat(32), amount: "50000", costAccepted: true });
  }],
  ["funding_intent_exists", 409, async (f) => {
    await f.putVault({ status: "submitted", funding: { txid: "ab".repeat(32), vout: 0, value: "50000" } }, { fundingRawTxHex: "00" });
    return f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true });
  }],
  ["funding_transaction_invalid", 409, (f) => f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: "00", amount: "50000", costAccepted: true })],
  ["funding_transaction_invalid", 409, async (f) => {
    await f.putVault();
    return f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(49_999n), amount: "50000", costAccepted: true });
  }],
  ["vault_not_found", 409, (f) => f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true })],
  ["signed_deposit_not_found", 404, async (f) => {
    await f.putVault();
    return f.call("GET", `/vaults/${vaultId}/fund/signed`);
  }],
  ["chain_transaction_not_found", 409, async (f) => {
    await f.putVault();
    genesis(f);
    f.routes.set(`/tx/${"ab".repeat(32)}/hex`, () => new Response("", { status: 404 }));
    return f.call("POST", `/vaults/${vaultId}/fund`, { txid: "ab".repeat(32), amount: "50000", costAccepted: true });
  }],
  ["chain_unavailable", 503, (f) => f.call("GET", "/payment-utxos")],
  ["chain_unavailable", 503, (f) => {
    f.routes.set("/block-height/0", () => new Response("", { status: 429 }));
    return f.call("GET", "/payment-utxos");
  }],
  ["chain_error", 409, (f) => {
    genesis(f, "00".repeat(32));
    return f.call("GET", "/payment-utxos");
  }],
  ["input_mismatch", 409, (f) => f.call("POST", "/payment-input", { txid: previousTx(f), vout: 0, value: "69999" })],
  ["input_unconfirmed", 409, (f) => {
    const id = previousTx(f);
    f.routes.set(`/tx/${id}/status`, () => Response.json({ confirmed: false }));
    f.routes.set(`/tx/${id}/outspend/0`, () => Response.json({ spent: false }));
    return f.call("POST", "/payment-input", { txid: id, vout: 0, value: "70000" });
  }],
  ["input_spent", 409, (f) => f.call("POST", "/payment-input", { txid: confirmedPrevious(f, true), vout: 0, value: "70000" })],
  ["vault_not_confirmed", 409, async (f) => {
    await f.putVault({ status: "submitted", funding: manifest.funding });
    return f.call("POST", "/jobs", manifest);
  }],
  ["withdrawal_signature_required", 403, async (f) => {
    await f.store.put({ pk, sk: "SETTINGS#SIGNED_WITHDRAWALS", version: 0, required: true });
    return f.call("POST", "/jobs", manifest);
  }],
  ["withdrawal_signature_invalid", 403, async (f) => {
    await f.store.put({ pk, sk: "SETTINGS#SIGNED_WITHDRAWALS", version: 0, required: true });
    return f.call("POST", "/jobs", manifest, { headers: { "x-qsb-withdrawal-signature": "aa" } });
  }],
  ["setting_changed", 409, (f) => f.call("POST", "/account/signed-withdrawals", { required: true, change: 5, signature: "aa" })],
  ["setting_signature_invalid", 403, (f) => f.call("POST", "/account/signed-withdrawals", { required: true, change: 0, signature: "aa" })],
  ["withdrawal_invalid", 409, async (f) => {
    await f.putVault({ status: "confirmed", funding: { ...manifest.funding, vout: 1 } });
    return f.call("POST", "/jobs", manifest);
  }],
  ["solver_not_served", 503, async (f) => {
    vi.stubEnv("SOLVER_RELEASE_ID", "");
    await f.putVault(confirmedVault);
    return f.call("POST", "/jobs", manifest);
  }],
  ["solver_not_served", 503, async (f) => {
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    await f.putVault(configAVault(confirmedVault));
    return f.call("POST", "/jobs", manifest);
  }],
  ["solver_not_served", 503, async (f) => {
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    await f.putVault(confirmedVault);
    return f.call("POST", "/jobs", { ...manifest, solverReleaseId: qsbSolverRelease.id });
  }],
  ["idempotency_conflict", 409, async (f) => {
    await f.putJob();
    return f.call("POST", "/jobs", manifest);
  }],
  ["invalid_request", 400, (f) => f.call("POST", `/jobs/${jobId}/pause`, {}, { headers: { "idempotency-key": "short" } })],
  ["idempotency_conflict", 409, async (f) => {
    await f.putVault();
    const headers = { "idempotency-key": "deposit-attempt-1" };
    await f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true }, { headers });
    return f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(49_999n), amount: "49999", costAccepted: true }, { headers });
  }],
  ["idempotency_in_progress", 409, async (f) => {
    await f.putVault();
    let release!: () => void;
    f.miner.submitFunding.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ status: "success" }))),
    );
    const request = () =>
      f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true }, { headers: { "idempotency-key": "deposit-attempt-1" } });
    const first = request();
    await vi.waitFor(() => expect(f.miner.submitFunding).toHaveBeenCalled());
    const busy = await request();
    release();
    await first;
    return busy;
  }],
  ["owner_not_allowlisted", 403, (f) =>
    f.call("POST", "/jobs", manifest, { app: { ownerLimits: { ...ownerOff, allowlist: new Set([other]) } } })],
  ["owner_active_withdrawal_limit", 429, async (f) => {
    await f.putJob({ status: "paused", stage: "pinning" });
    await f.store.put({ pk, sk: `JOB#${other}`, version: 0, job: job({ id: other, status: "searching" }) });
    return f.call("POST", `/jobs/${jobId}/resume`, {}, { app: { ownerLimits: { ...ownerOff, maxActiveJobs: 1 } } });
  }],
  ["owner_gpu_budget_reached", 429, async (f) => {
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    await f.putVault(confirmedVault);
    vi.spyOn(f.chain, "unspent").mockResolvedValue({ previousTxHex: "00", confirmations: 1 });
    await f.store.put({ pk, sk: GPU_SECONDS_SK, version: 0, reservedSeconds: 3600 });
    return f.call("POST", "/jobs", manifest, { app: { ownerLimits: { ...ownerOff, maxGpuSeconds: 3600 } } });
  }],
  ["owner_limits_invalid", 503, (f) => {
    vi.stubEnv("QSB_OWNER_MAX_ACTIVE_JOBS", "two");
    return f.call("POST", "/jobs", manifest);
  }],
  ["job_not_found", 404, (f) => f.call("GET", `/jobs/${jobId}/status`)],
  ["job_not_found", 409, (f) => f.call("POST", `/jobs/${jobId}/submit`, { rawTxHex: "00" })],
  ["withdrawal_cancelled", 409, async (f) => {
    expect((await f.call("POST", `/jobs/${jobId}/cancel`)).status).toBe(200);
    return f.call("POST", "/jobs", manifest);
  }],
  ["withdrawal_exists", 409, async (f) => {
    await f.putJob({ status: "queued" });
    return f.call("POST", `/jobs/${jobId}/cancel`);
  }],
  ["job_unsupported", 409, async (f) => {
    // A stored job naming another owner isn't this owner's coordinator withdrawal.
    await f.putJob({ owner: "someone-else" });
    return f.call("POST", `/jobs/${jobId}/submit`, { rawTxHex: "00" });
  }],
  ["job_state_invalid", 409, async (f) => {
    await f.putJob({ status: "confirmed" });
    return f.call("POST", `/jobs/${jobId}/pause`);
  }],
  ["job_state_invalid", 409, async (f) =>
    f.call("POST", `/jobs/${jobId}/submit`, await readyToSubmit(f, { status: "searching" })),
  ],
  ["state_conflict", 409, async (f) => {
    await f.putJob({ status: "queued" });
    vi.spyOn(f.store, "put").mockRejectedValue(new Conflict());
    return f.call("POST", `/jobs/${jobId}/pause`);
  }],
  ["solved_result_unavailable", 404, async (f) => {
    await f.putJob({ status: "searching" });
    return f.call("GET", `/jobs/${jobId}/solved-result`);
  }],
  ["reconcile_required", 409, async (f) => {
    await f.putJob({ status: "paused", error: "Submission outcome unknown. Reconcile compute provider before resuming." });
    return f.call("POST", `/jobs/${jobId}/resume`);
  }],
  ["operator_review_required", 409, async (f) => {
    await f.putJob({ status: "paused", error: "Search range exhausted." });
    return f.call("POST", `/jobs/${jobId}/resume`);
  }],
  ["intent_not_found", 404, (f) => f.call("GET", `/transactions/${"cd".repeat(32)}/status`)],
  ["intent_conflict", 409, async (f) => {
    await f.putJob({ txid: "cd".repeat(32) });
    await f.store.put({ pk, sk: `TX#${"cd".repeat(32)}`, version: 0, kind: "exact-withdrawal", jobId: other, txid: "cd".repeat(32) });
    return f.call("GET", `/jobs/${jobId}/status`);
  }],
  ["intent_conflict", 409, async (f) =>
    f.call("POST", `/jobs/${jobId}/submit`, await readyToSubmit(f, { txid: "cd".repeat(32) })),
  ],
  ["inclusion_check_failed", 409, async (f) => {
    await f.store.put({ pk, sk: `TX#${"cd".repeat(32)}`, version: 0, txid: "cd".repeat(32), status: "submitted" });
    f.miner.status.mockResolvedValue({ transaction: { txid: "cd".repeat(32), status: { confirmed: "yes" } } });
    return f.call("GET", `/transactions/${"cd".repeat(32)}/status`);
  }],
  ["exact_spend_mismatch", 409, async (f) => {
    await f.putJob({ solution });
    return f.call("POST", `/jobs/${jobId}/submit`, { rawTxHex: "00" });
  }],
  ["job_state_invalid", 409, async (f) => {
    await f.putJob({ status: "searching", stage: "pinning" });
    return f.call("POST", `/jobs/${jobId}/submit`, { rawTxHex: "00" });
  }],
  ["consensus_rejected", 409, async (f) => {
    const body = await readyToSubmit(f);
    f.consensus.verify.mockRejectedValue(new ConsensusError());
    return f.call("POST", `/jobs/${jobId}/submit`, body);
  }],
  ["miner_unavailable", 503, async (f) => {
    const body = await readyToSubmit(f);
    f.miner.credential.mockRejectedValue(new MinerAuthenticationError("Miner API credential is unavailable. Contact the service operator."));
    return f.call("POST", `/jobs/${jobId}/submit`, body);
  }],
  ["webhook_url_invalid", 400, (f) => f.call("POST", "/webhooks", { url: "http://hooks.example.com/" })],
  ["webhook_url_forbidden", 400, (f) => f.call("POST", "/webhooks", { url: "https://169.254.169.254/" })],
  ["webhook_url_unresolvable", 400, (f) => {
    f.webhooks.resolve.mockResolvedValue([]);
    return f.call("POST", "/webhooks", { url: "https://gone.example.com/" });
  }],
  ["webhook_limit_reached", 409, async (f) => {
    for (let i = 0; i < 5; i++) await f.call("POST", "/webhooks", { url: `https://hooks.example.com/${i}` });
    return f.call("POST", "/webhooks", { url: "https://hooks.example.com/6" });
  }],
  ["webhook_not_found", 404, (f) => f.call("POST", "/webhooks/wh_missing/delete")],
];

const parse = (file: string) =>
  ts.createSourceFile(file, readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const text = (node: ts.Node | undefined) =>
  node === undefined ? "-" : ts.isStringLiteral(node) ? node.text : node.getText().replace(/\s+/g, " ");
/** The route (`POST /api/jobs`) or function a node sits in. */
function where(node: ts.Node): string {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && at.expression.expression.getText() === "app") {
      const [path] = at.arguments;
      const method = at.expression.name.text;
      return path && ts.isStringLiteral(path) ? `${method.toUpperCase()} ${path.text}` : method;
    }
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText();
    if (
      ts.isVariableDeclaration(at) &&
      ts.isIdentifier(at.name) &&
      at.initializer &&
      (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))
    )
      return at.name.text;
    // withApiErrorCode only wraps: a site inside it belongs to the function around it.
    if (ts.isCallExpression(at) && ts.isIdentifier(at.expression) && !["apiError", "withApiErrorCode"].includes(at.expression.text))
      return at.expression.text;
  }
  return "module";
}
/** server/app.ts and the server modules it imports, directly or not, relative to server/. */
function appModules(): string[] {
  const seen = new Set<string>();
  const pending = ["server/app.ts"];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    parse(file).forEachChild((node) => {
      if (!ts.isImportDeclaration(node) || node.importClause?.isTypeOnly) return;
      const specifier = (node.moduleSpecifier as ts.StringLiteral).text;
      const resolved = path.posix.join(path.posix.dirname(file), `${specifier}.ts`);
      if (specifier.startsWith(".") && resolved.startsWith("server/") && existsSync(new URL(`../${resolved}`, import.meta.url)))
        pending.push(resolved);
    });
  }
  return [...seen].map((file) => file.slice("server/".length)).sort();
}
/**
 * Every error site on the default routes, as "file | where | status | code | message":
 * each apiError call in app.ts, each code attached with withApiErrorCode (with the status
 * its code sets, if it sets one: "503 attached"), and each
 * thrown class app.onError answers for (ChainError and its subclasses, Conflict,
 * ConsensusError, SubmitDisabled, MinerAuthenticationError, MinerInclusionError), in
 * app.ts and the server modules it imports.
 */
function errorSites(): string[] {
  const sites: string[] = [];
  const chainErrors: Record<string, string> = { ChainError: "chain_error", ChainNotFound: "chain_transaction_not_found", WithdrawalConflict: "chain_error" };
  // The code app.onError gives each class; a MinerInclusionError's depends on its message.
  const classCodes: Record<string, (message: string) => ApiErrorCode> = {
    Conflict: () => "state_conflict",
    ConsensusError: () => "consensus_rejected",
    SubmitDisabled: () => "submit_disabled",
    MinerAuthenticationError: () => "miner_unavailable",
    OwnerLimitsInvalid: () => "owner_limits_invalid",
    MinerInclusionError: (message) => (message === "ExactSpendMismatch" ? "exact_spend_mismatch" : "inclusion_check_failed"),
  };
  const files = appModules();
  for (const name of files) {
    const file = `server/${name}`;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const [, status, code, message] = node.arguments;
        if (node.expression.text === "apiError")
          sites.push([name, where(node), text(status), text(code), text(message)].join(" | "));
        if (node.expression.text === "withApiErrorCode") {
          const code = text(node.arguments[0]) as ApiErrorCode;
          const status = attachedCodeStatusOf(code);
          sites.push([name, where(node), status ? `${status} attached` : "attached", code, "-"].join(" | "));
        }
      }
      if (ts.isNewExpression(node) && node.expression.getText() in chainErrors) {
        const [message, code] = node.arguments ?? [];
        const className = node.expression.getText();
        sites.push([name, where(node), className, code ? text(code) : chainErrors[className], text(message)].join(" | "));
      }
      if (ts.isNewExpression(node) && node.expression.getText() in classCodes) {
        const [message] = node.arguments ?? [];
        const className = node.expression.getText();
        sites.push([name, where(node), className, classCodes[className](text(message)), text(message)].join(" | "));
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(file));
  }
  return sites;
}

// Failures that no error class identifies: an upstream provider's, or a missing input. Each
// gets its code's status (attachedCodeStatus), never the provider's zod issues. A provider
// failure gets the generic retry message; a missing input gets its own, since a retry can't help.
const retry = "Unable to complete the request. Please retry.";
const missingInput = "The input's output index doesn't exist in its transaction.";
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const providerFailures: [ApiErrorCode, number, string, (f: Fixture) => Response | Promise<Response>][] = [
  ["chain_unavailable", 503, retry, (f) => {
    f.routes.set("/block-height/0", () => {
      throw new TypeError("fetch failed");
    });
    return f.call("GET", "/payment-utxos");
  }],
  ["chain_unavailable", 503, retry, (f) => {
    f.routes.set("/block-height/0", () => {
      throw timeout();
    });
    return f.call("GET", "/payment-utxos");
  }],
  ["chain_unavailable", 503, retry, (f) => {
    const broken = new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) });
    f.routes.set("/block-height/0", () => new Response(broken));
    return f.call("GET", "/payment-utxos");
  }],
  ["chain_error", 502, retry, async (f) => {
    await f.putVault({ status: "submitted", funding: { txid: "ab".repeat(32), vout: 0, value: "50000" } });
    genesis(f);
    f.routes.set(`/tx/${"ab".repeat(32)}/status`, () => new Response("{}"));
    return f.call("GET", `/vaults/${vaultId}/funding`);
  }],
  ["chain_error", 502, retry, (f) => {
    genesis(f);
    f.routes.set(`/address/${owner}/utxo`, () => new Response("not json"));
    return f.call("GET", "/payment-utxos");
  }],
  ["chain_error", 502, retry, async (f) => {
    await f.putVault();
    genesis(f);
    f.routes.set(`/tx/${"ab".repeat(32)}/hex`, () => new Response("zz"));
    return f.call("POST", `/vaults/${vaultId}/fund`, { txid: "ab".repeat(32), amount: "50000", costAccepted: true });
  }],
  ["input_not_found", 409, missingInput, (f) => f.call("POST", "/payment-input", { txid: previousTx(f), vout: 5, value: "70000" })],
  ["miner_request_failed", 502, retry, async (f) => {
    await resendable(f);
    const miner = slipstreamWith(() => new Response("", { status: 503 }));
    return f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {}, { app: { miner } });
  }],
  ["miner_request_failed", 502, retry, async (f) => {
    await resendable(f);
    const miner = slipstreamWith(() => Response.json({ message: "slow down" }, { status: 429 }));
    return f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {}, { app: { miner } });
  }],
  ["miner_request_failed", 502, retry, async (f) => {
    await resendable(f);
    const miner = slipstreamWith(() => {
      throw new TypeError("fetch failed");
    });
    return f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {}, { app: { miner } });
  }],
  ["miner_request_failed", 502, retry, async (f) => {
    await resendable(f);
    const miner = slipstreamWith(() => {
      throw timeout();
    });
    return f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {}, { app: { miner } });
  }],
  ["miner_request_failed", 502, retry, async (f) => {
    await resendable(f);
    const miner = slipstreamWith(() => Response.json({ transaction: {} }));
    return f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {}, { app: { miner } });
  }],
  ["miner_unavailable", 503, retry, async (f) => {
    await f.putVault();
    const miner = new Slipstream("https://slipstream.mara.com", async () => {
      throw new Error("secret store down");
    });
    return f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true }, { app: { miner } });
  }],
];

/** The OpenAPI document lists this status and code for the route the last call reached. */
function expectDocumented(f: Fixture, status: number, code: ApiErrorCode) {
  const last = f.calls[f.calls.length - 1];
  const route = apiRoutes.find(
    (r) =>
      r.method === last.method &&
      new RegExp(`^${r.path.replace(/:\w+/g, "[^/]+")}$`).test(last.path),
  );
  expect(route && (routeErrors(route) as Record<number, readonly string[]>)[status]).toContain(code);
}

// Refusals whose status is new in this change. Each happens before any store write,
// reservation, workflow start, chain read or miner call.
describe("client refusals before any side effect", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const watch = (f: Fixture) => {
    const writes = [vi.spyOn(f.store, "put"), vi.spyOn(f.store, "atomicPut"), vi.spyOn(f.store, "delete")];
    const reads = [vi.spyOn(f.chain, "raw"), vi.spyOn(f.chain, "unspent"), vi.spyOn(f.chain, "status")];
    const miner = Object.values(f.miner);
    return () => {
      for (const spy of [...writes, ...reads, ...miner]) expect(spy).not.toHaveBeenCalled();
    };
  };
  const expectRefusal = async (response: Response, status: number, code: ApiErrorCode, error: string) =>
    expect({ status: response.status, ...(await response.json()) }).toMatchObject({ status, code, error });
  it.each([
    ["POST", "/auth/challenge"],
    ["POST", "/auth/verify"],
    ["POST", "/payment-input"],
    ["POST", "/vaults"],
    ["POST", `/vaults/${vaultId}/fund`],
    ["POST", `/vaults/${vaultId}/fund/submit`],
    ["POST", "/jobs"],
    ["POST", `/jobs/${jobId}/submit`],
  ] as const)("refuses malformed JSON on %s %s with 400 invalid_request", async (method, path) => {
    const f = await setup();
    await f.putVault(confirmedVault);
    await f.putJob({ solution });
    const untouched = watch(f);
    await expectRefusal(await f.call(method, path, undefined, { raw: "{" }), 400, "invalid_request", "Invalid request");
    untouched();
  });
  it("refuses malformed JSON on POST /api-keys with 400 invalid_request", async () => {
    const f = await setup();
    const untouched = watch(f);
    const response = await f.call("POST", "/api-keys", undefined, { raw: "{", app: { apiKeys: true } });
    await expectRefusal(response, 400, "invalid_request", "Invalid request");
    untouched();
  });
  it("still answers a streamed body over the limit with 413", async () => {
    const f = await setup();
    const response = await f.call("POST", "/jobs", undefined, { stream: JSON.stringify({ ...manifest, destination: "x".repeat(200_000) }) });
    await expectRefusal(response, 413, "request_too_large", "Request is too large");
  });
  it("refuses a vault whose public state fails validation with 400 vault_invalid", async () => {
    const f = await setup();
    const untouched = watch(f);
    for (const publicStateJson of ["not json", JSON.stringify({ config: "PQB", secret: "x" }), JSON.stringify({ config: "B", full_script_hex: scriptHex })])
      await expectRefusal(await f.call("POST", "/vaults", vault({ publicStateJson })), 400, "vault_invalid", "Vault public state or configuration is invalid.");
    untouched();
  });
  it("refuses a withdrawal to an address that doesn't decode with 400 withdrawal_invalid", async () => {
    const f = await setup();
    await f.putVault(confirmedVault);
    const untouched = watch(f);
    const response = await f.call("POST", "/jobs", { ...manifest, destination: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx" });
    await expectRefusal(response, 400, "withdrawal_invalid", "Destination script mismatch.");
    untouched();
    expect(await f.store.list(pk, "JOB#")).toEqual([]);
  });
  it("refuses a deposit with more than three outputs, or an input without a witness, before any read, write or POST", async () => {
    const f = await setup();
    await f.putVault();
    const untouched = watch(f);
    const script = hex.decode(scriptHex);
    const four = await f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(50_000n, [script, script, script]), amount: "50000", costAccepted: true });
    await expectRefusal(four, 409, "funding_transaction_invalid", "A deposit has at most three outputs: the vault, the service fee and change.");
    const unsigned = new btc.Transaction({ ...opts, version: 2 });
    unsigned.addInput({ txid: new Uint8Array(32).fill(9), index: 0 });
    unsigned.addOutput({ amount: 50_000n, script });
    const bare = await f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: hex.encode(unsigned.toBytes(true, false)), amount: "50000", costAccepted: true });
    await expectRefusal(bare, 409, "funding_transaction_invalid", "Every deposit input must be a signed segwit input.");
    untouched();
  });
  it("codes an oversized deposit as funding_transaction_invalid, before any read, write or POST", async () => {
    const f = await setup();
    await f.putVault();
    const untouched = watch(f);
    // Padded past the transaction limit, and still under the request body's.
    const rawTxHex = deposit(50_000n, [new Uint8Array(76_000 - deposit().length / 2)]);
    expect(rawTxHex.length).toBeGreaterThan(150_000);
    expect(rawTxHex.length).toBeLessThan(155_000);
    const response = await f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex, amount: "50000", costAccepted: true });
    await expectRefusal(response, 409, "funding_transaction_invalid", "ExactSpendMismatch");
    untouched();
  });
});

// The deployment serves PQB vaults with one grinder release. A Config A vault, and a qsb-solver
// release, are refused before anything is written, reserved, started or sent; rows that exist stay readable.
describe("a deployment that serves PQB vaults only", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const notServed = "This deployment serves PQB vaults only: a Config A vault takes no deposit and its withdrawals are not searched.";
  const rows = (f: Fixture) => structuredClone([...f.store.rows.entries()]);
  /** Watches the store's writes, the chain and the miner; the returned check fails if any was used. */
  const watch = (f: Fixture) => {
    const spies = [
      vi.spyOn(f.store, "put"), vi.spyOn(f.store, "atomicPut"), vi.spyOn(f.store, "delete"),
      vi.spyOn(f.chain, "raw"), vi.spyOn(f.chain, "unspent"), vi.spyOn(f.chain, "status"), vi.spyOn(f.chain, "scriptFunded"),
      ...Object.values(f.miner),
    ];
    return () => {
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    };
  };
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() });

  it("registers no Config A vault: no vault row, no script reservation, no chain lookup", async () => {
    const f = await setup();
    const refused = configAVault();
    const before = rows(f);
    const untouched = watch(f);
    expect(await answer(await f.call("POST", "/vaults", refused))).toEqual({ status: 409, body: { error: notServed, code: "vault_not_served" } });
    untouched();
    expect(rows(f)).toEqual(before);
    expect(await f.store.list(pk, "VAULT#")).toEqual([]);
    expect(await f.store.get(`SCRIPT#${refused.scriptHash}`, "RESERVATION")).toBeUndefined();
    // The same request for a PQB vault is registered, with its script's reservation.
    vi.restoreAllMocks();
    genesis(f);
    f.routes.set(`/scripthash/${vault().scriptHash}`, () =>
      Response.json({ chain_stats: { funded_txo_count: 0 }, mempool_stats: { funded_txo_count: 0 } }),
    );
    expect((await f.call("POST", "/vaults", vault())).status).toBe(201);
    expect(await f.store.get(`SCRIPT#${vault().scriptHash}`, "RESERVATION")).toMatchObject({ owner, vaultId });
  });

  it("takes no deposit for an existing Config A vault: nothing recorded, reserved or sent to the miner", async () => {
    const f = await setup();
    const existing = configAVault();
    await f.putVault(existing);
    const paying = new btc.Transaction({ ...opts, version: 2 });
    paying.addInput({ txid: new Uint8Array(32).fill(9), index: 0 });
    paying.addOutput({ amount: 50_000n, script: hex.decode(existing.scriptHex) });
    paying.updateInput(0, { finalScriptWitness: [new Uint8Array(72).fill(1), new Uint8Array(33).fill(2)] }, true);
    const rawTxHex = hex.encode(paying.toBytes(true, true));
    const before = rows(f);
    const untouched = watch(f);
    for (const [path, body] of [
      [`/vaults/${vaultId}/fund`, { txid: paying.id, amount: "50000", costAccepted: true }],
      [`/vaults/${vaultId}/fund/submit`, { rawTxHex, amount: "50000", costAccepted: true }],
    ] as const)
      expect(await answer(await f.call("POST", path, body)), path).toEqual({ status: 409, body: { error: notServed, code: "vault_not_served" } });
    untouched();
    expect(rows(f)).toEqual(before);
    expect(await f.store.get(`SCRIPT#${existing.scriptHash}`, "RESERVATION")).toBeUndefined();
  });

  it("won't resend or hand out a Config A vault's stored deposit, and still reports it from the chain alone", async () => {
    const f = await setup();
    const existing = configAVault();
    const paying = new btc.Transaction({ ...opts, version: 2 });
    paying.addInput({ txid: new Uint8Array(32).fill(9), index: 0 });
    paying.addOutput({ amount: 50_000n, script: hex.decode(existing.scriptHex) });
    paying.updateInput(0, { finalScriptWitness: [new Uint8Array(72).fill(1), new Uint8Array(33).fill(2)] }, true);
    const raw = hex.encode(paying.toBytes(true, true));
    // A deposit recorded and sent before this deployment, not yet mined.
    await f.putVault(configAVault({ status: "submitted", funding: { txid: paying.id, vout: 0, value: "50000" } }), { fundingRawTxHex: raw });
    const before = rows(f);
    const untouched = watch(f);
    expect(await answer(await f.call("POST", `/vaults/${vaultId}/fund/resubmit`, {}))).toEqual({ status: 409, body: { error: notServed, code: "vault_not_served" } });
    expect(await answer(await f.call("GET", `/vaults/${vaultId}/fund/signed`))).toEqual({ status: 409, body: { error: notServed, code: "vault_not_served" } });
    untouched();
    expect(rows(f)).toEqual(before);
    // Listed, but never as resendable.
    expect(await answer(await f.call("GET", "/vaults"))).toMatchObject({ status: 200, body: { resendable: [], noDeposit: [] } });
    // Its status comes from the chain only: no stored bytes stand in for an unmined deposit.
    genesis(f);
    f.routes.set(`/tx/${paying.id}/status`, () => new Response("", { status: 404 }));
    f.routes.set(`/tx/${paying.id}/hex`, () => new Response("", { status: 404 }));
    const status = await answer(await f.call("GET", `/vaults/${vaultId}/funding`));
    expect(status).toMatchObject({ status: 409, body: { code: "chain_transaction_not_found" } });
    expect(JSON.stringify(status)).not.toContain(raw);
    expect(rows(f)).toEqual(before);
  });

  it("creates no withdrawal for an existing funded Config A vault: no job, no outpoint reservation, no workflow", async () => {
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
    const workflow = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
    const f = await setup();
    await f.putVault(configAVault(confirmedVault));
    const { helper: _helper, ...withoutHelper } = manifest;
    const before = rows(f);
    const untouched = watch(f);
    for (const body of [manifest, { ...withoutHelper, outputValue: "80000" }])
      expect(await answer(await f.call("POST", "/jobs", body, { app: { ownerLimits: ownerOff } }))).toEqual({
        status: 503,
        body: {
          error: "This deployment serves PQB vaults only: no solver here searches a Config A withdrawal. No withdrawal was reserved.",
          code: "solver_not_served",
        },
      });
    untouched();
    expect(workflow).not.toHaveBeenCalled();
    expect(rows(f)).toEqual(before);
    expect(await f.store.list(pk, "JOB#")).toEqual([]);
    expect(await f.store.reservationRows()).toEqual([]);
  });

  it("lists vaults a page at a time, one by id, or all, and refuses a malformed query", async () => {
    const f = await setup();
    const ids = Array.from({ length: 5 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
    for (const id of [...ids].reverse()) await f.store.put({ pk, sk: `VAULT#${id}`, version: 0, vault: configAVault({ ...confirmedVault, id }) });
    const get = async (query: string) => answer(await f.call("GET", `/vaults${query}`));
    const listed = (result: Awaited<ReturnType<typeof get>>) =>
      [(result.body as { vaults: { id: string }[] }).vaults.map((v) => v.id), (result.body as { next?: string | null }).next];
    expect(listed(await get("?limit=2"))).toEqual([ids.slice(0, 2), ids[1]]);
    expect(listed(await get(`?limit=2&after=${ids[1]}`))).toEqual([ids.slice(2, 4), ids[3]]);
    expect(listed(await get(`?limit=2&after=${ids[3]}`))).toEqual([ids.slice(4), null]);
    // A last page that is exactly full says so.
    expect(listed(await get("?limit=5"))).toEqual([ids, null]);
    expect(listed(await get(`?after=${ids[0]}`))).toEqual([ids.slice(1), null]);
    expect(listed(await get(`?id=${ids[3]}`))).toEqual([[ids[3]], undefined]);
    expect(listed(await get(`?id=${other}`))).toEqual([[], undefined]);
    const all = await get("");
    expect((all.body as { vaults: unknown[] }).vaults).toHaveLength(5);
    expect(all.body).not.toHaveProperty("next");
    for (const query of ["?limit=0", "?limit=101", "?limit=x", "?after=x", "?id=x", `?id=${ids[0]}&limit=2`, `?id=${ids[0]}&after=${ids[1]}`])
      expect(await get(query), query).toMatchObject({ status: 400, body: { code: "invalid_request" } });
  });

  it("keeps existing Config A vault and job rows listable and readable", async () => {
    const f = await setup();
    const existing = configAVault(confirmedVault);
    await f.putVault(existing);
    const manifestHash = createHash("sha256").update(JSON.stringify(canonicalManifest(manifest))).digest("hex");
    const solved = job({ status: "awaiting_authorization", solution, manifestHash });
    await f.store.put({ pk, sk: `JOB#${jobId}`, version: 0, job: solved });
    const searching = job({ id: other, status: "paused", stage: "pinning", manifest: { ...manifest, idempotencyKey: other } });
    await f.store.put({ pk, sk: `JOB#${other}`, version: 0, job: searching });
    const stored = JSON.parse(JSON.stringify({ existing, solved, searching }));
    expect(await answer(await f.call("GET", "/vaults"))).toMatchObject({ status: 200, body: { vaults: [stored.existing], noDeposit: [] } });
    expect(await answer(await f.call("GET", "/jobs"))).toEqual({ status: 200, body: { jobs: [stored.solved, stored.searching] } });
    for (const [id, expected] of [[jobId, stored.solved], [other, stored.searching]] as const)
      expect(await answer(await f.call("GET", `/jobs/${id}/status`))).toEqual({ status: 200, body: { job: expected } });
    // The solved result of a Config A withdrawal is still delivered for signing.
    const result = await answer(await f.call("GET", `/jobs/${jobId}/solved-result`));
    expect(result).toMatchObject({ status: 200, body: { jobId, vaultId, manifestHash, manifest: stored.solved.manifest, solution } });
  });

  it.each([
    ["the request names a registered qsb-solver release", servedRelease.id, qsbSolverRelease.id],
    ["the deployment's SOLVER_RELEASE_ID is a registered qsb-solver release", qsbSolverRelease.id, undefined],
    ["the request names the qsb-solver release the deployment is set to", qsbSolverRelease.id, qsbSolverRelease.id],
  ])("creates no withdrawal for a PQB vault when %s", async (_name, deployed, requested) => {
    expect(qsbSolverRelease).toMatchObject({ schemaVersion: 3, protocol: "pqb-v1" });
    vi.stubEnv("SOLVER_RELEASE_ID", deployed);
    vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
    const workflow = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
    const f = await setup();
    await f.putVault(confirmedVault);
    const before = rows(f);
    const untouched = watch(f);
    const body = { ...manifest, ...(requested ? { solverReleaseId: requested } : {}) };
    expect(await answer(await f.call("POST", "/jobs", body, { app: { ownerLimits: ownerOff } }))).toEqual({
      status: 503,
      body: { error: "The requested solver is not served by this deployment. No withdrawal was reserved.", code: "solver_not_served" },
    });
    untouched();
    expect(workflow).not.toHaveBeenCalled();
    expect(rows(f)).toEqual(before);
    expect(await f.store.list(pk, "JOB#")).toEqual([]);
    expect(await f.store.reservationRows()).toEqual([]);
  });

  it("creates the withdrawal for a PQB vault on the served grinder release, reserving its inputs with the job", async () => {
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
    const workflow = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
    const f = await setup();
    await f.putVault(confirmedVault);
    vi.spyOn(f.chain, "unspent").mockResolvedValue({ previousTxHex: "00", confirmations: 1 });
    const atomicPut = vi.spyOn(f.store, "atomicPut");
    const created = await answer(await f.call("POST", "/jobs", { ...manifest, solverReleaseId: servedRelease.id }, { app: { ownerLimits: ownerOff } }));
    expect(created).toMatchObject({ status: 201, body: { job: { id: jobId, solver: { descriptor: { id: servedRelease.id, schemaVersion: 4 } } } } });
    // The job row, its id's row, its event, both outpoint reservations and the fence on the owner's
    // signed-withdrawal setting commit in one transaction.
    expect(atomicPut).toHaveBeenCalledOnce();
    expect(atomicPut.mock.calls[0][0].map((write) => `${write.row.pk.split("#")[0]}|${write.row.sk.split("#")[0]}`).sort()).toEqual(
      ["OUTPOINT|RESERVATION", "OUTPOINT|RESERVATION", "OWNER|EVENT", "OWNER|JOB", "OWNER|JOBID", "OWNER|SETTINGS"],
    );
    for (const point of [manifest.funding, manifest.helper!])
      expect(await f.store.get(`OUTPOINT#${point.txid}:${point.vout}`, "RESERVATION")).toMatchObject({ jobId });
    expect(workflow).toHaveBeenCalledOnce();
  });

  it("refuses a withdrawal fee below the miner's minimum, or when the minimum is unknown, writing and starting nothing", async () => {
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
    const workflow = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
    const f = await setup();
    await f.putVault(confirmedVault);
    vi.spyOn(f.chain, "unspent").mockResolvedValue({ previousTxHex: "00", confirmations: 1 });
    const atomicPut = vi.spyOn(f.store, "atomicPut");
    const create = (fee: bigint) => f.call("POST", "/jobs", { ...manifest, solverReleaseId: servedRelease.id,
      fee: fee.toString(), outputValue: (BigInt(manifest.outputValue) + BigInt(manifest.fee) - fee).toString() }, { app: { ownerLimits: ownerOff } });
    f.miner.rates.mockResolvedValue({ submit_fee_rate: 1, slipstream_rate: 1000 });
    expect(await answer(await create(BigInt(manifest.fee)))).toMatchObject({ status: 400, body: { code: "withdrawal_invalid" } });
    f.miner.rates.mockRejectedValue(new Error("down"));
    expect(await answer(await create(BigInt(manifest.fee)))).toMatchObject({ status: 503, body: { code: "miner_rate_unavailable" } });
    expect(atomicPut).not.toHaveBeenCalled();
    expect(workflow).not.toHaveBeenCalled();
  });

  it("reports the served solver in GET /config: the grinder release and pqb-v1, or null without a served release", async () => {
    const f = await setup();
    const config = async () => {
      const { solverReleaseId, solverProtocol } = await (await f.call("GET", "/config", undefined, { auth: null })).json();
      return { solverReleaseId, solverProtocol };
    };
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    expect(servedRelease.id).toMatch(/^pqb-grinder-v1-[0-9a-f]{64}$/);
    expect(await config()).toEqual({ solverReleaseId: servedRelease.id, solverProtocol: "pqb-v1" });
    for (const unserved of ["", qsbSolverRelease.id, "qsb-config-a-ranked-v2-2791ed0", "unknown-release"]) {
      vi.stubEnv("SOLVER_RELEASE_ID", unserved);
      expect(await config(), unserved).toEqual({ solverReleaseId: null, solverProtocol: null });
    }
  });
});

describe("API error codes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  it.each(cases)("returns %s with HTTP %i", async (code, status, run) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup();
    const response = await run(f);
    const body = await response.json();
    expect({ status: response.status, code: body.code }).toEqual({ status, code });
    expect(body.error).toEqual(expect.any(String));
    if (code === "invalid_request") expect(body.issues).toEqual(expect.any(Array));
    if (code === "operations_disabled") expect(body.checks).toEqual(expect.any(Array));
    expectDocumented(f, status, code);
  });
  it.each(providerFailures)("returns %s with HTTP %i and message %j, without provider issues", async (code, status, error, run) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup();
    const response = await run(f);
    const body = await response.json();
    expect({ status: response.status, code: body.code, error: body.error }).toEqual({ status, code, error });
    expect(body).not.toHaveProperty("issues");
    expectDocumented(f, status, code);
  });
  it("attaches a code without changing the error callers catch", async () => {
    const f = await setup();
    f.routes.set("/block-height/0", () => {
      throw new TypeError("fetch failed");
    });
    const transport = await f.chain.assertNetwork().catch((e: unknown) => e);
    expect(transport).toBeInstanceOf(TypeError);
    expect(transport).not.toBeInstanceOf(ChainError);
    expect(attachedApiErrorCode(transport)).toBe("chain_unavailable");
    genesis(f);
    f.routes.set(`/tx/${"ab".repeat(32)}/status`, () => new Response("{}"));
    const malformed = await f.chain.status("ab".repeat(32)).catch((e: unknown) => e);
    expect(malformed).toBeInstanceOf(z.ZodError);
    expect(attachedApiErrorCode(malformed)).toBe("chain_error");
    const inner = new Error("inner");
    expect(() => withApiErrorCode("chain_error", () => withApiErrorCode("chain_unavailable", () => {
      throw inner;
    }))).toThrow(inner);
    expect(attachedApiErrorCode(inner)).toBe("chain_unavailable");
  });
  it("drives every listed code, and the list has no duplicates", () => {
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
    const driven = [...cases.map(([code]) => code), ...providerFailures.map(([code]) => code)];
    expect([...new Set(driven)].sort()).toEqual([...API_ERROR_CODES].sort());
  });
  it("lists every code once in docs/API.md", () => {
    const doc = readFileSync(new URL("../docs/API.md", import.meta.url), "utf8");
    const listed = [...doc.matchAll(/^\|.*\|$/gm)].flatMap(([row]) =>
      [...row.matchAll(/`([a-z_]+)`/g)].map(([, code]) => code),
    );
    expect(listed.sort()).toEqual([...API_ERROR_CODES].sort());
  });
  it("sends every error body in the default routes through apiError", () => {
    // Any c.json/c.text/c.body/c.html with an error status or an `error` field, a non-literal
    // status, or a hand-built Response would bypass the codes.
    const offenders: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isNewExpression(node) && node.expression.getText() === "Response")
        offenders.push(node.getText());
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText() === "c" &&
        ["json", "text", "body", "html", "newResponse"].includes(node.expression.name.text)
      ) {
        const [body, status] = node.arguments;
        const errorField =
          body &&
          ts.isObjectLiteralExpression(body) &&
          body.properties.some((p) => p.name?.getText() === "error");
        const errorStatus =
          status && !(ts.isNumericLiteral(status) && Number(status.text) < 400);
        if (errorField || errorStatus) offenders.push(node.getText());
      }
      ts.forEachChild(node, visit);
    };
    visit(parse("server/app.ts"));
    expect(offenders).toEqual([]);
  });
  it("keeps each error site's status, code and message", async () => {
    // A changed code or message at any site fails here. Review a deliberate change, then
    // update the list with `npx vitest run tests/api-errors.test.ts -u`.
    await expect(JSON.stringify(errorSites(), null, 2) + "\n").toMatchFileSnapshot("./api-error-sites.json");
  });
});

// The provider-failure statuses change only the response. Each path still does what it did:
// the deposit intent stays recorded, nothing more is sent, nothing is written or reserved.
describe("provider failures on the funds path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const expectFailure = async (response: Response, status: number, code: ApiErrorCode) => {
    const body = await response.json();
    expect({ status: response.status, code: body.code }).toEqual({ status, code });
    expect(body).not.toHaveProperty("issues");
  };
  const failingSecret = () =>
    new Slipstream("https://slipstream.mara.com", async () => {
      throw new Error("secret store down");
    });
  it("keeps a fresh deposit unfunded and unsent when the credential read fails (503)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup();
    await f.putVault();
    const miner = failingSecret();
    const post = vi.spyOn(miner, "submitFunding");
    const response = await f.call("POST", `/vaults/${vaultId}/fund/submit`, { rawTxHex: deposit(), amount: "50000", costAccepted: true }, { app: { miner } });
    await expectFailure(response, 503, "miner_unavailable");
    expect(post).not.toHaveBeenCalled();
    const row = await f.store.get(pk, `VAULT#${vaultId}`);
    expect((row!.vault as PublicVault).status).toBe("unfunded");
    expect(row!.fundingRawTxHex).toBeUndefined();
  });
  it.each([
    ["fund/submit", () => new Response("", { status: 503 })],
    ["fund/submit", () => Response.json({ transaction: {} })],
    ["fund/resubmit", () => new Response("", { status: 429 })],
    ["fund/resubmit", () => {
      throw new TypeError("fetch failed");
    }],
  ] as const)("keeps a submitted deposit's intent and sends nothing when the miner check fails on %s (502)", async (route, answer) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup();
    await resendable(f);
    const before = await f.store.get(pk, `VAULT#${vaultId}`);
    const miner = slipstreamWith(answer);
    const body = route === "fund/submit" ? { rawTxHex: before!.fundingRawTxHex, amount: "50000", costAccepted: true } : {};
    await expectFailure(await f.call("POST", `/vaults/${vaultId}/${route}`, body, { app: { miner } }), 502, "miner_request_failed");
    // Only the status lookup went out, never the POST.
    const requests = vi.mocked(fetch).mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r === "GET /api/transactions/status")).toBe(true);
    const after = await f.store.get(pk, `VAULT#${vaultId}`);
    expect(after!.vault).toEqual(before!.vault);
    expect(after!.fundingRawTxHex).toBe(before!.fundingRawTxHex);
  });
  it("records no withdrawal intent when the credential read fails on submit (503)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup();
    const body = await readyToSubmit(f);
    f.miner.credential.mockImplementation(() => failingSecret().credential());
    await expectFailure(await f.call("POST", `/jobs/${jobId}/submit`, body), 503, "miner_unavailable");
    expect(f.miner.submit).not.toHaveBeenCalled();
    expect(await f.store.list(pk, "TX#")).toEqual([]);
    expect(((await f.store.get(pk, `JOB#${jobId}`))!.job as Job).txid).toBeUndefined();
  });
  it.each([
    ["chain_unavailable", 503, () => {
      throw new TypeError("fetch failed");
    }],
    ["chain_error", 502, () => new Response("zz")],
  ] as const)("records no withdrawal intent and reads no credential when the chain fails on submit (%s, %i)", async (code, status, hexAnswer) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup();
    const body = await readyToSubmit(f);
    vi.mocked(f.chain.unspent).mockRestore();
    genesis(f);
    for (const point of [manifest.funding, manifest.helper]) f.routes.set(`/tx/${point!.txid}/hex`, hexAnswer);
    await expectFailure(await f.call("POST", `/jobs/${jobId}/submit`, body), status, code);
    expect(f.miner.credential).not.toHaveBeenCalled();
    expect(f.miner.submit).not.toHaveBeenCalled();
    expect(await f.store.list(pk, "TX#")).toEqual([]);
  });
  it("creates no withdrawal and reserves no input when the funding output doesn't exist (409)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SOLVER_RELEASE_ID", servedRelease.id);
    const f = await setup();
    const id = previousTx(f);
    const funding = { txid: id, vout: 5, value: "100000" };
    await f.putVault({ status: "confirmed", funding });
    const response = await f.call("POST", "/jobs", { ...manifest, funding }, { app: { ownerLimits: ownerOff } });
    await expectFailure(response, 409, "input_not_found");
    expect(await f.store.list(pk, "JOB#")).toEqual([]);
    expect(await f.store.reservationRows()).toEqual([]);
  });
  it("leaves each error's class unchanged for callers", async () => {
    const f = await setup();
    // input_not_found: whatever the transaction library throws, not a ChainError.
    const missing = await f.chain.unspent({ txid: previousTx(f), vout: 5, value: "70000" }, "00").catch((e: unknown) => e);
    expect(missing).not.toBeInstanceOf(ChainError);
    expect(attachedApiErrorCode(missing)).toBe("input_not_found");
    // miner_request_failed: the miner's own MinerHttpError, which seen() and submitFunding branch on.
    const miner = slipstreamWith(() => new Response("", { status: 503 }));
    const failed = await miner.seen("ab".repeat(32)).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(MinerHttpError);
    expect(attachedApiErrorCode(failed)).toBe("miner_request_failed");
    // miner_unavailable: the secret store's own error.
    const unread = await failingSecret().credential().catch((e: unknown) => e);
    expect(unread).not.toBeInstanceOf(MinerAuthenticationError);
    expect(attachedApiErrorCode(unread)).toBe("miner_unavailable");
  });
});
