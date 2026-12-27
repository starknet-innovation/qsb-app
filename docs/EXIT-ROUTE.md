# Withdraw without the hosted service

A PQB vault made through the SDK can be withdrawn when `qsbvault.app` is unavailable, or by choice. The `qsb exit` commands (`QsbExit` in the SDK) make no network call and need no sign-in. You run the GPU search and send the signed transaction to a miner yourself.

They use the same external custody and the same [authorization journal](../sdk/README.md#durable-one-time-journal) as the hosted route. A saved intent is resumed unchanged unless you release it (`exit release`, below), and a vault still gets one assembly: if the hosted route and this one both find a solution, only the first one assembled can be signed. **Never run this with an empty or restored journal.** The journal is what stops the vault's one-time secrets from being used for two transactions.

## What you need

- The vault's public descriptor, its deposit's transaction id and output number, its recovery material in your external custody, and the journal.
- The raw transaction that funded the vault, from your own node or any block explorer. If the saved intent spends a helper output, that output's raw transaction too.
- A Bitcoin node or explorer to confirm that the deposit, and any helper output, is confirmed and unspent. The commands can't check this, and a search for a spent output is wasted.
- An NVIDIA GPU, or an Apple-silicon Mac, and [upstream's grinder](https://github.com/fireblocks-labs/pqb/tree/main/grinder) at the `commit` in [`provenance.json`](../src/pqb-core/provenance.json). Upstream expects about 8 RTX 4090-hours for a withdrawal, and about 8 days on an M1 Pro. The search is random: one withdrawal in a hundred takes more than about 28 RTX 4090-hours.
- A miner that accepts the transaction. Nodes don't relay it, and its fee can't be raised later. Before starting, check the miner's minimum rate: [MARA Slipstream](https://slipstream.mara.com) shows its own. A saved intent keeps the fee it was created with, so if that is below the minimum, wait before paying for a search.

Keep a copy of all of this outside the service before you deposit.

## Steps

`QSB_NETWORK`, `QSB_AGENT`, `QSB_ADDRESS` and `QSB_PUBLIC_KEY` are set as for the [CLI](../sdk/README.md#cli-and-agent-protocol). The agent is asked for everything but `credentials.get`; its `baseUrl` is empty unless `--api` or `QSB_API_URL` is set.

1. **Start.** This resumes the journal's intent:

   ```sh
   qsb exit start --descriptor descriptor.json --funding-tx funding.hex --accept-costs --out exit-0.json
   ```

   Add `--helper-tx helper.hex` if the saved intent spends a helper output.

   It fails with `exit_intent_missing` when the journal has none. If a withdrawal was created for this vault and never cancelled, that means this is the wrong journal: stop. Otherwise add `--deposit <txid:vout> --destination <address> --fee-rate <sat/vB>` to claim a new intent (`--deposit` can be left out when the journal records the vault's deposit, which `qsb deposit submit` writes before sending; a different `--deposit` is then refused with `funding_mismatch`), which spends the vault alone and pays the miner fee from it. **This choice is final once a transaction starts to be assembled.** The command shows the deposit, payout and fee, and claims the intent only once you type the payout or pass it as `--approve-payout <sats>`. `--deposit` is the vault's one deposit. Take it from your own record, the `funding` that `qsb deposit submit` or `qsb vault list` printed, not from an explorer: anyone can pay the vault's script, such a payment must never be spent, and an intent for it locks out the real deposit. To change a saved intent, release it with `qsb exit release --state <exit file>`, which shows the intent and releases it only once you type its payout or pass `--approve-payout <sats>`; then run `exit start` again with the new terms, and `--vault-id <id>` if you know the service's vault id. A release is refused once the journal has started the vault's one transaction (`exit_assembly_bound`). It doesn't tell the hosted service: a withdrawal the service holds for the released intent keeps the deposit reserved there and its search is wasted, so finish the vault through this route. While the service is up and has no withdrawal for the intent, use `qsb withdraw cancel` instead, which keeps the hosted route open for the vault. Never release while `exit assemble` or `withdraw assemble` may be running anywhere, and never cancel while `exit assemble` may be. If the command warns that the journal had no record of this vault, stop unless you know why: it may be the wrong journal.

2. **Search the pinning stage.** The problem file is public. Copy it to the GPU machine.

   ```sh
   qsb exit problem --state exit-0.json --out pinning.txt
   ./grind --problem pinning.txt --hits pinning-1.hits --seconds 3600
   qsb exit hits --state exit-0.json --hits pinning-1.hits --out exit-1.json
   ```

   `exit hits` re-derives every line on the CPU and prints whether one is a full solution. It exits 1 and writes nothing while none is. An RTX 4090 reports a few hundred lines a second, and about one line in two million is a solution.

   - **Give every grinder run a new `--hits` file.** The grinder empties that file when it starts. Check the file of every run.
   - The grinder doesn't know when a line is a full solution, and runs until `--seconds`. Copy its hits file and check it while it runs, and stop the grinder once `exit hits` finds one.

3. **Search the two rounds**, one after the other. A round needs `--queue`, so that the grinder tries each subset once, and `--done`, so that a later run continues where the last one stopped. Copy the `--done` file before each run. Several GPUs can share a round: split the queue's one range between them, with a `--done` file each.

   ```sh
   qsb exit problem --state exit-1.json --out round0.txt --queue round0.queue
   ./grind --problem round0.txt --hits round0-1.hits --seconds 3600 --queue round0.queue --done round0.done
   qsb exit hits --state exit-1.json --hits round0-1.hits --out exit-2.json
   ```

   To continue, run the grinder again with the same `--queue` and `--done` and a new `--hits` file. Then do the same from `exit-2.json` for `round1`, which gives `exit-3.json`.

   **An empty round.** A round can hold no solution: upstream puts it at about 21% for the first and 6% for the second. The grinder then idles until `--seconds`. To check that everything was searched, run the grinder once more with the same `--queue` and `--done`, a new `--hits` file and `--seconds 60`: it's done when that run prints no `@batch` and no `@lost` line. With several GPUs, check each part of the queue. If `exit hits` also accepts the hits file of every run without finding a solution, drop the pinning solution:

   ```sh
   qsb exit restart --state exit-1.json --out exit-0b.json
   ```

   Go back to step 2 with `exit-0b.json`, which skips the dropped solution. Start both rounds again in a new directory: with the old `round0.done`, the grinder would skip the new round.

4. **Assemble.** The custody receives the usual [signing request](../sdk/README.md#authorizing-a-withdrawal) and returns the authorized transaction. The SDK checks it and binds its exact bytes in the journal.

   ```sh
   qsb exit assemble --state exit-3.json --out signed.json
   ```

   **Keep `exit-3.json` until the withdrawal confirms.** The journal keeps its solution and binds it before the custody is asked, and no other solution can be signed after that. If the command fails, run it again: the journal supplies the kept solution. The file matters most for an assembly an earlier SDK version bound, which kept nothing: losing that solution would lock the deposit for good.

5. **Submit** `rawTxHex` from `signed.json` to one miner, once you have checked the destination, amount and fee. If the outcome is unclear, only ever send these same bytes again. Never sign another transaction for the vault. Don't spend its output before it confirms.

   The hosted service also runs Bitcoin Core's script interpreter on the signed transaction before it submits. This route doesn't: the SDK checks the witness with its own code. [`consensus/`](../consensus/README.md) has the source of that check, but no command to run it on your own transaction.

## When a step is refused

- `exit_intent_missing`: the journal has no intent for this vault. See step 1 before claiming a new one.
- `withdrawal_intent_exists`: a saved intent exists. Run `exit start` without a destination or fee rate.
- `withdrawal_intent_elsewhere`: the saved intent names another vault record. Leave out `--vault-id`.
- `funding_mismatch`: `--deposit`, or the saved intent's deposit, isn't the deposit the journal records for this vault. Nothing was claimed. Leave out `--deposit`. If the saved intent differs, stop: this may be the wrong journal, or an intent for another payment to the script. Only the hosted service can cancel that intent, since the exit route can't write an exit file for it.
- `exit_transaction_mismatch`: the funding or helper transaction isn't the one the saved intent, the recorded deposit or `--deposit` names, or `--helper-tx` is missing.
- `exit_file_outdated`: the journal now authorizes another intent, for example after a cancellation. Run `exit start` again and use its file. Hits found for the old one can't be reused.
- `exit_hit_invalid`: some lines don't reproduce, and no other line is a solution. The command lists the first ones. Check that the hits file belongs to this stage and exit file. If it does, the GPU is faulty or the file was damaged, for example by a full disk. In a round, ranges from that run are in its `--done` file but don't count as searched: search the round again on a sound machine with a new `--done` file, or restore the copy of the `--done` file from before that run.
- `exit_assembly_bound`: a transaction was already assembled for this vault, or started to be, here or through the service, so another search or a release can't be used. Run `exit assemble` again: the journal keeps the solution it was made from (when an SDK with the kept solved result bound it), so any exit file for the same intent will do. With an assembly bound by an earlier SDK version, use the exit file that was used, or finish the hosted withdrawal.

## What is tested

`tests/sdk-exit.test.ts` finds an archived public solution through every stage, and checks the intent, cancellation, single-assembly and CLI rules. `tests/sdk-kept-solution.test.ts` checks retries from the kept solved result, and `tests/sdk-exit-release.test.ts` the release rules. Its signing tests use a placeholder witness. Upstream's grinder built for the CPU reads the exported problems of all three stages, and its hits are accepted. No withdrawal has been completed on mainnet through this route.
