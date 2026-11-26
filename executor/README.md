# Executor

Runs on a node. It leases jobs from the verification Worker over HTTPS, runs each step of the verifier's manifest in its own gVisor sandbox without network, and reports what happened. It never decides a verdict. The contract is in [`contract/`](../contract), generated from `platform/src/lib/contract`.

- **Stops on its own:** a job runs while it is paid. Paid time is relative and counted from when the node asked, so a wrong clock or an unreachable Worker can't make it run longer.
- **Trusts nobody:** it checks what it turns into paths again, takes only plain files from a sandbox, and holds no credential but its own token.
- **Keeps** unpacked images and directories that steps read, while there is room. Steps get them read-only.
- **Saves:** shortly before the account's quota is used up, a step with an archive gets SIGTERM.
- **Fetch mode** (`EXECUTOR_MODE=fetch`) copies repositories and images instead, each repository from a sandbox that reaches one host. Needs root.
- **Needs:** Linux with systemd and cgroup v2, `runsc`, [`crane`](https://github.com/google/go-containerregistry), `tar`, `zstd`, and as root `mkfs.ext4`, `ip` and `nft`. As root on a node; as an ordinary user for development, where a step is the sandbox's uid 0 without capabilities instead of `nobody`. Ubuntu 24.04 forbids that by default: `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, or run as root.

Configuration: the top of [`src/main.rs`](src/main.rs). Build: `cargo build --release`.

Tests: `cargo test`. The sandbox tests run hostile programs in real gVisor and skip themselves without `EXECUTOR_TEST_RUNSC` (the binary) and `EXECUTOR_TEST_ROOTFS` (an unpacked busybox); more are named at the top of each test file. CI runs them as root, as on a node.
