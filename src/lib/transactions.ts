import { PQB_MAX_SCRIPTSIG, PQB_NATIVE_MAX_SCRIPTSIG } from "./pqb";
import { BITCOIN_NETWORK } from "./network";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import {
  withdrawalSchema,
  withdrawalInputs,
  withdrawalInputValue,
  vaultInputIndex,
  helperIsFunding,
  type Withdrawal,
  type Job,
} from "./model";
import type { ServiceFeeOutput } from "./service-fee";
export type FundingInput = {
  txid: string;
  vout: number;
  value: bigint;
  previousTxHex: string;
  publicKey: string;
  address: string;
};
export function outputScript(address: string): Uint8Array {
  return btc.OutScript.encode(btc.Address(BITCOIN_NETWORK).decode(address));
}
const opts = { allowUnknownOutputs: true, allowUnknownInputs: true };
/** The optional service fee output's script, refused below the P2WPKH dust limit. */
function serviceFeeScript(serviceFee: ServiceFeeOutput): Uint8Array {
  const decoded = btc.Address(BITCOIN_NETWORK).decode(serviceFee.address);
  if (decoded.type !== "wpkh") throw new Error("The service fee address isn't a P2WPKH address.");
  if (serviceFee.amount < changeDustLimit(false)) throw new Error("The service fee is below the dust limit.");
  return btc.OutScript.encode(decoded);
}
/**
 * The unsigned deposit: output 0 pays the vault `amount`; with `serviceFee`, output 1 pays the
 * opted-in service fee; the last output, if any, is change back to the wallet.
 */
export function fundingPsbt(
  inputs: FundingInput[],
  scriptHex: string,
  amount: bigint,
  fee: bigint,
  changeAddress: string,
  serviceFee?: ServiceFeeOutput,
) {
  if (amount <= 0n || fee <= 0n)
    throw new Error("Amount and fee must be positive.");
  const feeScript = serviceFee ? serviceFeeScript(serviceFee) : undefined;
  if (!inputs.length)
    throw new Error("Select at least one confirmed payment UTXO.");
  const script = hex.decode(scriptHex);
  if (script.length > 10000 || script.length < 100)
    throw new Error("Invalid QSB script.");
  const tx = new btc.Transaction({ ...opts, version: 2 });
  const seen = new Set<string>();
  let total = 0n;
  for (const input of inputs) {
    const key = `${input.txid}:${input.vout}`;
    if (seen.has(key)) throw new Error("Duplicate input.");
    seen.add(key);
    const raw = hex.decode(input.previousTxHex),
      prev = btc.Transaction.fromRaw(raw, opts);
    if (prev.id !== input.txid)
      throw new Error("Previous transaction ID mismatch.");
    const out = prev.getOutput(input.vout);
    const paymentScript = outputScript(input.address);
    if (
      out.amount !== input.value ||
      !out.script ||
      hex.encode(out.script) !== hex.encode(paymentScript)
    )
      throw new Error("Input amount or owner mismatch.");
    const pub = hex.decode(input.publicKey),
      wpkh = btc.p2wpkh(pub, BITCOIN_NETWORK),
      nested = btc.p2sh(wpkh, BITCOIN_NETWORK);
    if (input.address !== wpkh.address && input.address !== nested.address)
      throw new Error(
        "Only Xverse P2WPKH and nested SegWit payment inputs are supported.",
      );
    tx.addInput({
      txid: input.txid,
      index: input.vout,
      sequence: 0xfffffffe,
      nonWitnessUtxo: raw,
      witnessUtxo: { amount: input.value, script: paymentScript },
      ...(input.address === nested.address
        ? { redeemScript: wpkh.script }
        : {}),
    });
    total += input.value;
  }
  const change = total - amount - fee - (serviceFee?.amount ?? 0n);
  if (change < 0n) throw new Error(serviceFee ? "Insufficient funds, including the miner and service fees." : "Insufficient funds, including miner fee.");
  if (change > 0n && change < changeDustLimit(nestedPaymentAddress(changeAddress)))
    throw new Error("Change is too small. Adjust amount or inputs.");
  tx.addOutput({ amount, script });
  if (serviceFee && feeScript) tx.addOutput({ amount: serviceFee.amount, script: feeScript });
  if (change > 0n) tx.addOutputAddress(changeAddress, change, BITCOIN_NETWORK);
  return tx;
}
const varintSize = (n: number) => (n < 0xfd ? 1 : n <= 0xffff ? 3 : 5);
/** Whether an Xverse payment address is nested SegWit (P2SH-P2WPKH) rather than native P2WPKH. */
export function nestedPaymentAddress(address: string): boolean {
  const decoded = btc.Address(BITCOIN_NETWORK).decode(address);
  if (decoded.type === "sh") return true;
  if (decoded.type === "wpkh") return false;
  throw new Error("Only Xverse P2WPKH and nested SegWit payment inputs are supported.");
}
/**
 * Virtual size of the funding transaction from fundingPsbt once Xverse has signed it.
 * Every input spends the wallet's P2WPKH or nested-SegWit payment output. Its witness is
 * [DER signature, compressed key], counted at the 72-byte DER maximum, so the size is an
 * upper bound and the paid rate is never below the requested one. Nested inputs also
 * carry a 23-byte scriptSig pushing the P2WPKH redeem script. `serviceFee` adds the
 * service fee's P2WPKH output.
 */
export function fundingVsize(
  inputCount: number,
  nested: boolean,
  vaultScriptLength: number,
  change: boolean,
  serviceFee = false,
): number {
  if (!Number.isSafeInteger(inputCount) || inputCount < 1)
    throw new Error("Select at least one confirmed payment UTXO.");
  const changeScript = nested ? 23 : 22;
  const outputs =
    8 + varintSize(vaultScriptLength) + vaultScriptLength +
    (serviceFee ? 8 + 1 + 22 : 0) +
    (change ? 8 + 1 + changeScript : 0);
  const base =
    4 + varintSize(inputCount) + inputCount * (41 + (nested ? 23 : 0)) +
    varintSize(1 + (serviceFee ? 1 : 0) + (change ? 1 : 0)) + outputs + 4;
  const witness = 2 + inputCount * (1 + 1 + 72 + 1 + 33);
  return Math.ceil((base * 4 + witness) / 4);
}
/**
 * Bitcoin Core's dust limit, at its default 3 sat/vB dust relay fee, for change back to an
 * Xverse payment address: 294 sats for P2WPKH, 540 for nested SegWit (P2SH).
 */
export function changeDustLimit(nested: boolean): bigint {
  return nested ? 540n : 294n;
}
/** A sat/vB rate as integer millisatoshis per vB: positive, at most 3 decimals and 1,000 sat/vB. */
export function parseFeeRate(value: string): bigint {
  const match = /^(\d{1,4})(?:\.(\d{1,3}))?$/.exec(value.trim());
  if (!match) throw new Error("Enter the miner fee rate in sat/vB, for example 2 or 1.5.");
  const rate = BigInt(match[1]) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0"));
  if (rate <= 0n) throw new Error("The miner fee rate must be above 0 sat/vB.");
  if (rate > 1_000_000n) throw new Error("The miner fee rate is above 1,000 sat/vB. Check the rate.");
  return rate;
}
/**
 * The minimum rate, in sat/vB, for a transaction submitted through MARA Slipstream: the higher
 * of its `slipstream_rate` (the multiplied mempool priority rate) and its absolute floor
 * `submit_fee_rate`, both from /api/rates. `market_rate` isn't used. A quote without a positive
 * `slipstream_rate` and a valid floor is refused, so no lower rate is accepted in their place.
 */
export function minerMinimumRate(rates: { slipstream_rate?: number; submit_fee_rate?: number }): number {
  const rate = rates.slipstream_rate;
  const floor = rates.submit_fee_rate;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0)
    throw new Error("Invalid miner fee floor.");
  if (typeof floor !== "number" || !Number.isFinite(floor) || floor < 0)
    throw new Error("Invalid miner fee floor.");
  return Math.max(rate, floor);
}
/** A sat/vB rate in millisatoshis per vB, rounded up. */
export function ceilMilliSatPerVb(satPerVb: number): bigint {
  // Round to a micro-sat first, so float error (4.03 * 1000 = 4030.0000000000005) can't lift the rate.
  return BigInt(Math.ceil(Math.round(satPerVb * 1e6) / 1e3));
}
/** A rate in millisatoshis per vB as parseFeeRate accepts it back, for example "2" or "2.25". */
export function formatFeeRate(milliSatPerVb: bigint): string {
  const fraction = (milliSatPerVb % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  return `${milliSatPerVb / 1000n}${fraction ? `.${fraction}` : ""}`;
}
/** Whether a rate (millisatoshis per vB) is below MARA's submission floor (sat/vB), rounding the floor up. */
export function belowMinerFloor(milliSatPerVb: bigint, floorSatPerVb: number): boolean {
  if (!Number.isFinite(floorSatPerVb) || floorSatPerVb < 0) throw new Error("Invalid miner fee floor.");
  return milliSatPerVb < ceilMilliSatPerVb(floorSatPerVb);
}
/**
 * The miner fee fundingPsbt should use for a sat/vB rate. With change, the fee is
 * rate × vsize rounded up. If the change would be below the dust limit, the
 * transaction has no change output and that remainder is added to the fee, so the
 * effective rate is higher than requested (vsize and fee are both reported). An opted-in
 * `serviceFee` (sats) is paid on top of `amount` and takes its own output.
 */
export function fundingFeeForRate(
  inputValues: bigint[],
  nested: boolean,
  vaultScriptLength: number,
  amount: bigint,
  milliSatPerVb: bigint,
  serviceFee?: bigint,
): { fee: bigint; vsize: number; change: boolean } {
  if (amount <= 0n) throw new Error("Amount and fee must be positive.");
  const paid = amount + (serviceFee ?? 0n);
  const short = serviceFee !== undefined ? "Insufficient funds, including the miner and service fees." : "Insufficient funds, including miner fee.";
  const total = inputValues.reduce((sum, value) => sum + value, 0n);
  const feeAt = (vsize: number) => (BigInt(vsize) * milliSatPerVb + 999n) / 1000n;
  const withChange = fundingVsize(inputValues.length, nested, vaultScriptLength, true, serviceFee !== undefined);
  const feeWithChange = feeAt(withChange);
  if (total - paid - feeWithChange >= changeDustLimit(nested))
    return { fee: feeWithChange, vsize: withChange, change: true };
  const withoutChange = fundingVsize(inputValues.length, nested, vaultScriptLength, false, serviceFee !== undefined);
  if (total - paid < feeAt(withoutChange)) throw new Error(short);
  return { fee: total - paid, vsize: withoutChange, change: false };
}
/**
 * Upper bound on a Config A QSB scriptSig, from cmd_assemble in public/qsb/qsb_pipeline.py.
 * For each round it pushes the puzzle and nonce keys (33-byte compressed keys), one dummy
 * key per subset index (t = 9 in both rounds), one 20-byte HORS preimage per signed index
 * (8, then 7) and the t witness index numbers. Each index number is at most a 3-byte push,
 * because stack positions are below Bitcoin's 1,000-item limit. The pinning keys come last.
 * Round 1: 2*34 + 9*34 + 8*21 + 9*3 = 569. Round 2: 2*34 + 9*34 + 7*21 + 9*3 = 548. Pin: 68.
 */
export const QSB_CONFIG_A_MAX_SCRIPTSIG = 1185;
/** Native spends replace the compressed co-key with a second signature and NULLDUMMY. */
export function vaultScriptSigBound(config: "A" | "PQB", publicStateJson?: string) {
  if (config === "A") return QSB_CONFIG_A_MAX_SCRIPTSIG;
  // Without a descriptor, use the larger bound.
  return !publicStateJson || JSON.parse(publicStateJson).policy?.kind === "native"
    ? PQB_NATIVE_MAX_SCRIPTSIG : PQB_MAX_SCRIPTSIG;
}
/**
 * Virtual size of a signed withdrawal. With a helper (`nestedHelper` a boolean), input 0 is the
 * wallet's helper payment output (P2WPKH or nested SegWit, witness counted at the 72-byte DER
 * maximum) and input 1 the legacy vault input. With `nestedHelper` null (a one-input PQB
 * withdrawal) the vault is the only input and there is no witness. The vault scriptSig is at most
 * `scriptSigLength` (QSB_CONFIG_A_MAX_SCRIPTSIG by default) and the single output pays the
 * destination script. With the default scriptSig bound it's an upper bound.
 */
export function withdrawalVsize(
  nestedHelper: boolean | null,
  outputScriptLength: number,
  scriptSigLength = QSB_CONFIG_A_MAX_SCRIPTSIG,
): number {
  const vault = 32 + 4 + varintSize(scriptSigLength) + scriptSigLength + 4;
  const tail = 1 + 8 + varintSize(outputScriptLength) + outputScriptLength + 4;
  if (nestedHelper === null) return 4 + 1 + vault + tail;
  const base = 4 + 1 + 41 + (nestedHelper ? 23 : 0) + vault + tail;
  // Segwit marker and flag, the helper's witness, and the QSB input's empty witness.
  const witness = 2 + (1 + 1 + 72 + 1 + 33) + 1;
  return Math.ceil((base * 4 + witness) / 4);
}
/** Withdrawal miner fee for a sat/vB rate: rate × the upper-bound vsize, rounded up. */
export function withdrawalFeeForRate(
  nestedHelper: boolean | null,
  outputScriptLength: number,
  milliSatPerVb: bigint,
  config: "A" | "PQB" = "A",
  publicStateJson?: string,
): { fee: bigint; vsize: number } {
  const vsize = withdrawalVsize(nestedHelper, outputScriptLength, vaultScriptSigBound(config, publicStateJson));
  return { fee: (BigInt(vsize) * milliSatPerVb + 999n) / 1000n, vsize };
}
/** Virtual size of a raw transaction: weight = 3 × size without witnesses + full size. */
export function transactionVsize(rawTxHex: string): number {
  const tx = btc.Transaction.fromRaw(hex.decode(rawTxHex), opts);
  const weight = 3 * tx.toBytes(true, false).length + tx.toBytes(true, true).length;
  return Math.ceil(weight / 4);
}
function assertSighashAll(input: ReturnType<btc.Transaction["getInput"]>) {
  // SIGHASH_ALL is 0x01. NONE|ANYONECANPAY (0x82) and every other type are refused.
  if (input.sighashType !== undefined && input.sighashType !== 1)
    throw new Error("Wallet used a sighash other than SIGHASH_ALL.");
  const signatures = (input.partialSig ?? []).map(([, signature]) => signature);
  if (input.finalScriptWitness?.length === 2)
    signatures.push(input.finalScriptWitness[0]);
  for (const signature of signatures) {
    if (signature.length < 9 || signature[signature.length - 1] !== 1)
      throw new Error("Wallet used a sighash other than SIGHASH_ALL.");
  }
}
export function verifySignedPsbt(
  expected: btc.Transaction,
  returned: Uint8Array,
) {
  const actual = btc.Transaction.fromPSBT(returned, opts);
  if (hex.encode(actual.unsignedTx) !== hex.encode(expected.unsignedTx))
    throw new Error("Wallet changed the transaction. Refusing to submit.");
  for (let i = 0; i < expected.inputsLength; i++) {
    const a = actual.getInput(i),
      e = expected.getInput(i);
    if (
      e.witnessUtxo &&
      (a.witnessUtxo?.amount !== e.witnessUtxo.amount ||
        hex.encode(a.witnessUtxo.script) !== hex.encode(e.witnessUtxo.script))
    )
      throw new Error("Wallet changed previous output metadata.");
    // unsignedTx omits finalized scripts. QSB authorization is already final
    // when input 0 is sent to Xverse, so compare input 1 explicitly as well.
    if (
      e.finalScriptSig?.length &&
      (!a.finalScriptSig ||
        hex.encode(a.finalScriptSig) !== hex.encode(e.finalScriptSig))
    )
      throw new Error("Wallet changed the QSB authorization.");
    assertSighashAll(a);
  }
  return actual;
}
/** What the manifest says the vault input is; checked against the previous transaction's bytes. */
export type QsbPreviousOutput = { value: bigint | string; scriptHex: string };
/**
 * Bind the vault input at `index` to its previous transaction and the manifest's amount and
 * script, and require its authorization. The vault scriptSig doesn't commit to its amount, so an
 * understated manifest value would still assemble, with the difference going to the miner fee.
 */
export function assertVaultPrevious(
  tx: btc.Transaction,
  index: number,
  previousTxHex: string,
  previous: QsbPreviousOutput,
): btc.Transaction {
  const prev = btc.Transaction.fromRaw(hex.decode(previousTxHex), opts),
    input = tx.getInput(index);
  if (!input.txid || hex.encode(input.txid) !== prev.id)
    throw new Error("QSB previous transaction mismatch.");
  if (input.index === undefined || !prev.getOutput(input.index).script)
    throw new Error("QSB previous output missing.");
  const output = prev.getOutput(input.index);
  if (
    output.amount !== BigInt(previous.value) ||
    hex.encode(output.script!) !== previous.scriptHex.toLowerCase()
  )
    throw new Error("QSB previous output amount or script mismatch.");
  if (!input.finalScriptSig?.length)
    throw new Error("QSB authorization is missing.");
  return prev;
}
export function helperPsbt(
  rawQsbTxHex: string,
  helper: FundingInput,
  qsbPreviousTxHex: string,
  qsbPrevious: QsbPreviousOutput,
) {
  const tx = btc.Transaction.fromRaw(hex.decode(rawQsbTxHex), opts);
  if (tx.inputsLength !== 2 || tx.outputsLength !== 1)
    throw new Error("Expected a two-input QSB withdrawal.");
  // Parsed ids are lowercase; a manifest stored before txids were canonicalised may not be.
  const helperTxid = helper.txid.toLowerCase();
  const input = tx.getInput(0);
  if (
    !input.txid ||
    hex.encode(input.txid) !== helperTxid ||
    input.index !== helper.vout
  )
    throw new Error("Wrong helper input.");
  const prev = btc.Transaction.fromRaw(hex.decode(helper.previousTxHex), opts);
  if (
    prev.id !== helperTxid ||
    prev.getOutput(helper.vout).amount !== helper.value
  )
    throw new Error("Helper previous output mismatch.");
  const wpkh = btc.p2wpkh(hex.decode(helper.publicKey), BITCOIN_NETWORK);
  if (
    helper.address !== wpkh.address &&
    helper.address !== btc.p2sh(wpkh, BITCOIN_NETWORK).address
  )
    throw new Error("Unsupported helper payment key or address.");
  const qsbPrev = assertVaultPrevious(tx, 1, qsbPreviousTxHex, qsbPrevious),
    qsbInput = tx.getInput(1);
  if (helperTxid === qsbPrev.id && helper.vout === qsbInput.index)
    throw new Error("Helper and QSB input must be different outputs.");
  const script = outputScript(helper.address);
  if (hex.encode(prev.getOutput(helper.vout).script!) !== hex.encode(script))
    throw new Error("Helper address mismatch.");
  tx.updateInput(
    0,
    {
      sighashType: 1,
      nonWitnessUtxo: hex.decode(helper.previousTxHex),
      witnessUtxo: { amount: helper.value, script },
      ...(helper.address === btc.p2sh(wpkh, BITCOIN_NETWORK).address
        ? { redeemScript: wpkh.script }
        : {}),
    },
    true,
  );
  tx.updateInput(1, { nonWitnessUtxo: hex.decode(qsbPreviousTxHex) }, true);
  return tx;
}

// Check the actual locally assembled bytes before revealing authorization to
// the wallet. A manifest hash alone does not establish what the assembler made.
export function verifyWithdrawalCommitment(
  rawHex: string,
  manifest: Withdrawal,
  solution: NonNullable<Job["solution"]>,
): void {
  withdrawalSchema.parse(manifest);
  const tx = btc.Transaction.fromRaw(hex.decode(rawHex), opts);
  const fail = () => {
    throw new Error("Assembled withdrawal differs from the approved intent.");
  };
  const inputs = withdrawalInputs(manifest),
    vault = vaultInputIndex(manifest);
  if (
    tx.version !== 1 ||
    tx.lockTime !== solution.locktime ||
    tx.inputsLength !== inputs.length ||
    tx.outputsLength !== 1
  )
    fail();
  for (const [index, point] of inputs.entries()) {
    const input = tx.getInput(index);
    if (
      !input.txid ||
      hex.encode(input.txid) !== point.txid.toLowerCase() ||
      input.index !== point.vout ||
      input.sequence !== (index === vault ? solution.sequence : 0xfffffffe)
    )
      fail();
  }
  const output = tx.getOutput(0);
  if (
    !output.script ||
    hex.encode(output.script) !== manifest.outputScript.toLowerCase() ||
    hex.encode(outputScript(manifest.destination)) !==
      manifest.outputScript.toLowerCase() ||
    output.amount !== BigInt(manifest.outputValue) ||
    output.amount <= 0n ||
    BigInt(manifest.fee) <= 0n ||
    withdrawalInputValue(manifest) - output.amount !== BigInt(manifest.fee)
  )
    fail();
  if (helperIsFunding(manifest)) fail();
  if (!tx.getInput(vault).finalScriptSig?.length) fail();
}
