import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicRuntime } from "@starknet-innovation/qsb-sdk";
import { scenario } from "./scenario";
import { mpcStandIn, nativeQuorum } from "./cosigners";

globalThis.fetch = async () => { throw new Error("Network disabled in the demo"); };
for (const [title, cosigners] of [
  ["Seed-derived co-signing key", undefined], ["Native 2-of-3", nativeQuorum()], ["MPC group key (local stand-in)", mpcStandIn()],
] as const) {
  console.log("\n" + title);
  const submissions = await scenario(async ({ app, jobId }) => {
    await assert.rejects(app.withdraw(jobId, () => false), /verification|predicate/);
    console.log("5. Rejected a fabricated solution before releasing a witness.");
  }, cosigners);
  assert.equal(submissions, 1);
}

const read = (file: string) => readFileSync(new URL("../../tests/fixtures/pqb-solved-synthetic/" + file, import.meta.url), "utf8");
const archived = JSON.parse(read("public-fixture.json")).rows[0].vault;
const { manifest, solution } = JSON.parse(read("solved-public.json"));
const runtime = publicRuntime();
await runtime.validate(archived);
await runtime.prepare(archived, manifest, solution);
await runtime.verify(archived, manifest, solution, read("solved-synthetic-transaction.hex").trim());
console.log("\n6. Separate replay passed for an archived synthetic solution and witness. No broadcast.");
