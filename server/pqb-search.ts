import contract from "../contracts/pqb-grinder-v1.json";
import { comb, rankSubset, unrankSubset } from "../src/pqb-core/grind";
import { PQB_SEARCH_VERSION } from "../src/lib/pqb-identity";
import { gpuSpendLimits } from "./gpu-spend";

export type WorkRange = { version: string; start: string; count: number; prefixStart?: string; prefixCount?: number };
export type WorkerStage = "pinning" | "round0" | "round1";

export function pqbWorkerStage(stage: string): WorkerStage {
  if (stage === "pinning") return stage;
  if (stage === "round1") return "round0";
  if (stage === "round2") return "round1";
  throw new Error("Invalid PQB stage");
}

/** Trials the grinder evaluates per nonce in a stage: variants x menu entries x encodings x ladder. */
export const trialsPerNonce = (stage: WorkerStage) => contract.shapes[stage].trialsPerNonce;

/** Seconds the worker lets the grinder run for one unit of a stage. A pinning unit is exactly this long. */
export function grindSeconds(stage: WorkerStage): number {
  // A round unit ends when its range is done; this bound leaves the worker a minute to report.
  const seconds = stage === "pinning" ? contract.shapes.pinning.seconds : gpuSpendLimits.executionTimeoutMs / 1000 - 60;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > gpuSpendLimits.executionTimeoutMs / 1000 - 60)
    throw new Error("Invalid grind time");
  return seconds;
}

/**
 * The work unit `attempt` of a stage. A round unit is a range of prefix ranks, and with it the
 * contiguous subset ranks they cover. A pinning unit is a time-bounded random search: its range
 * is the unit counter, never a nonce range, and pinning units never run out.
 */
export function workRange(stage: string, attempt: number): WorkRange {
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0) throw new Error("Invalid work unit");
  const workerStage = pqbWorkerStage(stage);
  if (workerStage === "pinning") return { version: PQB_SEARCH_VERSION, start: String(attempt), count: 1 };
  const { slots, picks, prefixChunk } = contract.shapes[workerStage];
  const prefixes = comb(slots - 1, picks - 1), first = BigInt(attempt) * BigInt(prefixChunk);
  if (first >= prefixes) throw new Error("Search range exhausted");
  const count = prefixes - first < BigInt(prefixChunk) ? prefixes - first : BigInt(prefixChunk);
  const boundary = (rank: bigint) => {
    if (rank === prefixes) return comb(slots, picks);
    const prefix = unrankSubset(rank, slots - 1, picks - 1);
    return rankSubset([...prefix, prefix.at(-1)! + 1], slots);
  };
  const start = boundary(first);
  return { version: PQB_SEARCH_VERSION, start: start.toString(), count: Number(boundary(first + count) - start),
    prefixStart: first.toString(), prefixCount: Number(count) };
}
