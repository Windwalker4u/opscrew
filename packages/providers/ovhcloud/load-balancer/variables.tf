variable "app_name" {
  description = "App name used to name the OVHcloud Octavia Load Balancer."
  type        = string
}

variable "service_name" {
  description = "OVHcloud Public Cloud project ID."
  type        = string
}

variable "region_name" {
  description = "OVHcloud Public Cloud region (for example GRA11, SBG5)."
  type        = string
}

variable "flavor_id" {
  description = "OVHcloud Octavia load balancer flavor UUID."
  type        = string
}

variable "algorithm" {
  description = "Octavia pool algorithm (ROUND_ROBIN, LEAST_CONNECTIONS, or SOURCE_IP)."
  type        = string
  default     = "ROUND_ROBIN"
}

variable "network_id" {
  description = "OVHcloud private network UUID."
  type        = string
}

variable "subnet_id" {
  description = "OVHcloud private subnet UUID."
  type        = string
}

variable "member_ips" {
  description = "Map of server name to IPv4 address for Octavia pool members."
  type        = map(string)
}
