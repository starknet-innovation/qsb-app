import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { apiErrorCodes } from "../server/api-errors";
import { parseBtc } from "../src/lib/model";
import { ApiRequestError, QsbClient, preparedDepositSchema, publicApi } from "./client";
import { QsbExit, exitWithdrawalSchema } from "./exit";
import { ExternalAgentError, externalAgent } from "./agent";
import { QsbError, qsbErrorCodes } from "./errors";
import { Prompter, UsageError, assertOutputs, terminalSafe, filePendingDeposits, readLines, readPsbtFile, readTextFile,
  writePublicFile, type CliIo } from "./cli-io";

const usage = `Usage: qsb <command> [options] (QSB_NETWORK must be mainnet)

All custody, signing, credentials and durable one-time authorizations belong to an external agent.
No backups, passphrases, seeds, raw keys or session caches are accepted by this CLI.

  config | rates | service-fee
  utxos | vault list
  account signed-withdrawals [--require on|off]
                  Shows, or changes with a wallet signature, whether each new withdrawal needs the owner's
                  wallet signature (the agent's wallet.signMessage). withdraw create then has it signed.
  vault create --name <name> --descriptor <public JSON file>
  deposit prepare <vault> --amount <BTC> --fee-rate <sat/vB> --utxo <txid:vout>... --out <file>
                  [--service-fee <max sats> [--service-fee-address <address>]]
                  --service-fee-address refuses a fee quote that pays any other address.
  deposit submit --prepared <file> --signed <PSBT file> --accept-costs
  deposit status <vault> | deposit resubmit <vault>
  withdraw create <vault> [--helper <txid:vout>] --destination <address> --fee-rate <sat/vB> --accept-costs
                  [--solver <id>] [--funding <txid:vout>]
                  Without --helper the vault is the only input.
                  --funding names your deposit when the agent's store has none recorded and no saved intent.
                  Retry with the vault id and --accept-costs only: the agent retains the exact intent.
  withdraw cancel <vault>
                  Releases a saved intent the service has no withdrawal for, so another can be created.
  withdraw fee <job>
                  Compares the withdrawal's fixed fee rate with the miner's current minimum.
  withdraw list | withdraw status <job> | withdraw pause <job> | withdraw resume <job>
  withdraw prepare <job> --out <public signing request JSON>
  withdraw assemble <job> --out <signed result JSON>
  withdraw submit --signed <result JSON> [--approve-txid <txid>]

Without the service (no API, sign-in or network call; you run the GPU search and reach the miner):
  exit start --descriptor <public JSON file> --funding-tx <raw hex file> --accept-costs --out <exit file>
             [--vault-id <id>] [--helper-tx <raw hex file>]
             [--deposit <txid:vout> --destination <address> --fee-rate <sat/vB> [--approve-payout <sats>]]
             Resumes the agent's saved intent. The second line is only for when it has none; --deposit is
             the vault's one deposit from your own records, never another payment to its script. It can be
             left out when the agent's store records the deposit.
             A new intent is claimed once you approve the deposit, payout and fee it shows. It is final once a
             transaction starts to be assembled; before that, exit release can release it.
  exit problem --state <exit file> --out <problem .txt file> [--queue <queue file>]
  exit hits --state <exit file> --hits <grinder hits file> --out <next exit file>
             Reads complete lines only: a last line without a newline is ignored.
  exit restart --state <exit file> --out <next exit file>
             After a round searched to its end without a solution.
  exit assemble --state <exit file> --out <signed result JSON>
  exit release --state <exit file> [--approve-payout <sats>]
             Releases the journal's saved intent without the service, so exit start can claim new terms.
             Refused once the vault's one transaction has started to be assembled. A hosted withdrawal for the
             released intent keeps the deposit reserved there: finish the vault through the exit route.

  --api <url>          Or QSB_API_URL
  --base-path <path>   /v1 (default) or /api
  --agent <executable> Or QSB_AGENT; caller-owned JSON-over-pipes adapter, no shell arguments
  --address <address> Or QSB_ADDRESS
  --public-key <hex>  Or QSB_PUBLIC_KEY
  --home <dir>        Public pending deposit records only (default ~/.qsb)
  --help

The agent must independently approve exact transactions and durably enforce, for each vault and across
every device, one active intent (replaced only after a recorded cancellation) and one assembly.
--approve-txid bypasses the terminal approval prompt; use it only after your own approval gate. See sdk/README.md for the agent protocol.
`;
const options = {
  api: { type: "string" }, "base-path": { type: "string" }, agent: { type: "string" },
  address: { type: "string" }, "public-key": { type: "string" }, home: { type: "string" },
  name: { type: "string" }, descriptor: { type: "string" }, amount: { type: "string" },
  "fee-rate": { type: "string" }, utxo: { type: "string", multiple: true }, out: { type: "string" },
  prepared: { type: "string" }, signed: { type: "string" }, "accept-costs": { type: "boolean" },
  "service-fee": { type: "string" }, "service-fee-address": { type: "string" }, helper: { type: "string" }, funding: { type: "string" }, destination: { type: "string" },
  solver: { type: "string" }, "funding-tx": { type: "string" }, "helper-tx": { type: "string" }, "vault-id": { type: "string" },
  deposit: { type: "string" }, state: { type: "string" }, hits: { type: "string" }, queue: { type: "string" }, "approve-txid": { type: "string" },
  "approve-payout": { type: "string" }, require: { type: "string" }, help: { type: "boolean", short: "h" },
} as const;
function point(value: string) {
  const match = /^([0-9a-f]{64}):(\d{1,10})$/i.exec(value);
  if (!match || Number(match[2]) > 0xffffffff) throw new UsageError("Expected <txid>:<vout>.");
  return { txid: match[1].toLowerCase(), vout: Number(match[2]) };
}
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const prompts = new Prompter(io);
  let diagnostic = "QSB setup failed. Check the API URL, payment identity and external agent.";
  const print = (value: unknown) => io.stdout.write(terminalSafe(JSON.stringify(value, null, 2)) + "\n");
  try {
    const { values: v, positionals: words } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    if (v.help || !words.length) { io.stdout.write(usage); return v.help ? 0 : 2; }
    const need = (value: string | undefined, label: string) => {
      if (!value) throw new UsageError(`${label} is required.`); return value;
    };
    const [group, action, target] = words;
    // The exit route never calls the API, so it needs no URL.
    const api = group === "exit" ? v.api ?? io.env.QSB_API_URL ?? "" : need(v.api ?? io.env.QSB_API_URL, "--api");
    const basePath = v["base-path"] ?? "/v1";
    if (basePath !== "/v1" && basePath !== "/api") throw new UsageError("--base-path is /v1 or /api.");
    diagnostic = group === "exit" ? "Exit operation failed. Check the exit file, the transaction and hits files, and the external authorization journal; never reset the journal."
      : group === "vault" ? "Vault operation failed. Check the public descriptor and external recovery availability."
      : group === "deposit" ? "Deposit operation failed. Check public funding status and the prepared PSBT; retain any pending signed bytes."
      : group === "withdraw" ? action === "submit"
        ? "Withdrawal submission was not confirmed. Keep the signed result and check public job status; do not repeat an uncertain submission."
        : action === "create" ? "Search creation failed. Check public job status and the external intent journal before retrying."
        : "Withdrawal operation failed. Check public job status, the external authorization journal and the exact signing request."
      : "Public lookup failed. Check the API endpoint and public service status.";
    const arity = (n: number) => { if (words.length !== n) throw new UsageError("Wrong number of arguments. See --help."); };
    if (["config", "rates", "service-fee"].includes(group)) {
      arity(1); const apiClient = publicApi({ baseUrl: api, basePath, fetch: io.fetch });
      print(await (group === "config" ? apiClient.config() : group === "rates" ? apiClient.rates() : apiClient.serviceFee()));
      return 0;
    }
    const providers = externalAgent(need(v.agent ?? io.env.QSB_AGENT, "--agent"), {
      baseUrl: api, address: need(v.address ?? io.env.QSB_ADDRESS, "--address"),
      publicKey: need(v["public-key"] ?? io.env.QSB_PUBLIC_KEY, "--public-key"), cwd: io.cwd, env: io.env,
    });
    const cost = () => {
      if (!v["accept-costs"]) throw new UsageError("--accept-costs is required after reviewing miner fees and GPU search costs.");
      return true as const;
    };
    const out = () => {
      const file = need(v.out, "--out");
      assertOutputs(io, [file, v.queue], [v.descriptor, v.prepared, v.signed, v.state, v.hits, v["funding-tx"], v["helper-tx"]]);
      return file;
    };
    if (group === "exit") {
      arity(2);
      if (!["start", "problem", "hits", "restart", "assemble", "release"].includes(action)) throw new UsageError("Unknown command. See --help.");
      const exit = new QsbExit(providers);
      if (action === "release") {
        const state = exitWithdrawalSchema.parse(JSON.parse(await readTextFile(io, need(v.state, "--state"))));
        const { released } = await exit.release(state, async (m) => {
          io.stderr.write(terminalSafe(`Release this saved intent for good\nDeposit: ${m.funding.txid}:${m.funding.vout}\nDestination: ${m.destination}\nPayout: ${m.outputValue} sats\nFee: ${m.fee} sats\n`));
          const approved = v["approve-payout"] ?? (io.interactive ? await prompts.line("Type the exact payout in sats to release this intent: ") : undefined);
          if (approved?.trim() !== m.outputValue)
            throw new UsageError("Nothing was released. After checking this intent, approve with --approve-payout and its exact payout in sats.");
          return m.outputValue;
        });
        print({ released: released.idempotencyKey, next: "start" }); return 0;
      }
      const file = out();
      const save = (value: unknown) => writePublicFile(io, file, JSON.stringify(value, null, 2) + "\n");
      const text = async (name: string | undefined, label: string) => (await readTextFile(io, need(name, label))).trim();
      if (action === "start") {
        const withdrawal = await exit.start({ costAccepted: cost(),
          approve: async (terms) => {
            io.stderr.write(terminalSafe(`New withdrawal intent, final once approved\nDeposit: ${terms.deposit.txid}:${terms.deposit.vout} (${terms.deposit.value} sats)\nDestination: ${terms.destination}\nPayout: ${terms.payout} sats\nFee: ${terms.fee} sats (${terms.feeRate} sat/vB)\n`));
            if (!terms.vaultInJournal)
              io.stderr.write("Warning: the journal had no record of this vault. Stop if it isn't the journal the vault has always used.\n");
            const approved = v["approve-payout"] ?? (io.interactive ? await prompts.line("Type the exact payout in sats to claim this intent: ") : undefined);
            if (approved?.trim() !== terms.payout)
              throw new UsageError("Nothing was claimed. After checking these terms, approve them with --approve-payout and the exact payout in sats.");
            return terms.payout;
          },
          descriptor: JSON.parse(await readTextFile(io, need(v.descriptor, "--descriptor"))),
          fundingTxHex: await text(v["funding-tx"], "--funding-tx"),
          ...(v["helper-tx"] ? { helperTxHex: await text(v["helper-tx"], "--helper-tx") } : {}),
          ...(v.deposit ? { deposit: point(v.deposit) } : {}), ...(v["vault-id"] ? { vaultId: v["vault-id"] } : {}),
          ...(v.destination ? { destination: v.destination } : {}), ...(v["fee-rate"] ? { feeRate: v["fee-rate"] } : {}) });
        await save(withdrawal);
        const { funding, destination, outputValue, fee } = withdrawal.manifest;
        print({ funding, destination, outputValue, fee, next: "pinning" }); return 0;
      }
      const state = exitWithdrawalSchema.parse(JSON.parse(await readTextFile(io, need(v.state, "--state"))));
      if (action === "problem") {
        const problem = await exit.problem(state);
        if (!problem) throw new UsageError("Every stage is solved. Run exit assemble.");
        if (problem.queue && !v.queue) throw new UsageError("A round needs --queue, so the grinder searches each subset once.");
        await writePublicFile(io, file, problem.problem);
        if (problem.queue) await writePublicFile(io, v.queue!, problem.queue);
        print({ stage: problem.stage }); return 0;
      }
      if (action === "hits") {
        const { withdrawal, checked, solved, next } = await exit.addHits(state, readLines(io, need(v.hits, "--hits")));
        if (solved) await save(withdrawal);
        print({ checked, solved, next: next ?? "assemble" }); return solved ? 0 : 1;
      }
      if (action === "restart") { await save(await exit.restart(state)); print({ next: "pinning" }); return 0; }
      const signed = await exit.assemble(state);
      await save(signed); print(signed); return 0;
    }
    const client = new QsbClient({ baseUrl: api, basePath, fetch: io.fetch, ...providers,
      pendingDeposits: filePendingDeposits(path.resolve(io.cwd, v.home ?? io.env.QSB_HOME ?? path.join(homedir(), ".qsb"))) });
    const identifier = () => need(target, "vault/job id");
    switch (`${group} ${action ?? ""}`.trim()) {
      case "utxos": arity(1); print(await client.utxos()); return 0;
      case "vault list": arity(2); print(await client.vaults.list()); return 0;
      case "account signed-withdrawals": {
        arity(2);
        const set = v.require;
        if (set !== undefined && set !== "on" && set !== "off") throw new UsageError("--require is on or off.");
        print(set === undefined ? await client.account.signedWithdrawals() : await client.account.requireSignedWithdrawals(set === "on"));
        return 0;
      }
      case "vault create":
        arity(2); print(await client.vaults.create({ name: need(v.name, "--name"),
          descriptor: JSON.parse(await readTextFile(io, need(v.descriptor, "--descriptor"))) })); return 0;
      case "deposit prepare": {
        arity(3); const file = out();
        const feeAddress = v["service-fee-address"];
        if (feeAddress !== undefined && !feeAddress) throw new UsageError("--service-fee-address is empty.");
        if (feeAddress !== undefined && !v["service-fee"]) throw new UsageError("--service-fee-address needs --service-fee.");
        const prepared = await client.deposits.prepare(identifier(), { amount: parseBtc(need(v.amount, "--amount")),
          feeRate: need(v["fee-rate"], "--fee-rate"), utxos: (v.utxo ?? []).map(point),
          ...(v["service-fee"] ? { serviceFee: { maxSats: v["service-fee"],
            ...(feeAddress !== undefined ? { address: feeAddress } : {}) } } : {}) });
        await writePublicFile(io, file, JSON.stringify(prepared, null, 2) + "\n"); print(prepared); return 0;
      }
      case "deposit submit": {
        arity(2); const accepted = cost();
        const result = await client.deposits.submit(preparedDepositSchema.parse(JSON.parse(await readTextFile(io, need(v.prepared, "--prepared")))),
          await readPsbtFile(io, need(v.signed, "--signed")), { costAccepted: accepted });
        print(result); return result.submission === "submitted" ? 0 : 1;
      }
      case "deposit status": arity(3); print(await client.deposits.status(identifier())); return 0;
      case "deposit resubmit": {
        arity(3); const result = await client.deposits.resubmit(identifier()); print(result); return result.submission === "submitted" ? 0 : 1;
      }
      case "withdraw create":
        arity(3); print(await client.withdrawals.create({ vaultId: identifier(), costAccepted: cost(),
          ...(v.helper ? { helper: point(v.helper) } : {}), ...(v.funding ? { funding: point(v.funding) } : {}), ...(v.destination ? { destination: v.destination } : {}),
          ...(v["fee-rate"] ? { feeRate: v["fee-rate"] } : {}), ...(v.solver ? { solverReleaseId: v.solver } : {}) })); return 0;
      case "withdraw cancel": arity(3); print(await client.withdrawals.cancel(identifier())); return 0;
      case "withdraw fee": arity(3); print(await client.withdrawals.feeStatus(identifier())); return 0;
      case "withdraw list": arity(2); print(await client.withdrawals.list()); return 0;
      case "withdraw status": case "withdraw pause": case "withdraw resume":
        arity(3); print(await client.withdrawals[action as "status" | "pause" | "resume"](identifier())); return 0;
      case "withdraw prepare": case "withdraw assemble": {
        arity(3); const file = out();
        const result = action === "prepare" ? await client.withdrawals.prepare(identifier()) : await client.withdrawals.assemble(identifier());
        await writePublicFile(io, file, JSON.stringify(result, null, 2) + "\n"); print(result); return 0;
      }
      case "withdraw submit": {
        arity(2);
        if (!io.interactive && !v["approve-txid"])
          throw new UsageError("Non-interactive submission requires --approve-txid after reviewing the exact transaction.");
        const signed = JSON.parse(await readTextFile(io, need(v.signed, "--signed")));
        const result = await client.withdrawals.submit(signed, { approve: async review => {
          io.stderr.write(terminalSafe(`Mainnet withdrawal ${review.txid}\nDestination: ${review.destination}\nPayout: ${review.outputValue} sats\nFee: ${review.fee} sats (${review.feeRate} sat/vB)\n`));
          if (v["approve-txid"]) { io.stderr.write("Non-interactive approval: your external approval gate must have approved these exact bytes.\n"); return v["approve-txid"]; }
          return prompts.line("Type the exact transaction ID to submit: ");
        } });
        print(result);
        return result.status === "uncertain" ? 1 : 0;
      }
      default: throw new UsageError("Unknown command. See --help.");
    }
  } catch (error) {
    // Only local static diagnostics and codes from the owning API allowlist may be displayed.
    // Never echo arbitrary exception text, agent payloads/stderr, argv values or JSON parse input.
    const usageError = error instanceof UsageError || (error as { code?: string })?.code?.startsWith("ERR_PARSE_ARGS");
    const api = error instanceof ApiRequestError ? error
      : error instanceof Error && error.cause instanceof ApiRequestError ? error.cause : undefined;
    if (error instanceof UsageError) diagnostic = error.diagnostic;
    else if (usageError) diagnostic = "Invalid or unknown command option. See --help.";
    else if (error instanceof ExternalAgentError) {
      const messages: Record<ExternalAgentError["operation"], string> = {
        "credentials.get": "External credentials are unavailable. Refresh or unlock credentials in your external provider.",
        "authorizations.get": "The external authorization journal is unavailable. Restore access to the shared durable store.",
        "authorizations.claim": "The external authorization claim failed. Check journal availability or a conflicting claim; resume the original intent/assembly and never reset claims.",
        "custody.confirmVault": "External recovery confirmation failed. Verify durable recovery for this exact public descriptor.",
        "custody.authorizeWithdrawal": "External withdrawal authorization failed. Review the exact signing request and the manager's one-time authorization state.",
        "wallet.signPsbt": "External wallet signing failed. Check the wallet connection and exact PSBT approval.",
        "wallet.signMessage": "External message signing failed. The owner requires a wallet signature on new withdrawals; check the wallet connection and the message it showed.",
      };
      diagnostic = messages[error.operation];
    } else {
      const lines = [
        ...(error instanceof QsbError ? [`${error.code}: ${qsbErrorCodes[error.code]}`] : []),
        ...(error instanceof QsbError && error.details.minimumFeeRate !== undefined
          ? [`Fee rate: ${error.details.feeRate} sat/vB. Current minimum: ${error.details.minimumFeeRate} sat/vB.`] : []),
        ...(error instanceof QsbError && error.details.refusedLines ? [`First refused lines: ${error.details.refusedLines.join(", ")}.`] : []),
        ...(api?.code && Object.hasOwn(apiErrorCodes, api.code)
          // Many API descriptions say to retry, which must never be said of an uncertain submission.
          ? [error instanceof QsbError && error.code === "submission_uncertain" ? `API code: ${api.code}`
            : `API ${api.code}: ${apiErrorCodes[api.code as keyof typeof apiErrorCodes]}`] : []),
      ];
      if (lines.length) diagnostic = lines.join("\n");
      else if (api?.status === 401) diagnostic = "API authentication failed. Refresh credentials in the external provider.";
    }
    io.stderr.write(diagnostic + "\n");
    return usageError ? 2 : 1;
  } finally { prompts.close(); }
}
