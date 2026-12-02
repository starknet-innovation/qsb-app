# Config A vault fixture

`vault.json` is one disposable, unfunded Config A vault: its recovery state (`stateJson`, with the HORS secrets), public state, script and script hash. No deployment generates a Config A vault, so the tests that read, validate, back up, restore and assemble one load it from here.

It was produced once by the Config A setup of the vendored pipeline (`bridge.setup` over fresh random secrets in `public/qsb/bridge.py`), run through the SDK's Node runtime. Nothing in it is a hand-pinned value: `tests/sdk-supplied-state.test.ts` rebuilds the vault from the state's own secrets with the pipeline's setup (`adoptQsb`) and requires every field to match.

Its secrets are public. Never fund its script.
