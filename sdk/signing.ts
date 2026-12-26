import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { z } from "zod";
import { NETWORK_ID } from "../src/lib/network";
import { canonical, assertVaultConfiguration } from "../src/lib/provenance";
import { canonicalManifest, publicVaultSchema, vaultInputIndex, type Job, type PublicVault, type Withdrawal } from "../src/lib/model";
import { assertVaultPrevious, helperPsbt, verifyWithdrawalCommitment, type FundingInput } from "../src/lib/transactions";
import { rebuildWithdrawalFromSolvedResult, signedCoordinatorResult } from "../src/mainnet/localSignature";
import { coordinatorSignedResultSchema, coordinatorSolvedResultSchema, type CoordinatorSignedResult, type CoordinatorSolvedResult } from "../src/mainnet/coordinatorResult";
import { pqbStart, pqbTransaction, validatePqbPublicState } from "../src/lib/pqb";
import { legacySighashAll } from "../src/pqb-core/tx";
import type { Wallet } from "../src/lib/wallet";
import type { AuthorizationStore, ExternalCustody, WithdrawalSigningRequest } from "./custody";
import type { publicRuntime } from "./public-runtime";
import type { Signer } from "./signer";

const opts = { allowUnknownInputs: true, allowUnknownOutputs: true };
export const digest = (text: string) => hex.encode(sha256(new TextEncoder().encode(text)));
export function decodePsbt(psbt: string | Uint8Array): Uint8Array {
  return typeof psbt === "string" ? base64.decode(psbt.trim()) : psbt;
}
const intentKey = (vault: Pick<PublicVault, "scriptHash">) => `qsb-intent:${NETWORK_ID}:${vault.scriptHash}`;
export const assemblyKey = (vault: PublicVault) => `qsb-assembly:${NETWORK_ID}:${vault.scriptHash}`;
/** What the journal binds a vault's one assembly to: its public transaction and solution. */
export function bindingOf(request: WithdrawalSigningRequest): string {
  return digest(canonical({ manifestHash: request.solved.manifestHash,
    transaction: request.transaction, solution: request.solved.solution,
    ...(request.pqbCosign ? { pqbCosign: request.pqbCosign } : {}) }));
}
export const policyKey = (vault: Pick<PublicVault, "scriptHash">) => `qsb-policy:${NETWORK_ID}:${vault.scriptHash}`;
/** The vault's one deposit, recorded before its bytes leave and never removed. */
export const depositKey = (vault: Pick<PublicVault, "scriptHash">) => `qsb-deposit:${NETWORK_ID}:${vault.scriptHash}`;

/**
 * Vault checks and one-time signing, shared by the hosted client (client.ts) and the exit route
 * (exit.ts). Both go through the same external journal, so whichever assembles first is the only one
 * that can. It makes no network call of its own.
 */
export class VaultSigning {
  constructor(private readonly deps: {
    signer: Signer; wallet: Wallet; custody: ExternalCustody; authorizations: AuthorizationStore;
    runtime: ReturnType<typeof publicRuntime>;
  }) {}

  async checkedVault(value: PublicVault, confirmationFollows = false): Promise<PublicVault> {
    const vault = publicVaultSchema.parse(value);
    assertVaultConfiguration(vault);
    if (vault.paymentAddress !== this.deps.wallet.address) throw new Error("Vault belongs to a different wallet.");
    await this.deps.runtime.validate(vault);
    if (vault.config === "PQB") {
      // A group key has the same on-chain shape as a single key. Pin the complete public
      // descriptor locally so stripping or replacing its policy cannot silently downgrade it.
      const pinned = await this.deps.authorizations.get(policyKey(vault));
      if (pinned !== undefined && pinned !== vault.configuration.publicStateHash)
        throw new Error("Vault differs from the confirmed co-signing descriptor.");
      // Even an apparently standard descriptor may be an MPC descriptor with
      // its policy removed. Only custody can establish that first binding.
      if (!confirmationFollows && pinned === undefined) await this.confirmRecovery(vault);
    }
    return vault;
  }

  async confirmRecovery(vault: PublicVault) {
    await this.deps.custody.confirmVault(structuredClone(vault));
    if (vault.config === "PQB")
      await this.deps.authorizations.claim(policyKey(vault), vault.configuration.publicStateHash);
  }

  /**
   * The vault's current intent, or the free key for its next one. The journal is never rewritten: a
   * cancellation is a record beside its intent, and the next intent takes the next key. The assembly
   * key has no such sequence, so one vault still authorizes one transaction, whatever is cancelled.
   */
  async currentIntent(vault: Pick<PublicVault, "scriptHash">): Promise<{ key: string; text?: string }> {
    for (let n = 0; ; n++) {
      const key = n ? `${intentKey(vault)}:${n}` : intentKey(vault);
      const text = await this.deps.authorizations.get(key);
      if (text === undefined) return { key };
      const cancelled = await this.deps.authorizations.get(`${key}:cancelled`);
      if (cancelled === undefined) return { key, text };
      if (cancelled !== digest(text)) throw new Error("The journal's cancellation record doesn't match its intent.");
    }
  }

  /** The exact spend an external signer authorizes, checked against the journal's intent and every previous output. */
  async request(value: PublicVault, solved: CoordinatorSolvedResult, fundingPreviousTxHex: string,
    helperInput: (helper: NonNullable<Withdrawal["helper"]>) => Promise<FundingInput>): Promise<WithdrawalSigningRequest> {
    const vault = await this.checkedVault(value);
    const manifest = canonicalManifest(solved.manifest);
    if ((await this.currentIntent(vault)).text !== JSON.stringify(manifest))
      throw new Error("The job differs from the externally authorized withdrawal intent.");
    const prepared = await this.deps.runtime.prepare(vault, manifest, solved.solution);
    const policy = vault.config === "PQB" ? validatePqbPublicState(vault.publicStateJson).policy : undefined;
    const pqb = vault.config === "PQB"
      ? { pqbStart: pqbStart(vault.publicStateJson, manifest, solved.solution),
          ...(policy ? { pqbCosign: { policy, sighashAll: hex.encode(legacySighashAll(
            pqbTransaction(manifest, solved.solution.sequence, solved.solution.locktime),
            vaultInputIndex(manifest), hex.decode(vault.scriptHex))) } } : {}) } : {};
    // Validate the previous outputs and the exact transaction BEFORE asking for one-time material.
    // The checks need a vault scriptSig; a temporary public placeholder is discarded immediately.
    const template = btc.Transaction.fromRaw(hex.decode(prepared.transaction), opts);
    for (let i = 0; i < template.inputsLength; i++)
      if (template.getInput(i).finalScriptSig?.length || template.getInput(i).finalScriptWitness?.length)
        throw new Error("Signing template must be unsigned.");
    template.updateInput(vaultInputIndex(manifest), { finalScriptSig: new Uint8Array([0]) }, true);
    const raw = hex.encode(template.toBytes(true, true));
    verifyWithdrawalCommitment(raw, manifest, solved.solution);
    const vaultPrevious = { value: manifest.funding.value, scriptHex: vault.scriptHex };
    if (!manifest.helper) {
      if (vault.config !== "PQB") throw new Error("Only a PQB withdrawal can omit the helper input.");
      assertVaultPrevious(template, 0, fundingPreviousTxHex, vaultPrevious);
      return { format: "qsb-external-signing-request-v1", vault, solved, ...prepared, ...pqb,
        fundingPreviousTxHex };
    }
    const helper = await helperInput(manifest.helper);
    // This validates previous txids, values, scripts and helper ownership.
    helperPsbt(raw, helper, fundingPreviousTxHex, vaultPrevious);
    return { format: "qsb-external-signing-request-v1", vault, solved, ...prepared, ...pqb,
      fundingPreviousTxHex, helperPreviousTxHex: helper.previousTxHex,
      helperAddress: this.deps.wallet.address, helperPublicKey: this.deps.wallet.publicKey };
  }

  /**
   * The solved result the journal keeps for the vault's current intent (`<intent key>:solved`), or
   * undefined. It is kept just before the assembly is bound. A cancelled intent's kept result is
   * superseded. Cancel and release refuse once an assembly has started, but they can't be atomic with
   * one running in another process, hence the rule never to cancel or release while one may run.
   */
  async keptSolved(vault: Pick<PublicVault, "scriptHash">): Promise<CoordinatorSolvedResult | undefined> {
    const { key, text } = await this.currentIntent(vault);
    if (text === undefined) return undefined;
    const kept = await this.deps.authorizations.get(`${key}:solved`);
    return kept === undefined ? undefined : coordinatorSolvedResultSchema.parse(JSON.parse(kept));
  }

  /**
   * Whether this vault's one assembly has started: bound, or its solved result kept for the current
   * intent. From then on the intent can't be cancelled and no new search is useful.
   */
  async assemblyStarted(vault: Pick<PublicVault, "scriptHash">): Promise<boolean> {
    return await this.deps.authorizations.get(assemblyKey(vault as PublicVault)) !== undefined
      || await this.keptSolved(vault) !== undefined;
  }

  /**
   * The request to assemble: from the kept solved result when there is one, otherwise the one `offered` returns.
   * A kept result is passed over only when an earlier SDK, which doesn't keep results, bound another
   * solution; that one is then the only one that can be assembled.
   */
  async assemblyRequest(vault: PublicVault, offered: () => Promise<CoordinatorSolvedResult>,
    build: (solved: CoordinatorSolvedResult) => Promise<WithdrawalSigningRequest>): Promise<WithdrawalSigningRequest> {
    const kept = await this.keptSolved(vault);
    if (kept) {
      const request = await build(kept);
      const bound = await this.deps.authorizations.get(assemblyKey(vault));
      if (bound === undefined || bound === bindingOf(request)) return request;
    }
    return build(await offered());
  }

  /** Bind this exact spend in the journal, have the custody authorize it, and check what comes back. */
  async assemble(request: WithdrawalSigningRequest): Promise<CoordinatorSignedResult> {
    const key = assemblyKey(request.vault);
    // Bind public transaction AND solution before any preimages or signatures can be disclosed.
    const binding = bindingOf(request);
    // An older SDK bound assemblies without keeping the solved result: never keep one it didn't bind.
    const bound = await this.deps.authorizations.get(key);
    if (bound !== undefined && bound !== binding)
      throw new Error("The journal already binds this vault's one assembly to another solution.");
    // Keep the public solved result itself first, so the binding never names a solution that only the
    // service holds: a failed custody call can be retried from the journal alone.
    if (bound === undefined) {
      const intent = await this.currentIntent(request.vault);
      if (intent.text !== JSON.stringify(canonicalManifest(request.solved.manifest)))
        throw new Error("The job differs from the externally authorized withdrawal intent.");
      await this.deps.authorizations.claim(`${intent.key}:solved`, canonical(request.solved));
    }
    await this.deps.authorizations.claim(key, binding);
    const response = await this.deps.custody.authorizeWithdrawal(structuredClone(request));
    const raw = hex.encode(hex.decode(z.string().regex(/^(?:[0-9a-f]{2})+$/i).max(3000000).parse(response)));
    const { manifest } = request.solved;
    if (!manifest.helper) {
      // One input: the custody's transaction is complete. Check it like the two-input assembly.
      verifyWithdrawalCommitment(raw, manifest, request.solved.solution);
      const returnedTx = btc.Transaction.fromRaw(hex.decode(raw), opts);
      // Legacy serialization only: segwit-flagged bytes would pass these checks and fail Core at submit.
      if (returnedTx.getInput(0).finalScriptWitness?.length || hex.encode(returnedTx.toBytes(true, false)) !== raw)
        throw new Error("External vault authorization must use a legacy vault scriptSig.");
      assertVaultPrevious(returnedTx, 0, request.fundingPreviousTxHex,
        { value: manifest.funding.value, scriptHex: request.vault.scriptHex });
      await this.deps.runtime.verify(request.vault, manifest, request.solved.solution, raw);
      await this.deps.authorizations.claim(`${key}:raw`, digest(raw));
      return coordinatorSignedResultSchema.parse({
        format: "qsb-coordinator-public-signed-result-v1", network: NETWORK_ID,
        jobId: request.solved.jobId, vaultId: request.solved.vaultId,
        manifestHash: request.solved.manifestHash, rawTxHex: raw, txid: returnedTx.id,
      });
    }
    // A crash/retry may request authorization again, but can never use a different returned assembly.
    const local = await rebuildWithdrawalFromSolvedResult({ solved: request.solved,
      job: { id: request.solved.jobId, vaultId: request.vault.id, manifestHash: request.solved.manifestHash,
        manifest: request.solved.manifest, solution: request.solved.solution } as Job,
      stateJson: "", helper: { ...manifest.helper, value: BigInt(manifest.helper.value),
        previousTxHex: request.helperPreviousTxHex!, address: this.deps.wallet.address, publicKey: this.deps.wallet.publicKey },
      fundingPreviousTxHex: request.fundingPreviousTxHex, vaultScriptHex: request.vault.scriptHex,
      assemble: async () => raw });
    const returnedTx = btc.Transaction.fromRaw(hex.decode(raw), opts);
    if (returnedTx.getInput(0).finalScriptSig?.length || returnedTx.getInput(0).finalScriptWitness?.length ||
      returnedTx.getInput(1).finalScriptWitness?.length)
      throw new Error("External vault authorization must leave helper input unsigned and use a legacy vault scriptSig.");
    await this.deps.runtime.verify(request.vault, request.solved.manifest, request.solved.solution, raw);
    await this.deps.authorizations.claim(`${key}:raw`, digest(raw));
    const returned = await this.deps.signer.signPsbt(this.deps.wallet.address, base64.encode(local.transaction.toPSBT()), [0]);
    return signedCoordinatorResult(local.solved, local.transaction, decodePsbt(returned), this.deps.wallet);
  }
}
