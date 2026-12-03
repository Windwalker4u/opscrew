# Managed by OpsCrew (Feature 058): OVHcloud Public Cloud Load Balancer (Octavia).
resource "ovh_cloud_project_loadbalancer" "app" {
  service_name = var.service_name
  region_name  = var.region_name
  flavor_id    = var.flavor_id
  name         = "${var.app_name}-lb"

  network = {
    private = {
      network = {
        id        = var.network_id
        subnet_id = var.subnet_id
      }
      floating_ip_create = {
        description = "OpsCrew LB floating IP for ${var.app_name}"
      }
    }
  }

  listeners = [
    {
      name     = "${var.app_name}-http"
      protocol = "tcp"
      port     = 80
      pool = {
        name      = "${var.app_name}-http-pool"
        algorithm = var.algorithm
        protocol  = "tcp"
        members = [
          for name, ip in var.member_ips : {
            name          = name
            address       = ip
            protocol_port = 80
          }
        ]
      }
    },
    {
      name     = "${var.app_name}-https"
      protocol = "tcp"
      port     = 443
      pool = {
        name      = "${var.app_name}-https-pool"
        algorithm = var.algorithm
        protocol  = "tcp"
        members = [
          for name, ip in var.member_ips : {
            name          = name
            address       = ip
            protocol_port = 443
          }
        ]
      }
    }
  ]
}
