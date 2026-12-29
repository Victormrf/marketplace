# syntax=docker/dockerfile:1

# One image for the API, the workers, the jobs and the migration: only the
# command changes (see docs/ENVIRONMENT.md). Build it from nodejs-backend/:
#   docker build -t marketplace-backend .
# It takes no build argument and holds no secret: every setting comes from the
# environment of the container.

FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS base
WORKDIR /app
# Prisma picks its engine from the installed OpenSSL, so every stage needs it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/*

FROM base AS build
COPY package.json package-lock.json ./
# npm ci runs "prisma generate", which reads the schema.
COPY prisma/schema.prisma ./prisma/
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN ./node_modules/.bin/tsc

FROM base AS production-dependencies
COPY package.json package-lock.json ./
COPY prisma/schema.prisma ./prisma/
# typescript is a devDependency that npm keeps as an optional peer of Prisma.
RUN npm ci --omit=dev --no-audit --no-fund \
  && rm -rf node_modules/typescript node_modules/.bin/tsc node_modules/.bin/tsserver

FROM base AS runtime
ENV NODE_ENV=production \
  CHECKPOINT_DISABLE=1 \
  PRISMA_HIDE_UPDATE_MESSAGE=1
COPY package.json ./
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY prisma ./prisma
COPY --from=build /app/dist ./dist
# Files stay owned by root: the process can read them, never change them.
USER node
EXPOSE 8000
# Node is the main process, without npm in between, so SIGTERM reaches it.
CMD ["node", "dist/server.js"]
