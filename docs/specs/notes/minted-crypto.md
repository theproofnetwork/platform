# Why not an actual minted cryptocurrency (for now)

- **Legal:** once coins are transferable and have a market value, they stop being play money. They become event contracts / gambling (Polymarket was fined by the CFTC and blocked US users for years), and possibly securities or MiCA crypto-assets with AML/KYC duties. Our users are global, incl. US and EU, so this needs a lawyer first.
- **No trust gained:** the platform is trusted anyway (see vision), and verification and resolution happen off-chain on our machines. The chain would only record our own verdict, so we'd pay for wallets, fees and complexity without getting trustlessness.
- **Voiding conflicts with on-chain settlement:** trades after a passing submission are voided, but on-chain transfers can't be undone. We'd have to escrow everything until resolution, or match off-chain and settle later.

Alternative: an internal ledger with explicit mint/burn entries and a published hash chain gives most of the auditability. A balance snapshot can still become a capped token later.
