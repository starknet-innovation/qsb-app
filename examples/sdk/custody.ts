import assert from "node:assert/strict";
import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import type { AuthorizationStore, ExternalCustody, VaultDescriptor } from "@starknet-innovation/qsb-sdk";
import { adoptPqb, assemblePqb, generatePqb, pqbTransaction } from "../../src/lib/pqb";
import { canonicalManifest } from "../../src/lib/model";
import { outputScript } from "../../src/lib/transactions";
import { serializeTx } from "../../src/pqb-core/tx";

type Approval = { txid: string; amount: bigint; destination: string; fee: bigint };

export async function createVault(store: AuthorizationStore, approve: () => Approval) {
  const { stateJson, ...fields } = generatePqb();
  const descriptor: VaultDescriptor = { config: "PQB", ...fields };
  const id = "manager:" + fields.scriptHash;
  // Disposable simulation. A real manager must retain this key independently of the backup.
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const algorithm = { name: "AES-GCM", iv: crypto.getRandomValues(new Uint8Array(12)) };
  const sealed = await crypto.subtle.encrypt(algorithm, key, new TextEncoder().encode(stateJson));
  await store.claim(id, JSON.stringify({ iv: hex.encode(algorithm.iv), data: hex.encode(new Uint8Array(sealed)) }));

  async function recover(vault: VaultDescriptor) {
    const { iv, data } = JSON.parse((await store.get(id))!);
    const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Uint8Array.from(hex.decode(iv)) }, key, Uint8Array.from(hex.decode(data)));
    const restored = adoptPqb(new TextDecoder().decode(bytes));
    assert.equal(vault.config, "PQB");
    assert.equal(restored.scriptHex, vault.scriptHex);
    assert.equal(restored.scriptHash, vault.scriptHash);
    assert.equal(restored.publicStateJson, vault.publicStateJson);
    return restored.stateJson;
  }

  const custody: ExternalCustody = {
    async confirmVault(vault) {
      await recover(vault);
    },
    async authorizeWithdrawal({ vault, solved, transaction, fundingPreviousTxHex }) {
      const state = await recover(vault);
      const m = canonicalManifest(solved.manifest);
      const expected = approve();
      assert.equal(m.helper, undefined);
      assert.equal(m.vaultId, vault.id);
      assert.equal(m.destination, expected.destination);
      assert.equal(m.outputScript, hex.encode(outputScript(expected.destination)));
      assert.equal(BigInt(m.fee), expected.fee);
      assert.equal(BigInt(m.outputValue), expected.amount - expected.fee);
      const prev = Transaction.fromRaw(hex.decode(fundingPreviousTxHex), { allowUnknownOutputs: true });
      assert.equal(prev.id, expected.txid);
      assert.deepEqual(m.funding, { txid: prev.id, vout: 0, value: String(expected.amount) });
      assert.equal(prev.getOutput(0).amount, expected.amount);
      assert.equal(hex.encode(prev.getOutput(0).script!), fields.scriptHex);
      const { solution } = solved;
      const template = pqbTransaction(m, solution.sequence, solution.locktime);
      assert.equal(transaction, hex.encode(serializeTx(template)));
      await store.claim(id + ":intent", JSON.stringify(m));
      await store.claim(id + ":assembly", JSON.stringify({ transaction, solution }));
      const saved = await store.get(id + ":raw");
      if (saved) return saved;
      const raw = await assemblePqb(state, m, solution);
      await store.claim(id + ":raw", raw);
      return raw;
    },
  };
  return { descriptor, custody };
}
