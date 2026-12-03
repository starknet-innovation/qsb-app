# Human-operated reconciliation only: the named operators, never an application service account. They read, query
# and write records (and delete a refused workflow claim), restart the withdrawal workflow, read logs and, with a
# GPU provider configured, read the Runpod key to look up provider job IDs.
locals {
  operator_grants = {
    records  = local.records_role.qsbOperatorRecords
    restart  = "roles/workflows.invoker"
    readLogs = "roles/logging.viewer"
    # Their own sign-in (Application Default Credentials) bills its API calls to this project.
    quota = "roles/serviceusage.serviceUsageConsumer"
  }
}
resource "google_project_iam_member" "operator" {
  for_each = { for pair in setproduct(keys(local.operator_grants), sort(var.operator_members)) : "${pair[0]} ${pair[1]}" => { role = local.operator_grants[pair[0]], member = pair[1] } }
  project  = var.project
  role     = each.value.role
  member   = each.value.member
}
resource "google_secret_manager_secret_iam_member" "operator_runpod" {
  for_each  = local.compute ? var.operator_members : toset([])
  secret_id = data.google_secret_manager_secret.runpod[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = each.value
}
# The fee key's signers run the sweep with their own sign-in, which bills its Cloud KMS calls to this project. Their
# signing grant is on the key (ops/service-fee-key); this is the only project grant they get.
resource "google_project_iam_member" "fee_signer_quota" {
  for_each = var.service_fee_enabled ? toset(var.service_fee_signers) : toset([])
  project  = var.project
  role     = "roles/serviceusage.serviceUsageConsumer"
  member   = each.value
}
