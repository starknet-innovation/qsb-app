import { resumeRefusal, type WithdrawalView } from "./withdrawal-machine";

export function legacySearchControls(
  job: WithdrawalView & { execution?: { kind?: string } },
): { pause: boolean; resume: boolean; authorize: boolean } {
  if (job.execution?.kind === "qsb-supervised-service-v1")
    return { pause: false, resume: false, authorize: false };
  return {
    pause: job.status === "queued" || job.status === "searching",
    resume: job.status === "paused" && resumeRefusal(job) === undefined,
    authorize: job.status === "awaiting_authorization" && job.reviewHeld !== true,
  };
}
