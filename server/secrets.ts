import { SecretManagerServiceClient } from "@google-cloud/secret-manager";

let client: SecretManagerServiceClient | undefined;
/**
 * The text of a Secret Manager secret version, by its resource name
 * (`projects/<project>/secrets/<id>/versions/<version>`); undefined when it has no payload.
 * The value is returned to the caller only: never logged.
 */
export async function secretText(name: string): Promise<string | undefined> {
  client ??= new SecretManagerServiceClient();
  const [version] = await client.accessSecretVersion({ name });
  const data = version.payload?.data;
  if (data === undefined || data === null) return undefined;
  // A payload that isn't UTF-8 text throws, as no text secret is.
  return typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data);
}
