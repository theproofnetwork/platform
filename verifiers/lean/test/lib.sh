# shellcheck shell=bash
# Shared by the verifier's tests (test/e2e.sh): tally, git fixtures served over
# https by a throwaway server container, and running the image the way the
# runner does (runner/src/docker_commands.rs).
#
# Every fixture reaches the verifier the way a prover's repository would: over
# https, by commit id, through prepare's jailed git. The server is a python
# container on a private docker network under the name git.test, with a
# certificate from a throwaway CA; only the prepare containers of the tests join
# that network and trust that CA (the CA bundle is mounted over the image's, so
# the image itself is unchanged).

pass=0
fail=0
work=""
net=""
server=""
base="https://git.test"
PYTHON_IMAGE="python:3.13-alpine@sha256:9ef1a599f863231c3d91e941389bfdc4a2d6070557243d54df1a4e57015b960e"

# The flags the image needs beyond the runner's invocation (README.md, "Docker flags");
# LV_DOCKER_FLAGS replaces them, e.g. LV_DOCKER_FLAGS=--privileged.
VERIFIER_FLAGS=(--cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined)
if [ -n "${LV_DOCKER_FLAGS:-}" ]; then
    read -ra VERIFIER_FLAGS <<<"$LV_DOCKER_FLAGS"
fi
# The runner's machine (runner/src/contract.rs, machine).
RUNNER_LIMITS=(--cpus 4 --memory 16g --memory-swap 16g --pids-limit 4096)

ok() {
    pass=$((pass + 1))
    echo "  ok   $1"
}
bad() {
    fail=$((fail + 1))
    echo "  FAIL $1" >&2
}
test_summary() {
    echo
    echo "$pass passed, $fail failed"
    [ "$fail" -eq 0 ]
}

_cleanup() {
    [ -z "$server" ] || docker rm -f "$server" >/dev/null 2>&1 || true
    [ -z "$net" ] || docker network rm "$net" >/dev/null 2>&1 || true
    if [ -n "$work" ] && [ -z "${KEEP_WORK:-}" ]; then
        rm -rf "$work" 2>/dev/null || docker run --rm -v "$work:/w" --entrypoint rm "$IMAGE" -rf /w/cases /w/srv || true
        rm -rf "$work" || true
    elif [ -n "$work" ]; then
        echo "kept $work"
    fi
}
test_init() {
    work="$(mktemp -d "${TMPDIR:-/tmp}/lean-verifier-test.XXXXXX")"
    mkdir -p "$work/src" "$work/srv" "$work/cases" "$work/log"
    chmod 0777 "$work/log"
    trap _cleanup EXIT
    # Fixtures are committed with fixed identities and dates, and no host git
    # configuration, so their commit ids are the same on every run.
    export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
    export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
    export GIT_AUTHOR_DATE="2026-01-01T00:00:00Z" GIT_COMMITTER_DATE="2026-01-01T00:00:00Z"
}

# --- fixtures -------------------------------------------------------------------

new_repo() {
    local d="$work/src/$1"
    rm -rf "$d"
    mkdir -p "$d"
    git -C "$d" init -q -b main
    echo "$d"
}
# publish <name> <dir> [noadd]: commit and serve as $base/<name>.git; prints the commit id
publish() {
    local name="$1" dir="$2"
    [ "${3:-}" = "noadd" ] || git -C "$dir" add -A >/dev/null
    git -C "$dir" commit -q -m "fixture $name" --allow-empty
    rm -rf "$work/srv/$name.git"
    git clone -q --bare "$dir" "$work/srv/$name.git"
    git -C "$work/srv/$name.git" update-server-info
    git -C "$dir" rev-parse HEAD
}
# tree_digest <dir> <commit>: what scripts/tree-digest.sh computes, re-implemented
# here without the jail (as leanvfy's verify.sh did), so that the tests know the
# content hash a locator must carry independently of the image.
tree_digest() {
    local dir="$1" commit="$2" entry meta path mode oid tab
    tab="$(printf '\t')"
    git -C "$dir" ls-tree -r -z "$commit" | while IFS= read -r -d "" entry; do
        meta="${entry%%"$tab"*}"
        path="${entry#*"$tab"}"
        read -r mode _ oid <<<"$meta"
        printf "%s %s %s\0" "$mode" "$(git -C "$dir" cat-file blob "$oid" | sha256sum | cut -d" " -f1)" "$path"
    done | sha256sum | cut -d" " -f1
}

# package <name> <lib> [<require-name> <require-url> <require-rev>]...: a Lake
# package configured by lakefile.toml (as test-pipeline.sh writes them).
package() {
    local d name="$1" lib="$2"
    shift 2
    d="$(new_repo "$name")"
    {
        printf 'name = "%s"\ndefaultTargets = ["%s"]\n\n' "$name" "$lib"
        while [ $# -ge 3 ]; do
            printf '[[require]]\nname = "%s"\ngit = "%s"\nrev = "%s"\n\n' "$1" "$2" "$3"
            shift 3
        done
        printf '[[lean_lib]]\nname = "%s"\n' "$lib"
    } >"$d/lakefile.toml"
    printf '.lake/\n' >"$d/.gitignore"
    echo "$d"
}
# entry <name> <url> <rev> <inherited> [configFile]: one lake-manifest.json package entry
entry() {
    jq -nc --arg name "$1" --arg url "$2" --arg rev "$3" --argjson inherited "$4" --arg cfg "${5:-lakefile.toml}" \
        '{url: $url, type: "git", subDir: null, scope: "", rev: $rev, name: $name,
          manifestFile: "lake-manifest.json", inputRev: $rev, inherited: $inherited, configFile: $cfg}'
}
# manifest <dir> <package name> [<entry json>]...: the lake-manifest.json `lake update` writes
manifest() {
    local d="$1" name="$2"
    shift 2
    printf '%s\n' "$@" | jq -s --arg name "$name" \
        '{version: "1.2.0", packagesDir: ".lake/packages", packages: map(select(. != null)), name: $name, lakeDir: ".lake"}' \
        >"$d/lake-manifest.json"
}

# --- the https server -------------------------------------------------------------

start_server() {
    net="lv-test-$$"
    server="lv-git-$$"
    mkdir -p "$work/tls"
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=git.test \
        -addext "subjectAltName=DNS:git.test" -keyout "$work/tls/key.pem" -out "$work/tls/cert.pem" 2>/dev/null
    chmod 0644 "$work/tls/key.pem"
    # As in leanvfy's test-lib.sh: a dumb-protocol git server, plus redirects to
    # file:// and http:// for the transport tests. Every request is logged.
    cat >"$work/tls/server.py" <<'EOF'
import http.server, ssl
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory="/srv", **k)
    def do_GET(self):
        with open("/log/requests.log", "a") as f: f.write(self.path + "\n")
        if self.path.startswith("/redirect-file/"):
            self.send_response(302); self.send_header("Location", "file:///etc/passwd"); self.end_headers(); return
        if self.path.startswith("/redirect-http/"):
            self.send_response(302); self.send_header("Location", "http://git.test:8080" + self.path); self.end_headers(); return
        super().do_GET()
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("0.0.0.0", 443), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain("/tls/cert.pem", "/tls/key.pem")
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
EOF
    echo "ping" >"$work/srv/ping"
    docker network create "$net" >/dev/null
    docker run -d --rm --name "$server" --network "$net" --network-alias git.test \
        -v "$work/srv:/srv:ro" -v "$work/tls:/tls:ro" -v "$work/log:/log" \
        "$PYTHON_IMAGE" python3 /tls/server.py >/dev/null
    # The image's CA bundle plus the test CA, mounted over the bundle in prepare.
    docker run --rm --entrypoint cat "$IMAGE" /etc/ssl/certs/ca-certificates.crt >"$work/tls/ca-bundle.crt"
    cat "$work/tls/cert.pem" >>"$work/tls/ca-bundle.crt"
    local _
    for _ in $(seq 50); do
        if docker run --rm --network "$net" -v "$work/tls/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro" \
            --entrypoint curl "$IMAGE" -sf "$base/ping" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.2
    done
    echo "test server did not come up" >&2
    exit 1
}

# --- running the image like the runner ----------------------------------------------

# job <challenge repo> <module> <theorem> <submission repo> <module>: job.json for the
# current commits of two fixture repositories (src/<repo>, served as <repo>.git),
# with content hashes as the platform computes them.
job() {
    local cr="$1" cm="$2" th="$3" sr="$4" sm="$5" cc sc
    cc="$(git -C "$work/src/$cr" rev-parse HEAD)"
    sc="$(git -C "$work/src/$sr" rev-parse HEAD)"
    jq -nc --arg cu "$base/$cr.git" --arg cc "$cc" --arg cs "$(tree_digest "$work/src/$cr" "$cc")" \
        --arg cm "$cm" --arg th "$th" \
        --arg su "$base/$sr.git" --arg sc "$sc" --arg ss "$(tree_digest "$work/src/$sr" "$sc")" --arg sm "$sm" \
        '{challenge: {git: {repoUrl: $cu, commit: $cc, sha256: $cs}, module: $cm, theorem: $th},
          submission: {git: {repoUrl: $su, commit: $sc, sha256: $ss}, module: $sm}}'
}

# run_case <case> <job json> [extra docker args for check]...
# prepare, then (if prepare succeeded) check, each as its own container with the
# runner's limits and mounts. Test-only additions: prepare joins the fixture
# network and trusts the test CA; /out is mounted in prepare for sources.json
# (F-003). Sets PREPARE_RC, CHECK_RC, CASE_DIR.
run_case() {
    local case="$1" job_json="$2"
    shift 2
    CASE_DIR="$work/cases/$case"
    # Like the runner: each step gets its own, empty /out (runner/src/output.rs).
    mkdir -p "$CASE_DIR/in" "$CASE_DIR/work" "$CASE_DIR/out/prepare" "$CASE_DIR/out/check"
    printf '%s' "$job_json" >"$CASE_DIR/in/job.json"
    PREPARE_RC=0
    CHECK_RC=-
    docker run --rm "${RUNNER_LIMITS[@]}" \
        -v "$CASE_DIR/in:/in:ro" -v "$CASE_DIR/work:/work" -v "$CASE_DIR/out/prepare:/out" \
        "${VERIFIER_FLAGS[@]}" \
        --network "$net" -v "$work/tls/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro" \
        "$IMAGE" prepare >"$CASE_DIR/prepare.stdout" 2>&1 || PREPARE_RC=$?
    [ "$PREPARE_RC" = 0 ] || return 0
    CHECK_RC=0
    local started=$SECONDS
    docker run --rm "${RUNNER_LIMITS[@]}" --network none \
        -v "$CASE_DIR/work:/work:ro" -v "$CASE_DIR/out/check:/out" \
        "${VERIFIER_FLAGS[@]}" "$@" \
        "$IMAGE" check >"$CASE_DIR/check.stdout" 2>&1 || CHECK_RC=$?
    # shellcheck disable=SC2034 # read by test/e2e.sh
    CHECK_SECONDS=$((SECONDS - started))
}

# Reason codes the verifier publishes (README.md), by verdict.
REASONS_PASSED="ok"
REASONS_REJECTED="build_failed statement_mismatch disallowed_axiom kernel_rejected mathlib_mismatch invalid_package"
REASONS_COULDNT="timeout out_of_memory kernel_unsupported challenge_invalid internal_error"

# contract_valid <verdict.json>: the F-003 contract (runner/src/contract.rs,
# VerdictFile) plus the reason being one of the published codes for its verdict.
contract_valid() {
    jq -e --arg p "$REASONS_PASSED" --arg r "$REASONS_REJECTED" --arg c "$REASONS_COULDNT" '
      def strmap: type == "object" and (to_entries | all((.key | length) <= 200
                    and (.value | type) == "string" and (.value | length) <= 200));
      (keys == ["hashes", "message", "reason", "verdict", "versions"])
      and (.verdict | IN("passed", "rejected", "couldnt_finish"))
      and (.reason | type == "string" and test("^[a-z][a-z0-9_]{0,63}$"))
      and (.message | type == "string" and length <= 20000)
      and (.hashes | strmap) and (.versions | strmap)
      and (.reason as $x | {passed: $p, rejected: $r, couldnt_finish: $c}[.verdict] | split(" ") | index($x) != null)
    ' "$1" >/dev/null 2>&1
}

show_case() {
    local f
    for f in prepare.stdout check.stdout out/check/verdict.json out/check/logs/check.log out/check/logs/prepare.log \
        out/check/logs/submission-build.log out/check/logs/comparator.log; do
        [ -f "$CASE_DIR/$f" ] || continue
        echo "       --- $f" >&2
        tail -25 "$CASE_DIR/$f" | sed 's/^/       /' >&2
    done
}

# expect_verdict <AC> <description> <case> <verdict> <reason>: after run_case.
# Also checks AC2 (contract) for every case that produced a verdict.
expect_verdict() {
    local ac="$1" desc="$2" case="$3" want_v="$4" want_r="$5" v="$CASE_DIR/out/check/verdict.json"
    if [ "$PREPARE_RC" != 0 ] || [ "$CHECK_RC" != 0 ] || [ ! -f "$v" ]; then
        bad "$ac $desc: prepare exited $PREPARE_RC, check exited $CHECK_RC, verdict.json $([ -f "$v" ] && echo present || echo missing)"
        show_case
        return
    fi
    if contract_valid "$v"; then
        ok "F-004-AC2 $case: verdict.json follows the F-003 contract"
    else
        bad "F-004-AC2 $case: verdict.json breaks the F-003 contract"
        show_case
    fi
    local got
    got="$(jq -r '.verdict + "/" + .reason' "$v")"
    if [ "$got" = "$want_v/$want_r" ]; then
        ok "$ac $desc ($got)"
    else
        bad "$ac $desc: expected $want_v/$want_r, got $got: $(jq -r .message "$v" | cut -c1-300)"
        show_case
    fi
}

# expect_prepare_refuses <AC> <description>: prepare must fail (no verdict is
# possible; the runner reports verifier_error) without having checked out the
# (hostile) submission.
expect_prepare_refuses() {
    local ac="$1" desc="$2"
    if [ "$PREPARE_RC" != 0 ] && [ ! -e "$CASE_DIR/work/submission/lakefile.toml" ] && [ ! -e "$CASE_DIR/out/check/verdict.json" ]; then
        ok "$ac $desc (prepare refused: $(grep -m1 'prepare failed' "$CASE_DIR/prepare.stdout" | cut -c1-160))"
    else
        bad "$ac $desc: prepare exited $PREPARE_RC"
        show_case
    fi
}
