import { randomBytes } from "node:crypto";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { expect, it, vi } from "vitest";
vi.mock("../sdk/public-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("../tests/sdk-planner-double");
  return { publicRuntime: () => publicPlannerDouble(actual.publicRuntime()) };
});
vi.mock("../src/lib/pqb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/pqb")>();
  const { parseHit } = await import("../src/pqb-core/grind");
  // As in tests/sdk-exit.test.ts: no test can search, so a well-formed line counts as solved.
  return { ...actual, checkPqbHit: (packet: Parameters<typeof actual.checkPqbHit>[0], line: string) =>
    ({ ...parseHit(packet, line), stage: packet.stage, digest: new Uint8Array(32) }) };
});
import { generatePqb } from "../src/lib/pqb";
import { QsbExit, type AuthorizationStore, type ExternalCustody } from "../sdk/index";
import { localQsb, wallet, FakeChain, API } from "../tests/sdk-fixture";
import { loopbackTestSigner } from "../tests/test-signer";


function journal() {
  const rows = new Map<string, string>();
  const authorizations: AuthorizationStore = { get: async (key) => rows.get(key), claim: async (key, value) => {
    if (rows.has(key) && rows.get(key) !== value) throw new Error("Conflicting one-time authorization.");
    rows.set(key, value);
  } };
  return { rows, authorizations };
}
async function setup(unplug = false) {
  const { rows, authorizations } = journal();
  const custody: ExternalCustody = { confirmVault: async () => {}, authorizeWithdrawal: async (request) => {
    if (unplug) throw new Error("device unplugged");
    return localQsb().qsb.assembleQsb("", request.solved.manifest, request.solved.solution);
  } };
  const owner = wallet(new FakeChain());
  const exit = new QsbExit({ authorizations, custody, signer: loopbackTestSigner(owner.wif, API) });
  const vault = generatePqb();
  const descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex, scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: hex.decode(vault.scriptHex), amount: 100000n });
  const terms = { descriptor, fundingTxHex: hex.encode(tx.toBytes(true, false)), costAccepted: true as const,
    approve: (t: { payout: string }) => t.payout, deposit: { txid: tx.id, vout: 0 } };
  const started = await exit.start({ ...terms,
    destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "3" });
  return { rows, exit, vault, terms, started };
}
const hits = { pinning: "2147483648 500000000 0 0 0 1", round0: "0,1,2,3,4,5,6,7 0 0 0 1", round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" };

it("releases a saved intent without the service, so new terms can be claimed", async () => {
  const { exit, terms, started } = await setup();
  await expect(exit.start({ ...terms, destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "9", vaultId: started.vault.id }))
    .rejects.toMatchObject({ code: "withdrawal_intent_exists" });
  await expect(exit.release(started, () => "1")).rejects.toThrow("wasn't approved");
  const { released } = await exit.release(started, (m) => m.outputValue);
  expect(released).toEqual(started.manifest);
  const next = await exit.start({ ...terms, destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "9", vaultId: started.vault.id });
  expect(next.manifest.fee).not.toBe(started.manifest.fee);
  // The released intent's file is outdated now: no search or assembly can use it.
  await expect(exit.problem(started)).rejects.toMatchObject({ code: "exit_file_outdated" });
  await expect(exit.assemble({ ...started, hits })).rejects.toMatchObject({ code: "exit_file_outdated" });
});

it("refuses a release once the vault's one assembly has started, even if the custody call failed", async () => {
  const { exit, started } = await setup(true);
  await expect(exit.assemble({ ...started, hits })).rejects.toThrow("device unplugged");
  const approve = vi.fn((m: { outputValue: string }) => m.outputValue);
  await expect(exit.release(started, approve)).rejects.toMatchObject({ code: "exit_assembly_bound" });
  expect(approve).not.toHaveBeenCalled();
});
