/**
 * Stable codes for the states a caller has to react to in code. A message may change; a code's
 * meaning doesn't. When the service's own answer caused the error, `cause` is its ApiRequestError.
 */
export const qsbErrorCodes = {
  fee_below_minimum:
    "The fee rate is below the miner's current minimum. Nothing was sent. A saved intent or a signed withdrawal stays valid: try again when the minimum falls.",
  miner_quote_unavailable: "The miner's minimum fee rate couldn't be read. Nothing was sent. Try again shortly.",
  refused_by_service:
    "The service refused this request and wrote nothing. A saved withdrawal intent or signed deposit stays valid: resume or resend it unchanged once the reason is resolved.",
  deposit_refused:
    "This vault takes no deposit. Don't resend this one or sign another for it. If it was sent before, it may still confirm, so keep the vault's backup.",
  withdrawal_intent_exists:
    "The vault has a saved intent with other terms. Resume it with the vault id alone, or cancel it before creating another.",
  withdrawal_intent_elsewhere:
    "The saved intent belongs to another vault record of the same script, usually on another deployment. Nothing was changed. Use the deployment and vault id it was created with.",
  withdrawal_exists:
    "The service already has a withdrawal for this vault. It can't be cancelled or replaced: resume that one.",
  withdrawal_solver_changed:
    "The service no longer serves the saved intent's solver release, and has no withdrawal for the intent. Cancel the intent, then create another.",
  withdrawal_unconfirmed:
    "It isn't known whether the service created the withdrawal. The intent is saved: resume it, or cancel it, which is refused if the service has it.",
  withdrawal_cancelled:
    "The service has cancelled this intent, but the journal doesn't record it yet. Cancel again to finish, then create another.",
  withdrawal_signature_required:
    "The owner requires a wallet signature on each new withdrawal, and the signer can't sign messages or didn't sign. Nothing was created; the journal keeps the intent.",
  withdrawal_intent_missing: "The vault has no saved intent to cancel. A new withdrawal can be created.",
  withdrawal_authorized:
    "One-time material may already be disclosed for this intent, so it can't be cancelled. Continue with the authorized withdrawal.",
  withdrawal_cancel_unconfirmed:
    "It isn't known whether the service cancelled the intent. Nothing was released: cancel again, or resume the intent.",
  deposit_recorded:
    "The authorization store already records a signed deposit for this vault. A vault takes one deposit: don't sign another. Resend the recorded one, or check the chain for it.",
  funding_unrecorded:
    "The authorization store has no deposit for this vault and no saved intent names one, so the SDK can't tell which output is yours. Pass the deposit's outpoint as funding: { txid, vout }. Nothing was created.",
  funding_mismatch:
    "An outpoint named as this vault's deposit, by the service, the caller or a saved intent, isn't the one the authorization store records or the service reports. Nothing was created or claimed. Don't authorize a withdrawal of it.",
  exit_file_outdated:
    "The exit file isn't for the intent the journal authorizes now. Don't spend GPU time on it: run exit start again to get the current one.",
  exit_intent_missing:
    "The journal has no saved intent for this vault. If one was created and never cancelled, this is the wrong journal: stop. Otherwise name the vault's recorded deposit, a destination and a fee rate to claim a new one.",
  exit_transaction_mismatch:
    "The funding or helper transaction isn't the one this withdrawal needs. Nothing was claimed. Supply the raw transaction of the vault's recorded deposit, never of another payment to its script, and the helper output's transaction when the saved intent spends one.",
  exit_assembly_bound:
    "The journal has started this vault's one transaction, so a new search or a release can't be used. Assemble again: the journal keeps the solution, or, for an assembly an earlier SDK bound, use the last exit file or the hosted withdrawal.",
  exit_hit_invalid:
    "Lines of the hits file don't reproduce, and no other line is a solution. They come from another problem file, a faulty GPU or a damaged file. A round's ranges from this run don't count as searched: search them again without its --done file.",
  submission_disabled: "Submission to the miner is switched off. The signed withdrawal wasn't accepted; keep it.",
  submission_uncertain:
    "It isn't known whether the signed withdrawal reached the miner. Keep it, check its status, and never submit it again.",
} as const;
export type QsbErrorCode = keyof typeof qsbErrorCodes;
export type QsbErrorDetails = {
  /** sat/vB the transaction pays, and the miner's current minimum (`fee_below_minimum`). */
  feeRate?: number;
  minimumFeeRate?: number;
  /** The first refused lines of a hits file, counted from 1 (`exit_hit_invalid`). */
  refusedLines?: number[];
  /** The withdrawal the service has (`withdrawal_exists`). */
  jobId?: string;
};

export class QsbError extends Error {
  readonly details: QsbErrorDetails;
  constructor(readonly code: QsbErrorCode, message: string, options: { cause?: unknown; details?: QsbErrorDetails } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "QsbError";
    this.details = options.details ?? {};
  }
}
