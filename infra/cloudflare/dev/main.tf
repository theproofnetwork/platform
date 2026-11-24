# The dev environment. See ../README.md.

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
    key          = "dev.tfstate"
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
  environment                = "dev"
  team_name                  = "fragrant-shape-3d50"
  postgres_ca_certificate_id = "3c76d5a2-69c1-4cb9-a0b1-b6cafc1faeac"
  passwords                  = var.passwords
  keep_forever               = false
  agent_token_id             = "bcfc22fd-77f7-45c8-9a54-d3a3a888afca"
  web_host = {
    name         = "proofexchange-web-dev.yannick-funke.workers.dev"
    members_only = true
  }
  verify_route = {
    host           = "proofexchange-verify-dev.yannick-funke.workers.dev"
    nodes_token_id = "6819d861-b191-4916-9d40-13003d162b80"
  }
  postgres_route = {
    host        = "pg-dev.proofexchange.org"
    zone_id     = "e7eaca14fd22355b4e488e7847bd16d7"
    owner_email = var.owner_email
  }
}

variable "owner_email" { type = string }

output "worker_bindings" { value = module.environment.worker_bindings }
