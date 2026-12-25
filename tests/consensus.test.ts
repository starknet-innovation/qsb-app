import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ConsensusError, CoreConsensus } from "../server/consensus";
import { ChainError, Esplora } from "../server/chain";
import { attachedApiErrorCode } from "../server/api-errors";
import { parseScript } from "../src/pqb-core/tx";
import mainnetV1 from "./fixtures/pqb-mainnet-v1.json";

function fixture(taproot: boolean | "legacy", oneInput = false) {
  // Public, synthetic test key and nonexistent funding only. Never broadcast.
  const key = new Uint8Array(32).fill(7),
    pub = secp256k1.getPublicKey(key);
  const payment = taproot === true ? btc.p2tr(pub.slice(1)) : btc.p2wpkh(pub);
  const vault = taproot === "legacy" ? btc.p2sh(btc.p2pk(pub)) : payment;
  const previous = new btc.Transaction();
  previous.addInput({ txid: "11".repeat(32), index: 0 });
  previous.addOutput({ script: payment.script, amount: 100000n });
  previous.addOutput({ script: vault.script, amount: 200000n });
  const tx = new btc.Transaction();
  // A one-input withdrawal spends only the vault output.
  for (let i = oneInput ? 1 : 0; i < 2; i++)
    tx.addInput({
      txid: previous.id,
      index: i,
      witnessUtxo: {
        script: i ? vault.script : payment.script,
        amount: i ? 200000n : 100000n,
      },
      ...(taproot === true ? { tapInternalKey: pub.slice(1) } : {}),
      ...(taproot === "legacy" && i === 1
        ? {
            nonWitnessUtxo: previous.toBytes(true, true),
            redeemScript: btc.p2pk(pub).script,
          }
        : {}),
    });
  tx.addOutput({ script: btc.p2wpkh(pub).script, amount: oneInput ? 190000n : 290000n });
  tx.sign(key);
  tx.finalize();
  const chain = new Esplora();
  vi.spyOn(chain, "raw").mockResolvedValue({
    tx: previous,
    raw: hex.encode(previous.toBytes(true, true)),
  });
  vi.spyOn(chain, "unspent").mockResolvedValue({
    previousTxHex: hex.encode(previous.toBytes(true, true)),
    confirmations: 2,
  });
  return { tx, chain, previous };
}
it("fails closed when native verifier is unavailable", async () => {
  const { tx, chain } = fixture(false);
  await expect(
    new CoreConsensus("/nonexistent/qsb-consensus").verify(
      hex.encode(tx.extract()),
      chain,
    ),
  ).rejects.toThrow("consensus");
});
it("rejects unconfirmed/spent chain outputs before native invocation", async () => {
  const { tx, chain } = fixture(false);
  vi.mocked(chain.unspent).mockRejectedValue(Error("spent"));
  await expect(
    new CoreConsensus().verify(hex.encode(tx.extract()), chain),
  ).rejects.toThrow("consensus");
});
it("keeps a chain provider failure apart from a refused transaction", async () => {
  const { tx, chain } = fixture(false);
  const raw = hex.encode(tx.extract());
  const outage = new ChainError("Chain lookup failed (502). Retry before signing.", "chain_unavailable");
  vi.mocked(chain.unspent).mockRejectedValue(outage);
  await expect(new CoreConsensus().verify(raw, chain)).rejects.toBe(outage);
  // No response at all: the fetch error keeps its class and carries the code app.onError reads.
  const offline = new Esplora("https://chain.invalid", async () => {
    throw new TypeError("fetch failed");
  });
  const error = await new CoreConsensus().verify(raw, offline).catch((e) => e);
  expect(error).toBeInstanceOf(TypeError);
  expect(attachedApiErrorCode(error)).toBe("chain_unavailable");
  await expect(new CoreConsensus().verify("00", chain)).rejects.toBeInstanceOf(ConsensusError);
});
it("starts both previous-output reads together while preserving ordered input verification", async () => {
  const { tx, chain, previous } = fixture(false);
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(chain.raw).mockImplementation(async () => {
    await barrier;
    return { tx: previous, raw: hex.encode(previous.toBytes(true, true)) };
  });
  const result = new CoreConsensus("/nonexistent/qsb-consensus").verify(
    hex.encode(tx.extract()),
    chain,
  );
  const rejected = expect(result).rejects.toThrow("consensus");
  expect(chain.raw).toHaveBeenCalledTimes(2);
  expect(chain.unspent).not.toHaveBeenCalled();
  release();
  await rejected;
  expect(
    vi.mocked(chain.unspent).mock.calls.map((call) => call[0].vout),
  ).toEqual([0, 1]);
});
it("passes a one-input withdrawal's single spent output, and refuses three inputs before launch", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "qsb-consensus-inputs-"));
  const executable = path.join(dir, "fake"),
    stdin = path.join(dir, "stdin");
  writeFileSync(
    executable,
    "#!/bin/sh\ncat >'" + stdin + "'\nprintf 'core-27.2-api2-all-inputs-valid\\n'\n",
    { mode: 0o700 },
  );
  try {
    const verifier = new CoreConsensus(executable);
    const { tx, chain, previous } = fixture("legacy", true);
    await verifier.verify(hex.encode(tx.extract()), chain);
    const lines = readFileSync(stdin, "utf8").trim().split("\n");
    expect(lines.slice(1)).toEqual([
      "1",
      "200000",
      hex.encode(previous.getOutput(1).script!),
    ]);
    rmSync(stdin);
    const decoded = btc.RawTx.decode(tx.extract());
    decoded.inputs.push(
      { ...decoded.inputs[0], index: 0 },
      { ...decoded.inputs[0], txid: hex.decode("22".repeat(32)) },
    );
    await expect(
      verifier.verify(hex.encode(btc.RawTx.encode(decoded)), chain),
    ).rejects.toThrow("consensus");
    expect(existsSync(stdin)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
// Fake executable only observes that contextual guards precede interpreter launch.
// These tests do not claim cryptographic verification.
it("rejects money-range and immature coinbase inputs before interpreter launch", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "qsb-consensus-guards-"));
  const executable = path.join(dir, "fake"),
    marker = path.join(dir, "invoked");
  writeFileSync(
    executable,
    "#!/bin/sh\ncat >/dev/null\ntouch '" +
      marker +
      "'\nprintf 'core-27.2-api2-all-inputs-valid\\n'\n",
    { mode: 0o700 },
  );
  try {
    const verifier = new CoreConsensus(executable);
    for (const kind of [
      "output-max",
      "output-total",
      "input-max",
      "input-total",
      "overspend",
      "coinbase-99",
    ]) {
      const { tx, chain, previous } = fixture(false);
      const decoded = btc.RawTx.decode(tx.extract());
      if (kind === "output-max") decoded.outputs[0].amount = 2100000000000001n;
      if (kind === "output-total")
        decoded.outputs = [
          { amount: 2100000000000000n, script: new Uint8Array([0x51]) },
          { amount: 1n, script: new Uint8Array([0x51]) },
        ];
      if (kind === "overspend") decoded.outputs[0].amount = 300001n;
      if (kind === "input-max")
        previous.updateOutput(0, { amount: 2100000000000001n });
      if (kind === "input-total")
        previous.updateOutput(0, { amount: 2100000000000000n });
      if (kind === "coinbase-99") {
        previous.updateInput(0, { txid: "00".repeat(32), index: 0xffffffff });
        vi.mocked(chain.unspent).mockResolvedValue({
          previousTxHex: "",
          confirmations: 99,
        });
      }
      await expect(
        verifier.verify(hex.encode(btc.RawTx.encode(decoded)), chain),
      ).rejects.toThrow("consensus");
      expect(existsSync(marker)).toBe(false);
    }
    const { tx, chain, previous } = fixture(false);
    previous.updateInput(0, { txid: "00".repeat(32), index: 0xffffffff });
    vi.mocked(chain.unspent).mockResolvedValue({
      previousTxHex: "",
      confirmations: 100,
    });
    await verifier.verify(hex.encode(tx.extract()), chain);
    expect(existsSync(marker)).toBe(true); // mature boundary reaches fake interpreter
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
// Opt-in real native gate. The ordinary unit suite never pretends a mock is Core.
const native = process.env.QSB_TEST_CONSENSUS_BINARY;
describe.skipIf(!native)("real Core script interpreter", () => {
  it("accepts a signed one-input legacy vault spend and rejects its output/amount/fee/signature mutations", async () => {
    const { tx, chain } = fixture("legacy", true),
      verifier = new CoreConsensus(native);
    const raw = hex.encode(tx.extract());
    await verifier.verify(raw, chain);
    expect(chain.unspent).toHaveBeenCalledTimes(1);
    for (const mode of ["destination", "amount", "fee", "extra-output", "signature"]) {
      const decoded = btc.RawTx.decode(hex.decode(raw));
      if (mode === "destination")
        decoded.outputs[0].script = btc.p2wpkh(
          secp256k1.getPublicKey(new Uint8Array(32).fill(8)),
        ).script;
      if (mode === "amount") decoded.outputs[0].amount += 1n;
      if (mode === "fee") decoded.outputs[0].amount -= 1n;
      if (mode === "extra-output")
        decoded.outputs.push({ amount: 0n, script: new Uint8Array([0x51]) });
      if (mode === "signature") decoded.inputs[0].finalScriptSig[10] ^= 1;
      await expect(
        verifier.verify(hex.encode(btc.RawTx.encode(decoded)), chain),
      ).rejects.toThrow("consensus");
    }
  });
  for (const taproot of [false, true, "legacy"] as const)
    it(`${taproot === "legacy" ? "SegWit plus legacy P2SH" : taproot ? "Taproot" : "SegWit"} accepts signed original and rejects output/amount/fee/add-output mutations`, async () => {
      const { tx, chain, previous } = fixture(taproot),
        verifier = new CoreConsensus(native);
      const raw = hex.encode(tx.extract());
      await verifier.verify(raw, chain);
      expect(chain.unspent).toHaveBeenCalledTimes(2);
      if (taproot === "legacy")
        expect(
          btc.RawTx.decode(hex.decode(raw)).inputs[1].finalScriptSig.length,
        ).toBeGreaterThan(0);
      for (const mode of [
        "destination",
        "amount",
        "fee",
        "extra-output",
        "signature",
      ]) {
        const decoded = btc.RawTx.decode(hex.decode(raw));
        if (mode === "destination")
          decoded.outputs[0].script = btc.p2wpkh(
            secp256k1.getPublicKey(new Uint8Array(32).fill(8)),
          ).script;
        if (mode === "amount") decoded.outputs[0].amount += 1n;
        if (mode === "fee") decoded.outputs[0].amount -= 1n;
        if (mode === "extra-output")
          decoded.outputs.push({ amount: 0n, script: new Uint8Array([0x51]) });
        if (mode === "signature") decoded.witnesses![0][0][10] ^= 1;
        await expect(
          verifier.verify(hex.encode(btc.RawTx.encode(decoded)), chain),
        ).rejects.toThrow("consensus");
      }
      for (const kind of ["amount", "script"]) {
        const changed = btc.Transaction.fromRaw(previous.toBytes(true, true));
        changed.updateOutput(
          0,
          kind === "amount"
            ? { amount: 100001n }
            : {
                script: btc.p2wpkh(
                  secp256k1.getPublicKey(new Uint8Array(32).fill(8)),
                ).script,
              },
        );
        vi.mocked(chain.raw).mockResolvedValue({
          tx: changed,
          raw: hex.encode(changed.toBytes(true, true)),
        });
        await expect(verifier.verify(raw, chain)).rejects.toThrow("consensus");
      }
    });
  it("binds the amount and script of a non-signing other input in Taproot sighash", async () => {
    const key = new Uint8Array(32).fill(7),
      pub = secp256k1.getPublicKey(key);
    const payment = btc.p2tr(pub.slice(1));
    const previous = new btc.Transaction({ allowUnknownOutputs: true });
    previous.addInput({ txid: "22".repeat(32), index: 0 });
    previous.addOutput({ amount: 100000n, script: payment.script });
    // Consensus-valid anyone-can-spend synthetic output, deliberately no signature.
    previous.addOutput({ amount: 200000n, script: new Uint8Array([0x51]) });
    const tx = new btc.Transaction({
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
    });
    tx.addInput({
      txid: previous.id,
      index: 0,
      witnessUtxo: { script: payment.script, amount: 100000n },
      tapInternalKey: pub.slice(1),
    });
    tx.addInput({
      txid: previous.id,
      index: 1,
      witnessUtxo: { script: new Uint8Array([0x51]), amount: 200000n },
    });
    tx.addOutput({ amount: 290000n, script: btc.p2wpkh(pub).script });
    tx.signIdx(key, 0);
    tx.finalizeIdx(0);
    tx.updateInput(1, { finalScriptSig: new Uint8Array([0]) });
    const raw = hex.encode(tx.extract());
    const chain = new Esplora();
    vi.spyOn(chain, "raw").mockResolvedValue({
      tx: previous,
      raw: hex.encode(previous.toBytes(true, true)),
    });
    vi.spyOn(chain, "unspent").mockResolvedValue({
      previousTxHex: hex.encode(previous.toBytes(true, true)),
      confirmations: 2,
    });
    const verifier = new CoreConsensus(native);
    await verifier.verify(raw, chain);
    for (const mutation of ["amount", "script"]) {
      const changed = btc.Transaction.fromRaw(previous.toBytes(true, true), {
        allowUnknownOutputs: true,
      });
      changed.updateOutput(
        1,
        mutation === "amount"
          ? { amount: 200001n }
          : { script: new Uint8Array([0x51, 0x51]) },
      );
      vi.mocked(chain.raw).mockResolvedValue({
        tx: changed,
        raw: hex.encode(changed.toBytes(true, true)),
      });
      // Both alternate scripts still succeed independently; only input 0's Taproot
      // signature's commitment to the other spent output can reject this change.
      await expect(verifier.verify(raw, chain)).rejects.toThrow("consensus");
    }
  });
  // Each is a real PQB lock with solved puzzles, never broadcast from here: v0 is a public synthetic
  // solution over nonexistent funding, v1 a withdrawal confirmed on mainnet, so its outputs are spent.
  const solved = {
    v0: () => {
      const read = (name: string) =>
        readFileSync(new URL(`./fixtures/pqb-solved-synthetic/${name}`, import.meta.url), "utf8");
      const vault = JSON.parse(read("public-fixture.json")).rows.find((row: { vault?: unknown }) => row.vault).vault;
      const { manifest } = JSON.parse(read("solved-public.json"));
      return {
        raw: read("solved-synthetic-transaction.hex").trim(),
        // The saved bytes carry no wallet signature, so an anyone-can-spend script stands in for the
        // helper's: only the vault's own script can refuse. Its sighash doesn't commit to the helper's.
        spent: [
          { ...manifest.helper, script: new Uint8Array([0x51]) },
          { ...manifest.funding, script: hex.decode(vault.scriptHex) },
        ],
      };
    },
    v1: () => ({
      raw: mainnetV1.rawTxHex,
      spent: [{ ...mainnetV1.vault, script: hex.decode(mainnetV1.vault.scriptHex) }],
    }),
  };
  for (const [version, load] of Object.entries(solved))
    it(`accepts a solved ${version} PQB withdrawal and rejects changes to what it signs or reveals`, async () => {
      const { raw, spent } = load();
      const chain = new Esplora();
      vi.spyOn(chain, "raw").mockImplementation(async (id) => {
        const output = spent.find((o) => o.txid === id)!;
        const tx = new btc.Transaction({ allowUnknownOutputs: true });
        tx.addInput({ txid: "33".repeat(32), index: 0 });
        for (let i = 0; i <= output.vout; i++)
          tx.addOutput({ script: output.script, amount: BigInt(output.value) });
        return { tx, raw: "" };
      });
      vi.spyOn(chain, "unspent").mockResolvedValue({ previousTxHex: "", confirmations: 2 });
      const verifier = new CoreConsensus(native);
      await verifier.verify(raw, chain);
      expect(chain.unspent).toHaveBeenCalledTimes(spent.length);
      const vaultInput = spent.length - 1;
      type Decoded = ReturnType<typeof btc.RawTx.decode>;
      const refuses = async (label: string, edit: (tx: Decoded) => void) => {
        const tx = btc.RawTx.decode(hex.decode(raw));
        edit(tx);
        await expect(
          verifier.verify(hex.encode(btc.RawTx.encode(tx)), chain), label,
        ).rejects.toBeInstanceOf(ConsensusError);
      };
      await refuses("destination", (tx) => { tx.outputs[0].script[2] ^= 1; });
      await refuses("amount", (tx) => { tx.outputs[0].amount -= 1n; });
      await refuses("extra output", (tx) => { tx.outputs.push({ amount: 0n, script: new Uint8Array([0x51]) }); });
      await refuses("locktime", (tx) => { tx.lockTime -= 1; });
      for (const index of spent.keys())
        await refuses(`input ${index} sequence`, (tx) => { tx.inputs[index].sequence -= 1; });
      await refuses("extra witness item", (tx) => {
        tx.inputs[vaultInput].finalScriptSig = Uint8Array.of(0x51, ...tx.inputs[vaultInput].finalScriptSig);
      });
      // Every item the withdrawal reveals counts: signatures, keys, preimages and indices.
      const pushes = parseScript(btc.RawTx.decode(hex.decode(raw)).inputs[vaultInput].finalScriptSig);
      expect(pushes).toHaveLength(62);
      // The packaged build starts a container per check: a few at a time, and more than the CLI's limit.
      for (let start = 0; start < pushes.length; start += 8)
        await Promise.all(
          pushes.slice(start, start + 8).map(([offset, , , length], i) =>
            refuses(`witness item ${start + i}`, (tx) => {
              tx.inputs[vaultInput].finalScriptSig[offset + length - 1] ^= 1;
            }),
          ),
        );
      // The interpreter still runs, so the refusals weren't a failing runtime.
      await verifier.verify(raw, chain);
    }, 180_000);
});
