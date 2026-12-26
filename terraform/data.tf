locals {
  artifacts     = "${path.module}/.build"
  build         = jsondecode(file("${local.artifacts}/manifest.json"))
  checked_build = var.build_manifest_path != null ? jsondecode(file(var.build_manifest_path)) : local.build
  # The withdrawal workflow's resource name (workflow.tf), which the API starts executions of.
  workflow_name = "projects/${var.project}/locations/${var.region}/workflows/qsb-withdrawal"
  # The GPU provider's four settings, counted only: all of them configure the provider, none leaves it off
  # (terraform_data.release refuses anything between). check-single-pipeline.py keeps this the list's only use.
  runpod_bindings = compact([var.runpod_endpoint_id, var.runpod_api_key_secret, var.grinder_image, var.grinder_commit])
  compute         = length(local.runpod_bindings) == 4
  gpu_spend       = jsondecode(file("${path.module}/../server/gpu-spend.json"))
  handler_budgets = jsondecode(file("${path.module}/../server/handler-budgets.json"))
  # The endpoint-ID and image patterns and the release-ID prefix, shared with the registry and plan checks.
  grinder_identifiers = jsondecode(file("${path.module}/../server/grinder-identifiers.json"))
  pqb_commit          = jsondecode(file("${path.module}/../src/pqb-core/provenance.json")).commit
  grinder_contract    = sha256(jsonencode(jsondecode(file("${path.module}/../contracts/pqb-grinder-v1.json"))))
  # The one servable release binds the upstream commit and canonical search contract digest.
  # The build must record it (terraform_data.release), and the stack serves it only when a GPU provider is
  # configured: an empty ID refuses new withdrawals.
  grinder_release_id = "${local.grinder_identifiers.releaseIdPrefix}${sha256(jsonencode([local.pqb_commit, local.grinder_contract]))}"
  solver_release_id  = local.compute ? local.grinder_release_id : ""
  # One paid submission's reservation, as server/gpu-spend.ts derives it: a worker start-up, the
  # execution timeout and the worker's idle wait after it.
  submission_reservation_seconds = local.gpu_spend.maxInitSeconds + ceil(local.gpu_spend.executionTimeoutMs / 1000) + local.gpu_spend.maxIdleSeconds
  gpu_limit_env = {
    GPU_WORKERS_MAX          = tostring(local.gpu_spend.workersMax)
    GPU_WORKERS_MIN          = tostring(local.gpu_spend.workersMin)
    GPU_EXECUTION_TIMEOUT_MS = tostring(local.gpu_spend.executionTimeoutMs)
    GPU_MAX_IDLE_SECONDS     = tostring(local.gpu_spend.maxIdleSeconds)
    GPU_MAX_INIT_SECONDS     = tostring(local.gpu_spend.maxInitSeconds)
    MAX_JOB_USD              = tostring(local.gpu_spend.maxJobUsd)
    MIN_USD_PER_GPU_HOUR     = tostring(local.gpu_spend.minUsdPerGpuHour)
  }
  # The coordinator's daily cap across all withdrawals, when set (server/owner-limits.ts).
  deployment_gpu_env = var.deployment_max_gpu_seconds_per_day == null ? {} : { QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY = tostring(var.deployment_max_gpu_seconds_per_day) }
  # Unset switches add no keys, so a default plan leaves both environments as they were.
  owner_limit_env = merge(
    length(var.owner_allowlist) > 0 ? { QSB_OWNER_ALLOWLIST = join(",", sort(var.owner_allowlist)) } : {},
    var.owner_max_active_jobs == null ? {} : { QSB_OWNER_MAX_ACTIVE_JOBS = tostring(var.owner_max_active_jobs) },
    var.owner_max_gpu_seconds_per_day == null ? {} : { QSB_OWNER_MAX_GPU_SECONDS_PER_DAY = tostring(var.owner_max_gpu_seconds_per_day) },
  )
  # The Firestore custom roles and the predefined project roles a deploy may grant (policies/roles.json):
  # ops/github-gcp creates the custom roles from the same file and limits the deploy's project IAM grants to them.
  roles        = jsondecode(file("${path.module}/policies/roles.json"))
  records_role = { for name, role in local.roles.customRoles : name => "projects/${var.project}/roles/${name}" }
  # Where every service finds the records (server/store.ts).
  records_env = { GOOGLE_CLOUD_PROJECT = var.project, FIRESTORE_DATABASE = google_firestore_database.records.name, RECORDS_COLLECTION = "records" }
  mime = {
    html = "text/html; charset=utf-8", js = "application/javascript", mjs = "application/javascript",
    css  = "text/css", json = "application/json", svg = "image/svg+xml", wasm = "application/wasm",
    py   = "text/plain; charset=utf-8", zip = "application/zip", png = "image/png", ico = "image/x-icon", whl = "application/zip"
  }
}
resource "terraform_data" "release" {
  input = var.source_commit
  lifecycle {
    precondition {
      condition     = local.build.commit == var.source_commit && local.build.clean && local.build.network == var.network
      error_message = "Rebuild from the requested clean commit and matching network before deployment."
    }
    precondition {
      condition     = try(local.build.identities.solver.id == local.grinder_release_id && local.checked_build.commit == local.build.commit && local.checked_build.identities.solver == local.build.identities.solver, false)
      error_message = "Rebuild from this commit: the build must record the pinned grinder release; deployment identities must come from that build."
    }
    precondition {
      condition     = alltrue([for name, hash in local.build.files : filesha256("${local.artifacts}/${name}") == hash]) && toset(fileset("${local.artifacts}/frontend", "**")) == toset(local.build.frontend_files)
      error_message = "Build artifacts changed or frontend files were added/removed; rebuild."
    }
    precondition {
      condition     = contains([0, 4], length(local.runpod_bindings))
      error_message = "Supply the Runpod endpoint, its API key secret, the grinder image and its pqb commit together, or none of them."
    }
    precondition {
      condition     = startswith(var.app_image, "${var.region}-docker.pkg.dev/${var.project}/qsb/app@sha256:")
      error_message = "app_image must be in this project's qsb repository, in this stack's region."
    }
  }
}
# The runtime image, read by digest. The deploy workflow pushes it with a tag naming the commit it was built from,
# and the repository's tags are immutable (ops/github-gcp), so the tag can't since have moved to it.
data "google_artifact_registry_docker_image" "app" {
  location      = var.region
  repository_id = "qsb"
  image_name    = "app@${split("@", var.app_image)[1]}"
  lifecycle {
    postcondition {
      condition     = self.self_link == var.app_image && anytrue([for tag in coalesce(self.tags, []) : startswith(tag, var.source_commit)])
      error_message = "app_image must be the image the deploy workflow pushed for source_commit: a tag starting with that commit."
    }
  }
}
# The repository ops/github-gcp created. Tags must be immutable for the check above to mean anything.
data "google_artifact_registry_repository" "app" {
  location      = var.region
  repository_id = "qsb"
  lifecycle {
    postcondition {
      condition     = self.format == "DOCKER" && try(self.docker_config[0].immutable_tags, false)
      error_message = "The qsb repository must be a Docker repository with immutable tags (ops/github-gcp)."
    }
  }
}
# The Firestore custom roles ops/github-gcp created from policies/roles.json. A role whose permissions differ from
# the reviewed file would grant something unreviewed.
data "google_iam_role" "records" {
  for_each = local.records_role
  name     = each.value
  lifecycle {
    postcondition {
      condition     = toset(self.included_permissions) == toset(local.roles.customRoles[each.key].permissions)
      error_message = "A records custom role differs from terraform/policies/roles.json; re-run ops/github-gcp."
    }
  }
}
resource "google_firestore_database" "records" {
  name                              = "(default)"
  location_id                       = var.region
  type                              = "FIRESTORE_NATIVE"
  concurrency_mode                  = "PESSIMISTIC"
  app_engine_integration_mode       = "DISABLED"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_ENABLED"
  delete_protection_state           = "DELETE_PROTECTION_ENABLED"
  deletion_policy                   = "ABANDON"
  depends_on                        = [google_project_service.required]
  lifecycle { prevent_destroy = true }
}
# Rows with expiresAt carry it as the Timestamp expireAt (server/store.ts); Firestore deletes them once it passes,
# and reads already treat them as absent. Not indexed: nothing queries it.
resource "google_firestore_field" "expire_at" {
  database   = google_firestore_database.records.name
  collection = "records"
  field      = "expireAt"
  ttl_config {}
  index_config {}
}
# body is the whole row as a JSON string (server/store.ts): large, and never queried, so it isn't indexed.
resource "google_firestore_field" "body" {
  database   = google_firestore_database.records.name
  collection = "records"
  field      = "body"
  index_config {}
}
# The composite indexes the store's queries need: a partition's rows by sort key, a sort key across partitions,
# and the due-delivery query the webhook dispatcher runs (server/webhooks.ts), whatever webhook_dispatcher_enabled.
resource "google_firestore_index" "records" {
  for_each = {
    pk_sk       = ["pk", "sk"]
    sk_pk       = ["sk", "pk"]
    webhook_due = ["webhookQueue", "webhookDueAt"]
  }
  database    = google_firestore_database.records.name
  collection  = "records"
  query_scope = "COLLECTION"
  dynamic "fields" {
    for_each = each.value
    content {
      field_path = fields.value
      order      = "ASCENDING"
    }
  }
}
# The administrator-created secrets (ops/github-gcp). Terraform reads their metadata only, never a version.
# Each must be replicated in this stack's region only.
data "google_secret_manager_secret" "runpod" {
  count     = local.compute ? 1 : 0
  secret_id = var.runpod_api_key_secret
  lifecycle {
    postcondition {
      condition     = try(length(self.replication[0].auto) == 0 && length(self.replication[0].user_managed[0].replicas) == 1 && self.replication[0].user_managed[0].replicas[0].location == var.region, false)
      error_message = "qsb-runpod must be replicated in this stack's region only."
    }
  }
}
data "google_secret_manager_secret" "slipstream" {
  count     = var.slipstream_secret == "" ? 0 : 1
  secret_id = var.slipstream_secret
  lifecycle {
    postcondition {
      condition     = try(length(self.replication[0].auto) == 0 && length(self.replication[0].user_managed[0].replicas) == 1 && self.replication[0].user_managed[0].replicas[0].location == var.region, false)
      error_message = "qsb-slipstream must be replicated in this stack's region only."
    }
  }
}
# The optional service fee's key, created by an administrator (ops/service-fee-key). Only its public key is read,
# at plan time; the API derives the fee address from it and holds no Cloud KMS permission.
data "google_kms_crypto_key" "service_fee" {
  count    = var.service_fee_enabled ? 1 : 0
  name     = "service-fee"
  key_ring = "projects/${var.project}/locations/${var.region}/keyRings/qsb"
  lifecycle {
    postcondition {
      condition     = self.purpose == "ASYMMETRIC_SIGN" && try(self.version_template[0].algorithm == "EC_SIGN_SECP256K1_SHA256" && self.version_template[0].protection_level == "HSM", false)
      error_message = "qsb/service-fee must be an ASYMMETRIC_SIGN EC_SIGN_SECP256K1_SHA256 HSM key in this stack's project and region."
    }
  }
}
data "google_kms_crypto_key_version" "service_fee" {
  count      = var.service_fee_enabled ? 1 : 0
  crypto_key = data.google_kms_crypto_key.service_fee[0].id
  version    = 1
  lifecycle {
    postcondition {
      condition     = self.algorithm == "EC_SIGN_SECP256K1_SHA256" && self.protection_level == "HSM" && self.state == "ENABLED" && length(self.public_key) == 1
      error_message = "qsb/service-fee version 1 must be an enabled EC_SIGN_SECP256K1_SHA256 HSM key version."
    }
  }
}
# Who may sign with the fee key: only the named users, and no service account of this stack or any other.
data "google_kms_crypto_key_iam_policy" "service_fee" {
  count         = var.service_fee_enabled ? 1 : 0
  crypto_key_id = data.google_kms_crypto_key.service_fee[0].id
  lifecycle {
    postcondition {
      # The key's policy holds only the roles ops/service-fee-key grants (no custom or broader role), and the
      # signers are exactly service_fee_signers, unconditionally.
      condition = length(var.service_fee_signers) > 0 && alltrue([
        for binding in try(jsondecode(self.policy_data).bindings, []) :
        contains(["roles/cloudkms.signer", "roles/cloudkms.publicKeyViewer", "roles/cloudkms.viewer"], binding.role) &&
        (binding.role != "roles/cloudkms.signer" || !can(binding.condition))
        ]) && toset(flatten([
          for binding in try(jsondecode(self.policy_data).bindings, []) : binding.members if binding.role == "roles/cloudkms.signer"
      ])) == toset(var.service_fee_signers)
      error_message = "Only service_fee_signers may sign with qsb/service-fee, all of them, unconditionally, and the key holds no role but signer, publicKeyViewer and viewer."
    }
  }
}
locals {
  # The key's public key as base64 DER SubjectPublicKeyInfo, the form the API reads (server/service-fee.ts).
  service_fee_public_key = var.service_fee_enabled ? replace(replace(data.google_kms_crypto_key_version.service_fee[0].public_key[0].pem, "/-----(BEGIN|END) PUBLIC KEY-----/", ""), "/\\s+/", "") : ""
}

# Every setting the tfvars carry, as last applied. The tfvars live outside Git, so this is what the deploy's summary
# compares the plan with (terraform/scripts/github_deploy.py): a `shown` value is printed before and after; an
# `identifying` one only as how many values it has and whether they changed. source_commit, app_image and
# build_manifest_path aren't tfvars settings: the deploy sets the first two and the third is for tests. project and
# region aren't recorded either: terraform_data.region_pin refuses a change to them. This record depends on
# every other resource, so an apply that fails part-way leaves the earlier record and the next plan still shows the
# settings as changing.
resource "terraform_data" "deploy_settings" {
  input = {
    shown = {
      network                            = var.network
      mainnet_enabled                    = var.mainnet_enabled
      exact_submit_enabled               = var.exact_submit_enabled
      api_keys_enabled                   = var.api_keys_enabled
      webhook_dispatcher_enabled         = var.webhook_dispatcher_enabled
      service_fee_enabled                = var.service_fee_enabled
      max_instances                      = var.max_instances
      owner_max_active_jobs              = var.owner_max_active_jobs
      owner_max_gpu_seconds_per_day      = var.owner_max_gpu_seconds_per_day
      deployment_max_gpu_seconds_per_day = var.deployment_max_gpu_seconds_per_day
      grinder_commit                     = var.grinder_commit
      runpod_api_key_secret              = var.runpod_api_key_secret
      slipstream_secret                  = var.slipstream_secret
    }
    identifying = {
      for name, values in {
        domain                      = [var.domain]
        dns_zone                    = [var.dns_zone]
        runpod_endpoint_id          = compact([var.runpod_endpoint_id])
        grinder_image               = compact([var.grinder_image])
        operator_members            = sort(tolist(var.operator_members))
        service_fee_signers         = sort(tolist(var.service_fee_signers))
        owner_allowlist             = sort(tolist(var.owner_allowlist))
        alert_notification_channels = var.alert_notification_channels
      } : name => { count = length(values), sha256 = sha256(jsonencode(values)) }
    }
  }
  depends_on = [
    google_service_account.runtime,
    google_project_iam_member.records,
    google_secret_manager_secret_iam_member.runpod_credential,
    google_secret_manager_secret_iam_member.miner_credential,
    google_project_iam_member.start,
    google_cloud_run_v2_service.app,
    terraform_data.release,
    google_firestore_database.records,
    google_firestore_field.expire_at,
    google_firestore_field.body,
    google_firestore_index.records,
    google_project_iam_member.operator,
    google_secret_manager_secret_iam_member.operator_runpod,
    google_project_iam_member.fee_signer_quota,
    terraform_data.region_pin,
    google_project_service.required,
    google_storage_bucket.web,
    google_storage_bucket_iam_member.web_public,
    google_storage_bucket_object.assets,
    google_storage_bucket_object.static,
    google_storage_bucket_object.index,
    google_compute_backend_bucket.web,
    google_compute_region_network_endpoint_group.api,
    google_compute_backend_service.api,
    google_compute_url_map.web,
    google_compute_managed_ssl_certificate.web,
    google_compute_ssl_policy.web,
    google_compute_target_https_proxy.web,
    google_compute_global_address.web,
    google_compute_global_forwarding_rule.web,
    google_dns_record_set.web,
    google_service_account.scheduler,
    google_cloud_run_v2_service_iam_member.webhooks_invoker,
    google_cloud_scheduler_job.webhooks,
    google_service_account.workflow,
    google_cloud_run_v2_service_iam_member.coordinator_invoker,
    google_project_iam_member.workflow_logs,
    google_workflows_workflow.withdrawal,
    google_monitoring_alert_policy.service_errors,
    google_monitoring_alert_policy.workflow_failures,
    google_logging_metric.stray_payments,
    google_monitoring_alert_policy.stray_payments,
    google_logging_metric.operator_needed,
    google_monitoring_alert_policy.operator_needed,
  ]
}
