# Writing a verifier

A verifier decides whether a submission solves a challenge. It is a **manifest** (JSON) and the **container images** it names. The platform runs the manifest's steps, each in its own sandbox, and works out the verdict. The Lean verifier ([theproofnetwork/lean-verifier](https://github.com/theproofnetwork/lean-verifier), folder `src`) is a complete example; `../contract/manifest.schema.json` is the exact format.

For now only admins register verifiers (`VERIFIER_AUTHORS=everyone` opens it, 5 a day for each account).

## A small one

It accepts a submission whose program prints the same as the challenge's file `expected`:

```json
{
  "version": 1,
  "name": "same_output",
  "groups": {
    "run":   {"min": {"cpus": 1, "memoryMb": 512, "diskMb": 500}, "default": {"cpus": 1, "memoryMb": 1024, "diskMb": 500}},
    "judge": {"min": {"cpus": 1, "memoryMb": 256, "diskMb": 100}, "default": {"cpus": 1, "memoryMb": 256, "diskMb": 100}}
  },
  "entrypoints": {
    "verify": {
      "inputs": ["challenge", "submission"],
      "steps": [
        {"name": "run", "group": "run", "image": "ghcr.io/you/run@sha256:…", "command": ["/run.sh"],
         "inputs": ["job.submission"], "outputs": [{"name": "printed", "maxBytes": 1000000}],
         "limits": {"pids": 100, "seconds": 60}, "untrusted": true, "rejectOnFailure": "program_failed"},
        {"name": "judge", "group": "judge", "image": "ghcr.io/you/judge@sha256:…", "command": ["/judge.sh"],
         "inputs": ["job.challenge", "run.printed"], "limits": {"pids": 20}, "check": true}
      ]
    }
  }
}
```

## Steps

- **No network, nothing shared.** A step sees its image read-only, its inputs in `/in/<step>.<output>`, and writes to `/out`. `/in/job.json` says what is judged. `job.challenge` and `job.submission` are git bundles with one commit and no history: see `clone` in the Lean verifier's [px.py](https://github.com/theproofnetwork/lean-verifier/blob/main/src/px.py) for how to read one.
- **Outputs** are files. `"tree": true` makes one a directory, `"json": true` one whose value the platform reads, `"grows": true` a directory that is kept between runs.
- **Groups** are what is paid for and run on one machine, one step after another. Groups that don't wait for each other run at the same time.
- **Untrusted.** Mark every step that runs submitted code. Never let one decide to accept: at least one `check` must be trusted, and read only bytes.

## Fields

`parameters` declares what a challenge and a submission have beside their repository. The platform checks the values, shows them, and passes them in `/in/job.json`: `{"challenge": {"commit", "sha256", "params"}, "submission": {…}}`.

```json
"parameters": {
  "challenge":  {"source": "required", "fields": {
    "score": {"type": "integer", "label": "Score to beat", "min": 0},
    "mode":  {"type": "choice", "label": "Mode", "options": ["strict", "loose"], "optional": true}}},
  "submission": {"fields": {"entry": {"type": "string", "label": "File to run", "maxLength": 100}}}
}
```

Types: `string`, `integer`, `boolean`, `choice`, `choices`. `"source": "none"` is for challenges without a repository. A challenge belongs to one verifier; another value is another challenge.

## Verdicts

A step with `"check": true` writes `/out/verdict.json`: `{"status": "accept", "reason": "ok", "message": ""}`.

| Status | Meaning |
|---|---|
| `accept` | Fine, as far as this check can tell. All checks must accept |
| `reject` | **Proof** that the submission is wrong |
| `decline` | This check can't judge it |
| `fault` | The check itself broke |

Only a `reject`, or a step with `rejectOnFailure` that exits with 1 to 125, counts against a submission. Too little memory, disk or money never does. Exit with 126 or more for your own errors.

## More

- **`check_challenge`:** an entry point that looks at a challenge before its first market. Its `results` can be inputs of `verify`.
- **`fetches`:** a step lists repositories (`[{"name", "url", "commit"}]`), and the platform copies them before the steps that read them. A copied repository may have submodules: they are in its bundle as they are, without their content, so a checkout leaves them as empty folders, as Lake does with a dependency. A challenge's or a submission's repository never has one.
- **`forEach`:** runs a step for each item of a list an earlier step made. Items come from untrusted data, so they choose no image, command or resources.
- **Reuse:** when all steps of a group ended with 0, a later run that would make the same takes their outputs instead, for a day. That needs no option. Checks, evidence and groups with a `grows` step always run. So a step should make the same of the same inputs.
- **`grows`:** the platform finds the directory by a hash of everything the step can read. You can't and needn't name a key. Files are only added, never replaced. The step must be the first of its group. Only with `forEach` it doesn't get `/in/job.json`.
- **Stopping half way:** a `grows` step may exit with 75. What it has is saved, and it is run again at once. Each time, there must be something new.
- **Out of quota:** a little before its account's quota is used up, a `grows` step gets SIGTERM. Remove what is half written and exit with 75: it is saved, the run ends as `quota_exhausted`, and a later run goes on from there. Other exits save nothing.
- **How long it stays:** what only one challenge or submission can use, or was never finished, goes a day after its last use, or two days after it last grew. The rest stays as long as there is room.

## Trying it

```sh
docker build -t mine . && mkdir root && docker export "$(docker create mine true)" | tar -x -C root
mkdir -p root/in root/out
git -C submission bundle create ../submission.bundle main
verifiers/tools/local.py manifest.json --image "ghcr.io/you/run@sha256:…=$PWD/root" … \
    --input submission=submission.bundle --input challenge=challenge.bundle --params params.json
```

## Registering

Images must be public, pinned by digest, for linux/amd64, under 10 GB packed, and on ghcr.io, docker.io, quay.io, registry.gitlab.com or public.ecr.aws. Write the registry's name even for Docker Hub. The platform copies them when you register (`POST /api/v1/verifiers`), so a market keeps working if you delete them. The verifier is `preparing` until that is done; then it is `ready` for markets.

Say what it checks with in `versions`, e.g. `"versions": {"lean": "v4.34.0-rc2"}`: at most 5 tools, each a lower-case name (`a-z0-9-`) and a plain version (letters, digits and `.-+_`, at most 40 characters, not starting with `-`, and not a word for a moving target such as `latest`, `stable`, `nightly`, `main`, `master`, `head`, `any` or `none`). Its page shows them; the card shows them for an official verifier only. The slugs `lean`, `official` and `admin`, and those starting `lean-v<digit>`, `qed` or `proofexchange`, are reserved for admins. They belong to the commit you register and can't be changed later, so take them from that commit: for the Lean verifier, the workflow that publishes its images prints them (`versions.json`, read from its `toolchain/toolchain.lock`).

## Challenge presentation

Put challenge presentation in `presentation.challenge`. Use `titleFrom` to suggest the editable market
title from a declared string field. Set `titleStyle` to `identifier` to turn a dotted identifier into a readable title.
Use `moduleFromLink` with a `field` and an `extension` to turn a pinned file link into a dotted module name.
Use `rules.text` for what traders should know and `rules.docsPath`
for a file in the verifier repository, linked at the registered commit. Any declared field can have an
`example` that passes that field's validation.

A statement preview has a `label`, optional `language`, and a `source`. A repository-backed challenge
can use a required string field with `format: "repo_path"`:

```json
{
  "titleFrom": "task",
  "statement": {
    "label": "Challenge statement",
    "language": "text",
    "source": { "kind": "snapshotFile", "pathField": "statement_path" }
  },
  "rules": {
    "text": "The certificate must establish the identity for every natural number n.",
    "docsPath": "docs/rules.md"
  }
}
```

For a tailored preview, set `source` to `{ "kind": "checkOutput", "ref": "statement.preview" }`.
The named `check_challenge` step declares that output as JSON, at most 160 KB, and lists it in `evidence`.
Its value has a `text` string of up to 20,000 characters, and optionally a `location` with `path`,
`startLine`, and `endLine` in the pinned challenge snapshot. Only the first passing check supplies the
preview. Supported highlighting includes Lean 4, Python and JavaScript. Other languages display plain text.
The preview is for reading and search. Use the existing `results` mapping for files later entry points judge.

## Submission methods

Use `submissionMethods` to offer several workflows, including several with the same source. Each method
names an entry point and its fields. Use the same ID in `presentation.submissionMethods` to give the method
a label and optional instructions, a repository-relative documentation path, and upload picker hints.

```json
{
  "submissionMethods": {
    "compiled": {
      "source": "upload",
      "entrypoint": "verify_compiled",
      "fields": {
        "target": { "type": "string", "label": "Target declaration" }
      }
    }
  },
  "presentation": {
    "submissionMethods": {
      "compiled": {
        "label": "Upload a compiled proof",
        "instructions": "Build the export using the tools for this release.",
        "docsPath": "docs/export.md",
        "upload": { "extensions": [".zst"], "mediaTypes": ["application/zstd"] }
      }
    }
  }
}
```

Declare the referenced pipeline in `entrypoints`. A repository method takes `job.submission` and receives
its fields in `submission.params` in `/in/job.json`. An upload method takes `job.export` and receives its
fields in `export.params`. Both can read the pinned challenge and the applicable results of `check_challenge`.
Each needs a trusted check. The file picker hints help users choose a file. The entry point validates the bytes.

Clients read `GET /verifiers/{id}` for the available methods and send the method ID as `method` alongside
the submission `locator`. When several methods share the locator's source type, the ID is required. Upload
clients can supply the market ID, method ID and field values to `POST /exports` for validation before upload.
Manifests without `submissionMethods` keep using `verify` and optionally `verify_export`.
