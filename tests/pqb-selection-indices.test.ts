// Every selection index of a PQB v1 (pick2) vault script, checked exhaustively: the spender
// supplies each round's index with no per-selection bound, so the script itself must force each
// selection to open a distinct table entry. See tests/support/selection-search.ts for the search,
// the forger it models and why its shortcuts are safe.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import mainnetV1 from "./fixtures/pqb-mainnet-v1.json";
import { pqbPolicySchema } from "../src/lib/pqb-policy";
import { scriptnumBytes, derSig } from "../src/pqb-core/l1gen";
import { buildLock, type Lock } from "../src/pqb-core/lock";
import { Bytes, concat, equal, fromHex, hash160, hex, pubkeyOf, toInt } from "../src/pqb-core/primitives";
import { assemble, cosigSign } from "../src/pqb-core/spend";
import { legacySighashAll, parseScript } from "../src/pqb-core/tx";
import { honestFetches, search, type SearchInput } from "./support/selection-search";

const pushes = (script: Bytes): Bytes[] =>
  parseScript(script).map(([, op, data]) =>
    data ?? (op >= 0x51 && op <= 0x60 ? scriptnumBytes(op - 0x50) : op === 0x4f ? Uint8Array.of(0x81) : new Uint8Array(0)));

// The mainnet withdrawal's scriptSig (one input).
function mainnetScriptSig(): Bytes {
  const raw = fromHex(mainnetV1.rawTxHex);
  let o = 4 + 1 + 36;
  let len = raw[o++];
  if (len === 0xfd) { len = raw[o] | (raw[o + 1] << 8); o += 2; }
  return raw.slice(o, o + len);
}

const secrets = new Map([1n, 2n, 3n].map((n) => [hex(pubkeyOf(n)), n]));
const keys = [...secrets.keys()].sort();

/** A generated v1 vault, its honest spend's scriptSig (synthetic: puzzles not ground) and the
 *  search input. */
function generated(policy?: "native" | "mpc", fill = 3) {
  const p = policy === "native" ? pqbPolicySchema.parse({ kind: "native", keys })
    : policy === "mpc" ? pqbPolicySchema.parse({ kind: "mpc", groupKey: keys[0] }) : undefined;
  const lock = buildLock("PQB", new Uint8Array(32).fill(fill), { policy: p, version: "v1" });
  const funding = { txid: "11".repeat(32), vout: 1, amount: 20000 };
  const transaction = { version: 2, locktime: 0,
    vin: [{ ...funding, scriptSig: new Uint8Array(), sequence: 0xffffffff }],
    vout: [{ value: 10000n, script: Uint8Array.of(81) }] };
  const digest = toInt(legacySighashAll(transaction, 0, lock.script));
  const sign = (i: number) => hex(cosigSign(secrets.get(keys[i])!, digest));
  const signatures = policy === "native" ? [sign(0), sign(1)] : policy === "mpc" ? [sign(0)] : undefined;
  const spend = assemble(lock, funding, [], { transaction, signatures });
  return { lock, scriptSig: spend.scriptSig, input: inputOf(lock, spend.scriptSig, policy === "mpc" ? hash160(fromHex(keys[0])) : undefined) };
}

function inputOf(lock: Lock, scriptSig: Bytes, groupKeyHash?: Bytes): SearchInput {
  const d = lock.detail;
  return {
    script: lock.script, W: d.W, comm: d.comm, dsig: d.dsig, tl: d.tl,
    menuComm: [d.menu!, ...d.rmenu].flatMap((m) => (m ? m.comm : [])),
    cosigH160: d.cosig?.h160 ?? groupKeyHash,
    fetches: honestFetches(lock.script, d.slots, scriptSig, d.dsig[0]),
  };
}

/** The confirmed mainnet v1 vault: its table, menus and gate read off its own script. */
function mainnetInput(): SearchInput {
  const script = fromHex(mainnetV1.vault.scriptHex);
  const tok = parseScript(script);
  const ts = tok.findIndex((t, k) => t[1] === 0x51 && tok[k + 1]?.[2]?.length === 9);
  const dsig: Bytes[] = [], comm: Bytes[] = [];
  for (let k = ts + 1; tok[k][2]?.length === 9 && tok[k + 1][2]?.length === 20; k += 2) {
    dsig.push(tok[k][2]!);
    comm.push(tok[k + 1][2]!);
  }
  const gate = tok.findIndex((t) => t[1] === 0xa9) + 1;
  const table = new Set(Array.from({ length: 2 * dsig.length }, (_, k) => ts + 1 + k));
  const menuComm = tok.filter((t, k) => t[2]?.length === 20 && !table.has(k) && k !== gate).map((t) => t[2]!);
  const layout = buildLock("PQB", new Uint8Array(32).fill(3), { version: "v1" }).detail;   // the same v1 single-signer layout
  expect([dsig.length, menuComm.length]).toEqual([109, 44]);
  return {
    script, W: layout.W, comm, dsig, tl: layout.tl, menuComm, cosigH160: tok[gate][2]!,
    fetches: honestFetches(script, layout.slots, mainnetScriptSig(), dsig[0]),
  };
}

function expectSound(input: SearchInput, probe = false) {
  // probe: also explore a sample of the states the two early-ending rules cut, without them
  const out = search(input, probe ? { probe: { every: 2000, cap: 5000 } } : {});
  if (probe) {
    // a probe that hits its cap or an access the search refuses decides nothing; the rest finish
    expect(out.probes!.sampled).toBeGreaterThan(0);
    expect(out.probes!.exhausted).toBeGreaterThan(0);
    expect(out.probes!.accepted).toBe(0);
  }
  expect(out.unsupported).toEqual([]);
  expect(out.violations).toEqual([]);
  // the honest spend (in its classes) is accepted, so the model is not just refusing everything
  expect(out.genuineAccepts).toBeGreaterThan(0);
  // every selection's and every menu's index was tried
  const labels = [...out.indexValues.keys()];
  expect(labels.filter((l) => l.startsWith("sel")).length).toBe(17);
  expect(labels.filter((l) => l.startsWith("min@")).length).toBe(3);
}

describe("PQB v1 selection indices", () => {
  it("no index passes a round without opening distinct table entries (single signer)", () => {
    expectSound(generated().input, true);
  }, 120_000);

  it("no index passes a round without opening distinct table entries (native 2-of-3)", () => {
    expectSound(generated("native", 5).input);
  }, 120_000);

  it("no index passes a round without opening distinct table entries (MPC group key)", () => {
    expectSound(generated("mpc", 7).input);
  }, 120_000);

  it("no index passes a round without opening distinct table entries (the mainnet v1 vault)", () => {
    expectSound(mainnetInput());
  }, 120_000);

  it("finds the double opening when the item under the table parses as a signature", () => {
    // The generator screens this case out (derScreen): a DER-shaped sentinel would let C_0 be
    // opened twice. Planting one shows the search can find a way through when one exists.
    const { lock, input } = generated();
    const tok = parseScript(lock.script);
    const ts = tok.findIndex((t, k) => tok[k + 1]?.[2] !== null && tok[k + 1]?.[2] !== undefined && equal(tok[k + 1][2]!, input.dsig[0]));
    const [pc, , , len] = tok[ts];
    const der = derSig(3n, 5n);
    const script = concat(lock.script.slice(0, pc), [der.length], der, lock.script.slice(pc + len));
    const out = search({ ...input, script }, { stopOnViolation: true });
    expect(out.violations.length).toBe(1);
    expect(out.violations[0].trace.filter((x) => /^sel\d+:C_0\//.test(x))).toEqual(
      [expect.stringMatching(/C_0\/D_0$/), expect.stringMatching(/C_0\/TSENT$/)]);
  }, 120_000);

  // Bitcoin Core's own interpreter on crafted witnesses: the honest spend, then each selection
  // and menu index in turn at every value from -2 to 320 (past the deepest stack, about 305) and
  // four other encodings. Build the runner with consensus/build-eval-trace.mjs.
  const runner = process.env.QSB_TEST_EVAL_TRACE;
  it.skipIf(!runner)("Core's interpreter agrees with the search on every single index change", () => {
    const { lock, scriptSig, input } = generated();
    const slots = lock.detail.slots;
    // Signatures go to an oracle in the runner; the puzzle keys are borrowed from the mainnet
    // withdrawal, whose SHA-256 parse as DER (the puzzle depends on the key alone).
    const fixture = pushes(mainnetScriptSig());
    const honest = pushes(scriptSig);
    for (const name of ["kn0", "kn1", "knpin"]) honest[slots.indexOf(name)] = fixture[slots.indexOf(name)];
    const cases: { name: string; value: string; stack: Bytes[] }[] = [{ name: "", value: "honest", stack: honest }];
    const indexSlots = slots.filter((s) => /^(i\d|midx|menu_idx)/.test(s));
    for (const name of indexSlots) {
      const k = slots.indexOf(name);
      const values: [string, Bytes][] = [];
      for (let v = -2; v <= 320; v++) values.push([String(v), scriptnumBytes(v)]);
      values.push(["0x00", Uint8Array.of(0)], ["0x80", Uint8Array.of(0x80)], ["5 bytes", new Uint8Array(5)],
        ["honest, padded", concat(honest[k], [0])]);
      for (const [value, b] of values) {
        const stack = honest.slice();
        stack[k] = b;
        cases.push({ name, value, stack });
      }
    }
    const lines = cases.map((c) => [hex(lock.script), ...c.stack.map((b) => (b.length ? hex(b) : "-"))].join(" "));
    const core = execFileSync(runner!, { input: lines.join("\n") + "\n", maxBuffer: 1 << 28 }).toString().trim().split("\n");
    expect(core.length).toBe(cases.length);
    expect(core[0]).toBe("OK 1");
    const accepted = new Map<string, string[]>();
    cases.forEach((c, n) => {
      const mine = search(input, { initial: c.stack });
      expect(mine.unsupported).toEqual([]);
      const verdict = mine.genuineAccepts + mine.violations.length > 0 ? "OK"
        : [...mine.failures.keys()].some((f) => f.startsWith("end:")) ? "ERR end"
          : `ERR ${Math.max(...[...mine.failures.keys()].map((f) => Number(f.split(":")[0])))}`;
      // "OK 0": the script ran to its end with a false top, a rejection at the end
      const theirs = core[n] === "OK 1" ? "OK" : core[n] === "OK 0" ? "ERR end" : core[n].split(" ").slice(0, 2).join(" ");
      expect(`${c.name}=${c.value}: ${verdict}`).toBe(`${c.name}=${c.value}: ${theirs}`);
      if (theirs === "OK" && c.name) accepted.set(c.name, [...(accepted.get(c.name) ?? []), c.value]);
    });
    // a selection index passes only at its honest value; a menu index is clamped to its menu
    const honestValue = (name: string) => String(toInt(Uint8Array.from(honest[slots.indexOf(name)]).reverse()));
    for (const name of indexSlots.filter((s) => /^i\d/.test(s)))
      expect(accepted.get(name)).toEqual([honestValue(name), "honest, padded"]);
    for (const name of indexSlots.filter((s) => !/^i\d/.test(s)))
      expect(accepted.get(name)!.length).toBeGreaterThan(0);
  }, 300_000);
});
