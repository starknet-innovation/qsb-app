import type { Context, Hono } from "hono";
import { Verifier } from "bip322-js";
import { z } from "zod";
import type { Withdrawal } from "../src/lib/model";
import { settingMessage, SIGNED_WITHDRAWAL_HEADER, withdrawalMessage } from "../src/lib/signed-withdrawals";
import { apiError, jsonBody } from "./api-errors";
import { Conflict, type AtomicWrite, type Row, type Store } from "./store";

/**
 * An owner can require a fresh wallet signature on every new withdrawal, so a session or API
 * key alone can't start one and reserve a vault's deposit. Off unless the owner switches it on,
 * and switching it either way takes a wallet signature too.
 */
const SK = "SETTINGS#SIGNED_WITHDRAWALS";
type OwnerEnv = { Variables: { owner: string } };
export const signatureParam = z.string().min(1).max(2000);
export const signedWithdrawalsRequest = z
  .object({ required: z.boolean(), change: z.number().int().min(0), signature: signatureParam })
  .strict();
/** The deployment's app origin, which the signed messages name; undefined until it is recorded. */
type Origin = () => Promise<string | undefined>;

const verify = (owner: string, message: string, signature: string) => {
  try {
    return Verifier.verifySignature(owner, message, signature, true);
  } catch {
    return false;
  }
};
const view = (row: Row | undefined) => ({ required: row?.required === true, nextChange: row ? row.version + 1 : 0 });
const noOrigin = (c: Context) =>
  apiError(c, 503, "app_origin_unavailable",
    "This deployment hasn't recorded its app origin, which signed withdrawals name. Try again shortly. Nothing was changed.");

export async function signedWithdrawalsSetting(store: Store, owner: string) {
  return view(await store.get(`OWNER#${owner}`, SK));
}

/**
 * Checks a new withdrawal against the owner's setting. Returns a refusal, or the write that fences
 * the job's creation on the setting as read: turning it on meanwhile fails the creation.
 */
export async function checkWithdrawalSignature(c: Context, store: Store, origin: Origin, owner: string, manifest: Withdrawal):
  Promise<{ refusal: Response } | { fence: AtomicWrite }> {
  const pk = `OWNER#${owner}`;
  const row = await store.get(pk, SK);
  const fence: AtomicWrite = row
    ? { row, expected: row.version, conditionOnly: true }
    // Nothing is written: a first change of the setting racing this creation fails the creation.
    : { row: { pk, sk: SK, version: 0 }, conditionOnly: true, absent: true };
  if (row?.required !== true) return { fence };
  const signature = c.req.header(SIGNED_WITHDRAWAL_HEADER);
  if (!signature)
    return { refusal: apiError(c, 403, "withdrawal_signature_required",
      `This owner requires a wallet signature on each new withdrawal. Send it in ${SIGNED_WITHDRAWAL_HEADER}. Nothing was created.`) };
  const at = await origin();
  if (!at) return { refusal: noOrigin(c) };
  if (signature.length > 2000 || !verify(owner, withdrawalMessage(at, owner, manifest), signature))
    return { refusal: apiError(c, 403, "withdrawal_signature_invalid",
      "The withdrawal signature isn't the owner's signature of this withdrawal. Nothing was created.") };
  return { fence };
}

export function installSignedWithdrawalRoutes(app: Hono<OwnerEnv>, store: Store, origin: Origin) {
  app.get("/api/account/signed-withdrawals", async (c) =>
    c.json(await signedWithdrawalsSetting(store, c.get("owner"))));
  app.post("/api/account/signed-withdrawals", async (c) => {
    const body = signedWithdrawalsRequest.parse(await jsonBody(c));
    const owner = c.get("owner"), pk = `OWNER#${owner}`;
    const row = await store.get(pk, SK);
    const next = row ? row.version + 1 : 0;
    if (body.change !== next)
      return apiError(c, 409, "setting_changed",
        `The setting's next change is ${next}. Read it again, sign that change and send it. Nothing was changed.`);
    const at = await origin();
    if (!at) return noOrigin(c);
    if (!verify(owner, settingMessage(at, owner, body.required, body.change), body.signature))
      return apiError(c, 403, "setting_signature_invalid",
        "The signature isn't the owner's signature of this change. Nothing was changed.");
    try {
      await store.put({ ...(row ?? { pk, sk: SK }), pk, sk: SK, version: next, required: body.required },
        row ? row.version : undefined);
    } catch (e) {
      if (e instanceof Conflict)
        return apiError(c, 409, "setting_changed", "The setting changed meanwhile. Read it again. Nothing was changed.");
      throw e;
    }
    return c.json(view({ pk, sk: SK, version: next, required: body.required }));
  });
}
