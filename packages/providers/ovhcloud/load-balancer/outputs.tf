output "load_balancer_id" {
  value = ovh_cloud_loadbalancer.app.id
}

output "load_balancer_ipv4" {
  value = ovh_cloud_loadbalancer.app.floating_ip.ip
}
