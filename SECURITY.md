# Security

Report a vulnerability privately through [GitHub's private vulnerability reporting](https://github.com/starknet-innovation/qsb-app/security/advisories/new). Don't open a public issue or pull request for it.

This covers the web app, the API, the SDK and `qsb` CLI, the [SDK examples](examples/sdk/README.md) and the GPU worker in this repository. Say which commit or SDK version you tested and how to reproduce the problem.

Never include a seed, private key, passphrase, vault backup, session token, API key or unrevealed signing material in a report. Reproduce the problem with a disposable vault and simulated funds. Don't test against vaults, wallets or accounts that aren't yours.

This is research software. Fixes go to `main` and to a new SDK prerelease; earlier prereleases aren't patched. [SDK changes](sdk/CHANGELOG.md) are listed per version.
