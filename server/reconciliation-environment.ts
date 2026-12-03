/** Import-safe CLI preflight: no application configuration, SDK or store imports. */
export function reconciliationEnvironmentError(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const required = {
    RECORDS_COLLECTION: "RecordsCollectionRequired",
    GOOGLE_CLOUD_PROJECT: "GoogleCloudProjectRequired",
    RUNPOD_ENDPOINT_ID: "RunpodEndpointRequired",
    RUNPOD_API_KEY_SECRET: "RunpodApiKeySecretRequired",
    QSB_GRINDER_IMAGE: "GrinderImageRequired",
    WORKFLOW_NAME: "WorkflowNameRequired",
    QSB_NETWORK: "QsbNetworkRequired",
  };
  for (const [name, reason] of Object.entries(required))
    if (!env[name]?.trim()) return reason;
  if (env.QSB_NETWORK !== "mainnet") return "QsbNetworkInvalid";
  if (!env.QSB_MAINNET_ENABLED?.trim()) return "QsbMainnetEnabledRequired";
  if (!["true", "false"].includes(env.QSB_MAINNET_ENABLED))
    return "QsbMainnetEnabledInvalid";
  // A shell that lost the setting must not skip the deployment's slot limit.
  if (!env.QSB_OWNER_MAX_ACTIVE_JOBS?.trim()) return "OwnerMaxActiveJobsRequired";
  if (reconcileActiveJobLimit(env) === undefined) return "OwnerMaxActiveJobsInvalid";
}

/**
 * Import-safe preflight of the grinder re-pin CLI (server/repin-grinder-image.ts): the records
 * database and the deployment's served release, grinder commit and image. It reads no provider.
 */
export function repinEnvironmentError(env: NodeJS.ProcessEnv): string | undefined {
  const required = {
    RECORDS_COLLECTION: "RecordsCollectionRequired",
    GOOGLE_CLOUD_PROJECT: "GoogleCloudProjectRequired",
    SOLVER_RELEASE_ID: "SolverReleaseRequired",
    QSB_GRINDER_COMMIT: "GrinderCommitRequired",
    QSB_GRINDER_IMAGE: "GrinderImageRequired",
    QSB_NETWORK: "QsbNetworkRequired",
  };
  for (const [name, reason] of Object.entries(required))
    if (!env[name]?.trim()) return reason;
  if (env.QSB_NETWORK !== "mainnet") return "QsbNetworkInvalid";
}

/**
 * Import-safe preflight of the GPU cap raise CLI (server/raise-gpu-cap.ts): the records database
 * on mainnet. It reads no provider.
 */
export function raiseCapEnvironmentError(env: NodeJS.ProcessEnv): string | undefined {
  const required = {
    RECORDS_COLLECTION: "RecordsCollectionRequired",
    GOOGLE_CLOUD_PROJECT: "GoogleCloudProjectRequired",
    QSB_NETWORK: "QsbNetworkRequired",
  };
  for (const [name, reason] of Object.entries(required))
    if (!env[name]?.trim()) return reason;
  if (env.QSB_NETWORK !== "mainnet") return "QsbNetworkInvalid";
}

/**
 * The deployment's QSB_OWNER_MAX_ACTIVE_JOBS as the reconcile CLI must be given it: a positive
 * integer, or the literal `off` (null) that only this CLI accepts. Undefined when missing or malformed.
 */
export function reconcileActiveJobLimit(env: NodeJS.ProcessEnv): number | null | undefined {
  const value = env.QSB_OWNER_MAX_ACTIVE_JOBS;
  if (value === "off") return null;
  if (value === undefined || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    return undefined;
  return Number(value);
}
