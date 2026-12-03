# Managed by OpsCrew (Feature 058): OVHcloud Public Cloud Load Balancer using the current
# `ovh_cloud_loadbalancer` resource family (Octavia API v2) with a dedicated private network/subnet,
# dynamic flavor lookup by size name, and HTTPS health monitors probing var.health_path (2xx).
locals {
  flavor_id = one([
    for f in data.ovh_cloud_project_loadbalancer_flavors.this.flavors : f.id
    if lower(f.name) == lower(var.flavor_name)
  ])
}

data "ovh_cloud_project_loadbalancer_flavors" "this" {
  service_name = var.service_name
  region_name  = var.region_name
}

resource "ovh_cloud_project_network_private" "lb" {
  service_name = var.service_name
  name         = "${var.app_name}-lb-net"
  regions      = [var.region_name]
}

resource "ovh_cloud_project_network_private_subnet" "lb" {
  service_name = var.service_name
  network_id   = ovh_cloud_project_network_private.lb.id
  region       = var.region_name
  network      = "10.10.2.0/24"
  start        = "10.10.2.10"
  end          = "10.10.2.250"
  dhcp         = true
}

resource "ovh_cloud_loadbalancer" "app" {
  service_name = var.service_name
  region_name  = var.region_name
  name         = "${var.app_name}-lb"

  flavor = {
    id = local.flavor_id
  }

  network = {
    private = {
      network = {
        id        = ovh_cloud_project_network_private.lb.id
        subnet_id = ovh_cloud_project_network_private_subnet.lb.id
      }
      floating_ip_create = {
        description = "OpsCrew LB floating IP for ${var.app_name}"
      }
    }
  }
}

resource "ovh_cloud_loadbalancer_pool" "http" {
  service_name    = var.service_name
  region_name     = var.region_name
  loadbalancer_id = ovh_cloud_loadbalancer.app.id
  name            = "${var.app_name}-http-pool"
  algorithm       = var.algorithm
  protocol        = "TCP"

  health_monitor {
    type             = "HTTPS"
    delay            = var.health_interval_seconds
    timeout          = 5
    max_retries      = 3
    max_retries_down = 3

    http_configuration {
      url_path       = var.health_path
      http_method    = "GET"
      expected_codes = "200"
    }
  }
}

resource "ovh_cloud_loadbalancer_pool" "https" {
  service_name    = var.service_name
  region_name     = var.region_name
  loadbalancer_id = ovh_cloud_loadbalancer.app.id
  name            = "${var.app_name}-https-pool"
  algorithm       = var.algorithm
  protocol        = "TCP"

  health_monitor {
    type             = "HTTPS"
    delay            = var.health_interval_seconds
    timeout          = 5
    max_retries      = 3
    max_retries_down = 3

    http_configuration {
      url_path       = var.health_path
      http_method    = "GET"
      expected_codes = "200"
    }
  }
}

resource "ovh_cloud_loadbalancer_pool_member" "http" {
  for_each      = var.member_ips
  service_name  = var.service_name
  region_name   = var.region_name
  pool_id       = ovh_cloud_loadbalancer_pool.http.id
  name          = "${each.key}-http"
  address       = each.value
  protocol_port = 80
}

resource "ovh_cloud_loadbalancer_pool_member" "https" {
  for_each      = var.member_ips
  service_name  = var.service_name
  region_name   = var.region_name
  pool_id       = ovh_cloud_loadbalancer_pool.https.id
  name          = "${each.key}-https"
  address       = each.value
  protocol_port = 443
}

resource "ovh_cloud_loadbalancer_listener" "http" {
  service_name    = var.service_name
  region_name     = var.region_name
  loadbalancer_id = ovh_cloud_loadbalancer.app.id
  default_pool_id = ovh_cloud_loadbalancer_pool.http.id
  name            = "${var.app_name}-http"
  protocol        = "TCP"
  port            = 80
}

resource "ovh_cloud_loadbalancer_listener" "https" {
  service_name    = var.service_name
  region_name     = var.region_name
  loadbalancer_id = ovh_cloud_loadbalancer.app.id
  default_pool_id = ovh_cloud_loadbalancer_pool.https.id
  name            = "${var.app_name}-https"
  protocol        = "TCP"
  port            = 443
}
