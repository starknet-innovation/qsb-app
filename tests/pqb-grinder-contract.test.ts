// The pqb-grinder-v1 contract between the coordinator (server/pqb-search.ts, server/search-protocol.ts,
// server/pqb-reference.ts) and the GPU worker (worker/gpu/handler.py). The worker's constants are read
// out of its source text, so a change on either side fails here. Public synthetic fixtures only.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { ExecutionsClient } from "@google-cloud/workflows";
import contract from "../contracts/pqb-grinder-v1.json";
import v0 from "./fixtures/pqb-reference.json";
import v1 from "./fixtures/pqb-reference-v1.json";
import { adoptPqb } from "../src/lib/pqb";
import type { Job, PublicVault } from "../src/lib/model";
import { withVaultConfiguration } from "../src/lib/provenance";
import { PQB_PROTOCOL, PQB_SEARCH_VERSION } from "../src/lib/pqb-identity";
import { grinderRelease } from "../src/lib/releases/registry.generated";
import { comb, rankSubset, unrankSubset } from "../src/pqb-core/grind";
import { pinFields } from "../src/pqb-core/spend";
import { createApp } from "../server/app";
import { MemoryStore } from "../server/store";
import { gpuSpendLimits } from "../server/gpu-spend";
import { deployedSolver } from "../server/solver-deployment";
import { grindSeconds, pqbWorkerStage, trialsPerNonce, workRange, type WorkerStage } from "../server/pqb-search";
import { inputDigest, parseParameters, referenceInput, workerRequest } from "../server/search-protocol";
import { pqbReference } from "../server/pqb-reference";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const JOB_STAGES = ["pinning", "round1", "round2"] as const;
/** The job stage whose units the worker runs as `stage`, or none. */
const jobStage = (stage: string) => JOB_STAGES.find((s) => pqbWorkerStage(s) === stage);
const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// ---- the worker's side, read from its source
const handler = readFileSync("worker/gpu/handler.py", "utf8");
const strings = (text: string) => [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]);
const pyStrings = (name: string) => {
  const m = new RegExp(`^${name} = (?:frozenset\\()?\\(([^)]*)\\)`, "m").exec(handler);
  if (!m) throw new Error(`worker/gpu/handler.py does not define ${name}`);
  return strings(m[1]);
};
const pyValue = (name: string) => {
  const m = new RegExp(`^${name} = (.+)$`, "m").exec(handler);
  if (!m) throw new Error(`worker/gpu/handler.py does not define ${name}`);
  return m[1].trim();
};
const pyInt = (name: string) => {
  const m = /^(\d+)(?: << (\d+))?$/.exec(pyValue(name));
  if (!m) throw new Error(`${name} is not an integer the test reads`);
  return Number(m[1]) * 2 ** Number(m[2] ?? 0);
};
const worker = {
  inputKeys: pyStrings("INPUT_KEYS"), stages: pyStrings("STAGES"),
  pinRangeKeys: pyStrings("PIN_RANGE_KEYS"), roundRangeKeys: pyStrings("ROUND_RANGE_KEYS"),
  protocol: strings(pyValue("PROTOCOL"))[0], searchVersion: strings(pyValue("SEARCH_VERSION"))[0],
  maxGrindSeconds: pyInt("MAX_GRIND_SECONDS"), maxPacketChars: pyInt("MAX_PACKET_CHARS"),
  maxProblemBase64Chars: pyInt("MAX_PROBLEM_BASE64_CHARS"),
  packetIntegerFields: (() => {
    const m = /^PACKET_INTEGER_FIELDS = \(([\s\S]*?)\)\)\n/m.exec(handler);
    if (!m) throw new Error("worker/gpu/handler.py does not define PACKET_INTEGER_FIELDS");
    return [...(m[1] + ")").matchAll(/\(([^()]*)\)/g)].map((t) => strings(t[1]));
  })(),
  /** The fields `input_sha256` joins, in order, as dotted paths. */
  digestFields: (() => {
    const m = /def input_sha256\(job\):[\s\S]*?text = '\\n'\.join\(\[([\s\S]*?)\]\)\n/.exec(handler);
    if (!m) throw new Error("worker/gpu/handler.py does not define input_sha256 as a newline join");
    return [...m[1].matchAll(/job((?:\['\w+'\])+)/g)].map((f) => strings(f[1]).join("."));
  })(),
};

// ---- a job and its vault, created the way the app creates them
const prior = (fixture: typeof v0) => {
  const [locktime, sequence] = pinFields(BigInt(fixture.pinNonce));
  return { locktime, sequence, round1: fixture.priorSelection, round2: [] as number[] };
};
async function created(fixture: typeof v0, version?: "v1") {
  vi.stubEnv("SOLVER_RELEASE_ID", grinderRelease.id);
  vi.stubEnv("WORKFLOW_NAME", "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal");
  vi.spyOn(ExecutionsClient.prototype, "createExecution").mockResolvedValue([{ name: "execution" }] as never);
  const generated = adoptPqb(JSON.stringify({ config: "PQB", seed: fixture.seed, ...(version ? { version } : {}) }));
  const store = new MemoryStore(), token = "a".repeat(43);
  const payment = btc.p2wpkh(hex.decode("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"));
  const owner = payment.address!, funding = { txid: "11".repeat(32), vout: 0, value: "100000" };
  const vault = withVaultConfiguration({ id: crypto.randomUUID(), name: "pqb", network: "mainnet", config: "PQB",
    createdAt: "2026-11-11T00:00:00.000Z", paymentAddress: owner, scriptHex: generated.scriptHex,
    scriptHash: generated.scriptHash, publicStateJson: generated.publicStateJson, status: "confirmed", funding }) as PublicVault;
  await store.put({ pk: `OWNER#${owner}`, sk: `VAULT#${vault.id}`, version: 0, vault });
  await store.put({ pk: `SESSION#${sha256Hex(token)}`, sk: "AUTH", version: 0, owner, network: "mainnet" });
  const app = createApp(store, { enabled: true, miner: { rates: async () => ({ submit_fee_rate: 0, slipstream_rate: 0.001 }) } as never, chain: { unspent: vi.fn().mockResolvedValue({}) } as never });
  const response = await app.request("/api/jobs", { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ vaultId: vault.id, funding, helper: { txid: "22".repeat(32), vout: 1, value: "10000" },
      destination: owner, outputScript: hex.encode(payment.script), outputValue: "109000", fee: "1000",
      idempotencyKey: crypto.randomUUID(), costAccepted: true }) });
  expect(response.status).toBe(201);
  const job = (await response.json()).job as Job;
  const at = (stage: typeof JOB_STAGES[number]): Job =>
    ({ ...job, stage, ...(stage === "pinning" ? {} : { solution: prior(fixture) }) });
  return { vault, job, at, selected: deployedSolver() };
}
const exported = (vault: PublicVault, job: Job) =>
  pqbReference({ action: "export", ...referenceInput(vault, job) }) as { problemBase64: string; problemSha256: string; packetJson: string };

describe("work units", () => {
  it("names the search version and stages the worker runs", () => {
    expect(contract.searchVersion).toBe(PQB_SEARCH_VERSION);
    expect(worker.searchVersion).toBe(PQB_SEARCH_VERSION);
    expect(worker.protocol).toBe(PQB_PROTOCOL);
    expect(Object.keys(contract.shapes)).toEqual(worker.stages);
    expect(JOB_STAGES.map(pqbWorkerStage)).toEqual(worker.stages);
    expect(() => pqbWorkerStage("round0")).toThrow("Invalid PQB stage");
    expect(() => pqbWorkerStage("verification")).toThrow("Invalid PQB stage");
    for (const stage of worker.stages as WorkerStage[]) expect(trialsPerNonce(stage)).toBe(contract.shapes[stage].trialsPerNonce);
  });

  it("gives every valid vector's range", () => {
    expect(contract.cases.length).toBeGreaterThan(0);
    for (const stage of worker.stages) expect(contract.cases.some((c) => c.stage === stage), stage).toBe(true);
    for (const c of contract.cases) {
      const range = workRange(jobStage(c.stage)!, c.attempt);
      expect(range, `${c.stage} ${c.attempt}`).toEqual(c.range);
      expect(Object.keys(range).sort()).toEqual([...(c.stage === "pinning" ? worker.pinRangeKeys : worker.roundRangeKeys)].sort());
    }
  });

  it("refuses every invalid vector", () => {
    expect(contract.invalid.length).toBeGreaterThan(0);
    for (const c of contract.invalid) {
      const stage = jobStage(c.stage);
      // A stage the worker does not run has no job stage; the coordinator names none for it.
      if (stage === undefined) {
        expect(worker.stages).not.toContain(c.stage);
        expect(() => pqbWorkerStage("round3")).toThrow("Invalid PQB stage");
        expect(() => workRange("round3", c.attempt as number)).toThrow();
        continue;
      }
      expect(() => workRange(stage, c.attempt as number), JSON.stringify(c)).toThrow();
    }
    for (const attempt of [-1, 1.5, NaN, Infinity, 2 ** 53, "0", true, null, undefined, 1n])
      for (const stage of JOB_STAGES)
        expect(() => workRange(stage, attempt as number), `${stage} ${String(attempt)}`).toThrow("Invalid work unit");
  });

  it.each(["round0", "round1"] as const)("partitions %s into contiguous prefix ranges that cover every subset once", (stage) => {
    const { slots, picks, prefixChunk } = contract.shapes[stage], job = jobStage(stage)!;
    const subsets = comb(slots, picks), prefixes = comb(slots - 1, picks - 1);
    const units = Number((prefixes + BigInt(prefixChunk) - 1n) / BigInt(prefixChunk));
    let end = 0n, prefixEnd = 0n;
    for (let attempt = 0; attempt < units; attempt++) {
      const unit = workRange(job, attempt);
      expect(unit.version).toBe(PQB_SEARCH_VERSION);
      expect(BigInt(unit.start)).toBe(end);
      expect(BigInt(unit.prefixStart!)).toBe(prefixEnd);
      expect(unit.start).toBe(BigInt(unit.start).toString());
      expect(Number.isSafeInteger(unit.count) && unit.count > 0).toBe(true);
      expect(unit.prefixCount).toBe(attempt < units - 1 ? prefixChunk : Number(prefixes - prefixEnd));
      // The unit starts at the first subset of its first prefix and ends before the next unit's.
      const first = unrankSubset(BigInt(unit.start), slots, picks);
      expect(rankSubset(first.slice(0, -1), slots - 1)).toBe(prefixEnd);
      expect(first.at(-1)).toBe(first.at(-2)! + 1);
      if (attempt > 0)
        expect(rankSubset(unrankSubset(BigInt(unit.start) - 1n, slots, picks).slice(0, -1), slots - 1)).toBe(prefixEnd - 1n);
      end += BigInt(unit.count); prefixEnd += BigInt(unit.prefixCount!);
    }
    expect(end).toBe(subsets);
    expect(prefixEnd).toBe(prefixes);
    expect(() => workRange(job, units)).toThrow("Search range exhausted");
    expect(() => workRange(job, units + 1)).toThrow("Search range exhausted");
    expect(() => workRange(job, Number.MAX_SAFE_INTEGER)).toThrow("Search range exhausted");
    // The contract's own last valid and first invalid vectors sit on this boundary.
    expect(contract.cases.some((c) => c.stage === stage && c.attempt === units - 1)).toBe(true);
    expect(contract.invalid.some((c) => c.stage === stage && c.attempt === units)).toBe(true);
  });

  it("never runs out of pinning units, each the unit counter and nothing else", () => {
    for (const attempt of [0, 1, 69, 70, 174, 153391688, 2 ** 32, Number.MAX_SAFE_INTEGER])
      expect(workRange("pinning", attempt)).toEqual({ version: PQB_SEARCH_VERSION, start: String(attempt), count: 1 });
  });

  it("bounds a unit's grind time inside the worker's limit and the provider's execution timeout", () => {
    expect(grindSeconds("pinning")).toBe(300);
    expect(grindSeconds("pinning")).toBe(contract.shapes.pinning.seconds);
    expect(grindSeconds("round0")).toBe(360);
    expect(grindSeconds("round1")).toBe(360);
    for (const stage of worker.stages as WorkerStage[]) {
      expect(grindSeconds(stage)).toBeGreaterThanOrEqual(1);
      expect(grindSeconds(stage)).toBeLessThanOrEqual(worker.maxGrindSeconds);
      // The worker reports within the minute the execution timeout leaves after the grind.
      expect(grindSeconds(stage) * 1000).toBeLessThanOrEqual(gpuSpendLimits.executionTimeoutMs - 60000);
    }
  });
});

describe("input digest", () => {
  const unitOf = (c: typeof contract.inputDigestCases[number]) => ({ requestToken: c.requestToken, manifestHash: c.manifestHash,
    stage: c.stage as WorkerStage, attempt: c.attempt, problemSha256: c.problemSha256,
    workRange: { version: PQB_SEARCH_VERSION, start: c.workRangeStart, count: c.workRangeCount }, grindSeconds: c.grindSeconds });
  /** The digest as the contract states it: its fields, in order, joined and hashed. */
  const recomputed = (unit: object) => {
    expect(contract.inputDigest.algorithm).toBe("sha256");
    const field = (path: string) => path.split(".").reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], unit);
    return sha256Hex(contract.inputDigest.fields.map((path) => String(field(path))).join(contract.inputDigest.join));
  };

  it("matches every published vector, computed by the coordinator and from the contract's field list", () => {
    expect(contract.inputDigestCases.length).toBeGreaterThan(0);
    for (const c of contract.inputDigestCases) {
      expect(inputDigest(unitOf(c)), c.stage).toBe(c.inputSha256);
      expect(recomputed(unitOf(c)), c.stage).toBe(c.inputSha256);
    }
  });

  it("is computed by the worker over the same fields in the same order", () => {
    expect(worker.digestFields).toEqual(contract.inputDigest.fields);
    expect(contract.inputDigest.join).toBe("\n");
  });

  it("changes with each field it names", () => {
    const unit = unitOf(contract.inputDigestCases[0]), base = inputDigest(unit);
    for (const changed of [{ ...unit, requestToken: "00000000-0000-4000-8000-000000000001" }, { ...unit, manifestHash: "c".repeat(64) },
      { ...unit, stage: "round0" as const }, { ...unit, attempt: unit.attempt + 1 }, { ...unit, problemSha256: "d".repeat(64) },
      { ...unit, workRange: { ...unit.workRange, start: "9" } }, { ...unit, workRange: { ...unit.workRange, count: 2 } },
      { ...unit, grindSeconds: unit.grindSeconds + 1 }]) {
      expect(inputDigest(changed)).not.toBe(base);
      expect(inputDigest(changed)).toBe(recomputed(changed));
    }
  });
});

describe("worker request", () => {
  it.each([["v0", v0, undefined], ["v1", v1, "v1"]] as const)("has exactly the worker's input for every stage of a %s vault", async (_name, fixture, version) => {
    const f = await created(fixture as typeof v0, version);
    expect(f.selected).toEqual(grinderRelease);
    // The manifest hash the app stored when it created the job.
    expect(f.job.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(f.job.manifestHash).toBe(sha256Hex(JSON.stringify(f.job.manifest)));
    for (const [stage, attempt] of [["pinning", 0], ["pinning", 123456], ["round1", 0], ["round1", 69], ["round2", 0], ["round2", 173]] as const) {
      const job = f.at(stage), parameters = parseParameters(exported(f.vault, job));
      const request = workerRequest(f.selected, job, attempt, parameters), input = request.input as Record<string, any>;
      const workerStage = pqbWorkerStage(stage);
      expect(Object.keys(input).sort()).toEqual([...worker.inputKeys].sort());
      expect(worker.inputKeys).toHaveLength(12);
      expect(input).toEqual({ protocol: worker.protocol, searchVersion: worker.searchVersion, kernelCommit: grinderRelease.kernelCommit,
        manifestHash: f.job.manifestHash, stage: workerStage, attempt, workRange: workRange(stage, attempt),
        requestToken: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        grindSeconds: workerStage === "pinning" ? 300 : 360, ...parameters });
      expect(worker.stages).toContain(input.stage);
      expect(input.kernelCommit).toBe(grinderRelease.grinderCommit);
      expect(input.grindSeconds).toBeLessThanOrEqual(worker.maxGrindSeconds);
      expect(Object.keys(input.workRange).sort()).toEqual([...(workerStage === "pinning" ? worker.pinRangeKeys : worker.roundRangeKeys)].sort());
      expect(input.packetJson.length).toBeLessThanOrEqual(worker.maxPacketChars);
      expect(input.problemBase64.length).toBeLessThanOrEqual(worker.maxProblemBase64Chars);
      expect(input.problemSha256).toBe(sha256Hex(Buffer.from(input.problemBase64, "base64")));
      expect(request.inputSha256).toBe(inputDigest(input as never));
      expect(request.inputSha256).toBe(sha256Hex([input.requestToken, input.manifestHash, input.stage, input.attempt,
        input.problemSha256, input.workRange.start, input.workRange.count, input.grindSeconds].join("\n")));
      // Every call is a new request: its token and digest are its own.
      const again = workerRequest(f.selected, job, attempt, parameters);
      expect((again.input as Record<string, any>).requestToken).not.toBe(input.requestToken);
      expect(again.inputSha256).not.toBe(request.inputSha256);
      expect({ ...again.input, requestToken: input.requestToken }).toEqual(input);
    }
  });

  it("accepts only the three exported parameters", () => {
    const parameters = { problemBase64: "AA==", problemSha256: "a".repeat(64), packetJson: "{}" };
    expect(parseParameters(parameters)).toEqual(parameters);
    expect(() => parseParameters({ ...parameters, seed: "ab".repeat(32) })).toThrow();
    expect(() => parseParameters({ ...parameters, problemSha256: "A".repeat(64) })).toThrow();
    for (const key of Object.keys(parameters)) {
      const { [key as keyof typeof parameters]: _dropped, ...rest } = parameters;
      expect(() => parseParameters(rest)).toThrow();
    }
  });
});

// ---- the exported packet, as the worker reads it
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const integerLike = (value: unknown) =>
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) || (typeof value === "string" && DECIMAL.test(value));
const at = (packet: any, path: string[]) => path.reduce((value, key) => value?.[key], packet);
/** Upstream's pqb Python package at the grinder commit: importable, or the checkout QSB_PQB_CHECKOUT names. */
const pythonPath = [process.env.QSB_PQB_CHECKOUT && join(process.env.QSB_PQB_CHECKOUT, "pqb/src"), process.env.PYTHONPATH]
  .filter(Boolean).join(":");
const pythonEnv = { ...process.env, PYTHONPATH: pythonPath };
const upstream = spawnSync("python3", ["-c", "import pqb.grind, pqb.gpu, pqb.fleet"], { env: pythonEnv }).status === 0;

describe.each([["v0", v0, undefined], ["v1", v1, "v1"]] as const)("exported problem and packet of a %s vault", (_name, fixture, version) => {
  let f: Awaited<ReturnType<typeof created>>;
  beforeAll(async () => { f = await created(fixture as typeof v0, version); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each(JOB_STAGES)("exports the %s problem with its sha256 and a JSON packet of the stage's shape", (stage) => {
    const out = exported(f.vault, f.at(stage));
    expect(Object.keys(out).sort()).toEqual(["packetJson", "problemBase64", "problemSha256"]);
    expect(parseParameters(out)).toEqual(out);
    const problem = Buffer.from(out.problemBase64, "base64");
    expect(problem.toString("base64")).toBe(out.problemBase64);
    expect(out.problemSha256).toBe(sha256Hex(problem));
    const packet = JSON.parse(out.packetJson);
    expect(packet.stage).toBe(JOB_STAGES.indexOf(stage));
    expect(packet.kind).toBe(stage === "pinning" ? "pinning" : "round");
    expect(integerLike(at(packet, ["menu", "r_inv"]))).toBe(true);
    if (stage !== "pinning") {
      const shape = contract.shapes[pqbWorkerStage(stage) as "round0" | "round1"];
      expect(packet.live_slots).toHaveLength(shape.slots);
      expect(packet.table_n).toBe(shape.slots);
      expect(packet.t).toBe(shape.picks);
      expect(integerLike(packet.pin_nonce)).toBe(true);
      expect(BigInt(packet.pin_nonce)).toBe(BigInt(fixture.pinNonce));
    }
    // Every integer field the worker converts is, where the packet has it, one the worker accepts.
    for (const path of worker.packetIntegerFields) {
      const value = at(packet, path);
      if (value !== undefined && value !== null) expect(integerLike(value), path.join(".")).toBe(true);
    }
    expect(out.packetJson).not.toContain(fixture.seed);
    for (const secret of ["seed", "preimages", "privateKey", "cosig"]) expect(out.packetJson).not.toContain(`"${secret}":`);
  });

  // The worker reads the packet with upstream's `Packet.load`, which takes layouts 2 and 3 only, and
  // upstream's `check_problem` reads a round packet's `nonce_space` (worker/gpu/README.md, "packetJson").
  it.each(JOB_STAGES)("exports a %s packet in a layout upstream's packet reader takes", (stage) => {
    const packet = JSON.parse(exported(f.vault, f.at(stage)).packetJson);
    expect([2, 3]).toContain(packet.pqb_packet);
    if (stage !== "pinning") {
      const shape = contract.shapes[pqbWorkerStage(stage) as "round0" | "round1"];
      expect(integerLike(packet.nonce_space)).toBe(true);
      expect(BigInt(packet.nonce_space)).toBe(comb(shape.slots, shape.picks));
    }
  });

  // Runs only with upstream's pqb Python package importable (or QSB_PQB_CHECKOUT set); skipped otherwise.
  it.skipIf(!upstream).each(JOB_STAGES)("builds a %s request the worker validates and derives the same problem from", (stage) => {
    vi.stubEnv("SOLVER_RELEASE_ID", grinderRelease.id);
    const job = f.at(stage), request = workerRequest(deployedSolver(), job, 0, parseParameters(exported(f.vault, job)));
    const script = [
      "import json, sys, tempfile",
      "sys.path.insert(0, 'worker/gpu')",
      "import handler",
      "raw = json.load(sys.stdin)",
      `settings = handler.Settings(raw['input']['kernelCommit'], '/nonexistent', '${"a".repeat(64)}')`,
      "job = handler.validate_input(raw['input'], settings)",
      "assert handler.input_sha256(raw['input']) == raw['inputSha256'], 'input digest differs'",
      "with tempfile.TemporaryDirectory() as d:",
      "    unit = handler.Unit(job, settings, d)",
      "print(json.dumps({'width': unit.width, 'round': unit.round}))",
    ].join("\n");
    const run = spawnSync("python3", ["-c", script], { env: pythonEnv, input: JSON.stringify(request), encoding: "utf8" });
    expect(run.stderr.trim().split("\n").at(-1), "worker/gpu/handler.py").toBe("");
    expect(JSON.parse(run.stdout)).toEqual({ width: trialsPerNonce(pqbWorkerStage(stage)), round: stage !== "pinning" });
  });
});
