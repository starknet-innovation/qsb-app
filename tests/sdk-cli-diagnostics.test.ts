import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { runCli } from "../sdk/cli";
import { ApiRequestError, QsbClient, QsbError } from "../sdk/index";
import { loopbackTestSigner } from "./test-signer";
import { API } from "./sdk-fixture";
import { ExternalAgentError } from "../sdk/agent";
vi.mock("../sdk/agent", async importOriginal => {
  const actual = await importOriginal<typeof import("../sdk/agent")>();
  return { ...actual, externalAgent: vi.fn(actual.externalAgent) };
});
function setup() {
  const cwd = mkdtempSync(path.join(tmpdir(), "qsb-cli-diagnostics-"));
  const signer = loopbackTestSigner(new Uint8Array(32).fill(11), API);
  const stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  const output = { text: "" }; stderr.on("data", c => output.text += c);
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ vaults: [] })));
  const io = { cwd, env: { QSB_API_URL: API, QSB_AGENT: "/missing-agent", QSB_ADDRESS: signer.address, QSB_PUBLIC_KEY: signer.publicKey },
    stdin, stdout, stderr, interactive: false, fetch: fetcher as typeof fetch };
  return { io, output, fetcher };
}
it("rejects unattended submission without touching an open stdin or calling the API", async () => {
  const { io, output, fetcher } = setup();
  expect(await runCli(["withdraw", "submit", "--signed", "unused.json"], io)).toBe(2);
  expect(output.text).toContain("--approve-txid");
  expect(io.stdin.listenerCount("data")).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
});
it("identifies missing options and existing output files without printing path content", async () => {
  const { io, output } = setup();
  expect(await runCli(["vault", "create", "--descriptor", "unused.json"], io)).toBe(2);
  expect(output.text).toContain("--name is required");
  writeFileSync(path.join(io.cwd, "private-looking-path"), "private-file-content");
  expect(await runCli(["withdraw", "prepare", crypto.randomUUID(), "--out", "private-looking-path"], io)).toBe(2);
  expect(output.text).toContain("output file already exists");
  expect(output.text).not.toContain("private-looking-path"); expect(output.text).not.toContain("private-file-content");
});
it("prints allowlisted API codes rather than the server's arbitrary error text", async () => {
  const { io, output } = setup();
  io.fetch = vi.fn(async () => new Response(JSON.stringify({ code: "session_expired", error: "private-server-error" }), { status: 401 })) as typeof fetch;
  expect(await runCli(["config"], io)).toBe(1);
  expect(output.text).toContain("API session_expired"); expect(output.text).not.toContain("private-server-error");
});
it("never repeats an API code's advice to retry for an uncertain submission", async () => {
  const { io, output } = setup();
  const cause = new ApiRequestError("private-server-error", 502, "miner_request_failed");
  vi.spyOn(QsbClient.prototype, "config").mockRejectedValue(new QsbError("submission_uncertain", "private", { cause }));
  writeFileSync(path.join(io.cwd, "signed.json"), JSON.stringify({ format: "qsb-coordinator-public-signed-result-v1", network: "mainnet",
    jobId: crypto.randomUUID(), vaultId: crypto.randomUUID(), manifestHash: "ab".repeat(32), rawTxHex: "00", txid: "cd".repeat(32) }));
  expect(await runCli(["withdraw", "submit", "--signed", "signed.json", "--approve-txid", "cd".repeat(32)], io)).toBe(1);
  vi.restoreAllMocks();
  expect(output.text).toContain("submission_uncertain: "); expect(output.text).toContain("never submit it again");
  expect(output.text).toContain("API code: miner_request_failed");
  expect(output.text).not.toMatch(/retry|private/i);
});
it("identifies journal claim failures without printing arbitrary agent details", async () => {
  const { externalAgent } = await import("../sdk/agent");
  const { io, output } = setup();
  const signer = loopbackTestSigner(new Uint8Array(32).fill(11), API);
  vi.mocked(externalAgent).mockReturnValueOnce({ signer, credentials: { get: async () => { throw new ExternalAgentError("authorizations.claim", "private-agent-error"); } },
    custody: {} as never, authorizations: {} as never });
  expect(await runCli(["vault", "list"], io)).toBe(1);
  expect(output.text).toContain("authorization claim failed"); expect(output.text).toContain("never reset claims");
  expect(output.text).not.toContain("private-agent-error");
});
it("describes a withdrawal without a helper as the vault's only input, for every vault it can create", async () => {
  const { io, fetcher } = setup();
  let text = ""; io.stdout.on("data", c => text += c);
  expect(await runCli(["--help"], io)).toBe(0);
  expect(text).toContain("withdraw create <vault> [--helper <txid:vout>]");
  expect(text).toContain("Without --helper the vault is the only input.");
  expect(text).not.toContain("Config A");
  expect(text).not.toMatch(/helper is required/i);
  expect(fetcher).not.toHaveBeenCalled();
});
it("escapes characters a terminal could act on in what the service returns, keeping the JSON value", async () => {
  const { io } = setup();
  const stdout = { text: "" }; (io.stdout as PassThrough).on("data", c => stdout.text += c);
  const config = { note: "a\u001b[2Jb\u009bc\u202ed\u{E0041}e" };
  io.fetch = vi.fn(async () => new Response(JSON.stringify(config))) as typeof fetch;
  expect(await runCli(["config"], io)).toBe(0);
  expect(stdout.text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]|\udb40/);
  expect(JSON.parse(stdout.text)).toEqual(config);
});
it("refuses a service-fee address pin without a service-fee limit, before any request", async () => {
  const { io, output, fetcher } = setup();
  expect(await runCli(["deposit", "prepare", crypto.randomUUID(), "--amount", "0.001", "--fee-rate", "2",
    "--utxo", `${"ab".repeat(32)}:0`, "--out", "p.json", "--service-fee-address", "bc1qexample"], io)).toBe(2);
  expect(output.text).toContain("--service-fee-address needs --service-fee");
  expect(await runCli(["deposit", "prepare", crypto.randomUUID(), "--amount", "0.001", "--fee-rate", "2",
    "--utxo", `${"ab".repeat(32)}:0`, "--out", "q.json", "--service-fee", "1000", "--service-fee-address", ""], io)).toBe(2);
  expect(output.text).toContain("--service-fee-address is empty");
  expect(fetcher).not.toHaveBeenCalled();
});
