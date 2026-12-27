import { randomUUID } from "node:crypto";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { z } from "zod";
import { NETWORK_ID } from "../src/lib/network";
import { withVaultConfiguration } from "../src/lib/provenance";
import { canonicalManifest, outpoint, publicVaultSchema, txid, withdrawalSchema, type Job, type Withdrawal } from "../src/lib/model";
import { outputScript, parseFeeRate, withdrawalFeeForRate } from "../src/lib/transactions";
import { checkPqbHit, pqbPacket, pqbSelection } from "../src/lib/pqb";
import { coordinatorSolvedResultSchema, type CoordinatorSignedResult, type CoordinatorSolvedResult } from "../src/mainnet/coordinatorResult";
import { comb, HitChecker, HitMismatch, problemFromPacket, problemTxt } from "../src/pqb-core/grind";
import { pinFields } from "../src/pqb-core/spend";
import type { AuthorizationStore, ExternalCustody, VaultDescriptor } from "./custody";
import { QsbError } from "./errors";
import { publicRuntime } from "./public-runtime";
import { signerWallet, type Signer } from "./signer";
import { depositKey, digest, policyKey, VaultSigning } from "./signing";

const opts = { allowUnknownInputs: true, allowUnknownOutputs: true };
const rawHex = z.string().regex(/^(?:[0-9a-f]{2})+$/i).max(3000000);
const hitLine = z.string().min(1).max(200);
/** A withdrawal finished without the service. Public data only: nothing in it is secret. */
export const exitWithdrawalSchema = z.object({
  format: z.literal("qsb-exit-withdrawal-v1"),
  vault: publicVaultSchema,
  manifest: withdrawalSchema,
  fundingPreviousTxHex: rawHex,
  helperPreviousTxHex: rawHex.optional(),
  /** The solved stages' grinder lines, each checked again whenever the file is used. */
  hits: z.object({ pinning: hitLine.optional(), round0: hitLine.optional(), round1: hitLine.optional() }).strict(),
  /** Pinning solutions whose rounds held none: `addHits` skips them. */
  emptyPinnings: z.array(hitLine).max(1000),
}).strict();
export type ExitWithdrawal = z.infer<typeof exitWithdrawalSchema>;
/** The grinder's stages, in the order they are solved. */
const stages = ["pinning", "round0", "round1"] as const;
export type ExitStage = (typeof stages)[number];
/** What a new intent commits the vault to. Its deposit and payout can't be changed once claimed. */
export type ExitTerms = {
  deposit: { txid: string; vout: number; value: string };
  destination: string;
  /** Sats. */
  payout: string;
  fee: string;
  /** sat/vB */
  feeRate: string;
  /** False when the journal had no record of this vault: it may be the wrong journal, or an empty one. */
  vaultInJournal: boolean;
};
export type ExitProblem = {
  stage: ExitStage;
  /** The problem file of upstream's grinder (`--problem`). */
  problem: string;
  /** Rounds only: every prefix of the round, for the grinder's `--queue`. */
  queue?: string;
};

/** What a pinning hit fixes, its sequence and locktime fields: the rest of the line only says how it was found. */
const pin = (line: string) => line.trim().split(/\s+/).slice(0, 2).map(Number).join(" ");

/** Re-derive every recorded hit: the solution so far and the next stage to search, if any. */
function progress({ vault, manifest, hits }: ExitWithdrawal) {
  let solution: NonNullable<Job["solution"]> | undefined;
  for (const [stage, name] of stages.entries()) {
    const packet = pqbPacket(vault.publicStateJson, manifest, stage, solution);
    const line = hits[name];
    if (!line) {
      if (stages.slice(stage).some((later) => hits[later])) throw new QsbError("exit_hit_invalid", "The exit file skips a stage.");
      return { solution, next: { stage: name, packet } };
    }
    const hit = checkPqbHit(packet, line);
    if (!hit) throw new QsbError("exit_hit_invalid", `The recorded ${name} hit isn't a solution.`);
    if (stage === 0) {
      const [locktime, sequence] = pinFields(hit.nonce);
      solution = { locktime, sequence, round1: [], round2: [], pqb: { pinning: line } };
    } else {
      const selection = pqbSelection(packet, line);
      solution = { ...solution!, [stage === 1 ? "round1" : "round2"]: selection, pqb: { ...solution!.pqb!, [name]: line } };
    }
  }
  return { solution: solution!, next: undefined };
}

/**
 * Finish a PQB withdrawal without the hosted service: no API, no sign-in, no network call. The caller
 * runs upstream's grinder on their own GPU and hands the signed transaction to a miner. It uses the
 * same external custody and journal as QsbClient, so a vault keeps one intent and one assembly whichever
 * route finishes it.
 */
export class QsbExit {
  private readonly signing: VaultSigning;
  private readonly wallet: ReturnType<typeof signerWallet>;
  constructor(private readonly options: { custody: ExternalCustody; authorizations: AuthorizationStore; signer: Signer }) {
    if (!options.custody || !options.authorizations) throw new Error("External custody and durable authorizations are required.");
    this.wallet = signerWallet(options.signer);
    this.signing = new VaultSigning({ ...options, wallet: this.wallet, runtime: publicRuntime() });
  }

  /**
   * Resume the intent the journal holds for this vault or, when it holds none, claim a new one-input
   * intent. Check first, on your own node, that the deposit is confirmed and unspent: nothing here can.
   */
  async start(input: {
    descriptor: VaultDescriptor;
    /** The raw transaction that funded the vault. */
    fundingTxHex: string;
    /**
     * For a new intent only: the vault's one deposit, from your own record of it (`funding` in what
     * deposits.submit returned). Any other payment to the vault's script must never be spent.
     */
    deposit?: { txid: string; vout: number };
    /** The raw transaction of the saved intent's helper output, when it has one. */
    helperTxHex?: string;
    /** The service's id of this vault, if known, so that a new intent names it. */
    vaultId?: string;
    /** For a new intent only, with `feeRate`. */
    destination?: string;
    feeRate?: string;
    /** For a new intent only: shown its exact terms, return the payout in sats to claim it. */
    approve?: (terms: ExitTerms) => string | Promise<string>;
    costAccepted: true;
  }): Promise<ExitWithdrawal> {
    if (input.costAccepted !== true) throw new Error("Accept the costs first: start needs { costAccepted: true }.");
    if (input.descriptor.config !== "PQB") throw new Error("Only a PQB vault can be withdrawn this way.");
    const descriptor = z.object({ config: z.literal("PQB"), scriptHex: z.string(), scriptHash: txid,
      publicStateJson: z.string().max(60000) }).strict().parse(input.descriptor);
    const fundingTxHex = rawHex.parse(input.fundingTxHex).toLowerCase();
    const fundingTx = btc.Transaction.fromRaw(hex.decode(fundingTxHex), opts);
    const intent = await this.signing.currentIntent(descriptor);
    const saved = intent.text === undefined ? undefined : withdrawalSchema.parse(JSON.parse(intent.text));
    if (saved && input.vaultId !== undefined && input.vaultId !== saved.vaultId)
      throw new QsbError("withdrawal_intent_elsewhere", "The saved intent belongs to another vault record of this script.");
    // The deposit the SDK recorded when it sent it, if it did: no other output of the script is the vault's.
    const recordedText = await this.options.authorizations.get(depositKey(descriptor));
    const recorded = recordedText === undefined ? undefined : outpoint.pick({ txid: true, vout: true }).parse(JSON.parse(recordedText));
    const same = (a: { txid: string; vout: number }, b: { txid: string; vout: number }) =>
      a.txid.toLowerCase() === b.txid.toLowerCase() && a.vout === b.vout;
    if (recorded && ((input.deposit && !same(input.deposit, recorded)) || (saved && !same(saved.funding, recorded))))
      throw new QsbError("funding_mismatch", "That isn't the deposit the journal records for this vault. Nothing was claimed.");
    if (!saved && (!(input.deposit ?? recorded) || !input.destination || !input.feeRate))
      throw new QsbError("exit_intent_missing", "The journal has no saved intent for this vault. Name its recorded deposit, a destination and a fee rate.");
    const { txid: depositTxid, vout } = saved?.funding ?? recorded ?? input.deposit!;
    if (depositTxid.toLowerCase() !== fundingTx.id || vout >= fundingTx.outputsLength
      || hex.encode(fundingTx.getOutput(vout).script!) !== descriptor.scriptHex.toLowerCase())
      throw new QsbError("exit_transaction_mismatch", "This transaction doesn't hold the vault's deposit.");
    const funding = { txid: fundingTx.id, vout, value: fundingTx.getOutput(vout).amount!.toString() };
    // A first use writes the vault's record in the journal. A new intent leaves that until its terms are
    // approved, so that no unfinished attempt hides from the next one that the journal didn't know the vault.
    const vault = await this.signing.checkedVault(withVaultConfiguration({
      id: saved?.vaultId ?? input.vaultId ?? randomUUID(), name: "exit", createdAt: new Date().toISOString(), network: NETWORK_ID,
      ...descriptor, paymentAddress: this.wallet.address, funding, status: "confirmed",
    }), !saved);
    let manifest = saved;
    if (manifest) {
      if ((input.destination !== undefined && input.destination !== manifest.destination) || input.feeRate !== undefined
        || (input.deposit && (input.deposit.txid.toLowerCase() !== funding.txid || input.deposit.vout !== funding.vout)))
        throw new QsbError("withdrawal_intent_exists", "This vault already authorizes a withdrawal. Finish it unchanged, without a destination or fee rate; do not reuse its one-time keys.");
      if (manifest.funding.value !== funding.value) throw new Error("The saved intent spends a different deposit.");
      if (manifest.helper) this.checkHelper(manifest.helper, input.helperTxHex);
    } else {
      const destination = input.destination!, feeRate = input.feeRate!, script = outputScript(destination);
      const { fee } = withdrawalFeeForRate(null, script.length, parseFeeRate(feeRate), "PQB", vault.publicStateJson);
      const outputValue = BigInt(funding.value) - fee;
      if (outputValue <= 0n) throw new Error("The miner fee exceeds the available amount.");
      manifest = withdrawalSchema.parse({ vaultId: vault.id, funding, destination,
        outputScript: hex.encode(script), outputValue: outputValue.toString(), fee: fee.toString(),
        idempotencyKey: randomUUID(), costAccepted: true });
      const approved = await input.approve?.({ deposit: { ...funding }, destination,
        payout: manifest.outputValue, fee: manifest.fee, feeRate,
        vaultInJournal: await this.options.authorizations.get(policyKey(vault)) !== undefined });
      if (approved !== manifest.outputValue) throw new Error("The withdrawal's terms weren't approved. Nothing was claimed.");
      await this.signing.checkedVault(vault);
      await this.options.authorizations.claim(intent.key, JSON.stringify(canonicalManifest(manifest)));
    }
    return exitWithdrawalSchema.parse({ format: "qsb-exit-withdrawal-v1", vault, manifest: canonicalManifest(manifest),
      fundingPreviousTxHex: fundingTxHex,
      ...(manifest.helper ? { helperPreviousTxHex: input.helperTxHex!.toLowerCase() } : {}), hits: {}, emptyPinnings: [] });
  }

  /** The helper output must be the intent's, on the wallet's own address, before any GPU time is spent. */
  private checkHelper(helper: NonNullable<ExitWithdrawal["manifest"]["helper"]>, previousTxHex?: string) {
    if (!previousTxHex)
      throw new QsbError("exit_transaction_mismatch", "The saved intent spends a helper output. Supply its previous transaction.");
    const previous = btc.Transaction.fromRaw(hex.decode(rawHex.parse(previousTxHex)), opts);
    const output = helper.vout < previous.outputsLength ? previous.getOutput(helper.vout) : undefined;
    if (previous.id !== helper.txid || output?.amount?.toString() !== helper.value
      || hex.encode(output.script!) !== hex.encode(outputScript(this.wallet.address)))
      throw new QsbError("exit_transaction_mismatch", "This transaction doesn't hold the saved intent's helper output.");
  }

  /**
   * What to grind next, or undefined once all three stages are solved. Refused once the journal binds
   * an assembly: only the solution it was made from can ever be signed.
   */
  async problem(value: ExitWithdrawal): Promise<ExitProblem | undefined> {
    const withdrawal = await this.bound(value), { next } = progress(withdrawal);
    if (!next) return undefined;
    await this.unassembled(withdrawal);
    const { packet, stage } = next;
    return { stage, problem: problemTxt(problemFromPacket(packet)),
      ...(packet.kind === "round" ? { queue: `0 ${comb(packet.table_n! - 1, packet.t! - 1)}\n` } : {}) };
  }

  /**
   * Check the grinder's hit lines for the stage `problem` named, and record the first full solution.
   * About one in 2^21 lines is one. A line that doesn't reproduce belongs to another problem, or comes
   * from a faulty GPU or a damaged file: later lines still count, but without a solution among them the
   * file is refused, since its searched ranges can't be trusted. `next` is the stage to search now, or undefined once all are solved.
   */
  async addHits(value: ExitWithdrawal, lines: Iterable<string> | AsyncIterable<string>):
    Promise<{ withdrawal: ExitWithdrawal; checked: number; solved: boolean; next?: ExitStage }> {
    const withdrawal = await this.bound(value), { next } = progress(withdrawal);
    if (!next) throw new Error("Every stage is already solved.");
    const checker = new HitChecker(next.packet, problemFromPacket(next.packet));
    const empty = new Set(next.stage === "pinning" ? withdrawal.emptyPinnings.map(pin) : []);
    const refusedLines: number[] = [];
    let number = 0, refused: unknown;
    for await (const raw of lines) {
      number++;
      const line = raw.trim();
      if (!line || empty.has(pin(line))) continue;
      try { checker.check(line); }
      catch (error) {
        if (!(error instanceof HitMismatch)) throw error;
        refused ??= error;
        if (refusedLines.length < 20) refusedLines.push(number);
        continue;
      }
      if (checker.full === 0) continue;
      const solved = { ...withdrawal, hits: { ...withdrawal.hits, [next.stage]: line } };
      return { withdrawal: solved, checked: checker.checked, solved: true, next: progress(solved).next?.stage };
    }
    if (refused) throw new QsbError("exit_hit_invalid", `Hit refused: ${(refused as Error).message}`, { cause: refused, details: { refusedLines } });
    return { withdrawal, checked: checker.checked, solved: false, next: next.stage };
  }

  /** A round searched to its end without a solution has none: drop the pinning solution for good and search a new one. */
  async restart(value: ExitWithdrawal): Promise<ExitWithdrawal> {
    const withdrawal = await this.bound(value), { pinning } = withdrawal.hits;
    await this.unassembled(withdrawal);
    if (!pinning) throw new Error("No pinning solution to replace.");
    return { ...withdrawal, hits: {}, emptyPinnings: [...withdrawal.emptyPinnings, pinning] };
  }

  private async unassembled({ vault }: ExitWithdrawal) {
    if (await this.signing.assemblyStarted(vault))
      throw new QsbError("exit_assembly_bound", await this.signing.keptSolved(vault)
        ? "The journal keeps the solution of this vault's one assembly: run assemble. If an earlier SDK bound another solution, run assemble with the exit file that holds it."
        : "The journal already binds this vault's one assembly.");
  }

  /**
   * Release the journal's saved intent without the hosted service, so `start` can claim new terms.
   * Refused once the vault's one assembly has started: from then on only that transaction can be
   * signed. A hosted service that still holds a withdrawal for the released intent isn't told: its
   * search is wasted, and it keeps the deposit reserved, so finish the vault through this route.
   * `approve` sees the intent and must return its payout to release it.
   */
  async release(value: ExitWithdrawal, approve: (manifest: Withdrawal) => string | Promise<string>): Promise<{ released: Withdrawal }> {
    const withdrawal = await this.bound(value);
    await this.unassembled(withdrawal);
    if (await approve(structuredClone(withdrawal.manifest)) !== withdrawal.manifest.outputValue)
      throw new Error("The release wasn't approved. Nothing was changed.");
    // Checked again just before the record: another process may have started the assembly meanwhile.
    await this.unassembled(withdrawal);
    const { key, text } = await this.signing.currentIntent(withdrawal.vault);
    if (text !== JSON.stringify(withdrawal.manifest))
      throw new QsbError("exit_file_outdated", "The exit file differs from the externally authorized withdrawal intent.");
    await this.options.authorizations.claim(`${key}:cancelled`, digest(text));
    return { released: withdrawal.manifest };
  }

  /** The signed transaction, through the same custody callbacks, journal and checks as the hosted route. */
  async assemble(value: ExitWithdrawal): Promise<CoordinatorSignedResult> {
    const withdrawal = await this.bound(value), { vault, manifest } = withdrawal;
    // The journal's kept solution for this intent, when there is one, is the one assembled: it wins
    // over the file's hits, which may be missing or another solution.
    const build = (solved: CoordinatorSolvedResult) => this.signing.request(vault, solved, withdrawal.fundingPreviousTxHex, async (helper) => ({
      ...helper, value: BigInt(helper.value), previousTxHex: withdrawal.helperPreviousTxHex!,
      publicKey: this.wallet.publicKey, address: this.wallet.address,
    }));
    return this.signing.assemble(await this.signing.assemblyRequest(vault, async () => {
      const { solution, next } = progress(withdrawal);
      if (next) throw new Error(`Solve the ${next.stage} stage first.`);
      return coordinatorSolvedResultSchema.parse({ format: "qsb-coordinator-public-solved-result-v1",
        network: NETWORK_ID, jobId: manifest.idempotencyKey, vaultId: vault.id,
        manifestHash: digest(JSON.stringify(manifest)), manifest, solution });
    }, build));
  }

  /** The file, checked against the journal: GPU work on another intent would be wasted. */
  private async bound(value: ExitWithdrawal): Promise<ExitWithdrawal> {
    const parsed = exitWithdrawalSchema.parse(value);
    const withdrawal = { ...parsed, vault: await this.signing.checkedVault(parsed.vault), manifest: canonicalManifest(parsed.manifest) };
    if ((await this.signing.currentIntent(withdrawal.vault)).text !== JSON.stringify(withdrawal.manifest))
      throw new QsbError("exit_file_outdated", "The exit file differs from the externally authorized withdrawal intent.");
    return withdrawal;
  }
}
