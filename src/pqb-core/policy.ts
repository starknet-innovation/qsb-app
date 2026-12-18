// QSB's external ECDSA gates for the PQB v1 construction. A group key specifies
// the MPC result only. Its quorum and key generation belong to the custodian.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import type { PqbPolicy } from '../lib/pqb-policy';
import { OP, pushData, pushNum } from './l1gen.js';
import { type Bytes, concat, equal, fromHex, hash160 } from './primitives.js';

// The local key is internal and never a public policy option.
type SigningGate = PqbPolicy | { kind: 'single'; groupKey: string };

/** The policy is parsed at the custody/service boundary. Check the actual
 *  script prefix too, including the depth guard (60 PQB items plus the gate). */
export function assertPolicyScript(script: Bytes, policy?: SigningGate): void {
  const native = policy?.kind === 'native';
  const gate = native
    ? concat(pushNum(2), ...policy.keys.map(key => pushData(fromHex(key))), pushNum(3), [OP.CHECKMULTISIGVERIFY])
    : concat([OP.DUP, OP.HASH160], pushData(policy ? hash160(fromHex(policy.groupKey)) : script.slice(7, 27)),
      [OP.EQUALVERIFY, OP.CHECKSIGVERIFY]);
  const prefix = concat([OP.DEPTH], pushNum(60 + (native ? 3 : 2)), [OP.EQUALVERIFY], gate);
  if (!equal(script.subarray(0, prefix.length), prefix)) throw new Error('PQB policy does not match the locking script');
}

/** Match signatures in script key order, consuming a different key for each. */
export function verifyPolicySignatures(policy: SigningGate, digest: Bytes, signatures: readonly string[]): void {
  const keys = policy.kind === 'native' ? policy.keys : [policy.groupKey];
  if (signatures.length !== (policy.kind === 'native' ? 2 : 1)) throw new Error('Wrong PQB co-signature count');
  let i = 0;
  for (const encoded of signatures) {
    const sig = fromHex(encoded);
    if (sig.at(-1) !== 1) throw new Error('PQB co-signatures require SIGHASH_ALL');
    while (i < keys.length && !secp256k1.verify(sig.subarray(0, -1), digest, fromHex(keys[i]),
      { format: 'der', prehash: false, lowS: true })) i++;
    if (i++ >= keys.length) throw new Error('Invalid or out-of-order PQB co-signature');
  }
}
