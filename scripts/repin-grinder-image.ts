import { pathToFileURL } from "node:url";
import { repinEnvironmentError } from "../server/reconciliation-environment";

export async function runRepinCli(args: string[]): Promise<void> {
  // Validate before importing network.ts or constructing any SDK/store client.
  const reason = repinEnvironmentError(process.env);
  if (reason) {
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason })}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const { repinGrinderImageCli } = await import("../server/repin-grinder-image");
    await repinGrinderImageCli(args);
  } catch {
    process.stderr.write(`${JSON.stringify({ action: "refuse", reason: "RepinInitializationFailed" })}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  void runRepinCli(process.argv.slice(2));
