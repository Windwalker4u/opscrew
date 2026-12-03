# Managed by OpsCrew (Feature 058): DigitalOcean Load Balancer with TCP 80/443 passthrough
# and HTTPS health checks probing var.health_path on port 443 (never HTTP 3xx redirects).
resource "digitalocean_loadbalancer" "app" {
  name        = "${var.app_name}-lb"
  region      = var.region
  size_unit   = var.size_unit
  algorithm   = var.algorithm
  droplet_ids = var.droplet_ids

  forwarding_rule {
    entry_port      = 80
    entry_protocol  = "tcp"
    target_port     = 80
    target_protocol = "tcp"
  }

  forwarding_rule {
    entry_port      = 443
    entry_protocol  = "tcp"
    target_port     = 443
    target_protocol = "tcp"
  }

  healthcheck {
    protocol                 = "https"
    port                     = 443
    path                     = var.health_path
    check_interval_seconds   = var.health_interval_seconds
    response_timeout_seconds = 5
    unhealthy_threshold      = 3
    healthy_threshold        = 2
  }
}
