import { NETWORK_ID } from "./network";
import type { Withdrawal } from "./model";

/**
 * Messages an owner's wallet signs (BIP-322) when the owner requires signed withdrawals. The
 * service rebuilds each one from the request, so the wallet shows exactly what it authorizes.
 * Neither authorizes a Bitcoin transaction. `origin` is the deployment's app origin, the same one
 * its sign-in challenge names, so a signature made for another deployment doesn't work here.
 */
export const SIGNED_WITHDRAWAL_HEADER = "X-Qsb-Withdrawal-Signature";

/** What the owner's wallet signs to let the service start one withdrawal's search. */
export function withdrawalMessage(origin: string, owner: string, m: Withdrawal) {
  const point = (o: { txid: string; vout: number }) => `${o.txid.toLowerCase()}:${o.vout}`;
  return [
    "QSB Vault withdrawal",
    `Origin: ${origin}`,
    `Address: ${owner}`,
    `Network: bitcoin-${NETWORK_ID}`,
    `Withdrawal: ${m.idempotencyKey}`,
    `Vault: ${m.vaultId}`,
    `Deposit: ${point(m.funding)}`,
    `Helper: ${m.helper ? point(m.helper) : "none"}`,
    `Destination: ${m.destination}`,
    `Payout: ${m.outputValue} sats`,
    `Fee: ${m.fee} sats`,
    "This signature lets the service start this withdrawal. It does not authorize a Bitcoin transaction.",
  ].join("\n");
}

/**
 * What the owner's wallet signs to switch the requirement on or off. `change` is the setting's
 * next revision, so each signature works once.
 */
export function settingMessage(origin: string, owner: string, enabled: boolean, change: number) {
  if (!Number.isSafeInteger(change) || change < 0) throw new Error("The setting's next change must be a whole number.");
  return [
    "QSB Vault setting",
    `Origin: ${origin}`,
    `Address: ${owner}`,
    `Network: bitcoin-${NETWORK_ID}`,
    `Signed withdrawals: ${enabled ? "required" : "not required"}`,
    `Change: ${change}`,
    "This signature changes an account setting only. It does not authorize a Bitcoin transaction.",
  ].join("\n");
}
