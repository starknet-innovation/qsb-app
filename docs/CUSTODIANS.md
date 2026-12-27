# QSB for custodians

QSB lets a custodian hold bitcoin in vaults designed to resist a quantum computer, on Bitcoin as it is today, with no soft fork. You keep the keys. QSB runs the GPU search each withdrawal needs, checks the result, and sends the signed transaction to a miner.

**QSB is ready to evaluate, not to hold client assets.** It is unaudited research software running on Bitcoin mainnet. If you test it with real bitcoin, use an amount you can afford to lose.

## What it protects against

Ordinary Bitcoin outputs rely on elliptic-curve signatures. A large enough quantum computer could work out a private key from its public key and take the coins. QSB vaults use Post-Quantum Bitcoin (PQB), an open construction from Fireblocks. Spending a vault takes one-time secrets protected by hash functions as well as an ordinary signature, so breaking the signature alone is not enough.

Fireblocks [claims NIST Security Level 1](https://www.fireblocks.com/blog/post-quantum-bitcoin-pqb-launch) for the construction, the lowest of NIST's five post-quantum levels. We have not had that claim, or our own code, independently audited.

It does not protect:

- **Bitcoin outside the vault.** Coins are exposed as usual until the deposit is mined, and again once a withdrawal pays an ordinary address.
- **A stolen vault seed.** Anyone with a standard vault's complete recovery material can spend it.
- **Your quorum, if signatures are broken.** 2-of-3 and MPC apply to the ordinary signature only. The PQB seed is a single secret, so a quantum attacker who also obtains that seed faces no quorum.

## How it works

1. **Create.** Your custody system generates the vault and backs it up. QSB receives only public data.
2. **Deposit.** Your wallet signs one deposit into the vault. QSB relays it to the miner.
3. **Search.** You fix the destination and fee. QSB searches on GPUs for a solution to that exact transaction and re-checks it on separate CPU code.
4. **Withdraw.** Your custody system checks the transaction and signs it. QSB runs Bitcoin Core's script check, then submits it once.

QSB can refuse or delay a withdrawal. It cannot redirect one, because your signature fixes the destination, amount and fee. [Key custody](KEY-CUSTODY.md) lists who holds every secret.

## What it costs

| Cost | Today |
| --- | --- |
| Bitcoin miner fees | You pay one for the deposit and one for the withdrawal. In the [December 2026 pilot](https://github.com/starknet-innovation/webapp-ledger-qsb#mainnet-ledger-pilot) they were 38,288 and 6,732 sats. Yours depend on the rate at the time. |
| GPU search | Not billed to you at present. Each withdrawal can reserve up to USD 100 of GPU time. At that limit it pauses, and only a QSB operator can raise it, to USD 300 at most. |
| Service fee | Optional: USD 200, paid in bitcoin with the deposit and not refundable. Every feature works without it. It is not a price for custodian service. |

Commercial pricing for custodians is not published.

## How long it takes

Allow hours for a withdrawal. The search depends on chance and on GPU availability, and the transaction must then be mined. We do not have enough completed withdrawals to publish a typical or maximum time. In the second December 2026 withdrawal, the search took about an hour and a half once it was running, and the whole round trip took most of a day, including time waiting for people.

Do not use QSB for funds you may need at short notice.

## Current limits

- **Little mainnet evidence.** Two completed round trips with standard, single-signer vaults of this type are on record, both in December 2026 and both with a Ledger: the pilot, on a private build of the web app, and one on the public Ledger page with the published SDK 0.1.0-rc.2. The second needed help from a QSB operator before its search could run. Neither is evidence for browser, 2-of-3 or MPC vaults.
- **One deposit per vault.** A withdrawal spends the whole deposit to a single destination. Later payments to the vault cannot be recovered through QSB.
- **One withdrawal attempt per vault.** Once QSB has accepted a withdrawal, you cannot cancel it, change its destination, amount or fee, or replace it with another. If miner rates rise above your fee, the search reaches its GPU limit, or the miner rejects the transaction or does not answer, QSB does not start again or resend automatically. The bitcoin can stay in the vault with no tested way to recover it.
- **A signed withdrawal is sensitive until it confirms.** It reveals one-time material, and until it is mined the vault's post-quantum margin is lower. A withdrawal that is not mined can stay in that state with no way to resend it. Keep the signed transaction private until then; see [key custody](KEY-CUSTODY.md#4-withdraw-sign-and-submit).
- **Lost recovery material cannot be replaced.** QSB holds no copy. If you lose the vault seed, or the signers a 2-of-3 or MPC vault needs, the bitcoin is lost.
- **One miner route and one GPU provider.** Ordinary Bitcoin nodes do not relay these transactions, so QSB submits through MARA Slipstream. Searches run on Runpod. Neither has a fallback.
- **No tested way out without QSB.** The [exit route](EXIT-ROUTE.md) explains how to withdraw without the hosted service. It needs a release newer than SDK 0.1.0-rc.2, which lacks the commands it uses. No mainnet withdrawal has been completed that way. You would need your recovery material, your record of past authorizations, your own GPU and a miner that accepts the transaction.
- **No test network.** You can try the offline demo, then mainnet.
- **Wallet sign-in only.** API keys are documented but switched off, so your integration signs in with a wallet and renews the session every hour.
- **Single-key funding wallet.** The wallet that signs in must also fund the deposit, from a single-key SegWit address (P2WPKH or P2SH-P2WPKH). Multisig script and Taproot addresses do not work. The 2-of-3 option applies to the vault, not to this wallet.
- **2-of-3 and MPC are unproven.** Neither has a completed search or mainnet withdrawal on record. Both need SDK 0.1.0-rc.2 or later; 0.1.0-rc.1 refuses them.

## What QSB adds to the open PQB toolkit

Fireblocks publishes PQB under the MIT licence, with a command-line tool, a TypeScript library and the GPU search program. You can build on it without QSB. QSB adds:

- a hosted GPU search, with every result re-checked;
- relay to the miner, with a script check before the single withdrawal submission;
- an SDK that keeps seeds and private keys in your custody system, and requires a durable record so one-time secrets are not used twice;
- native 2-of-3 and MPC options for the ordinary signature, not yet proven on mainnet;
- a [Ledger app](https://github.com/starknet-innovation/app-qsb), also unaudited.

## Support and terms

We have not published a support contact, response times or service terms. Agree these with us in writing before any pilot. The SDK and its examples are MIT-licensed; the rest of this repository [has no project licence yet](../README.md#licensing-and-provenance).

Report vulnerabilities privately, as described in [Security](../SECURITY.md).

Never put a seed, backup, passphrase or credential in a GitHub issue.

## Evaluate it

| Step | Where |
| --- | --- |
| Run a simulated vault offline, with no real funds | [Reference wallet demo](https://github.com/starknet-innovation/qsb-sdk-demo) |
| Review what enters your key system | [Demo architecture](https://github.com/starknet-innovation/qsb-sdk-demo/blob/main/docs/architecture.md) and [custody adapter](https://github.com/starknet-innovation/qsb-custody) |
| Check who holds each secret | [Key custody](KEY-CUSTODY.md) |
| Plan the integration | [SDK guide](../sdk/README.md) |
| Look up endpoints, errors and webhooks | [API guide](API.md) and [OpenAPI file](api/openapi.json) |
| Assess the vault design, 2-of-3 and MPC | [PQB vaults](PQB.md) |
