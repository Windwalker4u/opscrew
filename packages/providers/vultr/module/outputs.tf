output "ipv4_address" {
  description = "Public IPv4 address of the instance."
  value       = vultr_instance.this.main_ip
}

output "ipv6_address" {
  description = "Public IPv6 address of the instance, shortened, or null when it has none."
  value       = vultr_instance.this.v6_main_ip != "" ? try(cidrhost("${vultr_instance.this.v6_main_ip}/128", 0), vultr_instance.this.v6_main_ip) : null
}

output "server_id" {
  description = "Vultr instance id (UUID)."
  value       = vultr_instance.this.id
}

output "server_name" {
  description = "Vultr instance label."
  value       = vultr_instance.this.label
}

output "ssh_key_id" {
  description = "Id of the deploy key, for the app's other servers on Vultr."
  value       = local.ssh_key_id
}

output "wanted_firewall" {
  description = "The firewall OpsCrew's Vultr connector reconciles after every apply: its name, description, server ids and rules."
  value       = terraform_data.firewall.input
}
