# Managed by OpsCrew (Feature 058): DigitalOcean Load Balancer terminating TLS with the app's
# Cloudflare Origin CA certificate (uploaded via DigitalOcean's API and looked up by data source so
# no private key ever enters Terraform/OpenTofu state) and forwarding plain HTTP over the VPC to
# each web server's app-proxy (:18090), restricted strictly by source_load_balancer_uids.
# Behind Cloudflare's proxy, Cloudflare handles HTTP -> HTTPS redirection (no port 80 rule).
data "digitalocean_certificate" "app" {
  name = var.certificate_name
}

resource "digitalocean_loadbalancer" "app" {
  name        = "${var.app_name}-lb"
  region      = var.region
  size_unit   = var.size_unit
  algorithm   = var.algorithm
  droplet_ids = var.droplet_ids

  forwarding_rule {
    entry_port       = 443
    entry_protocol   = "https"
    target_port      = var.target_port
    target_protocol  = "http"
    certificate_name = data.digitalocean_certificate.app.name
  }

  healthcheck {
    protocol                 = "http"
    port                     = var.target_port
    path                     = var.health_path
    check_interval_seconds   = var.health_interval_seconds
    response_timeout_seconds = 5
    unhealthy_threshold      = 3
    healthy_threshold        = 2
  }
}
