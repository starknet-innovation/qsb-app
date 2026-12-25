import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthorizationStore, ExternalCustody } from "@starknet-innovation/qsb-sdk";
import { world, wallet as fundedOwner, solve } from "../../tests/sdk-fixture";
import { grinderRelease } from "../../src/lib/releases/registry.generated";
import { fundingFeeForRate, withdrawalFeeForRate, outputScript, parseFeeRate } from "../../src/lib/transactions";
import { wallet } from "./wallet";
import { depositSigner } from "./signer";
import { createVault } from "./custody";
import type { Cosigners } from "./cosigners";
import { login, origin } from "./credentials";
import { journal } from "./journal";
import { pending } from "./pending";

export async function scenario(finish: (context: {
  app: ReturnType<typeof wallet>; custody: ExternalCustody; manager: AuthorizationStore; jobId: string; destination: string; outputValue: string; fee: string;
}) => Promise<void>, cosigners?: Cosigners) {
  process.env.SOLVER_RELEASE_ID = grinderRelease.id;
  const dir = mkdtempSync(join(tmpdir(), "qsb-demo-"));
  const manager = journal(join(dir, "manager.db"));
  const path = join(dir, "wallet.db");
  let store = journal(path);
  try {
    const local = world();
    const value = 300_000n, amount = 200_000n, feeRate = "2";
    const owner = fundedOwner(local.chain, [value]);
    const credentials = await login(local.fetch, owner.address, owner.wif);
    console.log("1. Local API accepted the wallet's BIP-322 sign-in.");

    const rate = parseFeeRate(feeRate);
    const destination = owner.address;
    let depositId: string | undefined, payout: { fee: bigint };
    const { descriptor, custody } = await createVault(manager.authorizations, () => {
      assert(depositId);
      return { txid: depositId, amount, destination, fee: payout.fee };
    }, cosigners);
    payout = withdrawalFeeForRate(null, outputScript(destination).length, rate, "PQB", descriptor.publicStateJson);
    const { scriptHex } = descriptor;
    const { fee } = fundingFeeForRate([value], false, scriptHex.length / 2, amount, rate);
    const signer = depositSigner(owner.privateKey, { txid: owner.fundingTxid, value, amount, scriptHex, fee });
    const connect = () => wallet({
      baseUrl: origin, fetch: local.fetch, signer, credentials, custody,
      authorizations: store.authorizations, pendingDeposits: pending(store.db),
    });
    const app = connect();
    const { vault } = await app.register("Disposable demo", descriptor);
    console.log("2. Recovered the encrypted PQB backup and registered its public descriptor. Co-signing: " + (cosigners?.policy.kind ?? "seed-derived key") + ".");

    const prepared = await app.prepareDeposit(vault.id, amount, feeRate, [{ txid: owner.fundingTxid, vout: 0 }]);
    assert.equal(BigInt(prepared.fee), fee);
    const wrong = depositSigner(owner.privateKey, { txid: owner.fundingTxid, value, amount, scriptHex, fee: fee + 1n });
    await assert.rejects(wrong.signPsbt(owner.address, prepared.psbt, prepared.signInputs), assert.AssertionError);
    const deposit = await app.fund(prepared, { costAccepted: true });
    assert.equal(deposit.submission, "submitted");
    depositId = deposit.txid;
    local.chain.mine(depositId);
    assert((await app.depositStatus(vault.id)).status.confirmed);
    console.log(`3. Signed a simulated ${amount} sat deposit with a ${fee} sat fee. Local confirmation received.`);

    const { job } = await app.startSearch({ vaultId: vault.id, destination, feeRate, costAccepted: true });
    store.db.close();
    store = journal(path);
    const resumed = connect();
    const intent = "qsb-intent:mainnet:" + descriptor.scriptHash;
    await assert.rejects(store.authorizations.claim(intent, "other"), /Conflicting/);
    const retry = await resumed.startSearch({ vaultId: vault.id, costAccepted: true });
    assert.equal(retry.job.id, job.id);
    assert.equal((await resumed.searchStatus(job.id)).job.id, job.id);
    console.log("4. Reopened SQLite and resumed the same local job. No GPU work requested.");

    await solve(local.store, owner.address, job.id);
    await finish({ app: resumed, custody, manager: manager.authorizations, jobId: job.id, destination, outputValue: String(amount - payout.fee), fee: String(payout.fee) });
    return local.minerSubmissions.length;
  } finally {
    manager.db.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
