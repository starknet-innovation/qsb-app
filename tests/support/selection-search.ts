// Exhaustive search over the selection indices of a PQB v1 (pick2) locking script.
//
// The question (upstream construction v1, l1gen "depth guard: no per-selection clamp"): can a
// spender pass a hash round with an index that does not open a distinct table entry? The search
// runs the script's own bytes on a symbolic stack. The spender's initial stack is free: every
// item is a variable the spender picks. Each index read from that stack is tried at every value
// the stack depth allows, for every selection and every menu. A branch ends when the script
// fails for every choice of the remaining items, or when the script accepts.
//
// The spender is given more power than any real one, so a "fails" verdict is safe:
// - every signature check passes whenever the signature is well formed and the key is a valid
//   point (ECDSA is assumed broken, and the puzzle keys are assumed found);
// - a hash output may be chosen to parse as a strict DER signature (counted as a grind);
// - the spender knows the preimage of every table commitment, so any table entry can be opened.
// What it is not given: a hash preimage of any other script constant, or a constant that is not
// a strict DER signature passing as one.
//
// A selection is genuine when its OP_PICK copies a table commitment C_j whose dummy signature
// D_j sits directly under it, and its OP_ROLL then takes that D_j. The search fails if any
// accepted path holds a selection that is not genuine.
//
// At each selection, table entries that are alike are explored once, by the item under them: an
// intact pair (C_0's apart, since only under C_0 does the sentinel lie once its D is gone), a lone
// commitment over a commitment, over an unpaired dummy signature, over the sentinel or over the
// items below the table, a dummy signature, the sentinel. Every D_j has the same properties here
// (9-byte strict DER, not a key, not a number) and so does every C_j (20 bytes, not strict DER:
// the generator's der_screen), so the choice inside a class changes no outcome. States are merged
// only when the table's exact shape matches. The search refuses ('unsupported') any path on which an operation other than a
// selection reaches into the table, because the class argument would not cover it.
//
// Two rules end a branch before the script does, each argued where it is defined and each
// failing only when every continuation fails: zoneCheck (an item above the table that must end
// as a signature at the round's multisig and cannot be one) and fetchCheck (a fixed-depth fetch
// of a key, signature or index that must read a script constant on every continuation). opts.probe samples
// states they end and explores them again without them; the test runs it.
import { isStrictDer } from '../../src/pqb-core/l1gen';
import { Bytes, equal, hash160, hash256, hex, liftX, P, ripemd160, sha1, sha256 } from '../../src/pqb-core/primitives';
import { parseScript, Token } from '../../src/pqb-core/tx';
import { Item as SimItem, Sim } from '../../src/pqb-core/sim';

const OPS = {
  DEPTH: 0x74, DROP: 0x75, TWODROP: 0x6d, TWODUP: 0x6e, DUP: 0x76, OVER: 0x78, PICK: 0x79,
  ROLL: 0x7a, SWAP: 0x7c, TUCK: 0x7d, SIZE: 0x82, EQUAL: 0x87, EQUALVERIFY: 0x88, VERIFY: 0x69,
  MIN: 0xa3, RIPEMD160: 0xa6, SHA1: 0xa7, SHA256: 0xa8, HASH160: 0xa9, HASH256: 0xaa,
  CHECKSIG: 0xac, CHECKSIGVERIFY: 0xad, CHECKMULTISIG: 0xae, CHECKMULTISIGVERIFY: 0xaf,
} as const;
const HASH_LEN: Record<number, number> = { 0xa6: 20, 0xa7: 20, 0xa8: 32, 0xa9: 20, 0xaa: 32 };

/** What a known constant is, for the class argument and for the preimage rule. */
type Tag =
  | { t: 'TS'; detached?: boolean }
  | { t: 'C'; j: number; detached: boolean }
  | { t: 'D'; j: number; detached: boolean }
  | { t: 'MC' }
  | { t: 'other' };

type Item =
  | { k: 'c'; b: Bytes; tag: Tag }
  | { k: 'w'; id: number }
  | { k: 'h'; ops: number[]; base: number }   // hash chain over the spender's item `base`
  | { k: 'z'; id: number };                   // OP_SIZE of the spender's item `id`

type Role =
  | { r: 'num'; v: number } | { r: 'sig' } | { r: 'pk' } | { r: 'empty' } | { r: 'size'; n: number }
  | { r: 'hash'; n: number } | { r: 'secret' } | { r: 'menusig' };

/** A fixed-depth OP_ROLL of a witness slot, as the honest spend runs it. */
export interface Fetch {
  /** token index of the OP_ROLL */
  i: number;
  role: 'index' | 'pre' | 'key' | 'sig';
  /** a menu index (clamped by OP_MIN): it may read the pinning stage's false as 0 */
  menu: boolean;
  /** how many witness items sit above the fetched one, below the table, in the honest spend */
  above: number;
}

interface Selection { a: number; pickPc: number; rollPc: number }

export interface SearchInput {
  script: Bytes;
  /** Number of items the depth guard requires. */
  W: number;
  comm: Bytes[];
  dsig: Bytes[];
  menuComm: Bytes[];
  /** The honest spend's fixed-depth fetches (see honestFetches). */
  fetches: Fetch[];
  /** Selections per round (t_list). */
  tl: number[];
  /** HASH160 of the co-signature key (single-signer gate): its preimage, the key, is public. */
  cosigH160?: Bytes;
}

export interface Outcome {
  /** Branches that ended in a script failure, by the opcode position and reason. */
  failures: Map<string, number>;
  /** Accepted paths in which every selection is genuine (the honest spend, up to classes). */
  genuineAccepts: number;
  /** Accepted paths with a selection that is not genuine. Must stay empty. */
  violations: { trace: string[]; grinds: number }[];
  /** Paths the class argument does not cover. Must stay empty. */
  unsupported: string[];
  states: number;
  /** Index values tried, per selection label. */
  indexValues: Map<string, number>;
  /** Pruned states re-explored without the pruning rules (opts.probe). */
  probes?: { sampled: number; exhausted: number; accepted: number; unsupported: string[] };
}

class Fail extends Error {}

interface State {
  i: number;                       // token index
  st: Item[];
  roles: Map<number, Role[]>;
  grinds: number;
  violated: boolean;
  trace: string[];
  pick: { item: Item; pos: number; sel: Selection } | null;
  /** items a selection's OP_ROLL took from below the table (the spender's own items) */
  k: number;
  /** fixed-depth fetches that read a script constant from below the table */
  c: number;
}

const clone = (s: State): State => ({
  i: s.i, st: [...s.st], roles: new Map([...s.roles].map(([k, v]) => [k, [...v]])), grinds: s.grinds,
  violated: s.violated, trace: [...s.trace], pick: s.pick, k: s.k, c: s.c,
});

function scriptNum(b: Bytes): number {
  if (b.length > 4) throw new Fail('scriptnum overflow');
  if (b.length === 0) return 0;
  let v = 0;
  for (let i = b.length - 1; i >= 0; i--) v = v * 256 + b[i];
  if (b[b.length - 1] & 0x80) v = -(v - 0x80 * 2 ** (8 * (b.length - 1)));
  return v;
}

function numBytes(v: number): Bytes {
  if (v === 0) return new Uint8Array(0);
  const neg = v < 0;
  let a = Math.abs(v);
  const out: number[] = [];
  while (a > 0) { out.push(a & 0xff); a = Math.floor(a / 256); }
  if (out[out.length - 1] & 0x80) out.push(neg ? 0x80 : 0);
  else if (neg) out[out.length - 1] |= 0x80;
  return Uint8Array.from(out);
}

const castToBool = (b: Bytes) => {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return !(i === b.length - 1 && b[i] === 0x80);
  return false;
};

/** CPubKey::IsFullyValid, as far as it matters here: a point on the curve, in any encoding. */
function validPubkey(b: Bytes): boolean {
  const x = (o: number) => BigInt('0x' + hex(b.slice(o, o + 32)));
  if (b.length === 33 && (b[0] === 2 || b[0] === 3)) return liftX(x(1)) !== null && x(1) < P;
  if (b.length === 65 && (b[0] === 4 || b[0] === 6 || b[0] === 7)) {
    const X = x(1), Y = x(33);
    if (X >= P || Y >= P) return false;
    if (((Y * Y - (X * X * X + 7n)) % P + P) % P !== 0n) return false;
    return b[0] === 4 || (b[0] === 6) === (Y % 2n === 0n);
  }
  return false;
}

function applyHash(op: number, b: Bytes): Bytes {
  switch (op) {
    case 0xa6: return ripemd160(b);
    case 0xa7: return sha1(b);
    case 0xa8: return sha256(b);
    case 0xa9: return hash160(b);
    default: return hash256(b);
  }
}

/** Lengths a role allows; null means any. */
function roleLengths(role: Role): number[] | null {
  switch (role.r) {
    case 'num': { const m = numBytes(role.v).length; return [0, 1, 2, 3, 4].filter((n) => n >= m && (n > 0 || role.v === 0)); }
    case 'sig': return Array.from({ length: 65 }, (_, k) => k + 9);
    case 'pk': return [33, 65];
    case 'empty': return [0];
    case 'size': return [role.n];
    case 'hash': return [role.n];
    case 'secret': return [20, 32];
    case 'menusig': return null;
  }
}

/** Adds a role to the spender's item; false when no byte string can hold all its roles. */
function addRole(s: State, id: number, role: Role): boolean {
  const rs = s.roles.get(id) ?? [];
  const all = [...rs, role];
  let lens: Set<number> | null = null;
  for (const x of all) {
    const l = roleLengths(x);
    if (l === null) continue;
    lens = lens === null ? new Set(l) : new Set(l.filter((n) => lens!.has(n)));
  }
  if (lens !== null && lens.size === 0) return false;
  const has = (r: Role['r']) => all.some((x) => x.r === r);
  const nums = new Set(all.filter((x) => x.r === 'num').map((x) => (x as { v: number }).v));
  if (nums.size > 1) return false;
  // a 33- or 65-byte string can be a valid key and strict DER at once, so pk and sig may meet
  if (has('pk') && (has('menusig') || has('hash') || has('secret'))) return false;
  if (has('num') && (has('sig') || has('menusig') || has('pk') || has('hash') || has('secret'))) return false;
  if (has('empty') && !(nums.size === 0 || nums.has(0))) return false;
  if (has('menusig') && (has('hash') || has('secret'))) return false;
  // A hash output (or a table secret) that must also be a strict DER signature: a grind.
  if (has('sig') && (has('hash') || has('secret')) && !rs.some((x) => x.r === 'sig')) s.grinds++;
  s.roles.set(id, all);
  return true;
}

const describe = (x: Item): string => {
  switch (x.k) {
    case 'c': return x.tag.t === 'other' || x.tag.t === 'MC' ? `const(${hex(x.b).slice(0, 12) || 'empty'})`
      : x.tag.t === 'TS' ? `TSENT${x.tag.detached ? '*' : ''}` : `${x.tag.t}_${x.tag.j}${x.tag.detached ? '*' : ''}`;
    case 'w': return `w${x.id}`;
    case 'h': return `h(${x.ops.map((o) => o.toString(16)).join('.')};w${x.base})`;
    case 'z': return `size(w${x.id})`;
  }
};

function findSelections(tok: Token[]): Selection[] {
  const out: Selection[] = [];
  for (let i = 0; i < tok.length; i++) {
    if (tok[i][1] !== OPS.PICK) continue;
    let q = i + 1;
    while (tok[q][1] !== OPS.EQUALVERIFY) q++;
    if (tok[q + 1][1] !== OPS.ROLL) throw new Error('pick2 layout: no OP_ROLL after the opening check');
    out.push({ a: out.length, pickPc: i, rollPc: q + 1 });
  }
  return out;
}

export function search(inp: SearchInput, opts: {
    /** Concrete replay: start from these exact items, without the pruning rules. */
    initial?: Bytes[];
    /** Stop at the first accepted path with a selection that is not genuine. */
    stopOnViolation?: boolean;
    /** Re-explore every `every`-th pruned state without pruning, up to `cap` states each. */
    probe?: { every: number; cap: number };
  } = {}): Outcome {
  const tok = parseScript(inp.script);
  const sels = findSelections(tok);
  const selAtPick = new Map(sels.map((s) => [s.pickPc, s]));
  const selRolls = new Set(sels.map((s) => s.rollPc));
  const commIdx = new Map(inp.comm.map((c, j) => [hex(c), j]));
  const dsigIdx = new Map(inp.dsig.map((d, j) => [hex(d), j]));
  const menuSet = new Set(inp.menuComm.map(hex));
  // The class argument rests on these: every D_j is a 9-byte strict DER signature, no C_j is.
  for (const d of inp.dsig) if (d.length !== 9 || !isStrictDer(d)) throw new Error('dummy signature class');
  for (const c of inp.comm) if (c.length !== 20 || isStrictDer(c)) throw new Error('commitment class');
  // and fetchCheck on this: no menu commitment is a strict DER signature
  for (const m of inp.menuComm) if (m.length !== 20 || isStrictDer(m)) throw new Error('menu commitment class');

  const newOutcome = (): Outcome => ({
    failures: new Map(), genuineAccepts: 0, violations: [], unsupported: [], states: 0,
    indexValues: new Map(),
  });
  const result = newOutcome();
  // the search's working set; swapped out while a pruned state is probed without pruning
  let out = result;
  let seen = new Set<string>();
  let pruneOn = !opts.initial;
  const probes: State[] = [];
  let pruneHits = 0;
  // A safety stop; the v1 searches end far below it.
  const maxStates = 5_000_000;

  const tagOf = (b: Bytes): Tag => {
    const h = hex(b);
    if (commIdx.has(h)) return { t: 'C', j: commIdx.get(h)!, detached: false };
    if (dsigIdx.has(h)) return { t: 'D', j: dsigIdx.get(h)!, detached: false };
    if (menuSet.has(h)) return { t: 'MC' };
    return { t: 'other' };
  };

  // The table region: TSENT and the run of attached table items above it.
  const attached = (x: Item) => x.k === 'c' && (x.tag.t === 'TS' || x.tag.t === 'C' || x.tag.t === 'D') && !x.tag.detached;
  // The table region: the run of attached table items (TSENT at its bottom until a selection
  // takes it away).
  const tableRegion = (st: Item[]): [number, number] | null => {
    const b = st.findIndex(attached);
    if (b < 0) return null;
    let e = b + 1;
    while (e < st.length && attached(st[e]) && (st[e] as { tag: Tag }).tag.t !== 'TS') e++;
    return [b, e];
  };
  const inTable = (st: Item[], pos: number) => {
    const r = tableRegion(st);
    return r !== null && pos >= r[0] && pos < r[1];
  };
  const detach = (x: Item): Item =>
    x.k === 'c' && (x.tag.t === 'C' || x.tag.t === 'D' || x.tag.t === 'TS') ? { ...x, tag: { ...x.tag, detached: true } } : x;

  const fail = (s: State, why: string) => {
    // the failing opcode is the one just stepped over (its token index), or the script's end
    const key = `${why === 'final stack false' || why === 'final checkmultisig' ? 'end' : s.i - 1}:${why}`;
    out.failures.set(key, (out.failures.get(key) ?? 0) + 1);
  };

  const keyOf = (s: State): string => {
    const ids = new Map<number, number>();
    const cid = (id: number) => { if (!ids.has(id)) ids.set(id, ids.size); return ids.get(id)!; };
    const roleKey = (id: number) => (s.roles.get(id) ?? []).map((r) => JSON.stringify(r)).sort().join(',');
    const reg = tableRegion(s.st);
    const parts: string[] = [];
    for (let p = 0; p < s.st.length; p++) {
      if (reg && p === reg[0]) {
        // the region's exact shape: which entries are intact pairs, lone commitments, lone
        // dummy signatures, and where TSENT and C_0 are (entries of one shape are alike)
        let shape = '';
        for (let q = reg[0]; q < reg[1]; q++) {
          const x = (s.st[q] as { tag: Tag }).tag;
          if (x.t === 'TS') shape += 'T';
          else if (x.t === 'C') {
            const b = q > reg[0] ? (s.st[q - 1] as { tag: Tag }).tag : null;
            const pair = b !== null && b.t === 'D' && (b as { j: number }).j === x.j;
            shape += (pair ? 'P' : 'c') + (x.j === 0 ? '0' : '');
          } else {
            const a = q + 1 < reg[1] ? (s.st[q + 1] as { tag: Tag }).tag : null;
            if (!(a !== null && a.t === 'C' && (a as { j: number }).j === (x as { j: number }).j)) shape += 'd';
          }
        }
        parts.push(`T[${shape}]`);
        p = reg[1] - 1;
        continue;
      }
      const x = s.st[p];
      if (x.k === 'c') parts.push(x.tag.t === 'C' || x.tag.t === 'D' ? x.tag.t + (x.tag.detached ? '*' : '')
        : x.tag.t === 'MC' ? 'MC' : x.tag.t === 'TS' ? 'TS*' : hex(x.b));
      else if (x.k === 'w') {
        parts.push(`w${cid(x.id)}[${roleKey(x.id)}]`);
      } else if (x.k === 'h') parts.push(`h${x.ops.join('.')}:${cid(x.base)}[${roleKey(x.base)}]`);
      else parts.push(`z${cid(x.id)}[${roleKey(x.id)}]`);
    }
    return `${s.i}|${s.violated ? 1 : 0}|${s.k - s.c}|${s.pick ? s.pick.pos + ':' + describe(s.pick.item) : ''}|${parts.join(' ')}`;
  };

  const pop = (s: State): Item => {
    const v = s.st.pop();
    if (!v) throw new Fail('stack underflow');
    return v;
  };

  /** Equality of two items: false if impossible; may add roles. */
  const canEqual = (s: State, a: Item, b: Item): boolean => {
    if (a.k === 'c' && b.k === 'c') return equal(a.b, b.b);
    if (a.k === 'w' || b.k === 'w') {
      const [w, o] = a.k === 'w' ? [a, b] : [b as Item & { k: 'w' }, a];
      if (o.k === 'c') {
        // the spender's item must hold these exact bytes
        const len = o.b.length;
        const ok = addRole(s, w.id, { r: 'size', n: len });
        if (!ok) return false;
        const rs = s.roles.get(w.id)!;
        for (const r of rs) {
          if (r.r === 'num' && !(len <= 4 && scriptNum(o.b) === r.v)) return false;
          if (r.r === 'sig' && !isStrictDer(o.b)) return false;
          if (r.r === 'pk' && !validPubkey(o.b)) return false;
        }
        return true;
      }
      if (o.k === 'h') return addRole(s, w.id, { r: 'hash', n: HASH_LEN[o.ops[o.ops.length - 1]] });
      return true;                 // two free items, or a free item and a size: the spender picks
    }
    if (a.k === 'h' && b.k === 'h') return HASH_LEN[a.ops[a.ops.length - 1]] === HASH_LEN[b.ops[b.ops.length - 1]];
    if (a.k === 'h' || b.k === 'h') {
      const [h, o] = a.k === 'h' ? [a, b] : [b as Item & { k: 'h' }, a];
      const last = h.ops[h.ops.length - 1];
      if (o.k === 'c') {
        const ht = o.tag;
        // a preimage the spender may know: a table commitment through the rung hashes, or a
        // menu commitment through SHA-1
        if (ht.t === 'C' && (last === 0xa6 || last === 0xa9)) return h.ops.length > 1 || addRole(s, h.base, { r: 'secret' });
        if (ht.t === 'MC' && h.ops.length === 1 && last === 0xa7) return addRole(s, h.base, { r: 'menusig' });
        if (inp.cosigH160 && equal(o.b, inp.cosigH160) && h.ops.length === 1 && last === 0xa9)
          return addRole(s, h.base, { r: 'pk' });
        return false;
      }
      if (o.k === 'z') return false;  // a size is at most 520, a hash output is 20 or 32 bytes
    }
    if (a.k === 'z' && b.k === 'c') return b.b.length <= 4 && addRole(s, a.id, { r: 'size', n: scriptNum(b.b) });
    if (b.k === 'z' && a.k === 'c') return a.b.length <= 4 && addRole(s, b.id, { r: 'size', n: scriptNum(a.b) });
    return true;
  };

  /** A signature that must verify (non-empty, strict DER). */
  const mustSig = (s: State, x: Item): boolean => {
    if (x.k === 'c') return isStrictDer(x.b);
    if (x.k === 'w') return addRole(s, x.id, { r: 'sig' });
    if (x.k === 'h') { s.grinds++; return true; }   // a hash output that parses as DER: grind
    return false;
  };
  const mustKey = (s: State, x: Item): boolean => {
    if (x.k === 'c') return validPubkey(x.b);
    if (x.k === 'w') return addRole(s, x.id, { r: 'pk' });
    return false;
  };
  /** Encoding check only (a failed signature is fine): empty or strict DER. */
  const sigEncodingOk = (x: Item): boolean => x.k !== 'c' || x.b.length === 0 || isStrictDer(x.b);

  const asNumber = (s: State, x: Item): number | 'free' => {
    if (x.k === 'c') return scriptNum(x.b);
    if (x.k === 'w') {
      const n = (s.roles.get(x.id) ?? []).find((r) => r.r === 'num') as { v: number } | undefined;
      return n ? n.v : 'free';
    }
    if (x.k === 'h') throw new Fail('scriptnum overflow (hash)');
    return 'free';                // a size: the spender picks the item's length
  };

  // Round of each selection, and how many selections of its round follow it.
  const roundOf: number[] = [];
  const remAfter: number[] = [];
  inp.tl.forEach((t, r) => { for (let a = 0; a < t; a++) { roundOf.push(r); remAfter.push(t - 1 - a); } });
  if (roundOf.length !== sels.length) throw new Error('selection count does not match t_list');

  /** Items above the table never leave it during a round except by the menu OP_ROLL (one item),
   *  and each later selection moves at most one item past them. So an item ranked rho from the
   *  top, with s selections left, ends in the round's signature range when rho + s <= t - 1:
   *  there it must be a strict DER signature, unless it is the one item the menu takes. */
  const zoneCheck = (t: State, a: number) => {
    const reg = tableRegion(t.st);
    if (!reg) return;
    const tr = inp.tl[roundOf[a]], srem = remAfter[a];
    const A = t.st.slice(reg[1]);
    let bad = 0;
    for (let k = A.length - 1; k >= 0; k--) {
      const rank = A.length - 1 - k;
      if (rank + srem > tr - 1) break;
      const x = A[k];
      const sigOk = x.k === 'h' || (x.k === 'c' && isStrictDer(x.b)) ||
        (x.k === 'w' && addRole(clone(t), x.id, { r: 'sig' }));
      if (sigOk) continue;
      const menuOk = x.k === 'w' || (x.k === 'c' && x.tag.t === 'MC');
      if (!menuOk || ++bad >= 2) throw new Fail(`zone: ${describe(x)} must be a signature at the round's multisig`);
    }
  };

  /** Below the table sit the spender's items, then the script constants the pinning stage leaves
   *  (its false and the unused menu commitments). Heights do not depend on the path, so a
   *  fixed-depth fetch reads a fixed position. Items leave the region under the table only by
   *  OP_ROLL (fetches, and selections that take an item from below the table), never enter it, and
   *  the constants stay on top of the spender's items. So what a fetch reads depends only on how
   *  many items left the region before it, not which: with delta = k - c (k: spender's items
   *  selections took from below, c: constants fetches read), the fetch whose honest item has
   *  `above` spender's items over it reads a spender's item while delta <= above, the constant
   *  q = delta - above - 1 places up from the lowest constant while q < consts, and the
   *  table past that.
   *
   *  The false is pushed before the menu commitments and nothing enters under it, so it is the
   *  lowest constant until it is used up. The check plays every continuation by these counts and
   *  whether the false is still there (fq 0, else -1): at each selection still to run the forger
   *  may take nothing, a spender's item (delta + 1) or a menu commitment (consts - 1). What a selection takes ends in its round's signature range (see
   *  zoneCheck), where only the one item the menu takes may be other than a signature, and only a
   *  menu commitment: so never the false, and at most one constant a round. A fetch that reads a spender's item passes. One that reads a constant uses it up
   *  (delta - 1, consts - 1) and passes if it is a preimage (whatever its hash) or an index
   *  reading the false as 0. Any other constant read fails: the false is empty, so no valid key,
   *  and an empty signature fails the round's M-of-M multisig; the others are SHA-1 menu
   *  commitments (20 bytes, not DER, checked above), so no valid key, signature or index. A continuation that
   *  reaches the table or runs past the last fetch is undecided. The branch ends only if every
   *  continuation fails. */
  type Ev = { pc: number; f?: Fetch; r?: number };
  const events: Ev[] = [...inp.fetches.map((f) => ({ pc: f.i, f })), ...sels.map((q, a) => ({ pc: q.rollPc, r: roundOf[a] }))]
    .sort((x, y) => x.pc - y.pc);
  const fetchCheck = (t: State) => {
    const ts = tableRegion(t.st)?.[0];
    if (ts === undefined) return;
    const below = t.st.slice(0, ts).filter((x) => x.k === 'c') as (Item & { k: 'c' })[];
    // v1 (no_msent): the pinning stage leaves only its false and SHA-1 menu commitments here
    if (!below.every((x) => x.b.length === 0 || x.tag.t === 'MC'))
      throw new Error('unsupported: a constant below the table other than the false or a menu commitment');
    const memo = new Map<string, Fetch | null>();
    // the fetch at which every continuation from event e fails, or null if one may not
    // mr: the round whose selections took a menu commitment (the round under way assumed none)
    const allFail = (e: number, delta: number, consts: number, fq: number, mr: number): Fetch | null => {
      for (; e < events.length; e++) {
        const ev = events[e];
        if (ev.pc < t.i) continue;
        const f = ev.f;
        if (!f) {
          const key = `${e},${delta},${consts},${fq},${mr}`;
          if (memo.has(key)) return memo.get(key)!;
          // nothing, a spender's item, a menu commitment (one over the false)
          const r = allFail(e + 1, delta, consts, fq, mr);
          const v = r && allFail(e + 1, delta + 1, consts, fq, mr)
            && (mr === ev.r || consts - 1 <= fq || allFail(e + 1, delta, consts - 1, fq, ev.r!)) ? r : null;
          memo.set(key, v);
          return v;
        }
        const q = delta - f.above - 1;
        if (q < 0) continue;
        if (q >= consts) return null;
        const pass = f.role === 'pre' || (f.role === 'index' && q === fq);
        if (!pass) return f;
        delta--; consts--;
        if (q === fq) fq = -1;
      }
      return null;
    };
    const fq = below.findIndex((x) => x.b.length === 0);
    if (fq > 0 || below.slice(fq + 1).some((x) => x.b.length === 0))
      throw new Error('unsupported: the false is not the one lowest empty constant below the table');
    const f = allFail(0, t.k - t.c, below.length, fq, -1);
    if (f) throw new Fail(`fetch: a ${f.menu ? 'menu index' : f.role} at token ${f.i} reads a constant (k=${t.k}, c=${t.c})`);
  };

  let work: State[] = [{
    i: 0,
    st: opts.initial ? opts.initial.map((b) => ({ k: 'c', b, tag: { t: 'other' } }) as Item)
      : Array.from({ length: inp.W }, (_, id) => ({ k: 'w', id }) as Item),
    roles: new Map(),
    grinds: 0, violated: false, trace: [], pick: null, k: 0, c: 0,
  }];

  const branchIndex = (s: State, idxItem: Item, lo: number, hi: number, label: string,
    apply: (t: State, v: number) => void) => {
    // try every value in [lo, hi]; values outside fail (negative, or past the stack)
    for (let v = lo; v <= hi; v++) {
      const t = clone(s);
      if (idxItem.k === 'w' && !addRole(t, idxItem.id, { r: 'num', v })) continue;
      if (idxItem.k === 'z' && !addRole(t, idxItem.id, { r: 'size', n: v })) continue;
      out.indexValues.set(label, (out.indexValues.get(label) ?? 0) + 1);
      t.trace.push(`${label}=${v}`);
      apply(t, v);
      work.push(t);
    }
  };

  const explore = (cap: number) => {
  while (work.length) {
    const s = work.pop()!;
    if (++out.states > cap) { out.unsupported.push('state limit reached'); break; }
    try {
      let forked = false;
      while (s.i < tok.length && !forked) {
        const [pc, op, data] = tok[s.i];
        if (selAtPick.has(s.i) || op === OPS.MIN) {
          const k = keyOf(s);
          if (seen.has(k)) { forked = true; break; }
          seen.add(k);
        }
        // TSENT: the push right before D_0's
        const nx = tok[s.i + 1];
        const isTs = !!nx && nx[2] !== null && equal(nx[2], inp.dsig[0]) && (data !== null || op === 0x51);
        if (isTs) {
          s.st.push({ k: 'c', b: data ?? Uint8Array.of(1), tag: { t: 'TS' } }); s.i++; continue;
        }
        if (data !== null) {
          s.st.push({ k: 'c', b: data, tag: tagOf(data) }); s.i++; continue;
        }
        if (op === 0x4f || (op >= 0x51 && op <= 0x60)) {
          s.st.push({ k: 'c', b: numBytes(op === 0x4f ? -1 : op - 0x50), tag: { t: 'other' } }); s.i++; continue;
        }
        s.i++;
        switch (op) {
          case OPS.DEPTH: s.st.push({ k: 'c', b: numBytes(s.st.length), tag: { t: 'other' } }); break;
          case OPS.DROP: pop(s); break;
          case OPS.TWODROP: pop(s); pop(s); break;
          case OPS.DUP: { const a = pop(s); s.st.push(a, a); break; }
          case OPS.TWODUP: { const b = pop(s), a = pop(s); s.st.push(a, b, a, b); break; }
          case OPS.OVER: { const b = pop(s), a = pop(s); s.st.push(a, b, a); break; }
          case OPS.SWAP: { const b = pop(s), a = pop(s); s.st.push(b, a); break; }
          case OPS.TUCK: { const b = pop(s), a = pop(s); s.st.push(b, a, b); break; }
          case OPS.SIZE: {
            const a = s.st[s.st.length - 1];
            if (!a) throw new Fail('stack underflow');
            if (a.k === 'c') s.st.push({ k: 'c', b: numBytes(a.b.length), tag: { t: 'other' } });
            else if (a.k === 'h') s.st.push({ k: 'c', b: numBytes(HASH_LEN[a.ops[a.ops.length - 1]]), tag: { t: 'other' } });
            else if (a.k === 'w') s.st.push({ k: 'z', id: a.id });
            else throw new Error('unsupported: size of a size');
            break;
          }
          case OPS.EQUALVERIFY: case OPS.EQUAL: {
            const b = pop(s), a = pop(s);
            if (op === OPS.EQUAL) {
              const t = clone(s);
              if (canEqual(t, a, b)) { t.st.push({ k: 'c', b: Uint8Array.of(1), tag: { t: 'other' } }); work.push(t); }
              s.st.push({ k: 'c', b: new Uint8Array(0), tag: { t: 'other' } });  // unequal is always possible
              break;
            }
            if (!canEqual(s, a, b)) throw new Fail(`equalverify ${describe(a)} vs ${describe(b)}`);
            break;
          }
          case OPS.VERIFY: {
            const a = pop(s);
            if (a.k === 'c' && !castToBool(a.b)) throw new Fail('verify');
            break;
          }
          case OPS.RIPEMD160: case OPS.SHA1: case OPS.SHA256: case OPS.HASH160: case OPS.HASH256: {
            const a = pop(s);
            if (a.k === 'c') s.st.push({ k: 'c', b: applyHash(op, a.b), tag: { t: 'other' } });
            else if (a.k === 'w') s.st.push({ k: 'h', ops: [op], base: a.id });
            else if (a.k === 'h') s.st.push({ k: 'h', ops: [...a.ops, op], base: a.base });
            else throw new Error('unsupported: hash of a size');
            break;
          }
          case OPS.MIN: {
            const b = pop(s), a = pop(s);
            const va = asNumber(s, a), vb = asNumber(s, b);
            if (va !== 'free' && vb !== 'free') { s.st.push({ k: 'c', b: numBytes(Math.min(va, vb)), tag: { t: 'other' } }); break; }
            if (vb === 'free') throw new Error('unsupported: free MIN cap');
            // the spender's index, clamped: every value up to the cap (negatives fail at OP_ROLL)
            const label = `min@${pc}`;
            branchIndex(s, a, 0, vb, label, (t) => {
              const v = asNumber(t, a) as number;
              t.st.push({ k: 'c', b: numBytes(Math.min(v, vb)), tag: { t: 'other' } });
            });
            forked = true;
            break;
          }
          case OPS.PICK: case OPS.ROLL: {
            const nItem = pop(s);
            const n = asNumber(s, nItem);
            const sel = op === OPS.PICK ? selAtPick.get(s.i - 1) : undefined;
            const doIt = (t: State, v: number) => {
              if (v < 0 || v >= t.st.length) throw new Fail(`${op === OPS.PICK ? 'pick' : 'roll'} out of range`);
              const pos = t.st.length - 1 - v;
              const x = t.st[pos];
              const isSelRoll = op === OPS.ROLL && selRolls.has(t.i - 1);
              if (!sel && !isSelRoll && inTable(t.st, pos))
                throw new Error(`unsupported: non-selection access into the table at ${pc}`);
              const tsPos = tableRegion(t.st)?.[0] ?? -1;
              if (op === OPS.ROLL && pos < tsPos) {
                // a selection that takes a spender's item from below the table raises k; a fetch
                // that reads a constant there raises c (a constant a selection takes leaves the
                // spender's items as they were, and is counted where the constants are counted)
                if (isSelRoll) { if (x.k === 'w') t.k++; }
                else if (x.k === 'c') t.c++;
              }
              if (op === OPS.PICK) {
                t.st.push(x);
                if (sel) t.pick = { item: x, pos, sel };
              } else {
                t.st.splice(pos, 1);
                t.st.push(isSelRoll ? detach(x) : x);
                if (isSelRoll) {
                  const pk = t.pick!;
                  const px = pk.item;
                  const genuine = px.k === 'c' && px.tag.t === 'C' && !px.tag.detached &&
                    x.k === 'c' && x.tag.t === 'D' && !x.tag.detached && x.tag.j === px.tag.j;
                  if (!genuine) t.violated = true;
                  t.trace.push(`sel${pk.sel.a}:${describe(px)}/${describe(x)}`);
                  t.pick = null;
                  if (pruneOn) {
                    try { zoneCheck(t, pk.sel.a); fetchCheck(t); } catch (e) {
                      if (e instanceof Fail && opts.probe && ++pruneHits % opts.probe.every === 0) probes.push(clone(t));
                      throw e;
                    }
                  }
                }
              }
            };
            if (n !== 'free') { doIt(s, n); break; }
            if (op === OPS.ROLL) throw new Error('unsupported: free roll index');
            // a selection index chosen by the spender: every depth, table classes once each
            const hi = s.st.length - 1;
            const reg = tableRegion(s.st);
            const seenClass = new Set<string>();
            const values: number[] = [];
            for (let v = 0; v <= hi; v++) {
              const pos = s.st.length - 1 - v;
              if (reg && pos >= reg[0] && pos < reg[1]) {
                const x = s.st[pos] as { tag: Tag };
                let cls: string = x.tag.t;
                if (x.tag.t === 'C') {
                  // C_0 is its own class: once D_0 is gone, the item under it is TSENT (or, once
                  // TSENT is gone too, whatever lies under the table)
                  const below = pos - 1 >= reg[0] ? (s.st[pos - 1] as { tag: Tag }).tag : null;
                  cls = below === null ? 'C-over-below-table'
                    : below.t === 'D' && (below as { j: number }).j === (x.tag as { j: number }).j
                      ? ((x.tag as { j: number }).j === 0 ? 'C-intact-0' : 'C-intact')
                      : below.t === 'TS' ? 'C-over-TS' : below.t === 'D' ? 'C-over-D' : 'C-over-C';
                }
                out.indexValues.set(`sel${sel?.a ?? '?'}@${pc}`, (out.indexValues.get(`sel${sel?.a ?? '?'}@${pc}`) ?? 0) + 1);
                if (seenClass.has(cls)) continue;
                seenClass.add(cls);
              }
              values.push(v);
            }
            values.sort((x, y) => {
              const inReg = (v: number) => { const p = s.st.length - 1 - v; return reg !== null && p >= reg[0] && p < reg[1] ? 1 : 0; };
              return inReg(x) - inReg(y);
            });
            for (const v of values) {
              const t = clone(s);
              if (nItem.k === 'w' && !addRole(t, nItem.id, { r: 'num', v })) continue;
              if (nItem.k === 'z' && !addRole(t, nItem.id, { r: 'size', n: v })) continue;
              t.trace.push(`i@${pc}=${v}`);
              try { doIt(t, v); work.push(t); } catch (e) {
                if (e instanceof Fail) fail(t, e.message);
                else if (e instanceof Error && e.message.startsWith('unsupported')) out.unsupported.push(`${e.message} | ${t.trace.join(' ')}`);
                else throw e;
              }
            }
            forked = true;
            break;
          }
          case OPS.CHECKSIG: case OPS.CHECKSIGVERIFY: {
            const pk = pop(s), sig = pop(s);
            if (!sigEncodingOk(sig)) throw new Fail('checksig: signature not strict DER');
            if (op === OPS.CHECKSIGVERIFY) {
              if (!mustSig(s, sig) || !mustKey(s, pk)) throw new Fail('checksigverify');
              break;
            }
            // the result: false is always reachable (an empty signature fails without error,
            // except that a hash output cannot be empty and must parse as DER)
            const canFalse = sig.k !== 'h' || (s.grinds++, true);
            const t = clone(s);
            const canTrue = mustSig(t, sig) && mustKey(t, pk);
            if (canTrue) { t.st.push({ k: 'c', b: Uint8Array.of(1), tag: { t: 'other' } }); work.push(t); }
            if (!canFalse) throw new Fail('checksig');
            s.st.push({ k: 'c', b: new Uint8Array(0), tag: { t: 'other' } });
            break;
          }
          case OPS.CHECKMULTISIG: case OPS.CHECKMULTISIGVERIFY: {
            const nk = asNumber(s, pop(s));
            if (nk === 'free' || nk < 0 || nk > 20) throw new Fail('multisig key count');
            const keys: Item[] = [];
            for (let k = 0; k < nk; k++) keys.push(pop(s));
            const ns = asNumber(s, pop(s));
            if (ns === 'free' || ns < 0 || ns > nk) throw new Fail('multisig sig count');
            const sigs: Item[] = [];
            for (let k = 0; k < ns; k++) sigs.push(pop(s));
            const dummy = pop(s);
            // keys and sigs come off the stack top first; Core matches the first-pushed of each
            keys.reverse(); sigs.reverse();
            const tryTrue = (t: State): boolean => {
              // all signatures must verify, matched to keys in order; with m = n every pair must
              if (ns === nk) {
                for (let k = 0; k < ns; k++) if (!mustSig(t, sigs[k]) || !mustKey(t, keys[k])) return false;
              } else {
                // m < n (the native 2-of-3 gate): each signature must be well formed, and enough
                // keys valid; the order is not checked, which can only let more paths through
                for (let k = 0; k < ns; k++) if (!mustSig(t, sigs[k])) return false;
                let valid = 0;
                for (const key of keys) {
                  const u = clone(t);
                  if (mustKey(u, key)) valid++;
                }
                if (valid < ns) return false;
              }
              if (dummy.k === 'c') return dummy.b.length === 0;
              if (dummy.k === 'w') return addRole(t, dummy.id, { r: 'empty' });
              return false;
            };
            if (op === OPS.CHECKMULTISIGVERIFY) {
              if (!tryTrue(s)) throw new Fail('checkmultisigverify');
              break;
            }
            // non-verify: only the script's last opcode (tail_cms); the result must be true
            if (s.i !== tok.length) throw new Error('unsupported: CHECKMULTISIG before the tail');
            if (!tryTrue(s)) throw new Fail('final checkmultisig');
            s.st.push({ k: 'c', b: Uint8Array.of(1), tag: { t: 'other' } });
            break;
          }
          default:
            throw new Error(`unsupported opcode 0x${op.toString(16)} at ${pc}`);
        }
      }
      if (forked) continue;
      // end of script: the top must be true
      const top = s.st[s.st.length - 1];
      if (!top || (top.k === 'c' && !castToBool(top.b))) { fail(s, 'final stack false'); continue; }
      if (s.violated) {
        out.violations.push({ trace: s.trace, grinds: s.grinds });
        if (opts.stopOnViolation) break;
      }
      else out.genuineAccepts++;
    } catch (e) {
      if (e instanceof Fail) fail(s, e.message);
      else if (e instanceof Error && e.message.startsWith('unsupported')) out.unsupported.push(`${e.message} | ${s.trace.join(' ')}`);
      else throw e;
    }
  }
  };
  explore(maxStates);
  // Each sampled pruned state, explored again with the pruning rules off: none may accept.
  result.probes = { sampled: probes.length, exhausted: 0, accepted: 0, unsupported: [] };
  for (const p of probes) {
    out = newOutcome(); seen = new Set(); pruneOn = false; work = [p];
    explore(opts.probe!.cap);
    if (out.genuineAccepts + out.violations.length) result.probes.accepted++;
    else if (!out.unsupported.length) result.probes.exhausted++;
    result.probes.unsupported.push(...out.unsupported.filter((u) => u !== 'state limit reached'));
  }
  return result;
}

/** The honest spend's fixed-depth fetches: which witness slot each OP_ROLL with a constant depth
 *  takes, and how many witness items sit above it below the table. Run on the generator's own
 *  simulator, with the indices its spend assembler resolves. */
export function honestFetches(script: Bytes, slots: string[], scriptSig: Bytes, dsig0: Bytes): Fetch[] {
  const tok = parseScript(script);
  const pushes = parseScript(scriptSig).map(([, op, data]) =>
    data ?? (op >= 0x51 && op <= 0x60 ? numBytes(op - 0x50) : op === 0x4f ? Uint8Array.of(0x81) : new Uint8Array(0)));
  if (pushes.length !== slots.length) throw new Error('scriptSig does not match the slots');
  const init = slots.map((name, k) => new SimItem(pushes[k], 'sigslot:' + name));
  const out: Fetch[] = [];
  const sim = new Sim(tok, init, null, (sm, idx) => {
    if (!idx.origin.startsWith('script@')) return;
    const n = scriptNum(idx.data);
    const pos = sm.st.length - 1 - n;
    const it = sm.st[pos];
    if (!it || !it.origin.startsWith('sigslot:')) return;
    const ts = sm.st.findIndex((x, k) => x.data.length === 1 && x.data[0] === 1 && sm.st[k + 1] && equal(sm.st[k + 1].data, dsig0));
    const bottom = ts < 0 ? sm.st.length : ts;
    let above = 0;
    for (let q = pos + 1; q < bottom; q++) if (sm.st[q].origin.startsWith('sigslot:')) above++;
    const name = it.origin.slice(8);
    const role = /^(i\d|midx|menu_idx)/.test(name) ? 'index' : name.startsWith('pre') ? 'pre'
      : /^(k|kn)\d|^kn/.test(name) ? 'key' : 'sig';
    out.push({ i: sm.i - 1, role, above, menu: /^(midx|menu_idx)/.test(name) });
  });
  sim.run();
  return out;
}
