import type { ProviderSubmissionIdentity } from "../src/lib/model";
import { runpodSettledAfterMs } from "./runpod";
import { Conflict, type AtomicWrite, type Store } from "./store";

type Claim = { token: string; until: number };
const key = (endpointId: string) => [`SYSTEM#RUNPOD#${endpointId}`, "ADMISSION"] as const;

/** The coordinator transaction claims shared capacity before any paid POST. */
export async function endpointClaim(
  store: Store,
  identity: ProviderSubmissionIdentity,
  parallelism: number,
  submittedAt: string,
): Promise<AtomicWrite | undefined> {
  const [pk, sk] = key(identity.endpointId);
  const row = await store.get(pk, sk);
  const now = Date.parse(submittedAt);
  // An uncertain POST must outlive the tick. Its claim remains until the recorded request
  // policy says it can no longer run, even if the workflow that reserved it has stopped.
  const active = claims(row?.claims).filter((claim) => claim.until > now);
  if (active.length >= parallelism) return;
  active.push({ token: identity.requestToken, until: now + runpodSettledAfterMs(identity) });
  return {
    row: { pk, sk, version: (row?.version ?? -1) + 1, claims: active },
    expected: row?.version,
  };
}

/** Release capacity only after Runpod attests that the paid work has stopped. */
export async function releaseEndpointClaim(store: Store, identity: ProviderSubmissionIdentity) {
  const [pk, sk] = key(identity.endpointId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await store.get(pk, sk);
    if (!row) return;
    const active = claims(row.claims);
    const remaining = active.filter((claim) => claim.token !== identity.requestToken);
    if (remaining.length === active.length) return;
    try {
      await store.put({ ...row, version: row.version + 1, claims: remaining }, row.version);
      return;
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
    }
  }
  // A contended release can safely wait for its claim's expiry.
}

function claims(value: unknown): Claim[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((claim) =>
    typeof claim?.token === "string" && Number.isSafeInteger(claim.until)))
    throw new Error("EndpointAdmissionInvalid");
  return value;
}
