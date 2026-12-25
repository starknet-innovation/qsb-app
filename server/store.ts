import { randomUUID } from "node:crypto";
import { Firestore, Timestamp, type DocumentData, type DocumentReference, type Query, type Transaction } from "@google-cloud/firestore";
export type Row = {
  pk: string;
  sk: string;
  version: number;
  expiresAt?: number;
  [key: string]: unknown;
};
export interface Store {
  get(pk: string, sk: string): Promise<Row | undefined>;
  /** `signal` stops waiting for the write; a write it stops may or may not have been applied. */
  put(row: Row, expected?: number, options?: { signal?: AbortSignal }): Promise<void>;
  delete(pk: string, sk: string, expected: number): Promise<void>;
  list(pk: string, prefix: string): Promise<Row[]>;
  /** The first `limit` rows of `list`, by sort key, after the sort key `prefix + after` when given. */
  listPage(pk: string, prefix: string, page: { after?: string; limit: number }): Promise<Row[]>;
  reservationRows(): Promise<Row[]>;
  atomicPut(writes: AtomicWrite[]): Promise<void>;
}
export type AtomicWrite = {
  row: Row;
  expected?: number;
  /** Check the row's version without writing it. */
  conditionOnly?: boolean;
  /** With conditionOnly: check that no such row exists, instead of its version. */
  absent?: boolean;
  /** Remove the row in the same transaction, under the same version check. */
  remove?: boolean;
};

export function isReservationRow(row: Row): boolean {
  return row.sk === "RESERVATION" && row.pk.startsWith("OUTPOINT#");
}
export function isVaultRow(row: Row): boolean {
  return row.pk.startsWith("OWNER#") && row.sk.startsWith("VAULT#");
}

/**
 * What a store knows about a refused write, for diagnostics: identifiers and versions only. `check` is
 * `version` when the store read the row and its version didn't match, `duplicate` when one atomicPut
 * names a row twice, `commit` when Firestore refused the commit (gRPC `grpcCode`) and the write wasn't
 * found to have landed (see FirestoreStore). `rows` are the kinds of the rows involved (keyKinds),
 * never their keys. `expected` and `stored` are versions, null for no row.
 */
export type ConflictDetails = {
  check: "version" | "duplicate" | "commit";
  rows: string[];
  expected?: number | null;
  stored?: number | null;
  grpcCode?: number;
};
export class Conflict extends Error {
  constructor(
    message?: string,
    readonly details?: ConflictDetails,
  ) {
    super(message);
  }
}
/**
 * A row's kind: the part of each key before its first `#` (`OWNER/JOB`), or the whole key when it
 * has none (`ADMISSION`), so it names no owner, address or ID. A part that isn't an upper-case tag is
 * reported as `OTHER`.
 */
export function keyKinds(pk: string, sk: string): string {
  const kind = (key: string) => {
    const head = key.split("#", 1)[0];
    return /^[A-Z_]{1,32}$/.test(head) ? head : "OTHER";
  };
  return `${kind(pk)}/${kind(sk)}`;
}
/**
 * A failed version check's details: `expected` and `stored` undefined for "no row". `duplicate`: the
 * write set names the row twice, whatever its version.
 */
function versionCheck(
  row: { pk: string; sk: string },
  expected: number | undefined,
  stored: number | undefined,
  duplicate = false,
): ConflictDetails {
  return { check: duplicate ? "duplicate" : "version", rows: [keyKinds(row.pk, row.sk)], expected: expected ?? null, stored: stored ?? null };
}

/**
 * A new job's reservation rows: one per outpoint, keyed by its lowercase txid. Each is
 * written create-only, so a second job for the same outpoint conflicts.
 * A reservation an older writer stored under a mixed-case txid must be resolved first.
 */
export async function canonicalReservationWrites(
  store: Store,
  reservations: { owner: string; jobId: string; txid: string; vout: number }[],
): Promise<AtomicWrite[]> {
  for (const point of reservations) {
    if (point.txid === point.txid.toLowerCase()) continue;
    const legacy = await store.get(
      `OUTPOINT#${point.txid}:${point.vout}`,
      "RESERVATION",
    );
    if (legacy) throw new Conflict("ReservationAliasUnresolved");
  }
  return reservations.map((point) => ({
    row: {
      pk: `OUTPOINT#${point.txid.toLowerCase()}:${point.vout}`,
      sk: "RESERVATION",
      version: 0,
      owner: point.owner,
      jobId: point.jobId,
    },
  }));
}

/**
 * A vault's script reservation: one row per script on this deployment, keyed by the script's
 * SHA-256 (the vault's checked, lowercase `scriptHash`). It is written create-only,
 * with the vault row at registration, by an unreserved vault's first deposit write, or by the
 * operator's backfill, so a second vault for the same script, by any owner, conflicts.
 */
export function scriptReservation(owner: string, vault: { id: string; scriptHash: string }): Row {
  return {
    pk: `SCRIPT#${vault.scriptHash}`,
    sk: "RESERVATION",
    version: 0,
    owner,
    vaultId: vault.id,
  };
}

const rowKey = (pk: string, sk: string) => `${pk}|${sk}`;

/** An outpoint or script reservation's partition. */
export function isReservationKey(pk: string): boolean {
  return pk.startsWith("OUTPOINT#") || pk.startsWith("SCRIPT#");
}
/**
 * Reservations are only ever created (create-only) or checked, never updated or deleted. The
 * database's IAM can't limit a service to that by key, so every store refuses any other write to
 * a reservation before it reads or writes anything.
 */
export class ReservationImmutable extends Error {
  constructor() {
    super("ReservationImmutable");
    this.name = "ReservationImmutable";
  }
}
function refuseReservationChange(writes: { pk: string; changes: boolean }[]) {
  if (writes.some(({ pk, changes }) => changes && isReservationKey(pk))) throw new ReservationImmutable();
}
const atomicChanges = (writes: AtomicWrite[]) =>
  writes.map(({ row, expected, conditionOnly, remove }) => ({
    pk: row.pk,
    changes: Boolean(remove) || (!conditionOnly && expected !== undefined),
  }));

/**
 * The conditions of one atomicPut, against the versions stored before it (undefined: no row). A put
 * without `expected` needs no row, any other write the expected version (a remove or a check without
 * one, the row's own); an `absent` check needs no row. Each row takes at most one put or remove; a check may share a row with one.
 * Throws Conflict on the first failed condition, so nothing is written.
 */
function checkAtomicWrites(writes: AtomicWrite[], version: (key: string) => number | undefined) {
  const seen = new Set<string>();
  for (const { row, expected, conditionOnly, absent, remove } of writes) {
    const key = rowKey(row.pk, row.sk),
      stored = version(key);
    if (remove) {
      if (seen.has(key) || stored !== (expected ?? row.version))
        throw new Conflict("Concurrent update", versionCheck(row, expected ?? row.version, stored, seen.has(key)));
      seen.add(key);
      continue;
    }
    if (conditionOnly) {
      const wanted = absent ? undefined : (expected ?? row.version);
      if (stored !== wanted)
        throw new Conflict("Input reserved or concurrent update", versionCheck(row, wanted, stored));
      continue;
    }
    if (seen.has(key) || (expected === undefined ? stored !== undefined : stored !== expected))
      throw new Conflict("Input reserved or concurrent update", versionCheck(row, expected, stored, seen.has(key)));
    seen.add(key);
  }
}

export class MemoryStore implements Store {
  readonly rows = new Map<string, Row>();
  async atomicPut(writes: AtomicWrite[]) {
    refuseReservationChange(atomicChanges(writes));
    checkAtomicWrites(writes, (key) => this.rows.get(key)?.version);
    for (const { row, conditionOnly, remove } of writes) {
      const key = rowKey(row.pk, row.sk);
      if (remove) this.rows.delete(key);
      else if (!conditionOnly) this.rows.set(key, structuredClone(row));
    }
  }
  async get(pk: string, sk: string) {
    const r = this.rows.get(`${pk}|${sk}`);
    if (r?.expiresAt && r.expiresAt < Date.now() / 1000) return;
    return r ? structuredClone(r) : undefined;
  }
  async put(row: Row, expected?: number, _options?: { signal?: AbortSignal }) {
    refuseReservationChange([{ pk: row.pk, changes: expected !== undefined }]);
    const k = `${row.pk}|${row.sk}`,
      old = this.rows.get(k);
    if (expected === undefined ? old !== undefined : old?.version !== expected)
      throw new Conflict("Concurrent update", versionCheck(row, expected, old?.version));
    this.rows.set(k, structuredClone(row));
  }
  async delete(pk: string, sk: string, expected: number) {
    refuseReservationChange([{ pk, changes: true }]);
    const k = `${pk}|${sk}`;
    const current = this.rows.get(k);
    if (current?.version !== expected) throw new Conflict("Concurrent update", versionCheck({ pk, sk }, expected, current?.version));
    this.rows.delete(k);
  }
  async list(pk: string, prefix: string) {
    return [...this.rows.values()]
      .filter((r) => r.pk === pk && r.sk.startsWith(prefix))
      .map((r) => structuredClone(r));
  }
  async listPage(pk: string, prefix: string, { after, limit }: { after?: string; limit: number }) {
    return (await this.list(pk, prefix))
      .filter((row) => after === undefined || row.sk > prefix + after)
      .sort((a, b) => (a.sk < b.sk ? -1 : 1))
      .slice(0, limit);
  }
  async reservationRows(): Promise<Row[]> {
    return [...this.rows.values()]
      .filter(isReservationRow)
      .map((row) => structuredClone(row));
  }
  /** Every owner's vault rows, for the operator's script-reservation backfill. */
  async vaultRows(): Promise<Row[]> {
    return [...this.rows.values()].filter(isVaultRow).map((row) => structuredClone(row));
  }
}

/** The Firestore calls FirestoreStore makes. Tests run it against an in-process fake (tests/firestore-fake.ts). */
export type RecordsDatabase = Pick<Firestore, "collection" | "runTransaction">;

/** gRPC status codes Firestore reports for a failed condition. */
const ALREADY_EXISTS = 6;
const ABORTED = 10;

/**
 * A write whose outcome the store couldn't establish: its commit failed, and reading the rows back
 * to see whether it landed failed too. It may or may not have been applied.
 */
export class WriteOutcomeUnknown extends Error {
  constructor(options?: { cause?: unknown }) {
    super("WriteOutcomeUnknown", options);
    this.name = "WriteOutcomeUnknown";
  }
}

/**
 * The Firestore client's Commit RPC, without its request-level retry. By default the client resends a
 * commit that failed with UNAVAILABLE or RESOURCE_EXHAUSTED; a commit that was applied but whose answer
 * was lost then comes back as ALREADY_EXISTS or ABORTED, which reads as a Conflict. This override (a
 * google-gax client configuration, which Firestore passes to its client) gives Commit no retry codes, so
 * such a failure surfaces as the error itself: an unknown outcome. It covers the commits the store makes,
 * all of which are transactions (runTransaction with maxAttempts 1): a WriteBatch's own commit, which
 * `DocumentReference.create` uses, sets its retry codes per call and isn't covered, so the store doesn't
 * use it.
 */
export const COMMIT_WITHOUT_RETRY = {
  interfaces: {
    "google.firestore.v1.Firestore": {
      retry_codes: { qsb_commit_no_retry: [] as string[] },
      methods: { Commit: { retry_codes_name: "qsb_commit_no_retry" } },
    },
  },
};

/**
 * A record's document: `body` holds the whole row as JSON and is what a read returns. `pk`, `sk` and
 * `version` are copied for queries and conditions, `expireAt` for the collection's TTL policy, and the
 * webhook due-delivery fields for the dispatcher's query (server/webhook-dispatcher.ts). `writeId` is
 * the random ID of the write that stored this version, outside `body`, so a write that failed can
 * tell whether it landed anyway (FirestoreStore).
 */
function recordDocument(row: Row, writeId: string): DocumentData {
  return {
    pk: row.pk,
    sk: row.sk,
    version: row.version,
    body: JSON.stringify(row),
    writeId,
    ...(typeof row.expiresAt === "number" && Number.isFinite(row.expiresAt)
      ? { expireAt: Timestamp.fromMillis(row.expiresAt * 1000) }
      : {}),
    ...(row.webhookQueue !== undefined ? { webhookQueue: row.webhookQueue } : {}),
    ...(row.webhookDueAt !== undefined ? { webhookDueAt: row.webhookDueAt } : {}),
  };
}
const recordRow = (data: DocumentData | undefined): Row => JSON.parse(data!.body as string) as Row;
/** One document per row: its keys, each URI-encoded, so no key can contain the path separator. */
export const recordDocumentId = (pk: string, sk: string) => `${encodeURIComponent(pk)}|${encodeURIComponent(sk)}`;
/** The least string greater than every string that starts with `prefix`, if there is one. */
function prefixEnd(prefix: string): string | undefined {
  const points = [...prefix];
  while (points.length) {
    const last = points.pop()!.codePointAt(0)!;
    if (last === 0x10ffff) continue;
    return points.join("") + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
  }
}

/** Resolves as `work` does, or rejects once `signal` aborts. Firestore can't cancel a write, so it may still land. */
function untilAborted(work: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work();
  if (signal.aborted) return Promise.reject(signal.reason);
  const running = work();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    running.then(
      () => (signal.removeEventListener("abort", abort), resolve()),
      (error) => (signal.removeEventListener("abort", abort), reject(error)),
    );
  });
}

/** What one write changes: the documents it stores (puts) and the ones it removes. */
type WriteSet = { puts: DocumentReference[]; removes: DocumentReference[] };

/**
 * Records in one Firestore collection, one document per row (recordDocument), keyed by recordDocumentId.
 * Every write is one transaction that runs once (maxAttempts 1): conditional writes read the rows they
 * check and write only if every condition holds; a create-only put writes without reading. A failed
 * condition, a create that meets an existing row, or a transaction Firestore aborted for contention
 * throws Conflict.
 *
 * Each write stores a fresh random `writeId` on every document it puts. A commit that was applied but
 * whose answer was lost, if anything resent it, comes back as ALREADY_EXISTS or ABORTED, which would
 * read as a Conflict for the caller's own write. So when a write fails, the store reads its documents
 * back: if every put holds this write's ID and every removed document is absent, the write landed and
 * the store reports success. Otherwise a condition failure is Conflict and any other error propagates
 * unchanged. If that read fails, the write's outcome is unknown: WriteOutcomeUnknown, never Conflict and
 * never success. A write with no puts (a delete, or an atomicPut of removes and checks only) leaves
 * nothing to recognise, so it can't be verified: it fails as the commit did.
 *
 * The deployment's client doesn't resend commits (COMMIT_WITHOUT_RETRY). The read-back stays: it is what
 * makes a Conflict mean another writer won whatever retries happen below the store (a later client
 * version, another transport), and it turns a lost answer to a commit that did land into a success.
 */
export class FirestoreStore implements Store {
  constructor(
    private db: RecordsDatabase,
    private collectionName: string,
  ) {}
  private get records() {
    return this.db.collection(this.collectionName);
  }
  private doc(pk: string, sk: string) {
    return this.records.doc(recordDocumentId(pk, sk));
  }
  /**
   * Runs `update` as one transaction that writes `writes` under `writeId`. `conflicts` are the gRPC
   * codes that mean a failed condition for this write. `rows` are the kinds of the rows it involves
   * (keyKinds), for a refused commit's Conflict details.
   */
  private async transaction(
    update: (tx: Transaction) => Promise<void>,
    writes: WriteSet,
    writeId: string,
    rows: string[],
    conflicts: readonly number[] = [ABORTED, ALREADY_EXISTS],
  ) {
    try {
      await this.db.runTransaction(update, { maxAttempts: 1 });
    } catch (error) {
      // A condition this transaction read and found failed: it committed nothing.
      if (error instanceof Conflict) throw error;
      if (await this.landed(writes, writeId, error)) return;
      const code = (error as { code?: unknown }).code;
      if (typeof code === "number" && conflicts.includes(code))
        throw new Conflict("Input reserved or concurrent update", { check: "commit", rows, grpcCode: code });
      throw error;
    }
  }
  /** Whether a failed write landed after all; throws WriteOutcomeUnknown if that can't be read. */
  private async landed({ puts, removes }: WriteSet, writeId: string, failure: unknown): Promise<boolean> {
    // Without a put there is no write ID to find: removes alone can't be told from another writer's.
    if (!puts.length) return false;
    let snapshots;
    try {
      snapshots = await Promise.all([...puts, ...removes].map((ref) => ref.get()));
    } catch (error) {
      console.error(JSON.stringify({ records: "write_outcome_unknown", error: (failure as Error)?.name ?? "Error" }));
      throw new WriteOutcomeUnknown({ cause: error });
    }
    return snapshots.every((snapshot, i) =>
      i < puts.length ? snapshot.exists && snapshot.get("writeId") === writeId : !snapshot.exists,
    );
  }
  async atomicPut(writes: AtomicWrite[]) {
    refuseReservationChange(atomicChanges(writes));
    if (!writes.length) return;
    const writeId = randomUUID();
    const refs = new Map(writes.map(({ row }) => [rowKey(row.pk, row.sk), this.doc(row.pk, row.sk)]));
    const ref = (row: Row) => refs.get(rowKey(row.pk, row.sk))!;
    const changed: WriteSet = {
      puts: writes.filter((w) => !w.remove && !w.conditionOnly).map((w) => ref(w.row)),
      removes: writes.filter((w) => w.remove).map((w) => ref(w.row)),
    };
    await this.transaction(async (tx) => {
      const keys = [...new Set(writes.map(({ row }) => rowKey(row.pk, row.sk)))];
      const snapshots = await tx.getAll(...keys.map((key) => refs.get(key)!));
      const versions = new Map(
        keys.map((key, i) => [key, snapshots[i].exists ? (snapshots[i].get("version") as number) : undefined]),
      );
      checkAtomicWrites(writes, (key) => versions.get(key));
      for (const { row, expected, conditionOnly, remove } of writes) {
        if (remove) tx.delete(ref(row));
        else if (conditionOnly) continue;
        else if (expected === undefined) tx.create(ref(row), recordDocument(row, writeId));
        else tx.set(ref(row), recordDocument(row, writeId));
      }
    }, changed, writeId, [...new Set(writes.map(({ row }) => keyKinds(row.pk, row.sk)))]);
  }
  async get(pk: string, sk: string) {
    const snapshot = await this.doc(pk, sk).get();
    if (!snapshot.exists) return;
    const row = recordRow(snapshot.data());
    if (row.expiresAt && row.expiresAt < Date.now() / 1000) return;
    return row;
  }
  async put(row: Row, expected?: number, options: { signal?: AbortSignal } = {}) {
    refuseReservationChange([{ pk: row.pk, changes: expected !== undefined }]);
    const ref = this.doc(row.pk, row.sk);
    const writeId = randomUUID();
    const rows = [keyKinds(row.pk, row.sk)];
    await untilAborted(async () => {
      if (expected !== undefined)
        return this.transaction(async (tx) => {
          const current = await tx.get(ref);
          if (!current.exists || current.get("version") !== expected)
            throw new Conflict("Concurrent update", versionCheck(row, expected, current.exists ? current.get("version") : undefined));
          tx.set(ref, recordDocument(row, writeId));
        }, { puts: [ref], removes: [] }, writeId, rows);
      // Create-only, without a read: only an existing row is a Conflict.
      return this.transaction(async (tx) => {
        tx.create(ref, recordDocument(row, writeId));
      }, { puts: [ref], removes: [] }, writeId, rows, [ALREADY_EXISTS]);
    }, options.signal);
  }
  async delete(pk: string, sk: string, expected: number) {
    refuseReservationChange([{ pk, changes: true }]);
    const ref = this.doc(pk, sk);
    // A remove-only write: a lost answer can't be verified (see the class), so it fails as committed.
    await this.transaction(async (tx) => {
      const current = await tx.get(ref);
      if (!current.exists || current.get("version") !== expected)
        throw new Conflict("Concurrent update", versionCheck({ pk, sk }, expected, current.exists ? current.get("version") : undefined));
      tx.delete(ref);
    }, { puts: [], removes: [ref] }, randomUUID(), [keyKinds(pk, sk)]);
  }
  private async rows(query: Query): Promise<Row[]> {
    return (await query.get()).docs.map((doc) => recordRow(doc.data()));
  }
  /** A partition's rows whose sort key starts with `prefix`, by sort key; expired rows included. Index (pk, sk). */
  async list(pk: string, prefix: string) {
    return (await this.rows(this.prefixQuery(pk, prefix))).filter((row) => row.pk === pk && row.sk.startsWith(prefix));
  }
  /** Same index as `list`; reads only the page's rows. */
  async listPage(pk: string, prefix: string, { after, limit }: { after?: string; limit: number }) {
    return this.rows(this.prefixQuery(pk, prefix, after).limit(limit));
  }
  private prefixQuery(pk: string, prefix: string, after?: string): Query {
    let query: Query = this.records.where("pk", "==", pk);
    const end = prefixEnd(prefix);
    if (after !== undefined) query = query.where("sk", ">", prefix + after);
    else if (prefix) query = query.where("sk", ">=", prefix);
    if (prefix && end) query = query.where("sk", "<", end);
    return query.orderBy("sk");
  }
  /** Every outpoint reservation. Index (sk, pk). */
  async reservationRows(): Promise<Row[]> {
    const query = this.records
      .where("sk", "==", "RESERVATION")
      .where("pk", ">=", "OUTPOINT#")
      .where("pk", "<", prefixEnd("OUTPOINT#")!)
      .orderBy("pk");
    return (await this.rows(query)).filter(isReservationRow);
  }
  /** Every owner's vault rows, for the operator's script-reservation backfill. */
  async vaultRows(): Promise<Row[]> {
    const query = this.records.where("sk", ">=", "VAULT#").where("sk", "<", prefixEnd("VAULT#")!).orderBy("sk");
    return (await this.rows(query)).filter(isVaultRow);
  }
}

/** The deployment's Firestore database: GOOGLE_CLOUD_PROJECT's FIRESTORE_DATABASE, else its default database. */
export function recordsDatabase(): Firestore {
  return new Firestore(recordsSettings());
}
/** The records client's settings: the deployment's database, and commits without the client's retry. */
export function recordsSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    ...(env.GOOGLE_CLOUD_PROJECT ? { projectId: env.GOOGLE_CLOUD_PROJECT } : {}),
    databaseId: env.FIRESTORE_DATABASE || "(default)",
    clientConfig: COMMIT_WITHOUT_RETRY,
  };
}
/** Firestore's RECORDS_COLLECTION when it's set; otherwise this process's own memory (local runs, tests). */
export const store: Store = process.env.RECORDS_COLLECTION
  ? new FirestoreStore(recordsDatabase(), process.env.RECORDS_COLLECTION)
  : new MemoryStore();
