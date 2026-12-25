import {
  QsbClient, type QsbClientOptions, type PendingDeposits, type VaultDescriptor,
  type PreparedDeposit, type CreateWithdrawal, type ApproveWithdrawal,
} from "@starknet-innovation/qsb-sdk";

export function wallet(options: QsbClientOptions & { pendingDeposits: PendingDeposits }) {
  const qsb = new QsbClient(options);
  const { signer } = options;
  return {
    register(name: string, descriptor: VaultDescriptor) {
      return qsb.vaults.create({ name, descriptor });
    },

    prepareDeposit(vaultId: string, amount: bigint, feeRate: string, utxos: { txid: string; vout: number }[]) {
      return qsb.deposits.prepare(vaultId, { amount, feeRate, utxos });
    },

    async fund(prepared: PreparedDeposit, consent: { costAccepted: true }) {
      const signed = await signer.signPsbt(signer.address, prepared.psbt, prepared.signInputs);
      return qsb.deposits.submit(prepared, signed, consent);
    },

    depositStatus: qsb.deposits.status,

    startSearch(intent: CreateWithdrawal) {
      return qsb.withdrawals.create(intent);
    },

    searchStatus: qsb.withdrawals.status,

    async withdraw(jobId: string, approve: ApproveWithdrawal) {
      const signed = await qsb.withdrawals.assemble(jobId);
      return qsb.withdrawals.submit(signed, { approve });
    },
  };
}
