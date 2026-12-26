# QSB reference wallet

Run a disposable wallet against the in-process QSB API. You need Node.js 22.13+ and npm. No credentials, Bitcoin or GPU account are required. The demo uses mainnet transaction formats with simulated funds. **Never send BTC to this wallet.** It discards its keys and databases on exit.

```sh
git clone --branch sdk-v0.1.0-rc.3 --depth 1 https://github.com/starknet-innovation/qsb-app.git
cd qsb-app
npm ci
npm run demo:sdk
```

The build produces the SDK locally. After dependency installation the wallet demo runs offline. Node may print an experimental SQLite warning.

## How much code do I write?

Start with [wallet.ts](wallet.ts) if your wallet already supplies the [provider interfaces](../../sdk/README.md#external-providers). Start with [scenario.ts](scenario.ts) to see how the providers fit together.

| Component | Nonblank TypeScript lines | Responsibility |
| --- | ---: | --- |
| [Signer](signer.ts) | 33 | Check one P2WPKH input, vault output, change and exact fee before signing the PSBT |
| [Credentials](credentials.ts) | 27 | Validate the sign-in challenge, produce a BIP-322 proof and retain the session in memory |
| [Custody](custody.ts) | 67 | Generate a PQB vault, encrypt and restore its backup, check the exact spend, co-signing digest and solution, and bind authorization before returning a witness |
| [Authorization store](journal.ts) | 19 | Insert once in SQLite, allow identical retries and reject conflicting values |
| [Pending deposits](pending.ts) | 22 | Retain signed bytes until the deposit is resolved |
| **Five providers** | **168** | |
| [SDK calls](wallet.ts) | 29 | Register, prepare, fund, check status, start search, assemble and submit |
| **Providers and SDK calls** | **197** | |
| [Co-signers](cosigners.ts) | 27 | Native 2-of-3 keys, and a local stand-in for an MPC provider |
| [Scenario](scenario.ts) | 76 | Wire providers, simulate funding, reopen the journal and resume the job |
| [Runner and replay](demo.ts) | 24 | Run each co-signing mode, check rejection with the built SDK and verify a separate archived witness |
| [Simulation and checks](simulation.test.ts) | 99 | Exercise refusal, approval, co-signatures, local submission, sign-in and pending deposit conflicts |
| [Test configuration](vitest.config.ts) | 9 | Isolate the simulation |
| **Complete wallet demo** | **432** | |

Counts include imports, types, comments and braces. Run `grep -c '[^[:space:]]' examples/sdk/*.ts` to recount. The independent [5-line public quote](quote.ts) contacts the live service via `QSB_NETWORK=mainnet node --import tsx examples/sdk/quote.ts` and is excluded from the wallet total.

These counts measure new example code with existing libraries. The demo reuses the repository's [PQB implementation](../../src/lib/pqb.ts), [fee and script helpers](../../src/lib/transactions.ts), [in-process service and simulated chain](../../tests/sdk-fixture.ts), Bitcoin libraries and Node SQLite. The standalone SDK tarball contains the public SDK and CLI. Clone the source for these additional dependencies.

## Co-signing modes

The demo runs the same scenario three times:

| Vault | Who co-signs | In the demo |
| --- | --- | --- |
| Seed-derived | The key derived from the PQB seed | Default; no `policy` |
| Native 2-of-3 | Any two of three keys, checked by Bitcoin | Three local keys; the first and third sign |
| MPC group key | An external threshold provider, returning one signature | One local key stands in for the group; **no MPC protocol runs** |

[cosigners.ts](cosigners.ts) holds the last two. The custody provider passes the `policy` to the generator. At withdrawal it rebuilds the signing digest from the transaction it approved, refuses a request whose `pqbCosign` differs, checks the puzzle solution and binds the request, and only then asks for signatures. The quorum covers the ECDSA key only: the PQB seed stays a single-party secret in every mode. In real use, keep each native key with a separate operator and device, or replace `mpcStandIn` with your provider.

## What the run proves

1. The built SDK registers a public descriptor after local recovery checks. A real PSBT signature funds a simulated 200,000 sat deposit. The signer rejects a one-sat fee mismatch.
2. The API records a withdrawal job. The wallet reopens its SQLite file, refuses a conflicting intent and resumes the same job. The SDK rejects a fake solution. A separate public fixture exercises solution and witness verification for a different vault.
3. Vitest runs all three scenarios again with the SDK source, a planner double and a placeholder witness. It declines once, then checks the exact payout, fee, job and destination before approving the reviewed txid. For 2-of-3 and MPC it verifies the co-signatures against the policy and exact transaction, and that custody signs and binds nothing for a changed digest or a refused solution. The simulated miner records one deposit and one withdrawal per scenario.

No paid search, Bitcoin Core acceptance, broadcast or settlement takes place. The fresh vault never receives a real solution. The mock path is confined to the test process.

## Adapting the example

The example handles one wallet, one deposit with change and one helper-free withdrawal per co-signing mode. It uses disposable local keys and a single-host SQLite store. It reopens the journal within one process. Its ephemeral encryption key cannot restore a vault after exit.

For real custody, provide independent key protection, persistent recovery, explicit user review, credential renewal, a shared rollback-resistant journal across all devices and reconciliation of uncertain outcomes. Never resubmit an uncertain withdrawal. See the [custody model](../../docs/KEY-CUSTODY.md). These production responsibilities are outside the measured demo.

The original example code is covered by the [SDK MIT license](../../sdk/LICENSE). See [third-party notices](../../THIRD_PARTY_NOTICES.md) for bundled components.
