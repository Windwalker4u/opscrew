locals {
  # coalesce's result is known not to be null before apply, so another server's count (below) is
  # known when it gets this id.
  ssh_key_id = coalesce(var.ssh_key_id, one(linode_sshkey.deploy[*].id))

  ssh_ipv4  = [for cidr in var.ssh_allowed_cidrs : cidr if !strcontains(cidr, ":")]
  ssh_ipv6  = [for cidr in var.ssh_allowed_cidrs : cidr if strcontains(cidr, ":")]
  http_ipv4 = [for cidr in var.http_allowed_cidrs : cidr if !strcontains(cidr, ":")]
  http_ipv6 = [for cidr in var.http_allowed_cidrs : cidr if strcontains(cidr, ":")]

  web_rules = [
    { label = "allow-http", protocol = "TCP", ports = "80" },
    { label = "allow-https", protocol = "TCP", ports = "443" },
    { label = "allow-http3", protocol = "UDP", ports = "443" },
  ]

  # The scheduled check's key goes in as a second authorized key (YAML-quoted); none without it.
  user_data = base64encode(templatefile("${path.module}/cloud-init.yaml.tftpl", {
    ssh_public_key  = var.ssh_public_key
    check_key_entry = var.check_key_line == "" ? "" : "\n      - ${jsonencode(var.check_key_line)}"
    web             = var.web
  }))
}

# One deploy key serves all the app's servers, so another server of the app passes the app
# server's key (ssh_key_id) and none is created here.
resource "linode_sshkey" "deploy" {
  count   = var.ssh_key_id == null ? 1 : 0
  label   = "${var.name}-deploy"
  ssh_key = trimspace(var.ssh_public_key)
}

resource "linode_firewall" "this" {
  label           = "${var.name}-firewall"
  inbound_policy  = "DROP"
  outbound_policy = "ACCEPT"
  tags            = concat([var.app_tag], var.shared_tags)

  # SSH from the allowed networks; no rule once public SSH is closed (an empty list).
  dynamic "inbound" {
    for_each = length(var.ssh_allowed_cidrs) == 0 ? [] : [1]
    content {
      label    = "allow-ssh"
      action   = "ACCEPT"
      protocol = "TCP"
      ports    = "22"
      ipv4     = length(local.ssh_ipv4) > 0 ? local.ssh_ipv4 : null
      ipv6     = length(local.ssh_ipv6) > 0 ? local.ssh_ipv6 : null
    }
  }

  # Ports 80 and 443, only on a server that serves the web.
  dynamic "inbound" {
    for_each = var.web ? local.web_rules : []
    content {
      label    = inbound.value.label
      action   = "ACCEPT"
      protocol = inbound.value.protocol
      ports    = inbound.value.ports
      ipv4     = length(local.http_ipv4) > 0 ? local.http_ipv4 : null
      ipv6     = length(local.http_ipv6) > 0 ? local.http_ipv6 : null
    }
  }

  inbound {
    label    = "allow-icmp"
    action   = "ACCEPT"
    protocol = "ICMP"
    ipv4     = ["0.0.0.0/0"]
    ipv6     = ["::/0"]
  }

  # WireGuard answers nothing without a valid key, and devices roam, so it is open to all.
  dynamic "inbound" {
    for_each = var.wireguard_port[*]
    content {
      label    = "allow-wireguard"
      action   = "ACCEPT"
      protocol = "UDP"
      ports    = tostring(inbound.value)
      ipv4     = ["0.0.0.0/0"]
      ipv6     = ["::/0"]
    }
  }

  lifecycle {
    # The instance attaches this firewall at creation via firewall_id; Linode mirrors that
    # attachment into linodes, which is not set here.
    ignore_changes = [linodes]
  }
}

resource "linode_instance" "this" {
  label           = var.name
  region          = var.location
  type            = var.server_type
  image           = var.image
  backups_enabled = var.backups
  authorized_keys = [trimspace(var.ssh_public_key)]
  firewall_id     = linode_firewall.this.id
  tags            = concat([var.app_tag], var.shared_tags)
  resize_disk     = true

  metadata {
    user_data = local.user_data
  }

  lifecycle {
    # Changing these would rebuild the instance and wipe its disk; OpsCrew never does that silently.
    ignore_changes = [metadata, image, authorized_keys]
  }
}
