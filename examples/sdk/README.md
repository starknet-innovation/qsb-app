# QSB reference wallet

Run a disposable wallet against the in-process QSB API. You need Node.js 22.13+ and npm. No credentials, Bitcoin or GPU account are required. The demo uses mainnet transaction formats with simulated funds. **Never send BTC to this wallet.** It discards its keys and databases on exit.

```sh
git clone --branch sdk-v0.1.0-rc.1 --depth 1 https://github.com/starknet-innovation/qsb-app.git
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
| [Custody](custody.ts) | 61 | Generate a PQB vault, encrypt and restore its backup, check the exact spend and bind authorization before returning a witness |
| [Authorization store](journal.ts) | 19 | Insert once in SQLite, allow identical retries and reject conflicting values |
| [Pending deposits](pending.ts) | 22 | Retain signed bytes until the deposit is resolved |
| **Five providers** | **162** | |
| [SDK calls](wallet.ts) | 29 | Register, prepare, fund, check status, start search, assemble and submit |
| **Providers and SDK calls** | **191** | |
| [Scenario](scenario.ts) | 74 | Wire providers, simulate funding, reopen the journal and resume the job |
| [Runner and replay](demo.ts) | 18 | Check rejection with the built SDK and verify a separate archived witness |
| [Simulation and checks](simulation.test.ts) | 56 | Exercise refusal, approval, local submission, sign-in and pending deposit conflicts |
| [Test configuration](vitest.config.ts) | 9 | Isolate the simulation |
| **Complete wallet demo** | **348** | |

Counts include imports, types, comments and braces. Run `grep -c '[^[:space:]]' examples/sdk/*.ts` to recount. The independent [5-line public quote](quote.ts) contacts the live service via `QSB_NETWORK=mainnet node --import tsx examples/sdk/quote.ts` and is excluded from the wallet total.

These counts measure new example code with existing libraries. The demo reuses the repository's [PQB implementation](../../src/lib/pqb.ts), [fee and script helpers](../../src/lib/transactions.ts), [in-process service and simulated chain](../../tests/sdk-fixture.ts), Bitcoin libraries and Node SQLite. The standalone SDK tarball contains the public SDK and CLI. Clone the source for these additional dependencies.

## What the run proves

1. The built SDK registers a public descriptor after local recovery checks. A real PSBT signature funds a simulated 200,000 sat deposit. The signer rejects a one-sat fee mismatch.
2. The API records a withdrawal job. The wallet reopens its SQLite file, refuses a conflicting intent and resumes the same job. The SDK rejects a fake solution. A separate public fixture exercises solution and witness verification for a different vault.
3. Vitest runs the scenario again with the SDK source, a planner double and a placeholder witness. It declines once, then checks the exact payout, fee, job and destination before approving the reviewed txid. The simulated miner records one deposit and one withdrawal.

No paid search, Bitcoin Core acceptance, broadcast or settlement takes place. The fresh vault never receives a real solution. The mock path is confined to the test process.

## Adapting the example

The example handles one wallet, one deposit with change and one helper-free withdrawal. It uses disposable local keys and a single-host SQLite store. It reopens the journal within one process. Its ephemeral encryption key cannot restore a vault after exit.

For real custody, provide independent key protection, persistent recovery, explicit user review, credential renewal, a shared rollback-resistant journal across all devices and reconciliation of uncertain outcomes. Never resubmit an uncertain withdrawal. See the [custody model](../../docs/KEY-CUSTODY.md). These production responsibilities are outside the measured demo.

The original example code is covered by the [SDK MIT license](../../sdk/LICENSE). See [third-party notices](../../THIRD_PARTY_NOTICES.md) for bundled components.
