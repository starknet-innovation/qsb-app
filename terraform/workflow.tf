resource "google_service_account" "workflow" {
  account_id   = "qsb-workflow"
  display_name = "QSB withdrawal workflow"
  depends_on   = [google_project_service.required]
}
# The workflow alone may invoke the coordinator.
resource "google_cloud_run_v2_service_iam_member" "coordinator_invoker" {
  name     = google_cloud_run_v2_service.app["coordinator"].name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.workflow.member
}
# Its call log (errors only, no execution data) goes to Cloud Logging.
resource "google_project_iam_member" "workflow_logs" {
  project = var.project
  role    = "roles/logging.logWriter"
  member  = google_service_account.workflow.member
}
locals {
  operator_message = "Reconcile durable intents and provider IDs before retrying paid work."
  # The withdrawal workflow. It calls the coordinator with the withdrawal's state and takes the coordinator's reply
  # as the next state: done ends it; after 1000 polls it starts a new execution with the continuation and ends;
  # otherwise it sleeps waitSeconds and calls again.
  #
  # Retry only a throttled call (HTTP 429): Cloud Run refused it for want of an instance, so the coordinator never
  # ran. Never widen this retry. After any other error, including timeouts, 5xx and a lost connection, the
  # coordinator may have run, or still be running: restartSearch waits until that request can't be, then runs a new
  # tick. restart_wait is Cloud Run's request timeout plus the handler's budget, for a handler that started just
  # before that timeout. The new tick reads the stored withdrawal and never repeats a paid submission: one without a
  # recorded outcome pauses the withdrawal for an operator, and the tick sends no new paid work (afterConflict).
  # After max_restarts, counted across continuations, the execution fails with WorkflowInterrupted for
  # reconciliation. The continuation is a plain HTTP call, which Workflows never retries on its own.
  max_restarts = 3
  restart_wait = local.services.coordinator.timeout + local.services.coordinator.budget
  withdrawal_definition = {
    main = {
      params = ["input"]
      steps = [
        { init = { assign = [{ state = "$${input}" }, { restarts = "$${default(map.get(input, \"restarts\"), 0)}" }] } },
        { coordinateSearch = {
          try = {
            call   = "http.post"
            args   = { url = "$${sys.get_env(\"COORDINATOR_URL\")}", auth = { type = "OIDC" }, body = "$${state}", timeout = local.services.coordinator.timeout + 5 }
            result = "response"
          }
          retry = { predicate = "$${throttled}", max_retries = 6, backoff = { initial_delay = 3, max_delay = 120, multiplier = 2 } }
          except = { as = "failure", steps = [
            { restartLimit = { switch = [{ condition = "$${restarts < ${local.max_restarts}}", next = "restartSearch" }] } },
            { needsOperatorAttention = { raise = { code = "WorkflowInterrupted", message = local.operator_message } } },
          ] }
        } },
        { nextState = { assign = [{ state = "$${response.body}" }] } },
        { searchFinished = {
          switch = [
            { condition = "$${state.done == true}", next = "finished" },
            { condition = "$${state.polls >= 1000}", next = "saveContinuation" },
          ]
          next = "waitForCompute"
        } },
        { waitForCompute = { call = "sys.sleep", args = { seconds = "$${state.waitSeconds}" }, next = "coordinateSearch" } },
        { saveContinuation = { assign = [{ continuation = { owner = "$${state.owner}", jobId = "$${state.jobId}", revision = "$${state.revision}", chainReadFailures = "$${state.chainReadFailures}", providerUnavailableSince = "$${map.get(state, \"providerUnavailableSince\")}", polls = 0, restarts = "$${restarts}" } }] } },
        { continueSearch = {
          call = "http.post"
          args = {
            url  = "$${\"https://workflowexecutions.googleapis.com/v1/projects/\" + sys.get_env(\"GOOGLE_CLOUD_PROJECT_ID\") + \"/locations/\" + sys.get_env(\"GOOGLE_CLOUD_LOCATION\") + \"/workflows/\" + sys.get_env(\"GOOGLE_CLOUD_WORKFLOW_ID\") + \"/executions\"}"
            auth = { type = "OAuth2" }
            body = { argument = "$${json.encode_to_string(continuation)}" }
          }
          next = "finished"
        } },
        { finished = { return = "$${state.done}" } },
        { restartSearch = { assign = [{ restarts = "$${restarts + 1}" }, { "state.afterConflict" = true }] } },
        { waitForCoordinator = { call = "sys.sleep", args = { seconds = local.restart_wait }, next = "coordinateSearch" } },
      ]
    }
    throttled = {
      params = ["e"]
      steps = [
        { check = { switch = [{ condition = "$${\"code\" in e and e.code == 429}", return = true }] } },
        { otherwise = { return = false } },
      ]
    }
  }
}
resource "google_workflows_workflow" "withdrawal" {
  name                = "qsb-withdrawal"
  region              = var.region
  description         = "Coordinate one withdrawal's GPU search."
  service_account     = google_service_account.workflow.id
  call_log_level      = "LOG_ERRORS_ONLY"
  deletion_protection = false
  source_contents     = jsonencode(local.withdrawal_definition)
  user_env_vars       = { COORDINATOR_URL = google_cloud_run_v2_service.app["coordinator"].uri }
  # Continuations consume the counter emitted by the coordinator: update its code first.
  depends_on = [terraform_data.release, google_cloud_run_v2_service_iam_member.coordinator_invoker, google_project_iam_member.start, google_project_iam_member.workflow_logs]
}
# Alerts: any 5xx from a service, any failed withdrawal execution, any withdrawal paused that only an operator can get going again,
# and any stray payment the API flags.
resource "google_monitoring_alert_policy" "service_errors" {
  for_each     = local.services
  display_name = "qsb-${each.key} errors"
  combiner     = "OR"
  conditions {
    display_name = "qsb-${each.key} 5xx responses"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"qsb-${each.key}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.alert_notification_channels
  depends_on            = [google_cloud_run_v2_service.app]
}
resource "google_monitoring_alert_policy" "workflow_failures" {
  display_name = "qsb-withdrawal failures"
  combiner     = "OR"
  conditions {
    display_name = "qsb-withdrawal failed executions"
    condition_threshold {
      filter          = "resource.type = \"workflows.googleapis.com/Workflow\" AND resource.labels.workflow_id = \"${google_workflows_workflow.withdrawal.name}\" AND metric.type = \"workflows.googleapis.com/finished_execution_count\" AND metric.labels.status = \"FAILED\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.alert_notification_channels
}
# The API logs one JSON line with a top-level strayPayment object when it first flags a payment to a vault's
# script beyond its recorded deposit (server/stray-outputs.ts). It's never spent; see the runbook. Only a JSON log
# line becomes a jsonPayload, so a caller's request path in a text line can't match.
resource "google_logging_metric" "stray_payments" {
  name   = "qsb-stray-payments"
  filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"qsb-api\" AND jsonPayload.strayPayment.newCount >= 1"
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }
}
resource "google_monitoring_alert_policy" "stray_payments" {
  display_name = "qsb stray payments"
  combiner     = "OR"
  conditions {
    display_name = "Stray payment flagged"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.stray_payments.name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.alert_notification_channels
}
# The coordinator logs one JSON line with a top-level operatorNeeded object when a tick finds or leaves a
# withdrawal paused that only an operator can get going again (server/coordinator.ts). That execution ends normally, so
# workflow_failures doesn't see it.
resource "google_logging_metric" "operator_needed" {
  name   = "qsb-operator-needed"
  filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"qsb-coordinator\" AND jsonPayload.operatorNeeded.reason:*"
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }
}
resource "google_monitoring_alert_policy" "operator_needed" {
  display_name = "qsb-withdrawal needs an operator"
  combiner     = "OR"
  conditions {
    display_name = "Withdrawal paused for an operator"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.operator_needed.name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.alert_notification_channels
}
