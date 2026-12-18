import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { z } from "zod";

// Only public data crosses the custody boundary. The provider owns the MPC quorum.
const compressedKey = z.string()
  .refine(key => /^0[23][0-9a-f]{64}$/.test(key) && secp256k1.utils.isValidPublicKey(hex.decode(key)), "Invalid compressed public key");

export const pqbPolicySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("mpc"), groupKey: compressedKey }).strict(),
  z.object({ kind: z.literal("native"), keys: z.tuple([compressedKey, compressedKey, compressedKey]) }).strict(),
]).superRefine((policy, ctx) => {
  if (policy.kind !== "native") return;
  const [a, b, c] = policy.keys;
  // Opposite points are controlled by the same secret holder.
  if (!(a < b && b < c) || new Set(policy.keys.map(key => key.slice(2))).size !== 3)
    ctx.addIssue({ code: "custom", message: "Expected three independent, sorted compressed public keys" });
});

export type PqbPolicy = z.infer<typeof pqbPolicySchema>;
