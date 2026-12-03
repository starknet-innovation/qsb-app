terraform {
  # State lives in the administrator-created state bucket (ops/github-gcp), never on a laptop. The bucket and
  # prefix are fixed, so a run can't start a second state elsewhere; GCS locks the state natively.
  backend "gcs" {
    bucket = "qsb-app-tfstate"
    prefix = "qsb/main"
  }
  required_version = ">= 1.11, < 2.0"
  required_providers {
    google = { source = "hashicorp/google", version = "~> 8.12" }
  }
}
provider "google" {
  project = var.project
  region  = var.region
  # No commit label: it would change every resource on every deploy. The deployed commit is terraform_data.release
  # and the source_commit output, and data.tf refuses a build that doesn't match it.
  default_labels = { application = "qsb", managed-by = "terraform" }
}
# Pins this state to its project and region. Changing either on an existing stack would otherwise plan a second
# stack there and leave this one running, unmanaged. A move is a new stack: this refuses the replacement.
resource "terraform_data" "region_pin" {
  triggers_replace = "${var.project}/${var.region}"
  lifecycle { prevent_destroy = true }
}
# The APIs the stack uses. ops/github-gcp enables the ones a first plan reads before this exists (Artifact
# Registry, Secret Manager, Cloud KMS, Cloud DNS, IAM, Service Usage, Cloud Resource Manager). Never disabled on destroy:
# turning an API off would delete what it holds.
resource "google_project_service" "required" {
  for_each = toset([
    "artifactregistry.googleapis.com", "cloudkms.googleapis.com", "cloudscheduler.googleapis.com",
    "compute.googleapis.com", "dns.googleapis.com", "firestore.googleapis.com", "iam.googleapis.com", "logging.googleapis.com",
    "monitoring.googleapis.com", "run.googleapis.com", "secretmanager.googleapis.com", "storage.googleapis.com",
    "workflowexecutions.googleapis.com", "workflows.googleapis.com",
  ])
  service                    = each.value
  disable_on_destroy         = false
  disable_dependent_services = false
}
