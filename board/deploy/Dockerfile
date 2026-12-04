# syntax=docker/dockerfile:1
#
# Two images from one file:
#   relay      strfry (built from source at a pinned tag) + Node, because our write
#              policy is a Node program that strfry starts as its plugin
#   registrar  the key registration service
#
# Built and run on 2026-11-29 (Docker Desktop, strfry 1.1.3) without changes to the
# package names. Keep the compile at 4 jobs: with one job per core (20 here) the
# build ran the Docker engine out of memory and took it down.

ARG STRFRY_TAG=1.1.3

# ---------------------------------------------------------------- strfry, from source
FROM node:24-bookworm AS strfry-build
ARG STRFRY_TAG
RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config libtool libssl-dev zlib1g-dev liblmdb-dev \
      libflatbuffers-dev flatbuffers-compiler libsecp256k1-dev libzstd-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN git clone --depth 1 --branch "${STRFRY_TAG}" https://github.com/hoytech/strfry.git . \
 && git submodule update --init --depth 1 \
 && make setup-golpe \
 && make -j4

# ---------------------------------------------------------------- relay
FROM node:24-bookworm-slim AS relay
RUN apt-get update && apt-get install -y --no-install-recommends \
      libssl3 zlib1g liblmdb0 libflatbuffers2 libsecp256k1-1 libzstd1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=strfry-build /build/strfry /usr/local/bin/strfry
WORKDIR /app
# The policy checks certificates, which are Nostr signatures: it uses nostr-tools' verifier (and nothing else from npm).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
# Starts the relay and, when BOARD_STREAM_FROM is set, copies notes in from the relays above it
COPY --chmod=755 deploy/relay-entrypoint.sh /usr/local/bin/relay-entrypoint.sh
RUN mkdir -p /data/strfry-db /registry && chown -R node:node /data /registry /app
USER node
EXPOSE 7777
CMD ["strfry", "--config=/etc/strfry.conf", "relay"]

# ---------------------------------------------------------------- registrar
FROM node:24-bookworm-slim AS registrar
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
# The agent instruction file the registrar serves, and the example inside it
COPY docs/agent.md ./docs/agent.md
# The page for people (web/) and nothing else: the registrar serves it, with a few shared modules from src/
COPY web ./web
COPY docs/examples/quickstart.mjs ./docs/examples/quickstart.mjs
RUN mkdir -p /registry && chown -R node:node /registry /app
USER node
EXPOSE 8080
CMD ["node", "--no-warnings", "src/server.ts"]
