import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalReservationWrites, Conflict, FirestoreStore, MemoryStore, recordDocumentId } from "../server/store";
import { FakeFirestore } from "./firestore-fake";

const txid = (byte: string) => byte.repeat(32);
afterEach(() => vi.restoreAllMocks());

// Job creation reserves the funding and helper outpoints in the same transaction as the job.
describe("outpoint reservations", () => {
  it("keys each outpoint by its lowercase txid and writes only the reservation", async () => {
    const writes = await canonicalReservationWrites(new MemoryStore(), [
      { owner: "a", jobId: "j1", txid: txid("AB"), vout: 0 },
      { owner: "a", jobId: "j1", txid: txid("cd"), vout: 1 },
    ]);
    expect(writes).toEqual([
      { row: { pk: `OUTPOINT#${txid("ab")}:0`, sk: "RESERVATION", version: 0, owner: "a", jobId: "j1" } },
      { row: { pk: `OUTPOINT#${txid("cd")}:1`, sk: "RESERVATION", version: 0, owner: "a", jobId: "j1" } },
    ]);
  });

  it("admits distinct outpoints at once and refuses a second job for the same one", async () => {
    const store = new MemoryStore();
    const first = await canonicalReservationWrites(store, [{ owner: "a", jobId: "j1", txid: txid("55"), vout: 0 }]);
    const second = await canonicalReservationWrites(store, [{ owner: "b", jobId: "j2", txid: txid("66"), vout: 1 }]);
    await Promise.all([store.atomicPut(first), store.atomicPut(second)]);
    expect(await store.get(`OUTPOINT#${txid("55")}:0`, "RESERVATION")).toMatchObject({ owner: "a", jobId: "j1" });
    expect(await store.get(`OUTPOINT#${txid("66")}:1`, "RESERVATION")).toMatchObject({ owner: "b", jobId: "j2" });
    // The same outpoint named with an uppercase txid is the same reservation.
    const duplicate = await canonicalReservationWrites(store, [
      { owner: "c", jobId: "j3", txid: txid("55").toUpperCase(), vout: 0 },
    ]);
    await expect(store.atomicPut(duplicate)).rejects.toThrow(Conflict);
    expect(await store.get(`OUTPOINT#${txid("55")}:0`, "RESERVATION")).toMatchObject({ jobId: "j1" });
  });

  it("refuses an outpoint an older writer reserved under a mixed-case txid", async () => {
    const store = new MemoryStore();
    const mixed = txid("aB");
    await store.put({ pk: `OUTPOINT#${mixed}:0`, sk: "RESERVATION", version: 0, owner: "a", jobId: "old" });
    await expect(
      canonicalReservationWrites(store, [{ owner: "b", jobId: "new", txid: mixed, vout: 0 }]),
    ).rejects.toThrow("ReservationAliasUnresolved");
  });

  it("commits the job and its reservations in one Firestore transaction, each reservation create-only", async () => {
    const db = new FakeFirestore();
    const store = new FirestoreStore(db.asDatabase(), "records");
    const reservations = await canonicalReservationWrites(store, [
      { owner: "a", jobId: "j1", txid: txid("ab"), vout: 0 },
    ]);
    const transaction = vi.spyOn(db, "runTransaction");
    await store.atomicPut([{ row: { pk: "OWNER#a", sk: "JOB#j1", version: 0 } }, ...reservations]);
    // A lowercase txid needs no alias lookup: the only request is the transaction.
    expect(db.calls.map((call) => call.op)).toEqual(["commit"]);
    expect(transaction).toHaveBeenCalledOnce();
    expect(db.documents("records").get(recordDocumentId(`OUTPOINT#${txid("ab")}:0`, "RESERVATION"))?.data).toMatchObject({
      version: 0,
      body: JSON.stringify(reservations[0]!.row),
    });
    // A second job for the same outpoint conflicts and writes nothing.
    await expect(
      store.atomicPut([{ row: { pk: "OWNER#b", sk: "JOB#j2", version: 0 } }, ...reservations]),
    ).rejects.toBeInstanceOf(Conflict);
    expect(await store.get("OWNER#b", "JOB#j2")).toBeUndefined();
  });
});
