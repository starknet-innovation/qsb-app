import { readFileSync } from "node:fs";
import { ExecutionsClient } from "@google-cloud/workflows";
import { Signer } from "bip322-js";
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { afterEach, expect, it, vi } from "vitest";
import { deployedApiApp } from "../server/app";
import { MemoryStore } from "../server/store";
import { release } from "../src/lib/model";
import { NETWORK_ID } from "../src/lib/network";

const privateKey = new Uint8Array(32).fill(1);
const address = btc.p2wpkh(secp256k1.getPublicKey(privateKey)).address!;

function request(path: string, body: unknown, token?: string) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function signIn(app: ReturnType<typeof deployedApiApp>) {
  const challenge = await (
    await app.request(request("/api/auth/challenge", { address }))
  ).json();
  const signature = Signer.sign(
    btc.WIF().encode(privateKey),
    address,
    challenge.message,
  );
  const login = await app.request(
    request("/api/auth/verify", { id: challenge.id, signature }),
  );
  expect(login.status).toBe(200);
  return (await login.json()).token as string;
}

function withdrawalBody() {
  return {
    vaultId: crypto.randomUUID(),
    funding: { txid: "11".repeat(32), vout: 0, value: "1000" },
    helper: { txid: "22".repeat(32), vout: 1, value: "500" },
    destination: address,
    outputScript: "0014" + "ab".repeat(20),
    outputValue: "1000",
    fee: "500",
    idempotencyKey: crypto.randomUUID(),
    costAccepted: true as const,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("documents one mainnet pipeline through createApp, startWorkflow, and the coordinator", () => {
  const entry = readFileSync("server/cloud-run.ts", "utf8");
  const app = readFileSync("server/app.ts", "utf8");
  const workflow = readFileSync("terraform/workflow.tf", "utf8");
  const services = readFileSync("terraform/compute.tf", "utf8");
  expect(entry).toContain("deployedApiApp(records)");
  expect(app).toContain("return createApp(records, { versionedAlias: true })");
  expect(app).toContain("await startWorkflow(job)");
  expect(workflow).toContain('COORDINATOR_URL = google_cloud_run_v2_service.app["coordinator"].uri');
  // Two application services; the webhook dispatcher is added only by its own switch.
  expect(services).toMatch(/api\s+= \{ timeout = 120,/);
  expect(services).toMatch(/coordinator = \{ timeout = 300, budget = local.handler_budgets.coordinator,/);
  expect(services).toContain("var.webhook_dispatcher_enabled ? { webhooks = {");
  expect(release.mainnetEnabled).toBe(false);
});

it("does not mount supervised job creation on the mainnet API", async () => {
  const store = new MemoryStore();
  const app = deployedApiApp(store);
  const token = await signIn(app);
  const response = await app.request(
    request("/api/jobs/supervised", {}, token),
  );
  expect(response.status).toBe(404);
  const config = await (await app.request("/api/config")).json();
  expect(config.mainnetEnabled).toBe(false);
  expect(config.operationsEnabled).toBe(false);
  expect(config).not.toHaveProperty("supervisedSearch");
  expect(config).not.toHaveProperty("mainnetRecoveryEnabled");
  expect(config.network).toBe(NETWORK_ID);
});

it("refuses mainnet funding, job creation, resume, and submit while the flags are false", async () => {
  vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
  const send = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockImplementation(() => {
    throw new Error("workflow must not start");
  });
  const store = new MemoryStore();
  const app = deployedApiApp(store);
  const token = await signIn(app);
  const created = await app.request(
    request("/api/jobs", withdrawalBody(), token),
  );
  const funded = await app.request(
    request("/api/vaults/00000000-0000-4000-8000-000000000001/fund", {}, token),
  );
  const resumed = await app.request(
    request("/api/jobs/00000000-0000-4000-8000-000000000001/resume", {}, token),
  );
  const submitted = await app.request(
    request("/api/jobs/00000000-0000-4000-8000-000000000001/submit", {}, token),
  );
  expect(created.status).toBe(503);
  expect(funded.status).toBe(503);
  expect(resumed.status).toBe(503);
  expect(submitted.status).toBe(503);
  expect((await created.json()).error).toBe(
    `${NETWORK_ID} withdrawals are disabled pending validation and operator configuration.`,
  );
  expect((await funded.json()).error).toBe(
    `${NETWORK_ID} funding is disabled pending validation and operator configuration.`,
  );
  expect((await resumed.json()).error).toBe(
    `${NETWORK_ID} withdrawals are disabled.`,
  );
  expect((await submitted.json()).error).toBe(
    `${NETWORK_ID} withdrawals are disabled.`,
  );
  expect([...store.rows.keys()].some((key) => key.includes("JOB#"))).toBe(
    false,
  );
  expect(send).not.toHaveBeenCalled();
});
