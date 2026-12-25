import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "@google-cloud/firestore";
import { COMMIT_WITHOUT_RETRY, Conflict, FirestoreStore, keyKinds, WriteOutcomeUnknown, recordsSettings, ReservationImmutable, MemoryStore, recordDocumentId, type AtomicWrite, type Row, type Store } from "../server/store";
import { recordOwnerEvents } from "../server/owner-events";
import { FakeDoc, FakeFirestore, grpcError } from "./firestore-fake";

afterEach(() => vi.restoreAllMocks());

const COLLECTION = "records";
function firestore() {
  const db = new FakeFirestore();
  return { db, store: new FirestoreStore(db.asDatabase(), COLLECTION) };
}
/** Rows by key: MemoryStore lists in insertion order, Firestore by sort key. */
const byKey = (rows: Row[]) => [...rows].sort((a, b) => (a.pk + "|" + a.sk < b.pk + "|" + b.sk ? -1 : 1));
const doc = (db: FakeFirestore, pk: string, sk: string) => db.documents(COLLECTION).get(recordDocumentId(pk, sk))?.data;

describe("Firestore record layout", () => {
  it("keeps the whole row in body, keyed by its URI-encoded keys, with the query and TTL fields beside it", async () => {
    const { db, store } = firestore();
    const row: Row = {
      pk: "WEBHOOK#bc1q/x|y",
      sk: "WEBHOOKS",
      version: 0,
      expiresAt: 2_000_000_000,
      webhookQueue: "due",
      webhookDueAt: 1234,
      nested: { list: [1, "two"], flag: true },
    };
    await store.put(row);
    const id = `${encodeURIComponent("WEBHOOK#bc1q/x|y")}|WEBHOOKS`;
    expect([...db.documents(COLLECTION).keys()]).toEqual([id]);
    const stored = doc(db, row.pk, row.sk)!;
    expect(stored).toEqual({
      pk: row.pk,
      sk: row.sk,
      version: 0,
      body: JSON.stringify(row),
      writeId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      expireAt: Timestamp.fromMillis(2_000_000_000_000),
      webhookQueue: "due",
      webhookDueAt: 1234,
    });
    expect(await store.get(row.pk, row.sk)).toEqual(row);
  });

  it("writes no TTL or queue field for a row without one, and drops them when a new version has none", async () => {
    const { db, store } = firestore();
    await store.put({ pk: "WEBHOOK#a", sk: "WEBHOOKS", version: 0, webhookQueue: "due", webhookDueAt: 5 });
    await store.put({ pk: "WEBHOOK#a", sk: "WEBHOOKS", version: 1 }, 0);
    expect(Object.keys(doc(db, "WEBHOOK#a", "WEBHOOKS")!).sort()).toEqual(["body", "pk", "sk", "version", "writeId"]);
  });

  it("reads one page of a prefix at a time, in sort-key order, like MemoryStore", async () => {
    for (const store of [firestore().store, new MemoryStore()]) {
      const row = (sk: string, pk = "OWNER#a") => ({ pk, sk, version: 0 });
      for (const sk of ["VAULT#c", "VAULT#a", "VAULT#b", "JOB#a", "VAULU#a"]) await store.put(row(sk));
      await store.put(row("VAULT#d", "OWNER#b"));
      expect(await store.listPage("OWNER#a", "VAULT#", { limit: 2 })).toEqual([row("VAULT#a"), row("VAULT#b")]);
      expect(await store.listPage("OWNER#a", "VAULT#", { after: "b", limit: 2 })).toEqual([row("VAULT#c")]);
      expect(await store.listPage("OWNER#a", "VAULT#", { after: "c", limit: 2 })).toEqual([]);
    }
  });

  it("hides an expired row from get, as the TTL policy will delete it, but list still returns it", async () => {
    const { store } = firestore();
    const expired = { pk: "OWNER#a", sk: "IDEMPOTENCY#k", version: 0, expiresAt: Math.floor(Date.now() / 1000) - 1 };
    await store.put(expired);
    expect(await store.get(expired.pk, expired.sk)).toBeUndefined();
    expect(await store.list("OWNER#a", "IDEMPOTENCY#")).toEqual([expired]);
    // Still there for a create-only write, as the row exists until the TTL policy deletes it.
    await expect(store.put({ ...expired, expiresAt: undefined })).rejects.toBeInstanceOf(Conflict);
  });
});

// The same calls against MemoryStore and FirestoreStore must succeed or conflict alike, and leave the same rows.
describe.each([
  ["MemoryStore", () => ({ store: new MemoryStore() as Store, db: undefined })],
  ["FirestoreStore", () => firestore()],
])("%s conditional writes", (_name, make) => {
  const job = (version: number, extra: Record<string, unknown> = {}): Row => ({ pk: "OWNER#a", sk: "JOB#j", version, ...extra });
  const vault: Row = { pk: "OWNER#a", sk: "VAULT#v", version: 3 };

  it("puts create-only without an expected version, and on version equality otherwise", async () => {
    const { store } = make();
    await store.put(job(0));
    await expect(store.put(job(0))).rejects.toBeInstanceOf(Conflict);
    await expect(store.put(job(2), 1)).rejects.toBeInstanceOf(Conflict);
    await store.put(job(1, { status: "queued" }), 0);
    await expect(store.put({ pk: "OWNER#a", sk: "JOB#missing", version: 1 }, 0)).rejects.toBeInstanceOf(Conflict);
    expect(await store.get("OWNER#a", "JOB#j")).toEqual(job(1, { status: "queued" }));
  });

  it("reports a failed version check with the row's kind and both versions, never its keys", async () => {
    const { store } = make();
    await store.put(job(4));
    const refused = async (write: Promise<void>) => write.then(() => undefined, (error: Conflict) => error.details);
    expect(await refused(store.put(job(3), 2))).toEqual({ check: "version", rows: ["OWNER/JOB"], expected: 2, stored: 4 });
    expect(await refused(store.put({ pk: "OWNER#a", sk: "JOB#none", version: 1 }, 0)))
      .toEqual({ check: "version", rows: ["OWNER/JOB"], expected: 0, stored: null });
    expect(await refused(store.delete("OWNER#a", "JOB#j", 3))).toEqual({ check: "version", rows: ["OWNER/JOB"], expected: 3, stored: 4 });
    expect(await refused(store.atomicPut([{ row: job(5), expected: 3 }])))
      .toEqual({ check: "version", rows: ["OWNER/JOB"], expected: 3, stored: 4 });
    // The same row twice in one write, at its stored version.
    expect(await refused(store.atomicPut([{ row: job(5), expected: 4 }, { row: job(5), expected: 4 }])))
      .toEqual({ check: "duplicate", rows: ["OWNER/JOB"], expected: 4, stored: 4 });
  });

  it("deletes only at the expected version", async () => {
    const { store } = make();
    await store.put(job(4));
    await expect(store.delete("OWNER#a", "JOB#j", 3)).rejects.toBeInstanceOf(Conflict);
    await expect(store.delete("OWNER#a", "JOB#none", 0)).rejects.toBeInstanceOf(Conflict);
    await store.delete("OWNER#a", "JOB#j", 4);
    expect(await store.get("OWNER#a", "JOB#j")).toBeUndefined();
  });

  it("applies an atomicPut's checks, puts and removes together", async () => {
    const { store } = make();
    await store.put(vault);
    await store.put(job(1));
    await store.put({ pk: "OWNER#a", sk: "INTENT#x", version: 5 });
    await store.atomicPut([
      { row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } },
      { row: vault, expected: 3, conditionOnly: true },
      { row: job(2), expected: 1 },
      { row: { pk: "OWNER#a", sk: "INTENT#x", version: 5 }, remove: true },
    ]);
    expect(byKey(await store.list("OWNER#a", ""))).toEqual([
      job(2),
      { pk: "OWNER#a", sk: "JOB#new", version: 0 },
      vault,
    ]);
  });

  it.each<[string, AtomicWrite[]]>([
    ["a created row that exists", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: job(0) }]],
    ["a stale update", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: job(3), expected: 2 }]],
    ["a failed check", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: vault, expected: 2, conditionOnly: true }]],
    ["a check of a missing row", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: { pk: "OWNER#a", sk: "VAULT#none", version: 0 }, expected: 0, conditionOnly: true }]],
    ["an absence check of a row that exists", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: { ...vault, version: 0 }, conditionOnly: true, absent: true }]],
    ["a stale remove", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: job(0), remove: true }]],
    ["two puts of one row", [{ row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }, { row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } }]],
    ["a put and a remove of one row", [{ row: job(2), expected: 1 }, { row: job(1), remove: true }]],
    ["a remove and a put of one row", [{ row: job(1), remove: true }, { row: job(2), expected: 1 }]],
  ])("writes nothing when one condition fails: %s", async (_case, writes) => {
    const { store } = make();
    await store.put(vault);
    await store.put(job(1));
    await expect(store.atomicPut(writes)).rejects.toBeInstanceOf(Conflict);
    expect(byKey(await store.list("OWNER#a", ""))).toEqual([job(1), vault]);
  });

  it("passes an absence check of a missing row and writes nothing for it", async () => {
    const { store } = make();
    await store.atomicPut([
      { row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } },
      { row: { pk: "OWNER#a", sk: "SETTINGS#x", version: 0 }, conditionOnly: true, absent: true },
    ]);
    expect(byKey(await store.list("OWNER#a", ""))).toEqual([{ pk: "OWNER#a", sk: "JOB#new", version: 0 }]);
  });

  it("lets a check share a row with its put", async () => {
    const { store } = make();
    await store.put(job(1));
    await store.atomicPut([{ row: job(1), expected: 1, conditionOnly: true }, { row: job(2), expected: 1 }]);
    expect(await store.get("OWNER#a", "JOB#j")).toEqual(job(2));
  });

  it("lists a partition's rows by sort key prefix", async () => {
    const { store } = make();
    for (const sk of ["VAULT#b", "JOB#2", "VAULT#a", "VAULTX", "JOB#1"]) await store.put({ pk: "OWNER#a", sk, version: 0 });
    await store.put({ pk: "OWNER#b", sk: "VAULT#c", version: 0 });
    expect(byKey(await store.list("OWNER#a", "VAULT#")).map((r) => r.sk)).toEqual(["VAULT#a", "VAULT#b"]);
    expect(byKey(await store.list("OWNER#a", "JOB#")).map((r) => r.sk)).toEqual(["JOB#1", "JOB#2"]);
    expect(await store.list("OWNER#c", "")).toEqual([]);
  });

  it("finds every outpoint reservation and nothing else", async () => {
    const { store } = make();
    const reservation = { pk: `OUTPOINT#${"ab".repeat(32)}:0`, sk: "RESERVATION", version: 0, owner: "a", jobId: "j" };
    await store.put(reservation);
    await store.put({ pk: "SCRIPT#ff", sk: "RESERVATION", version: 0 });
    await store.put({ pk: "OUTPOINT#x", sk: "OTHER", version: 0 });
    expect(await store.reservationRows()).toEqual([reservation]);
  });

  // Firestore IAM can't stop a service deleting a document by key, so the store itself keeps
  // reservations create-only: no update, no delete, before any read or write.
  it.each([
    ["an outpoint", { pk: `OUTPOINT#${"ab".repeat(32)}:0`, sk: "RESERVATION", version: 0, owner: "a", jobId: "j" }],
    ["a script", { pk: `SCRIPT#${"cd".repeat(32)}`, sk: "RESERVATION", version: 0, owner: "a", vaultId: "v" }],
  ] as [string, Row][])("creates and checks %s reservation, and never updates or deletes it", async (_kind, reservation) => {
    const { store, db } = make();
    await store.atomicPut([{ row: reservation }, { row: job(0) }]);
    await expect(store.put(reservation)).rejects.toBeInstanceOf(Conflict);
    await store.atomicPut([{ row: reservation, expected: 0, conditionOnly: true }, { row: job(1), expected: 0 }]);
    const calls = db?.calls.length;
    const changed = { ...reservation, version: 1, owner: "b" };
    for (const attempt of [
      () => store.delete(reservation.pk, reservation.sk, 0),
      () => store.put(changed, 0),
      () => store.atomicPut([{ row: changed, expected: 0 }]),
      () => store.atomicPut([{ row: job(2), expected: 1 }, { row: reservation, expected: 0, remove: true }]),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(ReservationImmutable);
    expect(db?.calls.length).toBe(calls);
    expect(await store.get(reservation.pk, reservation.sk)).toEqual(reservation);
    expect((await store.get("OWNER#a", "JOB#j"))?.version).toBe(1);
  });
});

describe("FirestoreStore", () => {
  it("finds every owner's vault rows and nothing else", async () => {
    const { store } = firestore();
    const vaults = [
      { pk: "OWNER#a", sk: "VAULT#1", version: 0 },
      { pk: "OWNER#b", sk: "VAULT#2", version: 0 },
    ];
    for (const row of vaults) await store.put(row);
    await store.put({ pk: "OWNER#a", sk: "JOB#1", version: 0 });
    await store.put({ pk: "SYSTEM#x", sk: "VAULT#3", version: 0 });
    expect(await store.vaultRows()).toEqual(vaults);
  });

  it("queries with the composite indexes the deployment defines: (pk, sk) and (sk, pk)", async () => {
    const { db, store } = firestore();
    await store.list("OWNER#a", "JOB#");
    await store.reservationRows();
    const [list, reservations] = db.calls.filter((call) => call.op === "query").map((call) => call.detail);
    expect(list).toEqual({
      filters: [
        { field: "pk", op: "==", value: "OWNER#a" },
        { field: "sk", op: ">=", value: "JOB#" },
        { field: "sk", op: "<", value: "JOB$" },
      ],
      order: "sk",
      limit: undefined,
    });
    expect(reservations).toEqual({
      filters: [
        { field: "sk", op: "==", value: "RESERVATION" },
        { field: "pk", op: ">=", value: "OUTPOINT#" },
        { field: "pk", op: "<", value: "OUTPOINT$" },
      ],
      order: "pk",
      limit: undefined,
    });
  });

  it("commits an atomicPut once, with its reads and every write in one transaction", async () => {
    const { db, store } = firestore();
    await store.put({ pk: "OWNER#a", sk: "VAULT#v", version: 3 });
    const transaction = vi.spyOn(db, "runTransaction");
    await store.atomicPut([
      { row: { pk: "OWNER#a", sk: "JOB#1", version: 0 } },
      { row: { pk: "OWNER#a", sk: "VAULT#v", version: 3 }, expected: 3, conditionOnly: true },
      { row: { pk: `OUTPOINT#${"ab".repeat(32)}:0`, sk: "RESERVATION", version: 0 } },
    ]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0][1]).toEqual({ maxAttempts: 1 });
    expect(db.calls.filter((call) => call.op === "commit").map((call) => call.detail)).toEqual([1, 2]);
  });

  it("writes a create-only put as one single-attempt transaction, without a read", async () => {
    const { db, store } = firestore();
    const transaction = vi.spyOn(db, "runTransaction");
    await store.put({ pk: "OWNER#a", sk: "EVENT#1", version: 0 });
    expect(transaction.mock.calls.map((call) => call[1])).toEqual([{ maxAttempts: 1 }]);
    expect(db.calls.map((call) => call.op)).toEqual(["commit"]);
  });

  it("turns contention on a row it read into Conflict, without running the transaction again", async () => {
    const { db, store } = firestore();
    await store.put({ pk: "OWNER#a", sk: "VAULT#v", version: 3 });
    // Another writer changes the checked row after this transaction read it, before it commits.
    db.beforeCommit = () => {
      db.beforeCommit = undefined;
      db.write(COLLECTION, recordDocumentId("OWNER#a", "VAULT#v"), { pk: "OWNER#a", sk: "VAULT#v", version: 4, body: "{}" });
    };
    const transaction = vi.spyOn(db, "runTransaction");
    await expect(
      store.atomicPut([
        { row: { pk: "OWNER#a", sk: "JOB#1", version: 0 } },
        { row: { pk: "OWNER#a", sk: "VAULT#v", version: 3 }, expected: 3, conditionOnly: true },
      ]),
    ).rejects.toBeInstanceOf(Conflict);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(doc(db, "OWNER#a", "JOB#1")).toBeUndefined();
  });

  it("reports a refused commit with its gRPC code and the kinds of the rows it wrote", async () => {
    const { db, store } = firestore();
    await store.put({ pk: "OWNER#bc1qowner", sk: "VAULT#v", version: 3 });
    db.beforeCommit = () => {
      db.beforeCommit = undefined;
      db.write(COLLECTION, recordDocumentId("OWNER#bc1qowner", "VAULT#v"), { pk: "OWNER#bc1qowner", sk: "VAULT#v", version: 4, body: "{}" });
    };
    const error = await store.atomicPut([
      { row: { pk: "OWNER#bc1qowner", sk: "JOB#1", version: 0 } },
      { row: { pk: "OWNER#bc1qowner", sk: "VAULT#v", version: 3 }, expected: 3, conditionOnly: true },
    ]).catch((e: Conflict) => e);
    expect(error).toBeInstanceOf(Conflict);
    expect((error as Conflict).details).toEqual({ check: "commit", rows: ["OWNER/JOB", "OWNER/VAULT"], grpcCode: 10 });
    expect(JSON.stringify((error as Conflict).details)).not.toContain("bc1qowner");
  });

  it("names only a key's upper-case tag as its kind", () => {
    expect(keyKinds("OWNER#bc1qowner", "JOB#job-1")).toBe("OWNER/JOB");
    expect(keyKinds("SYSTEM#RUNPOD#endpoint", "ADMISSION")).toBe("SYSTEM/ADMISSION");
    expect(keyKinds("bc1qowner", "job-1#x")).toBe("OTHER/OTHER");
  });

  it("turns a create that meets an existing row at commit into Conflict", async () => {
    const { db, store } = firestore();
    db.beforeCommit = () => {
      db.beforeCommit = undefined;
      db.write(COLLECTION, recordDocumentId("OWNER#a", "JOB#1"), { pk: "OWNER#a", sk: "JOB#1", version: 0, body: "{}" });
    };
    await expect(store.atomicPut([{ row: { pk: "OWNER#a", sk: "JOB#1", version: 0 } }])).rejects.toBeInstanceOf(Conflict);
  });

  it.each([
    ["a read", "get"],
    ["a commit", "commit"],
  ] as const)("propagates any other failure of %s unchanged", async (_name, op) => {
    for (const code of [3, 4, 7, 8, 9, 13, 14, 16, undefined]) {
      const { db, store } = firestore();
      await store.put({ pk: "OWNER#a", sk: "JOB#1", version: 0 });
      const failure = code === undefined ? new Error("client failure") : grpcError(code);
      db.fail(op, failure);
      await expect(store.atomicPut([{ row: { pk: "OWNER#a", sk: "JOB#1", version: 1 }, expected: 0 }])).rejects.toBe(failure);
      db.fail(op, failure);
      await expect(store.put({ pk: "OWNER#a", sk: "JOB#1", version: 1 }, 0)).rejects.toBe(failure);
      db.fail(op, failure);
      await expect(store.delete("OWNER#a", "JOB#1", 0)).rejects.toBe(failure);
      expect(doc(db, "OWNER#a", "JOB#1")?.version).toBe(0);
    }
  });

  it("propagates a create-only put's failure unchanged unless the row exists", async () => {
    for (const code of [4, 7, 10, 14]) {
      const { db, store } = firestore();
      const failure = grpcError(code);
      db.fail("commit", failure);
      await expect(store.put({ pk: "OWNER#a", sk: "EVENT#1", version: 0 })).rejects.toBe(failure);
    }
    const { db, store } = firestore();
    const failure = grpcError(7);
    db.fail("get", failure);
    await expect(store.get("OWNER#a", "JOB#1")).rejects.toBe(failure);
    db.fail("query", failure);
    await expect(store.list("OWNER#a", "JOB#")).rejects.toBe(failure);
  });

  it("stops waiting for a put when its signal aborts, though the write may still land", async () => {
    const { db, store } = firestore();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const run = FakeFirestore.prototype.runTransaction;
    vi.spyOn(FakeFirestore.prototype, "runTransaction").mockImplementation(async function (this: FakeFirestore, ...args) {
      await held;
      return run.apply(this, args);
    } as typeof run);
    const cancel = new AbortController();
    const put = store.put({ pk: "OWNER#a", sk: "EVENT#1", version: 0 }, undefined, { signal: cancel.signal });
    cancel.abort(new Error("timed out"));
    await expect(put).rejects.toThrow("timed out");
    release();
    await vi.waitFor(() => expect(doc(db, "OWNER#a", "EVENT#1")).toBeDefined());
    // A retry finds the row the cancelled attempt wrote.
    await expect(store.put({ pk: "OWNER#a", sk: "EVENT#1", version: 0 })).rejects.toBeInstanceOf(Conflict);
    // An already-aborted signal sends nothing.
    await expect(store.put({ pk: "OWNER#a", sk: "EVENT#2", version: 0 }, undefined, { signal: cancel.signal })).rejects.toThrow(
      "timed out",
    );
    expect(doc(db, "OWNER#a", "EVENT#2")).toBeUndefined();
  });

  it("refuses an owner event's transaction as Conflict, with the event row in the same transaction", async () => {
    const { db, store } = firestore();
    await store.put({ pk: "OWNER#test", sk: "JOB#test", version: 1, job: { id: "test", status: "queued", stage: "pinning" } });
    const recorded = recordOwnerEvents(store);
    const job = { pk: "OWNER#test", sk: "JOB#test", version: 2, job: { id: "test", status: "searching", stage: "pinning" } };
    await expect(recorded.atomicPut([{ row: job, expected: 0 }])).rejects.toBeInstanceOf(Conflict);
    expect([...db.documents(COLLECTION).values()].map(({ data }) => data.sk)).toEqual(["JOB#test"]);
  });
});

// A commit that was applied but whose answer was lost, then resent by the client: the resent commit
// fails as a condition would. The store reads the write back and reports the outcome it finds.
describe("FirestoreStore after a lost commit answer", () => {
  const job = (version: number, extra: Record<string, unknown> = {}): Row => ({ pk: "OWNER#a", sk: "JOB#j", version, ...extra });
  const resent = [
    ["as Firestore answers it", undefined],
    ["with ALREADY_EXISTS", grpcError(6)],
    ["with ABORTED", grpcError(10)],
    ["with FAILED_PRECONDITION", grpcError(9)],
  ] as const;

  it.each(resent)("reports a create-only put that landed as done, resent %s", async (_case, error) => {
    const { db, store } = firestore();
    db.loseAnswer(error);
    await store.put(job(0));
    expect(await store.get("OWNER#a", "JOB#j")).toEqual(job(0));
  });

  it.each(resent)("reports a versioned put that landed as done, resent %s", async (_case, error) => {
    const { db, store } = firestore();
    await store.put(job(0));
    db.loseAnswer(error);
    await store.put(job(1, { status: "queued" }), 0);
    expect(await store.get("OWNER#a", "JOB#j")).toEqual(job(1, { status: "queued" }));
  });

  it.each(resent)("reports an atomicPut that landed as done, resent %s", async (_case, error) => {
    const { db, store } = firestore();
    await store.put(job(1));
    await store.put({ pk: "OWNER#a", sk: "INTENT#x", version: 5 });
    db.loseAnswer(error);
    await store.atomicPut([
      { row: { pk: `OUTPOINT#${"ab".repeat(32)}:0`, sk: "RESERVATION", version: 0 } },
      { row: job(2), expected: 1 },
      { row: { pk: "OWNER#a", sk: "INTENT#x", version: 5 }, remove: true },
    ]);
    expect(byKey(await store.list("OWNER#a", ""))).toEqual([job(2)]);
  });

  it("still reports Conflict when the row it finds is another write's", async () => {
    const { db, store } = firestore();
    await store.put(job(0, { by: "other" }));
    db.fail("commit", grpcError(6));
    await expect(store.put(job(0))).rejects.toBeInstanceOf(Conflict);
    // A versioned put whose row another write replaced before it committed.
    await store.put(job(1), 0);
    db.beforeCommit = () => {
      db.beforeCommit = undefined;
      db.write(COLLECTION, recordDocumentId("OWNER#a", "JOB#j"), { pk: "OWNER#a", sk: "JOB#j", version: 2, body: "{}", writeId: "other" });
    };
    await expect(store.put(job(2), 1)).rejects.toBeInstanceOf(Conflict);
  });

  it("checks an atomicPut's removed rows too: one that is back is Conflict", async () => {
    const { db, store } = firestore();
    await store.put({ pk: "OWNER#a", sk: "INTENT#x", version: 5 });
    db.loseAnswer();
    // The read-back finds the put, and the removed row written again by another writer.
    const commit = db.runTransaction.bind(db);
    vi.spyOn(db, "runTransaction").mockImplementationOnce(async (update, options) => {
      try {
        return await commit(update, options);
      } finally {
        db.write(COLLECTION, recordDocumentId("OWNER#a", "INTENT#x"), { pk: "OWNER#a", sk: "INTENT#x", version: 0, body: "{}" });
      }
    });
    await expect(
      store.atomicPut([
        { row: { pk: "OWNER#a", sk: "JOB#new", version: 0 } },
        { row: { pk: "OWNER#a", sk: "INTENT#x", version: 5 }, remove: true },
      ]),
    ).rejects.toBeInstanceOf(Conflict);
  });

  it("keeps Conflict for a remove-only write, which it can't verify", async () => {
    const { db, store } = firestore();
    await store.put(job(4));
    db.loseAnswer();
    await expect(store.delete("OWNER#a", "JOB#j", 4)).rejects.toBeInstanceOf(Conflict);
    expect(await store.get("OWNER#a", "JOB#j")).toBeUndefined();
    await store.put(job(0));
    await store.put({ pk: "OWNER#a", sk: "INTENT#x", version: 5 });
    db.loseAnswer();
    await expect(
      store.atomicPut([
        { row: job(0), expected: 0, conditionOnly: true },
        { row: { pk: "OWNER#a", sk: "INTENT#x", version: 5 }, remove: true },
      ]),
    ).rejects.toBeInstanceOf(Conflict);
  });

  it("reports an unknown outcome, never Conflict or success, when it can't read the write back", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, store } = firestore();
    await store.put(job(0));
    // The read-back (a plain document read) fails; the transaction's own reads don't.
    vi.spyOn(FakeDoc.prototype, "get").mockRejectedValue(grpcError(14));
    for (const write of [
      () => store.put({ pk: "OWNER#a", sk: "JOB#k", version: 0 }),
      () => store.put(job(1), 0),
      () => store.atomicPut([{ row: { pk: "OWNER#a", sk: "JOB#l", version: 0 } }, { row: job(2), expected: 1 }]),
    ]) {
      db.loseAnswer();
      await expect(write()).rejects.toBeInstanceOf(WriteOutcomeUnknown);
    }
    // And a write that failed before it committed: its outcome is as unknown to the read-back.
    db.fail("commit", grpcError(6));
    await expect(store.put({ pk: "OWNER#a", sk: "JOB#m", version: 0 })).rejects.toBeInstanceOf(WriteOutcomeUnknown);
    expect(JSON.parse(String(logged.mock.calls[0][0]))).toEqual({ records: "write_outcome_unknown", error: "Error" });
  });

  it("propagates a failure that didn't land unchanged when it isn't a condition", async () => {
    const { db, store } = firestore();
    const failure = grpcError(9);
    db.fail("commit", failure);
    await expect(store.put(job(0))).rejects.toBe(failure);
    expect(await store.get("OWNER#a", "JOB#j")).toBeUndefined();
  });
});

describe("the records client", () => {
  it("gives Commit no request-level retry, and keeps the other RPCs' retries", async () => {
    const settings = recordsSettings({ GOOGLE_CLOUD_PROJECT: "p", FIRESTORE_DATABASE: "d" });
    expect(settings).toEqual({ projectId: "p", databaseId: "d", clientConfig: COMMIT_WITHOUT_RETRY });
    // The same construction the Firestore client's generated client makes from its settings.
    const load = createRequire(require.resolve("@google-cloud/firestore"));
    const gax = load("google-gax") as typeof import("google-gax");
    const config = load("@google-cloud/firestore-api/build/src/v1/firestore_client_config.json");
    const base = gax.constructSettings("google.firestore.v1.Firestore", config, {}, gax.Status);
    const tuned = gax.constructSettings("google.firestore.v1.Firestore", config, settings.clientConfig, gax.Status);
    expect(base.commit.retry.retryCodes).toEqual([gax.Status.RESOURCE_EXHAUSTED, gax.Status.UNAVAILABLE]);
    expect(tuned.commit.retry.retryCodes).toEqual([]);
    expect(tuned.batchGetDocuments.retry.retryCodes).toEqual(base.batchGetDocuments.retry.retryCodes);
  });
});
