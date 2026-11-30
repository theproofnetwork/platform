# Mail DNS of qedmarket.com: what lets Resend send as the domain, and the DMARC policy. One per
# domain, shared by staging and production, so its own root with its own state. See ../README.md.
#
# Not here: Cloudflare Email Routing's own records (the root MX records and the cf2024-1 DKIM key,
# read-only in the API) and its rules, set in the dashboard: benedict@ and yannick@ forward to their
# owners, and the catch-all runs the Email Worker qedmarket-mail-catchall, which forwards to both.

terraform {
  required_version = "~> 1.13"
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29"
    }
  }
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
    key          = "mail.tfstate"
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

# From CLOUDFLARE_API_TOKEN.
provider "cloudflare" {}

locals {
  zone_id = "77cde78d385a431cf359d7b3204612bc" # qedmarket.com
  # The records Resend asks for (domain qedmarket.com, region eu-west-1). Its dashboard shows them;
  # if Resend's domain is ever made again, its new DKIM key goes here.
  resend = "Resend: mail sent as qedmarket.com (OpenTofu, infra/cloudflare/mail)"
}

# Resend signs with this key; DKIM passes aligned with the From domain.
resource "cloudflare_dns_record" "resend_dkim" {
  zone_id = local.zone_id
  name    = "resend._domainkey.qedmarket.com"
  type    = "TXT"
  content = "\"p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCphp3enmmKQlmwKhuCHIKGf7jkcbwdihCXNytxvhf/h2Ha8NivLXBgS77iaKZRPnOADTq0dROvfoVIfZN+NOk8G9VH/rOqoaULQMbJ1qRgx9pdbZf997Nd4ussPpU4SyxnJ1pNvOW34QJ1AXhZAmOO/n1g7WO1rcfy6bu3RxlgZwIDAQAB\""
  ttl     = 1
  comment = local.resend
}

# The return path (MAIL FROM) is send.qedmarket.com: bounces come back here, and SPF passes for it,
# aligned with qedmarket.com under relaxed alignment.
resource "cloudflare_dns_record" "resend_bounce_mx" {
  zone_id  = local.zone_id
  name     = "send.qedmarket.com"
  type     = "MX"
  content  = "feedback-smtp.eu-west-1.amazonses.com"
  priority = 10
  ttl      = 1
  comment  = local.resend
}

resource "cloudflare_dns_record" "resend_spf" {
  zone_id = local.zone_id
  name    = "send.qedmarket.com"
  type    = "TXT"
  content = "\"v=spf1 include:amazonses.com ~all\""
  ttl     = 1
  comment = local.resend
}

# Resend's tracking domain. Open and click tracking are off in Resend; Resend still checks the record.
resource "cloudflare_dns_record" "resend_tracking" {
  zone_id = local.zone_id
  name    = "rsend.qedmarket.com"
  type    = "CNAME"
  content = "send.forge.rmta.net"
  proxied = false
  ttl     = 1
  comment = local.resend
}

# Nothing sends with qedmarket.com itself as the return path; Email Routing forwards with its own
# SPF (SRS), which this names.
resource "cloudflare_dns_record" "root_spf" {
  zone_id = local.zone_id
  name    = "qedmarket.com"
  type    = "TXT"
  content = "\"v=spf1 include:_spf.mx.cloudflare.net ~all\""
  ttl     = 1
  comment = "SPF of the domain itself (OpenTofu, infra/cloudflare/mail)"
}

# Mail as qedmarket.com or any subdomain that fails both aligned DKIM and SPF goes to spam.
# Aggregate reports go to dmarc@, which Email Routing forwards. Once they show only Resend
# passing for a few weeks, p=reject is the next step.
resource "cloudflare_dns_record" "dmarc" {
  zone_id = local.zone_id
  name    = "_dmarc.qedmarket.com"
  type    = "TXT"
  content = "\"v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc@qedmarket.com\""
  ttl     = 1
  comment = "DMARC: only Resend sends as this domain (OpenTofu, infra/cloudflare/mail)"
}

