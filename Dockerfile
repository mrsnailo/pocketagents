# Stage 1: Build the runtime bundle with esbuild (Node 24)
FROM node:24-alpine AS builder
WORKDIR /app

# Install runtime + dev dependencies (esbuild, tsx, types) needed for the build
COPY runtime/package.json ./package.json
RUN npm install --no-audit --no-fund

COPY runtime/src ./src
COPY runtime/adapters ./adapters
COPY runtime/tsconfig.json ./tsconfig.json
RUN npm run build

# Stage 2: Minimal runtime image (host=node adapter)
FROM node:24-alpine
WORKDIR /app

# Non-root user for least-privilege runtime execution
RUN addgroup --system pocketagents && adduser --system --ingroup pocketagents pocketagents

# Copy the prebuilt bundle and production dependencies only
COPY --from=builder /app/dist ./dist
COPY runtime/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund

# Copy migrations so findMigrationsDir resolves schema on container startup
COPY runtime/src/db/migrations ./src/db/migrations

# SQLite databases live on a mounted volume
RUN mkdir -p /data && chown -R pocketagents:pocketagents /data /app/src/db/migrations
VOLUME /data

# Loopback WebSocket port only (zero inbound network exposure)
EXPOSE 5050

ENV DATA_DIR=/data
ENV BRIDGE_HOST=127.0.0.1
ENV BRIDGE_PORT=5050
ENV NODE_ENV=production

USER pocketagents

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node --input-type=module -e "import net from 'node:net'; const s = net.connect(5050, '127.0.0.1'); let done = false; s.once('connect', () => { done = true; s.end(); process.exit(0); }); s.once('error', () => process.exit(1)); setTimeout(() => { if (!done) process.exit(1); }, 2500);"

CMD ["node", "dist/index.js"]
