# Infrastructure: what code drives what

Part of the [diagrams](README.md). A proposal: see [../infrastructure.md](../infrastructure.md) for the gaps and the order of work. **Green** is what exists as code today; **orange** is manual or missing today and would become code.

```mermaid
flowchart TB
    classDef exists fill:#e9f7ef,stroke:#1e8449,color:#000
    classDef todo fill:#fef5e7,stroke:#b9770e,color:#000,stroke-dasharray: 5 4
    classDef ext fill:#f2f3f4,stroke:#7f8c8d,color:#000

    subgraph TOFU["OpenTofu: the long-lived substrate (to build)"]
        DNS["Cloudflare<br/>zone, records, TLS, rules"]:::todo
        HOST["Host or VM<br/>network, firewall, volumes"]:::todo
        AWS["AWS for the runner<br/>IAM with tag conditions, network,<br/>budgets, quotas, sweeper, static IP"]:::todo
        BUCKETS["Buckets<br/>evidence, backups, state,<br/>submission snapshots"]:::todo
        REG["Image registry"]:::todo
    end

    subgraph PACK["Packer (later, when boot time hurts)"]
        AMI["AMI<br/>Docker and optionally the<br/>pinned verifier image"]:::todo
    end

    subgraph CIB["GitHub Actions"]
        TEST["tests, lint, audit<br/>(runner has it; platform and<br/>Lean verifier do not)"]:::todo
        BUILD["build and push images<br/>by digest (missing)"]:::todo
        DEPLOY["deploy over Tailscale<br/>(manual workflow exists)"]:::exists
    end

    subgraph COMP["docker compose on each host"]
        SVC["web and api, worker, postgres<br/>(compose file exists)"]:::exists
        MORE["runner image, backups, board<br/>(missing; the runner binary exists)"]:::todo
    end

    subgraph RUNTIME["Created at run time by the runner, not by OpenTofu"]
        VM["one VM and security group per run<br/>tagged, destroyed after the run<br/>(AWS SDK calls exist)"]:::exists
    end

    SECRETS["SOPS with age<br/>(env files and repo secrets today)"]:::todo
    STATE["OpenTofu state in S3, locked and encrypted<br/>(none today)"]:::todo

    TOFU --> STATE
    BUILD --> REG
    BUILD -->|"digests"| SVC
    DEPLOY --> SVC
    DEPLOY --> MORE
    HOST --- SVC
    DNS --- SVC
    AMI --> VM
    AWS -->|"guardrails: IAM, quotas, budgets"| VM
    SVC -->|"runner API"| MORE
    MORE -->|"creates and destroys"| VM
    SECRETS -.-> SVC
    SECRETS -.-> MORE
    BUCKETS -.-> SVC
```

**The boundary:** OpenTofu manages what lives for months; the runner creates and destroys what lives for minutes, inside guardrails that OpenTofu sets. The same modules and images provision staging and disposable copies ([../staging.md](../staging.md)).
