# ─────────────────────────────────────────────────────────────────────────────
# Stage 1: deps
#   Install only production dependencies.
#   Cached as long as package-lock.json doesn't change.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS deps

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --omit=dev --legacy-peer-deps

# ─────────────────────────────────────────────────────────────────────────────
# Stage 2: builder
#   Install ALL deps (including devDeps), generate Prisma client, compile TS.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --legacy-peer-deps

# Copy source + config
COPY tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src

# Generate Prisma client (writes to src/generated/prisma in Prisma 7)
RUN npx prisma generate

# Compile TypeScript → dist/
RUN npm run build

# ─────────────────────────────────────────────────────────────────────────────
# Stage 3: runner
#   Lean production image — compiled JS + prod node_modules only.
#   No TypeScript compiler, no source files, no devDeps.
#   Prisma 7 uses a TS-native engine — no Rust binaries or OpenSSL needed.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS runner

# Security: run as non-root
RUN addgroup --system --gid 1001 cikka && \
    adduser  --system --uid 1001 cikka

WORKDIR /app

ENV NODE_ENV=production
# Real SMS / payments in production (the boot check refuses to start with stubs). Cloud Run env vars still override.
ENV EXTERNAL_SERVICES_MODE=real

# Copy prod deps from deps stage (owned by cikka)
COPY --from=deps    --chown=cikka:cikka /app/node_modules ./node_modules

# Copy compiled output + Prisma schema from builder stage
COPY --from=builder --chown=cikka:cikka /app/dist         ./dist
COPY --from=builder --chown=cikka:cikka /app/prisma       ./prisma

# NOTE: the generated Prisma client (src/generated/prisma) is compiled into dist/generated/prisma, so the
# dist copy above already contains it.

# NOTE: the prisma CLI (used by `migrate deploy` below) is a production dependency, so the deps stage already
# installed it together with ALL of its own dependencies (effect, c12, deepmerge-ts, ...). Do NOT copy only
# node_modules/prisma from the builder: that drops those dependencies and the CLI crashes with
# "Cannot find module 'effect'" before the server can start.

# Copy prisma.config.ts (needed by prisma migrate deploy)
COPY --chown=cikka:cikka prisma.config.ts ./

# Copy package.json (needed for some runtime checks)
COPY --chown=cikka:cikka package.json ./

# Start script: migrations, then the server (see the header of docker-entrypoint.sh for its env switches)
COPY --chown=cikka:cikka docker-entrypoint.sh ./

USER cikka

EXPOSE 4000

# Liveness probe: /health/live does not touch the database, so a database outage does not restart the container.
# Use /health (readiness, checks the database) for the load balancer / platform healthcheck instead.
# start-period leaves room for migrations at boot.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "docker-entrypoint.sh"]
