import { expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { Script, Transaction } from "@scure/btc-signer";
import { mpcStandIn, nativeQuorum } from "./cosigners";
import { journal } from "./journal";
import { pending } from "./pending";
import { login } from "./credentials";
import { scenario } from "./scenario";

const planner = vi.hoisted(() => ({ refuse: false }));
// Only this Vitest process replaces the puzzle and witness. No demo flag in the SDK.
vi.mock("@starknet-innovation/qsb-sdk", () => import("../../sdk/index"));
vi.mock("../../sdk/public-runtime", async (load) => {
  const real = await load<typeof import("../../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("../../tests/sdk-planner-double");
  return { publicRuntime: () => {
    const double = publicPlannerDouble(real.publicRuntime());
    return { ...double, prepare: async (...args: Parameters<typeof double.prepare>) => {
      if (planner.refuse) throw new Error("Refused solution");
      return double.prepare(...args);
    } };
  } };
});
vi.mock("../../src/lib/pqb", async (load) => {
  const real = await load<typeof import("../../src/lib/pqb")>();
  const { verifyPolicySignatures } = await import("../../src/pqb-core/policy");
  const { legacySighashAll } = await import("../../src/pqb-core/tx");
  return { ...real, assemblePqb: async (...[state, m, hit, signatures]: Parameters<typeof real.assemblePqb>) => {
    // Imported on call: the fixture itself imports this mocked module.
    const { localQsb } = await import("../../tests/sdk-fixture");
    const { policy } = JSON.parse(state);
    const placeholder = await localQsb().qsb.assembleQsb(state, m, hit);
    if (!policy) return placeholder;
    verifyPolicySignatures(policy, legacySighashAll(real.pqbTransaction(m, hit.sequence, hit.locktime), 0,
      hex.decode(real.adoptPqb(state).scriptHex)), signatures!);
    // Real co-signatures in the layout the service checks, still without a PQB witness.
    const pushes = signatures!.map(s => hex.decode(s));
    const tx = Transaction.fromRaw(hex.decode(placeholder), { allowUnknownInputs: true, allowUnknownOutputs: true });
    tx.updateInput(0, { finalScriptSig: Script.encode(policy.kind === "native"
      ? ["OP_0", ...pushes] : [...pushes, hex.decode(policy.groupKey)]) }, true);
    return hex.encode(tx.toBytes(true, false));
  } };
});

it.each([
  ["seed-derived", undefined], ["native 2-of-3", nativeQuorum()], ["MPC group key", mpcStandIn()],
] as const)("simulates withdrawal review and submission with a placeholder witness: %s", async (_name, cosigners) => {
  const submissions = await scenario(async ({ app, jobId, destination, outputValue, fee }) => {
    await expect(app.withdraw(jobId, () => false)).rejects.toThrow("not approved");
    let txid = "";
    const result = await app.withdraw(jobId, review => {
      expect(review).toMatchObject({ network: "mainnet", jobId, destination, outputValue, fee });
      txid = review.txid;
      return txid;
    });
    expect(result).toEqual({ txid, status: "submitted" });
    console.log("Simulated approval and local submission passed. Placeholder witness, no GPU or broadcast.");
  }, cosigners);
  expect(submissions).toBe(2);
});

it.each(["digest", "solution"])("custody signs and binds nothing when the %s is wrong", async wrong => {
  const cosigners = nativeQuorum(), sign = vi.spyOn(cosigners, "sign");
  await scenario(async ({ app, custody, manager, jobId }) => {
    const authorize = custody.authorizeWithdrawal;
    let id = "";
    vi.spyOn(custody, "authorizeWithdrawal").mockImplementation(async request => {
      id = "manager:" + request.vault.scriptHash;
      // The SDK has checked the solution. Custody must check it again, for a client that bypasses the SDK.
      if (wrong === "solution") planner.refuse = true;
      else request.pqbCosign!.sighashAll = "00".repeat(32);
      try { return await authorize(request); } finally { planner.refuse = false; }
    });
    await expect(app.withdraw(jobId, () => false)).rejects.toThrow(wrong === "solution" ? "Refused solution" : "Co-signing request differs");
    expect(await manager.get(id)).toBeDefined();
    for (const claim of ["intent", "assembly", "raw"]) expect(await manager.get(`${id}:${claim}`)).toBeUndefined();
  }, cosigners);
  expect(sign).not.toHaveBeenCalled();
});

it("refuses a second pending deposit and keeps the original bytes", async () => {
  const { db } = journal(":memory:");
  try {
    const store = pending(db);
    const original = { txid: "11".repeat(32), amount: "200000", rawTxHex: "ab" };
    await store.set("vault", original);
    await store.set("vault", original);
    await expect(store.set("vault", { ...original, rawTxHex: "cd" })).rejects.toThrow("Different deposit");
    expect(await store.get("vault")).toEqual(original);
    await store.delete("vault");
    expect(await store.get("vault")).toBeUndefined();
  } finally {
    db.close();
  }
});

it("refuses a different login origin before signing", async () => {
  const id = crypto.randomUUID();
  const expires = new Date(Date.now() + 60000).toISOString();
  const message = `QSB Vault sign-in\nOrigin: https://example.invalid\nAddress: wallet\nNetwork: bitcoin-mainnet\nNonce: ${id}\nExpires: ${expires}\nThis signature authorizes this session only. It does not authorize a Bitcoin transaction.`;
  const transport = vi.fn(async () => Response.json({ id, message }));
  await expect(login(transport, "wallet", "unused")).rejects.toThrow("Unexpected sign-in message");
  expect(transport).toHaveBeenCalledTimes(1);
});
