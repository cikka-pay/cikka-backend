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

# Copy prod deps from deps stage (owned by cikka)
COPY --from=deps    --chown=cikka:cikka /app/node_modules ./node_modules

# Copy compiled output + Prisma schema from builder stage
COPY --from=builder --chown=cikka:cikka /app/dist         ./dist
COPY --from=builder --chown=cikka:cikka /app/prisma       ./prisma

# Copy the generated Prisma client (now lives in src/generated/prisma, compiled to dist/generated/prisma)
COPY --from=builder --chown=cikka:cikka /app/dist/generated ./dist/generated

# NOTE: the prisma CLI (used by `migrate deploy` below) is a production dependency, so the deps stage already
# installed it together with ALL of its own dependencies (effect, c12, deepmerge-ts, ...). Do NOT copy only
# node_modules/prisma from the builder: that drops those dependencies and the CLI crashes with
# "Cannot find module 'effect'" before the server can start.

# Copy prisma.config.ts (needed by prisma migrate deploy)
COPY --chown=cikka:cikka prisma.config.ts ./

# Copy package.json (needed for some runtime checks)
COPY --chown=cikka:cikka package.json ./

USER cikka

EXPOSE 4000

# Ensure migrations are applied before starting (safe to run repeatedly)
# Self-heal: these migrations are idempotent (IF NOT EXISTS), so if one is left marked failed by an
# interrupted start (P3009) mark it rolled back and let migrate deploy re-apply it. No-op when not failed.
CMD ["sh", "-c", "P=node_modules/prisma/build/index.js; for m in 20261229100000_notification_engine 20261230100000_damage_claims; do node $P migrate resolve --rolled-back $m >/dev/null 2>&1 || true; done; node $P migrate deploy && node dist/server.js"]
