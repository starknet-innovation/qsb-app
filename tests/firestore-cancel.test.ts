// Cancellation racing creation through the real routes and FirestoreStore, on Google's Firestore
// emulator. Skipped unless FIRESTORE_EMULATOR_HOST names a running one: download
// cloud-firestore-emulator-v<version>.jar (firebase-tools lists versions and checksums), then run
// `java -jar <jar> --host 127.0.0.1 --port 8686`. The emulator doesn't reproduce all of production's locking.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Firestore } from "@google-cloud/firestore";
import { hex } from "@scure/base";
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../server/app";
import { Esplora } from "../server/chain";
import { COMMIT_WITHOUT_RETRY, FirestoreStore, type Store } from "../server/store";
import type { Slipstream } from "../server/providers";
import type { Withdrawal } from "../src/lib/model";
import { withVaultConfiguration } from "../src/lib/provenance";
import { outputScript } from "../src/lib/transactions";
import { pqbVaultFields } from "./pqb-vault-fixture";
import { servedFixture } from "./solver-fixture";

vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture } = await import("./solver-fixture");
  return { default: [servedFixture] };
});

const ROUNDS = 40;
const owner = btc.p2wpkh(secp256k1.getPublicKey(randomBytes(32), true)).address!;
const pk = `OWNER#${owner}`;
const token = randomBytes(32).toString("base64url");

/** Holds each cancel or create write until `parties` of them have passed their checks, then releases all at once. */
function meetBeforeWriting(store: Store, parties: number): Store {
  let waiting: (() => void)[] = [], starts = 0;
  const meet = async () => {
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (waiting.length === parties) for (const go of waiting.splice(0)) go();
    });
  };
  const raced = (sk: string) => sk.startsWith("JOBID#");
  return new Proxy(store, {
    get(target, name) {
      if (name === "put") return async (...args: Parameters<Store["put"]>) => {
        if (raced(args[0].sk)) {
          await meet();
          // A creation reads before it writes, so an even start mostly favours the cancellation. Hold it back every other round.
          if (Math.floor(starts++ / (parties / 2)) % 2) await setTimeout(2);
        }
        return target.put(...args);
      };
      if (name === "atomicPut") return async (...args: Parameters<Store["atomicPut"]>) => {
        if (args[0].some((write) => raced(write.row.sk))) await meet();
        return target.atomicPut(...args);
      };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const run = process.env.FIRESTORE_EMULATOR_HOST ? it : it.skip;
let db: Firestore;
let store: FirestoreStore;
beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  vi.stubEnv("SOLVER_RELEASE_ID", servedFixture.id);
  // The deployment's client settings, against the emulator.
  db = new Firestore({ projectId: `qsb-race-${randomUUID().slice(0, 8)}`, clientConfig: COMMIT_WITHOUT_RETRY });
  store = new FirestoreStore(db, "records");
  await store.put({ pk: `SESSION#${createHash("sha256").update(token).digest("hex")}`, sk: "AUTH", version: 0, owner,
    network: "mainnet", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db?.terminate();
});

run.each([
  ["one create, one cancel", ["create", "cancel"]],
  ["one cancel, one create", ["cancel", "create"]],
  ["two creates, two cancels", ["create", "cancel", "create", "cancel"]],
] as const)("never lets a withdrawal be both created and cancelled: %s", async (_name, requests) => {
  const chain = new Esplora("https://esplora.invalid", (async () => new Response("", { status: 503 })) as typeof fetch);
  vi.spyOn(chain, "unspent").mockResolvedValue({ previousTxHex: "00", confirmations: 1 });
  const app = createApp(meetBeforeWriting(store, requests.length), { chain, miner: {} as Slipstream, enabled: true, recordEvents: false,
    ownerLimits: { allowlist: null, maxActiveJobs: null, maxGpuSeconds: null } });
  const direct = createApp(store, { chain, miner: {} as Slipstream, enabled: true, recordEvents: false,
    ownerLimits: { allowlist: null, maxActiveJobs: null, maxGpuSeconds: null } });
  const call = async (on: typeof app, path: string, body: unknown) => {
    const response = await on.request(`/api${path}`, { method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-qsb-authorization": `Bearer ${token}` } });
    return { status: response.status, body: await response.json() as { code?: string; cancelled?: boolean } };
  };
  const won = { create: 0, cancel: 0, neither: 0 }, aborted = { cancel: 0 };
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (let round = 0; round < ROUNDS; round++) {
    const funding = { txid: randomBytes(32).toString("hex"), vout: 0, value: "100000" };
    const vault = { ...withVaultConfiguration({ id: randomUUID(), name: "race", createdAt: new Date().toISOString(), network: "mainnet",
      ...pqbVaultFields(), paymentAddress: owner, status: "confirmed" }), funding };
    await store.put({ pk, sk: `VAULT#${vault.id}`, version: 0, vault });
    const manifest: Withdrawal = { vaultId: vault.id, funding, destination: owner, outputScript: hex.encode(outputScript(owner)),
      outputValue: "90000", fee: "10000", idempotencyKey: randomUUID(), costAccepted: true, solverReleaseId: servedFixture.id };
    const id = manifest.idempotencyKey;
    const send = (on: typeof app, what: "create" | "cancel") =>
      what === "create" ? call(on, "/jobs", manifest) : call(on, `/jobs/${id}/cancel`, {});
    const answers = await Promise.all(requests.map(async (what) => ({ what, ...(await send(app, what)) })));
    const rows = async () => ({
      job: await store.get(pk, `JOB#${id}`),
      reserved: await store.get(`OUTPOINT#${funding.txid}:0`, "RESERVATION"),
      id: await store.get(pk, `JOBID#${id}`),
    });
    const after = await rows();
    const created = answers.filter((a) => a.what === "create" && a.status === 201).length;
    const cancelled = answers.filter((a) => a.what === "cancel" && a.status === 200).length;
    // All of them passed their checks before any wrote, so every other answer is a refused write. A database
    // abort under contention is a 500 for a cancellation, whose create-only put reads nothing; both mean retry.
    for (const a of answers.filter((a) => a.status >= 300))
      expect(["409 state_conflict", ...(a.what === "cancel" ? ["500 internal_error"] : [])]).toContain(`${a.status} ${a.body.code}`);
    expect(created + cancelled).toBeLessThanOrEqual(1);
    expect({ job: !!after.job, reserved: !!after.reserved }).toEqual({ job: created === 1, reserved: created === 1 });
    expect(!!after.id?.cancelledAt).toBe(cancelled === 1);
    aborted.cancel += answers.filter((a) => a.status === 500).length;
    won[created ? "create" : cancelled ? "cancel" : "neither"]++;
    // Asked again, both requests get the same final answer, in either order.
    const again = { cancel: await send(direct, "cancel"), create: await send(direct, "create") };
    if (created) {
      expect(again.cancel).toMatchObject({ status: 409, body: { code: "withdrawal_exists" } });
      expect(again.create.status).toBe(200);
    } else {
      expect(again.cancel).toMatchObject({ status: 200, body: { cancelled: true } });
      expect(again.create).toMatchObject({ status: 409, body: { code: "withdrawal_cancelled" } });
      expect(await rows()).toMatchObject({ job: undefined, reserved: undefined });
    }
  }
  // Both outcomes have to occur, or this wasn't a race.
  expect(won.create).toBeGreaterThan(0);
  expect(won.cancel).toBeGreaterThan(0);
  process.stdout.write(`${JSON.stringify({ race: _name, rounds: ROUNDS, won, aborted })}\n`);
}, 120000);
