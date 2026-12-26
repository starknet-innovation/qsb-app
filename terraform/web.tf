# The app is served from one host, var.domain, over HTTPS only (the .app TLD is HSTS-preloaded): a global external
# Application Load Balancer sends /api/* and /v1/* to the API service and everything else to the web bucket through
# Cloud CDN. /v1 is the stable API prefix; the API serves it with the same handlers as /api. Keep them identical.
locals {
  # The security headers the load balancer adds to every response, from the bucket and the API alike.
  security_headers = [
    "X-Content-Type-Options: nosniff",
    "X-Frame-Options: DENY",
    "Referrer-Policy: no-referrer",
    "Strict-Transport-Security: max-age=31536000; includeSubDomains",
    "Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  ]
  api_paths = ["/api/*", "/v1/*"]
  # Content-hashed bundles (assets/*), index.html, which alone names them, and every other built file.
  frontend_assets = toset([for f in local.build.frontend_files : f if startswith(f, "assets/")])
  frontend_static = setsubtract(toset(local.build.frontend_files), setunion(local.frontend_assets, ["index.html"]))
}
resource "google_storage_bucket" "web" {
  name                        = "${var.project}-web"
  location                    = upper(var.region)
  uniform_bucket_level_access = true
  force_destroy               = false
  versioning { enabled = true }
  website { main_page_suffix = "index.html" }
  # Replaced uploads stay recoverable for a month.
  lifecycle_rule {
    condition { days_since_noncurrent_time = 30 }
    action { type = "Delete" }
  }
  depends_on = [google_project_service.required]
  lifecycle { prevent_destroy = true }
}
# The built frontend is public source. Anyone may read an object by name; nobody may list the bucket.
resource "google_storage_bucket_iam_member" "web_public" {
  bucket = google_storage_bucket.web.name
  role   = "roles/storage.legacyObjectReader"
  member = "allUsers"
}
# Upload order. index.html is the only file that names the content-hashed assets/*, so it is uploaded on its own,
# after every asset. Assets use create_before_destroy: their names are their content, so one is never replaced in
# place, and one dropped from the build (the previous bundle's) is deleted only after the new index.html is
# uploaded. Every other file is replaced in place (delete, then upload), never create_before_destroy: deleting the
# old object after uploading the new one would delete the upload, as they share a name. check-single-pipeline.py
# keeps this shape.
resource "google_storage_bucket_object" "assets" {
  for_each       = local.frontend_assets
  bucket         = google_storage_bucket.web.name
  name           = each.value
  source         = "${local.artifacts}/frontend/${each.value}"
  source_md5hash = filemd5("${local.artifacts}/frontend/${each.value}")
  content_type   = lookup(local.mime, reverse(split(".", each.value))[0], "application/octet-stream")
  cache_control  = "public,max-age=31536000,immutable"
  depends_on     = [terraform_data.release]
  lifecycle { create_before_destroy = true }
}
resource "google_storage_bucket_object" "static" {
  for_each       = local.frontend_static
  bucket         = google_storage_bucket.web.name
  name           = each.value
  source         = "${local.artifacts}/frontend/${each.value}"
  source_md5hash = filemd5("${local.artifacts}/frontend/${each.value}")
  content_type   = lookup(local.mime, reverse(split(".", each.value))[0], "application/octet-stream")
  cache_control  = "no-cache,max-age=0,must-revalidate"
  depends_on     = [terraform_data.release]
}
resource "google_storage_bucket_object" "index" {
  bucket         = google_storage_bucket.web.name
  name           = "index.html"
  source         = "${local.artifacts}/frontend/index.html"
  source_md5hash = filemd5("${local.artifacts}/frontend/index.html")
  content_type   = local.mime.html
  cache_control  = "no-cache,max-age=0,must-revalidate"
  depends_on     = [terraform_data.release, google_storage_bucket_object.assets, google_storage_bucket_object.static]
}
resource "google_compute_backend_bucket" "web" {
  name                    = "qsb-web"
  bucket_name             = google_storage_bucket.web.name
  enable_cdn              = true
  compression_mode        = "AUTOMATIC"
  custom_response_headers = local.security_headers
  # Cache what the objects' Cache-Control allows, and never a missing object.
  cdn_policy {
    cache_mode       = "USE_ORIGIN_HEADERS"
    negative_caching = false
  }
}
resource "google_compute_region_network_endpoint_group" "api" {
  name                  = "qsb-api"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run { service = google_cloud_run_v2_service.app["api"].name }
}
# Per-address request limits in front of the API (rate_limit_enabled). Sign-in is limited more
# tightly: each challenge writes a record; the path is matched decoded, as the API routes it. Over a
# limit within a rolling minute, the load balancer answers 429 and the request never reaches the API.
resource "google_compute_security_policy" "api" {
  count       = var.rate_limit_enabled ? 1 : 0
  name        = "qsb-api"
  description = "Per-IP request limits for the QSB API."
  type        = "CLOUD_ARMOR"
  rule {
    action      = "throttle"
    priority    = 1000
    description = "Sign-in: 20 requests a minute per address."
    match {
      expr { expression = "request.path.lower().urlDecode().startsWith('/api/auth/') || request.path.lower().urlDecode().startsWith('/v1/auth/')" }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = 20
        interval_sec = 60
      }
    }
  }
  rule {
    action      = "throttle"
    priority    = 2000
    description = "Everything else: 300 requests a minute per address."
    match {
      versioned_expr = "SRC_IPS_V1"
      config { src_ip_ranges = ["*"] }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = 300
        interval_sec = 60
      }
    }
  }
  rule {
    action      = "allow"
    priority    = 2147483647
    description = "Default."
    match {
      versioned_expr = "SRC_IPS_V1"
      config { src_ip_ranges = ["*"] }
    }
  }
  depends_on = [google_project_service.required]
}
# Uncached: requests reach the API with every header, cookies and query as the client sent them.
resource "google_compute_backend_service" "api" {
  name                    = "qsb-api"
  load_balancing_scheme   = "EXTERNAL_MANAGED"
  protocol                = "HTTPS"
  enable_cdn              = false
  custom_response_headers = local.security_headers
  security_policy         = var.rate_limit_enabled ? google_compute_security_policy.api[0].id : null
  backend { group = google_compute_region_network_endpoint_group.api.id }
}
resource "google_compute_url_map" "web" {
  name            = "qsb-web"
  default_service = google_compute_backend_bucket.web.id
  host_rule {
    hosts        = [var.domain]
    path_matcher = "app"
  }
  path_matcher {
    name            = "app"
    default_service = google_compute_backend_bucket.web.id
    path_rule {
      paths   = local.api_paths
      service = google_compute_backend_service.api.id
    }
  }
}
resource "google_compute_managed_ssl_certificate" "web" {
  name = "qsb-web"
  managed { domains = [var.domain] }
  depends_on = [google_project_service.required]
}
resource "google_compute_ssl_policy" "web" {
  name            = "qsb-web"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
  depends_on      = [google_project_service.required]
}
resource "google_compute_target_https_proxy" "web" {
  name             = "qsb-web"
  url_map          = google_compute_url_map.web.id
  ssl_certificates = [google_compute_managed_ssl_certificate.web.id]
  ssl_policy       = google_compute_ssl_policy.web.id
}
resource "google_compute_global_address" "web" {
  for_each   = toset(["IPV4", "IPV6"])
  name       = "qsb-web-${lower(each.value)}"
  ip_version = each.value
  depends_on = [google_project_service.required]
}
# HTTPS only: no port 80 listener.
resource "google_compute_global_forwarding_rule" "web" {
  for_each              = google_compute_global_address.web
  name                  = "qsb-web-${lower(each.key)}"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_address            = each.value.id
  port_range            = "443"
  target                = google_compute_target_https_proxy.web.id
}
# The human-created Cloud DNS zone the domain is registered with. Terraform owns only the domain's A and AAAA
# records, which point at the load balancer.
data "google_dns_managed_zone" "app" {
  name = var.dns_zone
  lifecycle {
    postcondition {
      condition     = "${var.domain}." == self.dns_name || endswith("${var.domain}.", ".${self.dns_name}")
      error_message = "The DNS zone must hold var.domain."
    }
  }
}
resource "google_dns_record_set" "web" {
  for_each     = { A = "IPV4", AAAA = "IPV6" }
  managed_zone = data.google_dns_managed_zone.app.name
  name         = "${var.domain}."
  type         = each.key
  ttl          = 300
  rrdatas      = [google_compute_global_address.web[each.value].address]
}
