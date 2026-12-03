# Managed by OpsCrew (Feature 058): DigitalOcean Load Balancer terminating TLS with a
# DigitalOcean-managed Let's Encrypt certificate and forwarding plain HTTP over the VPC to each
# web server's app-proxy (:18090), restricted strictly by source_load_balancer_uids.
resource "digitalocean_certificate" "app" {
  name    = "${var.app_name}-lb-cert"
  type    = "lets_encrypt"
  domains = var.domains

  lifecycle {
    create_before_destroy = true
  }
}

resource "digitalocean_loadbalancer" "app" {
  name                   = "${var.app_name}-lb"
  region                 = var.region
  size_unit              = var.size_unit
  algorithm              = var.algorithm
  droplet_ids            = var.droplet_ids
  redirect_http_to_https = true

  forwarding_rule {
    entry_port       = 443
    entry_protocol   = "https"
    target_port      = var.target_port
    target_protocol  = "http"
    certificate_name = digitalocean_certificate.app.name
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
