import { z } from "zod";
import { outpoint, sats, strayPaymentsSchema, txid } from "../src/lib/model";
import { JOB_STATUSES } from "../src/lib/withdrawal-machine";

// Checks of the service's answers before the SDK uses them. They check what the SDK reads; fields it
// doesn't read pass through, so a newer service can add some. A failed check throws, and nothing that
// depends on the answer runs.

const uuid = z.string().uuid();
const rate = z.number().finite().nonnegative();
const hexBytes = (max: number) => z.string().regex(/^(?:[0-9a-f]{2})+$/i).max(max);

export const configResponse = z.looseObject({
  network: z.string().optional(),
  operationsEnabled: z.boolean().optional(),
  exactSubmitEnabled: z.boolean().optional(),
  solverReleaseId: z.string().nullable().optional(),
  solverProtocol: z.literal("pqb-v1").nullable().optional(),
  ownerLimits: z
    .looseObject({
      allowlist: z.boolean(),
      allowlisted: z.boolean().nullable(),
      maxActiveJobs: z.number().int().positive().nullable(),
      maxGpuSeconds: z.number().int().positive().nullable(),
    })
    .nullable()
    .optional(),
  serviceFeeAddress: z.string().min(14).max(100).nullable().optional(),
});
export const ratesResponse = z.looseObject({
  slipstream_rate: rate,
  submit_fee_rate: rate,
  market_rate: rate.optional(),
  effective_rate: rate.optional(),
});
export const utxosResponse = z.looseObject({
  utxos: z.array(z.looseObject({ txid, vout: z.number().int().nonnegative(), value: sats })),
});
// A transaction is at most 4 MB of weight.
export const paymentInputResponse = z.looseObject({ previousTxHex: hexBytes(8000000) });
export const jobRecord = z.looseObject({
  id: uuid,
  vaultId: uuid,
  status: z.enum(JOB_STATUSES),
  manifestHash: z.string(),
  manifest: z.looseObject({}),
});
// The fields of a vault record the SDK reads. Records the service stored under earlier versions may lack
// newer fields, so this doesn't require every field publicVaultSchema has; the SDK checks a vault's script
// and public state against its construction before relying on them.
const vaultRecord = z.looseObject({
  id: uuid,
  config: z.enum(["A", "PQB"]),
  scriptHex: hexBytes(20000),
  scriptHash: txid,
  publicStateJson: z.string().max(60000),
  status: z.enum(["unfunded", "submitted", "confirmed", "spent"]),
  funding: outpoint.optional(),
});
export const jobResponse = z.looseObject({ job: jobRecord });
export const jobsResponse = z.looseObject({ jobs: z.array(jobRecord) });
export const vaultResponse = z.looseObject({ vault: vaultRecord });
export const vaultListResponse = z.looseObject({
  vaults: z.array(vaultRecord),
  resendable: z.array(uuid).optional(),
  noDeposit: z.array(uuid).optional(),
  strayPayments: z.array(strayPaymentsSchema).optional(),
  next: uuid.nullable().optional(),
});
export const fundingResponse = z.looseObject({
  vault: vaultRecord,
  status: z.looseObject({ confirmed: z.boolean(), confirmations: z.number().int().nonnegative().optional() }),
  strayPayments: strayPaymentsSchema.nullable().optional(),
  submission: z.string().optional(),
  previousTxHex: hexBytes(8000000),
});
export const resubmitResponse = z.looseObject({
  vault: vaultRecord,
  submission: z.enum(["submitted", "uncertain", "rejected"]),
  reason: z.string().optional(),
});
export const submitResponse = z.looseObject({ txid, status: z.string() });
export const signedWithdrawalsResponse = z.looseObject({
  required: z.boolean(),
  nextChange: z.number().int().nonnegative(),
});

/**
 * The answer, checked; otherwise an error naming the route. For a POST the service may already have acted,
 * so the error says to check its state.
 */
export function checked<S extends z.ZodType>(schema: S, value: unknown, route: string): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(`The service's answer to ${route} was not recognized, so the SDK didn't use it.` +
      (route.startsWith("POST ") ? " The request may have taken effect: check its state before repeating it." : ""));
  return parsed.data;
}
