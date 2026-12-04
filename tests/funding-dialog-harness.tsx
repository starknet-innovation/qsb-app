// Local public-key UI fixture. No real wallet or network broadcast.
import { createRoot } from "react-dom/client";
import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import TransactionDialog from "../src/TransactionDialog";
import { encryptRecovery } from "../src/lib/backup";
import type { PublicVault } from "../src/lib/model";
import { withVaultConfiguration } from "../src/lib/provenance";
import { pqbVaultFields } from "./pqb-vault-fixture";
/**
 * Mounts the deposit dialog for a PQB vault, or for a Config A vault, which takes no deposit.
 * With `swappedScript`, the dialog is given the vault as a server would name it with another
 * script under the same id and script hash; the backup keeps the real one.
 */
export async function mount(config: "PQB" | "A" = "PQB", swappedScript = false) {
  const key = new Uint8Array(32).fill(7),
    pub = secp256k1.getPublicKey(key);
  const address = btc.p2wpkh(pub).address!;
  const previous = new btc.Transaction();
  previous.addInput({ txid: "11".repeat(32), index: 0 });
  previous.addOutputAddress(address, 100000n);
  const vault: PublicVault = withVaultConfiguration({
    id: "11111111-1111-4111-8111-111111111111",
    name: "Funding",
    createdAt: new Date().toISOString(),
    network: "mainnet",
    ...(config === "PQB"
      ? pqbVaultFields()
      : {
          config: "A" as const,
          scriptHex: "51".repeat(100),
          scriptHash: hex.encode(sha256(hex.decode("51".repeat(100)))),
          publicStateJson: "{}",
        }),
    paymentAddress: address,
    status: "unfunded",
  });
  const password = "public browser test password";
  const backup = await encryptRecovery(
    { format: "qsb-recovery-v1", vault, stateJson: "{}" },
    password,
  );
  Object.assign(window, {
    fundingFixture: {
      vault,
      previousTxHex: hex.encode(previous.toBytes(true, true)),
      point: { txid: previous.id, vout: 0, value: "100000" },
    },
    walletCalls: 0,
    recordCalls: 0,
    signFunding: (psbt: string) => {
      const tx = btc.Transaction.fromPSBT(base64.decode(psbt), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      });
      tx.sign(key);
      tx.finalize();
      return { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
    },
  });
  const el = document.createElement("div");
  document.body.append(el);
  createRoot(el).render(
    <TransactionDialog
      vault={swappedScript ? { ...vault, scriptHex: pqbVaultFields(2).scriptHex } : vault}
      wallet={{ address, publicKey: hex.encode(pub), type: "p2wpkh" }}
      onClose={() => {}}
      onUpdated={() => {}}
    />,
  );
  return { backup, password };
}
