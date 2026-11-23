# The runner service (F-003) as a container, for a host that runs Docker (like the
# platform's). Production uses RUNNER_PROVIDER=aws: the verifier runs on EC2, so this
# container only needs the SSH client (to drive the machines) and curl (to discover
# its own public address). It never runs verifiers itself, and the
# Docker provider is refused in release builds anyway. See README.md, "Deploying".
#
#   docker build -t proofexchange-runner runner
#
# Base images are pinned by digest; update them on purpose, not by accident.

FROM rust:1.100-slim-trixie@sha256:6f14b2b4b278ec0d50aa1d69541c304ce0f95e0f6268487aa9924af1c2e9aebe AS build
# Parallel rustc jobs: the AWS SDK crates are large, and an unbounded build can
# exhaust a small host's memory.
ARG CARGO_BUILD_JOBS=2
ENV CARGO_BUILD_JOBS=$CARGO_BUILD_JOBS
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
RUN cargo build --release --locked --bin proofexchange-runner

FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /var/lib/runner --create-home runner
COPY --from=build /src/target/release/proofexchange-runner /usr/local/bin/proofexchange-runner
USER runner
WORKDIR /var/lib/runner
# The run state lives here; mount a volume so it survives a restart.
VOLUME /var/lib/runner
ENV RUNNER_DATABASE=sqlite:///var/lib/runner/runner.db \
    RUNNER_ADDR=0.0.0.0:8090 \
    RUNNER_PROVIDER=aws
EXPOSE 8090
ENTRYPOINT ["/usr/local/bin/proofexchange-runner"]
