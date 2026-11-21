# verifiers/fake

A trusted test verifier that follows the verifier contract in [F-003](../../docs/specs/features/F-003-runner.md#verifier-contract). The runner's tests use it to produce every outcome without Lean.

In `prepare` it writes `/out/sources.json` with the locators' own hashes, when `/out` is mounted (module `Tampered`: a wrong submission hash; module `NoSources`: no file).

In `check`, its behavior is chosen by the submission's module name (the last `"module"` in `/in/job.json`):

| Module | `check` does |
|---|---|
| `Pass` | writes `passed` / `ok` |
| `Reject` | writes `rejected` / `statement_mismatch` |
| `Crash` | exits with code 3 and writes nothing |
| `NoVerdict` | exits 0 and writes nothing |
| `Garbage` | writes invalid JSON |
| `Sleep` | sleeps an hour (to test the time limit) |
| `PidsMax` | passes, with the container's process limit in the message |
| `MetadataProbe` | passes only if the metadata address `169.254.169.254` is unreachable |
| `NetProbe` | passes only if the network is unreachable in `check` |
| `PrepareNetProbe` | passes only if the network was unreachable in `prepare` too |
| anything else | `couldnt_finish` / `unknown_module` |

```sh
docker build -t proofexchange/fake-verifier:test verifiers/fake
```
