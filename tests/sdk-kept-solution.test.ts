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

it("keeps the solved result before binding the assembly, so a failed custody call can be retried from the journal", async () => {
  const rows = new Map<string, string>();
  const authorizations: AuthorizationStore = {
    get: async (key) => rows.get(key),
    claim: async (key, value) => {
      if (rows.has(key) && rows.get(key) !== value) throw new Error("Conflicting one-time authorization.");
      rows.set(key, value);
    },
  };
  let deviceConnected = false;
  const custody: ExternalCustody = {
    confirmVault: async () => {},
    authorizeWithdrawal: async (request) => {
      if (!deviceConnected) throw new Error("device unplugged"); // nothing was revealed
      return localQsb().qsb.assembleQsb("", request.solved.manifest, request.solved.solution);
    },
  };
  const owner = wallet(new FakeChain());
  const exit = new QsbExit({ authorizations, custody, signer: loopbackTestSigner(owner.wif, API) });
  const vault = generatePqb();
  const descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex, scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: hex.decode(vault.scriptHex), amount: 100000n });
  const raw = hex.encode(tx.toBytes(true, false));
  const started = await exit.start({ descriptor, fundingTxHex: raw, deposit: { txid: tx.id, vout: 0 },
    destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "3", costAccepted: true, approve: (t) => t.payout });
  const lines = (round0: string) => ({ pinning: "2147483648 500000000 0 0 0 1", round0, round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" });
  const solutionA = { ...started, hits: lines("0,1,2,3,4,5,6,7 0 0 0 1") };
  const solutionB = { ...started, hits: lines("0,1,2,3,4,5,6,8 0 0 0 1") };

  await expect(exit.assemble(solutionA)).rejects.toThrow("device unplugged");
  expect(rows.get(`qsb-intent:mainnet:${vault.scriptHash}:solved`)).toContain("0,1,2,3,4,5,6,7 0 0 0 1");
  expect(rows.has(`qsb-assembly:mainnet:${vault.scriptHash}:raw`)).toBe(false);
  deviceConnected = true;
  // The file now holds another solution, or none: the journal's kept one is assembled.
  await expect(exit.assemble(solutionB)).resolves.toMatchObject({ vaultId: started.vault.id });
  await expect(exit.assemble({ ...started, hits: {} })).resolves.toMatchObject({ vaultId: started.vault.id });
  await expect(exit.problem(started)).rejects.toThrow("run assemble");
});

it("finishes from a kept result whose binding was never written, and won't search again", async () => {
  const rows = new Map<string, string>();
  let failBinding = true;
  const authorizations: AuthorizationStore = {
    get: async (key) => rows.get(key),
    claim: async (key, value) => {
      if (failBinding && key.startsWith("qsb-assembly:")) throw new Error("store unavailable");
      if (rows.has(key) && rows.get(key) !== value) throw new Error("Conflicting one-time authorization.");
      rows.set(key, value);
    },
  };
  const custody: ExternalCustody = { confirmVault: async () => {},
    authorizeWithdrawal: async (request) => localQsb().qsb.assembleQsb("", request.solved.manifest, request.solved.solution) };
  const owner = wallet(new FakeChain());
  const exit = new QsbExit({ authorizations, custody, signer: loopbackTestSigner(owner.wif, API) });
  const vault = generatePqb();
  const descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex, scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: hex.decode(vault.scriptHex), amount: 100000n });
  const started = await exit.start({ descriptor, fundingTxHex: hex.encode(tx.toBytes(true, false)), deposit: { txid: tx.id, vout: 0 },
    destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "3", costAccepted: true, approve: (t) => t.payout });
  const hits = (round0: string) => ({ pinning: "2147483648 500000000 0 0 0 1", round0, round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" });
  await expect(exit.assemble({ ...started, hits: hits("0,1,2,3,4,5,6,7 0 0 0 1") })).rejects.toThrow("store unavailable");
  expect(rows.has(`qsb-assembly:mainnet:${vault.scriptHash}`)).toBe(false);
  await expect(exit.problem(started)).rejects.toMatchObject({ code: "exit_assembly_bound" });
  failBinding = false;
  await expect(exit.assemble({ ...started, hits: hits("0,1,2,3,4,5,6,8 0 0 0 1") })).resolves.toMatchObject({ vaultId: started.vault.id });
  expect(rows.get(`qsb-intent:mainnet:${vault.scriptHash}:solved`)).toContain("0,1,2,3,4,5,6,7 0 0 0 1");
});

it("never keeps a solution that an older binding doesn't name", async () => {
  const rows = new Map<string, string>();
  const authorizations: AuthorizationStore = {
    get: async (key) => rows.get(key),
    claim: async (key, value) => {
      if (rows.has(key) && rows.get(key) !== value) throw new Error("Conflicting one-time authorization.");
      rows.set(key, value);
    },
  };
  const custody: ExternalCustody = { confirmVault: async () => {},
    authorizeWithdrawal: async (request) => localQsb().qsb.assembleQsb("", request.solved.manifest, request.solved.solution) };
  const owner = wallet(new FakeChain());
  const exit = new QsbExit({ authorizations, custody, signer: loopbackTestSigner(owner.wif, API) });
  const vault = generatePqb();
  const descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex, scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: hex.decode(vault.scriptHex), amount: 100000n });
  const started = await exit.start({ descriptor, fundingTxHex: hex.encode(tx.toBytes(true, false)), deposit: { txid: tx.id, vout: 0 },
    destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "3", costAccepted: true, approve: (t) => t.payout });
  // An older SDK's binding, to another solution, with no kept result.
  rows.set(`qsb-assembly:mainnet:${vault.scriptHash}`, "ab".repeat(32));
  const hits = { pinning: "2147483648 500000000 0 0 0 1", round0: "0,1,2,3,4,5,6,7 0 0 0 1", round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" };
  await expect(exit.assemble({ ...started, hits })).rejects.toThrow("binds this vault's one assembly to another solution");
  expect(rows.has(`qsb-intent:mainnet:${vault.scriptHash}:solved`)).toBe(false);
});

it("assembles the solution an earlier SDK bound, even when this one kept another", async () => {
  const journal = () => {
    const rows = new Map<string, string>();
    const authorizations: AuthorizationStore = { get: async (key) => rows.get(key), claim: async (key, value) => {
      if (rows.has(key) && rows.get(key) !== value) throw new Error("Conflicting one-time authorization.");
      rows.set(key, value);
    } };
    return { rows, authorizations };
  };
  let unplugged = false;
  const custody: ExternalCustody = { confirmVault: async () => {}, authorizeWithdrawal: async (request) => {
    if (unplugged) throw new Error("device unplugged");
    return localQsb().qsb.assembleQsb("", request.solved.manifest, request.solved.solution);
  } };
  const owner = wallet(new FakeChain());
  const vault = generatePqb();
  const descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex, scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: hex.decode(vault.scriptHex), amount: 100000n });
  const terms = { descriptor, fundingTxHex: hex.encode(tx.toBytes(true, false)), deposit: { txid: tx.id, vout: 0 },
    destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feeRate: "3", costAccepted: true as const, approve: (t: { payout: string }) => t.payout };
  const hits = (round0: string) => ({ pinning: "2147483648 500000000 0 0 0 1", round0, round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" });
  // The binding an earlier SDK would write for B, taken from a journal where B was assembled.
  const old = journal(), oldExit = new QsbExit({ authorizations: old.authorizations, custody, signer: loopbackTestSigner(owner.wif, API) });
  const startedOld = await oldExit.start(terms);
  const signedB = await oldExit.assemble({ ...startedOld, hits: hits("0,1,2,3,4,5,6,8 0 0 0 1") });
  // This journal holds the same intent, keeps A, and then gets B's binding.
  const mine = journal();
  for (const [key, value] of old.rows) if (key.startsWith("qsb-intent:") && !key.endsWith(":solved") || key.startsWith("qsb-policy:") || key.startsWith("qsb-deposit:")) mine.rows.set(key, value);
  const exit = new QsbExit({ authorizations: mine.authorizations, custody, signer: loopbackTestSigner(owner.wif, API) });
  unplugged = true;
  await expect(exit.assemble({ ...startedOld, hits: hits("0,1,2,3,4,5,6,7 0 0 0 1") })).rejects.toThrow("device unplugged");
  for (const key of [`qsb-assembly:mainnet:${vault.scriptHash}`, `qsb-assembly:mainnet:${vault.scriptHash}:raw`]) mine.rows.set(key, old.rows.get(key)!);
  unplugged = false;
  // The kept A doesn't match the binding, so the file's B is assembled.
  expect(await exit.assemble({ ...startedOld, hits: hits("0,1,2,3,4,5,6,8 0 0 0 1") })).toEqual(signedB);
});
