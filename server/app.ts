import { deployedSolver, deployedSolverId, deployedSolverProtocol } from "./solver-deployment";
import { observeWithdrawal } from "./withdrawal-status";
import { submitExact, SubmitDisabled } from "./submit-exact";
import { exportFunding, scriptFence, submitFunding, type FundingDependencies } from "./submit-funding";
import { flagStrayPayments, strayPaymentsOf } from "./stray-outputs";
import {
  CoreConsensus,
  ConsensusError,
  type ConsensusVerifier,
} from "./consensus";
import { exactSubmitEnabled } from "./exact-submit-permit";
import {
  apiError,
  attachedApiErrorCode,
  attachedCodeStatusOf,
  chainErrorStatus,
  jsonBody,
} from "./api-errors";
import {
  CHALLENGE_SECONDS,
  SESSION_SECONDS,
  challengeRequest,
  fundRequest,
  fundResubmitRequest,
  fundSubmitRequest,
  signOutRequest,
  submitRequest,
  transactionIdParam,
  vaultsQuery,
  verifyRequest,
  webhookRequest,
  withdrawalIdParam,
} from "./api-schemas";
import { assertVaultConfiguration, pinSolver, solverServesVault } from "../src/lib/provenance";
import { pqbSharesSecrets } from "../src/lib/pqb";
import { Hono } from "hono";
import { CREDENTIAL_HEADER } from "../src/lib/session";
import { getPath } from "hono/utils/url";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { Verifier } from "bip322-js";
import { z } from "zod";
import {
  publicVaultSchema,
  withdrawalSchema,
  withdrawalInputs,
  withdrawalInputValue,
  helperIsFunding,
  validatePublicState,
  release,
  type Job,
  type PublicVault,
  outpoint,
} from "../src/lib/model";
import {
  canonicalReservationWrites,
  Conflict,
  scriptReservation,
  store as defaultStore,
  type Row,
  type Store,
} from "./store";
import {
  apiKeyOwner,
  apiKeysEnabled,
  authorizeApiKey,
  bearerApiKey,
  installApiKeyRoutes,
} from "./scoped-keys";
import { idempotency, idempotentPosts } from "./idempotency";
import { checkWithdrawalSignature, installSignedWithdrawalRoutes } from "./signed-withdrawals";
import { SIGNED_WITHDRAWAL_HEADER } from "../src/lib/signed-withdrawals";
import { slipstream, MinerAuthenticationError } from "./providers";
import { startWithdrawalWorkflow } from "./workflow-start";
import { chain, ChainError, ChainNotFound, type Esplora } from "./chain";
import { matchVaultFunding } from "./transaction-checks";
import { coordinatorPublicSolvedResult } from "../src/mainnet/coordinatorResult";
import { belowMinerFloor, minerMinimumRate, nestedPaymentAddress, outputScript, vaultScriptSigBound, withdrawalVsize } from "../src/lib/transactions";
import { hex } from "@scure/base";
import { NETWORK_ID } from "../src/lib/network";
import { transactionsEnabled } from "./network";
import {
  OwnerGpuBudget,
  OwnerLimitsInvalid,
  activeWithdrawalLimitMessage,
  claimWithdrawalSlot,
  ownerLimits,
  type OwnerLimits,
} from "./owner-limits";
import { nextGpuReservation } from "./gpu-spend";
import { retiredProviderWork } from "./parallel-search";
import { applyWithdrawal, canPause, resumeRefusal } from "../src/lib/withdrawal-machine";
import {
  MinerInclusionError,
  judgeInclusionEvidence,
  reportEsploraInclusion,
} from "./miner-inclusion";
import {
  SETTLE_CAP_MS,
  eventQuery,
  listOwnerEvents,
  recordOwnerEvents,
  type OwnerEventStore,
  type StatusMemory,
} from "./owner-events";
import {
  WebhookLimitError,
  WebhookUrlError,
  deleteWebhook,
  listWebhooks,
  registerWebhook,
  type Delivery,
} from "./webhooks";
import { httpsTransport, systemResolver } from "./webhook-transport";
import { serviceFee as configuredServiceFee, type ServiceFeeDependencies } from "./service-fee";
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
/**
 * The caller's `Bearer <credential>`: the X-Qsb-Authorization header, else an `Authorization`
 * bearer. Only a bearer is ever read from `Authorization`.
 */
function credential(c: { req: { header(name: string): string | undefined } }): string {
  const own = c.req.header(CREDENTIAL_HEADER);
  if (own !== undefined) return own;
  const authorization = c.req.header("Authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization : "";
}
// Persisted legacy rows remain unsupported until inventoried and reconciled.
function supervisedServiceJob(job: unknown): boolean {
  if (!job || typeof job !== "object") return false;
  const execution = (job as { execution?: { kind?: string } }).execution;
  return execution?.kind === "qsb-supervised-service-v1";
}
type Env = { Variables: { owner: string } };

/**
 * Hex is case-insensitive in the schema, but reservations, chain lookups, the
 * exact-spend check and inclusion matching all key on the lowercase txid. Store
 * the manifest that way so a job created through the API can always be submitted.
 */
function lowercaseOutpoints<
  T extends { funding: { txid: string }; helper?: { txid: string } },
>(manifest: T): T {
  return {
    ...manifest,
    funding: { ...manifest.funding, txid: manifest.funding.txid.toLowerCase() },
    ...(manifest.helper
      ? { helper: { ...manifest.helper, txid: manifest.helper.txid.toLowerCase() } }
      : {}),
  };
}
export type AuthenticatedJobRoutes = Pick<Hono<Env>, "get">;
/**
 * Event work after a route has answered never holds its response past 30 seconds: webhook sending
 * stops 25 s into a request, and all event work (rows, queuing, sending) 28 s into it.
 */
const REQUEST_BUDGET_MS = 25_000;
const REQUEST_LIMIT_MS = 28_000;
/**
 * Both chain reads of a new vault's script, together. A slower answer refuses the vault, so the
 * chain reads can't push its write past the 30 seconds.
 */
const SCRIPT_LOOKUP_MS = 15_000;
/**
 * Browser origins CORS allows besides the app's own, whether or not APP_ORIGIN is set. They
 * aren't named in sign-in challenges: the challenge always names the app's origin.
 */
const CORS_EXTRA_ORIGINS = ["https://starknet-innovation.github.io"];
/** The deployed API (server/cloud-run.ts): createApp, also serving every route under /v1. */
export function deployedApiApp(records: Store = defaultStore) {
  return createApp(records, { versionedAlias: true });
}
/** The highest withdrawal fee rate accepted, in millisatoshis per vB, as the clients cap it. */
const MAX_FEE_RATE = 1_000_000n;
export function createApp(
  records: Store = defaultStore,
  dependencies: {
    chain?: Esplora;
    miner?: typeof slipstream;
    enabled?: boolean;
    exactSubmit?: boolean;
    apiKeys?: boolean;
    consensus?: ConsensusVerifier;
    // Trusted server wiring only; routes under /api/jobs inherit the auth middleware.
    installAuthenticatedJobRoutes?: (routes: AuthenticatedJobRoutes) => void;
    /** Webhook HTTP and DNS. Defaults to the network; tests inject fakes. */
    webhooks?: Partial<Delivery>;
    /** Tests only: false builds an app that records no owner events, to compare against. */
    recordEvents?: false;
    /** Also serve every route under /v1. The deployed API opts in; tests may leave it off. */
    versionedAlias?: boolean;
    /** Trusted test configuration; the deployment reads QSB_OWNER_* from the environment. */
    ownerLimits?: OwnerLimits;
    /** Tests only: a shorter SCRIPT_LOOKUP_MS. */
    scriptLookupMs?: number;
    /** The optional service fee's key and price. The deployment reads QSB_SERVICE_FEE_PUBLIC_KEY. */
    serviceFee?: ServiceFeeDependencies;
  } = {},
) {
  // Routes write through `store`, so withdrawal and deposit status changes, and API keys
  // issued or revoked, become owner events. Each request gets its own recorder, so its events and webhook work stay its own;
  // only the memory of row statuses by version, which are facts, is shared.
  const memory: StatusMemory = new Map();
  const requestEvents = new AsyncLocalStorage<OwnerEventStore>();
  const unrecorded: OwnerEventStore = {
    get: (pk, sk) => records.get(pk, sk),
    put: (row, expected, options) => records.put(row, expected, options),
    delete: (pk, sk, expected) => records.delete(pk, sk, expected),
    list: (pk, prefix) => records.list(pk, prefix),
    listPage: (pk, prefix, page) => records.listPage(pk, prefix, page),
    reservationRows: () => records.reservationRows(),
    atomicPut: (writes) => records.atomicPut(writes),
    recordDropped: () => {},
    recordStrayPayment: () => {},
    settle: async () => {},
  };
  const current = () => requestEvents.getStore() ?? unrecorded;
  const store: OwnerEventStore = {
    get: (pk, sk) => current().get(pk, sk),
    put: (row, expected, options) => current().put(row, expected, options),
    delete: (pk, sk, expected) => current().delete(pk, sk, expected),
    list: (pk, prefix) => current().list(pk, prefix),
    listPage: (pk, prefix, page) => current().listPage(pk, prefix, page),
    reservationRows: () => current().reservationRows(),
    atomicPut: (writes) => current().atomicPut(writes),
    recordDropped: (owner, vaultId) => current().recordDropped(owner, vaultId),
    recordStrayPayment: (owner, vaultId) => current().recordStrayPayment(owner, vaultId),
    settle: (options) => current().settle(options),
  };
  const delivery: Delivery = {
    transport: dependencies.webhooks?.transport ?? httpsTransport,
    resolve: dependencies.webhooks?.resolve ?? systemResolver,
  };
  const ledger = dependencies.chain || chain,
    miner = dependencies.miner || slipstream;
  const enabled = dependencies.enabled ?? transactionsEnabled;
  const serviceFee = configuredServiceFee(dependencies.serviceFee);
  const apiKeys = dependencies.apiKeys ?? apiKeysEnabled();
  const limits = () => dependencies.ownerLimits ?? ownerLimits();
  // Cost- and funds-moving routes only; sign-in and reads stay open so the app can show this.
  const allowlisted = (owner: string) => limits().allowlist?.has(owner) ?? true;
  // Once per job and revision: a replay that finds the execution started starts nothing.
  async function startWorkflow(job: Job) {
    if (!process.env.WORKFLOW_NAME) return;
    await startWithdrawalWorkflow(records, process.env.WORKFLOW_NAME, job);
  }
  // /v1 is the stable prefix: it routes to the same handlers and middleware as /api (docs/API.md).
  const app = new Hono<Env>(
    dependencies.versionedAlias === true
      ? { getPath: (request) => getPath(request).replace(/^\/v1(?=\/|$)/, "/api") }
      : {},
  );
  // The app's origin, for the sign-in challenge and CORS: APP_ORIGIN, which Terraform sets to https://<domain>
  // (terraform/compute.tf). On Cloud Run (K_SERVICE set) there is no fallback: without it, sign-in answers 503
  // app_origin_unavailable and CORS allows only CORS_EXTRA_ORIGINS, while every other route works. Elsewhere (the
  // local server) a server without APP_ORIGIN names the Vite dev origin.
  const configuredOrigin = process.env.APP_ORIGIN;
  const onCloudRun = Boolean(process.env.K_SERVICE);
  async function appOrigin(): Promise<string | undefined> {
    return configuredOrigin ?? (onCloudRun ? undefined : "http://127.0.0.1:5173");
  }
  app.use("*", secureHeaders());
  // Every answer here is current state (a wallet's outputs, a vault's status), so no cache may keep one.
  app.use("*", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "no-store");
  });
  app.use("*", async (c, next) => {
    const origin = await appOrigin();
    return cors({
      origin: origin ? [origin, ...CORS_EXTRA_ORIGINS] : CORS_EXTRA_ORIGINS,
      allowHeaders: ["Content-Type", CREDENTIAL_HEADER, "Authorization", "Idempotency-Key", SIGNED_WITHDRAWAL_HEADER],
      allowMethods: ["GET", "POST", "OPTIONS"],
    })(c, next);
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: 160000,
      onError: (c) =>
        apiError(c, 413, "request_too_large", "Request is too large"),
    }),
  );
  // After the route has answered: write its event rows, queue their webhooks and deliver this
  // owner's due ones, all by REQUEST_LIMIT_MS into the request, delivery by REQUEST_BUDGET_MS.
  // With no time left the event work is skipped (logged); the job and vault endpoints still
  // carry the current status. Nothing here can change the response.
  app.use("*", async (c, next) => {
    if (dependencies.recordEvents === false) return next();
    const started = Date.now();
    const events = recordOwnerEvents(records, memory);
    await requestEvents.run(events, next);
    const owner = c.get("owner");
    const elapsed = Date.now() - started;
    await events.settle({
      delivery,
      owners: owner ? [owner] : [],
      limitMs: Math.max(0, Math.min(SETTLE_CAP_MS, REQUEST_LIMIT_MS - elapsed)),
      deliveryMs: Math.max(0, Math.min(SETTLE_CAP_MS, REQUEST_BUDGET_MS - elapsed)),
    });
  });
  app.onError((e, c) => {
    if (e instanceof OwnerLimitsInvalid)
      return apiError(
        c,
        503,
        "owner_limits_invalid",
        "This deployment's owner limits are misconfigured. Nothing was changed.",
      );
    // A code attached at a boundary (a chain or miner provider, a deposit's bytes) keeps
    // the status and body its error class gets here, except for the codes that set their
    // own status (attachedCodeStatus): provider failures and a missing input.
    const attached = attachedApiErrorCode(e);
    if (e instanceof SubmitDisabled)
      return apiError(c, 503, "submit_disabled", e.message);
    if (e instanceof ConsensusError)
      return apiError(c, 409, "consensus_rejected", e.message);
    if (e instanceof MinerAuthenticationError)
      return apiError(c, 503, "miner_unavailable", e.message);
    // Its message is already a code; only ExactSpendMismatch has its own.
    if (e instanceof MinerInclusionError)
      return apiError(
        c,
        409,
        attached ??
          (e.message === "ExactSpendMismatch"
            ? "exact_spend_mismatch"
            : "inclusion_check_failed"),
        e.message,
      );
    if (e instanceof ChainError)
      return apiError(c, chainErrorStatus(e.code), e.code, e.message);
    // A provider's answer that fails its zod parse isn't the caller's invalid request: it gets
    // its code's status below, without the provider's issues.
    const coded = attachedCodeStatusOf(attached);
    if (e instanceof z.ZodError && coded === undefined)
      return apiError(c, 400, attached ?? "invalid_request", "Invalid request", {
        issues: e.issues.map((i) => ({ path: i.path, message: i.message })),
      });
    if (e instanceof Conflict)
      return apiError(
        c,
        409,
        "state_conflict",
        "State changed. Refresh and try again.",
      );
    console.error(JSON.stringify({ error: e.name, route: c.req.path }));
    // A missing input is the caller's outpoint, so a retry can't help: only its message differs.
    return apiError(
      c,
      coded ?? 500,
      attached ?? "internal_error",
      attached === "input_not_found"
        ? "The input's output index doesn't exist in its transaction."
        : "Unable to complete the request. Please retry.",
    );
  });
  app.get("/api/health", (c) => c.json({ ok: true, network: NETWORK_ID }));
  /** The effective owner limits, never the allowlist itself. `allowlisted` is the caller's, by session or API key, else null.
   * Null when a limit is malformed: config stays readable while the gated routes refuse. */
  async function ownerLimitsConfig(authorization = "") {
    let current: OwnerLimits;
    try {
      current = limits();
    } catch (e) {
      if (e instanceof OwnerLimitsInvalid) return null;
      throw e;
    }
    const { allowlist, maxActiveJobs, maxGpuSeconds } = current;
    let listed: boolean | null = null;
    const apiKey = bearerApiKey(authorization);
    if (allowlist && apiKey) {
      const owner = await apiKeyOwner(store, apiKey, apiKeys);
      if (owner) listed = allowlist.has(owner);
    }
    if (allowlist && /^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) {
      const session = await store.get(`SESSION#${hash(authorization.slice(7))}`, "AUTH");
      if (session?.network === NETWORK_ID) listed = allowlist.has(session.owner as string);
    }
    return { allowlist: allowlist !== null, allowlisted: listed, maxActiveJobs, maxGpuSeconds };
  }
  app.get("/api/config", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      ...release,
      network: NETWORK_ID,
      mainnetEnabled: enabled,
      operationsEnabled: enabled,
      solverReleaseId: deployedSolverId(),
      solverProtocol: deployedSolverProtocol(),
      exactSubmitEnabled: dependencies.exactSubmit ?? exactSubmitEnabled(),
      apiKeysEnabled: apiKeys,
      billing: "not_configured",
      maxBtc: null,
      withdrawalDeadline: null,
      computeBudget: null,
      ownerLimits: await ownerLimitsConfig(credential(c)),
      serviceFeeAddress: serviceFee?.address ?? null,
    });
  });
  // The optional, opt-in service fee: its amount in sats at the current BTC/USD price and the
  // address it's paid to. The deposit carries it as output 1; nothing checks that it's paid.
  app.get("/api/service-fee", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!serviceFee)
      return apiError(c, 404, "service_fee_not_offered", "This deployment doesn't offer the service fee.");
    try {
      return c.json(await serviceFee.quote());
    } catch {
      return apiError(c, 503, "service_fee_price_unavailable", "The BTC/USD price is temporarily unavailable.");
    }
  });
  app.get("/api/rates", async (c) => {
    try {
      return c.json(await miner.rates());
    } catch {
      return apiError(
        c,
        503,
        "miner_rate_unavailable",
        "Live miner fee quote is temporarily unavailable.",
      );
    }
  });
  app.post("/api/auth/challenge", async (c) => {
    const { address } = challengeRequest.parse(await jsonBody(c));
    try {
      outputScript(address);
    } catch {
      return apiError(
        c,
        400,
        "network_mismatch",
        "Wallet address does not match this Bitcoin network.",
      );
    }
    const origin = await appOrigin();
    if (!origin)
      return apiError(
        c,
        503,
        "app_origin_unavailable",
        "Sign-in isn't available yet: this deployment hasn't recorded its app origin. Try again shortly.",
      );
    const id = randomUUID(),
      expiresAt = Math.floor(Date.now() / 1000) + CHALLENGE_SECONDS;
    const message = `QSB Vault sign-in\nOrigin: ${origin}\nAddress: ${address}\nNetwork: bitcoin-${NETWORK_ID}\nNonce: ${id}\nExpires: ${new Date(expiresAt * 1000).toISOString()}\nThis signature authorizes this session only. It does not authorize a Bitcoin transaction.`;
    await store.put({
      pk: `CHALLENGE#${id}`,
      sk: "AUTH",
      version: 0,
      address,
      network: NETWORK_ID,
      message,
      expiresAt,
    });
    return c.json({ id, message });
  });
  app.post("/api/auth/verify", async (c) => {
    const { id, signature } = verifyRequest.parse(await jsonBody(c));
    const challenge = await store.get(`CHALLENGE#${id}`, "AUTH");
    if (!challenge || challenge.network !== NETWORK_ID)
      return apiError(
        c,
        401,
        "challenge_expired",
        "Sign-in request expired or already used.",
      );
    let valid = false;
    try {
      valid = Verifier.verifySignature(
        challenge.address as string,
        challenge.message as string,
        signature,
        true,
      );
    } catch {}
    if (!valid)
      return apiError(
        c,
        401,
        "signature_invalid",
        "Wallet signature is not valid.",
      );
    await store.delete(challenge.pk, challenge.sk, challenge.version);
    const token = randomBytes(32).toString("base64url");
    await store.put({
      pk: `SESSION#${hash(token)}`,
      sk: "AUTH",
      version: 0,
      owner: challenge.address,
      network: NETWORK_ID,
      expiresAt: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
    });
    return c.json({ token });
  });
  app.use("/api/vaults/*", auth);
  app.use("/api/vaults", auth);
  app.use("/api/transactions/*", auth);
  app.use("/api/jobs/*", auth);
  app.use("/api/jobs", auth);
  app.use("/api/payment-utxos", auth);
  app.use("/api/payment-input", auth);
  app.use("/api/events", auth);
  app.use("/api/webhooks", auth);
  app.use("/api/webhooks/*", auth);
  app.use("/api/api-keys/*", auth);
  app.use("/api/api-keys", auth);
  app.use("/api/account/*", auth);
  app.use("/api/auth/sign-out", auth);
  for (const route of idempotentPosts)
    app.post(`/api${route}`, idempotency(store, route));
  async function auth(c: any, next: () => Promise<void>) {
    const bearer = credential(c);
    const apiKey = bearerApiKey(bearer);
    if (apiKey)
      return (await authorizeApiKey(c, store, apiKey, apiKeys)) ?? next();
    if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(bearer))
      return apiError(
        c,
        401,
        "auth_required",
        "Connect and sign in with Xverse.",
      );
    const session = await store.get(`SESSION#${hash(bearer.slice(7))}`, "AUTH");
    if (!session || session.network !== NETWORK_ID)
      return apiError(
        c,
        401,
        "session_expired",
        "Session expired. Please reconnect.",
      );
    c.set("owner", session.owner);
    await next();
  }
  // Ends the wallet session that sends it before its hour is up: its record is deleted, so the token
  // stops working at once. Session only (routeScopes): an API key is revoked instead.
  app.post("/api/auth/sign-out", async (c) => {
    signOutRequest.parse(await c.req.json().catch(() => ({})));
    const pk = `SESSION#${hash(credential(c).slice(7))}`;
    for (let attempt = 0; ; attempt++) {
      const session = await store.get(pk, "AUTH");
      if (!session) break;
      try {
        await store.delete(pk, "AUTH", session.version);
        break;
      } catch (error) {
        // Session rows aren't updated, so a conflict means another request deleted it; read it again.
        if (!(error instanceof Conflict) || attempt === 2) throw error;
      }
    }
    c.header("Cache-Control", "no-store");
    return c.json({ signedOut: true });
  });
  // The owner's event log, oldest first. It is the record; webhooks only notify.
  app.get("/api/events", async (c) => {
    c.header("Cache-Control", "no-store");
    const query = eventQuery(c.req.query("after"), c.req.query("limit"));
    if (!query)
      return apiError(
        c,
        400,
        "invalid_request",
        "Use a cursor from a previous page and a limit from 1 to 100.",
      );
    return c.json(await listOwnerEvents(records, c.get("owner"), query));
  });
  app.get("/api/webhooks", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ webhooks: await listWebhooks(records, c.get("owner")) });
  });
  app.post("/api/webhooks", async (c) => {
    // Outbound requests for an owner: only allowlisted owners, when there's a list. Reads and
    // deletion stay open.
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    const body = webhookRequest.parse(await jsonBody(c));
    c.header("Cache-Control", "no-store");
    try {
      // The signing secret is in this response only.
      return c.json(await registerWebhook(records, c.get("owner"), body, delivery.resolve), 201);
    } catch (e) {
      if (e instanceof WebhookUrlError)
        return e.code === "webhook_url_forbidden"
          ? apiError(c, 400, "webhook_url_forbidden", e.message)
          : e.code === "webhook_url_unresolvable"
            ? apiError(c, 400, "webhook_url_unresolvable", e.message)
            : apiError(c, 400, "webhook_url_invalid", e.message);
      if (e instanceof WebhookLimitError)
        return apiError(c, 409, "webhook_limit_reached", e.message);
      throw e;
    }
  });
  app.post("/api/webhooks/:id/delete", async (c) => {
    if (!(await deleteWebhook(records, c.get("owner"), c.req.param("id"))))
      return apiError(c, 404, "webhook_not_found", "Webhook not found.");
    return c.json({ deleted: true });
  });
  /**
   * Whether another vault's reservation holds this vault's script. A vault row without a
   * reservation can share its script with another vault: a later registration of that script,
   * the first deposit write of another row on it, or the operator's backfill gives the
   * reservation to the other one. This vault then takes no
   * deposit: the deposit routes refuse it before anything is recorded or sent, `GET /api/vaults`
   * lists it in `noDeposit` and not as resendable, and `/funding` doesn't offer its stored bytes.
   * A vault row with no reservation for its script isn't refused; its first deposit write claims
   * one (scriptFence), and that write fails if another vault reserved the script in between.
   */
  async function scriptHeldElsewhere(owner: string, vault: PublicVault | undefined) {
    if (typeof vault?.scriptHash !== "string") return false;
    const { pk, sk } = scriptReservation(owner, vault);
    const held = await store.get(pk, sk);
    return held !== undefined && (held.owner !== owner || held.vaultId !== vault.id);
  }
  const vaultNotServed = async (owner: string, vaultId: string) => {
    const vault = (await store.get(`OWNER#${owner}`, `VAULT#${vaultId}`))?.vault as PublicVault | undefined;
    return vault !== undefined && vault.config !== "PQB";
  };
  const vaultScriptHeldElsewhere = async (owner: string, vaultId: string) =>
    scriptHeldElsewhere(owner, (await store.get(`OWNER#${owner}`, `VAULT#${vaultId}`))?.vault as PublicVault | undefined);
  /**
   * submitFunding, watching the miner's answers without changing them. When the resend logic
   * finds the miner no longer has a submitted deposit, and the resend isn't accepted either,
   * the deposit is recorded as dropped after the decision is made.
   */
  async function submitDeposit(owner: string, vaultId: string, raw: string, amount: bigint) {
    const observed = { unknown: false, accepted: false };
    const watched: FundingDependencies["miner"] = {
      credential: () => miner.credential(),
      seen: async (txid, credential) => {
        const known = await miner.seen(txid, credential);
        if (!known) observed.unknown = true;
        return known;
      },
      submitFunding: async (rawTx, permit, credential) => {
        const response = await miner.submitFunding(rawTx, permit, credential);
        observed.accepted = true;
        return response;
      },
    };
    const result = await submitFunding(owner, vaultId, raw, amount, {
      store,
      miner: watched,
      enabled: dependencies.exactSubmit ?? exactSubmitEnabled(),
    });
    if (observed.unknown && !observed.accepted && result.vault.status === "submitted")
      store.recordDropped(owner, vaultId);
    return result;
  }
  installApiKeyRoutes(app, store, apiKeys);
  installSignedWithdrawalRoutes(app, store, appOrigin);
  app.get("/api/vaults", async (c) => {
    const owner = c.get("owner");
    const query = vaultsQuery.safeParse(c.req.query());
    if (!query.success)
      return apiError(c, 400, "invalid_request", "Use a vault id, or a cursor from a previous page and a limit from 1 to 100.");
    const { id, after, limit } = query.data;
    const paged = after !== undefined || limit !== undefined;
    const size = Number(limit ?? 50);
    let rows: Row[], next: string | null = null;
    if (id !== undefined) {
      const row = await store.get(`OWNER#${owner}`, `VAULT#${id}`);
      rows = row ? [row] : [];
    } else if (paged) {
      // One more row than the page tells whether another page follows.
      rows = await store.listPage(`OWNER#${owner}`, "VAULT#", { after, limit: size + 1 });
      if (rows.length > size) {
        rows = rows.slice(0, size);
        next = rows.at(-1)!.sk.slice("VAULT#".length);
      }
    } else rows = await store.list(`OWNER#${owner}`, "VAULT#");
    // Vaults that take no deposit, because another vault holds their script: the deposit routes
    // refuse them, so clients refuse before anything is signed.
    const held = await Promise.all(rows.map((r) => scriptHeldElsewhere(owner, r.vault as PublicVault)));
    const noDeposit = rows.filter((_, i) => held[i]).map((r) => (r.vault as PublicVault).id);
    return c.json({
      vaults: rows.map((r) => r.vault),
      // Vaults whose unconfirmed deposit the server can resend: stored Slipstream bytes only, and
      // not for a vault that takes no deposit (a Config A vault, or one whose script another vault
      // holds), which the resend would refuse.
      resendable: rows
        .filter(
          (r) =>
            typeof r.fundingRawTxHex === "string" &&
            r.fundingRawTxHex !== "" &&
            (r.vault as PublicVault).status === "submitted" &&
            (r.vault as PublicVault).config === "PQB" &&
            !noDeposit.includes((r.vault as PublicVault).id),
        )
        .map((r) => (r.vault as PublicVault).id),
      noDeposit,
      // Payments to a vault's script beyond its recorded deposit, as last checked. Never spent.
      strayPayments: rows.flatMap((r) => strayPaymentsOf(r) ?? []),
      ...(paged ? { next } : {}),
    });
  });
  app.get("/api/payment-utxos", async (c) =>
    c.json({ utxos: await ledger.paymentUtxos(c.get("owner")) }),
  );
  app.post("/api/payment-input", async (c) => {
    const point = outpoint.parse(await jsonBody(c));
    return c.json(
      await ledger.unspent(point, hex.encode(outputScript(c.get("owner")))),
    );
  });
  app.post("/api/vaults", async (c) => {
    // A vault only its owner's withdrawal can spend: refuse it before a deposit could strand funds.
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    const vault = publicVaultSchema.parse(await jsonBody(c));
    // A deposit to a vault no solver here can search could never be withdrawn.
    if (vault.config !== "PQB") return apiError(c, 409, "vault_not_served", "This deployment serves PQB vaults only: a Config A vault takes no deposit and its withdrawals are not searched.");
    if (
      vault.network !== NETWORK_ID ||
      vault.paymentAddress !== c.get("owner") ||
      vault.funding ||
      vault.status !== "unfunded"
    )
      return apiError(
        c,
        400,
        "vault_invalid",
        "Invalid vault ownership or funding state.",
      );
    // These check the request's own public state, before any write, so a refusal is a 400.
    let publicState;
    try {
      validatePublicState(vault.publicStateJson);
      assertVaultConfiguration(vault);
      publicState = JSON.parse(vault.publicStateJson);
    } catch {
      return apiError(
        c,
        400,
        "vault_invalid",
        "Vault public state or configuration is invalid.",
      );
    }
    if (
      publicState.config !== vault.config ||
      publicState.full_script_hex !== vault.scriptHex ||
      createHash("sha256")
        .update(Buffer.from(vault.scriptHex, "hex"))
        .digest("hex") !== vault.scriptHash
    )
      return apiError(
        c,
        400,
        "vault_invalid",
        "Vault script does not match its commitment.",
      );
    // One vault per script on this deployment, by any address: a second record of a script would
    // let it take a second deposit, which the first withdrawal's disclosed HORS preimages weaken.
    const owner = c.get("owner");
    const reservation = scriptReservation(owner, vault);
    // Another vault's reservation. This vault's own means a repeat of this request: its vault
    // row write conflicts below, with state_conflict.
    const elsewhere = (held: Row | undefined) =>
      held !== undefined && (held.owner !== owner || held.vaultId !== vault.id);
    const held = await store.get(reservation.pk, reservation.sk);
    const repeat = held !== undefined && !elsewhere(held);
    // A paid script is never a new vault: a paid vault row here without a reservation, or a script
    // used outside this deployment. Asked before the reservation, so a script anyone can see on
    // chain gets this answer whether or not a vault here has it. A failed lookup refuses too:
    // nothing is written without it.
    const lookup = () => AbortSignal.timeout(dependencies.scriptLookupMs ?? SCRIPT_LOOKUP_MS);
    if (!repeat && (await ledger.scriptFunded(vault.scriptHash, lookup())))
      return apiError(c, 409, "vault_script_paid", "This script has already been paid on chain, so it can't be a new vault.");
    if (elsewhere(held))
      return apiError(c, 409, "vault_script_registered", "Another vault on this deployment already has this script.");
    // The same PQB seed under another construction is another script with the same one-time
    // material: refuse it among this wallet's registered vaults. Not atomic with a concurrent
    // registration; across wallets, custody must prevent reuse. A stored row that no longer
    // parses is skipped rather than blocking the owner.
    if (vault.config === "PQB") {
      const shares = (other: PublicVault) => {
        try { return pqbSharesSecrets(other.publicStateJson, vault.publicStateJson); } catch { return false; }
      };
      const mine = await store.list(`OWNER#${owner}`, "VAULT#");
      if (mine.some(({ vault: other }) => (other as PublicVault).id !== vault.id
        && (other as PublicVault).config === "PQB" && shares(other as PublicVault)))
        return apiError(c, 409, "vault_secrets_reused", "Another of this wallet's vaults uses the same one-time secrets.");
    }
    try {
      await store.atomicPut([
        { row: { pk: `OWNER#${owner}`, sk: `VAULT#${vault.id}`, version: 0, vault } },
        { row: reservation },
      ]);
    } catch (error) {
      // A registration of the same script won the race.
      if (error instanceof Conflict && elsewhere(await store.get(reservation.pk, reservation.sk)))
        return apiError(c, 409, "vault_script_registered", "Another vault on this deployment already has this script.");
      throw error;
    }
    return c.json({ vault }, 201);
  });
  app.post("/api/vaults/:id/fund", async (c) => {
    if (!enabled)
      return apiError(
        c,
        503,
        "operations_disabled",
        `${NETWORK_ID} funding is disabled pending validation and operator configuration.`,
        { checks: release.checks },
      );
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    if (await vaultNotServed(c.get("owner"), c.req.param("id"))) return apiError(c, 409, "vault_not_served", "This deployment serves PQB vaults only: a Config A vault takes no deposit and its withdrawals are not searched.");
    if (await vaultScriptHeldElsewhere(c.get("owner"), c.req.param("id")))
      return apiError(c, 409, "vault_script_registered", "Another vault on this deployment holds this vault's script, so this vault takes no deposit.");
    const body = fundRequest.parse(await jsonBody(c));
    const pk = `OWNER#${c.get("owner")}`,
      sk = `VAULT#${c.req.param("id")}`;
    const row = await store.get(pk, sk);
    if (!row) return apiError(c, 404, "vault_not_found", "Vault not found");
    const vault = row.vault as PublicVault;
    if (vault.network !== NETWORK_ID)
      return apiError(
        c,
        409,
        "network_mismatch",
        "Vault belongs to a different Bitcoin network.",
      );
    if (vault.status !== "unfunded" || vault.funding)
      return apiError(
        c,
        409,
        "funding_intent_exists",
        "Vault already has a funding intent. Reconcile that transaction first.",
      );
    assertVaultConfiguration(vault);
    // Xverse already broadcast this deposit. Read it from the chain provider
    // and record vault.funding only when output 0 pays this vault the expected
    // amount. Keep unconfirmed payments submitted. Do not submit it again.
    // The 10000 USD vault ceiling stays policy; it does not enable mainnet
    // or authorize a broadcast.
    const watched = await ledger.raw(body.txid);
    const payment = matchVaultFunding(
      watched.tx,
      vault.scriptHex,
      BigInt(body.amount),
    );
    const chainStatus = await ledger.status(watched.tx.id);
    vault.funding = {
      txid: watched.tx.id,
      vout: payment.vout,
      value: payment.value,
    };
    vault.status = chainStatus.confirmed ? "confirmed" : "submitted";
    await store.atomicPut([
      { row: { ...row, vault, version: row.version + 1 }, expected: row.version },
      await scriptFence(store, c.get("owner"), vault),
    ]);
    return c.json({ vault }, 201);
  });
  // Deposits pay a bare, non-standard QSB script that public relay refuses, so the signed
  // deposit is submitted to MARA Slipstream. The intent is recorded before the POST.
  app.post("/api/vaults/:id/fund/submit", async (c) => {
    if (!enabled)
      return apiError(
        c,
        503,
        "operations_disabled",
        `${NETWORK_ID} funding is disabled pending validation and operator configuration.`,
      );
    if (!(dependencies.exactSubmit ?? exactSubmitEnabled()))
      return apiError(
        c,
        503,
        "submit_disabled",
        "Deposit submission to the miner is disabled.",
      );
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    if (await vaultNotServed(c.get("owner"), c.req.param("id"))) return apiError(c, 409, "vault_not_served", "This deployment serves PQB vaults only: a Config A vault takes no deposit and its withdrawals are not searched.");
    if (await vaultScriptHeldElsewhere(c.get("owner"), c.req.param("id")))
      return apiError(c, 409, "vault_script_registered", "Another vault on this deployment holds this vault's script, so this vault takes no deposit.");
    const body = fundSubmitRequest.parse(await jsonBody(c));
    const result = await submitDeposit(
      c.get("owner"),
      c.req.param("id"),
      body.rawTxHex,
      BigInt(body.amount),
    );
    // 201 for every outcome: `submission` says whether MARA accepted, refused or is unknown.
    return c.json(result, 201);
  });
  // The stored signed deposit, for manual submission on slipstream.mara.com. No chain lookup,
  // so it works while the chain API is down. It's offered only while deposits are switched on,
  // so disabling submission during an incident also stops the manual path.
  app.get("/api/vaults/:id/fund/signed", async (c) => {
    if (!enabled || !(dependencies.exactSubmit ?? exactSubmitEnabled()))
      return apiError(
        c,
        503,
        "submit_disabled",
        "Deposit submission is switched off.",
      );
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    // These bytes are for submitting the deposit by hand: never for a vault that takes no deposit.
    if (await vaultNotServed(c.get("owner"), c.req.param("id"))) return apiError(c, 409, "vault_not_served", "This deployment serves PQB vaults only: a Config A vault takes no deposit and its withdrawals are not searched.");
    if (await vaultScriptHeldElsewhere(c.get("owner"), c.req.param("id")))
      return apiError(c, 409, "vault_script_registered", "Another vault on this deployment holds this vault's script, so this vault takes no deposit.");
    const row = await exportFunding(store, c.get("owner"), c.req.param("id"));
    if (!row)
      return apiError(
        c,
        404,
        "signed_deposit_not_found",
        "This vault has no stored signed deposit.",
      );
    const vault = row.vault as PublicVault;
    return c.json({
      txid: vault.funding!.txid,
      rawTxHex: row.fundingRawTxHex,
      status: vault.status,
      submission: row.fundingSubmission,
    });
  });
  // Resend a stored Slipstream deposit, exactly the same bytes, e.g. after an unknown
  // outcome and a reload. It can only confirm once; a second deposit is never created.
  app.post("/api/vaults/:id/fund/resubmit", async (c) => {
    if (!enabled)
      return apiError(
        c,
        503,
        "operations_disabled",
        `${NETWORK_ID} funding is disabled pending validation and operator configuration.`,
      );
    if (!(dependencies.exactSubmit ?? exactSubmitEnabled()))
      return apiError(
        c,
        503,
        "submit_disabled",
        "Deposit submission to the miner is disabled.",
      );
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    if (await vaultNotServed(c.get("owner"), c.req.param("id"))) return apiError(c, 409, "vault_not_served", "This deployment serves PQB vaults only: a Config A vault takes no deposit and its withdrawals are not searched.");
    if (await vaultScriptHeldElsewhere(c.get("owner"), c.req.param("id")))
      return apiError(c, 409, "vault_script_registered", "Another vault on this deployment holds this vault's script, so this vault takes no deposit.");
    fundResubmitRequest.parse(await c.req.json().catch(() => ({})));
    const row = await store.get(`OWNER#${c.get("owner")}`, `VAULT#${c.req.param("id")}`);
    if (!row) return apiError(c, 404, "vault_not_found", "Vault not found");
    const vault = row.vault as PublicVault;
    if (!vault.funding || typeof row.fundingRawTxHex !== "string" || !row.fundingRawTxHex)
      return apiError(
        c,
        409,
        "signed_deposit_not_found",
        "This vault has no stored Slipstream deposit to resend.",
      );
    const result = await submitDeposit(
      c.get("owner"),
      c.req.param("id"),
      row.fundingRawTxHex,
      BigInt(vault.funding.value),
    );
    return c.json(result, 201);
  });
  // Reconcile the durable intent without submitting it again. Private miner
  // visibility is distinct from independent canonical-chain confirmation.
  app.get("/api/transactions/:id/status", async (c) => {
    const id = transactionIdParam.parse(c.req.param("id"));
    const pk = `OWNER#${c.get("owner")}`;
    const row = await store.get(pk, `TX#${id}`);
    if (!row)
      return apiError(
        c,
        404,
        "intent_not_found",
        "Transaction intent not found",
      );
    const observation = await observeWithdrawal(row, ledger, miner);
    const onChain = observation.chain;
    const inMiner = observation.miner;
    const status = observation.status;
    const checkedAt = new Date().toISOString();
    // A missing record or unavailable provider is not proof of rejection. Keep
    // the signed intent and input reservations even if neither can see it yet.
    await store.put(
      {
        ...row,
        ...(observation.chainUnavailable
          ? {}
          : {
              status,
              alert: observation.alert ?? null,
              includedTxid: observation.includedTxid,
            }),
        checkedAt,
        version: row.version + 1,
      },
      row.version,
    );
    const actualTxid =
      onChain && "txid" in onChain && typeof onChain.txid === "string"
        ? onChain.txid
        : id;
    const judgment = judgeInclusionEvidence({
      ...(inMiner
        ? {
            httpStatus: 200,
            minerReportedConfirmed: inMiner.transaction.status.confirmed,
          }
        : {}),
      ...(onChain
        ? {
            chain: {
              confirmed: onChain.confirmed,
              confirmations: onChain.confirmations,
              ...("blockHash" in onChain && onChain.blockHash
                ? { blockHash: onChain.blockHash }
                : {}),
              ...("blockHeight" in onChain && onChain.blockHeight !== undefined
                ? { blockHeight: onChain.blockHeight }
                : {}),
              txid: actualTxid,
            },
          }
        : {}),
      expectedTxid: actualTxid,
    });
    // A fulfilled ledger.status call is this route's Esplora query. The
    // report uses its own reason and limits when that query confirms.
    const section7Inclusion = reportEsploraInclusion(
      judgment,
      onChain !== null,
    );
    return c.json({
      txid: id,
      includedTxid: observation.includedTxid,
      chainUnavailable: observation.chainUnavailable,
      status,
      checkedAt,
      chain: onChain,
      miner: inMiner
        ? {
            visible: true,
            reportedConfirmed: inMiner.transaction.status.confirmed,
          }
        : { visible: null },
      alert: observation.alert,
      retrySafe: false,
      section7Inclusion,
    });
  });
  app.get("/api/vaults/:id/funding", async (c) => {
    const pk = `OWNER#${c.get("owner")}`,
      sk = `VAULT#${c.req.param("id")}`,
      row = await store.get(pk, sk);
    if (!row) return apiError(c, 404, "vault_not_found", "Vault not found");
    const vault = row.vault as PublicVault;
    if (vault.network !== NETWORK_ID)
      return apiError(
        c,
        409,
        "network_mismatch",
        "Vault belongs to a different Bitcoin network.",
      );
    if (!vault.funding)
      return apiError(c, 409, "vault_not_funded", "Vault is not funded");
    // A Slipstream deposit isn't visible to the public chain API until it is mined. The
    // stored signed bytes stand in until then; they never count as confirmation. A vault that
    // takes no deposit (a Config A vault, or one whose script another vault holds) isn't offered
    // its bytes: only the chain answers.
    const stored =
      typeof row.fundingRawTxHex === "string" && row.fundingRawTxHex && vault.config === "PQB"
      && !(await scriptHeldElsewhere(c.get("owner"), vault))
        ? row.fundingRawTxHex
        : undefined;
    // Only a definitive 404 falls back; provider failures (429, 5xx, network) propagate.
    const unseen = (error: unknown) => stored !== undefined && error instanceof ChainNotFound;
    let fromChain = true;
    const status = await ledger.status(vault.funding.txid).catch((error) => {
      if (!unseen(error)) throw error;
      fromChain = false;
      return { confirmed: false, confirmations: 0 };
    });
    let current = row;
    // The fallback never changes the vault's durable status.
    if (vault.status !== "spent" && fromChain) {
      const next = status.confirmed ? "confirmed" : "submitted";
      if (next !== vault.status) {
        vault.status = next;
        current = { ...row, vault, version: row.version + 1 };
        await store.put(current, row.version);
      }
    }
    const strayPayments = await flagStrayPayments(store, ledger, current);
    // Not asked for when the chain API just answered that it doesn't know the transaction.
    let previousTxHex = !fromChain ? undefined : await ledger.raw(vault.funding.txid).then((x) => x.raw, (error) => {
      if (!unseen(error)) throw error;
      return undefined;
    });
    if (previousTxHex === undefined) {
      const exported = await exportFunding(store, c.get("owner"), vault.id, stored);
      if (!exported) throw new ChainError("Funding intent changed during export. Refresh the vault.", "state_conflict");
      previousTxHex = exported.fundingRawTxHex as string;
    }
    return c.json({
      vault,
      status,
      strayPayments,
      ...(stored ? { submission: row.fundingSubmission } : {}),
      previousTxHex,
    });
  });
  app.get("/api/jobs", async (c) =>
    c.json({
      jobs: (await store.list(`OWNER#${c.get("owner")}`, "JOB#")).map(
        (r) => r.job,
      ),
    }),
  );
  app.get("/api/jobs/:id/solved-result", async (c) => {
    c.header("Cache-Control", "no-store");
    const row = await store.get(
      `OWNER#${c.get("owner")}`,
      `JOB#${c.req.param("id")}`,
    );
    if (!row) return apiError(c, 404, "job_not_found", "Job not found");
    const job = row.job as Job;
    if (job.owner !== c.get("owner"))
      return apiError(c, 404, "job_not_found", "Job not found");
    if (supervisedServiceJob(job))
      return apiError(
        c,
        409,
        "job_unsupported",
        "Supervised jobs are not delivered by the coordinator result.",
      );
    try {
      return c.json(coordinatorPublicSolvedResult(job));
    } catch {
      return apiError(
        c,
        404,
        "solved_result_unavailable",
        "Solved result is not available.",
      );
    }
  });
  app.post("/api/jobs", async (c) => {
    const manifest = lowercaseOutpoints(
      withdrawalSchema.parse(await jsonBody(c)),
    );
    if (!enabled)
      return apiError(
        c,
        503,
        "operations_disabled",
        `${NETWORK_ID} withdrawals are disabled pending validation and operator configuration.`,
      );
    const { allowlist, maxActiveJobs, maxGpuSeconds } = limits();
    // Before the idempotent replay too: a replay can restart the workflow.
    if (allowlist?.has(c.get("owner")) === false) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    const owner = c.get("owner"),
      pk = `OWNER#${owner}`,
      id = manifest.idempotencyKey,
      sk = `JOB#${id}`;
    const existing = await store.get(pk, sk);
    if (existing) {
      if ((existing.job as Job).manifestHash !== hash(JSON.stringify(manifest)))
        return apiError(
          c,
          409,
          "idempotency_conflict",
          "Idempotency key already belongs to another withdrawal.",
        );
      const storedJob = existing.job as Job;
      if (storedJob.status === "queued") {
        // Existing paid IDs, single or per parallel chunk, still need polling.
        let runnable =
          Boolean(storedJob.runpodId) ||
          Boolean(storedJob.parallelSlots?.some((s) => s.runpodId));
        if (!runnable && storedJob.solver) {
          try { deployedSolver(storedJob.solver.descriptor.id); runnable = true; } catch {}
        }
        if (runnable) await startWorkflow(storedJob);
      }
      return c.json({ job: existing.job });
    }
    // A request that arrives after its cancellation. One that races it fails on the id row below.
    if ((await store.get(pk, `JOBID#${id}`))?.cancelledAt)
      return apiError(
        c,
        409,
        "withdrawal_cancelled",
        "This withdrawal was cancelled before it was created. No withdrawal was reserved.",
      );
    // A new withdrawal reserves the deposit for good, so an owner can require their wallet's say.
    const signed = await checkWithdrawalSignature(c, store, appOrigin, owner, manifest);
    if ("refusal" in signed) return signed.refusal;
    const vault = await store.get(pk, `VAULT#${manifest.vaultId}`);
    if (!vault) return apiError(c, 404, "vault_not_found", "Vault not found");
    const v = vault.vault as PublicVault;
    if (v.network !== NETWORK_ID)
      return apiError(
        c,
        409,
        "network_mismatch",
        "Vault belongs to a different Bitcoin network.",
      );
    if (v.status !== "confirmed")
      return apiError(
        c,
        409,
        "vault_not_confirmed",
        "Vault funding is not confirmed.",
      );
    if (
      !v.funding ||
      (["txid", "vout", "value"] as const).some(
        (field) => v.funding![field] !== manifest.funding[field],
      )
    )
      return apiError(
        c,
        409,
        "withdrawal_invalid",
        "Funding outpoint does not match this vault.",
      );
    // An address that doesn't decode for this network has no script: the same 400, before
    // any reservation or chain read.
    let destinationScript: string | undefined;
    try {
      destinationScript = hex.encode(outputScript(manifest.destination));
    } catch {}
    if (destinationScript !== manifest.outputScript)
      return apiError(
        c,
        400,
        "withdrawal_invalid",
        "Destination script mismatch.",
      );
    if (BigInt(manifest.outputValue) <= 0n || BigInt(manifest.fee) <= 0n)
      return apiError(
        c,
        400,
        "withdrawal_invalid",
        "Output and fee must be positive.",
      );
    if (v.config !== "PQB")
      return apiError(
        c,
        503,
        "solver_not_served",
        "This deployment serves PQB vaults only: no solver here searches a Config A withdrawal. No withdrawal was reserved.",
      );
    if (helperIsFunding(manifest))
      return apiError(
        c,
        400,
        "withdrawal_invalid",
        "The helper input is the vault outpoint.",
      );
    if (
      withdrawalInputValue(manifest) !==
      BigInt(manifest.outputValue) + BigInt(manifest.fee)
    )
      return apiError(
        c,
        400,
        "withdrawal_invalid",
        "Transaction amounts do not balance.",
      );
    let selectedSolver: ReturnType<typeof deployedSolver>;
    try {
      selectedSolver = deployedSolver(manifest.solverReleaseId);
      const configuration = assertVaultConfiguration(v);
      if (!solverServesVault(selectedSolver, configuration))
        throw new Error("SolverVaultProtocolMismatch");
    }
    catch {
      return apiError(
        c,
        503,
        "solver_not_served",
        "The requested solver is not served by this deployment. No withdrawal was reserved.",
      );
    }
    // The fee is fixed for good once the deposit is reserved, so refuse one no miner would take, or one
    // above the clients' 1,000 sat/vB ceiling, before anything is written. The rate is the fee over the
    // largest size the transaction can have, as the SDK computes it.
    let nested: boolean | null = null;
    try {
      if (manifest.helper) nested = nestedPaymentAddress(owner);
    } catch {
      return apiError(c, 400, "withdrawal_invalid", "A helper input must come from a P2WPKH or nested SegWit address. No withdrawal was reserved.");
    }
    const vsize = withdrawalVsize(nested, manifest.outputScript.length / 2, vaultScriptSigBound(v.config, v.publicStateJson));
    const milliSatPerVb = (BigInt(manifest.fee) * 1000n) / BigInt(vsize);
    if (milliSatPerVb > MAX_FEE_RATE)
      return apiError(c, 400, "withdrawal_invalid", "The fee rate is above 1,000 sat/vB. No withdrawal was reserved.");
    let floor: number;
    try {
      floor = minerMinimumRate(await miner.rates());
    } catch {
      return apiError(c, 503, "miner_rate_unavailable",
        "Live miner fee quote is temporarily unavailable, so the fee can't be checked. No withdrawal was reserved.");
    }
    if (belowMinerFloor(milliSatPerVb, floor))
      return apiError(c, 400, "withdrawal_invalid",
        `The fee rate is below the miner's current minimum of ${floor} sat/vB. No withdrawal was reserved.`);
    await ledger.unspent(manifest.funding, v.scriptHex);
    if (manifest.helper)
      await ledger.unspent(manifest.helper, hex.encode(outputScript(owner)));
    const now = new Date().toISOString();
    const job: Job = {
      id,
      owner,
      vaultId: manifest.vaultId,
      manifest,
      manifestHash: hash(JSON.stringify(manifest)),
      solver: pinSolver(v, selectedSolver.id),
      createdAt: now,
      updatedAt: now,
      status: "queued",
      phase: { status: "queued" },
      stage: "pinning",
      attempt: 0,
      computeSeconds: 0,
      gpuBudgetReservedSeconds: 0,
      revision: 0,
    };
    // Owner limits only add refusals, and a refusal writes and starts nothing.
    const slot =
      maxActiveJobs === null
        ? undefined
        : await claimWithdrawalSlot(store, owner, id, maxActiveJobs, 0);
    if (maxActiveJobs !== null && !slot) return apiError(c, 429, "owner_active_withdrawal_limit", activeWithdrawalLimitMessage(maxActiveJobs));
    // Its first paid submission would pause at once, with its inputs already reserved to it.
    const budget = await OwnerGpuBudget.open(store, owner, maxGpuSeconds);
    if (budget?.exceeds(job, nextGpuReservation(job)))
      return apiError(
        c,
        429,
        "owner_gpu_budget_reached",
        "This wallet has used its GPU-time budget on this deployment. No withdrawal was reserved.",
      );
    await store.atomicPut([
      { row: { pk, sk, version: 0, job } },
      // Create-only, like the cancellation's: an id is either this job's or cancelled, never both.
      { row: { pk, sk: `JOBID#${id}`, version: 0 } },
      ...(slot ? [slot] : []),
      // A charge by another withdrawal after the check above fails this creation instead.
      ...(budget ? [budget.creationFence()] : []),
      // Turning on signed withdrawals after the check above fails this creation instead.
      signed.fence,
      ...(await canonicalReservationWrites(
        store,
        withdrawalInputs(manifest).map((point) => ({
          owner,
          jobId: id,
          txid: point.txid,
          vout: point.vout,
        })),
      )),
    ]);
    await startWorkflow(job);
    return c.json({ job }, 201);
  });
  // Open whatever the switches and limits say: it only ever prevents a job.
  app.post("/api/jobs/:id/cancel", async (c) => {
    const pk = `OWNER#${c.get("owner")}`,
      id = withdrawalIdParam.parse(c.req.param("id")),
      sk = `JOBID#${id}`;
    const taken = await store.get(pk, sk);
    // A job created before ids had their own row has only the job row.
    if ((taken && !taken.cancelledAt) || (await store.get(pk, `JOB#${id}`)))
      return apiError(
        c,
        409,
        "withdrawal_exists",
        "This withdrawal already exists, so it can't be cancelled.",
      );
    // Kept for good: the creation request may still arrive at any time.
    if (!taken) await store.put({ pk, sk, version: 0, cancelledAt: new Date().toISOString() });
    return c.json({ id, cancelled: true });
  });
  app.post("/api/jobs/:id/submit", async (c) => {
    if (!(dependencies.exactSubmit ?? exactSubmitEnabled()))
      return apiError(
        c,
        503,
        "submit_disabled",
        `${NETWORK_ID} withdrawals are disabled.`,
      );
    const body = submitRequest.parse(await jsonBody(c));
    const result = await submitExact(
      c.get("owner"),
      c.req.param("id"),
      body.rawTxHex,
      {
        store,
        chain: ledger,
        miner,
        consensus: dependencies.consensus ?? new CoreConsensus(),
        enabled: dependencies.exactSubmit ?? exactSubmitEnabled(),
      },
    );
    return c.json(result);
  });
  app.post("/api/jobs/:id/pause", async (c) => {
    const pk = `OWNER#${c.get("owner")}`,
      sk = `JOB#${c.req.param("id")}`;
    const r = await store.get(pk, sk);
    if (!r) return apiError(c, 404, "job_not_found", "Job not found");
    const job = r.job as Job;
    if (supervisedServiceJob(job))
      return apiError(
        c,
        409,
        "job_unsupported",
        "Supervised jobs are not controlled by this route.",
      );
    if (!canPause(job))
      return apiError(
        c,
        409,
        "job_state_invalid",
        "This job cannot be paused.",
      );
    const unknownPost = job.parallelSlots
      ? job.parallelSlots.some((s) => !s.runpodId)
      : !job.runpodId;
    applyWithdrawal(job, { type: "owner_pause", unknownNow: job.status === "searching" && unknownPost });
    job.updatedAt = new Date().toISOString();
    await store.put({ ...r, version: r.version + 1, job }, r.version);
    return c.json({ job });
  });
  app.post("/api/jobs/:id/resume", async (c) => {
    if (!enabled)
      return apiError(
        c,
        503,
        "operations_disabled",
        `${NETWORK_ID} withdrawals are disabled.`,
      );
    // No budget check: resume may only poll paid work. It does re-claim the slot pausing freed.
    if (!allowlisted(c.get("owner"))) return apiError(c, 403, "owner_not_allowlisted", "This wallet is not on this deployment's allowlist.");
    const { maxActiveJobs } = limits();
    const pk = `OWNER#${c.get("owner")}`,
      sk = `JOB#${c.req.param("id")}`,
      row = await store.get(pk, sk);
    if (!row) return apiError(c, 404, "job_not_found", "Job not found");
    const job = row.job as Job;
    if (supervisedServiceJob(job))
      return apiError(
        c,
        409,
        "job_unsupported",
        "Supervised jobs are not controlled by this route.",
      );
    if (job.status !== "paused")
      return apiError(
        c,
        409,
        "job_state_invalid",
        "Only a paused job can be resumed.",
      );
    const refusal = resumeRefusal(job, { retiredWork: retiredProviderWork(job) });
    if (refusal === "reconcile_required")
      return apiError(
        c,
        409,
        "reconcile_required",
        "Reconcile the unknown compute provider submission before retrying.",
      );
    if (refusal === "operator_review_required")
      return apiError(
        c,
        409,
        "operator_review_required",
        "This failure needs operator review.",
      );
    // In the same transaction as the resume write; a refusal writes and starts nothing.
    const slot =
      maxActiveJobs === null
        ? undefined
        : await claimWithdrawalSlot(store, c.get("owner"), job.id, maxActiveJobs, row.version + 1);
    if (maxActiveJobs !== null && !slot) return apiError(c, 429, "owner_active_withdrawal_limit", activeWithdrawalLimitMessage(maxActiveJobs));
    applyWithdrawal(job, { type: "resume" });
    job.revision++;
    job.updatedAt = new Date().toISOString();
    const resumed = { ...row, job, version: row.version + 1 };
    if (slot) await store.atomicPut([{ row: resumed, expected: row.version }, slot]);
    else await store.put(resumed, row.version);
    await startWorkflow(job);
    return c.json({ job }, 202);
  });
  app.get("/api/jobs/:id/status", async (c) => {
    const pk = `OWNER#${c.get("owner")}`,
      sk = `JOB#${c.req.param("id")}`,
      row = await store.get(pk, sk);
    if (!row) return apiError(c, 404, "job_not_found", "Job not found");
    const job = row.job as Job;
    if (supervisedServiceJob(job))
      return apiError(
        c,
        409,
        "job_unsupported",
        "Supervised jobs are not controlled by this route.",
      );
    if (!job.txid) return c.json({ job });
    const intent = await store.get(pk, `TX#${job.txid}`);
    if (!intent)
      return apiError(
        c,
        404,
        "intent_not_found",
        "Transaction intent not found",
      );
    if (intent.kind === "exact-withdrawal" && intent.jobId !== job.id)
      return apiError(
        c,
        409,
        "intent_conflict",
        "Transaction intent belongs to a different job",
      );
    const observation =
      intent.kind === "exact-withdrawal"
        ? await observeWithdrawal(intent, ledger, miner)
        : undefined;
    if (observation?.chainUnavailable) {
      await store.put(
        {
          ...intent,
          version: intent.version + 1,
          checkedAt: new Date().toISOString(),
        },
        intent.version,
      );
      return c.json({
        job,
        status: null,
        submissionStatus: observation.status,
        alert: observation.alert,
        includedTxid: observation.includedTxid,
        chainUnavailable: true,
        retrySafe: false,
      });
    }
    if (observation && observation.status !== "confirmed") {
      await store.put(
        {
          ...intent,
          version: intent.version + 1,
          status: observation.status,
          alert: observation.alert ?? null,
          checkedAt: new Date().toISOString(),
        },
        intent.version,
      );
      if (applyWithdrawal(job, { type: "demote_confirmed" }))
        await store.put({ ...row, job, version: row.version + 1 }, row.version);
      return c.json({
        job,
        status: observation.chain,
        submissionStatus: observation.status,
        alert: observation.alert,
        retrySafe: false,
      });
    }
    const status = observation?.chain ?? (await ledger.status(job.txid));
    const includedTxid = status.confirmed
      ? "txid" in status && typeof status.txid === "string"
        ? status.txid
        : job.txid
      : undefined;
    const vaultRow = await store.get(pk, `VAULT#${job.vaultId}`);
    if (!vaultRow)
      return apiError(c, 404, "vault_not_found", "Vault not found");
    const vault = vaultRow.vault as PublicVault;
    applyWithdrawal(job, { type: status.confirmed ? "confirmed" : "submitted" });
    vault.status = status.confirmed ? "spent" : "confirmed";
    job.updatedAt = new Date().toISOString();
    await store.atomicPut([
      { row: { ...row, job, version: row.version + 1 }, expected: row.version },
      {
        row: { ...vaultRow, vault, version: vaultRow.version + 1 },
        expected: vaultRow.version,
      },
    ]);
    // Keep job.txid bound to the durable original intent even when the mined
    // legacy scriptSig has a different transaction identifier.
    return c.json({ job, status, includedTxid });
  });
  dependencies.installAuthenticatedJobRoutes?.(app);
  return app;
}
export const app = createApp(defaultStore, { versionedAlias: true });
