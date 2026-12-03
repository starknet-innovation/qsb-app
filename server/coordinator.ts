import { pqbReference } from "./pqb-reference";
import { type SearchEvent } from "./search-network";
import { store as records, type Store } from "./store";
import { recordOwnerEvents } from "./owner-events";
import { httpsTransport, systemResolver } from "./webhook-transport";
import type { Job } from "../src/lib/model";
import { parallelTick, type TickClock } from "./parallel-search";
import handlerBudgets from "./handler-budgets.json";
type Event = SearchEvent;
/**
 * Webhook work after a tick stays short, since ticks share the coordinator's few instances:
 * deliveries only with ample request time left, within a small budget.
 */
const TICK_DELIVERY_BUDGET_MS = 2000;
const TICK_REQUEST_TIMEOUT_MS = 1000;
const TICK_DELIVERY_NEEDS_MS = 30_000;
/** Writing this tick's event rows and queuing their webhooks: bounded, and done this long
 * before the handler's deadline, so it can't turn a tick into a timeout. */
export const TICK_SETTLE_LIMIT_MS = 3000;
export const TIMEOUT_MARGIN_MS = 5000;
/** Without a request clock (local runs, tests) a tick gets what a deployed tick gets: the coordinator's handler budget (server/handler-budgets.json, which terraform/compute.tf deploys as QSB_HANDLER_BUDGET_SECONDS). */
export const LOCAL_TICK_MS = handlerBudgets.coordinator * 1000;
/**
 * One coordinator request: one tick of the withdrawal workflow. `request` is the time left before
 * the handler's deadline, when the service ends its process (server/cloud-run.ts).
 */
// Only identifiers enter workflow history. Recovery secrets never reach Google Cloud.
export async function handler(event: Event, request?: TickClock) {
  // Transactional status changes commit their event rows with the change. Deferred events and
  // webhook delivery run only after the tick's work and POSTs, within their own budget.
  const store = recordOwnerEvents(records);
  const started = Date.now();
  // Paid POSTs and status reads are started only with time left for them (server/parallel-search.ts).
  const clock = {
    remainingMs: () => request?.remainingMs() ?? LOCAL_TICK_MS - (Date.now() - started),
  };
  try {
    return await coordinate({ ...event, chainReadFailures: event.chainReadFailures ?? 0 }, store, clock);
  } finally {
    const remaining = request?.remainingMs() ?? Infinity;
    await store.settle({
      delivery: { transport: httpsTransport, resolve: systemResolver },
      owners: [event.owner],
      limitMs: Math.min(TICK_SETTLE_LIMIT_MS, remaining - TIMEOUT_MARGIN_MS),
      deliveryMs: remaining >= TICK_DELIVERY_NEEDS_MS ? TICK_DELIVERY_BUDGET_MS : 0,
      requestTimeoutMs: TICK_REQUEST_TIMEOUT_MS,
    });
  }
}
async function coordinate(event: Event, store: Store, clock: TickClock) {
  const pk = `OWNER#${event.owner}`,
    sk = `JOB#${event.jobId}`,
    row = await store.get(pk, sk);
  if (!row) throw new Error("JobNotFound");
  const job = row.job as Job;
  if (event.revision !== job.revision) return { ...event, done: true };
  // Every hit and every exported problem comes from this process's own PQB reference.
  return parallelTick(event, row, store, async (payload) => pqbReference(payload), clock);
}
