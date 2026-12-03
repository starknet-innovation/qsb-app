import { afterEach, describe, expect, it, vi } from "vitest";
const coordinator = vi.hoisted(() => ({ handler: vi.fn() }));
vi.mock("../server/coordinator", () => coordinator);
import { apiService, handlerBudgetMs, MIN_QUEUE_WAIT_MS, privateService, requestTimeoutMs, serviceFetch } from "../server/cloud-run";
import handlerBudgets from "../server/handler-budgets.json";
import { DISPATCH_BUDGET_MS, TIMEOUT_MARGIN_MS } from "../server/webhook-dispatcher";
import { MemoryStore } from "../server/store";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const TRACE = "105445aa7843bc8bf206b12000100000";

describe("the api service", () => {
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Request(`https://app.example${path}`, { headers });

  it("serves the API and logs one access line with the caller the load balancer saw", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-10-01T12:00:00.000Z") });
    const fetch = await apiService(new MemoryStore());
    // The load balancer appends the address it received the request from, then its own; the first entry is the caller's claim.
    const headers = {
      "x-forwarded-for": "192.0.2.1, 198.51.100.10, 34.120.0.1",
      "x-cloud-trace-context": `${TRACE}/1;o=1`,
    };
    const health = await fetch(get("/v1/health", headers));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, network: "mainnet" });
    const vaults = await fetch(get("/v1/vaults", headers));
    expect(vaults.status).toBe(401);
    expect(await vaults.json()).toMatchObject({ code: "auth_required" });
    const line = (path: string, status: number) =>
      JSON.stringify({
        access: {
          time: "2026-10-01T12:00:00.000Z",
          method: "GET",
          path,
          status,
          requestId: TRACE,
          caller: { address: "198.51.100.10" },
        },
      });
    const lines = log.mock.calls.map(([text]) => String(text));
    expect(lines).toEqual([line("/v1/health", 200), line("/v1/vaults", 401)]);
    expect(lines.join("\n")).not.toContain("192.0.2.1");
    // Each line is one JSON string: its fields can't be read as another record's (the stray-payments metric).
    expect(log.mock.calls.every((args) => args.length === 1 && typeof args[0] === "string")).toBe(true);
  });

  it("logs each forwarded value only in the form the load balancer gives it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = await apiService(new MemoryStore());
    await fetch(get("/v1/health", { "x-forwarded-for": "2001:db8::1, 34.120.0.1", "x-cloud-trace-context": TRACE }));
    await fetch(get("/v1/health", { "x-forwarded-for": "evil.example, 34.120.0.1", "x-cloud-trace-context": "not-a-trace/1" }));
    await fetch(get("/v1/health", { "x-forwarded-for": "198.51.100.10" }));
    await fetch(get("/v1/health"));
    const [ipv6, malformed, direct, none] = log.mock.calls.map(([text]) => JSON.parse(String(text)).access);
    expect(ipv6).toMatchObject({ requestId: TRACE, caller: { address: "2001:db8::1" } });
    expect(malformed.caller).toEqual({});
    expect(malformed.requestId).toBeUndefined();
    // One entry: no load balancer added one, so there's no address it saw.
    expect(direct.caller).toEqual({});
    expect(none.caller).toEqual({});
  });
});

const COORDINATOR = { budgetMs: 90_000, timeoutMs: 300_000 };

describe("a private service", () => {
  const post = (body: string, headers: Record<string, string> = { "content-type": "application/json" }, path = "/") =>
    new Request(`https://coordinator.example${path}`, { method: "POST", headers, body });

  it("answers only a POST of a JSON object to /, and never 429 or 503", async () => {
    const handle = vi.fn(async () => ({ done: true }));
    const fetch = privateService("coordinator", handle, COORDINATOR);
    const refused = async (request: Request) => {
      const response = await fetch(request);
      return [response.status, (await response.json()).error];
    };
    expect(await refused(new Request("https://coordinator.example/"))).toEqual([405, "MethodNotAllowed"]);
    expect(await refused(post("{}", { "content-type": "text/plain" }))).toEqual([415, "JsonRequired"]);
    expect(await refused(post("{}", {}))).toEqual([415, "JsonRequired"]);
    expect(await refused(post("{", undefined))).toEqual([400, "InvalidJson"]);
    expect(await refused(post("[1]", undefined))).toEqual([400, "InvalidJson"]);
    expect(await refused(post("null", undefined))).toEqual([400, "InvalidJson"]);
    expect(await refused(post("{}", undefined, "/other"))).toEqual([404, "NotFound"]);
    expect(await refused(post(JSON.stringify({ pad: "x".repeat(70_000) }), undefined))).toEqual([413, "RequestTooLarge"]);
    expect(handle).not.toHaveBeenCalled();
    const ok = await fetch(post(JSON.stringify({ owner: "o" }), { "content-type": "application/json; charset=utf-8" }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ done: true });
    expect(handle).toHaveBeenCalledWith({ owner: "o" }, expect.any(Function));
  });

  it("gives the handler the time left before its deadline: its start plus the handler budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    let left: (() => number) | undefined;
    const fetch = privateService("coordinator", async (_body, remainingMs) => ((left = remainingMs), {}), COORDINATOR);
    await fetch(post("{}"));
    expect(left!()).toBe(90_000);
    vi.setSystemTime(1_030_000);
    expect(left!()).toBe(60_000);
  });

  it("refuses to start unless the request timeout exceeds the handler budget by MIN_QUEUE_WAIT_MS", () => {
    expect(MIN_QUEUE_WAIT_MS).toBe(handlerBudgets.minQueueWaitSeconds * 1000);
    expect(() => privateService("coordinator", async () => ({}), { budgetMs: 90_000, timeoutMs: 149_999 })).toThrow(
      "at least 60 seconds",
    );
    expect(() => privateService("webhooks", async () => ({}), { budgetMs: 55_000, timeoutMs: 115_000 })).not.toThrow();
  });

  it("gives the dispatcher its whole round budget", () => {
    // The dispatcher's rounds get their whole budget, with its own margin after it.
    expect(handlerBudgets.webhooks * 1000 - TIMEOUT_MARGIN_MS).toBe(DISPATCH_BUDGET_MS);
  });

  it("ends the process when a handler is still running at the deadline, and never answers it with success", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 1_000_000 });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    let finish!: () => void;
    const fetch = privateService("coordinator", () => new Promise((resolve) => (finish = () => resolve({ done: true }))), COORDINATOR, exit);
    const response = fetch(post("{}"));
    await vi.advanceTimersByTimeAsync(89_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(JSON.parse(String(logged.mock.calls[0][0]))).toEqual({ coordinator: "deadline_exceeded", budgetMs: 90_000 });
    // In the service the process is gone here; with `exit` stubbed, the handler's late answer is all that's left.
    finish();
    await response;
  });

  it("disarms the deadline once a request has its answer, whether it succeeded, failed or was refused", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 1_000_000 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    const ok = privateService("webhooks", async () => ({}), { budgetMs: 55_000, timeoutMs: 120_000 }, exit);
    const failing = privateService("webhooks", async () => {
      throw new Error("x");
    }, { budgetMs: 55_000, timeoutMs: 120_000 }, exit);
    expect((await ok(post("{}"))).status).toBe(200);
    expect((await failing(post("{}"))).status).toBe(500);
    expect((await ok(post("{"))).status).toBe(400);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(exit).not.toHaveBeenCalled();
  });

  it("answers a failure with 500 and its class, and logs it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = privateService("coordinator", async () => {
      throw new Error("JobNotFound");
    }, COORDINATOR);
    const response = await fetch(post("{}"));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Error" });
    expect(JSON.parse(String(logged.mock.calls[0][0]))).toMatchObject({ coordinator: "failed", errorType: "Error", errorMessage: "JobNotFound" });
  });

  it("runs a coordinator tick with the request's clock", async () => {
    coordinator.handler.mockResolvedValue({ done: false, waitSeconds: 5 });
    const fetch = await serviceFetch("coordinator", { QSB_REQUEST_TIMEOUT_SECONDS: "300", QSB_HANDLER_BUDGET_SECONDS: "90" });
    const event = { owner: "o", jobId: "j", revision: 0 };
    const response = await fetch(post(JSON.stringify(event)));
    expect(await response.json()).toEqual({ done: false, waitSeconds: 5 });
    const [received, clock] = coordinator.handler.mock.calls[0];
    expect(received).toEqual(event);
    // The handler budget, counted from the handler's start.
    expect(clock.remainingMs()).toBeGreaterThan(89_000);
    expect(clock.remainingMs()).toBeLessThanOrEqual(90_000);
  });

  it("needs the request timeout and the handler budget as whole seconds", () => {
    expect(requestTimeoutMs({ QSB_REQUEST_TIMEOUT_SECONDS: "60" })).toBe(60_000);
    expect(handlerBudgetMs({ QSB_HANDLER_BUDGET_SECONDS: "90" })).toBe(90_000);
    for (const value of [undefined, "", "0", "-1", "1.5", "60s", "100000"]) {
      expect(() => requestTimeoutMs({ QSB_REQUEST_TIMEOUT_SECONDS: value })).toThrow("QSB_REQUEST_TIMEOUT_SECONDS");
      expect(() => handlerBudgetMs({ QSB_HANDLER_BUDGET_SECONDS: value })).toThrow("QSB_HANDLER_BUDGET_SECONDS");
    }
  });

  it("refuses to serve a private service without its budget, or with too little room before the timeout", async () => {
    await expect(serviceFetch("webhooks", { QSB_REQUEST_TIMEOUT_SECONDS: "120" })).rejects.toThrow("QSB_HANDLER_BUDGET_SECONDS");
    await expect(serviceFetch("coordinator", { QSB_REQUEST_TIMEOUT_SECONDS: "105", QSB_HANDLER_BUDGET_SECONDS: "90" })).rejects.toThrow(
      "at least 60 seconds",
    );
  });
});
