output "app_url" { value = "https://${var.domain}" }
# The load balancer's addresses, which the domain's A and AAAA records name.
output "web_ip" { value = { for version, address in google_compute_global_address.web : version => address.address } }
output "frontend_bucket" { value = google_storage_bucket.web.name }
output "records_database" { value = google_firestore_database.records.name }
output "workflow_name" { value = google_workflows_workflow.withdrawal.id }
output "source_commit" { value = var.source_commit }
output "app_image" { value = var.app_image }
output "transactions_enabled" { value = var.mainnet_enabled }
output "compute_configured" { value = local.compute }
output "gpu_limits" {
  value = {
    workersMax         = local.gpu_spend.workersMax
    workersMin         = local.gpu_spend.workersMin
    executionTimeoutMs = local.gpu_spend.executionTimeoutMs
    maxIdleSeconds     = local.gpu_spend.maxIdleSeconds
    maxInitSeconds     = local.gpu_spend.maxInitSeconds
    maxJobUsd          = local.gpu_spend.maxJobUsd
    minUsdPerGpuHour   = local.gpu_spend.minUsdPerGpuHour
  }
}

output "exact_submit_enabled" { value = var.mainnet_enabled && var.exact_submit_enabled }

# Every setting the tfvars carry, as last applied. The tfvars live outside Git, so this is what the deploy's summary
# compares the plan with (terraform/scripts/github_deploy.py): a `shown` value is printed before and after; an
# `identifying` one only as how many values it has and whether they changed. source_commit, app_image and
# build_manifest_path aren't tfvars settings: the deploy sets the first two and the third is for tests.
output "deploy_settings" {
  value = {
    shown = {
      network                    = var.network
      mainnet_enabled            = var.mainnet_enabled
      exact_submit_enabled       = var.exact_submit_enabled
      api_keys_enabled           = var.api_keys_enabled
      webhook_dispatcher_enabled = var.webhook_dispatcher_enabled
      service_fee_enabled        = var.service_fee_enabled
      max_instances              = var.max_instances
      owner_max_active_jobs      = var.owner_max_active_jobs
      owner_max_gpu_seconds      = var.owner_max_gpu_seconds
      grinder_commit             = var.grinder_commit
      runpod_api_key_secret      = var.runpod_api_key_secret
      slipstream_secret          = var.slipstream_secret
    }
    identifying = {
      for name, values in {
        project                     = [var.project]
        region                      = [var.region]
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
}
