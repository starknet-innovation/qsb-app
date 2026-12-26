mock_provider "google" {
  mock_data "google_artifact_registry_repository" {
    defaults = { format = "DOCKER", docker_config = [{ immutable_tags = true }] }
  }
  mock_data "google_artifact_registry_docker_image" {
    defaults = { self_link = "europe-west2-docker.pkg.dev/qsb-app/qsb/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  }
  mock_data "google_secret_manager_secret" {
    defaults = { replication = [{ auto = [], user_managed = [{ replicas = [{ location = "europe-west2", customer_managed_encryption = [] }] }] }] }
  }
  mock_data "google_kms_crypto_key" {
    defaults = {
      id               = "projects/qsb-app/locations/europe-west2/keyRings/qsb/cryptoKeys/service-fee"
      purpose          = "ASYMMETRIC_SIGN"
      version_template = [{ algorithm = "EC_SIGN_SECP256K1_SHA256", protection_level = "HSM" }]
    }
  }
  mock_data "google_kms_crypto_key_version" {
    defaults = {
      algorithm        = "EC_SIGN_SECP256K1_SHA256"
      protection_level = "HSM"
      state            = "ENABLED"
      public_key = [{
        algorithm = "EC_SIGN_SECP256K1_SHA256"
        pem       = "-----BEGIN PUBLIC KEY-----\nMFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEmJwLdstWOXH9yb7zHsBsNWDzJJ1u6eXY\nPFdiVZbgX29jH00Fs65Rh3buCHVadwPmSy68MlR1BN4LVaFC1OzfgA==\n-----END PUBLIC KEY-----\n"
      }]
    }
  }
  mock_data "google_kms_crypto_key_iam_policy" {
    defaults = { policy_data = "{\"bindings\":[{\"role\":\"roles/cloudkms.signer\",\"members\":[\"user:signer@example.org\"]},{\"role\":\"roles/cloudkms.publicKeyViewer\",\"members\":[\"serviceAccount:qsb-deploy@qsb-app.iam.gserviceaccount.com\"]}]}" }
  }
  mock_data "google_dns_managed_zone" {
    defaults = { name = "qsbvault-app", dns_name = "qsbvault.app." }
  }
}
# The image the deploy workflow pushed, tagged with the build's commit.
override_data {
  target = data.google_artifact_registry_docker_image.app
  values = {
    self_link = "europe-west2-docker.pkg.dev/qsb-app/qsb/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    tags      = ["${jsondecode(file(".build/manifest.json")).commit}-1-1"]
  }
}
# The administrator-created secrets, each replicated in the stack's region only.
override_data {
  target = data.google_secret_manager_secret.runpod
  values = { id = "projects/qsb-app/secrets/qsb-runpod", replication = [{ auto = [], user_managed = [{ replicas = [{ location = "europe-west2", customer_managed_encryption = [] }] }] }] }
}
override_data {
  target = data.google_secret_manager_secret.slipstream
  values = { id = "projects/qsb-app/secrets/qsb-slipstream", replication = [{ auto = [], user_managed = [{ replicas = [{ location = "europe-west2", customer_managed_encryption = [] }] }] }] }
}
# The custom roles as ops/github-gcp creates them from policies/roles.json.
override_data {
  target = data.google_iam_role.records["qsbApiRecords"]
  values = { included_permissions = jsondecode(file("policies/roles.json")).customRoles.qsbApiRecords.permissions }
}
override_data {
  target = data.google_iam_role.records["qsbCoordinatorRecords"]
  values = { included_permissions = jsondecode(file("policies/roles.json")).customRoles.qsbCoordinatorRecords.permissions }
}
override_data {
  target = data.google_iam_role.records["qsbWebhookRecords"]
  values = { included_permissions = jsondecode(file("policies/roles.json")).customRoles.qsbWebhookRecords.permissions }
}
override_data {
  target = data.google_iam_role.records["qsbOperatorRecords"]
  values = { included_permissions = jsondecode(file("policies/roles.json")).customRoles.qsbOperatorRecords.permissions }
}
# Service account identities and service URLs, known at plan, so each grant's member can be checked.
override_resource {
  target          = google_service_account.runtime["api"]
  override_during = plan
  values          = { email = "qsb-api@qsb-app.iam.gserviceaccount.com", member = "serviceAccount:qsb-api@qsb-app.iam.gserviceaccount.com", id = "projects/qsb-app/serviceAccounts/qsb-api@qsb-app.iam.gserviceaccount.com" }
}
override_resource {
  target          = google_service_account.runtime["coordinator"]
  override_during = plan
  values          = { email = "qsb-coordinator@qsb-app.iam.gserviceaccount.com", member = "serviceAccount:qsb-coordinator@qsb-app.iam.gserviceaccount.com", id = "projects/qsb-app/serviceAccounts/qsb-coordinator@qsb-app.iam.gserviceaccount.com" }
}
override_resource {
  target          = google_service_account.runtime["webhooks"]
  override_during = plan
  values          = { email = "qsb-webhooks@qsb-app.iam.gserviceaccount.com", member = "serviceAccount:qsb-webhooks@qsb-app.iam.gserviceaccount.com", id = "projects/qsb-app/serviceAccounts/qsb-webhooks@qsb-app.iam.gserviceaccount.com" }
}
override_resource {
  target          = google_service_account.workflow
  override_during = plan
  values          = { email = "qsb-workflow@qsb-app.iam.gserviceaccount.com", member = "serviceAccount:qsb-workflow@qsb-app.iam.gserviceaccount.com", id = "projects/qsb-app/serviceAccounts/qsb-workflow@qsb-app.iam.gserviceaccount.com" }
}
override_resource {
  target          = google_service_account.scheduler[0]
  override_during = plan
  values          = { email = "qsb-scheduler@qsb-app.iam.gserviceaccount.com", member = "serviceAccount:qsb-scheduler@qsb-app.iam.gserviceaccount.com", id = "projects/qsb-app/serviceAccounts/qsb-scheduler@qsb-app.iam.gserviceaccount.com" }
}
override_resource {
  target          = google_cloud_run_v2_service.app["coordinator"]
  override_during = plan
  values          = { uri = "https://qsb-coordinator-abc123-nw.a.run.app" }
}
override_resource {
  target          = google_cloud_run_v2_service.app["webhooks"]
  override_during = plan
  values          = { uri = "https://qsb-webhooks-abc123-nw.a.run.app" }
}
variables {
  project          = "qsb-app"
  region           = "europe-west2"
  domain           = "qsbvault.app"
  network          = "mainnet"
  app_image        = "europe-west2-docker.pkg.dev/qsb-app/qsb/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  operator_members = ["user:operator@example.org"]
}
run "records_roles_least_privilege" {
  command = plan
  assert {
    condition     = google_project_iam_member.records["api"].role == "projects/qsb-app/roles/qsbApiRecords" && google_project_iam_member.records["coordinator"].role == "projects/qsb-app/roles/qsbCoordinatorRecords" && google_project_iam_member.records["api"].member == google_service_account.runtime["api"].member && google_project_iam_member.records["coordinator"].member == google_service_account.runtime["coordinator"].member && toset(keys(google_project_iam_member.records)) == toset(["api", "coordinator"])
    error_message = "Each service reaches the records through its own reviewed role."
  }
  assert {
    # Only the API (its challenge rows and refused workflow claims) and the operators (a refused claim) may delete;
    # the coordinator never queries, and the operators query an owner's jobs for the reconcile CLI's slot claim.
    condition = alltrue([
      for name, role in local.roles.customRoles :
      contains(role.permissions, "datastore.entities.delete") == contains(["qsbApiRecords", "qsbOperatorRecords"], name) &&
      contains(role.permissions, "datastore.entities.list") == contains(["qsbApiRecords", "qsbWebhookRecords", "qsbOperatorRecords"], name) &&
      alltrue([for p in role.permissions : startswith(p, "datastore.entities.") || contains(["datastore.databases.get", "datastore.databases.getMetadata"], p)])
    ])
    error_message = "Records roles hold Firestore entity permissions only; only the API and operators delete; the coordinator never queries."
  }
}
run "baseline" {
  command = plan
  assert {
    condition     = google_cloud_run_v2_service.app["api"].ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" && google_cloud_run_v2_service.app["api"].invoker_iam_disabled && google_cloud_run_v2_service.app["coordinator"].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY" && !google_cloud_run_v2_service.app["coordinator"].invoker_iam_disabled
    error_message = "The API answers only through the load balancer; the coordinator is internal and needs an invoker grant."
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.coordinator_invoker.role == "roles/run.invoker" && google_cloud_run_v2_service_iam_member.coordinator_invoker.member == google_service_account.workflow.member && google_cloud_run_v2_service_iam_member.coordinator_invoker.name == google_cloud_run_v2_service.app["coordinator"].name
    error_message = "Only the withdrawal workflow may invoke the coordinator."
  }
  assert {
    condition     = google_logging_metric.stray_payments.filter == "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"qsb-api\" AND jsonPayload.strayPayment.newCount >= 1" && strcontains(google_monitoring_alert_policy.stray_payments.conditions[0].condition_threshold[0].filter, "logging.googleapis.com/user/qsb-stray-payments") && google_monitoring_alert_policy.stray_payments.conditions[0].condition_threshold[0].threshold_value == 0 && google_monitoring_alert_policy.stray_payments.conditions[0].condition_threshold[0].comparison == "COMPARISON_GT"
    error_message = "The API's strayPayment log objects must raise the stray-payments alert (server/stray-outputs.ts)."
  }
  assert {
    condition     = google_logging_metric.operator_needed.filter == "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"qsb-coordinator\" AND jsonPayload.operatorNeeded.reason:*" && strcontains(google_monitoring_alert_policy.operator_needed.conditions[0].condition_threshold[0].filter, "logging.googleapis.com/user/qsb-operator-needed") && google_monitoring_alert_policy.operator_needed.conditions[0].condition_threshold[0].threshold_value == 0 && google_monitoring_alert_policy.operator_needed.conditions[0].condition_threshold[0].comparison == "COMPARISON_GT"
    error_message = "The coordinator's operatorNeeded log objects must raise the operator-needed alert (server/coordinator.ts)."
  }
  assert {
    condition     = strcontains(google_monitoring_alert_policy.workflow_failures.conditions[0].condition_threshold[0].filter, "metric.labels.status = \"FAILED\"") && toset(keys(google_monitoring_alert_policy.service_errors)) == toset(["api", "coordinator"])
    error_message = "Failed withdrawal executions and every service's 5xx responses raise alerts."
  }
  assert {
    condition     = output.transactions_enabled == false && output.compute_configured == false
    error_message = "Baseline must not activate transactions or configure paid compute."
  }
  assert {
    condition     = google_firestore_database.records.delete_protection_state == "DELETE_PROTECTION_ENABLED" && google_firestore_database.records.point_in_time_recovery_enablement == "POINT_IN_TIME_RECOVERY_ENABLED" && google_firestore_database.records.name == "(default)" && google_firestore_database.records.location_id == "europe-west2" && google_firestore_database.records.type == "FIRESTORE_NATIVE"
    error_message = "Durable records require delete protection and PITR, in the stack's region."
  }
  assert {
    condition     = google_firestore_field.expire_at.collection == "records" && google_firestore_field.expire_at.field == "expireAt" && length(google_firestore_field.expire_at.ttl_config) == 1 && toset([for i in google_firestore_index.records : join(",", [for f in i.fields : "${f.field_path}:${f.order}"])]) == toset(["pk:ASCENDING,sk:ASCENDING", "sk:ASCENDING,pk:ASCENDING", "webhookQueue:ASCENDING,webhookDueAt:ASCENDING"])
    error_message = "Expired rows are deleted by the TTL policy on expireAt; the three composite indexes exist."
  }
  assert {
    condition     = length([for name, service in google_cloud_run_v2_service.app : name if anytrue([for e in service.template[0].containers[0].env : startswith(e.name, "RUNPOD_") || startswith(e.name, "QSB_GRINDER_")])]) == 0 && length(google_secret_manager_secret_iam_member.runpod_credential) == 0 && length(google_secret_manager_secret_iam_member.operator_runpod) == 0 && alltrue([for name in ["api", "coordinator"] : { for e in google_cloud_run_v2_service.app[name].template[0].containers[0].env : e.name => e.value }.SOLVER_RELEASE_ID == ""])
    error_message = "Without a configured provider no service receives a provider binding, nobody reads the Runpod key and no solver release is served."
  }
  assert {
    condition     = alltrue([for service in google_cloud_run_v2_service.app : !anytrue([for e in service.template[0].containers[0].env : startswith(e.name, "SUPERVISED_") || e.name == "QSB_REHEARSAL_ENABLED"])])
    error_message = "The default mainnet plan must not deploy the supervised runtime or rehearsal."
  }
  assert {
    condition     = google_cloud_run_v2_service.app["coordinator"].template[0].timeout == "300s" && google_cloud_run_v2_service.app["api"].template[0].timeout == "120s" && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_REQUEST_TIMEOUT_SECONDS == "300" && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_HANDLER_BUDGET_SECONDS == tostring(jsondecode(file("../server/handler-budgets.json")).coordinator) && 300 - jsondecode(file("../server/handler-budgets.json")).coordinator >= jsondecode(file("../server/handler-budgets.json")).minQueueWaitSeconds && jsondecode(google_workflows_workflow.withdrawal.source_contents).main.steps[1].coordinateSearch.try.args.timeout > 300 && jsondecode(google_workflows_workflow.withdrawal.source_contents).main.steps[1].coordinateSearch.try.args.timeout <= 1800
    error_message = "The coordinator's handler budget comes from server/handler-budgets.json, its request timeout exceeds it by at least server/handler-budgets.json minQueueWaitSeconds, and the workflow's call timeout covers the request timeout within the Workflows limit."
  }
  assert {
    condition     = !google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].resources[0].cpu_idle && google_cloud_run_v2_service.app["api"].template[0].containers[0].resources[0].cpu_idle && !anytrue([for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : contains(["QSB_REQUEST_TIMEOUT_SECONDS", "QSB_HANDLER_BUDGET_SECONDS"], e.name)])
    error_message = "The coordinator keeps its CPU between requests so its deadline fires on time; the API idles its CPU and gets no handler budget."
  }
  assert {
    # A throttled call never ran the coordinator, so it is the only error retried; the retry is bounded.
    condition = try(
      jsondecode(google_workflows_workflow.withdrawal.source_contents).main.steps[1].coordinateSearch.retry.predicate == "$${throttled}" &&
      jsondecode(google_workflows_workflow.withdrawal.source_contents).main.steps[1].coordinateSearch.retry.max_retries >= 1 &&
      jsondecode(google_workflows_workflow.withdrawal.source_contents).main.steps[1].coordinateSearch.retry.max_retries <= 10 &&
      jsonencode(jsondecode(google_workflows_workflow.withdrawal.source_contents).throttled.steps) == jsonencode([
        { check = { switch = [{ condition = "$${\"code\" in e and e.code == 429}", return = true }] } },
        { otherwise = { return = false } },
      ]),
      false
    )
    error_message = "coordinateSearch must retry only HTTP 429, a bounded number of times. Do not add generic automatic retries around billable coordination."
  }
  assert {
    # A return here would end an unreconciled outcome as a succeeded execution, with no failure alert.
    # terraform/tests/check-single-pipeline.py checks the restart steps in full.
    condition     = jsonencode(jsondecode(google_workflows_workflow.withdrawal.source_contents).main.steps[1].coordinateSearch.except) == jsonencode({ as = "failure", steps = [{ restartLimit = { switch = [{ condition = "$${restarts < 3}", next = "restartSearch" }] } }, { needsOperatorAttention = { raise = { code = "WorkflowInterrupted", message = "Reconcile durable intents and provider IDs before retrying paid work." } } }] })
    error_message = "Every other coordinateSearch error, including an exhausted throttling retry, must restart at most three times, then fail the execution with WorkflowInterrupted."
  }
  assert {
    condition     = google_workflows_workflow.withdrawal.name == "qsb-withdrawal" && google_workflows_workflow.withdrawal.service_account == google_service_account.workflow.id && google_workflows_workflow.withdrawal.user_env_vars.COORDINATOR_URL == google_cloud_run_v2_service.app["coordinator"].uri && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.WORKFLOW_NAME == "projects/qsb-app/locations/europe-west2/workflows/qsb-withdrawal"
    error_message = "The API starts the one withdrawal workflow, which calls the coordinator."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.GPU_WORKERS_MAX == tostring(local.gpu_spend.workersMax) && local.gpu_spend.workersMax >= 1 && local.gpu_spend.workersMax <= 30 && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.GPU_MAX_IDLE_SECONDS == tostring(local.gpu_spend.maxIdleSeconds) && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.GPU_MAX_INIT_SECONDS == tostring(local.gpu_spend.maxInitSeconds) && output.gpu_limits.maxIdleSeconds == local.gpu_spend.maxIdleSeconds && output.gpu_limits.maxInitSeconds == local.gpu_spend.maxInitSeconds && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.GPU_WORKERS_MIN == "0" && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.GPU_EXECUTION_TIMEOUT_MS == tostring(local.gpu_spend.executionTimeoutMs) && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.MAX_JOB_USD == tostring(local.gpu_spend.maxJobUsd) && local.gpu_spend.maxJobUsd > 0 && local.gpu_spend.maxJobUsd <= 100 && output.gpu_limits.maxJobUsd == local.gpu_spend.maxJobUsd && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.MIN_USD_PER_GPU_HOUR == tostring(local.gpu_spend.minUsdPerGpuHour) && local.gpu_spend.minUsdPerGpuHour > 0 && output.gpu_limits.minUsdPerGpuHour == local.gpu_spend.minUsdPerGpuHour && !contains(keys(local.gpu_spend), "maxJobGpuSeconds") && !contains(keys(local.gpu_spend), "usdPerGpuHour") && output.gpu_limits.workersMax == local.gpu_spend.workersMax && output.gpu_limits.workersMin == 0 && output.gpu_limits.executionTimeoutMs == local.gpu_spend.executionTimeoutMs
    error_message = "Deployed configuration must show the reviewed workersMax (1-30), workersMin=0, the execution timeout, the idle and start-up limits and the per-withdrawal USD cap (at most 100); the GPU-seconds cap is derived per withdrawal from Runpod's price, never a static value."
  }
  assert {
    condition     = length(google_compute_url_map.web.path_matcher[0].path_rule) == 1 && toset(google_compute_url_map.web.path_matcher[0].path_rule[0].paths) == toset(["/api/*", "/v1/*"]) && [for h in google_compute_url_map.web.host_rule : toset(h.hosts)] == [toset(["qsbvault.app"])] && google_compute_backend_service.api.enable_cdn == false && google_compute_backend_service.api.load_balancing_scheme == "EXTERNAL_MANAGED" && google_compute_region_network_endpoint_group.api.cloud_run[0].service == google_cloud_run_v2_service.app["api"].name
    error_message = "/api/* and /v1/* must both reach the API service uncached, through its serverless NEG."
  }
  assert {
    condition     = toset(google_compute_backend_bucket.web.custom_response_headers) == toset(google_compute_backend_service.api.custom_response_headers) && length(google_compute_backend_bucket.web.custom_response_headers) == 5 && contains(google_compute_backend_bucket.web.custom_response_headers, "X-Frame-Options: DENY") && contains(google_compute_backend_bucket.web.custom_response_headers, "X-Content-Type-Options: nosniff") && contains(google_compute_backend_bucket.web.custom_response_headers, "Referrer-Policy: no-referrer") && contains(google_compute_backend_bucket.web.custom_response_headers, "Strict-Transport-Security: max-age=31536000; includeSubDomains") && length([for h in google_compute_backend_bucket.web.custom_response_headers : h if startswith(h, "Content-Security-Policy: default-src 'self';") && strcontains(h, "frame-ancestors 'none'")]) == 1
    error_message = "The web bucket and the API send the same security headers."
  }
  assert {
    condition     = toset(google_compute_managed_ssl_certificate.web.managed[0].domains) == toset(["qsbvault.app"]) && google_compute_ssl_policy.web.min_tls_version == "TLS_1_2" && alltrue([for rule in google_compute_global_forwarding_rule.web : rule.port_range == "443"]) && length(google_compute_global_forwarding_rule.web) == 2 && toset([for r in google_dns_record_set.web : "${r.type} ${r.name}"]) == toset(["A qsbvault.app.", "AAAA qsbvault.app."]) && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.APP_ORIGIN == "https://qsbvault.app"
    error_message = "HTTPS only, for the one domain, whose A and AAAA records point at the load balancer and which the API names as the app's origin."
  }
  assert {
    condition     = google_storage_bucket_iam_member.web_public.role == "roles/storage.legacyObjectReader" && google_storage_bucket_iam_member.web_public.member == "allUsers" && google_storage_bucket.web.uniform_bucket_level_access && google_storage_bucket.web.location == "EUROPE-WEST2"
    error_message = "The web bucket is in the stack's region, and anyone may read its objects by name but not list them."
  }
}
run "frontend_index_uploaded_on_its_own" {
  command = plan
  assert {
    condition     = google_storage_bucket_object.index.name == "index.html" && !contains(keys(google_storage_bucket_object.assets), "index.html") && !contains(keys(google_storage_bucket_object.static), "index.html") && alltrue([for name in keys(google_storage_bucket_object.assets) : startswith(name, "assets/")]) && alltrue([for name in keys(google_storage_bucket_object.static) : !startswith(name, "assets/")]) && toset(concat(keys(google_storage_bucket_object.assets), keys(google_storage_bucket_object.static), [google_storage_bucket_object.index.name])) == toset(local.build.frontend_files)
    error_message = "index.html is uploaded on its own; every hashed asset is a google_storage_bucket_object.assets object and every other file a .static one."
  }
  assert {
    # index.html waits for the assets, so every asset it names must be one of those objects, and no other page may
    # name a hashed asset.
    condition = length(regexall("\"/(assets/[^\"]+)\"", file("${local.artifacts}/frontend/index.html"))) > 0 && alltrue([
      for match in regexall("\"/(assets/[^\"]+)\"", file("${local.artifacts}/frontend/index.html")) : contains(keys(google_storage_bucket_object.assets), match[0])
      ]) && alltrue([
      for name in local.build.frontend_files : name == "index.html" || !endswith(name, ".html") || length(regexall("/assets/", file("${local.artifacts}/frontend/${name}"))) == 0
    ])
    error_message = "Only index.html may name hashed assets, and each one it names must be uploaded before it."
  }
  assert {
    condition     = google_storage_bucket_object.index.cache_control == "no-cache,max-age=0,must-revalidate" && google_storage_bucket_object.index.content_type == "text/html; charset=utf-8" && alltrue([for o in google_storage_bucket_object.assets : o.cache_control == "public,max-age=31536000,immutable"]) && alltrue([for o in google_storage_bucket_object.static : o.cache_control == "no-cache,max-age=0,must-revalidate"])
    error_message = "index.html revalidates on every request; only content-hashed assets/* are cached as immutable."
  }
}
run "reject_network_mismatch" {
  command = plan
  variables { network = "testnet4" }
  expect_failures = [var.network]
}
run "reject_partial_compute_config" {
  command = plan
  variables { runpod_endpoint_id = "abcdefghij1234" }
  expect_failures = [terraform_data.release]
}
run "reject_wrong_commit" {
  command = plan
  variables { source_commit = "0000000000000000000000000000000000000000" }
  expect_failures = [terraform_data.release, data.google_artifact_registry_docker_image.app]
}
run "reject_image_tag" {
  command = plan
  variables { app_image = "europe-west2-docker.pkg.dev/qsb-app/qsb/app:latest" }
  expect_failures = [var.app_image]
}
run "reject_image_other_project" {
  command = plan
  variables { app_image = "europe-west2-docker.pkg.dev/other-project/qsb/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  expect_failures = [terraform_data.release, data.google_artifact_registry_docker_image.app]
}
run "reject_image_not_pushed_for_this_commit" {
  command = plan
  override_data {
    target = data.google_artifact_registry_docker_image.app
    values = {
      self_link = "europe-west2-docker.pkg.dev/qsb-app/qsb/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      tags      = ["0000000000000000000000000000000000000000-1-1"]
    }
  }
  expect_failures = [data.google_artifact_registry_docker_image.app]
}
run "reject_mutable_image_tags" {
  command = plan
  override_data {
    target = data.google_artifact_registry_repository.app
    values = { format = "DOCKER", docker_config = [{ immutable_tags = false }] }
  }
  expect_failures = [data.google_artifact_registry_repository.app]
}
run "reject_records_role_drift" {
  command = plan
  override_data {
    target = data.google_iam_role.records["qsbCoordinatorRecords"]
    values = { included_permissions = concat(jsondecode(file("policies/roles.json")).customRoles.qsbCoordinatorRecords.permissions, ["datastore.entities.delete"]) }
  }
  expect_failures = [data.google_iam_role.records["qsbCoordinatorRecords"]]
}
run "reject_malformed_domain" {
  command = plan
  variables { domain = "https://qsbvault.app/" }
  expect_failures = [var.domain]
}
run "reject_dns_zone_without_domain" {
  command = plan
  override_data {
    target = data.google_dns_managed_zone.app
    values = { name = "qsbvault-app", dns_name = "example.org." }
  }
  expect_failures = [data.google_dns_managed_zone.app]
}

run "configured_single_pipeline" {
  command = plan
  variables {
    runpod_endpoint_id    = "abcdefghij1234"
    runpod_api_key_secret = "qsb-runpod"
    grinder_image         = "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:1111111111111111111111111111111111111111111111111111111111111111"
    grinder_commit        = jsondecode(file("../src/pqb-core/provenance.json")).commit
  }
  assert {
    condition     = output.compute_configured && !output.transactions_enabled && !output.exact_submit_enabled && length(google_secret_manager_secret_iam_member.runpod_credential) == 1 && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.RUNPOD_ENDPOINT_ID == var.runpod_endpoint_id && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.RUNPOD_API_KEY_SECRET == "projects/qsb-app/secrets/qsb-runpod/versions/latest" && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_GRINDER_IMAGE == var.grinder_image && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_GRINDER_COMMIT == var.grinder_commit && length([for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name if startswith(e.name, "RUNPOD_") || startswith(e.name, "QSB_GRINDER_")]) == 0
    error_message = "Only the coordinator receives the paid compute bindings; configuration cannot activate mainnet."
  }
  assert {
    condition     = toset(keys(google_cloud_run_v2_service.app)) == toset(["api", "coordinator"]) && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.RECORDS_COLLECTION == "records" && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.RECORDS_COLLECTION == "records" && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.FIRESTORE_DATABASE == google_firestore_database.records.name && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.FIRESTORE_DATABASE == google_firestore_database.records.name
    error_message = "Keep one coordinator pipeline and shared records."
  }
  assert {
    condition     = google_secret_manager_secret_iam_member.runpod_credential[0].role == "roles/secretmanager.secretAccessor" && google_secret_manager_secret_iam_member.runpod_credential[0].member == google_service_account.runtime["coordinator"].member && google_secret_manager_secret_iam_member.runpod_credential[0].secret_id == data.google_secret_manager_secret.runpod[0].id
    error_message = "The Runpod key grant must be exactly secretAccessor on the configured secret, for the coordinator only."
  }
  assert {
    condition     = toset([for m in google_secret_manager_secret_iam_member.operator_runpod : m.member]) == toset(var.operator_members) && length(google_secret_manager_secret_iam_member.miner_credential) == 0
    error_message = "Besides the coordinator, only the operators read the Runpod key; the API reads no secret."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.SOLVER_RELEASE_ID == local.grinder_release_id && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.SOLVER_RELEASE_ID == local.grinder_release_id && can(regex("^pqb-grinder-v1-[a-f0-9]{64}$", local.grinder_release_id)) && local.build.identities.solver.id == local.grinder_release_id
    error_message = "With a provider configured, API admission and the coordinator serve the same release: the grinder at the commit src/pqb-core/provenance.json pins, as the build recorded it."
  }
}
run "reject_runpod_secret_unreplicated_in_region" {
  command = plan
  variables {
    runpod_endpoint_id    = "abcdefghij1234"
    runpod_api_key_secret = "qsb-runpod"
    grinder_image         = "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:1111111111111111111111111111111111111111111111111111111111111111"
    grinder_commit        = jsondecode(file("../src/pqb-core/provenance.json")).commit
  }
  override_data {
    target = data.google_secret_manager_secret.runpod[0]
    values = { replication = [{ auto = [{ customer_managed_encryption = [] }], user_managed = [] }] }
  }
  expect_failures = [data.google_secret_manager_secret.runpod[0]]
}
run "operator_scope" {
  command = plan
  variables { operator_members = ["user:alice@example.org", "group:operators@example.org"] }
  assert {
    condition     = toset([for g in google_project_iam_member.operator : "${g.role} ${g.member}"]) == toset(flatten([for m in var.operator_members : ["projects/qsb-app/roles/qsbOperatorRecords ${m}", "roles/workflows.invoker ${m}", "roles/logging.viewer ${m}", "roles/serviceusage.serviceUsageConsumer ${m}"]]))
    error_message = "Operators may reconcile records by key, restart the workflow and read logs, nothing more."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.operator_runpod) == 0
    error_message = "Without a provider, operators read no secret."
  }
}
run "reject_operator_service_account" {
  command = plan
  variables { operator_members = ["serviceAccount:qsb-api@qsb-app.iam.gserviceaccount.com"] }
  expect_failures = [var.operator_members]
}
run "reject_operator_public" {
  command = plan
  variables { operator_members = ["allUsers"] }
  expect_failures = [var.operator_members]
}
run "reject_operator_empty" {
  command = plan
  variables { operator_members = [] }
  expect_failures = [var.operator_members]
}

run "service_fee_default_off" {
  command = plan
  assert {
    condition     = length(data.google_kms_crypto_key.service_fee) == 0 && length(data.google_kms_crypto_key_version.service_fee) == 0 && !anytrue([for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name == "QSB_SERVICE_FEE_PUBLIC_KEY"])
    error_message = "Without service_fee_enabled, nothing reads the fee key and the API offers no fee."
  }
}
run "service_fee_public_key_only" {
  command = plan
  variables {
    service_fee_enabled = true
    service_fee_signers = ["user:signer@example.org"]
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_SERVICE_FEE_PUBLIC_KEY == "MFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEmJwLdstWOXH9yb7zHsBsNWDzJJ1u6eXYPFdiVZbgX29jH00Fs65Rh3buCHVadwPmSy68MlR1BN4LVaFC1OzfgA==" && !anytrue([for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name == "QSB_SERVICE_FEE_PUBLIC_KEY"]) && !output.transactions_enabled && !output.exact_submit_enabled
    error_message = "Only the API receives the fee key, as its base64 DER public key; the fee activates nothing."
  }
}
run "reject_service_fee_other_signer" {
  command = plan
  variables {
    service_fee_enabled = true
    service_fee_signers = ["user:signer@example.org"]
  }
  override_data {
    target = data.google_kms_crypto_key_iam_policy.service_fee[0]
    values = { policy_data = "{\"bindings\":[{\"role\":\"roles/cloudkms.signer\",\"members\":[\"user:signer@example.org\",\"serviceAccount:qsb-api@qsb-app.iam.gserviceaccount.com\"]}]}" }
  }
  expect_failures = [data.google_kms_crypto_key_iam_policy.service_fee[0]]
}
run "reject_service_fee_missing_signer" {
  command = plan
  variables {
    service_fee_enabled = true
    service_fee_signers = ["user:signer@example.org", "user:second@example.org"]
  }
  expect_failures = [data.google_kms_crypto_key_iam_policy.service_fee[0]]
}
run "reject_service_fee_custom_role" {
  command = plan
  variables {
    service_fee_enabled = true
    service_fee_signers = ["user:signer@example.org"]
  }
  override_data {
    target = data.google_kms_crypto_key_iam_policy.service_fee[0]
    values = { policy_data = "{\"bindings\":[{\"role\":\"roles/cloudkms.signer\",\"members\":[\"user:signer@example.org\"]},{\"role\":\"projects/qsb-app/roles/signAnything\",\"members\":[\"user:other@example.org\"]}]}" }
  }
  expect_failures = [data.google_kms_crypto_key_iam_policy.service_fee[0]]
}
run "reject_service_fee_without_signers" {
  command = plan
  variables { service_fee_enabled = true }
  expect_failures = [data.google_kms_crypto_key_iam_policy.service_fee[0]]
}
run "reject_service_fee_wrong_algorithm" {
  command = plan
  variables {
    service_fee_enabled = true
    service_fee_signers = ["user:signer@example.org"]
  }
  override_data {
    target = data.google_kms_crypto_key.service_fee[0]
    values = { id = "projects/qsb-app/locations/europe-west2/keyRings/qsb/cryptoKeys/service-fee", purpose = "ASYMMETRIC_SIGN", version_template = [{ algorithm = "EC_SIGN_P256_SHA256", protection_level = "HSM" }] }
  }
  expect_failures = [data.google_kms_crypto_key.service_fee[0]]
}
run "miner_credential_default_off" {
  command = plan
  assert {
    condition     = length(google_secret_manager_secret_iam_member.miner_credential) == 0 && length([for s in google_cloud_run_v2_service.app : s if anytrue([for e in s.template[0].containers[0].env : e.name == "SLIPSTREAM_SECRET"])]) == 0
    error_message = "Without a configured secret, nobody may read a miner credential and no service receives one."
  }
}
run "miner_credential_api_only" {
  command = plan
  variables { slipstream_secret = "qsb-slipstream" }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.miner_credential) == 1 && google_secret_manager_secret_iam_member.miner_credential[0].member == google_service_account.runtime["api"].member && google_secret_manager_secret_iam_member.miner_credential[0].role == "roles/secretmanager.secretAccessor" && google_secret_manager_secret_iam_member.miner_credential[0].secret_id == data.google_secret_manager_secret.slipstream[0].id
    error_message = "The miner credential grant must be exactly secretAccessor on the configured secret, for the API only."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.SLIPSTREAM_SECRET == "projects/qsb-app/secrets/qsb-slipstream/versions/latest" && !anytrue([for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name == "SLIPSTREAM_SECRET"]) && !output.transactions_enabled && !output.exact_submit_enabled
    error_message = "Only the API receives the miner credential reference, and configuring it activates nothing."
  }
}
run "reject_miner_credential_other_secret" {
  command = plan
  variables { slipstream_secret = "qsb-runpod" }
  expect_failures = [var.slipstream_secret]
}
run "reject_runpod_secret_other_secret" {
  command = plan
  variables { runpod_api_key_secret = "qsb-slipstream" }
  expect_failures = [var.runpod_api_key_secret]
}
run "reject_runpod_secret_resource_name" {
  command = plan
  variables { runpod_api_key_secret = "projects/qsb-app/secrets/qsb-runpod" }
  expect_failures = [var.runpod_api_key_secret]
}
run "reject_runpod_endpoint_url" {
  command = plan
  variables { runpod_endpoint_id = "https://api.runpod.ai/v2/abcdefghij1234" }
  expect_failures = [var.runpod_endpoint_id]
}
run "reject_grinder_image_tag" {
  command = plan
  variables { grinder_image = "ghcr.io/starknet-innovation/qsb-app-grinder:latest" }
  expect_failures = [var.grinder_image]
}
run "reject_grinder_image_other_repository" {
  command = plan
  variables { grinder_image = "ghcr.io/starknet-innovation/qsb-solver@sha256:1111111111111111111111111111111111111111111111111111111111111111" }
  expect_failures = [var.grinder_image]
}
run "reject_grinder_commit_other_than_the_pin" {
  command = plan
  variables { grinder_commit = "0000000000000000000000000000000000000000" }
  expect_failures = [var.grinder_commit]
}
run "reject_partial_compute_without_grinder_commit" {
  command = plan
  variables {
    runpod_endpoint_id    = "abcdefghij1234"
    runpod_api_key_secret = "qsb-runpod"
    grinder_image         = "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  }
  expect_failures = [terraform_data.release]
}
run "reject_partial_compute_without_endpoint" {
  command = plan
  variables {
    runpod_api_key_secret = "qsb-runpod"
    grinder_image         = "ghcr.io/starknet-innovation/qsb-app-grinder@sha256:1111111111111111111111111111111111111111111111111111111111111111"
    grinder_commit        = jsondecode(file("../src/pqb-core/provenance.json")).commit
  }
  expect_failures = [terraform_data.release]
}
run "instances_bound_concurrency" {
  command = plan
  assert {
    condition     = alltrue([for s in google_cloud_run_v2_service.app : s.template[0].max_instance_request_concurrency == 1 && s.template[0].scaling[0].max_instance_count == var.max_instances && s.scaling[0].scaling_mode == "AUTOMATIC"])
    error_message = "Each service serves one request per instance on at most max_instances instances."
  }
}
run "freeze_stops_every_service" {
  command = plan
  variables {
    max_instances              = 0
    webhook_dispatcher_enabled = true
  }
  assert {
    condition     = length(google_cloud_run_v2_service.app) == 3 && alltrue([for s in google_cloud_run_v2_service.app : s.scaling[0].scaling_mode == "MANUAL" && s.scaling[0].manual_instance_count == 0 && length(s.template[0].scaling) == 0])
    error_message = "A freeze must scale every service to zero instances, so nothing writes the records."
  }
}
run "reject_negative_instances" {
  command = plan
  variables { max_instances = -1 }
  expect_failures = [var.max_instances]
}
run "region_is_pinned" {
  command = plan
  assert {
    condition     = terraform_data.region_pin.triggers_replace == "qsb-app/europe-west2"
    error_message = "The state must be pinned to its project and region, so a change can't replan the stack elsewhere."
  }
}
run "reject_malformed_region" {
  command = plan
  variables { region = "London" }
  expect_failures = [var.region]
}
run "exact_submit_default_off" {
  command = plan
  assert {
    condition     = !output.exact_submit_enabled && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_EXACT_SUBMIT_ENABLED == "false"
    error_message = "The exact submit switch must default off."
  }
}
run "exact_submit_explicit_switch" {
  command = plan
  variables { exact_submit_enabled = true }
  assert {
    condition     = !output.exact_submit_enabled && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_EXACT_SUBMIT_ENABLED == "true" && !output.transactions_enabled
    error_message = "A submit request cannot enable the effective submit output while mainnet is disabled."
  }
}
run "api_keys_default_off" {
  command = plan
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_API_KEYS_ENABLED == "false" && !anytrue([for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name == "QSB_API_KEYS_ENABLED"])
    error_message = "API keys must default off, on the API service only."
  }
}
run "api_keys_explicit_switch" {
  command = plan
  variables { api_keys_enabled = true }
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_API_KEYS_ENABLED == "true" && !anytrue([for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name == "QSB_API_KEYS_ENABLED"]) && !output.transactions_enabled && !output.exact_submit_enabled && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_MAINNET_ENABLED == "false" && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_EXACT_SUBMIT_ENABLED == "false"
    error_message = "The API key switch reaches only the API service and changes no mainnet switch."
  }
}
run "mainnet_defaults_off" {
  command = plan
  assert {
    condition     = !output.transactions_enabled && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_MAINNET_ENABLED == "false" && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_MAINNET_ENABLED == "false"
    error_message = "Both mainnet entry points must default disabled."
  }
}
run "mainnet_on_submit_off" {
  command = plan
  variables { mainnet_enabled = true }
  assert {
    condition     = output.transactions_enabled && !output.exact_submit_enabled && { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_MAINNET_ENABLED == "true" && { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_MAINNET_ENABLED == "true"
    error_message = "Funding and search must share the mainnet switch without enabling submission."
  }
}
run "mainnet_and_submit_on" {
  command = plan
  variables {
    mainnet_enabled      = true
    exact_submit_enabled = true
  }
  assert {
    condition     = output.transactions_enabled && output.exact_submit_enabled
    error_message = "Both switches can be configured explicitly from the same release package."
  }
}
run "owner_limits_default_off" {
  command = plan
  assert {
    condition     = length([for s in google_cloud_run_v2_service.app : s if anytrue([for e in s.template[0].containers[0].env : startswith(e.name, "QSB_OWNER_")])]) == 0
    error_message = "Unset owner limits must add nothing to any service environment."
  }
}
run "owner_limits_api_and_coordinator_only" {
  command = plan
  variables {
    owner_allowlist               = ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "bc1qexamplepartner0000000000"]
    owner_max_active_jobs         = 2
    owner_max_gpu_seconds_per_day = 26880
    webhook_dispatcher_enabled    = true
  }
  assert {
    condition = alltrue([
      for name in ["api", "coordinator"] :
      { for e in google_cloud_run_v2_service.app[name].template[0].containers[0].env : e.name => e.value }.QSB_OWNER_ALLOWLIST == "bc1qexamplepartner0000000000,bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" && { for e in google_cloud_run_v2_service.app[name].template[0].containers[0].env : e.name => e.value }.QSB_OWNER_MAX_ACTIVE_JOBS == "2" && { for e in google_cloud_run_v2_service.app[name].template[0].containers[0].env : e.name => e.value }.QSB_OWNER_MAX_GPU_SECONDS_PER_DAY == "26880"
    ]) && !anytrue([for e in google_cloud_run_v2_service.app["webhooks"].template[0].containers[0].env : startswith(e.name, "QSB_OWNER_")]) && !output.transactions_enabled && !output.exact_submit_enabled
    error_message = "Owner limits reach the API and coordinator only, and setting them activates nothing."
  }
  assert {
    condition     = google_project_iam_member.records["coordinator"].role == "projects/qsb-app/roles/qsbCoordinatorRecords"
    error_message = "Owner limits need no new coordinator grant: its budget row is a records write."
  }
}
run "deployment_gpu_cap_coordinator_only" {
  command = plan
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY == "1000000" && !anytrue([for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name == "QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY"])
    error_message = "The daily GPU cap is on by default and reaches the coordinator only."
  }
}
run "deployment_gpu_cap_off" {
  command = plan
  variables { deployment_max_gpu_seconds_per_day = null }
  assert {
    condition     = !anytrue([for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name == "QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY"])
    error_message = "A null daily cap sets nothing."
  }
}
run "reject_deployment_gpu_cap_below_one_submission" {
  command = plan
  variables { deployment_max_gpu_seconds_per_day = 544 }
  expect_failures = [var.deployment_max_gpu_seconds_per_day]
}
run "reject_owner_allowlist_separator" {
  command = plan
  variables { owner_allowlist = ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4,bc1qexamplepartner0000000000"] }
  expect_failures = [var.owner_allowlist]
}
run "reject_owner_active_jobs_fraction" {
  command = plan
  variables { owner_max_active_jobs = 1.5 }
  expect_failures = [var.owner_max_active_jobs]
}
run "reject_owner_active_jobs_unsafe_integer" {
  command = plan
  variables { owner_max_active_jobs = 9007199254740992 }
  expect_failures = [var.owner_max_active_jobs]
}
run "reject_owner_gpu_seconds_below_one_submission" {
  command = plan
  variables {
    owner_max_gpu_seconds_per_day = jsondecode(file("../server/gpu-spend.json")).maxInitSeconds + ceil(jsondecode(file("../server/gpu-spend.json")).executionTimeoutMs / 1000) + jsondecode(file("../server/gpu-spend.json")).maxIdleSeconds - 1
  }
  expect_failures = [var.owner_max_gpu_seconds_per_day]
}
run "owner_gpu_seconds_one_submission" {
  command = plan
  variables {
    owner_max_gpu_seconds_per_day = jsondecode(file("../server/gpu-spend.json")).maxInitSeconds + ceil(jsondecode(file("../server/gpu-spend.json")).executionTimeoutMs / 1000) + jsondecode(file("../server/gpu-spend.json")).maxIdleSeconds
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_OWNER_MAX_GPU_SECONDS_PER_DAY == tostring(local.submission_reservation_seconds)
    error_message = "One submission's reservation is the smallest owner budget."
  }
}
run "reject_owner_allowlist_over_environment_room" {
  command = plan
  variables { owner_allowlist = [for i in range(60) : format("bc1q%038d", i)] }
  expect_failures = [var.owner_allowlist]
}
run "owner_allowlist_within_bound" {
  command = plan
  variables { owner_allowlist = [for i in range(58) : format("bc1q%038d", i)] }
  assert {
    condition     = length(split(",", { for e in google_cloud_run_v2_service.app["api"].template[0].containers[0].env : e.name => e.value }.QSB_OWNER_ALLOWLIST)) == 58 && length({ for e in google_cloud_run_v2_service.app["coordinator"].template[0].containers[0].env : e.name => e.value }.QSB_OWNER_ALLOWLIST) <= 2500
    error_message = "A list within the bound reaches both services whole."
  }
}

run "reject_manifest_solver_override" {
  command = plan
  variables { build_manifest_path = ".build/test-bad-solver.json" }
  expect_failures = [terraform_data.release]
}

run "webhook_dispatcher_default_off" {
  command = plan
  assert {
    condition     = !contains(keys(google_cloud_run_v2_service.app), "webhooks") && !contains(keys(google_service_account.runtime), "webhooks") && length(google_service_account.scheduler) == 0 && length(google_cloud_scheduler_job.webhooks) == 0 && length(google_cloud_run_v2_service_iam_member.webhooks_invoker) == 0 && !contains(keys(google_project_iam_member.records), "webhooks")
    error_message = "With the switch off, no dispatcher, schedule or service account is planned."
  }
  assert {
    condition     = contains(keys(google_firestore_index.records), "webhook_due")
    error_message = "The due-delivery index exists whatever the switch."
  }
}
run "webhook_dispatcher_enabled" {
  command = plan
  variables { webhook_dispatcher_enabled = true }
  assert {
    condition     = google_cloud_scheduler_job.webhooks[0].schedule == "*/5 * * * *" && google_cloud_scheduler_job.webhooks[0].retry_config[0].retry_count == 0 && google_cloud_scheduler_job.webhooks[0].http_target[0].uri == google_cloud_run_v2_service.app["webhooks"].uri && google_cloud_scheduler_job.webhooks[0].http_target[0].oidc_token[0].service_account_email == google_service_account.scheduler[0].email && google_cloud_scheduler_job.webhooks[0].http_target[0].body == base64encode("{}") && google_cloud_scheduler_job.webhooks[0].http_target[0].headers["Content-Type"] == "application/json" && length(google_cloud_scheduler_job.webhooks[0].http_target[0].oauth_token) == 0
    error_message = "Every 5 minutes the schedule calls the dispatcher as its own service account, with an empty JSON object and no retry."
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.webhooks_invoker[0].member == google_service_account.scheduler[0].member && google_cloud_run_v2_service_iam_member.webhooks_invoker[0].role == "roles/run.invoker" && google_cloud_run_v2_service.app["webhooks"].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY" && !google_cloud_run_v2_service.app["webhooks"].invoker_iam_disabled
    error_message = "Only the schedule's service account may invoke the private dispatcher."
  }
  assert {
    condition     = google_project_iam_member.records["webhooks"].role == "projects/qsb-app/roles/qsbWebhookRecords" && google_project_iam_member.records["webhooks"].member == google_service_account.runtime["webhooks"].member && google_cloud_run_v2_service.app["webhooks"].template[0].timeout == "120s" && { for e in google_cloud_run_v2_service.app["webhooks"].template[0].containers[0].env : e.name => e.value }.QSB_REQUEST_TIMEOUT_SECONDS == "120" && { for e in google_cloud_run_v2_service.app["webhooks"].template[0].containers[0].env : e.name => e.value }.QSB_HANDLER_BUDGET_SECONDS == tostring(jsondecode(file("../server/handler-budgets.json")).webhooks) && 120 - jsondecode(file("../server/handler-budgets.json")).webhooks >= jsondecode(file("../server/handler-budgets.json")).minQueueWaitSeconds && !google_cloud_run_v2_service.app["webhooks"].template[0].containers[0].resources[0].cpu_idle && google_cloud_scheduler_job.webhooks[0].attempt_deadline == "125s" && google_cloud_run_v2_service.app["webhooks"].template[0].scaling[0].max_instance_count == 1 && google_cloud_run_v2_service.app["webhooks"].template[0].max_instance_request_concurrency == 1
    error_message = "The dispatcher reaches records through its own role, runs one request at a time with its CPU kept, and its request timeout and the schedule's deadline exceed its handler budget by at least minQueueWaitSeconds."
  }
  assert {
    condition     = toset([for e in google_cloud_run_v2_service.app["webhooks"].template[0].containers[0].env : e.name]) == toset(["GOOGLE_CLOUD_PROJECT", "FIRESTORE_DATABASE", "RECORDS_COLLECTION", "QSB_SERVICE", "QSB_REQUEST_TIMEOUT_SECONDS", "QSB_HANDLER_BUDGET_SECONDS"]) && { for e in google_cloud_run_v2_service.app["webhooks"].template[0].containers[0].env : e.name => e.value }.QSB_SERVICE == "webhooks"
    error_message = "The dispatcher gets only the records: no mainnet, workflow, compute or credential setting."
  }
  assert {
    condition     = google_project_iam_member.records["api"].role == "projects/qsb-app/roles/qsbApiRecords" && google_project_iam_member.records["coordinator"].role == "projects/qsb-app/roles/qsbCoordinatorRecords" && !output.transactions_enabled && !output.exact_submit_enabled && contains(keys(google_monitoring_alert_policy.service_errors), "webhooks")
    error_message = "Enabling the dispatcher changes no API or coordinator grant and no mainnet switch, and adds its error alert."
  }
}
