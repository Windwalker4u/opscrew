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

variable "flavor_name" {
  description = "OVHcloud Octavia load balancer flavor name (small, medium, large); resolved to flavor_id in the region."
  type        = string
  default     = "small"
}

variable "algorithm" {
  description = "Octavia pool algorithm (ROUND_ROBIN, LEAST_CONNECTIONS, or SOURCE_IP)."
  type        = string
  default     = "ROUND_ROBIN"
}

variable "health_path" {
  description = "HTTPS health-check path probed by Octavia health monitors."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Interval in seconds between Octavia health-monitor probes."
  type        = number
  default     = 15
}

variable "member_ips" {
  description = "Map of server name to IPv4 address for Octavia pool members (including the front server)."
  type        = map(string)
}
