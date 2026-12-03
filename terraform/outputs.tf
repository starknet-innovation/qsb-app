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
    maxRaisedJobUsd    = local.gpu_spend.maxRaisedJobUsd
    minUsdPerGpuHour   = local.gpu_spend.minUsdPerGpuHour
  }
}

output "exact_submit_enabled" { value = var.mainnet_enabled && var.exact_submit_enabled }
