import { describe, expect, it } from "vitest";
import {
  CHAIN_UNAVAILABLE,
  COMPUTE_INTERRUPTED,
  GRINDER_IMAGE_CHANGED,
  INCOMPLETE_UNIT,
  MAINNET_DISABLED,
  OWNER_NOT_ALLOWED,
  RANGE_EXHAUSTED,
  RETIRED_PROVIDER,
  REVIEW,
  SOLVER_NOT_SERVED,
  UNKNOWN_SUBMISSION,
  applyWithdrawal,
  pausedForUnknownSubmission,
  resumeRefusal,
  withdrawalPhase,
  type WithdrawalRecord,
} from "../src/lib/withdrawal-machine";

function job(over: Partial<WithdrawalRecord> = {}): WithdrawalRecord {
  return { status: "searching", stage: "pinning", revision: 0, ...over };
}

describe("withdrawal phase", () => {
  it("records an owner pause and leaves a plain pause resumable", () => {
    const paused = job({ status: "queued", error: "Compute interrupted." });
    applyWithdrawal(paused, { type: "owner_pause", unknownNow: false });
    expect(paused).toMatchObject({
      status: "paused",
      error: "Compute interrupted.",
      phase: { status: "paused", cause: { kind: "owner", unknownSubmission: false, operatorReview: false } },
    });
    expect(resumeRefusal(paused)).toBeUndefined();
  });

  it("turns a searching pause with an unrecorded post into an unknown submission", () => {
    const paused = job();
    applyWithdrawal(paused, { type: "owner_pause", unknownNow: true });
    expect(paused.error).toBe(UNKNOWN_SUBMISSION);
    expect(paused.phase).toMatchObject({ cause: { kind: "unknown_submission", unknownSubmission: true } });
    expect(resumeRefusal(paused)).toBe("reconcile_required");
  });

  it("stacks a deployment block in front of an unknown submission and does not repeat it", () => {
    const paused = job({ error: "earlier" });
    applyWithdrawal(paused, { type: "deployment_blocked", which: "mainnet", unknownNow: true });
    expect(paused.error).toBe(`${MAINNET_DISABLED} ${UNKNOWN_SUBMISSION} earlier`);
    expect(paused.oneSubmissionAllowed).toBeUndefined();
    const permitted = job({ error: UNKNOWN_SUBMISSION, oneSubmissionAllowed: true });
    applyWithdrawal(permitted, { type: "deployment_blocked", which: "owner", unknownNow: true });
    expect(permitted.error).toBe(`${OWNER_NOT_ALLOWED} ${UNKNOWN_SUBMISSION}`);
    expect(permitted.oneSubmissionAllowed).toBeUndefined();
    applyWithdrawal(paused, { type: "deployment_blocked", which: "mainnet", unknownNow: true });
    expect(paused.error).toBe(`${MAINNET_DISABLED} ${UNKNOWN_SUBMISSION} earlier`);
    expect(resumeRefusal(paused)).toBe("reconcile_required");
  });

  it("keeps the unknown fence on a chain outage and prepends otherwise", () => {
    const unknown = job({ error: "kept" });
    applyWithdrawal(unknown, { type: "chain_unavailable", unknownNow: true });
    expect(unknown.error).toBe(`${UNKNOWN_SUBMISSION} ${CHAIN_UNAVAILABLE}`);
    const known = job({ status: "queued", error: "kept" });
    applyWithdrawal(known, { type: "chain_unavailable", unknownNow: false });
    expect(known.error).toBe(`${CHAIN_UNAVAILABLE} kept`);
  });

  it("replaces the sentence on an image change when a post is unknown, and keeps a review sentence", () => {
    const unknown = job({ oneSubmissionAllowed: true });
    applyWithdrawal(unknown, { type: "grinder_image", unknownNow: true });
    expect(unknown).toMatchObject({
      status: "paused",
      error: UNKNOWN_SUBMISSION,
      grinderImageChanged: true,
    });
    expect(unknown.oneSubmissionAllowed).toBeUndefined();
    expect(resumeRefusal(unknown)).toBe("reconcile_required");

    const held = job({ reviewHeld: true, error: REVIEW });
    applyWithdrawal(held, { type: "grinder_image", unknownNow: false });
    expect(held.error).toBe(REVIEW);
    expect(held.grinderImageChanged).toBe(true);
    expect(resumeRefusal(held)).toBe("operator_review_required");
  });

  it("does not move a submitted job to paused when a review is recorded", () => {
    const submitted = job({ status: "submitted", stage: "verification" });
    applyWithdrawal(submitted, { type: "review" });
    expect(submitted).toMatchObject({ status: "submitted", error: REVIEW, reviewHeld: true, phase: { status: "submitted" } });
  });

  it("keeps the active search's error when the solution is ready, and clears it on a paused drain", () => {
    const active = job({ stage: "verification", error: "still here" });
    applyWithdrawal(active, { type: "search_hit" });
    expect(active).toMatchObject({ status: "awaiting_authorization", error: "still here" });

    const drained = job({ status: "paused", stage: "verification", error: "pause reason" });
    applyWithdrawal(drained, { type: "paused_hit" });
    expect(drained.status).toBe("awaiting_authorization");
    expect(drained.error).toBeUndefined();
  });

  it("lets a held review outrank a stopped chunk, and ignores a stop from an earlier stage", () => {
    const held = job({ reviewHeld: true, stage: "round1" });
    applyWithdrawal(held, { type: "after_search", stop: { stage: "round1", error: COMPUTE_INTERRUPTED } });
    expect(held).toMatchObject({ status: "paused", error: REVIEW, phase: { cause: { kind: "review" } } });

    const moved = job({ status: "queued", stage: "round2" });
    applyWithdrawal(moved, { type: "after_search", stop: { stage: "round1", error: INCOMPLETE_UNIT } });
    expect(moved.status).toBe("queued");

    const stopped = job({ status: "searching", stage: "round1" });
    applyWithdrawal(stopped, { type: "after_search", stop: { stage: "round1", error: COMPUTE_INTERRUPTED } });
    expect(stopped).toMatchObject({
      status: "paused",
      error: COMPUTE_INTERRUPTED,
      phase: { cause: { kind: "compute_interrupted", operatorReview: false } },
    });
    expect(resumeRefusal(stopped)).toBeUndefined();
  });

  it("refuses resume for a legacy pause sentence and allows the not-submitted permit", () => {
    expect(resumeRefusal(job({ status: "paused", error: UNKNOWN_SUBMISSION }))).toBe("reconcile_required");
    expect(resumeRefusal(job({ status: "paused", error: "Search range exhausted; a reviewed new range is required." }))).toBe(
      "operator_review_required",
    );
    expect(resumeRefusal(job({ status: "paused", error: "GPU candidates failed independent CPU verification." }))).toBe(
      "operator_review_required",
    );
    expect(resumeRefusal(job({ status: "paused", error: GRINDER_IMAGE_CHANGED }))).toBe("operator_review_required");
    const permitted = job({
      status: "paused",
      error: UNKNOWN_SUBMISSION,
      oneSubmissionAllowed: true,
      revision: 4,
      submissionReconciliation: { kind: "not-submitted", revision: 4 },
    });
    expect(resumeRefusal(permitted)).toBeUndefined();
    applyWithdrawal(permitted, { type: "resume" });
    expect(permitted).toMatchObject({ status: "queued", retryRequested: true, phase: { status: "queued" } });
    expect(permitted.error).toBeUndefined();
    expect(permitted.oneSubmissionAllowed).toBeUndefined();
  });

  it("stamps retired provider work once", () => {
    const retired = job({ oneSubmissionAllowed: true });
    expect(applyWithdrawal(retired, { type: "retired_provider" })).toBe(true);
    expect(retired).toMatchObject({ status: "paused", error: RETIRED_PROVIDER, retiredProviderWork: true });
    expect(retired.oneSubmissionAllowed).toBeUndefined();
    expect(applyWithdrawal(retired, { type: "retired_provider" })).toBe(false);
  });

  it("reads a stored phase and ignores one whose status disagrees", () => {
    const stored = job({
      status: "paused",
      error: "anything",
      phase: { status: "paused", cause: { kind: "solver_not_served", unknownSubmission: false, operatorReview: false } },
    });
    expect(withdrawalPhase(stored)).toMatchObject({ status: "paused", cause: { kind: "solver_not_served" } });
    expect(resumeRefusal(stored)).toBeUndefined();
    stored.status = "queued";
    expect(withdrawalPhase(stored)).toEqual({ status: "queued" });
    expect(pausedForUnknownSubmission(job({ status: "paused", error: UNKNOWN_SUBMISSION }))).toBe(true);
  });

  it("reconciles an unknown post without resuming a held image", () => {
    const attached = job({ status: "paused", error: UNKNOWN_SUBMISSION });
    applyWithdrawal(attached, { type: "reconcile_provider", recorded: false, hold: false });
    expect(attached).toMatchObject({ status: "searching", phase: { status: "searching" } });
    expect(attached.error).toBeUndefined();

    const held = job({ status: "paused", error: UNKNOWN_SUBMISSION, grinderImageChanged: true });
    applyWithdrawal(held, { type: "reconcile_provider", recorded: false, hold: true });
    expect(held).toMatchObject({ status: "paused", error: GRINDER_IMAGE_CHANGED });

    const absent = job({ status: "paused", error: UNKNOWN_SUBMISSION });
    applyWithdrawal(absent, { type: "reconcile_absent" });
    expect(absent.oneSubmissionAllowed).toBe(true);
    expect(absent.phase).toMatchObject({ cause: { unknownSubmission: true } });
  });

  it("clears the image hold on an operator re-pin, leaving an ordinary resumable pause", () => {
    const held = job({ status: "paused", error: GRINDER_IMAGE_CHANGED, grinderImageChanged: true });
    expect(resumeRefusal(held)).toBe("operator_review_required");
    applyWithdrawal(held, { type: "grinder_repinned" });
    expect(held).toMatchObject({
      status: "paused",
      error: COMPUTE_INTERRUPTED,
      phase: { status: "paused", cause: { kind: "compute_interrupted", unknownSubmission: false, operatorReview: false } },
    });
    expect(held.grinderImageChanged).toBeUndefined();
    expect(resumeRefusal(held)).toBeUndefined();

    // Another cause keeps its kind; only the image sentence is replaced.
    const blocked = job({
      status: "paused",
      error: `${MAINNET_DISABLED} ${GRINDER_IMAGE_CHANGED}`,
      grinderImageChanged: true,
      phase: { status: "paused", cause: { kind: "deployment_blocked", which: "mainnet", unknownSubmission: false, operatorReview: true } },
    });
    applyWithdrawal(blocked, { type: "grinder_repinned" });
    expect(blocked).toMatchObject({
      error: `${MAINNET_DISABLED} ${COMPUTE_INTERRUPTED}`,
      phase: { status: "paused", cause: { kind: "deployment_blocked", which: "mainnet", operatorReview: false } },
    });

    // A review or unknown submission still holds resume.
    const reviewed = job({ status: "paused", error: REVIEW, reviewHeld: true, grinderImageChanged: true });
    applyWithdrawal(reviewed, { type: "grinder_repinned" });
    expect(resumeRefusal(reviewed)).toBe("operator_review_required");
    const unknown = job({ status: "paused", error: UNKNOWN_SUBMISSION, grinderImageChanged: true });
    applyWithdrawal(unknown, { type: "grinder_repinned" });
    expect(resumeRefusal(unknown)).toBe("reconcile_required");

    // Only a paused withdrawal changes.
    const searching = job({ status: "searching", grinderImageChanged: true });
    expect(applyWithdrawal(searching, { type: "grinder_repinned" })).toBe(false);
    expect(searching.grinderImageChanged).toBe(true);
  });

  it("pauses on an exhausted range with the operator sentence", () => {
    const exhausted = job({ status: "queued", stage: "round1" });
    applyWithdrawal(exhausted, { type: "range_exhausted" });
    expect(exhausted.error).toBe(RANGE_EXHAUSTED);
    expect(resumeRefusal(exhausted)).toBe("operator_review_required");
  });
});
