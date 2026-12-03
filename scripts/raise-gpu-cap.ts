import { pathToFileURL } from "node:url";
import { raiseCapEnvironmentError } from "../server/reconciliation-environment";

export async function runRaiseCapCli(args: string[]): Promise<void> {
  // Validate before importing network.ts or constructing any SDK/store client.
  const reason = raiseCapEnvironmentError(process.env);
  if (reason) {
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason })}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const { raiseGpuCapCli } = await import("../server/raise-gpu-cap");
    await raiseGpuCapCli(args);
  } catch {
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason: "RaiseInitializationFailed" })}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  void runRaiseCapCli(process.argv.slice(2));
