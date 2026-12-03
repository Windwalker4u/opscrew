variable "app_name" {
  description = "App name used to name and label the Hetzner Cloud Load Balancer."
  type        = string
}

variable "location" {
  description = "Hetzner Cloud location (for example nbg1, fsn1, hel1)."
  type        = string
}

variable "load_balancer_type" {
  description = "Hetzner Cloud Load Balancer type (lb11, lb21, lb31)."
  type        = string
  default     = "lb11"
}

variable "algorithm" {
  description = "Load-balancing algorithm (round_robin or least_connections)."
  type        = string
  default     = "round_robin"
}

variable "server_ids" {
  description = "Map of server name to Hetzner Cloud server ID for backend web origins (including the front server)."
  type        = map(number)
}

variable "domain" {
  description = "Hostname sent in the HTTPS health check Host header and SNI."
  type        = string
  default     = ""
}

variable "health_path" {
  description = "HTTPS path probed on port 443 for target health checks (expects 2xx)."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Interval in seconds between target health probes."
  type        = number
  default     = 15
}
