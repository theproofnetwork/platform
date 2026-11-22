# Dependency audit, 2026-11-22

Known vulnerabilities in every third-party library, direct and transitive, on `main` at `3cce457` (still accurate at `93129a5`: no lockfile or verifier changes since). Scanned against the advisory databases as of 2026-11-22.

**Summary:**
- No critical findings anywhere.
- No high findings either, except in the verifier's `landrun`, which is built with an unsupported Go release (43 standard-library advisories).
- One low finding that reaches production: an old KaTeX copy renders the maths in user comments.

| Component | What was scanned | Tool | Critical | High | Other |
|---|---|---|---|---|---|
| Website (`platform/package-lock.json`) | 819 packages (311 production) | `npm audit --package-lock-only` | 0 | 0 | 11 moderate, 4 low |
| Runner (`runner/Cargo.lock`) | 342 crates | `cargo audit` | 0 | 0 | none (no unmaintained or unsound warnings) |
| Verifier: Ubuntu 24.04 layer (bubblewrap, git, jq, curl, zstd, ca-certificates and their libraries) | the `system` stage of `verifiers/lean/Dockerfile`, built locally | `trivy` 0.58.1, HIGH and CRITICAL only | 0 | 0 | not listed |
| Verifier: `nanoda_bin` (Rust, `ammkrn/nanoda_lib` at `4c544ed`) | 29 crates | `cargo audit` | 0 | 0 | 1 unsound warning |
| Verifier: `landrun` (Go, `Zouuup/landrun` at `811cfff`) | the released binary; its sha256 matches `toolchain.lock` | `govulncheck -mode=binary` | — | — | 43 Go standard-library advisories |

## Website
1. **KaTeX, low, reaches production** ([GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), "existing prototype pollution can bypass trust restrictions").
   - The direct `katex` 0.18.10 is fixed. But `rehype-katex` 7.0.1 and `micromark-extension-math` bundle their own **KaTeX 0.16.47**, and that copy renders comments and descriptions.
   - It needs a separate prototype-pollution bug before it can be used.
   - **Fix:** don't take `npm audit`'s suggestion, which downgrades `rehype-katex` to 1.2.0. Instead, add `"overrides": { "katex": "^0.18.10" }` to `platform/package.json`, then check that maths in comments still renders.
2. **esbuild ≤ 0.24.2, moderate** ([GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99), any website can read the dev server's responses).
   - It only comes in through `drizzle-kit` → `@esbuild-kit/*`. drizzle-kit is a development tool and never starts esbuild's server.
   - Not in the production app. No action needed.
3. **minimatch, moderate** ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), denial of service).
   - Comes in through `typescript-eslint`, so the linter only.
   - **Fix:** `npm audit fix`.
- No advisories for next 16.4.6, react 19.3.0, better-auth 1.7.21, drizzle-orm 0.45.4, zod 4, pg, resend or radix-ui.

## Runner
Clean: no advisories and no warnings across 342 crates (axum, tokio, sqlx, the AWS SDK, serde and their dependencies).

## Verifier
1. **`landrun`, built with Go 1.24.13, which no longer gets fixes.**
   - `landrun` is the Landlock sandbox the comparator puts around the proof checkers, so it runs on every check.
   - `toolchain.lock` → `build_toolchains.go` pins go1.24.13. Go 1.24 stopped getting fixes when 1.26 came out, so `govulncheck` lists 43 standard-library advisories with fixes in Go 1.25.x.
   - They are in net/http (HTTP/1 and HTTP/2 server and client), crypto/tls, crypto/x509, html/template, net/url, net/mail, mime, encoding/xml and asn1, archive/tar, and `os.Root` (GO-2026-4864, -4970, -4602).
   - **Relevance is probably low.** A wrapper that sets up Landlock and starts one program shouldn't use networking, templates or `os.Root`. But binary mode only shows which affected functions are linked into the binary, not whether they are ever called.
   - **Fix (cheap):** bump `build_toolchains.go` to a supported release and rebuild the tools under a new `release_tag`. Do it upstream in leanvfy too, since the file comes from there.
2. **`nanoda_bin`: `rand` 0.8.5** ([RUSTSEC-2026-0097](https://rustsec.org/advisories/RUSTSEC-2026-0097), unsound only together with a custom logger that calls `rand::rng()`).
   - That doesn't apply to a proof checker. Fix it upstream when nanoda next updates its dependencies.
3. **Ubuntu packages:** no high or critical findings. The Dockerfile pins the base image by digest but runs `apt-get install` without versions, so the packages are whatever was current at build time. Rebuild the image regularly to pick up fixes.

## Not scanned
- **Deploy images:** the platform's Node base image and the Postgres image in the compose file.
- **The Lean toolchain** (v4.34.0-rc2), **comparator** and **lean4export:** there's no advisory database for Lean. They are pinned by commit and sha256 in `toolchain.lock`.
- **The Mathlib build** in the verifier image.
- **eink0rn:** a script, with no dependency manifest.

## How to re-run
```sh
(cd platform && npm audit --package-lock-only)
(cd runner && cargo audit)
docker build --target system -t verifier-system verifiers/lean
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:0.58.1 image --scanners vuln --severity HIGH,CRITICAL verifier-system
# landrun: download the release asset named in toolchain.lock, then in a golang:1.25 container
#   go install golang.org/x/vuln/cmd/govulncheck@v1.1.4 && govulncheck -mode=binary landrun
```
A scheduled CI job running the first two lines would catch new advisories without anyone having to remember.
