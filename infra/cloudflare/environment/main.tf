# One environment on Cloudflare: everything but the Workers themselves, which their own
# configuration deploys (platform/cloudflare.config.ts, platform/wrangler.verify.jsonc).

terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

variable "account_id" { type = string }

variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "dev or prod"
  }
}

variable "postgres_ca_certificate_id" {
  description = "The uploaded infra/postgres/ca.crt, shared by both environments."
  type        = string
}

variable "passwords" {
  description = "The database roles' passwords, from a private file. Never in git."
  type        = object({ app = string, verify = string })
  sensitive   = true
}

variable "team_name" {
  description = "The Zero Trust team, <name>.cloudflareaccess.com."
  type        = string
}

variable "web_host" {
  description = "Where the web Worker answers, and whether only members may see it."
  type        = object({ name = string, members_only = bool })
}

variable "postgres_route" {
  description = "A hostname for migrations, behind Access. Null: none. deploy_token_id: the Access service token of the deploy workflows (made by hand, its secret in GitHub; platform/scripts/ci-migrate.sh). owner_email: who else may use it."
  type = object({
    host            = string
    zone_id         = string
    owner_email     = optional(string)
    deploy_token_id = optional(string)
  })
  default = null
}

variable "keep_forever" {
  description = "Lock snapshots and evidence, so nobody can delete or replace them."
  type        = bool
}

locals {
  name   = "proofexchange-${var.environment}"
  tunnel = "pg-${var.environment}"
}

# -- database ---------------------------------------------------------------------------

resource "cloudflare_zero_trust_tunnel_cloudflared" "postgres" {
  account_id = var.account_id
  name       = local.tunnel
  config_src = "cloudflare"
  lifecycle {
    # Its token runs on the VPS: a new tunnel would cut the database off.
    prevent_destroy = true
  }
}

resource "cloudflare_connectivity_directory_service" "postgres" {
  account_id   = var.account_id
  name         = "proofexchange-${local.tunnel}"
  type         = "tcp"
  tcp_port     = 5432
  app_protocol = "postgresql"
  host = {
    hostname         = "${local.tunnel}.internal"
    resolver_network = { tunnel_id = cloudflare_zero_trust_tunnel_cloudflared.postgres.id }
  }
  tls_settings = {
    certificate_authority  = var.postgres_ca_certificate_id
    cert_verification_mode = "verify_full"
  }
}

# One per role: `verify` can't touch markets (platform/src/db/grants.ts).
resource "cloudflare_hyperdrive_config" "role" {
  for_each   = toset(["app", "verify"])
  account_id = var.account_id
  name       = "${local.name}-${each.key}"
  origin = {
    scheme     = "postgresql"
    database   = "proofexchange"
    user       = each.key
    password   = var.passwords[each.key]
    service_id = cloudflare_connectivity_directory_service.postgres.id
  }
  # A cached price or balance would be wrong.
  caching                 = { disabled = true }
  origin_connection_limit = 10
}

# -- storage ----------------------------------------------------------------------------

resource "cloudflare_r2_bucket" "files" {
  account_id = var.account_id
  name       = local.name
  location   = "weur"
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket_lifecycle" "files" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.files.name
  rules = [
    {
      id         = "Default Multipart Abort Rule"
      enabled    = true
      conditions = { prefix = "" }
      abort_multipart_uploads_transition = {
        condition = { type = "Age", max_age = 604800 }
      }
    },
    {
      # Files between the groups of a run.
      id         = "work-files"
      enabled    = true
      conditions = { prefix = "work/" }
      delete_objects_transition = {
        condition = { type = "Age", max_age = 604800 }
      }
    },
    {
      # Exports their submitters uploaded (issue #33): a submission takes one up to 3 days old, and a verdict
      # keeps only its hash. Not locked, so junk goes too.
      id         = "uploads"
      enabled    = true
      conditions = { prefix = "uploads/" }
      delete_objects_transition = {
        condition = { type = "Age", max_age = 604800 }
      }
      abort_multipart_uploads_transition = {
        condition = { type = "Age", max_age = 86400 }
      }
    },
  ]
}

# Browsers upload exports straight to the bucket on a presigned URL (issue #33). Only a PUT, only from the
# site, and the ETag is what a page may read back. Only the main host: the web Worker has no preview hosts
# (`previewUrls: false` in platform/cloudflare.config.ts), and a local `dev:workers` signs for no store.
# The URL's signature, not the origin, is what guards the bucket.
resource "cloudflare_r2_bucket_cors" "files" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.files.name
  rules = [{
    id = "export-uploads"
    allowed = {
      methods = ["PUT"]
      origins = ["https://${var.web_host.name}"]
      headers = ["content-type", "x-amz-checksum-sha256"]
    }
    expose_headers  = ["ETag"]
    max_age_seconds = 3600
  }]
}

resource "cloudflare_r2_bucket_lock" "files" {
  count       = var.keep_forever ? 1 : 0
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.files.name
  # In the order Cloudflare returns them, or every plan would swap them.
  rules = [for prefix in ["evidence/", "snapshots/"] : {
    id        = trimsuffix(prefix, "/")
    enabled   = true
    prefix    = prefix
    condition = { type = "Indefinite" }
  }]
}

# -- who may see it ---------------------------------------------------------------------

variable "agent_token_id" {
  type        = string
  default     = null
  description = "The Access service token of the agent. Made by hand: its secret is shown once, and the provider would make another."
}

resource "cloudflare_zero_trust_access_application" "web" {
  count                = var.web_host.members_only ? 1 : 0
  account_id           = var.account_id
  name                 = "proofexchange ${var.environment}"
  type                 = "self_hosted"
  domain               = var.web_host.name
  session_duration     = "168h"
  app_launcher_visible = false
  destinations = [
    { type = "public", uri = var.web_host.name },
    { type = "public", uri = "*-${var.web_host.name}" },
  ]
  policies = var.agent_token_id == null ? [] : [
    {
      name       = "proofexchange ${var.environment} agent"
      decision   = "non_identity"
      precedence = 1
      include    = [{ service_token = { token_id = var.agent_token_id } }]
    },
  ]
  # Who may look is added by hand (all account members): the provider doesn't know that
  # rule and drops it silently, so any update from here would lock everyone out.
  lifecycle {
    ignore_changes = all
  }
}

variable "verify_route" {
  type        = object({ host = string, nodes_token_id = string })
  default     = null
  description = "Where the verification Worker answers, and the nodes' Access service token (made by hand, like the agent's). Null: not behind Access."
}

resource "cloudflare_zero_trust_access_application" "verify" {
  count                = var.verify_route == null ? 0 : 1
  account_id           = var.account_id
  name                 = "proofexchange verify-${var.environment}"
  type                 = "self_hosted"
  domain               = var.verify_route.host
  session_duration     = "24h"
  app_launcher_visible = false
  # Nodes are told, not sent to a login page.
  service_auth_401_redirect = true
  destinations = [
    { type = "public", uri = var.verify_route.host },
    { type = "public", uri = "*-${var.verify_route.host}" },
  ]
  policies = [
    {
      name       = "nodes"
      decision   = "non_identity"
      precedence = 1
      include    = [{ service_token = { token_id = var.verify_route.nodes_token_id } }]
    },
  ]
}

resource "cloudflare_zero_trust_access_application" "postgres" {
  count                = var.postgres_route == null ? 0 : 1
  account_id           = var.account_id
  name                 = "proofexchange ${local.tunnel}"
  type                 = "self_hosted"
  domain               = var.postgres_route.host
  session_duration     = "24h"
  app_launcher_visible = false
  destinations         = [{ type = "public", uri = var.postgres_route.host }]
  # Each only when it is set, in this order.
  policies = [for i, p in concat(
    var.agent_token_id == null ? [] : [{
      name     = "migrations agent"
      decision = "non_identity"
      include  = [{ service_token = { token_id = var.agent_token_id } }]
    }],
    var.postgres_route.deploy_token_id == null ? [] : [{
      name     = "deploys"
      decision = "non_identity"
      include  = [{ service_token = { token_id = var.postgres_route.deploy_token_id } }]
    }],
    var.postgres_route.owner_email == null ? [] : [{
      name     = "owner"
      decision = "allow"
      include  = [{ email = { email = var.postgres_route.owner_email } }]
    }],
  ) : merge(p, { precedence = i + 1 })]
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "postgres" {
  count      = var.postgres_route == null ? 0 : 1
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.postgres.id
  config = {
    ingress = [
      {
        hostname = var.postgres_route.host
        service  = "tcp://${local.tunnel}.internal:5432"
        origin_request = {
          # Checked again at the far end, so the tunnel never relies on the edge alone.
          access = {
            required  = true
            team_name = var.team_name
            aud_tag   = [cloudflare_zero_trust_access_application.postgres[0].aud]
          }
        }
      },
      { service = "http_status:404" },
    ]
  }
}

resource "cloudflare_dns_record" "postgres" {
  count   = var.postgres_route == null ? 0 : 1
  zone_id = var.postgres_route.zone_id
  name    = var.postgres_route.host
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.postgres.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
  comment = "proofexchange ${var.environment} Postgres, behind Access"
  # Never reachable before it is protected.
  depends_on = [cloudflare_zero_trust_access_application.postgres, cloudflare_zero_trust_tunnel_cloudflared_config.postgres]
}

# -- what the Workers' configuration needs ----------------------------------------------

output "worker_bindings" {
  value = {
    hyperdrive_app    = cloudflare_hyperdrive_config.role["app"].id
    hyperdrive_verify = cloudflare_hyperdrive_config.role["verify"].id
    bucket            = cloudflare_r2_bucket.files.name
  }
}
