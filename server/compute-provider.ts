import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { RunpodServerless } from "./runpod";

/**
 * What polling, cancelling and reconciliation need. A paid submission also needs QSB_GRINDER_COMMIT
 * to equal the served release's grinder commit (server/parallel-search.ts).
 */
export function computeConfigured() {
  return Boolean(
    process.env.RUNPOD_ENDPOINT_ID &&
    process.env.RUNPOD_API_KEY_SECRET_ARN &&
    process.env.QSB_GRINDER_IMAGE,
  );
}
/** The Runpod API key, from the secret whose whole value is the key. */
async function runpodApiKey(): Promise<string | undefined> {
  const secret = await new SecretsManagerClient({ region: process.env.AWS_REGION }).send(
    new GetSecretValueCommand({ SecretId: process.env.RUNPOD_API_KEY_SECRET_ARN }),
  );
  return secret.SecretString;
}
export async function configuredCompute() {
  if (!computeConfigured()) throw new Error("ComputeConfigurationRequired");
  return new RunpodServerless(
    process.env.RUNPOD_ENDPOINT_ID!,
    process.env.QSB_GRINDER_IMAGE!,
    runpodApiKey,
  );
}
