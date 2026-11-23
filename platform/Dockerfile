# Two targets from one build:
#
#   app    the Next.js standalone server. What runs behind Traefik.
#   tools  full dependencies + source, for the tsx scripts that are not part of
#          the server: migrations and one-off scripts. Run one-off with
#          `docker compose run --rm tools npm run <script>`.

FROM node:26-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS tools
COPY . .
ENV NODE_ENV=production
CMD ["npm", "run", "db:migrate"]

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1 DOCKER_BUILD=1
RUN --mount=type=cache,target=/app/.next/cache npm run build

FROM node:26-bookworm-slim AS app
# git takes the snapshots of challenge and submission repositories (server/snapshots/).
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# The commit this image was built from: `docker inspect` shows it, and
# `GET /api/v1/version` reports it. The build context has no .git.
ARG GIT_COMMIT=unknown
LABEL org.opencontainers.image.revision=$GIT_COMMIT
WORKDIR /app
ENV GIT_COMMIT=$GIT_COMMIT \
    NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
# The sign-up allowlist, read at runtime from the working directory (`server/institution-domains.ts`).
COPY --chown=node:node config ./config
USER node
EXPOSE 3000
CMD ["node", "server.js"]
