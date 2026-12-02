// Local Playwright harness. Not an application entry point or production route.
import { createRoot } from "react-dom/client";
import TransactionDialog from "../src/TransactionDialog";
import { generateQsb, lockQsb } from "../src/lib/qsb";
import { encryptRecovery } from "../src/lib/backup";
import type { PublicVault } from "../src/lib/model";
import { withVaultConfiguration } from "../src/lib/provenance";
// A new PQB vault, the only kind the dialog withdraws from. With `existing`, remounts that vault
// (after a reload) without generating a new one or a backup.
export async function mount(address: string, existing?: PublicVault) {
  if (existing) {
    render(address, existing);
    return { backup: "", vault: existing };
  }
  const generated = await generateQsb();
  lockQsb();
  const vault: PublicVault = withVaultConfiguration({
    id: crypto.randomUUID(),
    name: "Withdrawal browser fixture",
    createdAt: new Date().toISOString(),
    network: "mainnet",
    config: "PQB",
    scriptHex: generated.scriptHex,
    scriptHash: generated.scriptHash,
    paymentAddress: address,
    publicStateJson: generated.publicStateJson,
    status: "confirmed",
    funding: { txid: "11".repeat(32), vout: 0, value: "100000" },
  });
  const backup = await encryptRecovery(
    { format: "qsb-recovery-v1", vault, stateJson: generated.stateJson },
    "browser transaction passphrase",
  );
  render(address, vault);
  return { backup, vault };
}
function render(address: string, vault: PublicVault) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  root.render(
    <TransactionDialog
      vault={vault}
      wallet={{ address, publicKey: "02" + "11".repeat(32), type: "p2wpkh" }}
      onClose={() => root.unmount()}
      onUpdated={() => {}}
    />,
  );
}
