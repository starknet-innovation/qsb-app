# Offline Core script verification

The live submit path calls `CoreConsensus.verify` after the exact-spend check
and before creating the transaction intent. It independently reads the actual
previous transactions and confirms their outputs are unspent. It passes **all
ordered spent outputs**, with amounts and scripts, and the exact signed bytes to
a short-lived native child. The child has no provider credentials, no RPC and no
broadcast operation. Missing executable/library, timeout, nonzero exit, malformed
output or any invalid input fails closed. A failed chain check also refuses the
submission, with its own error instead of 409 `consensus_rejected`: a provider
failure (such as 503 `chain_unavailable`) or an input found spent, unconfirmed
or mismatched (such as 409 `input_spent`).

## Interpreter and rules

Bitcoin Core **27.2** is used because the official release still ships
`libbitcoinconsensus`, API version 2. Core 27 deprecated the library and Core 28
removed it. It is not sufficient to call `verify_script_with_amount`: Taproot
needs `bitcoinconsensus_verify_script_with_spent_outputs`, including every
input's previous output. This adapter uses that function for each input of the
withdrawal, one (a PQB vault alone) or two (a helper, then the vault), and requires
every one to succeed with `ERR_OK`.

`VERIFY_ALL` in that header comprises P2SH, DERSIG, NULLDUMMY,
CHECKLOCKTIMEVERIFY, CHECKSEQUENCEVERIFY, WITNESS and TAPROOT. These are the
activated mainnet script rules (BIP16/66/65/112/141/147/341/342), not standardness
flags. No policy flags such as minimal pushes, low-S, or discouraging NOPs are
added. Unsupported future witness versions are rejected by the adapter. This
release must be reassessed if mainnet activates another script soft fork; the
library does not discover activation rules from a chain tip.

This checks **input scripts**, not standalone block validity, relay policy,
confirmation or mining. Exact layout, input/output amounts and fee come from the
preceding exact-spend check; confirmed unspent prevouts come from the chain
reader. The adapter also rejects individual or total values outside MoneyRange,
overspending, and coinbase prevouts with fewer than 100 confirmations. A
successful check does not authorize broadcast by itself. Miner policy
and later inclusion remain separate.

Primary sources:
- [27.2 API header](https://github.com/bitcoin/bitcoin/blob/v27.2/src/script/bitcoinconsensus.h)
- [27.2 implementation and spent-output handling](https://github.com/bitcoin/bitcoin/blob/v27.2/src/script/bitcoinconsensus.cpp)
- [Core 28 removal release note](https://bitcoincore.org/en/releases/28.0/)
- [Core 30 mainnet script flags](https://github.com/bitcoin/bitcoin/blob/v30.0/src/validation.cpp)
- [Official 27.2 checksums](https://bitcoincore.org/bin/bitcoin-core-27.2/SHA256SUMS)

## Build and test

`node consensus/build.mjs OUTPUT_DIRECTORY` uses a linux/amd64 container of the
runtime image's own base (the `FROM` line of `server/Dockerfile`, by digest, so
the wrapper links against the glibc it runs with), checks the official upstream
archive SHA256 and compiles the small wrapper. It copies only the executable and
consensus library. The executable uses an origin-relative runtime library path.
`terraform/scripts/build.mjs` puts them in the runtime image's build context
(`native/`); no external runtime installation is needed.
The build needs Docker and access to the official release and package mirrors.
Generated native files are build artifacts, not committed source.

`QSB_TEST_CONSENSUS_BINARY=/absolute/path/qsb-consensus npm test -- tests/consensus.test.ts`
runs real signed synthetic SegWit, Taproot, and mixed SegWit/legacy-P2SH
two-input transactions, and a one-input legacy-P2SH transaction, against the
interpreter, accepting the original and rejecting destination, amount/fee,
extra-output and signature mutations. It also runs two
solved PQB withdrawals with real locking scripts: the synthetic two-input `v0`
one in `tests/fixtures/pqb-solved-synthetic`, and the one-input `v1` one in
`tests/fixtures/pqb-mainnet-v1.json`, a withdrawal confirmed on mainnet. Each is
accepted as solved and rejected when the destination, amount, an added output,
the locktime, an input's sequence or any of its 62 revealed items changes. The
`v0` fixture has no helper-wallet signature, so its helper output uses an
anyone-can-spend script. The synthetic transactions have nonexistent funding,
the mainnet one's is spent, and nothing is broadcast.
Without that environment variable the native cases are
explicitly skipped, rather than replaced by a mock. Ordinary tests cover missing
runtime and failed chain check, which keeps its own API error. These are local component checks, not fresh QSB
withdrawal or miner inclusion evidence.

For the packaged Linux build, run
`node consensus/test-linux.mjs terraform/.build/image/native` (`build.mjs` runs
it on every build). This runs the same real signed mutation suite through
network-disabled, read-only linux/amd64 containers of the runtime base, using the
exact packaged executable/library. The originals must be accepted and every
mutation rejected; a missing executable is rejected too. Additional contextual tests prove rejection before native launch
for output/input MoneyRange overflow, overspending and 99-confirmation coinbase
prevouts; the 100-confirmation boundary reaches an explicitly fake interpreter.
One Taproot test uses an unsigned OP_TRUE second input, showing
that changing only the other input amount or script breaks input zero's signature.
Legacy signatures do not commit other-input amounts: chain/exact-spend binding
is essential and cannot be replaced by the interpreter. This does not need
a Bitcoin node, a funded output or private wallet material.

## Selection index check

In a `v1` vault each hash round reads its selection indices from the spender's
witness, with no bound per selection. `tests/pqb-selection-indices.test.ts`
checks that no index value lets a withdrawal pass a round without opening a
distinct table entry. It runs the vault script's own bytes on a symbolic stack,
where every witness item is the spender's free choice, and tries every value of
every selection and menu index. The spender it models is stronger than a real
one: any well-formed signature verifies for any valid key, the puzzles count as
solved and every table preimage is known. A path counts as passing only if the
script accepts it. The test covers generated single-signer, MPC and native
2-of-3 vaults and the mainnet `v1` vault in `tests/fixtures/pqb-mainnet-v1.json`,
and shows that the search finds a double opening in a script whose sentinel
under the table is planted as a DER signature. `tests/support/selection-search.ts`
gives the argument for each of the two rules that end a branch early. For the
single-signer vault the test also explores a sample of the branches those rules
end without them, with a state cap: none may accept and some must finish. The
rest stop at the cap or at a table access the search does not model, so the
sample supports the rules' arguments without replacing them.

`node consensus/build-eval-trace.mjs OUTPUT_FILE` builds `consensus/eval-trace.cpp`
against Bitcoin Core 27.2's interpreter, compiled from the `v27.2` tag (the
commit is checked). It runs `EvalScript` under the mainnet consensus script
flags, with a signature oracle that accepts any non-empty signature for a valid
key, and reports the opcode where the script fails. With
`QSB_TEST_EVAL_TRACE=/absolute/path/eval-trace npm test -- tests/pqb-selection-indices.test.ts`
the test also replays the honest spend and each selection and menu index at
every value from -2 to 320 (past the deepest stack) and four other encodings,
and requires Core's verdict and failing opcode to match
the search's. The build needs git, a C++ compiler, autotools, libtool and
pkg-config. CI does not run this replay.
