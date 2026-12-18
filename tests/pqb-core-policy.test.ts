import { describe, expect, it } from "vitest";
import { pqbPolicySchema, type PqbPolicy } from "../src/lib/pqb-policy";
import { buildLock } from "../src/pqb-core/lock";
import { assertPolicyScript, verifyPolicySignatures } from "../src/pqb-core/policy";
import { hex, pubkeyOf, toInt } from "../src/pqb-core/primitives";
import { assemble, cosigSign } from "../src/pqb-core/spend";
import { legacySighashAll, parseScript } from "../src/pqb-core/tx";

const secrets = new Map([1n, 2n, 3n].map(n => [hex(pubkeyOf(n)), n]));
const keys = [...secrets.keys()].sort();
const native = pqbPolicySchema.parse({ kind: "native", keys });
const mpc = pqbPolicySchema.parse({ kind: "mpc", groupKey: keys[0] });
const seed = new Uint8Array(32);

// Synthetic gate and stack tests only. These puzzle keys have not been ground.
function setup(policy?: PqbPolicy) {
  const lock = buildLock("PQB", seed, { policy });
  const funding = { txid: "11".repeat(32), vout: 1, amount: 20000 };
  const transaction = { version: 2, locktime: 0,
    vin: [{ ...funding, scriptSig: new Uint8Array(), sequence: 0xffffffff }],
    vout: [{ value: 10000n, script: Uint8Array.of(81) }] };
  const digest = legacySighashAll(transaction, 0, lock.script);
  const sign = (index: number) => hex(cosigSign(secrets.get(keys[index])!, toInt(digest)));
  const spend = (signatures: string[]) => assemble(lock, funding, [], { transaction, signatures });
  return { lock, sign, spend, digest };
}

describe("PQB v1 external gates", () => {
  it("checks the signing key and script even when no external policy is supplied", () => {
    const { lock, spend } = setup();
    expect(() => spend([])).toThrow("conflicting");
    const local = lock.detail.cosig!;
    local.d = 1n;
    const sign = () => assemble(lock, { txid: "11".repeat(32), vout: 1, amount: 20000 }, []);
    expect(() => sign()).toThrow("Invalid or out-of-order");
    local.pk = pubkeyOf(1n);
    expect(() => sign()).toThrow("locking script");
    lock.detail.cosig = null;
    expect(() => sign()).toThrow("missing PQB co-signer");
  });

  it("uses the external group key without deriving a local signing scalar", () => {
    const { lock, sign, spend } = setup(mpc);
    expect(lock.detail.cosig).toBeNull();
    expect(spend([sign(0)]).simError).toBeNull();
    expect(() => spend([sign(1)])).toThrow();
    expect(() => spend([])).toThrow();
    expect(() => assertPolicyScript(lock.script, native)).toThrow();
    expect(() => buildLock("PQB", seed, { policy: mpc, version: "v0" })).toThrow();
  });

  it("requires two signatures in key order and consumes the empty dummy", () => {
    const { lock, sign, spend, digest } = setup(native);
    const standard = buildLock("PQB", seed);
    expect(lock.detail.cosig).toBeNull();
    expect(lock.detail.ops).toBe(standard.detail.ops);
    expect(lock.detail.peak).toBeLessThanOrEqual(1000);
    expect(lock.script.length).toBeLessThanOrEqual(10000);
    expect(() => assertPolicyScript(lock.script)).toThrow();
    expect(() => assertPolicyScript(lock.script, mpc)).toThrow();
    const [a, b, c] = keys.map((_, i) => sign(i));
    for (const pair of [[a, b], [a, c], [b, c]]) {
      const out = spend(pair);
      expect(out.simError).toBeNull();
      expect(parseScript(out.scriptSig).slice(-3).map(([, , d]) => hex(d!))).toEqual(["", ...pair]);
    }
    for (const bad of [[a], [b, a], [a, a], [a, b, c], [a, b.slice(0, -2) + "81"]])
      expect(() => spend(bad)).toThrow();
    digest[0] ^= 1;
    expect(() => verifyPolicySignatures(native, digest, [a, b])).toThrow();
  });
});
