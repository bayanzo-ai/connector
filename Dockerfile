# syntax=docker/dockerfile:1
# Bayanzo Connector image: Node.js plus one JavaScript file, running as a non-root user.
# Build from the repository root: docker build -t bayanzo-connector .

# The bundle is plain JavaScript, so it is built once on the build machine's platform for every image platform.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @bayanzo/connector build

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/packages/connector/dist-standalone/bayanzo-connector.cjs /app/bayanzo-connector.cjs
COPY --from=build /src/LICENSE.md /app/LICENSE.md
USER node
ENTRYPOINT ["node", "/app/bayanzo-connector.cjs"]
LABEL org.opencontainers.image.title="Bayanzo Connector" \
      org.opencontainers.image.description="Runs Bayanzo queries inside your network on a read-only database connection." \
      org.opencontainers.image.source="https://github.com/bayanzo-ai/connector" \
      org.opencontainers.image.licenses="FSL-1.1-ALv2"
