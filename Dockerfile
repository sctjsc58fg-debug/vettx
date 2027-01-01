# syntax=docker/dockerfile:1

# ---------- Builder ----------
FROM node:20-alpine AS builder
WORKDIR /app
# Native deps (argon2) need a toolchain at build time only.
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json* ./
# `npm ci` when a lockfile exists; fall back to install for first-time builds.
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig.json ./
COPY scripts/build-copy.mjs ./scripts/build-copy.mjs
COPY src ./src
RUN npm run build

# ---------- Runner ----------
FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
# dumb-init for proper PID 1 signal handling (graceful SIGTERM).
RUN apk add --no-cache dumb-init openssl
RUN addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 --ingroup nodejs marketplace

COPY package.json package-lock.json* ./
# Production deps only (npm ci when lockfile present). Prisma CLI is installed
# separately because `prisma migrate deploy` runs from the entrypoint.
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi \
 && npm install --no-save prisma@6.19.3 \
 && npm cache clean --force

# Generated Prisma client (must match runner platform/arch).
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/utils/poolMath.mjs ./dist/utils/poolMath.mjs
COPY --from=builder /app/src/utils/xrpWallet.mjs ./dist/utils/xrpWallet.mjs
COPY prisma ./prisma
COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY scripts/signer-cert-init.sh /usr/local/bin/signer-cert-init.sh
COPY scripts/*.mjs ./scripts/
COPY scripts/schema-extra.sql ./scripts/schema-extra.sql
RUN chmod +x /usr/local/bin/docker-entrypoint.sh /usr/local/bin/signer-cert-init.sh /app/scripts/seed-admin.mjs \
 && chown -R marketplace:nodejs /app

USER marketplace
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/dumb-init", "--", "docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]