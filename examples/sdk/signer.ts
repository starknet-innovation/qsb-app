import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { Signer } from "@starknet-innovation/qsb-sdk";

type Funding = { txid: string; value: bigint; scriptHex: string; amount: bigint; fee: bigint };

export function depositSigner(key: Uint8Array, approved: Funding): Signer {
  const pub = secp256k1.getPublicKey(key);
  const payment = btc.p2wpkh(pub);
  return {
    loopbackOnly: true,
    address: payment.address,
    publicKey: hex.encode(pub),
    async signPsbt(address, psbt, inputs) {
      assert.equal(address, payment.address);
      assert.deepEqual(inputs, [0]);
      const tx = btc.Transaction.fromPSBT(base64.decode(psbt), { allowUnknownOutputs: true });
      assert.equal(tx.inputsLength, 1);
      const input = tx.getInput(0);
      assert.equal(hex.encode(input.txid!), approved.txid);
      assert.equal(input.index, 0);
      assert.equal(input.sighashType ?? 1, 1);
      assert.deepEqual(input.witnessUtxo, { script: payment.script, amount: approved.value });
      assert.equal(tx.outputsLength, 2);
      assert.equal(hex.encode(tx.getOutput(0).script!), approved.scriptHex);
      assert.equal(tx.getOutput(0).amount, approved.amount);
      assert.equal(hex.encode(tx.getOutput(1).script!), hex.encode(payment.script));
      assert.equal(tx.getOutput(1).amount, approved.value - approved.amount - approved.fee);
      assert(tx.signIdx(key, 0));
      return base64.encode(tx.toPSBT());
    },
  };
}
