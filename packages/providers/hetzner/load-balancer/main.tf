# Managed by OpsCrew (Feature 058): Hetzner Cloud Load Balancer with TCP 80/443 passthrough.
resource "hcloud_load_balancer" "app" {
  name               = "${var.app_name}-lb"
  load_balancer_type = var.load_balancer_type
  location           = var.location

  algorithm {
    type = var.algorithm
  }

  labels = {
    managed_by = "opscrew"
    app        = var.app_name
  }
}

resource "hcloud_load_balancer_target" "servers" {
  for_each         = var.server_ids
  type             = "server"
  load_balancer_id = hcloud_load_balancer.app.id
  server_id        = each.value
  use_private_ip   = false
}

resource "hcloud_load_balancer_service" "http" {
  load_balancer_id = hcloud_load_balancer.app.id
  protocol         = "tcp"
  listen_port      = 80
  destination_port = 80
  proxyprotocol    = false

  health_check {
    protocol = "http"
    port     = 80
    interval = var.health_interval_seconds
    timeout  = 5
    retries  = 3
    http {
      path         = var.health_path
      status_codes = ["2??", "3??"]
    }
  }
}

resource "hcloud_load_balancer_service" "https" {
  load_balancer_id = hcloud_load_balancer.app.id
  protocol         = "tcp"
  listen_port      = 443
  destination_port = 443
  proxyprotocol    = false

  health_check {
    protocol = "tcp"
    port     = 443
    interval = var.health_interval_seconds
    timeout  = 5
    retries  = 3
  }
}
