import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { ExecutionsClient } from "@google-cloud/workflows";
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture, retiredFixture } = await import("./solver-fixture");
  const old = (await import("../src/lib/releases/qsb-solver-v0-1-0.json")).default;
  return {default:[servedFixture,otherFixture,retiredFixture,old]};
});
import { createApp } from "../server/app";
import { MemoryStore } from "../server/store";
import { fixtureVault, otherFixture, retiredFixture, servedFixture } from "./solver-fixture";
import archived from "../src/lib/releases/qsb-config-a-ranked-v2.json";
import old from "../src/lib/releases/qsb-solver-v0-1-0.json";
import { deployedSolver, deployedSolverId, deployedSolverProtocol } from "../server/solver-deployment";
import { assertSolverPin, pinSolver } from "../src/lib/provenance";
import { assertSolverRuntime } from "../server/search-protocol";
afterEach(() => {vi.unstubAllEnvs();vi.restoreAllMocks();});
async function fixture(vaultFields: Record<string, unknown> = fixtureVault) {
  const store = new MemoryStore();
  const publicKey = hex.decode("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
  const payment = btc.p2wpkh(publicKey), owner = payment.address!;
  const token = "a".repeat(43);
  const funding = {txid:"11".repeat(32),vout:0,value:"1000"};
  const vault = {...vaultFields,id:crypto.randomUUID(),status:"confirmed",funding};
  await store.put({pk:`OWNER#${owner}`,sk:`VAULT#${vault.id}`,version:0,vault});
  await store.put({pk:`SESSION#${createHash("sha256").update(token).digest("hex")}`,sk:"AUTH",version:0,owner,network:"mainnet"});
  const unspent = vi.fn().mockResolvedValue({});
  const app = createApp(store,{enabled:true,miner: { rates: async () => ({ submit_fee_rate: 0, slipstream_rate: 0.001 }) } as never,chain:{unspent} as any});
  vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
  const workflow = vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
  const manifest = {vaultId:vault.id,funding,helper:{txid:"22".repeat(32),vout:0,value:"500"},destination:owner,outputScript:hex.encode(payment.script),outputValue:"1200",fee:"300",idempotencyKey:crypto.randomUUID(),costAccepted:true};
  const post = (body: unknown) => app.request("/api/jobs",{method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},body:JSON.stringify(body)});
  return {store,app,manifest,post,workflow,unspent};
}
it.each([
  [undefined,undefined],
  ["unknown",undefined],
  [archived.id,undefined],
  [old.id,undefined],
  [retiredFixture.id,undefined],
  [retiredFixture.id,retiredFixture.id],
  [servedFixture.id,archived.id],
  [servedFixture.id,old.id],
  [servedFixture.id,retiredFixture.id],
  [servedFixture.id,"external-test"],
])("rejects served %s/requested %s without writes or workflow",async (served, requested) => {
  vi.stubEnv("SOLVER_RELEASE_ID",served);
  const f = await fixture();
  const before = structuredClone([...f.store.rows]);
  const response = await f.post({...f.manifest,...(requested ? {solverReleaseId:requested}: {})});
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({code:"solver_not_served",error:expect.stringContaining("No withdrawal was reserved")});
  expect([...f.store.rows]).toEqual(before);
  expect(f.unspent).not.toHaveBeenCalled();
  expect(f.workflow).not.toHaveBeenCalled();
});
it.each([false,true])("pins the served release before reserving funds (explicit=%s)",async explicit => {
  vi.stubEnv("SOLVER_RELEASE_ID",servedFixture.id);
  const f = await fixture();
  const response = await f.post({...f.manifest,...(explicit ? {solverReleaseId:servedFixture.id}: {})});
  expect(response.status).toBe(201);
  expect((await response.json()).job.solver.descriptor).toEqual(servedFixture);
  expect([...f.store.rows.values()].filter(row=>row.pk.startsWith("OUTPOINT#"))).toHaveLength(2);
  expect(f.workflow).toHaveBeenCalledTimes(1);
  expect((await (await f.app.request("/api/config")).json()).solverReleaseId).toBe(servedFixture.id);
});
it("stores outpoint txids lowercase however the request spelled them",async () => {
  vi.stubEnv("SOLVER_RELEASE_ID",servedFixture.id);
  const f = await fixture();
  const helper = {...f.manifest.helper,txid:"ab".repeat(32).toUpperCase()};
  const response = await f.post({...f.manifest,helper});
  expect(response.status).toBe(201);
  const {job} = await response.json();
  expect(job.manifest.helper.txid).toBe("ab".repeat(32));
  expect(job.manifest.funding.txid).toBe(f.manifest.funding.txid);
  expect(f.unspent).toHaveBeenCalledWith(expect.objectContaining({txid:"ab".repeat(32)}),expect.any(String));
  const reservations = [...f.store.rows.values()].filter(row=>row.pk.startsWith("OUTPOINT#")).map(row=>row.pk).sort();
  expect(reservations).toEqual([`OUTPOINT#${f.manifest.funding.txid}:0`,`OUTPOINT#${"ab".repeat(32)}:0`]);
  // The stored manifest is what the hash covers, so a lowercase replay is the same job.
  const replay = await f.post({...f.manifest,helper:{...helper,txid:"ab".repeat(32)}});
  expect(replay.status).toBe(200);
  expect((await replay.json()).job.id).toBe(job.id);
});
it("does not advertise absent or legacy deployment configuration",async () => {
  const f = await fixture();
  for (const [id,reason] of [[undefined,"SolverDeploymentRequired"],["","SolverDeploymentRequired"],[old.id,"SolverDeploymentContractRequired"],
    [archived.id,"SolverDeploymentContractRequired"],[retiredFixture.id,"SolverDeploymentContractRequired"],["unknown","UnsupportedSolverRelease"]] as const) {
    vi.stubEnv("SOLVER_RELEASE_ID",id);
    expect(() => deployedSolver()).toThrow(reason);
    expect(() => deployedSolver(id)).toThrow(reason);
    expect(deployedSolverId()).toBeNull();
    expect(deployedSolverProtocol()).toBeNull();
    expect(await (await f.app.request("/api/config")).json()).toMatchObject({solverReleaseId:null,solverProtocol:null});
  }
});
it("deploys only a grinder release, and only the one the deployment names",() => {
  vi.stubEnv("SOLVER_RELEASE_ID",servedFixture.id);
  expect(deployedSolver()).toEqual(servedFixture);
  expect(deployedSolver(servedFixture.id)).toEqual(servedFixture);
  expect(deployedSolverId()).toBe(servedFixture.id);
  expect(deployedSolverProtocol()).toBe("pqb-v1");
  expect(() => assertSolverRuntime(deployedSolver())).not.toThrow();
  for (const requested of [otherFixture.id,retiredFixture.id,old.id,archived.id,"unknown"])
    expect(() => deployedSolver(requested)).toThrow("SolverDeploymentMismatch");
  vi.stubEnv("SOLVER_RELEASE_ID",otherFixture.id);
  expect(deployedSolver()).toEqual(otherFixture);
});
it("keeps a pin to a retired release verifiable while refusing to search it",() => {
  const pin = pinSolver(fixtureVault,retiredFixture.id);
  expect(assertSolverPin(pin,fixtureVault)).toEqual(retiredFixture);
  expect(() => assertSolverRuntime(assertSolverPin(pin,fixtureVault))).toThrow("SolverRuntimeMismatch");
  expect(() => assertSolverRuntime(assertSolverPin(pinSolver(fixtureVault,servedFixture.id),fixtureVault))).not.toThrow();
});
it("refuses a withdrawal from a Config A vault whatever release is served, without writes or workflow",async () => {
  const configA = {publicStateJson:'{"config":"A"}',network:"mainnet",config:"A",scriptHex:fixtureVault.scriptHex,scriptHash:fixtureVault.scriptHash};
  for (const served of [servedFixture.id,otherFixture.id,retiredFixture.id,old.id,archived.id,undefined]) {
    vi.stubEnv("SOLVER_RELEASE_ID",served);
    const f = await fixture(configA);
    const before = structuredClone([...f.store.rows]);
    for (const requested of [undefined,servedFixture.id,archived.id,old.id]) {
      const response = await f.post({...f.manifest,...(requested ? {solverReleaseId:requested}: {})});
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({code:"solver_not_served",error:expect.stringContaining("serves PQB vaults only")});
    }
    expect([...f.store.rows]).toEqual(before);
    expect(f.unspent).not.toHaveBeenCalled();
    expect(f.workflow).not.toHaveBeenCalled();
  }
});

it.each([undefined,old.id,retiredFixture.id,"external-test"])("idempotent queued replay is read-only after served release changes to %s",async id => {
  vi.stubEnv("SOLVER_RELEASE_ID",servedFixture.id);
  const f = await fixture();
  expect((await f.post(f.manifest)).status).toBe(201);
  f.workflow.mockClear();
  const before = structuredClone([...f.store.rows]);
  vi.stubEnv("SOLVER_RELEASE_ID",id);
  expect((await f.post(f.manifest)).status).toBe(200);
  expect(f.workflow).not.toHaveBeenCalled();
  expect([...f.store.rows]).toEqual(before);
});
