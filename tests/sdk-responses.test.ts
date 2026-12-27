import { describe, expect, it } from "vitest";
import { checked, configResponse, jobResponse, ratesResponse, signedWithdrawalsResponse, submitResponse, utxosResponse } from "../sdk/responses";

// Synthetic answers only.
const job = { id: "00000000-0000-4000-8000-000000000001", vaultId: "00000000-0000-4000-8000-000000000002", status: "searching", manifestHash: "x", manifest: { fee: "1" } };

describe("SDK response checks", () => {
  it("passes recognized answers through, keeping fields it doesn't read", () => {
    expect(checked(ratesResponse, { slipstream_rate: 2, submit_fee_rate: 3, multiplier: 1 }, "GET /rates")).toEqual({ slipstream_rate: 2, submit_fee_rate: 3, multiplier: 1 });
    expect(checked(jobResponse, { job: { ...job, extra: 1 }, other: true }, "GET /jobs/{id}/status").job).toMatchObject({ extra: 1, manifest: { fee: "1" } });
    expect(checked(configResponse, { network: "mainnet", ownerLimits: null, billing: "not_configured" }, "GET /config")).toMatchObject({ billing: "not_configured" });
    expect(checked(utxosResponse, { utxos: [{ txid: "ab".repeat(32), vout: 0, value: "1000" }] }, "GET /payment-utxos").utxos).toHaveLength(1);
  });

  it("refuses answers of the wrong shape, naming the route", () => {
    expect(() => checked(ratesResponse, { slipstream_rate: "2", submit_fee_rate: 3 }, "GET /rates")).toThrow("GET /rates was not recognized");
    expect(() => checked(ratesResponse, null, "GET /rates")).toThrow();
    expect(() => checked(jobResponse, { job: { ...job, status: "teleported" } }, "POST /jobs")).toThrow();
    expect(() => checked(utxosResponse, { utxos: [{ txid: "zz", vout: 0, value: "1" }] }, "GET /payment-utxos")).toThrow();
    expect(() => checked(utxosResponse, { utxos: [{ txid: "ab".repeat(32), vout: -1, value: "1" }] }, "GET /payment-utxos")).toThrow();
    expect(() => checked(signedWithdrawalsResponse, { required: "yes", nextChange: 0 }, "GET /account/signed-withdrawals")).toThrow();
    expect(submitResponse.safeParse({ txid: "ab".repeat(32) }).success).toBe(false);
    expect(() => checked(configResponse, { solverProtocol: "other" }, "GET /config")).toThrow();
    // A POST the service may have acted on says so.
    expect(() => checked(jobResponse, {}, "POST /jobs/{id}/pause")).toThrow("may have taken effect");
    expect(() => checked(ratesResponse, {}, "GET /rates")).not.toThrow("may have taken effect");
  });
});
