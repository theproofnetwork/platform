# The prod environment. See ../README.md.

terraform {
  required_version = "~> 1.13"
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29"
    }
  }
  # Encrypted before it leaves this machine: the state holds passwords.
  encryption {
    key_provider "pbkdf2" "passphrase" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "state" {
      keys = key_provider.pbkdf2.passphrase
    }
    state {
      method   = method.aes_gcm.state
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
  backend "s3" {
    bucket       = "proofexchange-tofu-state"
    key          = "prod.tfstate"
    region       = "auto"
    use_lockfile = true
    # R2 instead of AWS. The endpoint and its key come from the environment.
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
    use_path_style              = true
  }
}

variable "state_passphrase" {
  type      = string
  sensitive = true
}

variable "passwords" {
  type      = object({ app = string, verify = string })
  sensitive = true
}

# From CLOUDFLARE_API_TOKEN.
provider "cloudflare" {}

module "environment" {
  source                     = "../environment"
  account_id                 = "2471e795cf2fe83986f684c4b94e6939"
  environment                = "prod"
  team_name                  = "fragrant-shape-3d50"
  postgres_ca_certificate_id = "3c76d5a2-69c1-4cb9-a0b1-b6cafc1faeac"
  passwords                  = var.passwords
  # Once on, this can't be undone for what is stored.
  keep_forever = true
  web_host = {
    # Still to be decided: the production domain (spec-questions.md).
    name         = "proofexchange-web.yannick-funke.workers.dev"
    members_only = true
  }
}

# Made by hand before there was code; its token runs on the VPS.
import {
  to = module.environment.cloudflare_zero_trust_tunnel_cloudflared.postgres
  id = "2471e795cf2fe83986f684c4b94e6939/ccfca990-41d7-4708-aef9-eadf9bd1cd7d"
}

output "worker_bindings" { value = module.environment.worker_bindings }
