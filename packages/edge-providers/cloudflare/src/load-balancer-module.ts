// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolation syntax, not JS templates.
import type { EdgeProviderTerraformModule } from "@opscrew/contracts";

/**
 * Vendored Terraform/OpenTofu (>= 1.6 common dialect) Cloudflare Load Balancing module
 * using Cloudflare provider v5 syntax (`~> 5.27`, Feature 058 Wave A).
 */
export const CLOUDFLARE_LOAD_BALANCER_MODULE: EdgeProviderTerraformModule = {
  name: "cloudflare-load-balancer",
  files: {
    "versions.tf": `terraform {
  required_version = ">= 1.6.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.27"
    }
  }
}
`,
    "variables.tf": `variable "app_name" {
  description = "App name used to name the Cloudflare Load Balancer pool."
  type        = string
}

variable "account_id" {
  description = "Cloudflare account ID."
  type        = string
}

variable "zone_id" {
  description = "Cloudflare DNS zone ID."
  type        = string
}

variable "domain" {
  description = "Fully qualified domain name served by Cloudflare Load Balancing."
  type        = string
}

variable "origins" {
  description = "Map of server name to public IPv4 address for load-balanced web copies."
  type        = map(string)
}

variable "health_path" {
  description = "HTTPS health-check path probed by Cloudflare monitors."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Interval in seconds between Cloudflare health checks (>= 60 on Free/Pro)."
  type        = number
  default     = 60
}

variable "steering_policy" {
  description = "Cloudflare Load Balancer steering policy (random, dynamic_latency, geo, off)."
  type        = string
  default     = "random"
}

variable "enable_load_balancer" {
  description = "Create the Cloudflare Load Balancer hostname record. Set false during pre-cutover preparation or rollback so DNS stays on the front server while monitors verify origin health."
  type        = bool
  default     = true
}
`,
    "main.tf": `# Managed by OpsCrew (Feature 058): Cloudflare Load Balancing (provider v5 syntax).
resource "cloudflare_load_balancer_monitor" "app" {
  account_id     = var.account_id
  type           = "https"
  method         = "GET"
  path           = var.health_path
  port           = 443
  interval       = var.health_interval_seconds
  timeout        = 5
  retries        = 2
  expected_codes = "2xx"
  header = {
    Host = [var.domain]
  }
  description = "OpsCrew health monitor for \${var.app_name}"
}

resource "cloudflare_load_balancer_pool" "app" {
  account_id = var.account_id
  name       = "\${var.app_name}-pool"
  monitor    = cloudflare_load_balancer_monitor.app.id

  origins = [
    for name, ip in var.origins : {
      name    = name
      address = ip
      enabled = true
      weight  = 1
    }
  ]
}

resource "cloudflare_load_balancer" "app" {
  count           = var.enable_load_balancer ? 1 : 0
  zone_id         = var.zone_id
  name            = var.domain
  fallback_pool   = cloudflare_load_balancer_pool.app.id
  default_pools   = [cloudflare_load_balancer_pool.app.id]
  proxied         = true
  steering_policy = var.steering_policy
  description     = "OpsCrew multi-origin load balancer for \${var.app_name}"
}
`,
    "outputs.tf": `output "load_balancer_id" {
  value = one(cloudflare_load_balancer.app[*].id)
}

output "load_balancer_hostname" {
  value = var.domain
}

output "pool_id" {
  value = cloudflare_load_balancer_pool.app.id
}

output "monitor_id" {
  value = cloudflare_load_balancer_monitor.app.id
}
`,
  },
};
