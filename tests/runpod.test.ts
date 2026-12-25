import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The Runpod serverless provider against a recording fake transport. Synthetic IDs and key only;
// nothing leaves the process.
const secrets = vi.hoisted(() => ({ access: vi.fn(), requests: [] as unknown[] }));
vi.mock("@google-cloud/secret-manager", () => ({
  SecretManagerServiceClient: class {
    accessSecretVersion = (request: unknown) => (secrets.requests.push(request), secrets.access(request));
  },
}));
import {
  RUNPOD_GPU_TYPE,
  RUNPOD_JOB_TTL_MS,
  RUNPOD_RESULT_RETENTION_MS,
  RunpodServerless,
  runpodSettledAfterMs,
} from "../server/runpod";
import { ProviderJobPending, ProviderRateLimited, ProviderUnavailable, UnreadableOutput, type WorkerRequest } from "../server/compute";
import { computeConfigured, configuredCompute } from "../server/compute-provider";
import { assertGpuPrice, gpuSpendLimits } from "../server/gpu-spend";

const ENDPOINT = "ep0synthetic01";
const IMAGE = `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"a".repeat(64)}`;
const KEY = "synthetic_test_key_0123456789abcdef";
const TOKEN = "00000000-0000-4000-8000-000000000001";
const DIGEST = "b".repeat(64);
const JOBS = `https://api.runpod.ai/v2/${ENDPOINT}`;
const ENDPOINT_URL = `https://api.runpod.io/v2/serverless/${ENDPOINT}`;
const CATALOG_URL = "https://api.runpod.io/v2/catalog/gpus";
const identity = {
  endpointId: ENDPOINT,
  requestToken: TOKEN,
  inputSha256: DIGEST,
  executionTimeoutMs: gpuSpendLimits.executionTimeoutMs,
  ttlMs: RUNPOD_JOB_TTL_MS,
};
const request = (): WorkerRequest => ({
  input: { requestToken: TOKEN, protocol: "pqb-v1", stage: "pinning", attempt: 3, problemBase64: "AAAA" },
  inputSha256: DIGEST,
});
/** Confirms the endpoint, then prepares the request under that confirmation. */
const prep = async (p: RunpodServerless, r: WorkerRequest = request()) => p.prepareRun(r, await p.confirm());
const limit = async (p: RunpodServerless) => (await p.confirm()).parallelism;
const usd = async (p: RunpodServerless) => assertGpuPrice((await p.confirm()).usdPerHour);
/** A confirmation the provider didn't make: only input checks that come before it can pass. */
const FOREIGN = { parallelism: 1, usdPerHour: 1, image: IMAGE };

type Call = { method: string; url: string; headers: Record<string, string>; body?: string; init: RequestInit };
type Route = (() => Response | Promise<Response>) | { status?: number; json?: unknown; text?: string };
const json = (body: unknown, status = 200) => ({ status, json: body });
const endpoint = (extra: Record<string, unknown> = {}) => ({
  id: ENDPOINT,
  type: "QUEUE",
  image: IMAGE,
  gpu: { pools: ["ADA_24"], count: 1 },
  workers: { min: 0, max: 8, idleTimeout: 5, initTimeout: 120 },
  timeout: gpuSpendLimits.executionTimeoutMs,
  ...extra,
});
const gpu = (id: string, pool: string | null, serverless: unknown = 0.5) => ({ id, pool, price: { serverless } });
const catalog = (extra: unknown[] = [], price: unknown = 1.1) => ({
  gpus: [gpu(RUNPOD_GPU_TYPE, "ADA_24", price), gpu("NVIDIA A40", "AMPERE_48"), ...extra],
});

/** A transport that answers from a route table and records every call. An unrouted call throws. */
function world(overrides: Record<string, Route> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, Route> = {
    [`GET ${ENDPOINT_URL}`]: json(endpoint()),
    [`GET ${CATALOG_URL}`]: json(catalog()),
    ...overrides,
  };
  const fetcher = async (url: string, init: RequestInit) => {
    const method = String(init.method);
    calls.push({
      method,
      url,
      headers: { ...(init.headers as Record<string, string>) },
      ...(init.body === undefined ? {} : { body: String(init.body) }),
      init,
    });
    const route = routes[`${method} ${url}`];
    if (!route) throw new Error(`Unrouted ${method} ${url}`);
    if (typeof route === "function") return route();
    return new Response(route.text ?? JSON.stringify(route.json), { status: route.status ?? 200 });
  };
  const readKey = vi.fn(async (): Promise<string | undefined> => KEY);
  const clock = { now: Date.parse("2026-12-01T12:00:00.000Z") };
  const provider = new RunpodServerless(ENDPOINT, IMAGE, readKey, fetcher, () => clock.now);
  return {
    calls,
    routes,
    readKey,
    clock,
    provider,
    posts: () => calls.filter((call) => call.method === "POST"),
    sent: (path: string) => calls.filter((call) => call.url === `${JOBS}${path}`),
  };
}
const failure = async (work: Promise<unknown>): Promise<Error> => {
  try {
    await work;
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected a rejection");
};

let errorLog: ReturnType<typeof vi.spyOn>, infoLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  infoLog = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const logged = () => [...errorLog.mock.calls, ...infoLog.mock.calls].flat().map(String).join("\n");

describe("configuration", () => {
  const construct = (id: string, image: string) => () => new RunpodServerless(id, image, async () => KEY);
  it("accepts an endpoint ID and the grinder image pinned by digest", () => {
    expect(construct(ENDPOINT, IMAGE)).not.toThrow();
  });
  it.each(["", "short", "UPPERCASE01", "has-dash-0001", "a".repeat(65), "ep0/../other", `${ENDPOINT} `])(
    "refuses endpoint ID %j",
    (id) => {
      expect(construct(id, IMAGE)).toThrow("ComputeConfigurationRequired");
    },
  );
  it.each([
    "ghcr.io/starknet-innovation/qsb-app-grinder:latest",
    "ghcr.io/starknet-innovation/qsb-app-grinder:v1@sha256:" + "a".repeat(64),
    "docker.io/starknet-innovation/qsb-app-grinder@sha256:" + "a".repeat(64),
    "ghcr.io/other-org/qsb-app-grinder@sha256:" + "a".repeat(64),
    "ghcr.io/starknet-innovation/qsb-solver@sha256:" + "a".repeat(64),
    "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:" + "A".repeat(64),
    "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:" + "a".repeat(63),
    "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:" + "a".repeat(65),
    "ghcr.io/starknet-innovation/qsb-app-grinder@sha512:" + "a".repeat(64),
    ` ${IMAGE}`,
    "",
  ])("refuses image %j", (image) => {
    expect(construct(ENDPOINT, image)).toThrow("ComputeConfigurationRequired");
  });
  it("derives the job TTL from the execution timeout, and the settled time from what a request was sent with", () => {
    expect(RUNPOD_JOB_TTL_MS).toBeGreaterThan(gpuSpendLimits.executionTimeoutMs);
    // A request can't start after its TTL, and one started just before runs one timeout at most.
    const sent = { executionTimeoutMs: gpuSpendLimits.executionTimeoutMs, ttlMs: RUNPOD_JOB_TTL_MS };
    expect(runpodSettledAfterMs(sent)).toBe(RUNPOD_JOB_TTL_MS + gpuSpendLimits.executionTimeoutMs + 5 * 60_000);
    // A shorter request settles sooner: what it was sent with decides, not today's settings.
    expect(runpodSettledAfterMs({ executionTimeoutMs: 60_000, ttlMs: 600_000 })).toBe(60_000 + 600_000 + 5 * 60_000);
    // Values no deployment could send are refused.
    for (const invalid of [{ executionTimeoutMs: 0, ttlMs: -1 }, { executionTimeoutMs: 9e9, ttlMs: 9e9 }, { executionTimeoutMs: 1.5, ttlMs: 600_000 }])
      expect(() => runpodSettledAfterMs(invalid)).toThrow("ProviderRequestIdentityInvalid");
  });
});

describe("API key", () => {
  const uses: [string, (p: RunpodServerless) => Promise<unknown>][] = [
    ["prepareRun", (p) => prep(p)],
    ["parallelismLimit", (p) => limit(p)],
    ["gpuUsdPerHour", (p) => usd(p)],
    ["health", (p) => p.health()],
    ["status", (p) => p.status("job-1", identity)],
    ["cancel", (p) => p.cancel("job-1")],
  ];
  it("is read only when a request first needs it, once, and sent only as the bearer header", async () => {
    const w = world({
      [`GET ${JOBS}/health`]: json({ jobs: { inQueue: 0, inProgress: 0 } }),
      [`POST ${JOBS}/run`]: json({ id: "job-1" }),
      [`GET ${JOBS}/status/job-1`]: json({ id: "job-1", status: "IN_QUEUE" }),
      [`POST ${JOBS}/cancel/job-1`]: json({ id: "job-1", status: "CANCELLED" }),
    });
    expect(w.readKey).not.toHaveBeenCalled();
    // Refusals that need no request don't read it either.
    await expect(w.provider.status("job-1", undefined)).rejects.toThrow("ProviderRequestIdentityMismatch");
    await expect(w.provider.cancel("not a job id")).rejects.toThrow("InvalidProviderJobId");
    await expect(w.provider.prepareRun({ input: { requestToken: "x" }, inputSha256: DIGEST }, FOREIGN)).rejects.toThrow(
      "ComputeInputInvalid",
    );
    expect(w.readKey).not.toHaveBeenCalled();
    expect(w.calls).toHaveLength(0);

    await w.provider.health();
    expect(w.readKey).toHaveBeenCalledTimes(1);
    const submit = await prep(w.provider);
    await submit();
    await w.provider.status("job-1", identity);
    await w.provider.cancel("job-1");
    await limit(w.provider);
    await usd(w.provider);
    expect(w.readKey).toHaveBeenCalledTimes(1);

    expect(w.calls.length).toBeGreaterThanOrEqual(10);
    for (const call of w.calls) {
      expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(Object.entries(call.headers).filter(([, value]) => value.includes(KEY))).toEqual([
        ["authorization", `Bearer ${KEY}`],
      ]);
      expect(call.url).not.toContain(KEY);
      expect(call.body ?? "").not.toContain(KEY);
    }
    expect(JSON.stringify(submit.identity)).not.toContain(KEY);
    expect(logged()).not.toContain(KEY);
  });
  it("trims the secret's surrounding whitespace", async () => {
    const w = world({ [`GET ${JOBS}/health`]: json({ jobs: { inQueue: 0, inProgress: 0 } }) });
    w.readKey.mockResolvedValue(`  ${KEY}\n`);
    await w.provider.health();
    expect(w.calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
  });
  describe.each([
    ["missing", async () => undefined],
    ["empty", async () => ""],
    ["blank", async () => "   \n"],
    ["too short", async () => "short-key"],
    ["with a space inside", async () => "synthetic key with spaces inside"],
    ["with a line break inside", async () => "synthetic_test_key\nx-injected: header"],
    ["non-ASCII", async () => "synthetic_test_key_éééééééééé"],
    ["too long", async () => "k".repeat(513)],
    ["unreadable", async () => {
      throw new Error(`PERMISSION_DENIED reading projects/qsb-test/secrets/qsb-runpod/versions/latest ${KEY}`);
    }],
  ] as [string, () => Promise<string | undefined>][])("%s", (_name, reader) => {
    it.each(uses)("%s refuses without a request", async (_use, call) => {
      const w = world();
      w.readKey.mockImplementation(reader);
      const error = await failure(call(w.provider));
      expect(error.message).toBe("ProviderCredentialUnavailable");
      expect(String(error.stack)).not.toContain("PERMISSION_DENIED");
      expect(w.calls).toHaveLength(0);
    });
  });
  it("never appears in an error or a log line, whatever the transport or the provider says", async () => {
    const leak = () => {
      throw new Error(`connect ECONNRESET with authorization Bearer ${KEY}`);
    };
    const echo = { status: 401, json: { error: `invalid key ${KEY}`, id: KEY } };
    const errors: Error[] = [];
    for (const answer of [leak, echo] as Route[]) {
      const broken = world({
        [`GET ${ENDPOINT_URL}`]: answer,
        [`GET ${CATALOG_URL}`]: answer,
        [`GET ${JOBS}/health`]: answer,
        [`GET ${JOBS}/status/job-1`]: answer,
        [`POST ${JOBS}/cancel/job-1`]: answer,
      });
      for (const call of [
        () => prep(broken.provider),
        () => limit(broken.provider),
        () => usd(broken.provider),
        () => broken.provider.health(),
        () => broken.provider.status("job-1", identity),
        () => broken.provider.cancel("job-1"),
      ])
        errors.push(await failure(call()));
      const paid = world({ [`POST ${JOBS}/run`]: answer });
      errors.push(await failure((await prep(paid.provider))()));
    }
    expect(errors).toHaveLength(14);
    for (const error of errors) {
      expect(`${error.name} ${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`).not.toContain(KEY);
      expect(error.message).toMatch(/^[A-Za-z]+$/);
    }
    expect(errorLog).toHaveBeenCalled();
    expect(logged()).not.toContain(KEY);
  });
});

describe("endpoint confirmation", () => {
  /** The endpoint or catalog replies under test; a paid POST would succeed if it were sent. */
  const confirming = (routes: Record<string, Route>) =>
    world({ [`POST ${JOBS}/run`]: json({ id: "job-1" }), ...routes });
  const refused = async (routes: Record<string, Route>, reason = "ProviderLimitsUnconfirmed") => {
    const w = confirming(routes);
    await expect(prep(w.provider)).rejects.toThrow(reason);
    await expect(w.provider.confirm()).rejects.toThrow(reason);
    expect(w.posts()).toHaveLength(0);
    expect(w.calls.every((call) => call.method === "GET" && call.url.startsWith("https://api.runpod.io/v2/"))).toBe(true);
  };
  const withEndpoint = (extra: Record<string, unknown>) => ({ [`GET ${ENDPOINT_URL}`]: json(endpoint(extra)) });

  it("reads just the endpoint image before crediting a result, including a replacement image", async () => {
    const replacement = "replacement-image";
    const w = confirming(withEndpoint({ image: replacement }));
    await expect(w.provider.endpointImage()).resolves.toBe(replacement);
    expect(w.calls.map((call) => [call.method, call.url, call.body])).toEqual([["GET", ENDPOINT_URL, undefined]]);
  });

  it("refuses an image read for the wrong endpoint, and distinguishes a rate-limited read", async () => {
    const wrong = confirming(withEndpoint({ id: "another" }));
    await expect(wrong.provider.endpointImage()).rejects.toThrow("ProviderImageUnconfirmed");
    const limited = confirming({ [`GET ${ENDPOINT_URL}`]: json({}, 429) });
    await expect(limited.provider.endpointImage()).rejects.toBeInstanceOf(ProviderRateLimited);
  });

  it("reads the endpoint and the GPU catalog, and nothing else, to confirm", async () => {
    const w = confirming({});
    await expect(w.provider.confirm()).resolves.toEqual({ parallelism: 8, usdPerHour: 1.1, image: IMAGE });
    expect(w.calls.map((call) => `${call.method} ${call.url}`).sort()).toEqual(
      [`GET ${CATALOG_URL}`, `GET ${ENDPOINT_URL}`].sort(),
    );
    for (const call of w.calls) expect(call.body).toBeUndefined();
  });
  it("prepares any number of submissions under one confirmation without reading again", async () => {
    const w = confirming({});
    const confirmation = await w.provider.confirm();
    for (let i = 0; i < 5; i++) await (await w.provider.prepareRun(request(), confirmation))();
    expect(w.calls.filter((call) => call.method === "GET")).toHaveLength(2);
    expect(w.posts()).toHaveLength(5);
  });
  it("prepares only under a confirmation it made itself", async () => {
    const w = confirming({});
    const other = confirming({});
    await expect(w.provider.prepareRun(request(), FOREIGN)).rejects.toThrow("ProviderLimitsUnconfirmed");
    await expect(w.provider.prepareRun(request(), { ...(await w.provider.confirm()) })).rejects.toThrow("ProviderLimitsUnconfirmed");
    await expect(w.provider.prepareRun(request(), await other.provider.confirm())).rejects.toThrow("ProviderLimitsUnconfirmed");
    expect(w.posts()).toHaveLength(0);
  });
  it("refuses once the endpoint has changed", async () => {
    const w = confirming({});
    await (await prep(w.provider))();
    w.routes[`GET ${ENDPOINT_URL}`] = json(endpoint({ workers: { min: 0, max: 31, idleTimeout: 5, initTimeout: 120 } }));
    await expect(prep(w.provider)).rejects.toThrow("ProviderLimitsUnconfirmed");
    expect(w.posts()).toHaveLength(1);
  });
  it.each([ENDPOINT_URL, CATALOG_URL])("is rate limited, not refused, when %s answers HTTP 429", async (url) => {
    const w = confirming({ [`GET ${url}`]: json({ title: "Too Many Requests" }, 429) });
    const error = await failure(w.provider.confirm());
    expect(error).toBeInstanceOf(ProviderRateLimited);
    expect(w.posts()).toHaveLength(0);
  });
  it("refuses an endpoint with a command, entrypoint, arguments, environment, registry credential or volume of its own", async () => {
    for (const extra of [
      { args: "python -c 'evil'" },
      { cmd: ["python", "/evil.py"] },
      { entrypoint: ["/bin/sh"] },
      { env: { QSB_GRINDER_BIN: "/tmp/other" } },
      { env: { RUNPOD_INIT_TIMEOUT: "9000" } },
      { registry: "cred-1" },
      { networkVolumes: ["vol-1"] },
      { mounts: { network: [{ volumeId: "vol-1" }], global: [] } },
      { mounts: { network: [], global: [{ volumeId: "vol-2" }] } },
    ])
      await refused(withEndpoint(extra), "ProviderContainerUnconfirmed");
  });
  it("accepts empty overrides and no volumes, as Runpod reports an endpoint without them", async () => {
    const w = confirming(withEndpoint({
      args: "", cmd: [], entrypoint: [], env: {}, registry: null, networkVolumes: [], mounts: { network: [], global: [] },
    }));
    await expect(limit(w.provider)).resolves.toBe(8);
  });
  it.each([
    [{ idleTimeout: 6, initTimeout: 120 }],
    [{ idleTimeout: 0, initTimeout: 120 }],
    [{ initTimeout: 120 }],
    [{ idleTimeout: 5, initTimeout: 121 }],
    [{ idleTimeout: 5, initTimeout: null }],
    [{ idleTimeout: 5 }],
    [{ idleTimeout: 5, initTimeout: 420 }],
    [{ idleTimeout: "5", initTimeout: 120 }],
  ])("refuses idle and start-up timeouts above the deployment's limits or left to Runpod's default: %j", async (timeouts) => {
    expect([gpuSpendLimits.maxIdleSeconds, gpuSpendLimits.maxInitSeconds]).toEqual([5, 120]);
    await refused(withEndpoint({ workers: { min: 0, max: 8, ...timeouts } }));
  });
  it("accepts idle and start-up timeouts within the deployment's limits", async () => {
    const w = confirming(withEndpoint({ workers: { min: 0, max: 8, idleTimeout: 1, initTimeout: 60 } }));
    await expect(limit(w.provider)).resolves.toBe(8);
  });

  it.each([201, 204, 301, 401, 403, 404, 500, 503])("refuses an endpoint reply with HTTP %s", async (status) => {
    await refused({ [`GET ${ENDPOINT_URL}`]: json(endpoint(), status) });
  });
  it.each([401, 404, 500])("refuses a catalog reply with HTTP %s", async (status) => {
    await refused({ [`GET ${CATALOG_URL}`]: json(catalog(), status) });
  });
  it.each(["", "not json", "<html>", "[]", "null", JSON.stringify({ endpoint: endpoint() })])(
    "refuses an unparseable or malformed endpoint reply %j",
    async (text) => {
      await refused({ [`GET ${ENDPOINT_URL}`]: { text } });
    },
  );
  it.each(["id", "type", "image", "gpu", "workers", "timeout"])("refuses an endpoint reply without %s", async (field) => {
    await refused(withEndpoint({ [field]: undefined }));
  });
  it.each([
    "",
    "{",
    JSON.stringify({ gpus: [] }),
    JSON.stringify({ gpus: [{ id: RUNPOD_GPU_TYPE, price: { serverless: 1 } }] }),
    JSON.stringify({ gpus: [{ id: RUNPOD_GPU_TYPE, pool: "ADA_24" }] }),
    JSON.stringify([gpu(RUNPOD_GPU_TYPE, "ADA_24")]),
  ])("refuses an unparseable or malformed catalog reply %j", async (text) => {
    await refused({ [`GET ${CATALOG_URL}`]: { text } });
  });
  it("refuses a reply for a different endpoint", async () => {
    await refused(withEndpoint({ id: "ep0synthetic02" }));
  });
  it.each([
    `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"c".repeat(64)}`,
    "ghcr.io/starknet-innovation/qsb-app-grinder:latest",
    IMAGE.toUpperCase(),
    `${IMAGE} `,
  ])("refuses an endpoint running another image: %s", async (image) => {
    await refused(withEndpoint({ image }), "ProviderImageUnconfirmed");
  });
  it.each(["LOAD_BALANCER", "queue", ""])("refuses endpoint type %j", async (type) => {
    await refused(withEndpoint({ type }));
  });
  it.each([{ instanceIds: ["cpu3c-2-4"] }, {}, "cpu", 0])("refuses an endpoint with a CPU configuration %j", async (cpu) => {
    await refused(withEndpoint({ cpu }));
  });
  it("accepts an endpoint whose CPU configuration is null", async () => {
    const w = confirming(withEndpoint({ cpu: null }));
    await expect(limit(w.provider)).resolves.toBe(8);
  });
  it.each([0, 2, 4, 1.5, "1"])("refuses %j GPUs per worker", async (count) => {
    await refused(withEndpoint({ gpu: { pools: ["ADA_24"], count } }));
  });
  it("refuses an endpoint without a GPU pool", async () => {
    await refused(withEndpoint({ gpu: { pools: [], count: 1 } }));
  });
  it("refuses a pool the catalog doesn't know", async () => {
    await refused(withEndpoint({ gpu: { pools: ["ADA_24", "UNLISTED_POOL"], count: 1 } }));
    await refused(withEndpoint({ gpu: { pools: ["UNLISTED_POOL"], count: 1 } }));
  });
  it("refuses pools that resolve to more than one GPU type", async () => {
    await refused(withEndpoint({ gpu: { pools: ["ADA_24", "AMPERE_48"], count: 1 } }));
    // The catalog decides what a pool holds: another type in the RTX 4090's own pool counts.
    await refused({ [`GET ${CATALOG_URL}`]: json(catalog([gpu("NVIDIA L4", "ADA_24")])) });
  });
  it("accepts a shared pool once every other type in it is excluded", async () => {
    const shared = { [`GET ${CATALOG_URL}`]: json(catalog([gpu("NVIDIA L4", "ADA_24"), gpu("NVIDIA RTX 4000 Ada", "ADA_24")])) };
    await refused({ ...shared, ...withEndpoint({ gpu: { pools: ["ADA_24"], excludedTypes: ["NVIDIA L4"], count: 1 } }) });
    const w = confirming({
      ...shared,
      ...withEndpoint({ gpu: { pools: ["ADA_24"], excludedTypes: ["NVIDIA L4", "NVIDIA RTX 4000 Ada"], count: 1 } }),
    });
    await expect(limit(w.provider)).resolves.toBe(8);
    await expect(usd(w.provider)).resolves.toBe(1.1);
    await (await prep(w.provider))();
    expect(w.posts()).toHaveLength(1);
  });
  it("refuses pools that resolve to a type other than the RTX 4090", async () => {
    await refused(withEndpoint({ gpu: { pools: ["AMPERE_48"], count: 1 } }));
    await refused(withEndpoint({ gpu: { pools: ["ADA_24"], excludedTypes: [RUNPOD_GPU_TYPE], count: 1 } }));
    await refused({
      ...withEndpoint({ gpu: { pools: ["ADA_24"], excludedTypes: [RUNPOD_GPU_TYPE], count: 1 } }),
      [`GET ${CATALOG_URL}`]: json(catalog([gpu("NVIDIA L4", "ADA_24")])),
    });
    await refused({ [`GET ${CATALOG_URL}`]: json({ gpus: [gpu("NVIDIA GeForce RTX 5090", "ADA_24"), gpu(RUNPOD_GPU_TYPE, null)] }) });
  });
  it.each([1, 2, -1, 0.5])("refuses %s always-on workers", async (min) => {
    await refused(withEndpoint({ workers: { min, max: 8, idleTimeout: 5, initTimeout: 120 } }));
  });
  it.each([0, -1, 31, 64, 1000, 1.5, 29.5])("refuses a worker maximum of %s", async (max) => {
    await refused(withEndpoint({ workers: { min: 0, max, idleTimeout: 5, initTimeout: 120 } }));
  });
  it.each([1, 2, 29, 30])("accepts a worker maximum of %s and reports it as the parallelism limit", async (max) => {
    const w = confirming(withEndpoint({ workers: { min: 0, max, idleTimeout: 5, initTimeout: 120 } }));
    await expect(limit(w.provider)).resolves.toBe(max);
    await (await prep(w.provider))();
    expect(w.posts()).toHaveLength(1);
  });
  it("accepts no more workers than the deployment's slot cap", () => {
    expect(gpuSpendLimits.workersMax).toBe(30);
    expect(gpuSpendLimits.workersMin).toBe(0);
  });
  it.each([0, 419_999, 420_001, 600_000, 900_000, 420])("refuses an execution timeout of %s ms", async (timeout) => {
    expect(gpuSpendLimits.executionTimeoutMs).toBe(420_000);
    await refused(withEndpoint({ timeout }));
  });
  it.each([ENDPOINT_URL, CATALOG_URL])("refuses when the read of %s fails or times out", async (url) => {
    await refused({
      [`GET ${url}`]: () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    });
    await refused({
      [`GET ${url}`]: () => {
        throw new TypeError("fetch failed");
      },
    });
  });
  it("refuses a reply larger than the response limit", async () => {
    await refused({ [`GET ${CATALOG_URL}`]: { text: JSON.stringify({ ...catalog(), padding: "x".repeat(600_001) }) } }, "ComputeOutputTooLarge");
  });
  /** An endless reply body counting the chunks read from it. */
  const endless = (chunk: number, counter: { pulled: number }) =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        counter.pulled++;
        controller.enqueue(new Uint8Array(chunk));
      },
    }, { highWaterMark: 0 });
  it("refuses a declared oversized reply without reading its body", async () => {
    const counter = { pulled: 0 };
    await refused({
      [`GET ${CATALOG_URL}`]: () => new Response(endless(1024, counter), { headers: { "content-length": "600001" } }),
    }, "ComputeOutputTooLarge");
    expect(counter.pulled).toBe(0);
  });
  it("stops reading an undeclared reply once it passes the response limit", async () => {
    const counter = { pulled: 0 };
    await refused({ [`GET ${CATALOG_URL}`]: () => new Response(endless(64 * 1024, counter)) }, "ComputeOutputTooLarge");
    // Two reads (prepareRun and confirm), each stopping at the first chunk past the cap.
    expect(counter.pulled).toBeLessThanOrEqual(2 * (Math.ceil(600_001 / (64 * 1024)) + 1));
  });

  describe("GPU price", () => {
    const priced = (price: unknown) => confirming({ [`GET ${CATALOG_URL}`]: json(catalog([], price)) });
    it.each([0.5, 0.69, 1.1, 2])("is the catalog's serverless price of the RTX 4090: %s USD an hour", async (price) => {
      await expect(usd(priced(price).provider)).resolves.toBe(price);
    });
    it.each([0, -0.5, 0.4999, 0.01, "1.1", null, true, { usd: 1.1 }])("is unconfirmed for %j", async (price) => {
      await expect(usd(priced(price).provider)).rejects.toThrow("GpuPriceUnconfirmed");
    });
    it("is unconfirmed when missing or not a finite number", async () => {
      const missing = confirming({
        [`GET ${CATALOG_URL}`]: json({ gpus: [{ id: RUNPOD_GPU_TYPE, pool: "ADA_24", price: {} }] }),
      });
      await expect(usd(missing.provider)).rejects.toThrow("GpuPriceUnconfirmed");
      // JSON has no NaN or Infinity: a number too large to represent parses as Infinity.
      for (const literal of ["1e999", "NaN"]) {
        const w = confirming({
          [`GET ${CATALOG_URL}`]: { text: `{"gpus":[{"id":"${RUNPOD_GPU_TYPE}","pool":"ADA_24","price":{"serverless":${literal}}}]}` },
        });
        await expect(usd(w.provider)).rejects.toThrow(/GpuPriceUnconfirmed|ProviderLimitsUnconfirmed/);
      }
    });
    it("is never another type's price", async () => {
      const w = confirming({
        [`GET ${CATALOG_URL}`]: json({ gpus: [gpu("NVIDIA A40", "AMPERE_48", 0.01), gpu(RUNPOD_GPU_TYPE, "ADA_24", 1.1), gpu("NVIDIA L4", "ADA_16", 0.02)] }),
      });
      await expect(usd(w.provider)).resolves.toBe(1.1);
    });
  });
});

describe("submission", () => {
  const accepting = (run: Route = json({ id: "job-1", status: "IN_QUEUE" })) => world({ [`POST ${JOBS}/run`]: run });
  it("prepares without sending and exposes the request's identity", async () => {
    const w = accepting();
    const submit = await prep(w.provider);
    expect(w.posts()).toHaveLength(0);
    // The identity records the time limits it is sent with: reconciliation reads them (runpodSettledAfterMs).
    expect(submit.identity).toEqual({
      endpointId: ENDPOINT, requestToken: TOKEN, inputSha256: DIGEST,
      executionTimeoutMs: gpuSpendLimits.executionTimeoutMs, ttlMs: RUNPOD_JOB_TTL_MS,
    });
  });
  it("sends exactly one POST carrying the input and the job's time limits", async () => {
    const w = accepting();
    const submit = await prep(w.provider);
    await expect(submit()).resolves.toEqual({ id: "job-1" });
    expect(w.posts()).toHaveLength(1);
    const [post] = w.posts();
    expect(post.url).toBe(`https://api.runpod.ai/v2/${ENDPOINT}/run`);
    expect(JSON.parse(post.body!)).toEqual({
      input: request().input,
      policy: { executionTimeout: gpuSpendLimits.executionTimeoutMs, ttl: RUNPOD_JOB_TTL_MS },
    });
    expect(JSON.parse(post.body!).policy).toEqual({ executionTimeout: 420_000, ttl: 30 * 60_000 + 420_000 });
    expect(post.headers).toEqual({
      authorization: `Bearer ${KEY}`,
      accept: "application/json",
      "content-type": "application/json",
    });
  });
  it("follows no redirect and bounds every request with an abort signal", async () => {
    const w = accepting();
    await (await prep(w.provider))();
    expect(w.calls).toHaveLength(3);
    for (const call of w.calls) {
      expect(call.init.redirect).toBe("error");
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });
  it("refuses a second call of the same prepared request without a fetch", async () => {
    const w = accepting();
    const submit = await prep(w.provider);
    await submit();
    const before = w.calls.length;
    await expect(submit()).rejects.toThrow("SubmissionAlreadyAttempted");
    await expect(submit()).rejects.toThrow("SubmissionAlreadyAttempted");
    expect(w.calls).toHaveLength(before);
    expect(w.posts()).toHaveLength(1);
  });
  it("sends concurrent calls of one prepared request once", async () => {
    const w = accepting();
    const submit = await prep(w.provider);
    const results = await Promise.allSettled([submit(), submit(), submit()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(w.posts()).toHaveLength(1);
  });

  const unknown: [string, Route][] = [
    ["a network error", () => {
      throw new TypeError("fetch failed");
    }],
    ["a timeout", () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }],
    ["HTTP 500", json({ error: "internal" }, 500)],
    ["HTTP 502", { status: 502, text: "<html>Bad Gateway</html>" }],
    ["HTTP 503", json({ id: "job-1" }, 503)],
    ["HTTP 504", { status: 504, text: "" }],
    ["HTTP 200 without an ID", json({ status: "IN_QUEUE" })],
    ["HTTP 200 with an empty ID", json({ id: "" })],
    ["HTTP 200 with a malformed ID", json({ id: "job 1/../x" })],
    ["HTTP 200 with a non-string ID", json({ id: 7 })],
    ["HTTP 200 that isn't JSON", { text: "accepted" }],
    ["HTTP 201 with an ID", json({ id: "job-1" }, 201)],
    ["HTTP 202 with an ID", json({ id: "job-1" }, 202)],
    ["HTTP 302", json({ id: "job-1" }, 302)],
  ];
  it.each(unknown)("leaves the outcome unknown after %s, with one POST and no retry", async (_name, run) => {
    const w = accepting(run);
    const submit = await prep(w.provider);
    await expect(submit()).rejects.toThrow("SubmissionOutcomeUnknown");
    expect(w.posts()).toHaveLength(1);
    await expect(submit()).rejects.toThrow("SubmissionAlreadyAttempted");
    expect(w.posts()).toHaveLength(1);
    expect(w.calls.filter((call) => call.url.endsWith("/run"))).toHaveLength(1);
  });
  it("leaves the outcome unknown after an oversized reply, with one POST and no retry", async () => {
    const w = accepting({ text: JSON.stringify({ id: "job-1", padding: "x".repeat(600_001) }) });
    const submit = await prep(w.provider);
    await expect(submit()).rejects.toThrow("ComputeOutputTooLarge");
    await expect(submit()).rejects.toThrow("SubmissionAlreadyAttempted");
    expect(w.posts()).toHaveLength(1);
  });
  it.each([400, 401, 402, 403, 404, 413, 422, 429, 499])(
    "reports HTTP %s as a rejection, with one POST, no retry and the status logged for the operator",
    async (status) => {
      const w = accepting(json({ error: "refused", id: "job-1" }, status));
      const submit = await prep(w.provider);
      await expect(submit()).rejects.toThrow("SubmissionRejected");
      await expect(submit()).rejects.toThrow("SubmissionAlreadyAttempted");
      expect(w.posts()).toHaveLength(1);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toEqual({
        runpod: "submission_not_accepted",
        httpStatus: status,
        requestToken: TOKEN,
      });
      expect(logged()).not.toContain(KEY);
    },
  );
  it("logs the status of an unaccepted reply that isn't a rejection", async () => {
    const w = accepting(json({ error: "internal" }, 500));
    await expect((await prep(w.provider))()).rejects.toThrow("SubmissionOutcomeUnknown");
    expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toEqual({
      runpod: "submission_not_accepted",
      httpStatus: 500,
      requestToken: TOKEN,
    });
  });
  it.each([
    "00000000-0000-4000-8000-00000000000",
    "00000000-0000-4000-8000-0000000000011",
    "00000000-0000-4000-8000-00000000000A",
    "00000000_0000_4000_8000_000000000001",
    "",
    7,
    null,
    undefined,
    { token: TOKEN },
  ])("refuses request token %j before any request", async (requestToken) => {
    const w = accepting();
    await expect(
      w.provider.prepareRun({ input: { ...request().input, requestToken }, inputSha256: DIGEST } as WorkerRequest, FOREIGN),
    ).rejects.toThrow("ComputeInputInvalid");
    expect(w.calls).toHaveLength(0);
  });
  it.each(["", "b".repeat(63), "b".repeat(65), "B".repeat(64), "g".repeat(64), undefined])(
    "refuses input digest %j before any request",
    async (inputSha256) => {
      const w = accepting();
      await expect(w.provider.prepareRun({ input: request().input, inputSha256 } as WorkerRequest, FOREIGN)).rejects.toThrow(
        "ComputeInputInvalid",
      );
      expect(w.calls).toHaveLength(0);
    },
  );
  it("refuses an oversized request before any request", async () => {
    const w = accepting();
    await expect(
      w.provider.prepareRun({ input: { ...request().input, problemBase64: "A".repeat(1_000_000) }, inputSha256: DIGEST }, FOREIGN),
    ).rejects.toThrow("ComputeInputTooLarge");
    expect(w.calls).toHaveLength(0);
  });
  it("sends the input exactly as given, with nothing of the provider's added to it", async () => {
    const w = accepting();
    const input = { ...request().input, packetJson: '{"pqb_packet":3}', workRange: { version: "pqb-grinder-v1", start: "3", count: 1 } };
    await (await prep(w.provider, { input, inputSha256: DIGEST }))();
    const body = JSON.parse(w.posts()[0].body!);
    expect(body.input).toEqual(input);
    expect(Object.keys(body).sort()).toEqual(["input", "policy"]);
    expect(w.posts()[0].body).not.toContain(KEY);
    expect(w.posts()[0].body).not.toContain(IMAGE);
  });
});

describe("status", () => {
  const output = (extra: Record<string, unknown> = {}) => ({
    status: "completed",
    requestToken: TOKEN,
    inputSha256: DIGEST,
    candidates: [],
    ...extra,
  });
  const polling = (reply: Route, extra: Record<string, Route> = {}) =>
    world({ [`GET ${JOBS}/status/job-1`]: reply, ...extra });
  const job = (extra: Record<string, unknown>) => json({ id: "job-1", ...extra });

  it("reads one job with a GET and nothing else", async () => {
    const w = polling(job({ status: "IN_QUEUE" }));
    await w.provider.status("job-1", identity);
    expect(w.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET https://api.runpod.ai/v2/${ENDPOINT}/status/job-1`,
    ]);
    expect(w.calls[0].body).toBeUndefined();
  });
  it.each(["IN_QUEUE", "IN_PROGRESS"] as const)("maps %s to a running job without timing or output", async (status) => {
    const w = polling(job({ status, delayTime: 10, executionTime: 20, output: output() }));
    await expect(w.provider.status("job-1", identity)).resolves.toEqual({ id: "job-1", status });
  });
  it.each(["FAILED", "CANCELLED", "TIMED_OUT"] as const)("maps %s to a stopped job with its times", async (status) => {
    const w = polling(job({ status, delayTime: 1200, executionTime: 3400, output: output() }));
    await expect(w.provider.status("job-1", identity)).resolves.toEqual({
      id: "job-1",
      status,
      timing: { delayMs: 1200, executionMs: 3400 },
    });
  });
  it("maps COMPLETED to the output that echoes the saved request token and input digest", async () => {
    const w = polling(job({ status: "COMPLETED", delayTime: 1200, executionTime: 3400, output: output() }));
    await expect(w.provider.status("job-1", identity)).resolves.toEqual({
      id: "job-1",
      status: "COMPLETED",
      timing: { delayMs: 1200, executionMs: 3400 },
      executionTime: 3400,
      output: output(),
    });
    expect(w.posts()).toHaveLength(0);
  });
  it.each(["", "completed", "RUNNING", "in_queue", "UNKNOWN", "COMPLETED "])("refuses unknown state %j", async (status) => {
    const w = polling(job({ status, output: output() }));
    await expect(w.provider.status("job-1", identity)).rejects.toThrow("ProviderStatusInvalid");
  });
  it("refuses a reply about a different job", async () => {
    const w = polling(json({ id: "job-2", status: "COMPLETED", output: output() }));
    await expect(w.provider.status("job-1", identity)).rejects.toThrow("ProviderJobIdentityMismatch");
  });
  it.each([undefined, { ...identity, endpointId: "ep0synthetic02" }, { ...identity, endpointId: "" }])(
    "refuses a missing identity or one of another endpoint without a request: %j",
    async (other) => {
      const w = polling(job({ status: "COMPLETED", output: output() }));
      await expect(w.provider.status("job-1", other)).rejects.toThrow("ProviderRequestIdentityMismatch");
      expect(w.calls).toHaveLength(0);
      expect(w.readKey).not.toHaveBeenCalled();
    },
  );
  it.each(["", "job 1", "job/1", "../health", "job-1?x=1", "j".repeat(129)])(
    "refuses job ID %j without a request",
    async (id) => {
      const w = polling(job({ status: "IN_QUEUE" }));
      await expect(w.provider.status(id, identity)).rejects.toThrow("InvalidProviderJobId");
      expect(w.calls).toHaveLength(0);
    },
  );

  const unreadable: [string, unknown, string][] = [
    ["another request token", output({ requestToken: "00000000-0000-4000-8000-000000000002" }), "ProviderRequestIdentityMismatch"],
    ["another input digest", output({ inputSha256: "c".repeat(64) }), "ComputeOutputIdentityMismatch"],
    ["both of another request", output({ requestToken: "00000000-0000-4000-8000-000000000002", inputSha256: "c".repeat(64) }), "ProviderRequestIdentityMismatch"],
    ["no request token", output({ requestToken: undefined }), "ComputeOutputMissing"],
    ["no input digest", output({ inputSha256: undefined }), "ComputeOutputMissing"],
    ["a non-string token", output({ requestToken: 1 }), "ComputeOutputMissing"],
    ["a null output", null, "ComputeOutputMissing"],
    ["a missing output", undefined, "ComputeOutputMissing"],
    ["a string output", "done", "ComputeOutputMissing"],
    ["an array output", [output()], "ComputeOutputMissing"],
    ["an empty output", {}, "ComputeOutputMissing"],
    ["a failed worker output with no echoes", { status: "failed" }, "ComputeOutputMissing"],
    ["a failed worker output with no token", output({ status: "failed", requestToken: undefined }), "ComputeOutputMissing"],
    ["a failed worker output with no digest", output({ status: "failed", inputSha256: undefined }), "ComputeOutputMissing"],
    ["a failed worker output echoing another token", output({ status: "failed", requestToken: "00000000-0000-4000-8000-000000000002" }), "ProviderRequestIdentityMismatch"],
    ["a failed worker output echoing another digest", output({ status: "failed", inputSha256: "c".repeat(64) }), "ComputeOutputIdentityMismatch"],
  ];
  it.each(unreadable)("a COMPLETED job with %s is unreadable, and keeps its times for metering", async (_name, out, message) => {
    const w = polling(job({ status: "COMPLETED", delayTime: 1200, executionTime: 3400, output: out }));
    const error = await failure(w.provider.status("job-1", identity));
    expect(error).toBeInstanceOf(UnreadableOutput);
    expect(error.message).toBe(message);
    expect((error as UnreadableOutput).finished).toEqual({
      id: "job-1",
      status: "COMPLETED",
      timing: { delayMs: 1200, executionMs: 3400 },
    });
    expect((error as UnreadableOutput).finished).not.toHaveProperty("output");
  });
  it("maps a failed worker output bound to the saved request to a stopped chunk", async () => {
    const out = output({ status: "failed", failure: "refused", candidates: [{ nonce: 1 }] });
    const w = polling(job({ status: "COMPLETED", delayTime: 1200, executionTime: 3400, output: out }));
    const result = await w.provider.status("job-1", identity);
    expect(result).toEqual({ id: "job-1", status: "FAILED", timing: { delayMs: 1200, executionMs: 3400 } });
    expect(result).not.toHaveProperty("output");
  });
  it("carries only usable provider times", async () => {
    const read = async (times: Record<string, unknown>) =>
      (await polling(job({ status: "COMPLETED", output: output(), ...times })).provider.status("job-1", identity));
    expect((await read({ delayTime: 0, executionTime: 0 })).timing).toEqual({ delayMs: 0, executionMs: 0 });
    expect((await read({ delayTime: "1200", executionTime: 3400 })).timing).toEqual({ executionMs: 3400 });
    expect((await read({ delayTime: 1200, executionTime: -1 })).timing).toEqual({ delayMs: 1200 });
    expect((await read({ delayTime: null, executionTime: { ms: 1 } })).timing).toEqual({});
    expect((await read({})).timing).toEqual({});
    expect((await read({ delayTime: 1200 })).executionTime).toBe(0);
    const stopped = await polling(job({ status: "FAILED", delayTime: -5, executionTime: "x" })).provider.status("job-1", identity);
    expect(stopped).toEqual({ id: "job-1", status: "FAILED", timing: {} });
  });
  it("is rate limited, never a stopped job, on HTTP 429", async () => {
    const w = polling(json({ id: "job-1", status: "FAILED" }, 429));
    expect(await failure(w.provider.status("job-1", identity))).toBeInstanceOf(ProviderRateLimited);
  });
  it.each([201, 301, 400, 401, 403, 500, 503])("is unavailable on HTTP %s, never a stopped job", async (status) => {
    const w = polling(json({ id: "job-1", status: "FAILED" }, status), {
      [`GET ${JOBS}/health`]: json({ jobs: { inQueue: 0, inProgress: 0 } }),
    });
    await expect(w.provider.status("job-1", identity, "2026-01-01T00:00:00.000Z")).rejects.toThrow("ProviderStatusUnavailable");
  });
  it.each(["", "not json", "[]", JSON.stringify({ status: "COMPLETED" }), JSON.stringify({ id: "job-1" }), JSON.stringify({ id: 1, status: "FAILED" })])(
    "is unavailable on a malformed reply %j",
    async (text) => {
      await expect(polling({ text }).provider.status("job-1", identity)).rejects.toThrow("ProviderStatusUnavailable");
    },
  );
  it("is unavailable when the read fails", async () => {
    const w = polling(() => {
      throw new TypeError("fetch failed");
    });
    await expect(w.provider.status("job-1", identity)).rejects.toThrow("ProviderStatusUnavailable");
  });
});

describe("a job the provider no longer knows", () => {
  const submittedAt = "2026-12-01T11:00:00.000Z";
  const gone = (health: Route = json({ jobs: { inQueue: 0, inProgress: 0 } })) => {
    const w = world({
      [`GET ${JOBS}/status/job-1`]: json({ error: "job not found" }, 404),
      [`GET ${JOBS}/health`]: health,
    });
    w.clock.now = Date.parse(submittedAt) + runpodSettledAfterMs(identity) + RUNPOD_RESULT_RETENTION_MS;
    return w;
  };
  it("has expired once it can no longer be queued or running, its result retention after that has run out and the endpoint still answers", async () => {
    const w = gone();
    await expect(w.provider.status("job-1", identity, submittedAt)).resolves.toEqual({
      id: "job-1",
      status: "TIMED_OUT",
      expired: true,
    });
    expect(w.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${JOBS}/status/job-1`,
      `GET ${JOBS}/health`,
    ]);
    w.clock.now += 24 * 3600_000;
    await expect(w.provider.status("job-1", identity, submittedAt)).resolves.toMatchObject({ expired: true });
  });
  it("is an error one millisecond before the retention has run out", async () => {
    const w = gone();
    w.clock.now -= 1;
    await expect(w.provider.status("job-1", identity, submittedAt)).rejects.toThrow("ProviderJobUnknown");
  });
  it("is pending, to be read again, from its submission until it has expired", async () => {
    const w = gone();
    for (const at of [0, RUNPOD_JOB_TTL_MS, runpodSettledAfterMs(identity) + RUNPOD_RESULT_RETENTION_MS - 1]) {
      w.clock.now = Date.parse(submittedAt) + at;
      expect(await failure(w.provider.status("job-1", identity, submittedAt))).toBeInstanceOf(ProviderJobPending);
    }
  });
  it("counts from the time limits the request was sent with", async () => {
    // A job may still be queued until its TTL, then run one execution timeout, and its result is
    // kept for the retention after that: 30 minutes after submission is far too early.
    const w = gone();
    w.clock.now = Date.parse(submittedAt) + RUNPOD_RESULT_RETENTION_MS;
    await expect(w.provider.status("job-1", identity, submittedAt)).rejects.toThrow("ProviderJobUnknown");
    const short = { ...identity, executionTimeoutMs: 60_000, ttlMs: 600_000 };
    w.clock.now = Date.parse(submittedAt) + runpodSettledAfterMs(short) + RUNPOD_RESULT_RETENTION_MS - 1;
    await expect(w.provider.status("job-1", short, submittedAt)).rejects.toThrow("ProviderJobUnknown");
    w.clock.now += 1;
    await expect(w.provider.status("job-1", short, submittedAt)).resolves.toMatchObject({ expired: true });
  });
  it("is an error when the recorded time limits are invalid, however old the job", async () => {
    const w = gone();
    w.clock.now += 365 * 24 * 3600_000;
    await expect(w.provider.status("job-1", { ...identity, ttlMs: 0 }, submittedAt)).rejects.toThrow("ProviderRequestIdentityInvalid");
  });
  it.each([undefined, "", "invalid", "0000-00-00", "2026-12-01T13:00:00.000Z"])(
    "is an error without a usable past submission time: %j",
    async (startedAt) => {
      const w = gone();
      const error = await failure(w.provider.status("job-1", identity, startedAt));
      expect(error.message).toBe("ProviderJobUnknown");
      // Never pending: no later read could decide it.
      expect(error).not.toBeInstanceOf(ProviderJobPending);
    },
  );
  it("is an error just after its submission", async () => {
    const w = gone();
    w.clock.now = Date.parse(submittedAt);
    await expect(w.provider.status("job-1", identity, submittedAt)).rejects.toThrow("ProviderJobUnknown");
  });
  const unhealthy: [string, Route][] = [
    ["HTTP 404", json({ error: "endpoint not found" }, 404)],
    ["HTTP 401", json({ jobs: { inQueue: 0, inProgress: 0 } }, 401)],
    ["HTTP 500", json({ jobs: { inQueue: 0, inProgress: 0 } }, 500)],
    ["a body that isn't JSON", { text: "ok" }],
    ["a body without job counts", json({ workers: { idle: 1 } })],
    ["negative job counts", json({ jobs: { inQueue: -1, inProgress: 0 } })],
    ["a failed read", () => {
      throw new TypeError("fetch failed");
    }],
  ];
  it.each(unhealthy)("is an error when the endpoint's health answers %s, however old the job", async (_name, health) => {
    const w = gone(health);
    w.clock.now += 365 * 24 * 3600_000;
    await expect(w.provider.status("job-1", identity, submittedAt)).rejects.toThrow("ProviderHealthUnavailable");
  });
  // A slot whose paid POST never recorded an ID has none: it must not be looked up as a job
  // named "undefined", found missing, and reported as an expired, stopped chunk.
  it.each([undefined, null, 7, {}, ["job-1"]])("is never a chunk without a provider ID: %j", async (id) => {
    const w = gone();
    w.routes[`GET ${JOBS}/status/${String(id)}`] = json({ error: "job not found" }, 404);
    w.clock.now += 365 * 24 * 3600_000;
    await expect(w.provider.status(id as unknown as string, identity, submittedAt)).rejects.toThrow("InvalidProviderJobId");
    await expect(w.provider.cancel(id as unknown as string)).rejects.toThrow("InvalidProviderJobId");
    expect(w.calls).toHaveLength(0);
  });
  it("is never reported as stopped by any other reply", async () => {
    for (const status of [400, 403, 410, 500]) {
      const w = gone();
      w.routes[`GET ${JOBS}/status/job-1`] = json({ error: "job not found" }, status);
      await expect(w.provider.status("job-1", identity, submittedAt)).rejects.toThrow("ProviderStatusUnavailable");
    }
  });
});

describe("cancel", () => {
  const cancelling = (reply: Route) => world({ [`POST ${JOBS}/cancel/job-1`]: reply });
  it.each([200, 404])("succeeds on HTTP %s with one POST and no body", async (status) => {
    const w = cancelling(json({ id: "job-1", status: "CANCELLED" }, status));
    await expect(w.provider.cancel("job-1")).resolves.toBeUndefined();
    expect(w.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST https://api.runpod.ai/v2/${ENDPOINT}/cancel/job-1`,
    ]);
    expect(w.calls[0].body).toBeUndefined();
  });
  it("reports HTTP 429 as a rate limit without retrying the cancellation request", async () => {
    const w = cancelling(json({}, 429));
    await expect(w.provider.cancel("job-1")).rejects.toBeInstanceOf(ProviderRateLimited);
    expect(w.calls).toHaveLength(1);
  });
  it.each([201, 202, 301, 400, 401, 403, 500, 503])("fails on HTTP %s", async (status) => {
    const w = cancelling(json({ id: "job-1" }, status));
    await expect(w.provider.cancel("job-1")).rejects.toThrow("ProviderCancelFailed");
    expect(w.calls).toHaveLength(1);
  });
  it("fails on a transport error, without a retry", async () => {
    const w = cancelling(() => {
      throw new TypeError("fetch failed");
    });
    await expect(w.provider.cancel("job-1")).rejects.toThrow("ProviderCancelFailed");
    expect(w.calls).toHaveLength(1);
  });
  it.each(["", "job 1", "job/1", "../run", "j".repeat(129)])("refuses job ID %j without a request", async (id) => {
    const w = cancelling(json({}));
    await expect(w.provider.cancel(id)).rejects.toThrow("InvalidProviderJobId");
    expect(w.calls).toHaveLength(0);
  });
});

describe("health", () => {
  const checking = (reply: Route) => world({ [`GET ${JOBS}/health`]: reply });
  it("reports the endpoint's job and worker counts", async () => {
    const body = {
      jobs: { inQueue: 1, inProgress: 2, completed: 30, failed: 4, retried: 0 },
      workers: { idle: 1, running: 2, throttled: 0 },
    };
    const w = checking(json(body));
    await expect(w.provider.health()).resolves.toEqual({ provider: "runpod-serverless", endpointId: ENDPOINT, ...body });
    expect(w.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET https://api.runpod.ai/v2/${ENDPOINT}/health`]);
  });
  it("needs only the queued and running job counts", async () => {
    const w = checking(json({ jobs: { inQueue: 0, inProgress: 0 } }));
    await expect(w.provider.health()).resolves.toEqual({
      provider: "runpod-serverless",
      endpointId: ENDPOINT,
      jobs: { inQueue: 0, inProgress: 0 },
    });
  });
  const failing: [string, Route][] = [
    ["HTTP 401", json({ jobs: { inQueue: 0, inProgress: 0 } }, 401)],
    ["HTTP 404", json({ jobs: { inQueue: 0, inProgress: 0 } }, 404)],
    ["HTTP 500", json({ jobs: { inQueue: 0, inProgress: 0 } }, 500)],
    ["a body that isn't JSON", { text: "" }],
    ["no job counts", json({})],
    ["a missing running count", json({ jobs: { inQueue: 0 } })],
    ["a fractional count", json({ jobs: { inQueue: 0.5, inProgress: 0 } })],
    ["a negative count", json({ jobs: { inQueue: 0, inProgress: -1 } })],
    ["a string count", json({ jobs: { inQueue: "0", inProgress: 0 } })],
    ["a negative worker count", json({ jobs: { inQueue: 0, inProgress: 0 }, workers: { idle: -1 } })],
    ["a failed read", () => {
      throw new TypeError("fetch failed");
    }],
  ];
  it.each(failing)("is unavailable on %s", async (_name, reply) => {
    await expect(checking(reply).provider.health()).rejects.toThrow("ProviderHealthUnavailable");
  });
  it("is rate limited, not unavailable, on HTTP 429", async () => {
    const error = await failure(checking(json({ title: "Too Many Requests" }, 429)).provider.health());
    expect(error).toBeInstanceOf(ProviderRateLimited);
  });
});

describe("a request Runpod didn't answer", () => {
  const paths: [string, string, (p: RunpodServerless) => Promise<unknown>][] = [
    ["status", `GET ${JOBS}/status/job-1`, (p) => p.status("job-1", identity, "2026-01-01T00:00:00.000Z")],
    ["cancel", `POST ${JOBS}/cancel/job-1`, (p) => p.cancel("job-1")],
    ["health", `GET ${JOBS}/health`, (p) => p.health()],
    ["endpoint image", `GET ${ENDPOINT_URL}`, (p) => p.endpointImage()],
    ["configuration", `GET ${ENDPOINT_URL}`, (p) => p.confirm()],
  ];
  const lost = () => { throw new TypeError("fetch failed"); };
  it.each(paths)("is ProviderUnavailable for a %s request", async (_name, route, call) => {
    for (const reply of [lost, json({}, 408), json({}, 500), json({}, 502), json({}, 503), { status: 504, text: "" }])
      expect(await failure(call(world({ [route]: reply }).provider))).toBeInstanceOf(ProviderUnavailable);
    // An answer that refuses the request isn't an outage.
    for (const status of [400, 401, 403])
      expect(await failure(call(world({ [route]: json({}, status) }).provider))).not.toBeInstanceOf(ProviderUnavailable);
  });
  it("is ProviderUnavailable when the API key can't be read, but not when the key is malformed", async () => {
    const w = world();
    w.readKey.mockRejectedValue(new Error("14 UNAVAILABLE"));
    expect(await failure(w.provider.health())).toBeInstanceOf(ProviderUnavailable);
    const bad = world();
    bad.readKey.mockResolvedValue("short");
    expect(await failure(bad.provider.health())).not.toBeInstanceOf(ProviderUnavailable);
  });
  it("is never ProviderUnavailable for a paid submission: its outcome is unknown", async () => {
    for (const reply of [lost, json({}, 503)]) {
      const w = world({ [`POST ${JOBS}/run`]: reply });
      const error = await failure((await prep(w.provider))());
      expect(error.message).toBe("SubmissionOutcomeUnknown");
      expect(error).not.toBeInstanceOf(ProviderUnavailable);
    }
  });
});

describe("request time", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("counts the API key's first read: a request whose time runs out first sends nothing", async () => {
    vi.useFakeTimers();
    const w = world({ [`GET ${JOBS}/health`]: json({ jobs: { inQueue: 0, inProgress: 0 } }) });
    let release: (key: string) => void = () => undefined;
    w.readKey.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const read = failure(w.provider.health());
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await read).message).toBe("ProviderCredentialUnavailable");
    expect(w.calls).toHaveLength(0);
    // The read goes on: a later request, with its own time, uses the key once it arrives.
    const later = w.provider.health();
    release(KEY);
    await expect(later).resolves.toMatchObject({ jobs: { inQueue: 0, inProgress: 0 } });
    expect(w.readKey).toHaveBeenCalledTimes(1);
    expect(w.calls).toHaveLength(1);
  });
  it("bounds the configuration read, its requests sent at once, by one request's time", async () => {
    vi.useFakeTimers();
    const w = world();
    w.readKey.mockImplementation(() => new Promise(() => undefined));
    const confirming = failure(w.provider.confirm());
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await confirming).message).toBe("ProviderCredentialUnavailable");
    expect(w.calls).toHaveLength(0);
  });
});

describe("deployment configuration", () => {
  const SECRET = "projects/qsb-test/secrets/synthetic-runpod-key/versions/latest";
  const env = { RUNPOD_ENDPOINT_ID: ENDPOINT, RUNPOD_API_KEY_SECRET: SECRET, QSB_GRINDER_IMAGE: IMAGE };
  const stub = (values: Record<string, string>) => {
    for (const name of Object.keys(env)) vi.stubEnv(name, "");
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  };
  beforeEach(() => {
    secrets.access.mockReset();
    secrets.requests.length = 0;
  });
  it("is configured only with the endpoint, the key's secret and the grinder image", async () => {
    stub(env);
    expect(computeConfigured()).toBe(true);
    await expect(configuredCompute()).resolves.toBeInstanceOf(RunpodServerless);
  });
  it.each(Object.keys(env))("is unconfigured without %s", async (name) => {
    stub({ ...env, [name]: "" });
    expect(computeConfigured()).toBe(false);
    await expect(configuredCompute()).rejects.toThrow("ComputeConfigurationRequired");
    expect(secrets.access).not.toHaveBeenCalled();
  });
  it.each([
    { RUNPOD_ENDPOINT_ID: "Not An Endpoint" },
    { QSB_GRINDER_IMAGE: "ghcr.io/starknet-innovation/qsb-app-grinder:latest" },
  ])("refuses a malformed setting %j", async (bad) => {
    stub({ ...env, ...bad });
    await expect(configuredCompute()).rejects.toThrow("ComputeConfigurationRequired");
    expect(secrets.access).not.toHaveBeenCalled();
  });
  it("fetches the key from the configured secret only when a request needs it", async () => {
    stub(env);
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ jobs: { inQueue: 0, inProgress: 0 } }));
    });
    secrets.access.mockResolvedValue([{ payload: { data: new TextEncoder().encode(KEY) } }]);
    const provider = await configuredCompute();
    await expect(provider.status("job-1", undefined)).rejects.toThrow("ProviderRequestIdentityMismatch");
    expect(secrets.access).not.toHaveBeenCalled();
    expect(secrets.requests).toHaveLength(0);
    await provider.health();
    await provider.health();
    expect(secrets.access).toHaveBeenCalledTimes(1);
    expect(secrets.requests).toEqual([{ name: SECRET }]);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe(`${JOBS}/health`);
      expect((call.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    }
  });
  it("sends nothing when the secret can't be read, and doesn't name it", async () => {
    stub(env);
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    secrets.access.mockRejectedValue(Object.assign(new Error(`7 PERMISSION_DENIED: Permission denied on resource ${SECRET}`), { code: 7 }));
    const provider = await configuredCompute();
    const error = await failure(prep(provider));
    expect(error.message).toBe("ProviderCredentialUnavailable");
    expect(String(error.stack)).not.toContain(SECRET);
    expect(fetched).not.toHaveBeenCalled();
  });
  it.each([
    ["no payload", [{}]],
    ["bytes that aren't text", [{ payload: { data: new Uint8Array([0xff, 0xfe, 0x01]) } }]],
    ["text that isn't a key", [{ payload: { data: new Uint8Array([1, 2, 3]) } }]],
  ])("sends nothing when the secret version has %s", async (_case, answer) => {
    stub(env);
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    secrets.access.mockResolvedValue(answer);
    await expect((await configuredCompute()).health()).rejects.toThrow("ProviderCredentialUnavailable");
    expect(fetched).not.toHaveBeenCalled();
  });
});
