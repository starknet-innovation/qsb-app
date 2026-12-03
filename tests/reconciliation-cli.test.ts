import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job, SearchSlot } from "../src/lib/model";
import { reconciliationEnvironmentError } from "../server/reconciliation-environment";

const mocks = vi.hoisted(() => ({
  secret: vi.fn(),
  workflow: vi.fn(),
  allowed: vi.fn(() => true),
}));
vi.mock("../src/lib/releases/registry.generated", async () => {
  const { servedFixture, otherFixture } = await import("./solver-fixture");
  return { default: [servedFixture, otherFixture] };
});
vi.mock("@google-cloud/secret-manager", () => ({
  SecretManagerServiceClient: class {
    accessSecretVersion = mocks.secret;
  },
}));
vi.mock("@google-cloud/workflows", () => ({
  ExecutionsClient: class {
    createExecution = mocks.workflow;
  },
}));
vi.mock("../server/network", async (original) => ({
  ...(await original<typeof import("../server/network")>()),
  // Polling starts only while the deployment's mainnet switch is on.
  get transactionsEnabled() {
    return mocks.allowed();
  },
}));
vi.mock("../server/store", async (original) => {
  const actual = await original<typeof import("../server/store")>();
  return { ...actual, store: new actual.MemoryStore() };
});
import { store } from "../server/store";
import { RunpodServerless, RUNPOD_RESULT_RETENTION_MS, runpodSettledAfterMs } from "../server/runpod";
import { pinSolver } from "../src/lib/provenance";
import { fixtureVault, servedFixture } from "./solver-fixture";
import {
  reconcileSubmissionCli,
  reconcileUnknownSubmission,
} from "../server/reconcile-submission";

const required = {
  RECORDS_COLLECTION: "records",
  GOOGLE_CLOUD_PROJECT: "qsb-test",
  RUNPOD_ENDPOINT_ID: "ep0synthetic01",
  RUNPOD_API_KEY_SECRET: "projects/qsb-test/secrets/synthetic-runpod-key/versions/latest",
  QSB_GRINDER_IMAGE: `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:${"a".repeat(64)}`,
  WORKFLOW_NAME: "projects/qsb-test/locations/europe-west2/workflows/qsb-withdrawal",
  QSB_NETWORK: "mainnet",
  QSB_MAINNET_ENABLED: "true",
  QSB_OWNER_MAX_ACTIVE_JOBS: "off",
};
const args = [
  "owner",
  "job",
  "--provider-id",
  "provider-1",
  "--operator",
  "test",
  "--evidence",
  "audit://test",
];
// A synthetic key in the shape the provider accepts; it must never reach the CLI's output.
const KEY = "synthetic_test_key_0123456789abcdef";
const KEY_VERSION = [{ payload: { data: new TextEncoder().encode(KEY) } }];
const identity = {
  endpointId: required.RUNPOD_ENDPOINT_ID,
  requestToken: "00000000-0000-4000-8000-000000000001",
  inputSha256: "a".repeat(64),
  executionTimeoutMs: 420_000,
  ttlMs: 2_220_000,
};
/** One chunk whose paid POST has no recorded outcome, or the chunk holding `runpodId`. */
const chunk = (submissionStartedAt: string, runpodId?: string): SearchSlot => ({
  stage: "pinning",
  attempt: 0,
  providerSubmission: identity,
  submissionStartedAt,
  ...(runpodId ? { runpodId } : {}),
});
const unknownJob = (owner: string, id: string, submissionStartedAt: string) =>
  ({
    id,
    owner,
    vaultId: "v",
    status: "paused",
    stage: "pinning",
    attempt: 0,
    revision: 3,
    computeSeconds: 0,
    manifestHash: "a".repeat(64),
    manifest: {},
    error: "Submission outcome unknown. Reconcile compute provider before resuming.",
    computeProvider: "runpod-serverless",
    solver: pinSolver(fixtureVault, servedFixture.id),
    parallelSlots: [chunk(submissionStartedAt)],
    createdAt: "2026-09-25T00:00:00.000Z",
    updatedAt: "2026-09-25T00:00:00.000Z",
  }) as Job;
const seedVault = (pk: string) => store.put({ pk, sk: "VAULT#v", version: 0, vault: fixtureVault });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.allowed.mockReturnValue(true);
  process.exitCode = undefined;
});

it.each(
  Object.entries({
    RECORDS_COLLECTION: "RecordsCollectionRequired",
    GOOGLE_CLOUD_PROJECT: "GoogleCloudProjectRequired",
    RUNPOD_ENDPOINT_ID: "RunpodEndpointRequired",
    RUNPOD_API_KEY_SECRET: "RunpodApiKeySecretRequired",
    QSB_GRINDER_IMAGE: "GrinderImageRequired",
    WORKFLOW_NAME: "WorkflowNameRequired",
    QSB_NETWORK: "QsbNetworkRequired",
    QSB_OWNER_MAX_ACTIVE_JOBS: "OwnerMaxActiveJobsRequired",
  }),
)(
  "refuses missing %s through the real CLI before importing application configuration",
  (name, reason) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...required,
      METADATA_SERVER_DETECTION: "none",
    };
    delete env[name];
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/reconcile-submission.ts", ...args],
      { env, encoding: "utf8", timeout: 10000 },
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ action: "refuse", reason });
    expect(result.stdout).toBe("");
  },
);
it("reports invalid network before module initialization", () => {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/reconcile-submission.ts", ...args],
    {
      env: { PATH: process.env.PATH, ...required, QSB_NETWORK: "invalid" },
      encoding: "utf8",
      timeout: 10000,
    },
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr).reason).toBe("QsbNetworkInvalid");
});
it("refuses a disabled polling route before credentials or storage reads", async () => {
  for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
  mocks.allowed.mockReturnValue(false);
  const get = vi.spyOn(store, "get"),
    secretCalls = mocks.secret.mock.calls.length;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await reconcileSubmissionCli(args);
  expect(process.exitCode).toBe(1);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining("PollingNotAllowed"),
  );
  expect(get).not.toHaveBeenCalled();
  expect(mocks.secret.mock.calls.length).toBe(secretCalls);
});
it("the library default also refuses disabled polling before any read", async () => {
  mocks.allowed.mockReturnValue(false);
  const get = vi.spyOn(store, "get");
  await expect(
    reconcileUnknownSubmission({
      store,
      owner: "owner",
      jobId: "job",
      decision: {
        kind: "provider-id",
        providerId: "provider-1",
        operator: "test",
        evidence: "audit://test",
      },
      lookup: { status: vi.fn(), health: vi.fn() },
      log: vi.fn(),
      resumePolling: vi.fn(),
      maxActiveJobs: null,
    }),
  ).rejects.toThrow("PollingNotAllowed");
  expect(get).not.toHaveBeenCalled();
});
it("prints the polling refusal reason, exits nonzero and preserves the attached ID", async () => {
  for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
  await store.put({ pk: "OWNER#owner", sk: "JOB#job", version: 0, job: unknownJob("owner", "job", "2026-09-25T00:00:00.000Z") });
  await seedVault("OWNER#owner");
  mocks.secret.mockResolvedValue(KEY_VERSION);
  // This job's revision after the reconciliation already has its execution.
  await store.put({ pk: "OWNER#owner", sk: "WORKFLOW#job#r4", version: 1, execution: "projects/p/locations/l/workflows/w/executions/e1" });
  mocks.workflow.mockRejectedValue(new Error("must not start a second execution"));
  const status = vi.spyOn(RunpodServerless.prototype, "status").mockResolvedValue({
    id: "provider-1",
    status: "IN_PROGRESS",
  });
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await reconcileSubmissionCli(args);
  expect(process.exitCode).toBe(1);
  expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
    pollingStarted: false,
    reason: "execution-already-exists",
    providerId: "provider-1",
  });
  expect(status).toHaveBeenCalledWith("provider-1", identity, "2026-09-25T00:00:00.000Z");
  expect((await store.get("OWNER#owner", "JOB#job"))?.job).toMatchObject({
    parallelSlots: [{ runpodId: "provider-1" }],
    status: "searching",
  });
});

it.each(["400", "499"])(
  "CLI records immediate HTTP %s recovery without waiting TTL",
  async (status) => {
    for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
    const owner = `http-${status}`,
      pk = `OWNER#${owner}`;
    await store.put({ pk, sk: "JOB#job", version: 0, job: unknownJob(owner, "job", new Date().toISOString()) });
    await seedVault(pk);
    mocks.secret.mockResolvedValue(KEY_VERSION);
    vi.spyOn(RunpodServerless.prototype, "health").mockResolvedValue({
      provider: "runpod-serverless",
      endpointId: required.RUNPOD_ENDPOINT_ID,
      jobs: { inQueue: 0, inProgress: 0 },
      workers: {},
    });
    const prepare = vi.spyOn(RunpodServerless.prototype, "prepareRun");
    const cancel = vi.spyOn(RunpodServerless.prototype, "cancel");
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await reconcileSubmissionCli([
      owner,
      "job",
      "--not-submitted",
      "rejected-before-acceptance",
      "--http-status",
      status,
      "--operator",
      "test",
      "--evidence",
      "audit://http",
    ]);
    expect(process.exitCode).toBeUndefined();
    const stored = (await store.get(pk, "JOB#job"))!.job as Job;
    expect(stored.oneSubmissionAllowed).toBe(true);
    expect(stored.status).toBe("paused");
    expect(stored.parallelSlots).toEqual([]);
    expect(await store.get(pk, `RECONCILIATION_REQUEST#job#${identity.requestToken}`)).toMatchObject({ request: identity });
    expect(prepare).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(stored.submissionReconciliation?.httpStatus).toBe(Number(status));
    expect((await store.list(pk, "RECONCILIATION#"))[0]!.decision).toEqual(
      stored.submissionReconciliation,
    );
  },
);
it.each([undefined, "399", "500", "timeout", "400.5"])(
  "CLI refuses invalid rejection status %s before credential access",
  async (status) => {
    for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
    const calls = mocks.secret.mock.calls.length;
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await reconcileSubmissionCli([
      "owner",
      "job",
      "--not-submitted",
      "rejected-before-acceptance",
      ...(status === undefined ? [] : ["--http-status", status]),
      "--operator",
      "test",
      "--evidence",
      "audit://http",
    ]);
    expect(process.exitCode).toBe(1);
    expect(mocks.secret.mock.calls.length).toBe(calls);
  },
);

it.each([undefined, "", " ", "TRUE", "1", "false ", " true", "enabled"])(
  "mainnet CLI refuses missing or malformed explicit switch %s before initialization",
  (value) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...required,
      METADATA_SERVER_DETECTION: "none",
    };
    if (value === undefined) delete env.QSB_MAINNET_ENABLED;
    else env.QSB_MAINNET_ENABLED = value;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/reconcile-submission.ts", ...args],
      {
        env,
        encoding: "utf8",
        timeout: 10000,
      },
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      action: "refuse",
      reason: value?.trim()
        ? "QsbMainnetEnabledInvalid"
        : "QsbMainnetEnabledRequired",
    });
    expect(result.stdout).toBe("");
  },
);
it.each(["true", "false"])(
  "accepts an explicit mainnet switch %s for later route checks",
  (value) => {
    expect(
      reconciliationEnvironmentError({
        ...required,
        QSB_MAINNET_ENABLED: value,
      }),
    ).toBeUndefined();
  },
);
it.each(["testnet4", "regtest"])("refuses QSB_NETWORK=%s", (network) => {
  expect(reconciliationEnvironmentError({ ...required, QSB_NETWORK: network })).toBe("QsbNetworkInvalid");
});

it("restarts a recorded paid job after its execution closes, at a new audited revision", async () => {
  for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
  const owner = "recorded-owner",
    pk = `OWNER#${owner}`;
  const job = {
    id: "recorded-job",
    owner,
    vaultId: "v",
    status: "searching",
    computeProvider: "runpod-serverless",
    solver: pinSolver(fixtureVault, servedFixture.id),
    parallelSlots: [chunk("2026-09-25T00:00:00.000Z", "provider-1")],
    stage: "pinning",
    attempt: 7,
    revision: 3,
    computeSeconds: 25,
    gpuBudgetReservedSeconds: 120,
    gpuSubmissions: 1,
    createdAt: "2026-09-25T00:00:00.000Z",
    updatedAt: "2026-09-25T00:00:00.000Z",
    manifestHash: "a".repeat(64),
    manifest: {},
    retryRequested: true,
    error: "provider read unavailable",
  } as Job;
  await store.put({ pk, sk: "JOB#recorded-job", version: 0, job });
  await seedVault(pk);
  const reservation = {
    pk,
    sk: "fixture-reservation",
    version: 0,
    jobId: job.id,
  };
  await store.put(reservation);
  mocks.secret.mockResolvedValue(KEY_VERSION);
  // The recorded revision's execution started once and has closed: its claim stays.
  await store.put({ pk, sk: "WORKFLOW#recorded-job#r3", version: 0 });
  const starts: unknown[] = [];
  mocks.workflow.mockImplementation(async (request) => {
    starts.push(request);
    return [{ name: `${required.WORKFLOW_NAME}/executions/test-new-execution` }];
  });
  vi.spyOn(RunpodServerless.prototype, "status").mockResolvedValue({
    id: "provider-1",
    status: "IN_PROGRESS",
  });
  const prepare = vi
    .spyOn(RunpodServerless.prototype, "prepareRun")
    .mockRejectedValue(new Error("must not prepare paid work"));
  const cancel = vi
    .spyOn(RunpodServerless.prototype, "cancel")
    .mockRejectedValue(new Error("must not cancel"));
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await reconcileSubmissionCli([owner, job.id, ...args.slice(2)]);
  expect(process.exitCode).toBeUndefined();
  expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
    pollingStarted: true,
    resubmitted: false,
  });
  expect(starts).toEqual([
    {
      parent: required.WORKFLOW_NAME,
      execution: { argument: JSON.stringify({ owner, jobId: job.id, revision: 4 }) },
    },
  ]);
  // The new revision's claim names the execution it started.
  expect(await store.get(pk, "WORKFLOW#recorded-job#r4")).toMatchObject({
    version: 1,
    execution: `${required.WORKFLOW_NAME}/executions/test-new-execution`,
  });
  const stored = (await store.get(pk, "JOB#recorded-job"))!.job as Job;
  expect(stored).toEqual({
    ...job,
    revision: 4,
    updatedAt: expect.any(String),
    submissionReconciliation: {
      kind: "provider-id",
      providerId: "provider-1",
      operator: "test",
      evidence: "audit://test",
      at: expect.any(String),
      revision: 4,
    },
  });
  expect(
    (await store.get(pk, "RECONCILIATION#recorded-job#3"))?.decision,
  ).toEqual(stored.submissionReconciliation);
  expect(await store.get(pk, reservation.sk)).toEqual(reservation);
  expect(prepare).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
});

it.each(["batch-window-elapsed", "discover", "not-a-reason"])(
  "CLI refuses the not-submitted reason %s before credential access or storage reads",
  async (reason) => {
    for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
    const calls = mocks.secret.mock.calls.length;
    const get = vi.spyOn(store, "get");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await reconcileSubmissionCli(["owner", "job", "--not-submitted", reason, "--operator", "test", "--evidence", "audit://reason"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(stderr.mock.calls[0][0]))).toEqual({ action: "refuse", reason: "ReconciliationFailed" });
    expect(stdout).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(mocks.secret.mock.calls.length).toBe(calls);
  },
);
it.each(["ttl-expired"])("CLI refuses %s with an HTTP status", async (reason) => {
  for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
  const get = vi.spyOn(store, "get");
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await reconcileSubmissionCli(["owner", "job", "--not-submitted", reason, "--http-status", "400", "--operator", "test", "--evidence", "audit://reason"]);
  expect(process.exitCode).toBe(1);
  expect(get).not.toHaveBeenCalled();
});

describe("through the provider's HTTP API", () => {
  const owner = "http-owner",
    pk = `OWNER#${owner}`;
  const base = `https://api.runpod.ai/v2/${required.RUNPOD_ENDPOINT_ID}`;
  /** Runpod as the CLI reaches it: no job is known, the endpoint is drained. */
  function provider() {
    const calls: { method: string; url: string; authorization?: string; body?: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({
        method: String(init.method),
        url,
        authorization: (init.headers as Record<string, string>).authorization,
        ...(init.body === undefined ? {} : { body: init.body }),
      });
      if (url === `${base}/health`)
        return new Response(JSON.stringify({ jobs: { inQueue: 0, inProgress: 0 }, workers: {} }));
      return new Response(JSON.stringify({ error: "job not found" }), { status: 404 });
    });
    return calls;
  }
  async function reconcile(startedAt: string, flags: string[]) {
    for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
    (store as import("../server/store").MemoryStore).rows.clear();
    await store.put({ pk, sk: "JOB#job", version: 0, job: unknownJob(owner, "job", startedAt) });
    await seedVault(pk);
    mocks.secret.mockResolvedValue(KEY_VERSION);
    mocks.workflow.mockReset();
    const before = structuredClone([...(store as import("../server/store").MemoryStore).rows]);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await reconcileSubmissionCli([owner, "job", ...flags, "--operator", "test", "--evidence", "audit://http"]);
    const printed = [...stderr.mock.calls, ...stdout.mock.calls].map((call) => String(call[0])).join("");
    expect(printed).not.toContain(KEY);
    return { printed, before, rows: () => [...(store as import("../server/store").MemoryStore).rows] };
  }
  const recent = () => new Date().toISOString();
  const old = () => new Date(Date.now() - runpodSettledAfterMs(identity) - RUNPOD_RESULT_RETENTION_MS - 60_000).toISOString();

  it("takes --provider-id discover as a job ID like any other, which the provider doesn't know", async () => {
    const calls = provider();
    const result = await reconcile(recent(), ["--provider-id", "discover"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(result.printed)).toEqual({ action: "refuse", reason: "ReconciliationFailed" });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${base}/status/discover`,
      `GET ${base}/health`,
    ]);
    expect(result.rows()).toEqual(result.before);
    expect(mocks.workflow).not.toHaveBeenCalled();
  });
  it("refuses a provider ID the provider no longer holds, however old the request", async () => {
    const calls = provider();
    const result = await reconcile(old(), ["--provider-id", "provider-1"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(result.printed)).toEqual({ action: "refuse", reason: "ProviderJobExpired" });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(result.rows()).toEqual(result.before);
    expect(mocks.workflow).not.toHaveBeenCalled();
  });
  it("grants a replacement with reads only: no job is submitted or cancelled, and the key is only a header", async () => {
    const calls = provider();
    const result = await reconcile(recent(), ["--not-submitted", "rejected-before-acceptance", "--http-status", "400"]);
    expect(process.exitCode).toBeUndefined();
    expect(calls).toEqual([{ method: "GET", url: `${base}/health`, authorization: `Bearer ${KEY}` }]);
    expect(((await store.get(pk, "JOB#job"))!.job as Job)).toMatchObject({ oneSubmissionAllowed: true, status: "paused", parallelSlots: [] });
    expect(JSON.stringify(result.rows())).not.toContain(KEY);
    expect(mocks.workflow).not.toHaveBeenCalled();
  });
  it("refuses ttl-expired for a request that hasn't settled, before any provider call", async () => {
    const calls = provider();
    const secrets = mocks.secret.mock.calls.length;
    const result = await reconcile(recent(), ["--not-submitted", "ttl-expired"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(result.printed)).toEqual({ action: "refuse", reason: "SubmissionTtlNotElapsed" });
    expect(calls).toEqual([]);
    expect(mocks.secret.mock.calls.length).toBe(secrets);
    expect(result.rows()).toEqual(result.before);
  });
  it("refuses a job whose in-flight work a retired provider made, before any provider call", async () => {
    const calls = provider();
    for (const [key, value] of Object.entries(required)) vi.stubEnv(key, value);
    (store as import("../server/store").MemoryStore).rows.clear();
    const job = { ...unknownJob(owner, "job", old()), computeProvider: "aws-batch" } as Job;
    await store.put({ pk, sk: "JOB#job", version: 0, job });
    await seedVault(pk);
    const before = structuredClone([...(store as import("../server/store").MemoryStore).rows]);
    for (const flags of [["--provider-id", "provider-1"], ["--not-submitted", "ttl-expired"], ["--not-submitted", "rejected-before-acceptance", "--http-status", "400"]]) {
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      await reconcileSubmissionCli([owner, "job", ...flags, "--operator", "test", "--evidence", "audit://retired"]);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(String(stderr.mock.calls.at(-1)![0]))).toEqual({ action: "refuse", reason: "RetiredProviderWork" });
      stderr.mockRestore();
    }
    expect(calls).toEqual([]);
    expect([...(store as import("../server/store").MemoryStore).rows]).toEqual(before);
  });
});

describe("owner active-withdrawal limit", () => {
  const owner = "limited-owner",
    pk = `OWNER#${owner}`;
  async function seed() {
    (store as import("../server/store").MemoryStore).rows.clear();
    await store.put({ pk, sk: "JOB#paused-job", version: 2, job: unknownJob(owner, "paused-job", "2026-09-25T00:00:00.000Z") });
    await seedVault(pk);
    await store.put({ pk, sk: "JOB#other", version: 0, job: { id: "other", status: "searching" } });
    vi.spyOn(RunpodServerless.prototype, "status").mockResolvedValue({ id: "provider-1", status: "IN_PROGRESS" });
    mocks.workflow.mockReset().mockResolvedValue([{ name: "test-execution" }]);
  }
  const reconcile = async (limit: string) => {
    for (const [key, value] of Object.entries({ ...required, QSB_OWNER_MAX_ACTIVE_JOBS: limit }))
      vi.stubEnv(key, value);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await reconcileSubmissionCli([owner, "paused-job", ...args.slice(2)]);
    return stderr.mock.calls.map((call) => String(call[0])).join("");
  };

  it.each(["", " ", "0", "-1", "1.5", "1e3", "OFF", " off", "off ", "none", "9007199254740993"])(
    "refuses a missing or malformed value %j before initialization",
    (value) => {
      expect(reconciliationEnvironmentError({ ...required, QSB_OWNER_MAX_ACTIVE_JOBS: value })).toBe(
        value.trim() ? "OwnerMaxActiveJobsInvalid" : "OwnerMaxActiveJobsRequired",
      );
    },
  );
  it.each(["off", "1", "25"])("accepts %s", (value) => {
    expect(reconciliationEnvironmentError({ ...required, QSB_OWNER_MAX_ACTIVE_JOBS: value })).toBeUndefined();
  });

  it("refuses at the limit without writing anything", async () => {
    await seed();
    const before = structuredClone([...(store as import("../server/store").MemoryStore).rows]);
    expect(await reconcile("1")).toContain("OwnerActiveWithdrawalLimit");
    expect(process.exitCode).toBe(1);
    expect([...(store as import("../server/store").MemoryStore).rows]).toEqual(before);
    expect(mocks.workflow).not.toHaveBeenCalled();
  });

  it("refuses off when the owner has a slot fence, since a limit has been in force", async () => {
    await seed();
    await store.put({ pk, sk: "LIMIT#ACTIVE_JOBS", version: 0, jobId: "other", jobVersion: 0 });
    const before = structuredClone([...(store as import("../server/store").MemoryStore).rows]);
    expect(await reconcile("off")).toContain("OwnerActiveJobLimitRecorded");
    expect(process.exitCode).toBe(1);
    expect([...(store as import("../server/store").MemoryStore).rows]).toEqual(before);
  });

  it("claims a slot with the attachment when there is room", async () => {
    await seed();
    await reconcile("2");
    expect(process.exitCode).toBeUndefined();
    expect((await store.get(pk, "JOB#paused-job"))!).toMatchObject({ version: 3, job: { status: "searching", parallelSlots: [{ runpodId: "provider-1" }] } });
    expect(await store.get(pk, "LIMIT#ACTIVE_JOBS")).toMatchObject({ version: 0, jobId: "paused-job", jobVersion: 3 });
  });

  it("attaches with off when no limit has ever been in force", async () => {
    await seed();
    await reconcile("off");
    expect(process.exitCode).toBeUndefined();
    expect((await store.get(pk, "JOB#paused-job"))!.job).toMatchObject({ status: "searching" });
    expect(await store.get(pk, "LIMIT#ACTIVE_JOBS")).toBeUndefined();
  });
});
