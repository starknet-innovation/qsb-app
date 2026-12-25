import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { PqbPolicy } from "@starknet-innovation/qsb-sdk";

/** The external quorum. `sign` gets a digest the custody manager has rebuilt and approved. */
export type Cosigners = { policy: PqbPolicy; sign(digest: Uint8Array): Promise<string[]> };

/** Low-S DER plus the SIGHASH_ALL byte, the encoding both policies need. */
const signature = (digest: Uint8Array, key: Uint8Array) =>
  hex.encode(secp256k1.sign(digest, key, { prehash: false, format: "der" })) + "01";

/** Bitcoin checks this quorum. Each key belongs on a separate device with its own operator. */
export function nativeQuorum(): Cosigners {
  const signers = [0, 1, 2].map(() => secp256k1.utils.randomSecretKey())
    .map(key => ({ key, pub: hex.encode(secp256k1.getPublicKey(key)) }))
    .sort((a, b) => a.pub < b.pub ? -1 : 1);
  return {
    policy: { kind: "native", keys: [signers[0].pub, signers[1].pub, signers[2].pub] },
    // Any two of three, in script key order. Here the second signer is unavailable.
    sign: async digest => [signers[0], signers[2]].map(({ key }) => signature(digest, key)),
  };
}

/** One local key stands in for the group. Replace `sign` with your threshold provider; no MPC runs here. */
export function mpcStandIn(): Cosigners {
  const key = secp256k1.utils.randomSecretKey();
  return {
    policy: { kind: "mpc", groupKey: hex.encode(secp256k1.getPublicKey(key)) },
    sign: async digest => [signature(digest, key)],
  };
}
