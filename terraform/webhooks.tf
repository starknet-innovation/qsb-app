# Scheduled webhook dispatcher: every 5 minutes, Cloud Scheduler calls the private qsb-webhooks service (compute.tf),
# which sends queued webhook deliveries whose retry is due (server/webhook-dispatcher.ts). Without it a retry waits
# for the owner's next API request or coordinator tick. Off by default: with webhook_dispatcher_enabled = false
# neither the service nor anything here is planned. The due-delivery index it queries exists either way (data.tf).
#
# The dispatcher's service account reads and writes records through its own role (no delete) and reads no secret.
# The schedule's service account may only invoke the dispatcher.
resource "google_service_account" "scheduler" {
  count        = var.webhook_dispatcher_enabled ? 1 : 0
  account_id   = "qsb-scheduler"
  display_name = "QSB webhook schedule"
  depends_on   = [google_project_service.required]
}
resource "google_cloud_run_v2_service_iam_member" "webhooks_invoker" {
  count    = var.webhook_dispatcher_enabled ? 1 : 0
  name     = google_cloud_run_v2_service.app["webhooks"].name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.scheduler[0].member
}
resource "google_cloud_scheduler_job" "webhooks" {
  count            = var.webhook_dispatcher_enabled ? 1 : 0
  name             = "qsb-webhooks"
  region           = var.region
  description      = "Send queued webhook deliveries whose retry is due."
  schedule         = "*/5 * * * *"
  time_zone        = "Etc/UTC"
  attempt_deadline = "${local.services.webhooks.timeout + 5}s"
  # A missed run isn't retried: the next one, 5 minutes later, finds the same due deliveries.
  retry_config {
    retry_count = 0
  }
  http_target {
    http_method = "POST"
    uri         = google_cloud_run_v2_service.app["webhooks"].uri
    # The dispatcher takes a POST of a JSON object (server/cloud-run.ts); it reads nothing from it.
    headers = { "Content-Type" = "application/json" }
    body    = base64encode("{}")
    oidc_token {
      service_account_email = google_service_account.scheduler[0].email
      audience              = google_cloud_run_v2_service.app["webhooks"].uri
    }
  }
  depends_on = [google_cloud_run_v2_service_iam_member.webhooks_invoker]
}
