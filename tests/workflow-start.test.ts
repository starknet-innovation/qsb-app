import { afterEach, describe, expect, it, vi } from "vitest";
import { Conflict, FirestoreStore, recordDocumentId } from "../server/store";
import {
  START_SETTLE_MS,
  startWithdrawalWorkflow,
  WorkflowStartInProgress,
  WorkflowStartUnconfirmed,
  type WorkflowExecutions,
} from "../server/workflow-start";
import { FakeFirestore, grpcError } from "./firestore-fake";

afterEach(() => vi.restoreAllMocks());

const WORKFLOW = "projects/p/locations/l/workflows/qsb-withdrawal";
const job = { owner: "bc1qowner", id: "job-1", revision: 2 };
const claimId = recordDocumentId("OWNER#bc1qowner", "WORKFLOW#job-1#r2");

function setup() {
  const db = new FakeFirestore();
  const store = new FirestoreStore(db.asDatabase(), "records");
  const createExecution = vi.fn(async () => [{ name: `${WORKFLOW}/executions/e1` }]);
  const executions = { createExecution } as unknown as WorkflowExecutions;
  const claim = () => JSON.parse(String(db.documents("records").get(claimId)?.data.body ?? "null"));
  return { db, store, createExecution, executions, claim };
}

describe("startWithdrawalWorkflow", () => {
  it("starts the execution when its claim landed but the commit's answer was lost and resent", async () => {
    for (const resent of [undefined, grpcError(6), grpcError(10)]) {
      const { db, store, createExecution, executions, claim } = setup();
      db.loseAnswer(resent);
      expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("started");
      expect(createExecution).toHaveBeenCalledTimes(1);
      expect(claim()).toMatchObject({ version: 1, execution: `${WORKFLOW}/executions/e1` });
    }
  });

  it("records the execution's name when that update's answer was lost too", async () => {
    const { db, store, executions, claim } = setup();
    db.loseAnswer();
    const create = executions.createExecution;
    vi.mocked(create).mockImplementationOnce(async () => {
      db.loseAnswer();
      return [{ name: `${WORKFLOW}/executions/e1` }] as never;
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("started");
    expect(claim()).toMatchObject({ version: 1, execution: `${WORKFLOW}/executions/e1` });
    expect(logged).not.toHaveBeenCalled();
  });

  it("starts nothing for a claim another request wrote, and logs the job and revision", async () => {
    const { store, createExecution, executions } = setup();
    expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("started");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("already-started");
    expect(createExecution).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { workflowStart: "already_started", jobId: "job-1", revision: 2 },
    ]);
  });

  it("fails a later start, once the claim has settled, when its first start's outcome was unknown", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-03T00:00:00Z") });
    try {
      const { store, createExecution, executions, claim } = setup();
      createExecution.mockRejectedValueOnce(Object.assign(new Error("deadline"), { code: 4 }));
      await expect(startWithdrawalWorkflow(store, WORKFLOW, job, executions)).rejects.toThrow("deadline");
      expect(claim()).toMatchObject({ version: 0 });
      expect(claim().execution).toBeUndefined();
      vi.spyOn(console, "log").mockImplementation(() => {});
      // Within the settle window the first request may still be starting it: retry later, never "started".
      await expect(startWithdrawalWorkflow(store, WORKFLOW, job, executions)).rejects.toBeInstanceOf(
        WorkflowStartInProgress,
      );
      vi.setSystemTime(new Date(Date.now() + START_SETTLE_MS));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(startWithdrawalWorkflow(store, WORKFLOW, job, executions)).rejects.toBeInstanceOf(
        WorkflowStartUnconfirmed,
      );
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { severity: "WARNING", workflowStart: "start_unconfirmed", jobId: "job-1", revision: 2 },
      ]);
      expect(createExecution).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes its claim once more when the claim it met was released before it read it", async () => {
    const { store, createExecution, executions, claim } = setup();
    const spy = vi.spyOn(store, "put").mockImplementationOnce(async () => {
      throw new Conflict();
    });
    expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("started");
    expect(spy).toHaveBeenCalledTimes(3);
    expect(createExecution).toHaveBeenCalledTimes(1);
    expect(claim()).toMatchObject({ version: 1, execution: `${WORKFLOW}/executions/e1` });
  });

  it("retries the claim write only once, then fails as in progress rather than report a start", async () => {
    const { store, createExecution, executions } = setup();
    const spy = vi.spyOn(store, "put").mockImplementation(async () => {
      throw new Conflict();
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(startWithdrawalWorkflow(store, WORKFLOW, job, executions)).rejects.toBeInstanceOf(
      WorkflowStartInProgress,
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(createExecution).not.toHaveBeenCalled();
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { workflowStart: "start_in_progress", jobId: "job-1", revision: 2 },
    ]);
  });

  it("answers a replay during another request's start as in progress, and as started once the start is recorded", async () => {
    const { store, createExecution, executions } = setup();
    let finish!: () => void;
    createExecution.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve([{ name: `${WORKFLOW}/executions/e1` }] as never))),
    );
    const first = startWithdrawalWorkflow(store, WORKFLOW, job, executions);
    await vi.waitFor(() => expect(createExecution).toHaveBeenCalledTimes(1));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(startWithdrawalWorkflow(store, WORKFLOW, job, executions)).rejects.toBeInstanceOf(Conflict);
    finish();
    expect(await first).toBe("started");
    expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("already-started");
    expect(createExecution).toHaveBeenCalledTimes(1);
  });

  it("releases the claim when Workflows refuses the start, so a replay can start it", async () => {
    const { db, store, createExecution, executions } = setup();
    createExecution.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: 7 }));
    await expect(startWithdrawalWorkflow(store, WORKFLOW, job, executions)).rejects.toThrow("denied");
    expect(db.documents("records").get(claimId)).toBeUndefined();
    expect(await startWithdrawalWorkflow(store, WORKFLOW, job, executions)).toBe("started");
    expect(createExecution).toHaveBeenCalledTimes(2);
  });
});
