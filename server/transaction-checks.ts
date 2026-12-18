import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import {
  withdrawalSchema,
  withdrawalInputs,
  withdrawalInputValue,
  vaultInputIndex,
  type PublicVault,
  type Job,
} from "../src/lib/model";
import { validatePqbPublicState } from "../src/lib/pqb";
import { outputScript } from "../src/lib/transactions";
import { awaitingAuthorization } from "../src/lib/withdrawal-machine";
import { ChainError, type Esplora } from "./chain";
import { MinerInclusionError } from "./miner-inclusion";

const options = { allowUnknownInputs: true, allowUnknownOutputs: true };
const HELPER_SEQUENCE = 0xfffffffe;

function parse(raw: string) {
  if (!/^(?:[a-f0-9]{2})+$/i.test(raw) || raw.length > 150000)
    throw new ChainError("Invalid transaction encoding or size.");
  const tx = btc.Transaction.fromRaw(hex.decode(raw), options);
  if (!tx.inputsLength || !tx.outputsLength)
    throw new ChainError("Empty transaction.");
  const seen = new Set<string>();
  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i),
      key = `${hex.encode(input.txid!)}:${input.index}`;
    if (seen.has(key)) throw new ChainError("Duplicate transaction input.");
    seen.add(key);
  }
  return tx;
}
function assertOutput(
  tx: btc.Transaction,
  index: number,
  value: bigint,
  script: string,
) {
  const out = tx.getOutput(index);
  if (
    out.amount !== value ||
    !out.script ||
    hex.encode(out.script) !== script.toLowerCase()
  )
    throw new ChainError(
      "Transaction output does not match the approved intent.",
    );
}
/**
 * A deposit pays the vault script at output 0. Optional change follows.
 * The helper is a separate UTXO chosen at withdrawal, not an output here.
 */
export function matchVaultFunding(
  tx: btc.Transaction,
  scriptHex: string,
  amount: bigint,
): { vout: 0; value: string } {
  const invalid = (message: string) =>
    new ChainError(message, "funding_transaction_invalid");
  if (amount <= 0n || tx.outputsLength < 1)
    throw invalid("Invalid funding transaction.");
  const output = tx.getOutput(0);
  const script = output.script ? hex.encode(output.script) : "";
  if (script !== scriptHex.toLowerCase())
    throw invalid("Funding transaction does not pay this vault.");
  if (output.amount !== amount) throw invalid("Funding amount does not match.");
  return { vout: 0, value: amount.toString() };
}

/**
 * The preflight check runs before the vault read. Recognize both tails there, then
 * require the registered layout in checkWithdrawal. A scriptSig with executable
 * opcodes could leave different items on top than the last pushes. Bitcoin Core
 * checks the actual signatures against the previous output before submission.
 */
function vaultCosignatureSighashAll(
  input: ReturnType<btc.Transaction["getInput"]>,
  vault?: PublicVault,
): void {
  let pushes: unknown[];
  let native: boolean | undefined;
  let groupKey: string | undefined;
  try {
    pushes = btc.Script.decode(input.finalScriptSig!);
    if (vault?.config === "PQB") {
      const state = validatePqbPublicState(vault.publicStateJson);
      if (state.full_script_hex !== vault.scriptHex) throw new Error("Vault script mismatch");
      native = state.policy?.kind === "native";
      if (state.policy?.kind === "mpc") groupKey = state.policy.groupKey;
    }
  } catch {
    throw new ChainError("Withdrawal authorization missing.");
  }
  const all = (sig: unknown) => sig instanceof Uint8Array && sig.length >= 9 &&
    sig.length <= 73 && sig.at(-1) === 1;
  const last = pushes.at(-1);
  const single = last instanceof Uint8Array && last.length === 33 && (last[0] === 2 || last[0] === 3) &&
    (!groupKey || hex.encode(last) === groupKey);
  const multi = pushes.at(-3) === 0 && last instanceof Uint8Array && last[0] === 0x30 && all(last);
  if (
    pushes.some(item => typeof item === "string") ||
    !all(pushes.at(-2)) ||
    !((native !== true && single) || (native !== false && multi))
  )
    throw new ChainError("Withdrawal authorization missing.");
}

function helperSighashAll(
  input: ReturnType<btc.Transaction["getInput"]>,
): void {
  const signature = input.finalScriptWitness?.[0];
  if (!signature?.length || signature[signature.length - 1] !== 0x01)
    throw new ChainError(
      "Withdrawal authorization or wallet signature missing.",
    );
}

/** Local withdrawal spend check shared by the submit route and checkWithdrawal. */
export function assertWithdrawalSpendAgainstJob(job: Job, raw: string, registeredVault?: PublicVault): void {
  const parsed = withdrawalSchema.safeParse(job.manifest);
  if (!parsed.success) throw new MinerInclusionError("ExactSpendMismatch");
  const m = parsed.data;
  const hit = job.solution;
  if (!hit) throw new MinerInclusionError("ExactSpendMismatch");
  let tx: btc.Transaction;
  try {
    tx = parse(raw);
  } catch {
    throw new MinerInclusionError("ExactSpendMismatch");
  }
  try {
    const inputs = withdrawalInputs(m),
      vault = vaultInputIndex(m);
    if (
      tx.version !== 1 ||
      tx.lockTime !== hit.locktime ||
      tx.inputsLength !== inputs.length ||
      tx.outputsLength !== 1
    )
      throw new ChainError("Withdrawal layout or locktime changed.");
    for (const [index, point] of inputs.entries()) {
      const input = tx.getInput(index);
      // Parsed txids are lowercase; a stored manifest may not be.
      if (
        hex.encode(input.txid!) !== point.txid.toLowerCase() ||
        input.index !== point.vout ||
        input.sequence !== (index === vault ? hit.sequence : HELPER_SEQUENCE)
      )
        throw new ChainError("Withdrawal input changed.");
    }
    if (
      !tx.getInput(vault).finalScriptSig?.length ||
      (m.helper && !tx.getInput(0).finalScriptWitness?.length)
    )
      throw new ChainError(
        "Withdrawal authorization or wallet signature missing.",
      );
    if (m.helper) helperSighashAll(tx.getInput(0));
    if (!m.helper || registeredVault?.config === "PQB")
      vaultCosignatureSighashAll(tx.getInput(vault), registeredVault);
    assertOutput(tx, 0, BigInt(m.outputValue), m.outputScript);
    let outputTotal = 0n;
    for (let index = 0; index < tx.outputsLength; index += 1) {
      const amount = tx.getOutput(index).amount;
      if (amount === undefined)
        throw new ChainError("Withdrawal destination or fee mismatch.");
      outputTotal += amount;
    }
    const txFee = withdrawalInputValue(m) - outputTotal;
    if (txFee !== BigInt(m.fee))
      throw new ChainError("Withdrawal destination or fee mismatch.");
    if (
      hex.encode(outputScript(m.destination)) !== m.outputScript ||
      BigInt(m.outputValue) + BigInt(m.fee) !== withdrawalInputValue(m)
    )
      throw new ChainError("Withdrawal destination or fee mismatch.");
  } catch (error) {
    if (error instanceof ChainError)
      throw new MinerInclusionError("ExactSpendMismatch");
    throw error;
  }
}

export async function checkFunding(
  raw: string,
  vault: PublicVault,
  amount: bigint,
  fee: bigint,
  chain: Esplora,
) {
  const tx = parse(raw);
  if (tx.inputsLength > 8 || tx.outputsLength > 2 || amount <= 0n || fee <= 0n)
    throw new ChainError("Invalid funding transaction.");
  assertOutput(tx, 0, amount, vault.scriptHex);
  const paymentScript = hex.encode(outputScript(vault.paymentAddress));
  let total = 0n;
  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i);
    if (!input.finalScriptWitness?.length)
      throw new ChainError("Wallet signature missing.");
    const id = hex.encode(input.txid!),
      index = input.index!;
    const previous = await chain.raw(id),
      out = previous.tx.getOutput(index);
    if (out.amount === undefined)
      throw new ChainError("Previous output value missing.");
    await chain.unspent(
      { txid: id, vout: index, value: out.amount.toString() },
      paymentScript,
    );
    total += out.amount;
  }
  const change = total - amount - fee;
  if (
    change < 0n ||
    (change === 0n ? tx.outputsLength !== 1 : tx.outputsLength !== 2)
  )
    throw new ChainError("Funding fee or change mismatch.");
  if (change > 0n) assertOutput(tx, 1, change, paymentScript);
  return { txid: tx.id, vout: 0, value: amount.toString() };
}
export async function checkWithdrawal(
  raw: string,
  vault: PublicVault,
  job: Job,
  chain: Esplora,
) {
  // A held GPU-candidate review blocks authorization whatever the status says.
  if (!job.solution || !awaitingAuthorization(job))
    throw new ChainError(
      "Withdrawal is not ready for authorization.",
      "job_state_invalid",
    );
  assertWithdrawalSpendAgainstJob(job, raw, vault);
  const m = withdrawalSchema.parse(job.manifest);
  await Promise.all([
    chain.unspent(m.funding, vault.scriptHex),
    ...(m.helper
      ? [chain.unspent(m.helper, hex.encode(outputScript(vault.paymentAddress)))]
      : []),
  ]);
  const tx = parse(raw);
  return { txid: tx.id };
}
