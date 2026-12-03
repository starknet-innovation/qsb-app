import type { RecordsDatabase } from "../server/store";

/**
 * An in-process stand-in for the part of Firestore that FirestoreStore and the webhook dispatcher
 * use, with Firestore's semantics for it:
 * - `create` fails with ALREADY_EXISTS (6) on an existing document; `set` replaces the document.
 * - A transaction reads before it writes, and commits all its writes or none. If a document it
 *   read changed before it commits, the commit fails with ABORTED (10), and runTransaction runs
 *   the function again up to `maxAttempts` (5 by default), as the client library does; an error
 *   the function throws is returned at once.
 * - Queries: `==`, `<`, `<=`, `>`, `>=` on one field each, values of the same type only, strings
 *   in UTF-8 byte order; `orderBy` (ascending), `limit`, `select`.
 * `fail` makes the next calls of an operation throw a given error; `beforeCommit` runs just before a
 * transaction commits, so a test can change documents between a transaction's reads and its commit.
 * `loseAnswer` makes the next transaction's commit apply, lose its answer, and be resent, as the
 * client's request-level retry does: the resent commit meets the documents the first one wrote and
 * fails as Firestore would (ABORTED for a document it read, ALREADY_EXISTS for one it creates), or
 * with the given error.
 */
export class FakeFirestore {
  readonly collections = new Map<string, Map<string, { data: Record<string, unknown>; revision: number }>>();
  private revision = 0;
  private failures: { op: Operation; error: unknown }[] = [];
  private lostAnswers: (unknown | undefined)[] = [];
  beforeCommit?: () => void;
  readonly calls: { op: Operation; collection: string; detail?: unknown }[] = [];

  /** The next call of `op` throws `error`. */
  fail(op: Operation, error: unknown) {
    this.failures.push({ op, error });
  }
  /** The next transaction commit applies, then its resent copy fails: with `error` when given. */
  loseAnswer(error?: unknown) {
    this.lostAnswers.push(error);
  }
  maybeFail(op: Operation) {
    const i = this.failures.findIndex((f) => f.op === op);
    if (i >= 0) throw this.failures.splice(i, 1)[0].error;
  }
  documents(name: string) {
    let docs = this.collections.get(name);
    if (!docs) this.collections.set(name, (docs = new Map()));
    return docs;
  }
  collection(name: string) {
    return new FakeQuery(this, name, [], undefined, undefined, undefined);
  }
  write(name: string, id: string, data: Record<string, unknown> | undefined) {
    const docs = this.documents(name);
    if (data === undefined) docs.delete(id);
    else docs.set(id, { data: { ...data }, revision: ++this.revision });
  }
  async runTransaction<T>(update: (tx: FakeTransaction) => Promise<T>, options: { maxAttempts?: number } = {}) {
    const attempts = options.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      const tx = new FakeTransaction(this);
      const result = await update(tx);
      try {
        this.maybeFail("commit");
        this.beforeCommit?.();
        tx.commit();
        this.calls.push({ op: "commit", collection: "", detail: tx.writeCount });
        if (this.lostAnswers.length) {
          const resent = this.lostAnswers.shift();
          if (resent !== undefined) throw resent;
          tx.commit();
        }
        return result;
      } catch (error) {
        if ((error as { code?: number }).code !== 10 || attempt >= attempts) throw error;
      }
    }
  }
  asDatabase(): RecordsDatabase {
    return this as unknown as RecordsDatabase;
  }
}
type Operation = "get" | "create" | "commit" | "query";

export function grpcError(code: number, message = `grpc status ${code}`) {
  return Object.assign(new Error(message), { code });
}

class FakeSnapshot {
  constructor(
    readonly id: string,
    private stored: Record<string, unknown> | undefined,
  ) {}
  get exists() {
    return this.stored !== undefined;
  }
  data() {
    return this.stored && { ...this.stored };
  }
  get(field: string) {
    return this.stored?.[field];
  }
}

export class FakeDoc {
  constructor(
    readonly db: FakeFirestore,
    readonly collection: string,
    readonly id: string,
  ) {}
  stored() {
    return this.db.documents(this.collection).get(this.id);
  }
  async get() {
    this.db.maybeFail("get");
    this.db.calls.push({ op: "get", collection: this.collection, detail: this.id });
    return new FakeSnapshot(this.id, this.stored()?.data);
  }
  async create(data: Record<string, unknown>) {
    this.db.maybeFail("create");
    this.db.calls.push({ op: "create", collection: this.collection, detail: this.id });
    if (this.stored()) throw grpcError(6, "ALREADY_EXISTS");
    this.db.write(this.collection, this.id, data);
  }
}

type Filter = { field: string; op: "==" | "<" | "<=" | ">" | ">="; value: unknown };
const bytes = (value: string) => Buffer.from(value, "utf8");
function compare(a: unknown, b: unknown): number | undefined {
  if (typeof a === "string" && typeof b === "string") return Buffer.compare(bytes(a), bytes(b));
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  return undefined;
}
function matches(data: Record<string, unknown>, { field, op, value }: Filter) {
  const order = compare(data[field], value);
  if (order === undefined) return false;
  return op === "==" ? order === 0 : op === "<" ? order < 0 : op === "<=" ? order <= 0 : op === ">" ? order > 0 : order >= 0;
}

class FakeQuery {
  constructor(
    private db: FakeFirestore,
    private name: string,
    private filters: Filter[],
    private order: string | undefined,
    private max: number | undefined,
    private fields: string[] | undefined,
  ) {}
  doc(id: string) {
    if (this.filters.length) throw new Error("doc() on a query");
    if (id.includes("/") || !id) throw new Error("Invalid document ID");
    return new FakeDoc(this.db, this.name, id);
  }
  where(field: string, op: Filter["op"], value: unknown) {
    return new FakeQuery(this.db, this.name, [...this.filters, { field, op, value }], this.order, this.max, this.fields);
  }
  orderBy(field: string) {
    return new FakeQuery(this.db, this.name, this.filters, field, this.max, this.fields);
  }
  limit(n: number) {
    return new FakeQuery(this.db, this.name, this.filters, this.order, n, this.fields);
  }
  select(...fields: string[]) {
    return new FakeQuery(this.db, this.name, this.filters, this.order, this.max, fields);
  }
  async get() {
    this.db.maybeFail("query");
    this.db.calls.push({ op: "query", collection: this.name, detail: { filters: this.filters, order: this.order, limit: this.max } });
    // Firestore requires the first orderBy to be the field of any range filter.
    const ranged = this.filters.filter((f) => f.op !== "==").map((f) => f.field);
    if (ranged.length && (new Set(ranged).size > 1 || this.order !== ranged[0]))
      throw new Error("A range filter needs orderBy on its field first");
    let docs = [...this.db.documents(this.name).entries()]
      .filter(([, { data }]) => this.filters.every((f) => matches(data, f)))
      .filter(([, { data }]) => this.order === undefined || data[this.order] !== undefined)
      .sort(([a, x], [b, y]) => (this.order ? compare(x.data[this.order], y.data[this.order]) ?? 0 : 0) || Buffer.compare(bytes(a), bytes(b)));
    if (this.max !== undefined) docs = docs.slice(0, this.max);
    return {
      docs: docs.map(([id, { data }]) => {
        const shown = this.fields ? Object.fromEntries(this.fields.filter((f) => f in data).map((f) => [f, data[f]])) : data;
        return new FakeSnapshot(id, shown);
      }),
    };
  }
}

export class FakeTransaction {
  private reads = new Map<string, { doc: FakeDoc; revision: number | undefined }>();
  private writes: { doc: FakeDoc; kind: "create" | "set" | "delete"; data?: Record<string, unknown> }[] = [];
  constructor(private db: FakeFirestore) {}
  get writeCount() {
    return this.writes.length;
  }
  private read(doc: FakeDoc) {
    if (this.writes.length) throw new Error("Firestore transactions require all reads to be executed before all writes.");
    const stored = doc.stored();
    this.reads.set(`${doc.collection}/${doc.id}`, { doc, revision: stored?.revision });
    return new FakeSnapshot(doc.id, stored?.data);
  }
  async get(doc: FakeDoc) {
    this.db.maybeFail("get");
    return this.read(doc);
  }
  async getAll(...docs: FakeDoc[]) {
    if (!docs.length) throw new Error("getAll needs at least one document");
    this.db.maybeFail("get");
    return docs.map((doc) => this.read(doc));
  }
  create(doc: FakeDoc, data: Record<string, unknown>) {
    this.writes.push({ doc, kind: "create", data });
    return this;
  }
  set(doc: FakeDoc, data: Record<string, unknown>) {
    this.writes.push({ doc, kind: "set", data });
    return this;
  }
  delete(doc: FakeDoc) {
    this.writes.push({ doc, kind: "delete" });
    return this;
  }
  commit() {
    for (const { doc, revision } of this.reads.values())
      if (doc.stored()?.revision !== revision) throw grpcError(10, "ABORTED: Transaction lock timeout or contention");
    for (const { doc, kind } of this.writes)
      if (kind === "create" && doc.stored()) throw grpcError(6, "ALREADY_EXISTS");
    for (const { doc, kind, data } of this.writes) this.db.write(doc.collection, doc.id, kind === "delete" ? undefined : data);
  }
}
