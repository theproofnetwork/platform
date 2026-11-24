# Executor tester (BE) findings, branch backend-redesign a27d4c1

## Run summary
- **Built/ran:** `executor/` `cargo build -j 3 --all-targets`, `cargo fmt --check`, `cargo clippy --all-targets --locked -D warnings`: all clean. Cloud env vars unset, nothing cloud was called.
- **Tools** (official sources, checksums verified): gVisor `runsc` release-20261116.0 (the CI version), `crane` v0.22.1, busybox and buildpack-deps rootfs at the digests the repo pins.
- **Sandbox tests ran as root** (as CI does; README says CI runs them as root; rootless fails here, see BE-06), with `sudo` used only for the test binaries and for a private `unshare -n -m` network namespace.
- **Own hostile tests** (scratch, in my copy only): `executor/tests/be_attacks.rs`, `executor/tests/be_proto.rs`, plus `/home/ubuntu/.cache/br-exec-tools/net/be_net_setup.sh` and `be_srv.py` (fake internet in a private netns).
- **Not tested:** the real fetch against github.com (this machine's FORWARD policy is DROP, and I did not change the firewall; instead I ran the real `Namespace` code against a fake internet, see "What held"); `EXECUTOR_MODE=fetch` main loop against a real Worker; release build behaviour; a 100k-file and a >2 GB tree through `inspect.pl` (my 100k-file case failed in my own harness, not run); a malicious *server* for `fetch.sh` (needs TLS); mkfifo/mknod in /out (gVisor refuses both, so only the unit tests cover FIFOs).
- **Counts:** high 1, medium 3 (BE-02, BE-03, BE-07; BE-03/07 are medium/low), low 4, info 2.
- **Top 3:** BE-01 (disk limit bypass with deep directories, 200 MB written with an 8 MB limit, step "succeeds"); BE-02 (paid time does not cover download/unpack/pull/upload, 9 s run for 1 s paid); BE-07 (node network problems become "repository_unreachable"/"too_large" refusals; no fetch self-test).
- **Test results:** unit 16 (15 pass, 1 fails under umask 0002, BE-05; all pass under umask 022); `tests/sandbox.rs` 17/17 pass as root (13 fail rootless, BE-06); `tests/fetch.rs` 6/6 pass as root (`reaches_one_host_only` skips without `EXECUTOR_TEST_NETWORK`); `tests/job.rs` 19/19; `tests/umask.rs` 1/1. Skipped: none besides that one.

## What held (tested, no finding)
- **No network** for verifier steps: probes to 1.1.1.1, 169.254.169.254, 10.0.0.1, DNS all fail; host loopback services (port 3100) unreachable (the sandbox's `127.0.0.1` is its own).
- **Fetch network** (real `net::Namespace` + real runsc, in a private netns with a fake internet, positive control included): only `20.20.20.1:443` was reachable. Closed: same IP ports 80/8443, other IPs 20.20.20.2/.3 on 443, host side `10.200.77.1` (22/80/443/3100), host loopback, a fake 169.254.169.254, another host address 192.168.50.5, the host's upstream address, IPv6 (`fd00:77::1`), UDP 53 to allowed and other IPs, ICMP (no capability), DNS lookup. Source seen by the server was masqueraded. nft table and netns were removed afterwards. (`ip_forward` stayed 1, BE-08.)
- **Sandbox**: no capabilities, uid 65534, read-only root and `/in`, cannot mount/chroot/nsenter/unshare, `/proc/1/root` is the sandbox's own, no host paths or env visible, `/tmp` and `/dev` size-limited, memory limit reports `Limit::Memory`, a 4-writer fast disk fill stopped at 15 MB against 8 MB (200 ms), time limit kills trap/setsid/closed-fd/SIGSTOP steps in 3 s with nothing left behind, fork bomb contained by pids limit.
- **Outputs**: symlinks, `..` links, hard links (nlink>1), setuid bits, odd names (newline, leading dash, invalid UTF-8) are refused or normalised (mode 644/755); sparse 1 TB file is not read past `max_bytes`.
- **Tarballs**: GNU tar refuses symlink-then-write, `..`, absolute names and absolute hard links in both `Images::rootfs` and `trees::unpack` (canary dir stayed empty).
- **Worker responses**: a 400 MB lease body is cut at 10 MB (error, RSS +2 MB); redirects are not followed (`max_redirects(0)`); inputs are hash-checked; crane v0.22.1 refuses a registry `realm` pointing at a private/loopback address (tried with a local fake registry).
- **Tokens**: never logged (all `println!`/`eprintln!` read), URLs of presigned uploads are hidden by `kind_of`.
- **`inspect.pl`**: digest equals the reference bash algorithm for odd names (tab, newline, 250-char, spaces, symlink, executable) and a 500-deep tree.

## Previous findings, now
- The executor replaces the runner's role (`runner/` is untouched on the branch but no longer used by the new queue; BP notes the old runner tests still exist).
- Fable M1 fork bomb: **fixed** (RLIMIT_NPROC + TasksMax). M2 disk quota: **partly fixed** (polled limit, tmpfs for /tmp) but **bypassable, BE-01**. M3/Opus M1 SSRF: **moot for the runner**, replaced by nft allowlist (held) plus public-address check; platform side is BP-03. L1/M2 cost over max: **concern carries over**, BE-02.
- Opus H1/H2 (`/out` trusted, FIFO hang): **fixed** (`O_NOFOLLOW|O_NONBLOCK`, regular, nlink 1, size capped). H3 leftover machines: **moot** (scopes are swept at start; nodes are the autoscaler's). H4 jail permissions: **moot** (gVisor, no caps). M3 exit 125: **moot/fixed** (exit codes read from the scope facts; 128 handled). M5 evidence/log size: **fixed** (log cut at 5 MB, own dirs). N1 sweep kills others' machines: **not in the executor** (autoscaler). SSH `StrictHostKeyChecking=no`: **moot** (HTTPS).
- Snapshot F1 (bytes not bound to job): **fixed by design** (bundle sha256 reported and inputs hash-checked). F2: **moot**. Must-enforce list for the Lean verifier: objects only via fsck'd `git fetch` of a bundle (done), no checkout, digest computed from blobs (done, so `.gitattributes` ident cannot matter), submodules refused (exit 12), file and size limits before use (100k files, 2 GB), tree digest computed by the node (done).

---

### BE-01 A step can write unlimited data outside the disk limit by nesting directories deeper than PATH_MAX
- **Severity:** high (disk-exhaustion DoS of a node by any untrusted step; the step also ends "exit 0", not `Limit::Disk`)
- **Where:** `executor/src/files.rs:104-121` (`usage`), used by `executor/src/runsc.rs:155-166` and `:187`. `read_dir` on a path longer than PATH_MAX fails with ENAMETOOLONG and `usage` does `let Ok(entries) = fs::read_dir(&d) else { continue };`, so everything below that depth is never counted.
- **Steps:**
  1. Build the executor, get `runsc` and a busybox rootfs, run `tests/be_attacks.rs::be_deep_tree_hides_bytes_from_disk_limit` as root (`EXECUTOR_TEST_RUNSC`, `EXECUTOR_TEST_ROOTFS`). The step is, with `disk_mb = 8`:
     ```
     cd /out; mkdir leaf; exec 3> leaf/big; cur=leaf; i=0
     while [ $i -lt 60 ]; do n=$(printf 'a%.0s' $(seq 1 99))$i; mkdir $n && mv $cur $n/ || exit 3; cur=$n; i=$((i+1)); done
     mv $cur /out/nest; dd if=/dev/zero bs=1M count=200 >&3
     ```
     (The directory is built by `mv`, the file is held open as fd 3, and the data is written after the nesting. Every path the step uses stays short, so it works inside gVisor; on the host the same file is 6000 characters deep.)
- **Expected / actual:** expected `End::Limit { limit: Disk }` after about 8 MB. Actual: `Exited { code: 0 }`, 200 MB written on the host disk, and the executor's own `files::usage(out)` returns 188,928 bytes (only the directory entries). `find` finds the 200 MB file; `du -sk` of the out dir says 204801 KB.
- **Evidence:**
  ```
  deep: end=Some(Exited { code: 0 }) t=1.000652305s
  usage as the executor sees it: 188928
  du: 204801	.../out1
  ```
  (Writing 200 MB took under a second; with the 3-minute default job there is no other bound, so a step can fill the node's disk, and the other jobs/images on it.)
- **Suggested fix:** do not walk by path. Either count with `openat`/`fts` relative walking (std's `remove_dir_all` already does this), or treat any `read_dir` error other than NotFound as "over the limit", or give `/out` a real quota (a size-limited tmpfs or loop/XFS project quota) instead of polling. A depth cap (refuse a tree deeper than N, e.g. by treating ENAMETOOLONG as Disk limit) is the minimal fix.

### BE-02 Paid time does not bound the download, unpack, image-pull and upload phases
- **Severity:** medium (README: "a job runs while it is paid ... can't make it run longer")
- **Where:** `executor/src/job.rs:119-135` (inputs are fetched before any `stop()` check), `executor/src/api.rs:200-222` (`download`, `timeout_global` 3600 s per input), `api.rs:178-195` (`put`, 3600 s per file), `executor/src/images.rs:36-68` (`crane export`, no time limit), `job.rs:300-330` (`tell`: the retry loop only looks at `paid.over()` after a failure).
  `stop()`/`paid.over()` is only passed to the sandbox. `keep_paid` stops heartbeating at the paid time and sets `lost` on 401/409, but nothing interrupts the thread that is inside `download()`.
- **Steps:** `cargo test --test be_proto be_slow_download_outlives_paid_time -- --nocapture` (my scratch test; a local fake Worker answers heartbeats with 409 "lease lost" and serves the input at 1 byte per 3 s).
- **Expected / actual:** with `paidForMs = 1000` and the lease lost after 0.1 s the job should end at about 1 s. Actual: `job returned after 9.002s`. A Worker (or a slow store) can hold the node for 3600 s per input, and a lease has any number of inputs (`Lease.inputs` is unbounded), so the bound is effectively "number of inputs x 1 h" and the same for uploads. The same happens in `unpack` (`zstd -d | tar -x` has no time or size limit) and `pack`.
- **Evidence:** `slow download: paid 1s, lease lost at ~0.1s, job returned after 9.002289196s: Ok(())`
- **Suggested fix:** pass `&|| paid.over()` into download/unpack/put/pull (check between reads, and use `timeout_recv_body` of a few seconds instead of one global hour), and kill `crane`/`tar`/`zstd` children when it fires. Cap the number and total size of inputs in `Lease::check`.

### BE-03 A step's directory output can make the node fail the job (path longer than PATH_MAX once copied)
- **Severity:** medium/low (a step that exits 0 turns into a "node failure" `failed` call instead of a verdict or a `Limit`; repeatable by anyone whose code runs in an untrusted step, e.g. the `deps` step of lean-v2, which has a `grows` output)
- **Where:** `executor/src/trees.rs:17-80` (`add`: `fs::create_dir(&to)?`, `files::take(...)?`), `trees.rs:84-98` (`copy_for_step` recurses with full paths). The source is read by path too, so anything deeper than PATH_MAX is skipped (`let Ok(entries) = fs::read_dir(&source) else { continue }`), but a tree whose *source* path still fits while the *target* path (`job/files/<step>.<output>/...`, 2 characters longer than `job/out/<step>/<output>/...`) does not, makes `create_dir` fail with ENAMETOOLONG, and `?` ends the whole job.
- **Steps:** `cargo test --test be_proto be_add_boundary -- --nocapture`: nested directories in `from` to 4091 characters, `to` 5 characters longer.
- **Expected / actual:** a refused output (`Limit::Output`) or a skipped file. Actual: `add (source fits PATH_MAX, target is 5 chars longer): Err("File name too long (os error 36)")`, which `Runner::steps` returns as `Err` and `run` turns into `api.failed(lease)` (a node fault, probably retried and then charged as a fault).
- **Suggested fix:** treat any `add` I/O error that comes from the step's tree as `Made::TooLarge`/`Limit::Output`; refuse trees deeper than a fixed number (e.g. 64 levels) while walking, like the file-count limit already does. (Same root cause as BE-01.)

### BE-04 `Lease::check` does not bound resources, limits or sizes, and some values panic the executor
- **Severity:** low (needs a hostile or broken Worker; but `check()` exists "so a broken Worker can't reach the node")
- **Where:** `executor/src/contract.rs:300-330` (`Lease::check` validates names and image refs only), `executor/src/runsc.rs:149-152,176-177` (`memory_mb + OWN_MEMORY_MB`, `limits.pids + OWN_TASKS`, `disk_mb * 1024 * 1024`, `Instant::now() + Duration::from_secs(s)`).
- **Steps:** `sudo ... cargo test --test be_proto be_limit_overflow -- --nocapture` with the real `runsc`.
- **Actual (debug build):**
  ```
  pids=u64::MAX: PANIC  (src/runsc.rs:152: attempt to add with overflow)
  seconds=u64::MAX: PANIC (src/runsc.rs:177: overflow when adding duration to instant)   <- also panics in release
  memory_mb=u64::MAX: PANIC (:149)
  disk_mb=u64::MAX: PANIC (:176)
  ```
  In a release build the three arithmetic ones wrap instead (so `pids = u64::MAX` gives `TasksMax=299` and `disk_mb` huge gives a tiny or zero disk limit), `seconds` still panics. A panic in `Runner::run`/`try_run` is not caught (only `Result`s are), so the node process exits and, on the next start, leases again. With sane-looking but huge values (`memory_mb = 10^7`, `pids = 10^9`) the limits are simply off. `paidForMs`, `maxBytes`, `cpus` and `Input` counts have no bound either.
- **Suggested fix:** validate in `Lease::check`/`FetchLease::check` (cpus <= node cpus, memory/disk <= node capacity, pids and seconds <= sane maxima, `maxBytes <= 5 GB`, inputs <= N) and use `saturating_*`/`checked_*`. Catch panics around a job so the node reports `failed` instead of dying.

### BE-05 Unit test `trees::tests::packs_the_same_bytes_every_time_and_unpacks_them` fails under umask 0002 (Ubuntu's default)
- **Severity:** low (test only; but it is the first thing a developer sees on `cargo test`)
- **Where:** `executor/src/trees.rs:230-246`. The test packs `to` (a `fs::create_dir`'d tempdir, mode 0775 under umask 0002) and a `copy_for_step` copy (mode forced to 0755), and expects equal digests. The tar records the root directory's mode.
- **Steps:** `cd executor && cargo test --lib` in a normal Ubuntu shell (umask 0002).
- **Expected / actual:** pass. Actual: `left: Digest { sha256: "19213a...", bytes: 115 } right: Digest { sha256: "98f6c9...", bytes: 118 }`. With `umask 022` all 16 unit tests pass. `main` sets `umask(0o022)` itself, which is why production is fine; tests do not.
- **Suggested fix:** in the test, `set_permissions(&to, 0o755)` (or have `pack` normalise modes with `--mode=u=rwX,go=rX`), as `tests/umask.rs` does for its own case.

### BE-06 README says an ordinary user can run the executor for development; on Ubuntu 24.04 rootless gVisor cannot start
- **Severity:** low (docs / developer experience)
- **Where:** `executor/README.md` ("as an ordinary user for development"), `executor/src/runsc.rs:rootless`.
- **Steps:** `cargo test --test sandbox` as a normal user with `EXECUTOR_TEST_RUNSC`/`EXECUTOR_TEST_ROOTFS` set, on Ubuntu 24.04 (`kernel.apparmor_restrict_unprivileged_userns=1`).
- **Expected / actual:** tests run. Actual: 13 of 17 fail with `Error executing inside namespace: re-executing self: fork/exec /proc/self/exe: permission denied` (runsc's rootless user namespace is refused by AppArmor). As root (as CI does) all 17 pass.
- **Suggested fix:** document the sysctl (`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`) or an AppArmor profile for `runsc`, or say "run as root in a VM".

### BE-07 Fetch mode turns node network problems into refusals of the user's repository
- **Severity:** medium/low (a node with a default-drop FORWARD policy refuses every fetch as the submitter's fault; no self-test for fetch mode)
- **Where:** `executor/src/fetch.rs:79-84` (`Exited{code:10}` -> `repository_unreachable`, `End::Limit{..}` -> `repository_too_large`), `executor/src/fetch.sh:19-21` (every git failure that is not "not our ref" is exit 10), `executor/src/main.rs` (`selftest::run` is generic; nothing checks that fetch networking works), `executor/src/net.rs` (nft table with hook priority -10 only adds drops; it does not accept).
- **Steps:** on a host whose `iptables -P FORWARD DROP` (this test machine: Docker plus ufw), run fetch mode; `EXECUTOR_TEST_NETWORK=1 cargo test --test fetch reaches_one_host_only` as root would fail here for that reason (CI runs `iptables -P FORWARD ACCEPT` first, with the comment "Nodes don't"). I did not run it for that reason; instead I reproduced the same nft ruleset in a private netns (see BE-N1 below).
- **Expected / actual:** a node that cannot forward should fail itself (`failed`, so another node retries), not tell the Worker that valid repositories are "unreachable". Same for a slow GitHub: `FETCH_SECONDS = 120` hit is reported as `repository_too_large`.
- **Suggested fix:** in fetch mode, run a self-test at start (fetch from a known public host through the same path and expect success), and make exit 10/timeout a node error unless the failure text clearly shows the remote refused (`404`, `not found`, `Authentication failed`). Map time-outs to their own refusal or to a retry.

### BE-08 Fetch networking leaves host state behind
- **Severity:** low/info
- **Where:** `executor/src/net.rs:63` (`/proc/sys/net/ipv4/ip_forward` set to 1 and never restored), `net.rs:56-60,98-110` (fixed names `pxfetch`, `pxh0`, `10.200.77.0/30`), `runsc.rs:sweep` (stops scopes but does not remove the netns, veth or nft table after a crash; the next `create` does).
- **Evidence:** `host ip_forward before: 0` -> `after: 1` in my private-netns run; the nft table and netns are removed on Drop (checked: `ip netns list` and `nft list tables` clean afterwards).
- **Suggested fix:** document it (a fetch node is a router for 10.200.77.0/30 only, because the drops are in place), or set the sysctl per-interface (`net.ipv4.conf.pxh0.forwarding`), and call `clean()` from `sweep`.

### BE-09 `fetch_id` of a fetch lease is not validated before it becomes a URL path
- **Severity:** info/low
- **Where:** `executor/src/contract.rs:FetchLease::check` validates host, commit and keep file but not `fetch_id`; `api.rs:169` does `format!("/v1/fetches/{}/{action}", lease.fetch_id)` and sends the lease token there. `Lease::check` does validate `job_id` (36 hex/dash).
- **Impact:** only the Worker's own URL space (path confusion such as `../` or `?x=` towards other Worker routes with the per-lease token). Same trust level as the rest of the Worker, but it is the one id that skipped the check the README promises.
- **Suggested fix:** the same 36-character check as `job_id`. Also: `#[derive(Debug)]` on `Lease`/`FetchLease` includes the token, so a future `{:?}` would log it; consider a manual `Debug` that redacts it (nothing logs it today: I grepped every `println!`/`eprintln!`).

