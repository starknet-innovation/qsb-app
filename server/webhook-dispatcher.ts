import { recordsDatabase, store as records, type RecordsDatabase, type Store } from "./store";
import { httpsTransport, systemResolver } from "./webhook-transport";
import handlerBudgets from "./handler-budgets.json";
import {
  ROUND_LIMIT,
  WEBHOOK_DUE_QUEUE,
  WEBHOOK_PARTITION,
  deferDue,
  deliverDue,
  type Delivery,
} from "./webhooks";

/**
 * The scheduled webhook dispatcher (terraform/webhooks.tf). It sends queued deliveries whose
 * retry has come due, so they don't wait for the owner's next API request or coordinator tick.
 * It only runs deliverDue: it reads and writes WEBHOOK# rows and queries the due deliveries, and
 * never runs coordinator, payment or reconcile code.
 */

/** Owners with due deliveries, most overdue first. */
export type DueOwners = (now: number, limit: number) => Promise<string[]>;

/** Time for one run's rounds; the service's handler budget (server/handler-budgets.json) leaves TIMEOUT_MARGIN_MS after it for the last write-back. */
export const DISPATCH_BUDGET_MS = 40_000;
/** Owners one run takes from the index. The rest are still due for the next run. */
export const DISPATCH_OWNERS = 50;
/** Owners served at once. */
export const DISPATCH_CONCURRENCY = 4;
/** Rounds per owner per run, of up to ROUND_LIMIT deliveries each. */
export const OWNER_ROUNDS = 5;
/** One round: a lookup and its requests, each at most REQUEST_TIMEOUT_MS. Well inside LEASE_MS. */
export const ROUND_MS = 8_000;
/** How far a due row whose round claimed nothing is pushed back in the index (deferDue). */
export const DISPATCH_DEFER_MS = 3600_000;
/** No round starts with less than this left. */
const MIN_ROUND_MS = 2_000;
export const TIMEOUT_MARGIN_MS = 15_000;

function logDispatchError(stage: string, error: unknown) {
  // Error class only: never URLs, secrets, owners or payloads.
  console.error(JSON.stringify({ webhookDispatch: stage, error: (error as Error)?.name ?? "Error" }));
}

/**
 * The owners whose WEBHOOKS row is due by `now`, most overdue first: one query on the fields the
 * store copies from the row (webhookQueue, webhookDueAt; index (webhookQueue, webhookDueAt)), keys only.
 */
export function indexedDueOwners(db: RecordsDatabase, collection: string): DueOwners {
  return async (now, limit) => {
    const page = await db
      .collection(collection)
      .where("webhookQueue", "==", WEBHOOK_DUE_QUEUE)
      .where("webhookDueAt", "<=", now)
      .orderBy("webhookDueAt")
      .limit(limit)
      .select("pk", "sk")
      .get();
    return page.docs.flatMap((doc) => {
      const { pk, sk } = doc.data();
      return typeof pk === "string" && pk.startsWith(WEBHOOK_PARTITION) && sk === "WEBHOOKS"
        ? [pk.slice(WEBHOOK_PARTITION.length)]
        : [];
    });
  };
}

export type DispatchResult = { owners: number; served: number; rounds: number; deferred: number; failed: number };

/**
 * One run: take up to `maxOwners` due owners from the index and send their due deliveries
 * with deliverDue, within `budgetMs`. An owner gets further rounds while each claims a full
 * ROUND_LIMIT, up to OWNER_ROUNDS. Another writer may claim an owner's deliveries after the query
 * lists it, so it may have nothing due by now; deliverDue then claims and writes nothing. An owner whose
 * row was due when its first round started, but that round claims nothing (it has deliveries this
 * path can't send), is deferred by DISPATCH_DEFER_MS, so such owners can't hold the head of every
 * run's query. deferDue defers only the row version that round read.
 */
export async function dispatchWebhooks(
  store: Pick<Store, "get" | "put">,
  dueOwners: DueOwners,
  delivery: Delivery,
  { budgetMs = DISPATCH_BUDGET_MS, maxOwners = DISPATCH_OWNERS }: { budgetMs?: number; maxOwners?: number } = {},
): Promise<DispatchResult> {
  const until = Date.now() + budgetMs;
  const owners = [...new Set(await dueOwners(Date.now(), maxOwners))].slice(0, maxOwners);
  const result: DispatchResult = { owners: owners.length, served: 0, rounds: 0, deferred: 0, failed: 0 };
  let next = 0;
  const left = () => until - Date.now();
  async function serve() {
    while (next < owners.length && left() >= MIN_ROUND_MS) {
      const owner = owners[next++];
      result.served++;
      for (let round = 0; round < OWNER_ROUNDS && left() >= MIN_ROUND_MS; round++) {
        let claimed: number;
        try {
          // Judged against the round's start, not a later clock: a row that falls due meanwhile isn't deferred.
          const started = Date.now();
          const outcome = await deliverDue(store, owner, delivery, { deadline: started + Math.min(ROUND_MS, left()) });
          claimed = outcome.claimed;
          if (round === 0 && claimed === 0 && outcome.version !== undefined) {
            const version = outcome.version;
            if (await deferDue(store, owner, { version, dueBy: started, until: Date.now() + DISPATCH_DEFER_MS })) result.deferred++;
          }
        } catch (error) {
          result.failed++;
          logDispatchError("delivery_failed", error);
          break;
        }
        result.rounds++;
        if (claimed < ROUND_LIMIT) break;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(DISPATCH_CONCURRENCY, owners.length) }, serve));
  return result;
}

/**
 * One scheduled run (Cloud Scheduler's POST to this service). A failed query throws, so the
 * request fails and its error is logged; a failed owner is logged and skipped. `remainingMs` is
 * the time left before the handler's deadline (server/cloud-run.ts); without one (local runs,
 * tests), the deployed handler budget.
 */
export async function handler(remainingMs: () => number = () => handlerBudgets.webhooks * 1000) {
  const collection = process.env.RECORDS_COLLECTION;
  if (!collection) throw new Error("RECORDS_COLLECTION is required");
  const result = await dispatchWebhooks(
    records,
    indexedDueOwners(recordsDatabase(), collection),
    { transport: httpsTransport, resolve: systemResolver },
    { budgetMs: Math.min(DISPATCH_BUDGET_MS, remainingMs() - TIMEOUT_MARGIN_MS) },
  );
  // Counts only.
  console.log(JSON.stringify({ webhookDispatch: result }));
  return result;
}
