# Runner review: new job contract `7a0be3a` (challenge as a file, submission as a snapshot)

- **Tester:** Claude Fable 5.2, round 5.
- **Method:** code review, plus local proofs of concept against the runner with the fake and Docker adapters. The Docker adapter's `put_input`, the AWS adapter, SSH and IAM were read only.
- **Not covered:** the Lean verifier's bundle handling, which isn't written yet. The checklist at the end says what it must enforce.
- **Proofs of concept:** kept locally (`regress/snapshot_contract.rs`, `bundle-hazards/run.sh`, `network-isolation/`, `jail-permissions/`). Ask Max if you need them.

**Summary:** no way to YES without a proof was found in the runner. There's one medium design finding, that nothing ties the snapshot bytes to the job. The rest are low or informational.

## Findings

### F1 (medium, design): the snapshot bytes aren't bound to the job
- **Where:** `runner/src/snapshots.rs:22, 84-130`, `runner/src/run.rs:85`.
- **What happens:**
  - The object is stored as `snapshots/<sha256>.bundle`, where the sha256 is the **tree digest of one commit**, not a hash of the bundle.
  - The runner hashes nothing before `put_input`, so whatever is stored under that name at run time is used.
- **Consequences:**
  - Two submissions with the same tree but different commits share one key. If the platform keeps the first bundle, the second valid submission fails with "commit not in bundle". If it overwrites, run 2, or a re-run of the first submission, sees different bytes than run 1.
  - S3 Object Lock keeps old versions but still allows a new version under the same key, and the runner reads the latest one. The job carries no version id.
- **Proof of concept:** `finding_the_snapshot_bytes_are_bound_to_the_job` fails: run 1 and run 2 return different bytes under the same name.
- **Fix:**
  - put a sha256 **of the bundle bytes** into the job, check it in the runner after reading, and name the object by it;
  - or pin the S3 version id, and have the platform write with `If-None-Match: *`.

### F2 (low): reading snapshots
- **Where:** `runner/src/snapshots.rs:96, 107-118`.
- **S3:** `content_length().unwrap_or(0)`, so an answer without a length is read completely before the size check.
- **Folder store** (development only): the file is checked with `symlink_metadata`, then opened again by path, so a file swapped in between is followed.
- **Missing or oversized snapshots:** these end as `infrastructure_error`. Unless the platform caps repository size when it takes the snapshot, a submitter can cause retries and operator alarms. An oversized snapshot should be a verdict, or be refused when the submission is stored.

### F3 (low): the schema and the runner disagree on the challenge size (AC13)
`runner/schemas/job.schema.json:9` limits it to 1,000,000 **characters**; `contract.rs` (`ChallengeFile`) limits it to 1,000,000 **bytes**. Proof of concept: `finding_schema_and_runner_agree_on_the_challenge_size` fails, using 300,000 four-byte characters.

### Info
- **A valid challenge can be refused for its encoding:** a valid 1 MB challenge sent with `\uXXXX` escapes of two-byte characters (λ, α) makes a 3 MB body and gets 413. The usual encodings fit.
- **Hidden control characters in challenges:** bidirectional and invisible ones (U+202E, U+200B, BOM, ESC) are accepted, so a market page may not show what Lean actually parses. The platform should escape or refuse them. This connects to the round 4 statement-display findings (R4N-03 to 05).
- **Read-only mounts can be undone:** with the jail permissions (AWS and the re-run script), `/in:ro` and `/work:ro` can be remounted read-write. Nothing reads them again, so the verdict isn't affected.
- **Internal details leak to the platform:** the `infrastructure_error` message includes the local path or the AWS error text (`service.rs:206`).
- **From before this commit:**
  - the bundle and the verdict travel over SSH with `StrictHostKeyChecking=no` (`ssh.rs:83-85`);
  - `ec2:RunInstances` is allowed on `*` without conditions (`aws-iam-policy.json`), so stolen runner credentials could start any instance type.

## What holds
1. **Snapshot lookup.** The key comes only from a validated lowercase 64-hex digest, so there are no path, case or prefix tricks. The folder store refuses symlinks, named pipes and oversized files. The bytes are read once, and the same bytes go into `/in`. A missing snapshot doesn't start a machine.
2. **Challenge file.**
   - It's hashed with sha256 over the exact bytes, may be 1 byte to 1 MB, contains no NUL and is valid UTF-8 by construction.
   - Unknown and duplicate fields are refused.
   - The job can't name the challenge's module, and `job.json` carries only `sha256` and `theorem`.
   - The re-run script embeds the challenge as base64.
3. **Network.**
   - Both steps run with `--network none`; confirmed live for `prepare` and `check`.
   - `/in` is read-only during `prepare` and absent during `check`.
   - On AWS, by code review: there's one security group, open only for boot, `put_input` and the image pull, then closed, and the link-local drop is still in place.
4. **IAM.** `s3:GetObject` is limited to `SNAPSHOT-BUCKET/snapshots/*`, with no list or write. The VM has no instance profile and no outgoing network once the steps run, so it can't reach S3.
5. **Earlier findings.**
   - The SSRF class (M1/M3) is gone, since nothing is fetched any more.
   - The `/out` handling (H1/H2/M5) is untouched.
   - **N1 is still open:** the sweep doesn't check which runner owns a machine, and this commit doesn't change that.

## What the coming Lean-verifier commit must enforce
`bundle-hazards/run.sh` demonstrates items 1 to 5 and 7 with plain git.
1. **Take objects only** (`git bundle unbundle`, or `index-pack` with fsck, inside the git jail). Never `git clone`: it checks out the bundle's HEAD, which in the demo was a decoy commit.
2. **Never create refs from the bundle header,** and never let a ref name reach a path or a command line. A hand-edited header with refs `a` and `a/b` breaks a `refs/*` fetch.
3. **Refuse bundles with prerequisites** (`-` lines) and the v3 `filter` capability.
4. **Require the job's `commit` to exist and to be a commit.** Check it out by id and compare HEAD with it. A missing commit is `rejected`/`invalid_package`, not a crash.
5. **Compute the evidence yourself:** the commit's tree digest, and the sha256 of `/in/Challenge.lean`, for `sources.json`. Never copy them from `job.json`.
6. **Limit the unpacked size before checkout.** Add up blob sizes against a cap, and limit the number of files. The demo reached a 1027:1 ratio, so a 100 MB bundle can exceed the 150 GB disk. Classify this as `rejected`, so it isn't run again.
7. **Write files from the blobs, or refuse `.gitattributes`.** With `ident`, git changed the checked-out bytes without any configuration, so the tree digest no longer described what Lean compiled.
8. **Keep the existing tree policy:** no submodules, no `.lake` or build outputs, `lakefile.toml` only, symlinks not followed.
9. **No dependencies beyond the image's Mathlib set** at the exact revisions; there's no network any more. Anything else is `invalid_package` or `mathlib_mismatch`.
10. **Build `Challenge.lean` in a package the verifier creates, inside a jail,** because the market creator's code runs during elaboration. Require the theorem to be declared in module `Challenge`, not imported into it.
11. **Don't let the submission supply or shadow module `Challenge`.** Refuse a `submission.module` that is `Challenge` or below it, or build the two exports in separate workspaces.
