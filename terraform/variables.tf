variable "project" {
  description = "The Google Cloud project the stack runs in. Every resource and IAM binding is in this project; the deploy service account can act in no other."
  type        = string
  default     = "qsb-app"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project))
    error_message = "Use a Google Cloud project ID such as qsb-app."
  }
}
variable "region" {
  description = "Deploy region, set explicitly in every tfvars. QSB runs only in europe-west2 (organisation requirement), and check-single-pipeline.py --deploy refuses any other. Moving region is a new stack, never an in-place change."
  type        = string
  default     = "europe-west2"
  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]$", var.region))
    error_message = "Use a Google Cloud region name such as europe-west2."
  }
}
variable "domain" {
  description = "The app's host name, such as qsb.example.org. The load balancer's Google-managed certificate covers it, the API names https://<domain> as the app's origin (sign-in challenge and CORS), and its DNS A record must point at the web_ip output."
  type        = string
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.domain))
    error_message = "Use a lowercase host name such as qsb.example.org, without scheme, port or path."
  }
}
variable "dns_zone" {
  description = "Name of the human-created Cloud DNS managed zone that holds domain, the zone the domain is registered with through Cloud Domains. Terraform reads it and owns only the domain's A and AAAA records."
  type        = string
  default     = "qsbvault-app"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,62}$", var.dns_zone))
    error_message = "Use a Cloud DNS managed zone name such as qsbvault-app."
  }
}
variable "app_image" {
  description = "The runtime image the three Cloud Run services run, by digest, as .github/workflows/deploy.yml pushed it to this project's qsb repository: europe-west2-docker.pkg.dev/<project>/qsb/app@sha256:<64 hex>. data.tf requires it to carry a tag naming source_commit."
  type        = string
  validation {
    condition     = can(regex("^[a-z0-9-]+-docker\\.pkg\\.dev/[a-z][a-z0-9-]{4,28}[a-z0-9]/qsb/app@sha256:[a-f0-9]{64}$", var.app_image))
    error_message = "Use <region>-docker.pkg.dev/<project>/qsb/app@sha256:<64 hex>: a digest, never a tag."
  }
}
variable "source_commit" {
  description = "Full clean Git commit used by scripts/build.mjs; commit and push it before applying."
  type        = string
  validation {
    condition     = can(regex("^[a-f0-9]{40}$", var.source_commit))
    error_message = "Supply a full 40-character commit SHA."
  }
}
variable "network" {
  description = "Required network identity baked into this stack: mainnet, the only network QSB runs on. No default, so every tfvars names it. This does not enable transactions."
  type        = string
  validation {
    condition     = var.network == "mainnet"
    error_message = "Set network to mainnet."
  }
}
variable "runpod_endpoint_id" {
  description = "ID of the Runpod serverless endpoint the coordinator submits GPU searches to. An operator creates the endpoint; Terraform creates nothing at Runpod. Set it with runpod_api_key_secret, grinder_image and grinder_commit, or leave all four empty: without them the stack serves no solver release and refuses new withdrawals."
  type        = string
  default     = ""
  validation {
    condition     = var.runpod_endpoint_id == "" || can(regex(local.grinder_identifiers.endpointIdPattern, var.runpod_endpoint_id))
    error_message = "Use the endpoint's ID (lowercase letters and digits), not its name or URL."
  }
}
variable "runpod_api_key_secret" {
  description = "ID of the existing Secret Manager secret qsb-runpod in this project, created by an administrator with its replica in this stack's region only and holding the Runpod API key as its latest version. It can be read by the coordinator service, when it calls Runpod; by the operators, for reconciliation; by the project owners; and by anyone who can deploy runtime code to the coordinator. Terraform only references it: the value never enters state or plans."
  type        = string
  default     = ""
  validation {
    condition     = contains(["", "qsb-runpod"], var.runpod_api_key_secret)
    error_message = "Use the secret ID qsb-runpod, or leave it empty."
  }
}
variable "grinder_image" {
  description = "The grinder worker image the Runpod endpoint runs, by digest, as .github/workflows/grinder-image.yml pushed it. Before every paid submission the coordinator requires the endpoint's own image, as Runpod's endpoint API reports it, to be exactly this one."
  type        = string
  default     = ""
  validation {
    condition     = var.grinder_image == "" || can(regex(local.grinder_identifiers.grinderImagePattern, var.grinder_image))
    error_message = "Use ghcr.io/starknet-innovation/qsb-app-grinder@sha256:<64 hex>: a digest, never a tag."
  }
}
variable "grinder_commit" {
  description = "The pqb commit grinder_image was built from: its io.starknet-innovation.qsb.pqb-commit label, also in the image workflow's job summary. It must equal the commit src/pqb-core/provenance.json pins; the coordinator receives it as QSB_GRINDER_COMMIT and submits nothing unless it equals the served release's grinder commit."
  type        = string
  default     = ""
  validation {
    condition     = var.grinder_commit == "" || var.grinder_commit == local.pqb_commit
    error_message = "Use the pqb commit src/pqb-core/provenance.json pins, which the grinder image must have been built from, or leave it empty."
  }
}
variable "max_instances" {
  description = "Most instances of the API and of the coordinator service, each serving one request at a time, so at most this many requests run at once on each. 0 freezes the stack: every service, the webhook dispatcher too, is scaled manually to zero instances, so nothing reads or writes the records database."
  type        = number
  default     = 2
  validation {
    condition     = var.max_instances >= 0 && var.max_instances <= 10 && floor(var.max_instances) == var.max_instances
    error_message = "Use an integer from 0 (frozen) to 10."
  }
}
variable "alert_notification_channels" {
  description = "Optional existing Cloud Monitoring notification channels (projects/<project>/notificationChannels/<id>) for failure alerts. Empty creates the alert policies without notifications."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for c in var.alert_notification_channels : can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/notificationChannels/[0-9]+$", c))])
    error_message = "Use notification channel resource names: projects/<project>/notificationChannels/<id>."
  }
}
variable "operator_members" {
  description = "Exactly the people (user:<email>) or groups (group:<email>) who reconcile withdrawals by hand: they may read, query and write records and delete a refused workflow claim, restart the withdrawal workflow, read logs and, with a GPU provider configured, read the Runpod key. No service account, domain or public member; the organisation enforces 2-step verification at sign-in."
  type        = set(string)
  nullable    = false
  validation {
    condition     = length(var.operator_members) > 0 && alltrue([for m in var.operator_members : can(regex("^(user|group):[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[a-z]{2,63}$", m))])
    error_message = "Supply at least one user:<email> or group:<email>; service accounts, domains and public members are not accepted."
  }
}
variable "exact_submit_enabled" {
  description = "Miner submission switch: relaying deposits and submitting withdrawals, each also needing mainnet_enabled. Changing it needs the user's explicit approval (AGENTS.md). Does not enable wallet creation or search."
  type        = bool
  default     = false
}
variable "api_keys_enabled" {
  description = "Scoped API keys (#85) for the API service only. Keep false until the maintainer explicitly approves third-party access. Does not enable mainnet, deposits, withdrawals or submission."
  type        = bool
  default     = false
}
variable "webhook_dispatcher_enabled" {
  description = "Scheduled webhook dispatcher: a private Cloud Run service and a Cloud Scheduler job that calls it every 5 minutes, each with its own service account (webhooks.tf); the due-delivery index it queries exists either way. It sends queued webhook retries that would otherwise wait for the owner's next API request or coordinator tick. Does not enable mainnet, deposits, withdrawals or submission."
  type        = bool
  default     = false
}
variable "slipstream_secret" {
  description = "Optional ID of the existing Secret Manager secret qsb-slipstream in this project, created by an administrator with its replica in this stack's region only and holding a JSON object with client_code (MARA's client code, added to the body of transaction submissions only), authorization (sent as the Authorization header) or both. Both go to MARA Slipstream only. Empty sends no credential. Terraform only references it: the value never enters state or plans."
  type        = string
  default     = ""
  validation {
    condition     = contains(["", "qsb-slipstream"], var.slipstream_secret)
    error_message = "Use the secret ID qsb-slipstream, or leave it empty."
  }
}
variable "service_fee_enabled" {
  description = "Offer the optional USD 200 service fee. Needs the administrator-created Cloud KMS key qsb/service-fee (ops/service-fee-key) in this project and region: Terraform reads its public key at plan time and gives the API only that, from which it derives the fee's P2WPKH address. No service account in this stack may sign with the key, and data.tf refuses a key policy that lets anyone but service_fee_signers sign. False offers no fee."
  type        = bool
  default     = false
}
variable "service_fee_signers" {
  description = "With service_fee_enabled, exactly the users (user:<email>) ops/service-fee-key named as signers of the fee key. The plan reads the key's IAM policy and refuses any other signer."
  type        = set(string)
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for m in var.service_fee_signers : can(regex("^user:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[a-z]{2,63}$", m))])
    error_message = "List signers as user:<email>; groups, service accounts and public members are not accepted."
  }
}
variable "mainnet_enabled" {
  description = "Enable mainnet funding/search routes and coordinator. Changing it needs the user's explicit approval (AGENTS.md); miner submission has a separate switch, exact_submit_enabled."
  type        = bool
  default     = false
}
variable "owner_allowlist" {
  description = "Partner-phase owner allowlist (QSB_OWNER_ALLOWLIST) for the API and coordinator. Empty allows every signed-in owner, as today. When set, only these Bitcoin addresses may register vaults, deposit, or create or resume withdrawals, and the coordinator pauses other owners' withdrawals. Keep it to a short partner list."
  type        = set(string)
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for address in var.owner_allowlist : can(regex("^[A-Za-z0-9]{14,100}$", address))])
    error_message = "List Bitcoin addresses exactly as the wallet signs in with them."
  }
  validation {
    condition     = length(join(",", var.owner_allowlist)) <= 2500
    error_message = "The allowlist must stay within 2500 characters, joined with commas."
  }
}
variable "owner_max_active_jobs" {
  description = "Most withdrawals one owner may have queued or searching at once (QSB_OWNER_MAX_ACTIVE_JOBS); pausing frees a slot and resume claims one. Null: no limit. The reconcile CLI must be given the same value, or off."
  type        = number
  default     = null
  validation {
    condition     = var.owner_max_active_jobs == null ? true : var.owner_max_active_jobs >= 1 && var.owner_max_active_jobs <= 9007199254740991 && floor(var.owner_max_active_jobs) == var.owner_max_active_jobs
    error_message = "Use a positive integer up to 9007199254740991, or null for no limit."
  }
}
variable "owner_max_gpu_seconds_per_day" {
  description = "GPU seconds one owner's withdrawals may reserve in one UTC day, never refunded (QSB_OWNER_MAX_GPU_SECONDS_PER_DAY). Keep it below deployment_max_gpu_seconds_per_day. It only adds to the per-withdrawal USD cap in server/gpu-spend.json, and must cover at least one submission's reservation: a worker start-up, the execution timeout and the idle wait. Null: no owner budget."
  type        = number
  default     = null
  validation {
    condition     = var.owner_max_gpu_seconds_per_day == null ? true : var.owner_max_gpu_seconds_per_day >= local.submission_reservation_seconds && var.owner_max_gpu_seconds_per_day <= 9007199254740991 && floor(var.owner_max_gpu_seconds_per_day) == var.owner_max_gpu_seconds_per_day
    error_message = "Use an integer number of seconds of at least one submission's reservation (maxInitSeconds + executionTimeoutMs / 1000 + maxIdleSeconds in server/gpu-spend.json), or null for no owner budget."
  }
}
variable "deployment_max_gpu_seconds_per_day" {
  description = "GPU seconds all withdrawals together may reserve in one UTC day (QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY, coordinator only). Once a day's reservations can't cover another submission, new paid submissions wait for the next day; running work is untouched. It only adds to the per-withdrawal and per-owner limits, and must cover at least one submission's reservation. The default, 1,000,000 seconds (about 278 GPU hours), is a recommendation to review. Null: no daily cap."
  type        = number
  default     = 1000000
  validation {
    condition     = var.deployment_max_gpu_seconds_per_day == null ? true : var.deployment_max_gpu_seconds_per_day >= local.submission_reservation_seconds && var.deployment_max_gpu_seconds_per_day <= 9007199254740991 && floor(var.deployment_max_gpu_seconds_per_day) == var.deployment_max_gpu_seconds_per_day
    error_message = "Use an integer number of seconds of at least one submission's reservation, or null for no daily cap."
  }
}
variable "build_manifest_path" {
  type        = string
  default     = null
  description = "Optional build manifest path; artifact hashes are always checked against this module's .build directory."
}
