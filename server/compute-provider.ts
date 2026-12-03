import { RunpodServerless } from "./runpod";
import { secretText } from "./secrets";

/**
 * What polling, cancelling and reconciliation need. A paid submission also needs QSB_GRINDER_COMMIT
 * to equal the served release's grinder commit (server/parallel-search.ts).
 */
export function computeConfigured() {
  return Boolean(
    process.env.RUNPOD_ENDPOINT_ID &&
    process.env.RUNPOD_API_KEY_SECRET &&
    process.env.QSB_GRINDER_IMAGE,
  );
}
/** The Runpod API key, from the secret version RUNPOD_API_KEY_SECRET names, whose whole value is the key. */
const runpodApiKey = () => secretText(process.env.RUNPOD_API_KEY_SECRET!);
export async function configuredCompute() {
  if (!computeConfigured()) throw new Error("ComputeConfigurationRequired");
  return new RunpodServerless(
    process.env.RUNPOD_ENDPOINT_ID!,
    process.env.QSB_GRINDER_IMAGE!,
    runpodApiKey,
  );
}
