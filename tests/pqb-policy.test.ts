import { expect, it } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import ref from "./fixtures/pqb-reference-v1.json";
import { adoptPqb, generatePqb, pqbProblem, pqbSharesSecrets, validatePqbPublicState } from "../src/lib/pqb";
import { runPqbOperation } from "../src/lib/pqb-runtime";
import { pinFields } from "../src/pqb-core/spend";
import { withdrawalSchema } from "../src/lib/model";
import type { PqbPolicy } from "../src/lib/pqb-policy";

const [a, b, c, d] = [1, 2, 3, 4].map(n =>
  hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(n)))).sort();
const native: PqbPolicy = { kind: "native", keys: [a, b, c] };
const mpc: PqbPolicy = { kind: "mpc", groupKey: d };

it.each([native, mpc])("binds $kind to recovery, the locking script and every search stage", policy => {
  const fresh = generatePqb(policy);
  expect(adoptPqb(fresh.stateJson)).toEqual(fresh);
  expect(validatePqbPublicState(fresh.publicStateJson).policy).toEqual(policy);
  expect(fresh.publicStateJson).not.toContain(JSON.parse(fresh.stateJson).seed);
  expect(() => runPqbOperation("pqb_validate", [fresh.stateJson])).toThrow("SDK");
  const original = JSON.parse(fresh.publicStateJson);
  const changed = policy.kind === "mpc" ? { kind: "mpc", groupKey: a } : { kind: "native", keys: [a, b, d] };
  expect(() => validatePqbPublicState(JSON.stringify({ ...original, policy: changed }))).toThrow();
  if (policy.kind === "native")
    expect(() => validatePqbPublicState(JSON.stringify({ ...original, policy: undefined }))).toThrow();

  const sameSeed = adoptPqb(JSON.stringify({ ...JSON.parse(fresh.stateJson), policy: undefined }));
  expect(pqbSharesSecrets(fresh.publicStateJson, sameSeed.publicStateJson)).toBe(true);
  const [locktime, sequence] = pinFields(BigInt(ref.pinNonce));
  const prior = { locktime, sequence, round1: ref.priorSelection, round2: [] };
  for (const stage of [0, 1, 2]) {
    const problem = (json: string) => pqbProblem(json, withdrawalSchema.parse(ref.manifest), stage, prior);
    expect(problem(fresh.publicStateJson)).not.toBe(problem(sameSeed.publicStateJson));
  }
});

it("rejects malformed, duplicate, opposite, unsorted or secret-bearing keys and v0 policies", () => {
  const opposite = (a.startsWith("02") ? "03" : "02") + a.slice(2);
  for (const keys of [[a, b], [a, a, b], [a, b, opposite].sort(), [b, a, c], [a, b, "02" + "ff".repeat(32)]])
    expect(() => adoptPqb(JSON.stringify({ config: "PQB", seed: ref.seed, version: "v1",
      policy: { kind: "native", keys } }))).toThrow();
  for (const policy of [native, mpc]) {
    expect(() => adoptPqb(JSON.stringify({ config: "PQB", seed: ref.seed, policy }))).toThrow();
    expect(() => adoptPqb(JSON.stringify({ config: "PQB", seed: ref.seed, version: "v1",
      policy: { ...policy, share: ref.seed } }))).toThrow();
  }
});
