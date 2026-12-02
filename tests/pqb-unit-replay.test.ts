// What a producer's consumer replay of a held PQB candidate relies on: the descriptor schema,
// `checkedOutput` and `HitChecker`, the modules qsb-solver's replay harness imports. The kernel
// commit binds outputs to the candidate; PICK2_KERNELS only decides which vaults a served
// release may search. Synthetic public problems; no GPU output.
import { beforeAll, describe, expect, it } from "vitest";
import reference from "./fixtures/pqb-reference.json";
import { adoptPqb, pqbPacket } from "../src/lib/pqb";
import { withdrawalSchema, type Job } from "../src/lib/model";
import { GATE_TAG, HitChecker, HitMismatch, problemFromPacket, unrankSubset, type Packet } from "../src/pqb-core/grind";
import { externalSolverDescriptorSchema, solverRegistry, solverRelease, solverServesVault }
  from "../src/lib/provenance";
import { PQB_CONSTRUCTION_COMMITS } from "../src/lib/pqb-identity";
import { assertSolverRuntime, checkedOutput } from "../server/search-protocol";
import { workRange } from "../server/search-ranges";
import enrolled from "../src/lib/releases/qsb-solver-pqb-aws-sm86-v0-2-0.json";

const manifest = withdrawalSchema.parse(reference.manifest);
const kernel = "c".repeat(40);
// A held candidate whose solver and kernel commit is in no enrolled release.
const candidate = externalSolverDescriptorSchema.parse({ ...enrolled, id: "pqb-ranked-v2-cccccccccccc-dddddddddddd",
  solverCommit: kernel, kernelCommit: kernel, image: `ghcr.io/starknet-innovation/qsb-solver@sha256:${"d".repeat(64)}` });
const manifestHash = "ab".repeat(32);
const units = [["pinning", "pinning", 72], ["round0", "round1", 192], ["round1", "round2", 64]] as const;

function output(stage: string, jobStage: string, width: number, change: Record<string, unknown> = {}) {
  const range = workRange(jobStage, 0, "pqb-v1"), trials = range.count * width;
  return { status: "completed", stage, manifestHash, attempt: 0, candidates: [], kernelCommit: kernel,
    checkpoint: "range-complete", workRange: range, searchVersion: "pqb-ranked-v2", verified: false,
    trials, gateHits: Math.round(trials / 2 ** 24), ...change };
}
const job = (stage: string) => ({ stage, manifestHash }) as Job;

let round2: Packet;
beforeAll(() => {
  const { publicStateJson } = adoptPqb(JSON.stringify({ config: "PQB", seed: reference.seed }));
  round2 = pqbPacket(publicStateJson, manifest, 2,
    { locktime: 500000000, sequence: 0x80000000, round1: reference.priorSelection, round2: [] });
}, 60_000);

// The first round hit line that passes an 8-bit gate, found on the CPU, and the in-range line
// for the subset ranked just before it, which the search saw fail the gate.
function gateHit(checker: HitChecker): { hit: string; miss: string } {
  const { n_slots: n, t } = checker.prob;
  const line = (rank: bigint) => `${unrankSubset(rank, n!, t!).join(",")} 0 0 0 1`;
  for (let rank = 1n; rank < 4096n; rank++) {
    try {
      checker.check(line(rank));
      return { hit: line(rank), miss: line(rank - 1n) };
    } catch (e) {
      if (!(e instanceof HitMismatch)) throw e;
    }
  }
  throw new Error("no 8-bit gate hit in 4096 ranks");
}

describe("held PQB candidate consumer replay", () => {
  it("accepts a held, unenrolled candidate with a new kernel commit and checks its outputs", () => {
    assertSolverRuntime(candidate);
    expect(() => solverRelease(candidate.id)).toThrow("UnsupportedSolverRelease");
    expect(solverRegistry([candidate]).has(candidate.id)).toBe(true);
    for (const [stage, jobStage, width] of units)
      expect(checkedOutput(output(stage, jobStage, width), candidate, job(jobStage), 0).output.status).toBe("completed");
  });

  it("refuses outputs another kernel produced and hits that do not reproduce", () => {
    for (const [stage, jobStage, width] of units) {
      expect(() => checkedOutput(output(stage, jobStage, width, { kernelCommit: enrolled.kernelCommit }),
        candidate, job(jobStage), 0)).toThrow("CandidateContextMismatch");
      expect(() => checkedOutput(output(stage, jobStage, width), enrolled, job(jobStage), 0))
        .toThrow("CandidateContextMismatch");
    }
    const { output: hit } = checkedOutput(output("round1", "round2", 64, { candidates: ["0,1,2,3,4,5,6,7,8 0 0 0 1"] }),
      candidate, job("round2"), 0);
    const checker = new HitChecker(round2, problemFromPacket(round2, 24), 24);
    expect(() => checker.check(hit.candidates[0])).toThrow("does not reproduce");
  });

  it("accepts a hit that reproduces and refuses an in-range hit for another subset", () => {
    const checker = new HitChecker(round2, problemFromPacket(round2, 8), 8);
    const { hit, miss } = gateHit(checker);
    expect(checker.stats()).toMatchObject({ checked: 1, canonicalRechecks: 1 });
    expect(checker.check(hit).digest[0]).toBe(GATE_TAG >>> 24);
    expect(() => checker.check(miss)).toThrow("does not reproduce");
  });

  it("would not let the candidate, enrolled as is, search a v1 vault: that is a serving decision", () => {
    const v1 = { protocol: "pqb-v1", generatorCommit: PQB_CONSTRUCTION_COMMITS.v1 };
    expect(solverServesVault(candidate, v1)).toBe(false);
    expect(solverServesVault(enrolled, v1)).toBe(true);
    expect(solverServesVault(candidate, { protocol: "pqb-v1", generatorCommit: PQB_CONSTRUCTION_COMMITS.v0 })).toBe(true);
  });
});
