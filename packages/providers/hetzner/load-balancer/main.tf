# Managed by OpsCrew (Feature 058): Hetzner Cloud Load Balancer over a private hcloud_network
# with TCP 80/443 passthrough and HTTPS health checks against var.health_path (2xx only).
locals {
  network_zone = (
    var.location == "ash" ? "us-east" :
    var.location == "hil" ? "us-west" :
    var.location == "sin" ? "ap-southeast" :
    "eu-central"
  )
}

resource "hcloud_network" "lb" {
  name     = "${var.app_name}-lb-net"
  ip_range = "10.10.0.0/16"
  labels = {
    managed_by = "opscrew"
    app        = var.app_name
  }
}

resource "hcloud_network_subnet" "lb" {
  network_id   = hcloud_network.lb.id
  type         = "cloud"
  network_zone = local.network_zone
  ip_range     = "10.10.1.0/24"
}

resource "hcloud_server_network" "servers" {
  for_each   = var.server_ids
  server_id  = each.value
  network_id = hcloud_network.lb.id
  depends_on = [hcloud_network_subnet.lb]
}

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

resource "hcloud_load_balancer_network" "app" {
  load_balancer_id = hcloud_load_balancer.app.id
  network_id       = hcloud_network.lb.id
  depends_on       = [hcloud_network_subnet.lb]
}

resource "hcloud_load_balancer_target" "servers" {
  for_each         = var.server_ids
  type             = "server"
  load_balancer_id = hcloud_load_balancer.app.id
  server_id        = each.value
  use_private_ip   = true
  depends_on       = [hcloud_load_balancer_network.app, hcloud_server_network.servers]
}

resource "hcloud_load_balancer_service" "http" {
  load_balancer_id = hcloud_load_balancer.app.id
  protocol         = "tcp"
  listen_port      = 80
  destination_port = 80
  proxyprotocol    = false

  health_check {
    protocol = "http"
    port     = 443
    interval = var.health_interval_seconds
    timeout  = 5
    retries  = 3
    http {
      domain       = var.domain
      path         = var.health_path
      status_codes = ["2??"]
      tls          = true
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
    protocol = "http"
    port     = 443
    interval = var.health_interval_seconds
    timeout  = 5
    retries  = 3
    http {
      domain       = var.domain
      path         = var.health_path
      status_codes = ["2??"]
      tls          = true
    }
  }
}
