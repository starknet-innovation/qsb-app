import { adoptPqb } from "../src/lib/pqb";

type PqbVaultFields = { config: "PQB"; scriptHex: string; scriptHash: string; publicStateJson: string };
const built = new Map<number, PqbVaultFields>();
/**
 * The public fields of a PQB vault the server registers, built from a public synthetic seed.
 * Each seed number gives another script and other one-time secrets. Test-only: no vault built
 * here holds funds.
 */
export function pqbVaultFields(seed = 1): PqbVaultFields {
  let fields = built.get(seed);
  if (!fields) {
    const g = adoptPqb(JSON.stringify({ config: "PQB", seed: seed.toString(16).padStart(64, "0") }));
    fields = { config: "PQB", scriptHex: g.scriptHex, scriptHash: g.scriptHash, publicStateJson: g.publicStateJson };
    built.set(seed, fields);
  }
  return fields;
}
