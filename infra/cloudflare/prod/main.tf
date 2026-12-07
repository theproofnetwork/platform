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
  account_id                 = "a5919e89cd62948d92e662cacb7f7efa"
  environment                = "prod"
  team_name                  = "wild-lake-8b02"
  postgres_ca_certificate_id = "8405a7cf-b1eb-4a57-a00b-d684fc6a0863"
  passwords                  = var.passwords
  # Once on, this can't be undone for what is stored.
  keep_forever = true
  web_host = {
    # The production web Worker's custom domain since 2026-11-30 (platform/cloudflare.config.ts, DEPLOY_ENV=prod),
    # www too. Not behind Access: the site is public, or behind the Worker's shared login (SITE_PASSWORD) while that is set.
    name         = "qedmarket.com"
    members_only = false
  }
  # Only the nodes reach the verification Worker. Its token was made by hand on 2026-11-30 and expires on
  # 2027-11-30 ("proofexchange prod nodes"; secret in ~/.config/proofexchange/proofmarket/prod-nodes-token.env).
  verify_route = {
    host           = "proofexchange-verify-prod.proofmarket.workers.dev"
    nodes_token_id = "5b9195a6-4d73-4b19-8805-3e33585bf922"
  }
  # For Deploy prod's migrations only (#453, platform/scripts/ci-migrate.sh). Its token "proofexchange prod deploys" was
  # made by hand on 2026-12-07 and expires on 2027-12-07; the secret is in the repository secrets PROD_DB_ACCESS_*.
  postgres_route = {
    host            = "pg-prod.qedmarket.com"
    zone_id         = "77cde78d385a431cf359d7b3204612bc"
    deploy_token_id = "99573250-24ab-45eb-9edc-7eefe9f6f0b5"
  }
}

output "worker_bindings" { value = module.environment.worker_bindings }
