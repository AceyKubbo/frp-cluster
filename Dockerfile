# syntax=docker/dockerfile:1

FROM oven/bun:1-alpine AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --no-progress

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY public ./public
COPY shared ./shared
COPY src ./src
COPY server ./server
RUN bun run build

FROM oven/bun:1-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=18765 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --no-progress && bun pm cache rm

COPY server ./server
COPY shared ./shared
COPY tsconfig.json tsconfig.server.json ./
COPY --from=builder /app/dist/client ./dist/client

RUN mkdir -p /app/data && chown -R bun:bun /app
USER bun

EXPOSE 18765
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:18765/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "run", "start"]
