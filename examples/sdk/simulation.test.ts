import { expect, it, vi } from "vitest";
import { journal } from "./journal";
import { pending } from "./pending";
import { login } from "./credentials";
import { scenario } from "./scenario";

// Only this Vitest process replaces the puzzle and witness. No demo flag in the SDK.
vi.mock("@starknet-innovation/qsb-sdk", () => import("../../sdk/index"));
vi.mock("../../sdk/public-runtime", async (load) => {
  const real = await load<typeof import("../../sdk/public-runtime")>();
  const { publicPlannerDouble } = await import("../../tests/sdk-planner-double");
  return { publicRuntime: () => publicPlannerDouble(real.publicRuntime()) };
});
vi.mock("../../src/lib/pqb", async (load) => {
  const real = await load<typeof import("../../src/lib/pqb")>();
  return { ...real, assemblePqb: async (...args: Parameters<typeof real.assemblePqb>) => {
    const { localQsb } = await import("../../tests/sdk-fixture");
    return localQsb().qsb.assembleQsb(...args);
  } };
});

it("simulates withdrawal review and submission with a placeholder witness", async () => {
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
  });
  expect(submissions).toBe(2);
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
