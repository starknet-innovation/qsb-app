import { pqbReference } from "./pqb-reference";
import { type SearchEvent } from "./search-network";
import { store as records, type Store } from "./store";
import { recordOwnerEvents } from "./owner-events";
import { httpsTransport, systemResolver } from "./webhook-transport";
import { configuredCompute } from "./compute-provider";
import type { Job } from "../src/lib/model";
import { z } from "zod";
import { parallelTick, type TickClock } from "./parallel-search";
type Event = SearchEvent;
/**
 * Webhook work after a tick stays short, since ticks share a small reserved concurrency:
 * deliveries only with ample Lambda time left, within a small budget.
 */
const TICK_DELIVERY_BUDGET_MS = 2000;
const TICK_REQUEST_TIMEOUT_MS = 1000;
const TICK_DELIVERY_NEEDS_MS = 30_000;
/** Writing this tick's event rows and queuing their webhooks: bounded, and done this long
 * before the Lambda timeout, so it can't turn a tick into a timeout. */
export const TICK_SETTLE_LIMIT_MS = 3000;
export const TIMEOUT_MARGIN_MS = 5000;
/** Outside Lambda (local runs, tests) a tick gets the coordinator Lambda's timeout (terraform/compute.tf). */
export const LOCAL_TICK_MS = 90_000;
// Only identifiers enter workflow history. Recovery secrets never enter AWS.
export async function handler(
  event: Event | { action: "providerHealth" },
  context?: { getRemainingTimeInMillis?: () => number },
) {
  // IAM-only Lambda diagnostic; no HTTP route exposes it. This reads provider
  // health only and cannot start compute or bypass the transaction release gate.
  if ("action" in event) {
    z.object({ action: z.literal("providerHealth") })
      .strict()
      .parse(event);
    const provider = await configuredCompute();
    return provider.health();
  }
  // Status changes become owner events. Their rows and webhooks are written after the tick's
  // work and POSTs, bounded, and can't change its result or error.
  const store = recordOwnerEvents(records, undefined, { deferAtomicEvents: true });
  const started = Date.now();
  // Paid POSTs and status reads are started only with time left for them (server/parallel-search.ts).
  const clock = {
    remainingMs: () => context?.getRemainingTimeInMillis?.() ?? LOCAL_TICK_MS - (Date.now() - started),
  };
  try {
    return await coordinate({ ...event, chainReadFailures: event.chainReadFailures ?? 0 }, store, clock);
  } finally {
    const remaining = context?.getRemainingTimeInMillis?.() ?? Infinity;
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
