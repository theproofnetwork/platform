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
  account_id                 = "a5919e89cd62948d92e662cacb7f7efa"
  environment                = "dev"
  team_name                  = "wild-lake-8b02"
  postgres_ca_certificate_id = "8405a7cf-b1eb-4a57-a00b-d684fc6a0863"
  passwords                  = var.passwords
  keep_forever               = false
  agent_token_id             = "c3f5fde3-08a4-4a63-84d9-d3c85fe7b065"
  web_host = {
    # The Worker's own custom domain (platform/cloudflare.config.ts). Not behind Access:
    # a shared login in the Worker keeps it private (SITE_USER, SITE_PASSWORD, server/site-gate.ts).
    name         = "staging.qedmarket.com"
    members_only = false
  }
  verify_route = {
    host           = "proofexchange-verify-dev.proofmarket.workers.dev"
    nodes_token_id = "d8ba59c8-82a5-4788-9321-255fe3475aab"
  }
  postgres_route = {
    host        = "pg-dev.qedmarket.com"
    zone_id     = "77cde78d385a431cf359d7b3204612bc"
    owner_email = var.owner_email
    # "proofexchange dev deploys", made by hand on 2026-12-07, until 2027-12-07: Deploy dev's migrations (#453).
    deploy_token_id = "3502b622-2f61-4802-af26-6c7b0e3d4756"
  }
}

variable "owner_email" { type = string }

output "worker_bindings" { value = module.environment.worker_bindings }
