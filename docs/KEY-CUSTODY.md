# Key custody

Who holds each key, passphrase and credential when you create a vault, deposit and withdraw, and what the service receives. This page is for clients and covers PQB vaults, the only kind the service registers. The credentials the operator holds, and existing Config A vaults, are in the [operator notes](operator/KEY-CUSTODY.md). The [diagram](key-custody.png) shows both.

## In short

- **The service holds no key that can spend a vault.** It can refuse or delay a withdrawal, but it can't redirect one: signatures made on your side fix the destination.
- **You hold everything that spends.** With the web app, that is the backup file, its passphrase and the original wallet. With the SDK or CLI, it is your own custody manager and wallet. Seeds, private keys, passphrases and backups never enter the SDK or CLI.
- **If you lose your recovery material, nobody can recover the vault.** The service has no copy.
- **Whoever has your complete recovery material can spend the vault** without the service or the original wallet. Only the service requires that wallet; the vault script does not. An [external ECDSA policy](PQB.md#external-ecdsa-signing) (2-of-3 or MPC) adds signers a spend also needs, but only for the ECDSA key. The PQB seed stays a single-party secret, and if ECDSA is broken no quorum protects it ([quorum limit](PQB.md#quorum-limit)).
- **A signed withdrawal reveals some one-time material by design.** Never use the same one-time material for a different transaction.

## Who holds what

**You:**

- **Bitcoin wallet.** Holds the wallet private key. Xverse in the web app, or your own signer through the SDK. It must use a compressed public key with a P2WPKH or P2SH-P2WPKH address.
- **Browser (web app).** Generates the vault and assembles withdrawals in a local Web Worker. Decrypted recovery material stays in its memory while unlocked.
- **SDK or CLI.** Plans and checks public data only. It gets a session token or API key from your credential provider for each request and stores none.
- **Custody manager (SDK or CLI).** Your own component. It generates vault material, proves it can be recovered, keeps the authorization journal, and approves and signs exact transactions. The open-source [QSB custody adapter](https://github.com/starknet-innovation/qsb-custody) connects a software or Ledger backend to the SDK. It is an unaudited research prerelease: don't use it for real funds.

**The service** holds public vault and job records, hashes of session tokens and API keys, and the signing secrets of your webhooks.

**Outside parties** see only what a step needs:

- The **chain API** gets public lookups, such as a new vault's script hash.
- **Runpod** runs the GPU search. It sees the vault script, the public menus and the unsigned withdrawal, including its destination and amount, before you sign it. It never gets your credentials or any secret, and the service re-checks every result it returns.
- **MARA** gets signed deposits and withdrawals to mine.
- **Coinbase** gets a price request with no information about you, if the deployment offers the service fee.

## 1. Create a vault

| Holder | What happens |
| --- | --- |
| Wallet | Signs the sign-in challenge (BIP-322). The same address later funds the deposit and provides the withdrawal's helper input, when there is one. |
| Browser | Generates a 32-byte seed, which derives the vault's one-time (HORS) secrets, menu signatures and default ECDSA key. Encrypts it with your passphrase, downloads the backup and reopens it to check it before registration. |
| Custody manager | Generates the seed in its place, stores it in its own format, and confirms that this exact vault can be recovered before the SDK registers it. |
| Sent to the service | The sign-in proof, then the vault's public record: script, script hash, public commitments, menus as curve points, payment address and any external signing policy. |
| Service | Checks the proof and returns a one-hour session token. Asks the chain API whether the script was ever paid, then stores the public record. |

The passphrase needs at least 14 characters, but length alone doesn't make it strong. Anyone who copies the backup can guess at it offline, so use a strong, unique one. The backup uses PBKDF2-SHA256 with 600,000 rounds and AES-256-GCM.

## 2. Deposit

| Holder | What happens |
| --- | --- |
| Browser or SDK | Checks the vault against your backup or custody manager, then builds the deposit. Each vault takes exactly one. If you opt in to the service fee, output 1 pays it. |
| Wallet | Signs the deposit. It doesn't broadcast it. |
| SDK | Records the deposit's outpoint in your shared journal before the bytes leave. A withdrawal spends only that output, and the SDK prepares no second deposit for the vault, whatever the service reports. |
| Sent to the service | The signed deposit, with your session token or API key. |
| Service | Checks that output 0 pays the vault script, records the exact bytes and sends them to MARA. It doesn't check whether the fee was paid. |

Submission can fail or stay uncertain, and acceptance by MARA is not a confirmation. The deposit is complete once it is confirmed on chain.

## 3. Withdraw: search

| Holder | What happens |
| --- | --- |
| You | Choose the destination and fee rate, and a helper output from your wallet if you use one. The payout is the whole deposit plus the helper, minus the fee: there is no partial withdrawal. |
| Browser | Saves a `-withdrawal` backup that binds that copy to this withdrawal. It can't bind older copies of your backup. |
| SDK | Writes the exact intent to your shared journal before any paid work starts. A retry resumes the same intent. It replaces an intent only after the service confirms that it has no withdrawal for it and will never create one. The cancelled intent stays in the journal. |
| Wallet | Signs the withdrawal's terms (BIP-322) if you require [signed withdrawals](API.md#signed-withdrawals), so that a session or API key alone can't start one. Turning that setting on or off takes a signature of the change too. |
| Sent to the service | The withdrawal request: destination, amount, fee, the deposit outpoint and any helper outpoint, with that signature when it's required. A setting change sends its signature. To cancel an intent the service has no withdrawal for, only its id. |
| Service | Reserves those outpoints and runs the search on Runpod. Re-checks every hit on its own CPU, then returns the public solution. |

The web app always uses a helper. Through the SDK, a PQB withdrawal can leave it out: the vault is then the only input and pays the fee.

## 4. Withdraw: sign and submit

| Holder | What happens |
| --- | --- |
| Custody manager | Independently checks the transaction, destination, amount, fee and solution. Binds one assembly durably, then releases the vault authorization. |
| SDK | Checks the solution, the exact spend and the returned authorization before the wallet signs. |
| Browser | Does the same job locally from your backup, and saves a `-signing` backup before the wallet signs. |
| Wallet | Signs the helper input, if there is one. |
| Sent to the service | The signed transaction. It reveals 17 selected HORS preimages, three menu signatures, and one ECDSA signature with its public key or two native signatures. |
| Service | Checks the exact spend, runs Bitcoin Core's consensus check on the signed bytes, stores them and sends them to MARA once. |

Every signature covers the whole transaction (SIGHASH_ALL), so the destination, amount and fee can't change after signing. The seed, private keys and unrevealed material stay with you.

If the outcome is unknown, the service never sends the withdrawal again; an operator reconciles it. Don't sign a replacement. The withdrawal is complete once it is confirmed on chain.

**Treat the signed transaction as sensitive until it confirms.** It reveals one-time material for the vault's only spend. Before it is revealed, the hash-based layer gives the vault its full post-quantum margin. Once revealed and while unconfirmed, an attacker with a large quantum computer who holds the signed bytes would have much less work to forge a different spend of the same vault. The withdrawal cannot be repriced or resent, so a rejected or underpaid one can stay in that state indefinitely. Keep the signed transaction, and any journal entry or file that contains it, under the same access control as the vault seed until the withdrawal is confirmed. Don't share it beyond the service, which sends it only to its miner. Watch for confirmation, and contact the operator if it is not mined within a day. This is no risk against today's attackers. It narrows the post-quantum margin exactly in the case the [one-withdrawal limit](CUSTODIANS.md#current-limits) describes.

After signing, the web app drops its references to the decrypted material. JavaScript can't guarantee that the memory is wiped.

## What your custody manager must guarantee

The service can't guarantee any of this for you. It catches a reused seed only among the vaults registered to the same address:

- **Recovery.** Prove that the exact vault can be recovered before you register it and before you fund it.
- **One journal.** Every device that can use a vault must share one durable journal, and claims in it must be atomic. Never expire, overwrite or restore an earlier copy.
- **One deposit per vault.** Record the deposit you made, and spend only that output. Don't take the service's word for which output of the script is the vault's.
- **One withdrawal per vault.** Bind the intent before paid work, and replace it only after a confirmed cancellation. Bind the solution before disclosing anything, and the returned bytes before the wallet signs. Return the same bytes on every retry.
- **No reuse.** Use a fresh seed for every vault, across all your wallets and deployments.
- **Independent approval.** Verify the destination, amount and fee yourself. Don't rely on labels or hashes someone else supplied.

The [SDK contract](../sdk/README.md) gives the interfaces. With external signing, the manager also backs up the policy and checks that the signers can be recovered: native 2-of-3 needs two independent signers, and an MPC provider enforces its own quorum. The seed alone can't recover them, and their keys, shares and approvals never reach QSB.

## Your secrets and credentials

| Item | Created by | Held by | What the service stores |
| --- | --- | --- | --- |
| Wallet private key | Your wallet | The wallet only | Nothing; the public key and address only |
| Vault seed | Browser or custody manager | Browser memory and your encrypted backups, or the manager's storage | Nothing |
| Material a withdrawal reveals | Derived from the seed, plus any external signers | You, until you sign | The public vault record, then the signed transaction with the revealed material |
| Recovery passphrase | You | You | Nothing |
| Backup files: vault, `-withdrawal`, `-signing` | Browser, or the manager in its own format | Your own storage | Nothing |
| Session token (one hour, or until sign-out) or API key (scoped, up to 90 days) | The API, after sign-in | Browser or your credential provider | Its SHA-256 hash. The token or key itself arrives with each request |
| Webhook signing secret | The API, shown once | Your webhook receiver | The secret, to sign deliveries |

## Who you trust

- **The web app** runs code served by the deployment, so whoever can deploy it controls what runs in your browser.
- **The SDK and CLI** run code you install. They don't trust the service's word: your custody manager and signers must still verify each exact spend themselves.
- **The service** can delay you or refuse you. A deposit pays a non-standard script that ordinary relay refuses, so both deposits and withdrawals go through MARA.
