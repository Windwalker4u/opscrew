output "ipv4_address" {
  description = "Public IPv4 address of the Scaleway instance."
  value       = scaleway_instance_ip.ipv4.address
}

output "ipv6_address" {
  description = "Public IPv6 address of the Scaleway instance, or null when it has none."
  value       = scaleway_instance_ip.ipv6.address != "" ? scaleway_instance_ip.ipv6.address : try(cidrhost(scaleway_instance_ip.ipv6.prefix, 1), null)
}

output "server_id" {
  description = "Zonal Scaleway instance id (<zone>/<uuid>)."
  value       = scaleway_instance_server.this.id
}

output "server_name" {
  description = "Scaleway instance name."
  value       = scaleway_instance_server.this.name
}

output "ssh_key_id" {
  description = "Public half of the deploy key, for the app's other servers on Scaleway."
  value       = local.ssh_key_id
}
