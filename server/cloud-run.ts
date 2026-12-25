import { isIP } from "node:net";
import { serve } from "@hono/node-server";
import type { Store } from "./store";
import handlerBudgets from "./handler-budgets.json";

/**
 * The runtime image's entry point. Each Cloud Run service runs the same image and serves one of
 * these, by QSB_SERVICE, on PORT:
 * - `api`: the public API (createApp), behind the load balancer that also serves the webapp.
 * - `coordinator`: one withdrawal tick per POST, from the withdrawal workflow. Private: Cloud Run
 *   IAM admits only its invokers.
 * - `webhooks`: one dispatcher run per POST, from Cloud Scheduler. Private, as the coordinator.
 * QSB deploys on mainnet only; src/lib/network.ts refuses any other QSB_NETWORK when it loads.
 */
export const SERVICES = ["api", "coordinator", "webhooks"] as const;
export type Service = (typeof SERVICES)[number];

function seconds(env: NodeJS.ProcessEnv, name: string): number {
  const value = env[name];
  if (!value || !/^[1-9]\d{0,4}$/.test(value)) throw new Error(`${name} is required`);
  return Number(value) * 1000;
}
/** The request timeout Cloud Run gives this private service (QSB_REQUEST_TIMEOUT_SECONDS), in milliseconds. */
export function requestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return seconds(env, "QSB_REQUEST_TIMEOUT_SECONDS");
}
/** How long this private service's handler may run (QSB_HANDLER_BUDGET_SECONDS), in milliseconds. */
export function handlerBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  return seconds(env, "QSB_HANDLER_BUDGET_SECONDS");
}

type Fetch = (request: Request) => Promise<Response>;

/**
 * The deployed API, with one access log line per request: the time, method, path and status, the
 * load balancer's trace ID for the request (`requestId`), and the caller's address as the load
 * balancer saw it. The load balancer appends the address it received the request from, then its
 * own, to X-Forwarded-For; anything before them is the caller's own claim and isn't logged.
 */
export async function apiService(records?: Store): Promise<Fetch> {
  const { deployedApiApp } = await import("./app");
  const app = deployedApiApp(records);
  return async (request) => {
    const time = new Date().toISOString();
    const response = await app.fetch(request);
    const url = new URL(request.url);
    console.log(
      JSON.stringify({
        access: {
          time,
          method: request.method,
          path: url.pathname,
          status: response.status,
          requestId: traceId(request.headers.get("x-cloud-trace-context")),
          caller: { address: forwardedClient(request.headers.get("x-forwarded-for")) },
        },
      }),
    );
    return response;
  };
}

/** The trace ID in `X-Cloud-Trace-Context: TRACE_ID/SPAN_ID;o=OPTIONS`. */
function traceId(header: string | null): string | undefined {
  return /^([0-9a-f]{32})(?:\/|$)/.exec(header ?? "")?.[1];
}
/** The second-to-last X-Forwarded-For entry: the address the load balancer received the request from. */
function forwardedClient(header: string | null): string | undefined {
  const entries = (header ?? "").split(",").map((entry) => entry.trim());
  const client = entries.length >= 2 ? entries[entries.length - 2] : undefined;
  return client && isIP(client) ? client : undefined;
}

/** The largest request body a private service reads: a coordinator event is a few hundred bytes. */
const PRIVATE_BODY_LIMIT = 64 * 1024;

/**
 * The least a private service's request timeout exceeds its handler budget by. Cloud Run answers
 * the caller at its timeout but doesn't stop the handler, which could then still send a paid
 * submission an operator is already reconciling. Cloud Run's clock starts when it receives the
 * request, the handler's when it is called: between them the request may wait for a cold start or
 * a free instance. So the handler's deadline (its start plus the budget) comes before Cloud Run's
 * timeout unless that wait exceeds the difference, and the service won't start with less.
 */
export const MIN_QUEUE_WAIT_MS = handlerBudgets.minQueueWaitSeconds * 1000;

/**
 * A private service: POST / with a JSON body, nothing else. `handle` gets the body and the time
 * left before the request's deadline: the handler's start plus `budgetMs`. Its result is the 200
 * response's JSON. A failure is a 500 with the error's class, and the error's class, message and
 * stack are logged. The caller (the workflow) then waits until this request can't be running and
 * starts a new tick, a few times at most, before it stops for an operator (terraform/workflow.tf). This
 * service never answers 429 or 503. A handler still running at the deadline ends the process
 * (`exit(1)`): the caller sees a failure, never a success, and nothing of the request runs after
 * it. That ends only this request: each instance serves one request at a time
 * (max_instance_request_concurrency = 1 in terraform/compute.tf), the deadline comes before Cloud
 * Run's own timeout unless the request waited longer than their difference to start (at least
 * MIN_QUEUE_WAIT_MS), so the request still holds the instance when the process ends, and
 * the instance's CPU stays allocated between requests (cpu_idle = false) so the timer fires on time.
 */
export function privateService(
  name: Exclude<Service, "api">,
  handle: (body: unknown, remainingMs: () => number) => Promise<unknown>,
  { budgetMs, timeoutMs }: { budgetMs: number; timeoutMs: number },
  exit: (code: number) => void = (code) => process.exit(code),
): Fetch {
  if (timeoutMs - budgetMs < MIN_QUEUE_WAIT_MS)
    throw new Error(`The ${name} request timeout must exceed its handler budget by at least ${MIN_QUEUE_WAIT_MS / 1000} seconds`);
  const refuse = (status: number, error: string) => Response.json({ error }, { status });
  return async (request) => {
    const deadline = Date.now() + budgetMs;
    if (new URL(request.url).pathname !== "/") return refuse(404, "NotFound");
    if (request.method !== "POST") return refuse(405, "MethodNotAllowed");
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? ""))
      return refuse(415, "JsonRequired");
    const timer = setTimeout(() => {
      console.error(JSON.stringify({ [name]: "deadline_exceeded", budgetMs }));
      exit(1);
    }, Math.max(0, deadline - Date.now()));
    try {
      const text = await request.text();
      if (text.length > PRIVATE_BODY_LIMIT) return refuse(413, "RequestTooLarge");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return refuse(400, "InvalidJson");
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(400, "InvalidJson");
      try {
        return Response.json((await handle(body, () => deadline - Date.now())) ?? null);
      } catch (error) {
        const e = error instanceof Error ? error : new Error(String(error));
        console.error(JSON.stringify({ [name]: "failed", errorType: e.name, errorMessage: e.message, stack: e.stack }));
        return refuse(500, e.name);
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function serviceFetch(service: Service, env: NodeJS.ProcessEnv = process.env): Promise<Fetch> {
  if (service === "api") return apiService();
  const limits = { budgetMs: handlerBudgetMs(env), timeoutMs: requestTimeoutMs(env) };
  if (service === "coordinator") {
    const { handler } = await import("./coordinator");
    return privateService(
      service,
      (event, remainingMs) => handler(event as Parameters<typeof handler>[0], { remainingMs }),
      limits,
    );
  }
  const { handler } = await import("./webhook-dispatcher");
  return privateService(service, (_event, remainingMs) => handler(remainingMs), limits);
}

/** Serve QSB_SERVICE on PORT. The image's entry (terraform/scripts/build.mjs) calls this. */
export async function main(env: NodeJS.ProcessEnv = process.env) {
  const service = env.QSB_SERVICE as Service;
  if (!SERVICES.includes(service)) throw new Error(`QSB_SERVICE must be one of ${SERVICES.join(", ")}`);
  const fetch = await serviceFetch(service, env);
  const server = serve({ fetch, hostname: "0.0.0.0", port: Number(env.PORT ?? 8080) });
  // Cloud Run sends SIGTERM before it stops an instance: finish the requests in flight.
  process.once("SIGTERM", () => server.close());
}
