// The exit route: a withdrawal finished without the service. Public synthetic fixtures only: no GPU
// search, no miner and no mainnet spend.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ planner: false }));
vi.mock("../sdk/public-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("./sdk-planner-double");
  return { publicRuntime: () => mocks.planner ? publicPlannerDouble(actual.publicRuntime()) : actual.publicRuntime() };
});
vi.mock("../src/lib/pqb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/pqb")>();
  const { parseHit } = await import("../src/pqb-core/grind");
  // With the planner double, any well-formed line counts as solved, as no test can search for one.
  return { ...actual, checkPqbHit: (packet: Parameters<typeof actual.checkPqbHit>[0], line: string) =>
    mocks.planner ? { ...parseHit(packet, line), stage: packet.stage, digest: new Uint8Array(32) } : actual.checkPqbHit(packet, line) };
});
import { generatePqb } from "../src/lib/pqb";
import { canonicalManifest } from "../src/lib/model";
import { runCli } from "../sdk/cli";
import { digest } from "../sdk/signing";
import { QsbExit, type AuthorizationStore, type ExitTerms, type ExitWithdrawal, type ExternalCustody } from "../sdk/index";
import { pqbReference } from "../server/pqb-reference";
import { localQsb, wallet, FakeChain } from "./sdk-fixture";
import { loopbackTestSigner } from "./test-signer";
import { API } from "./sdk-fixture";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/pqb-solved-synthetic/${name}`, import.meta.url), "utf8");
const solved = JSON.parse(fixture("solved-public.json"));
const solvedVault = JSON.parse(fixture("public-fixture.json")).rows[0].vault;
const hits = solved.solution.pqb as { pinning: string; round0: string; round1: string };
const DESTINATION = solved.manifest.destination as string;

function manager() {
  const rows = new Map<string, string>();
  const authorizations: AuthorizationStore = {
    get: async (key) => rows.get(key),
    claim: async (key, value) => {
      if (rows.has(key) && rows.get(key) !== value) throw new Error("Conflicting one-time authorization.");
      rows.set(key, value);
    },
  };
  const custody = {
    confirmVault: vi.fn<ExternalCustody["confirmVault"]>(async () => {}),
    authorizeWithdrawal: vi.fn<ExternalCustody["authorizeWithdrawal"]>(async (request) =>
      localQsb().qsb.assembleQsb("", request.solved.manifest, request.solved.solution)),
  };
  const chain = new FakeChain(), owner = wallet(chain), signer = loopbackTestSigner(owner.wif, API);
  return { rows, authorizations, custody, signer, owner, chain, exit: new QsbExit({ authorizations, custody, signer }) };
}
/** A transaction paying `scripts`, 100,000 sats each. */
function funding(...scripts: string[]) {
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  for (const script of scripts) tx.addOutput({ script: hex.decode(script), amount: 100000n });
  return { txid: tx.id, raw: hex.encode(tx.toBytes(true, false)) };
}
const terms = { destination: DESTINATION, feeRate: "3", costAccepted: true, approve: (shown: ExitTerms) => shown.payout } as const;
/** The custodian's own record of the vault's deposit. */
const at = (tx: { txid: string }, vout = 0) => ({ deposit: { txid: tx.txid, vout } });

let fetches: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mocks.planner = false;
  fetches = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("The exit route makes no network call."));
});
afterEach(() => {
  expect(fetches).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("starting", () => {
  it("claims a new one-input intent before any search, and resumes it unchanged", async () => {
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const tx = funding("51", vault.scriptHex);
    const started = await m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx, 1) });
    expect(started.manifest).toMatchObject({ funding: { txid: tx.txid, vout: 1, value: "100000" }, destination: DESTINATION });
    expect(started.manifest.helper).toBeUndefined();
    expect(BigInt(started.manifest.outputValue) + BigInt(started.manifest.fee)).toBe(100000n);
    expect(m.custody.confirmVault).toHaveBeenCalledOnce();
    expect(m.rows.get(`qsb-intent:mainnet:${vault.scriptHash}`)).toBe(JSON.stringify(started.manifest));
    const resumed = await m.exit.start({ descriptor, fundingTxHex: tx.raw, costAccepted: true });
    expect(resumed.manifest).toEqual(started.manifest);
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx, 1) })).rejects.toMatchObject({ code: "withdrawal_intent_exists" });
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, vaultId: randomUUID(), costAccepted: true }))
      .rejects.toMatchObject({ code: "withdrawal_intent_elsewhere" });
    await expect(m.exit.start({ descriptor, fundingTxHex: funding(vault.scriptHex).raw, costAccepted: true }))
      .rejects.toThrow("doesn't hold the vault's deposit");
  });

  it("claims nothing until the exact terms are approved", async () => {
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const tx = funding(vault.scriptHex), approve = vi.fn((_: ExitTerms) => "100000");
    for (const refused of [{ ...terms, approve }, { ...terms, approve: undefined }])
      await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, ...refused, ...at(tx) })).rejects.toThrow("weren't approved");
    expect(approve).toHaveBeenCalledWith({ deposit: { txid: tx.txid, vout: 0, value: "100000" }, destination: DESTINATION,
      payout: expect.any(String), fee: expect.any(String), feeRate: "3", vaultInJournal: false });
    // No unfinished attempt writes to the journal, so each one still reports that it doesn't know the vault.
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, costAccepted: true })).rejects.toMatchObject({ code: "exit_intent_missing" });
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx), feeRate: "nothing" })).rejects.toThrow();
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx), approve })).rejects.toThrow("weren't approved");
    expect(approve.mock.lastCall![0].vaultInJournal).toBe(false);
    expect(m.rows.size).toBe(0);
    expect(m.custody.confirmVault).not.toHaveBeenCalled();
    // A vault the SDK has registered is known.
    const other = manager(), policy = `qsb-policy:mainnet:${vault.scriptHash}`;
    await other.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx) });
    m.rows.set(policy, other.rows.get(policy)!);
    await m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx), approve: (shown) => (approve(shown), shown.payout) });
    expect(approve.mock.lastCall![0].vaultInJournal).toBe(true);
  });

  it("never resumes a cancelled intent: the next one takes the journal's next key", async () => {
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const tx = funding(vault.scriptHex), key = `qsb-intent:mainnet:${vault.scriptHash}`;
    const first = await m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx) });
    m.rows.set(`${key}:cancelled`, digest(m.rows.get(key)!));
    await expect(m.exit.problem(first)).rejects.toMatchObject({ code: "exit_file_outdated" });
    const second = await m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx) });
    expect(second.manifest.idempotencyKey).not.toBe(first.manifest.idempotencyKey);
    expect(m.rows.get(`${key}:1`)).toBe(JSON.stringify(second.manifest));
  });

  it("spends only the recorded deposit, never another payment to the vault's script", async () => {
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const real = funding(vault.scriptHex, vault.scriptHex), stray = funding(vault.scriptHex), other = funding("51");
    // A payment to the script isn't enough: without the recorded outpoint nothing is claimed.
    await expect(m.exit.start({ descriptor, fundingTxHex: stray.raw, ...terms })).rejects.toMatchObject({ code: "exit_intent_missing" });
    for (const [tx, deposit] of [[stray, at(real)], [other, at(other)], [real, at(real, 2)]] as const)
      await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx), ...deposit })).rejects.toMatchObject({ code: "exit_transaction_mismatch" });
    expect(m.rows.size).toBe(0);
    expect((await m.exit.start({ descriptor, fundingTxHex: real.raw, ...terms, ...at(real, 1) })).manifest.funding).toMatchObject({ txid: real.txid, vout: 1 });
    await expect(m.exit.start({ descriptor, fundingTxHex: real.raw, costAccepted: true, ...at(real, 0) })).rejects.toMatchObject({ code: "withdrawal_intent_exists" });
  });
});

describe("with the deposit the SDK recorded", () => {
  it("uses the journal's deposit record, and refuses any other output of the script", async () => {
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const real = funding(vault.scriptHex, vault.scriptHex);
    m.rows.set(`qsb-deposit:mainnet:${vault.scriptHash}`, JSON.stringify({ txid: real.txid, vout: 1 }));
    await expect(m.exit.start({ descriptor, fundingTxHex: real.raw, ...terms, ...at(real, 0) })).rejects.toMatchObject({ code: "funding_mismatch" });
    expect(m.rows.has(`qsb-intent:mainnet:${vault.scriptHash}`)).toBe(false);
    // Without --deposit the record names it.
    expect((await m.exit.start({ descriptor, fundingTxHex: real.raw, ...terms })).manifest.funding).toMatchObject({ txid: real.txid, vout: 1 });
  });
  it("refuses a saved intent whose deposit isn't the recorded one", async () => {
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const real = funding(vault.scriptHex, vault.scriptHex);
    await m.exit.start({ descriptor, fundingTxHex: real.raw, ...terms, ...at(real, 0) });
    m.rows.set(`qsb-deposit:mainnet:${vault.scriptHash}`, JSON.stringify({ txid: real.txid, vout: 1 }));
    await expect(m.exit.start({ descriptor, fundingTxHex: real.raw, costAccepted: true })).rejects.toMatchObject({ code: "funding_mismatch" });
  });
});

describe("the search", () => {
  /** The archived synthetic solution, as an exit file whose intent the journal holds. */
  async function archived() {
    const m = manager(), manifest = canonicalManifest(solved.manifest);
    m.rows.set(`qsb-intent:mainnet:${solvedVault.scriptHash}`, JSON.stringify(manifest));
    const file: ExitWithdrawal = { format: "qsb-exit-withdrawal-v1", vault: { ...solvedVault, paymentAddress: m.signer.address },
      manifest, fundingPreviousTxHex: funding(solvedVault.scriptHex).raw, helperPreviousTxHex: funding("51").raw, hits: {}, emptyPinnings: [] };
    return { ...m, file, manifest };
  }
  const problemOf = (manifest: unknown, stage: string, solution?: unknown) => Buffer.from((pqbReference({ action: "export",
    publicStateJson: solvedVault.publicStateJson, manifest, stage, solution }) as { problemBase64: string }).problemBase64, "base64").toString();

  it("exports the coordinator's own problems and finds the archived solution stage by stage", async () => {
    const { exit, file, manifest, custody } = await archived();
    const pin = await exit.problem(file);
    expect(pin).toEqual({ stage: "pinning", problem: problemOf(manifest, "pinning") });
    const one = await exit.addHits(file, [hits.pinning, "never read"]);
    expect(one).toMatchObject({ solved: true, checked: 1 });
    // C(108, 7) and C(100, 8): every prefix of a round.
    expect(await exit.problem(one.withdrawal)).toEqual({ stage: "round0", problem: problemOf(manifest, "round1", solved.solution),
      queue: "0 27883218168\n" });
    const two = await exit.addHits(one.withdrawal, [hits.round0]);
    expect(await exit.problem(two.withdrawal)).toEqual({ stage: "round1", problem: problemOf(manifest, "round2", solved.solution),
      queue: "0 186087894300\n" });
    const three = await exit.addHits(two.withdrawal, [hits.round1]);
    expect(await exit.problem(three.withdrawal)).toBeUndefined();
    expect(three.withdrawal.hits).toEqual(hits);
    // The fixture's deposit is no real transaction, so signing stops before the custody is asked.
    await expect(exit.assemble(three.withdrawal)).rejects.toThrow("mismatch");
    expect(custody.authorizeWithdrawal).not.toHaveBeenCalled();
    // The rounds of a dropped pinning solution hold nothing, so its line in an old hits file is skipped.
    const restarted = await exit.restart(one.withdrawal);
    expect(restarted).toMatchObject({ hits: {}, emptyPinnings: [hits.pinning] });
    expect(await exit.addHits(restarted, [hits.pinning])).toMatchObject({ solved: false, checked: 0, next: "pinning" });
    await expect(exit.restart(restarted)).rejects.toThrow("No pinning solution");
  });

  it("refuses a hit from another problem, an edited file and a skipped stage", async () => {
    const { exit, file } = await archived();
    await expect(exit.addHits(file, [hits.pinning.replace(/^\d+/, (n) => String(Number(n) + 1))])).rejects.toMatchObject({ code: "exit_hit_invalid", message: expect.stringContaining("does not reproduce") });
    await expect(exit.addHits(file, [hits.round0])).rejects.toThrow("does not parse");
    // One bad line hides neither a later solution nor itself.
    expect(await exit.addHits(file, ["damaged", hits.pinning])).toMatchObject({ solved: true, checked: 1, next: "round0" });
    await expect(exit.addHits(file, ["", "damaged"])).rejects.toMatchObject({ code: "exit_hit_invalid", details: { refusedLines: [2] } });
    const bad = Array<string>(50).fill("damaged");
    await expect(exit.addHits(file, bad)).rejects.toMatchObject({ details: { refusedLines: bad.slice(0, 20).map((_, i) => i + 1) } });
    expect(await exit.addHits(file, [...bad, hits.pinning])).toMatchObject({ solved: true });
    await expect(exit.problem({ ...file, hits: { round0: hits.round0 } })).rejects.toMatchObject({ code: "exit_hit_invalid" });
    await expect(exit.problem({ ...file, manifest: { ...file.manifest, fee: "2000", outputValue: "108000" } }))
      .rejects.toMatchObject({ code: "exit_file_outdated" });
    await expect(exit.assemble(file)).rejects.toThrow("Solve the pinning stage first");
    expect(await exit.addHits(file, ["", " "])).toMatchObject({ solved: false, checked: 0 });
  });
});

describe("assembling, with a planner double and no real solution", () => {
  const lines = (round0: string) => ({ pinning: "2147483648 500000000 0 0 0 1", round0, round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" });
  it("binds one assembly in the shared journal, returns the same bytes again and refuses a second solution", async () => {
    mocks.planner = true;
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const tx = funding(vault.scriptHex);
    const started = await m.exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx) });
    const file = { ...started, hits: lines("0,1,2,3,4,5,6,7 0 0 0 1") };
    const signed = await m.exit.assemble(file);
    expect(signed).toMatchObject({ jobId: started.manifest.idempotencyKey, vaultId: started.vault.id });
    const spend = btc.Transaction.fromRaw(hex.decode(signed.rawTxHex), { allowUnknownInputs: true, allowUnknownOutputs: true });
    expect(spend.id).toBe(signed.txid);
    expect(hex.encode(spend.getInput(0).txid!)).toBe(tx.txid);
    expect(spend.getOutput(0).amount).toBe(BigInt(started.manifest.outputValue));
    expect(await m.exit.assemble(file)).toEqual(signed);
    // Only the bound solution can ever be signed, so nothing sends the caller to search for another.
    await expect(m.exit.problem(started)).rejects.toMatchObject({ code: "exit_assembly_bound" });
    await expect(m.exit.restart(file)).rejects.toMatchObject({ code: "exit_assembly_bound" });
    const calls = m.custody.authorizeWithdrawal.mock.calls.length;
    // Another solution of the same intent, whichever route found it, would reveal a second set of secrets:
    // the journal's kept solution is assembled instead.
    expect(await m.exit.assemble({ ...started, hits: lines("0,1,2,3,4,5,6,8 0 0 0 1") })).toEqual(signed);
    for (const [request] of m.custody.authorizeWithdrawal.mock.calls.slice(calls))
      expect(request.solved).toEqual(m.custody.authorizeWithdrawal.mock.calls[0][0].solved);
  });

  it("finishes a saved two-input intent, with the helper signed by the wallet", async () => {
    mocks.planner = true;
    const m = manager(), vault = generatePqb(), descriptor = { config: "PQB" as const, scriptHex: vault.scriptHex,
      scriptHash: vault.scriptHash, publicStateJson: vault.publicStateJson };
    const tx = funding(vault.scriptHex);
    const base = await manager().exit.start({ descriptor, fundingTxHex: tx.raw, ...terms, ...at(tx) });
    const manifest = canonicalManifest({ ...base.manifest, helper: { txid: m.owner.fundingTxid, vout: 1, value: "50000" },
      outputValue: "148000", fee: "2000" });
    m.rows.set(`qsb-intent:mainnet:${vault.scriptHash}`, JSON.stringify(manifest));
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, costAccepted: true }))
      .rejects.toMatchObject({ code: "exit_transaction_mismatch", message: expect.stringContaining("Supply") });
    await expect(m.exit.start({ descriptor, fundingTxHex: tx.raw, helperTxHex: funding("51", "51").raw, costAccepted: true }))
      .rejects.toMatchObject({ code: "exit_transaction_mismatch", message: expect.stringContaining("helper output") });
    const helperTxHex = await (await m.chain.fetch(`https://chain.test/tx/${m.owner.fundingTxid}/hex`)).text();
    const started = await m.exit.start({ descriptor, fundingTxHex: tx.raw, helperTxHex, costAccepted: true });
    const signed = await m.exit.assemble({ ...started, hits: lines("0,1,2,3,4,5,6,7 0 0 0 1") });
    expect(signed).toMatchObject({ helperSighash: "SIGHASH_ALL", helperSignatureVerified: true });
  });
});

it("runs every step from the CLI with an external agent and no API URL", async () => {
  mocks.planner = true;
  const m = manager(), vault = generatePqb(), cwd = mkdtempSync(path.join(tmpdir(), "qsb-exit-"));
  const agent = path.join(cwd, "agent.mjs");
  writeFileSync(agent, `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const { operation, input } = JSON.parse(readFileSync(0, 'utf8'));
const file = key => ${JSON.stringify(cwd)} + '/journal-' + Buffer.from(key).toString('hex');
const get = key => { try { return readFileSync(file(key), 'utf8'); } catch { return null; } };
let result = true;
if (operation === 'authorizations.get') result = get(input.key);
else if (operation === 'authorizations.claim') { if ((get(input.key) ?? input.value) !== input.value) process.exit(1); writeFileSync(file(input.key), input.value); }
else if (operation === 'custody.authorizeWithdrawal') { result = get('witness'); if (!result) process.exit(1); }
else if (operation !== 'custody.confirmVault') process.exit(1);
console.log(JSON.stringify({ result }));
`, { mode: 0o700 });
  const { stateJson: _secret, ...descriptor } = vault;
  writeFileSync(path.join(cwd, "descriptor.json"), JSON.stringify({ config: "PQB", ...descriptor }));
  const deposit = funding(vault.scriptHex);
  writeFileSync(path.join(cwd, "funding.hex"), deposit.raw + "\n");
  writeFileSync(path.join(cwd, "hits.txt"), "\n");
  const run = async (...argv: string[]) => {
    const stdout = new PassThrough(), stderr = new PassThrough(); let out = "", err = "";
    stdout.on("data", (c) => out += c); stderr.on("data", (c) => err += c);
    const code = await runCli(["exit", ...argv], { cwd, interactive: false, stdin: Readable.from([]), stdout, stderr,
      env: { PATH: process.env.PATH, QSB_AGENT: agent, QSB_ADDRESS: m.signer.address, QSB_PUBLIC_KEY: m.signer.publicKey } });
    return { code, out: out ? JSON.parse(out) : undefined, err };
  };
  const start = ["start", "--descriptor", "descriptor.json", "--funding-tx", "funding.hex", "--deposit", `${deposit.txid}:0`, "--destination", DESTINATION, "--fee-rate", "3", "--out", "exit.json"];
  expect(await run(...start)).toMatchObject({ code: 2, err: expect.stringContaining("--accept-costs") });
  const intent = path.join(cwd, "journal-" + Buffer.from(`qsb-intent:mainnet:${vault.scriptHash}`).toString("hex"));
  for (const wrong of [[], ["--approve-payout", "100000"]])
    expect(await run(...start, "--accept-costs", ...wrong)).toMatchObject({ code: 2, err: expect.stringMatching(/Deposit: .* \(100000 sats\)[^]*Nothing was claimed/) });
  expect(existsSync(intent)).toBe(false);
  expect(await run("start", "--descriptor", "descriptor.json", "--funding-tx", "funding.hex", "--accept-costs", "--out", "exit.json"))
    .toMatchObject({ code: 1, err: expect.stringContaining("exit_intent_missing") });
  expect((await run(...start, "--accept-costs")).err).toContain("no record of this vault");
  const payout = /Payout: (\d+) sats/.exec((await run(...start, "--accept-costs")).err)![1];
  expect(await run(...start, "--accept-costs", "--approve-payout", payout)).toMatchObject({ code: 0,
    out: { funding: { vout: 0, value: "100000" }, destination: DESTINATION, outputValue: payout, next: "pinning" } });
  expect(existsSync(intent)).toBe(true);
  expect(await run("problem", "--state", "exit.json", "--out", "pinning.txt")).toMatchObject({ code: 0, out: { stage: "pinning" } });
  expect(readFileSync(path.join(cwd, "pinning.txt"), "utf8").length).toBeGreaterThan(1000);
  expect(await run("hits", "--state", "exit.json", "--hits", "hits.txt", "--out", "next.json"))
    .toMatchObject({ code: 1, out: { solved: false, next: "pinning" } });
  expect(() => readFileSync(path.join(cwd, "next.json"))).toThrow();
  // A copy made while the grinder writes: its last line is cut off, so it isn't read.
  writeFileSync(path.join(cwd, "hits.txt"), "2147483648 5000");
  expect(await run("hits", "--state", "exit.json", "--hits", "hits.txt", "--out", "next.json"))
    .toMatchObject({ code: 1, out: { checked: 0, solved: false } });
  // The planner double stands in for solved searches from here on.
  writeFileSync(path.join(cwd, "bad.txt"), "\ndamaged\n");
  expect(await run("hits", "--state", "exit.json", "--hits", "bad.txt", "--out", "next.json"))
    .toMatchObject({ code: 1, err: expect.stringMatching(/exit_hit_invalid[^]*First refused lines: 2\./) });
  const lines = { pinning: "2147483648 500000000 0 0 0 1", round0: "0,1,2,3,4,5,6,7 0 0 0 1", round1: "0,1,2,3,4,5,6,7,8 0 0 0 1" };
  const started = JSON.parse(readFileSync(path.join(cwd, "exit.json"), "utf8")) as ExitWithdrawal;
  const file = (name: string, value: ExitWithdrawal) => writeFileSync(path.join(cwd, name), JSON.stringify(value));
  file("one.json", { ...started, hits: { pinning: lines.pinning } });
  expect(await run("problem", "--state", "one.json", "--out", "round0.txt")).toMatchObject({ code: 2, err: expect.stringContaining("--queue") });
  expect(await run("problem", "--state", "one.json", "--out", "round0.txt", "--queue", "round0.queue"))
    .toMatchObject({ code: 0, out: { stage: "round0" } });
  expect(readFileSync(path.join(cwd, "round0.queue"), "utf8")).toBe("0 27883218168\n");
  expect(await run("assemble", "--state", "one.json", "--out", "signed.json")).toMatchObject({ code: 1 });
  expect(await run("restart", "--state", "one.json", "--out", "again.json")).toMatchObject({ code: 0, out: { next: "pinning" } });
  expect(JSON.parse(readFileSync(path.join(cwd, "again.json"), "utf8"))).toEqual({ ...started, emptyPinnings: [lines.pinning] });
  const complete = { ...started, hits: lines };
  file("three.json", complete);
  // The custody fails once after the journal is bound: the same file finishes, and no other search starts.
  expect(await run("assemble", "--state", "three.json", "--out", "signed.json"))
    .toMatchObject({ code: 1, err: expect.stringContaining("withdrawal authorization failed") });
  expect(await run("problem", "--state", "again.json", "--out", "late.txt")).toMatchObject({ code: 1, err: expect.stringContaining("exit_assembly_bound") });
  m.rows.set(`qsb-intent:mainnet:${vault.scriptHash}`, JSON.stringify(started.manifest));
  const expected = await m.exit.assemble(complete);
  writeFileSync(path.join(cwd, "journal-" + Buffer.from("witness").toString("hex")), expected.rawTxHex);
  expect(await run("assemble", "--state", "three.json", "--out", "signed.json")).toMatchObject({ code: 0, out: expected });
  expect(JSON.parse(readFileSync(path.join(cwd, "signed.json"), "utf8"))).toEqual(expected);
});
