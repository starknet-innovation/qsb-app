locals {
  # The Cloud Run services. One image runs all three; QSB_SERVICE picks the entry point (server/cloud-run.ts), and
  # each serves one request at a time, so max_instances bounds the service's concurrent requests. The webhook dispatcher (webhooks.tf) runs only when enabled, one request at a time on one instance.
  # timeout is Cloud Run's request timeout. A private service (coordinator, webhooks) also has a handler budget from
  # server/handler-budgets.json: its handler ends the process at its start plus the budget (server/cloud-run.ts). Cloud Run's
  # clock starts when it receives the request, before any cold start or wait for a free instance. The difference between the
  # timeout and the budget is the longest such wait under which the handler still ends before Cloud Run fails the call
  # (coordinator 210 s, webhooks 65 s); the service refuses to start with less than 60 s. Both reach the private services
  # as QSB_REQUEST_TIMEOUT_SECONDS and QSB_HANDLER_BUDGET_SECONDS; the API needs neither.
  services = merge(
    {
      api         = { timeout = 120, memory = "512Mi", instances = var.max_instances, ingress = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" }
      coordinator = { timeout = 300, budget = local.handler_budgets.coordinator, memory = "512Mi", instances = var.max_instances, ingress = "INGRESS_TRAFFIC_INTERNAL_ONLY" }
    },
    var.webhook_dispatcher_enabled ? { webhooks = { timeout = 120, budget = local.handler_budgets.webhooks, memory = "512Mi", instances = min(var.max_instances, 1), ingress = "INGRESS_TRAFFIC_INTERNAL_ONLY" } } : {},
  )
  # Each service's environment. Unset switches add no keys.
  service_env = {
    api = merge(local.records_env, {
      QSB_EXACT_SUBMIT_ENABLED = tostring(var.exact_submit_enabled), WORKFLOW_NAME = local.workflow_name,
      QSB_NETWORK              = var.network, SOLVER_RELEASE_ID = local.solver_release_id, QSB_MAINNET_ENABLED = tostring(var.mainnet_enabled),
      QSB_API_KEYS_ENABLED     = tostring(var.api_keys_enabled), APP_ORIGIN = "https://${var.domain}"
      }, local.owner_limit_env,
      var.slipstream_secret == "" ? {} : { SLIPSTREAM_SECRET = "projects/${var.project}/secrets/${var.slipstream_secret}/versions/latest" },
    var.service_fee_enabled ? { QSB_SERVICE_FEE_PUBLIC_KEY = local.service_fee_public_key } : {})
    coordinator = merge(local.records_env, {
      QSB_NETWORK = var.network, SOLVER_RELEASE_ID = local.solver_release_id, QSB_MAINNET_ENABLED = tostring(var.mainnet_enabled)
      }, local.gpu_limit_env, local.deployment_gpu_env, local.owner_limit_env, local.compute ? {
      RUNPOD_ENDPOINT_ID = var.runpod_endpoint_id, RUNPOD_API_KEY_SECRET = "projects/${var.project}/secrets/${var.runpod_api_key_secret}/versions/latest",
      QSB_GRINDER_IMAGE  = var.grinder_image, QSB_GRINDER_COMMIT = var.grinder_commit
    } : {})
    # The dispatcher gets the records only: no mainnet, workflow, compute or credential setting.
    webhooks = local.records_env
  }
}
# One service account per service. No key is ever created for any of them.
resource "google_service_account" "runtime" {
  for_each     = local.services
  account_id   = "qsb-${each.key}"
  display_name = "QSB ${each.key} service"
  depends_on   = [google_project_service.required]
}
# Records access, each through its reviewed custom role (policies/roles.json): the API reads, queries, writes and
# deletes; the coordinator reads and writes by key; the dispatcher also queries; none of them is granted more.
resource "google_project_iam_member" "records" {
  for_each = { for name in keys(local.services) : name => local.records_role[{ api = "qsbApiRecords", coordinator = "qsbCoordinatorRecords", webhooks = "qsbWebhookRecords" }[name]] }
  project  = var.project
  role     = each.value
  member   = google_service_account.runtime[each.key].member
}
# Only the coordinator calls Runpod, so only it may read the Runpod API key, when a provider is configured.
resource "google_secret_manager_secret_iam_member" "runpod_credential" {
  count     = local.compute ? 1 : 0
  secret_id = data.google_secret_manager_secret.runpod[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime["coordinator"].member
}
# Only the API calls MARA Slipstream, so only it may read the one miner credential, when configured.
resource "google_secret_manager_secret_iam_member" "miner_credential" {
  count     = var.slipstream_secret == "" ? 0 : 1
  secret_id = data.google_secret_manager_secret.slipstream[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime["api"].member
}
# The API starts withdrawal executions; the workflow (workflow.tf) starts its own continuations.
resource "google_project_iam_member" "start" {
  for_each = { api = google_service_account.runtime["api"].member, workflow = google_service_account.workflow.member }
  project  = var.project
  role     = "roles/workflows.invoker"
  member   = each.value
}
resource "google_cloud_run_v2_service" "app" {
  for_each            = local.services
  name                = "qsb-${each.key}"
  location            = var.region
  ingress             = each.value.ingress
  deletion_protection = false
  # The API answers only through the load balancer (ingress), which carries no Google identity, so it takes
  # unauthenticated requests from there. The coordinator and dispatcher keep IAM: only their caller's service
  # account may invoke them (workflow.tf, webhooks.tf).
  invoker_iam_disabled = each.key == "api"
  # A freeze (max_instances = 0) scales every service to zero instances by hand: no request reaches the code.
  scaling {
    scaling_mode          = each.value.instances == 0 ? "MANUAL" : "AUTOMATIC"
    manual_instance_count = each.value.instances == 0 ? 0 : null
  }
  template {
    service_account                  = google_service_account.runtime[each.key].email
    timeout                          = "${each.value.timeout}s"
    max_instance_request_concurrency = 1
    dynamic "scaling" {
      for_each = each.value.instances == 0 ? [] : [each.value.instances]
      content {
        min_instance_count = 0
        max_instance_count = scaling.value
      }
    }
    containers {
      image = var.app_image
      resources {
        limits = { cpu = "1", memory = each.value.memory }
        # A private service keeps its CPU between requests, so its handler's deadline timer fires on time. It is billed
        # per instance while an instance exists (min_instance_count = 0: none while idle long enough to scale in).
        cpu_idle = each.key == "api"
      }
      dynamic "env" {
        for_each = merge(local.service_env[each.key], { QSB_SERVICE = each.key }, each.key == "api" ? {} : {
          QSB_REQUEST_TIMEOUT_SECONDS = tostring(each.value.timeout), QSB_HANDLER_BUDGET_SECONDS = tostring(each.value.budget)
        })
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }
  depends_on = [terraform_data.release, data.google_artifact_registry_docker_image.app, google_project_iam_member.records, google_secret_manager_secret_iam_member.runpod_credential, google_secret_manager_secret_iam_member.miner_credential, google_project_iam_member.start]
}
